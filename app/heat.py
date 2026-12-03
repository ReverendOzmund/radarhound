"""Heat across Australia: the data behind the heat map and its "who" and "why".

* Stations: BoM's latest observations from every state (temperature, feels-like, humidity, today's max
  and min), plus each station's temperature 24 hours earlier from a small rolling history kept here
  (a snapshot every ~20 minutes, 30 hours deep), so the map can show what changed since yesterday.
* Anchors: Open-Meteo model numbers for the capitals, big regional towns, home and the hottest stations:
  the air mass 1.5 km up (850 hPa), winds at the ground and aloft, cloud, yesterday's temperature at the
  same hour, and today's and the next days' forecast max and min. The page turns these, together with the
  stations upwind of each place, into plain-English reasons for the temperatures.
* Towns: GeoNames populated places across Australia with their population, so the page can say roughly
  how many people are in each heat band.

All the reasoning happens in the page (heat.js), so the phone's standalone mode can do the same with
the data it fetches itself.
"""
import asyncio
import io
import json
import logging
import math
import time
import zipfile
from datetime import datetime, timezone
from pathlib import Path

import httpx

log = logging.getLogger("radarhound.heat")

OM_API = "https://api.open-meteo.com/v1/forecast"
SLOT = 1800                       # history resolution: 30 minutes
KEEP_H = 30
# places the "why" is explained for: capitals, big regional towns and the usual hot spots, spread so every
# part of the country has one within a few hundred km
ANCHORS = [
    ("Perth", -31.95, 115.86), ("Geraldton", -28.78, 114.61), ("Kalgoorlie", -30.75, 121.47), ("Carnarvon", -24.88, 113.66),
    ("Port Hedland", -20.31, 118.60), ("Marble Bar", -21.18, 119.75), ("Broome", -17.96, 122.24), ("Kununurra", -15.78, 128.74),
    ("Albany", -35.02, 117.88), ("Esperance", -33.86, 121.89), ("Newman", -23.36, 119.73),
    ("Darwin", -12.46, 130.84), ("Katherine", -14.47, 132.26), ("Tennant Creek", -19.65, 134.19), ("Alice Springs", -23.70, 133.88),
    ("Yulara", -25.24, 130.99),
    ("Adelaide", -34.93, 138.60), ("Ceduna", -32.13, 133.68), ("Port Augusta", -32.49, 137.77), ("Coober Pedy", -29.01, 134.75),
    ("Oodnadatta", -27.55, 135.45),
    ("Melbourne", -37.81, 144.96), ("Mildura", -34.19, 142.16), ("Hobart", -42.88, 147.33),
    ("Canberra", -35.28, 149.13), ("Sydney", -33.87, 151.21), ("Dubbo", -32.25, 148.60), ("Broken Hill", -31.95, 141.47),
    ("Bourke", -30.09, 145.94),
    ("Brisbane", -27.47, 153.03), ("Rockhampton", -23.38, 150.51), ("Townsville", -19.26, 146.82), ("Cairns", -16.92, 145.77),
    ("Mount Isa", -20.73, 139.49), ("Longreach", -23.44, 144.25), ("Charleville", -26.40, 146.24), ("Weipa", -12.63, 141.87),
]
HOURLY = ["temperature_2m", "temperature_850hPa", "wind_speed_850hPa", "wind_direction_850hPa", "cloud_cover",
          "wind_speed_10m", "wind_direction_10m", "relative_humidity_2m"]          # 8 + 2 daily = 10 variables, one "call"
SHORT = {"temperature_2m": "t", "temperature_850hPa": "t850", "wind_speed_850hPa": "ws850", "wind_direction_850hPa": "wd850",
         "cloud_cover": "cc", "wind_speed_10m": "ws", "wind_direction_10m": "wd", "relative_humidity_2m": "rh"}


def station_key(s) -> str:
    return f"{s.get('name')}|{s['lat']:.2f},{s['lon']:.2f}"


def _epoch(iso):
    try:
        return datetime.fromisoformat(str(iso).replace("Z", "+00:00")).timestamp()
    except (TypeError, ValueError):
        return None


class History:
    """Each station's temperature every half hour for the last 30 hours, kept in the data volume."""

    def __init__(self, path: Path):
        self.path = path
        self.data: dict = {}
        try:
            raw = json.loads(path.read_text())
            if isinstance(raw, dict):
                self.data = {k: {int(s): float(v) for s, v in d.items()} for k, d in raw.items() if isinstance(d, dict)}
        except FileNotFoundError:
            pass
        except Exception as e:
            log.warning("ignoring bad heat history: %s", e)
        self.saved = 0.0

    def add(self, stations):
        changed = False
        for s in stations:
            t, ep = s.get("t"), _epoch(s.get("time"))
            if t is None or ep is None or s.get("lat") is None:
                continue
            slot = int(round(ep / SLOT))
            d = self.data.setdefault(station_key(s), {})
            if d.get(slot) != t:
                d[slot] = t
                changed = True
        cut = int(time.time() / SLOT) - KEEP_H * 3600 // SLOT
        for k in list(self.data):
            d = self.data[k]
            for slot in [x for x in d if x < cut]:
                del d[slot]
                changed = True
            if not d:
                del self.data[k]
        if changed and time.time() - self.saved > 60:
            self.save()

    def save(self):
        try:
            self.path.parent.mkdir(parents=True, exist_ok=True)
            tmp = self.path.with_suffix(".tmp")
            tmp.write_text(json.dumps({k: {str(s): v for s, v in d.items()} for k, d in self.data.items()}, separators=(",", ":")))
            tmp.replace(self.path)
            self.saved = time.time()
        except OSError as e:
            log.warning("couldn't save heat history: %s", e)

    def ago(self, s, hours=24):
        """The station's temperature `hours` before its latest observation (within 45 minutes), or None."""
        ep = _epoch(s.get("time"))
        d = self.data.get(station_key(s))
        if ep is None or not d:
            return None
        want = (ep - hours * 3600) / SLOT
        best = min(d, key=lambda x: abs(x - want))
        return d[best] if abs(best - want) <= 1.5 else None

    def hours(self):
        """How far back the history reaches (so the page can say "24 h change builds up after a day")."""
        spans = [max(d) - min(d) for d in self.data.values() if d]       # per station: one stale station mustn't stretch it
        return round(max(spans) * SLOT / 3600, 1) if spans else 0.0


def _rh(t, td):
    if t is None or td is None:
        return None
    a, b = 17.625, 243.04
    return round(100 * math.exp(a * td / (b + td) - a * t / (b + t)))


def enrich(stations, hist: History):
    out = []
    for s in stations:
        if s.get("lat") is None or s.get("lon") is None:
            continue
        r = {k: s.get(k) for k in ("name", "lat", "lon", "time", "t", "td", "app", "rh", "tmax", "tmin", "dir", "spd", "gust", "msl")}
        if r["rh"] is None:
            r["rh"] = _rh(r["t"], r["td"])
        r["t24"] = hist.ago(s) if hist else None
        out.append(r)
    return out


async def model_points(client: httpx.AsyncClient, pts):
    """Open-Meteo for a list of (name, lat, lon): hourly from 26 h ago to 30 h ahead, and daily max/min."""
    if not pts:
        return []
    params = {"latitude": ",".join(f"{p[1]:.3f}" for p in pts), "longitude": ",".join(f"{p[2]:.3f}" for p in pts),
              "hourly": ",".join(HOURLY), "daily": "temperature_2m_max,temperature_2m_min", "past_days": 1, "forecast_days": 3,
              "timezone": "auto", "timeformat": "unixtime", "wind_speed_unit": "kmh"}
    r = await client.get(OM_API, params=params, timeout=60)
    r.raise_for_status()
    rows = r.json()
    rows = rows if isinstance(rows, list) else [rows]
    now = time.time()
    out = []
    for (name, la, lo), row in zip(pts, rows):
        H = row.get("hourly") or {}
        tt = H.get("time") or []
        keep = [i for i, t in enumerate(tt) if now - 27 * 3600 <= t <= now + 31 * 3600]
        hourly = {"time": [tt[i] for i in keep]}
        for k, short in SHORT.items():
            arr = H.get(k) or []
            hourly[short] = [arr[i] if i < len(arr) else None for i in keep]
        D = row.get("daily") or {}
        out.append({"n": name, "la": la, "lo": lo, "utc_offset": row.get("utc_offset_seconds", 0), "hourly": hourly,
                    "daily": {"time": D.get("time") or [], "tmax": D.get("temperature_2m_max") or [], "tmin": D.get("temperature_2m_min") or []}})
    return out


SKIP_CODES = {"PPLX", "PPLH", "PPLQ", "PPLW", "PPLCH"}     # suburbs-as-sections, historical, abandoned, destroyed


async def pop_towns(client: httpx.AsyncClient, data_dir: Path, country="AU", limit=3000):
    """Populated places across the whole country with their real population (GeoNames)."""
    raw = data_dir / f"geonames_{country}.txt"
    cache = data_dir / "heat_towns.json"
    if not raw.exists() or time.time() - raw.stat().st_mtime > 90 * 86400:
        r = await client.get(f"https://download.geonames.org/export/dump/{country}.zip", timeout=120)
        r.raise_for_status()
        with zipfile.ZipFile(io.BytesIO(r.content)) as z:
            raw.write_bytes(z.read(f"{country}.txt"))
    key = f"{raw.stat().st_mtime:.0f}"
    if cache.exists():
        try:
            saved = json.loads(cache.read_text())
            if saved.get("key") == key:
                return saved["towns"]
        except Exception:
            pass
    return await asyncio.to_thread(_parse_towns, raw, cache, key, limit)


def _parse_towns(raw: Path, cache: Path, key: str, limit: int):
    out = []
    with raw.open(encoding="utf-8") as f:
        for line in f:
            c = line.split("\t")
            if len(c) < 15 or c[6] != "P" or c[7] in SKIP_CODES:
                continue
            try:
                pop = int(c[14] or 0)
            except ValueError:
                continue
            if pop < 200:
                continue
            out.append({"n": c[1], "la": round(float(c[4]), 4), "lo": round(float(c[5]), 4), "pop": pop})
    out.sort(key=lambda t: -t["pop"])
    out = out[:limit]
    cache.write_text(json.dumps({"key": key, "towns": out}))
    return out
