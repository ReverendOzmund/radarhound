"""Tropical cyclones around Australia, from GDACS (the UN / EU Global Disaster Alert and Coordination System).

GDACS republishes every warning centre's advisories (JTWC, BoM, Fiji, Réunion...) as open JSON with no
key. Only the Australian region counts: the equator to 45°S, 85°E to 170°E (the Timor, Arafura and Coral
seas included); a storm outside it still counts if its forecast track brings it in. For each storm active
in the last two days we fetch:
  * the event list entry (name, latest position, strongest wind, alert colour),
  * its geometry (observed and forecast track lines, and the 60 / 90 / 120 km/h wind swaths),
  * its advisory timeline (each advisory's time, position, wind and pressure).
and boil them down to one small record per storm for the map, the panel and alerts. Geometry and
timeline are only refetched when the storm's advisory (episode) changes.

GDACS's wind is 1-minute sustained for JTWC and NHC storms; Australian categories use 10-minute means,
so those are scaled by 0.88 before the category is worked out (an approximation, said so in the page).
"""
import logging
import math
import re
from datetime import datetime, timedelta, timezone

import httpx

log = logging.getLogger("radarhound.cyclones")

API = "https://www.gdacs.org/gdacsapi/api"
ONE_MIN_SOURCES = {"JTWC", "NOAA", "NHC", "CPHC"}
REGION = (-45.0, 0.0, 85.0, 170.0)          # lat min, lat max, lon min, lon max: the Australian region


def in_region(lat, lon, margin=0.0):
    if lat is None or lon is None:
        return False
    lo = (lon + 360) % 360
    return REGION[0] - margin <= lat <= REGION[1] + margin and REGION[2] - margin <= lo <= REGION[3] + margin


def near_australia(s):
    """The storm is in the region now, or its forecast track enters it."""
    return in_region(s.get("lat"), s.get("lon")) or any(in_region(p[0], p[1]) for p in s.get("forecast") or [])
_geo: dict = {}          # (eventid, episodeid) -> parsed geometry
_tl: dict = {}           # (eventid, episodeid) -> parsed timeline


def _num(v):
    try:
        x = float(v)
        return x if math.isfinite(x) else None
    except (TypeError, ValueError):
        return None


def _iso(dt):
    return dt.astimezone(timezone.utc).isoformat().replace("+00:00", "Z") if dt else None


def _parse_time(s):
    if not s:
        return None
    s = str(s).strip()
    for fmt in ("%Y-%m-%dT%H:%M:%S", "%Y-%m-%dT%H:%M:%SZ", "%d %b %Y %H:%M", "%d/%m/%Y %H:%M:%S", "%d/%m/%Y %H:%M"):
        try:
            return datetime.strptime(s, fmt).replace(tzinfo=timezone.utc)
        except ValueError:
            continue
    try:
        d = datetime.fromisoformat(s.replace("Z", "+00:00"))
        return d if d.tzinfo else d.replace(tzinfo=timezone.utc)
    except ValueError:
        return None


def au_category(mean_kmh):
    """Australian tropical cyclone category from the 10-minute mean wind (km/h)."""
    if mean_kmh is None:
        return None
    for cat, lo in ((5, 200), (4, 160), (3, 118), (2, 89), (1, 63)):
        if mean_kmh >= lo:
            return cat
    return 0


def basin(lat, lon):
    lon = (lon + 540) % 360 - 180
    if lat < 0:
        if 90 <= lon <= 160:
            return "Australian region"
        if lon > 160 or lon < -120:
            return "South Pacific"
        if 20 <= lon < 90:
            return "South-west Indian Ocean"
        return "South Atlantic"
    if lon >= 100:
        return "North-west Pacific"
    if lon < -140:
        return "Central Pacific"
    if 40 <= lon < 100:
        return "North Indian Ocean"
    if lon < -100 or (lon < -85 and lat < 13):
        return "North-east Pacific"
    return "Atlantic"


def nice_name(p):
    ev = str(p.get("eventname") or "")
    m = re.match(r"^([A-Za-z][A-Za-z' -]*?)-\d+$", ev)
    if m:
        return m.group(1).title()
    m = re.match(r"^(\d+)-", ev)
    return f"System {m.group(1)}" if m else (p.get("name") or "Tropical system")


def _thin(ring, n=160):
    if len(ring) <= n:
        return ring
    step = len(ring) / n
    return [ring[int(i * step)] for i in range(n)] + [ring[-1]]


def _chain(segs):
    """Join two-point track segments into one line by matching end points (GDACS doesn't order them)."""
    if not segs:
        return []
    key = lambda p: (round(p[0], 2), round(p[1], 2))
    starts = {}
    ends = set()
    for s in segs:
        starts.setdefault(key(s[0]), []).append(s)
        ends.add(key(s[-1]))
    first = next((s for s in segs if key(s[0]) not in ends), segs[0])
    used, line, cur = {id(first)}, list(first), first
    while True:
        nxt = next((s for s in starts.get(key(cur[-1]), []) if id(s) not in used), None)
        if not nxt:
            break
        used.add(id(nxt))
        line += nxt[1:]
        cur = nxt
    if len(used) < len(segs):           # broken chain: fall back to the order given
        line = [p for s in segs for p in s]
    return line


def parse_geometry(gj):
    obs, fc, zones = [], [], []
    for ft in (gj or {}).get("features", []):
        pr, g = ft.get("properties") or {}, ft.get("geometry") or {}
        cls, lab = str(pr.get("Class") or ""), str(pr.get("polygonlabel") or "")
        if g.get("type") == "LineString" and cls.startswith("Line"):
            seg = [(c[1], c[0]) for c in g.get("coordinates") or [] if len(c) >= 2]
            if len(seg) >= 2:
                (fc if str(pr.get("forecast")).lower() == "true" else obs).append(seg)
        elif cls.startswith("Poly_") and pr.get("featuretype") != "WindRadii" and "km/h" in lab and g.get("type") in ("Polygon", "MultiPolygon"):
            m = re.search(r"(\d+)", lab)
            if not m:
                continue
            polys = [g["coordinates"]] if g["type"] == "Polygon" else g["coordinates"]
            rings = [_thin([[round(c[1], 3), round(c[0], 3)] for c in poly[0]]) for poly in polys if poly and len(poly[0]) > 3]
            if rings:
                zones.append({"kmh": int(m.group(1)), "rings": rings})
    zones.sort(key=lambda z: z["kmh"])
    return {"obs": [[round(a, 3), round(b, 3)] for a, b in _chain(obs)], "fc": [[round(a, 3), round(b, 3)] for a, b in _chain(fc)], "zones": zones}


def parse_timeline(tl):
    items = ((tl or {}).get("channel") or {}).get("item") or []
    if isinstance(items, dict):
        items = [items]
    pts = {}
    for it in items:
        if str(it.get("actual", "True")).lower() == "false":
            continue
        t = _parse_time(it.get("advisory_datetime"))
        la, lo = _num(it.get("latitude")), _num(it.get("longitude"))
        if t is None or la is None or lo is None:
            continue
        st = it.get("storm_status")
        if isinstance(st, list):
            st = next((x for x in st if x), "")
        pts[t] = {"t": t, "lat": la, "lon": lo, "w": _num(it.get("wind_speed")), "g": _num(it.get("wind_gusts")),
                  "p": _num(it.get("pressure")) or None, "status": str(st or "")}
    return [pts[k] for k in sorted(pts)]


def _unit(track, sev_kmh):
    """GDACS's timeline doesn't state its wind unit: pick the one that makes the strongest advisory match
    the event's own maximum (given in km/h)."""
    ws = [p["w"] for p in track if p["w"]]
    if not ws or not sev_kmh:
        return 3.6
    top = max(ws)
    return min((1.0, 1.852, 3.6), key=lambda f: abs(top * f - sev_kmh))


async def _get(client, url, params=None):
    r = await client.get(url, params=params, timeout=45)
    r.raise_for_status()
    if r.status_code == 204 or not r.content.strip():
        return None
    return r.json()


async def storm(client, f):
    p = f.get("properties") or {}
    eid, epi = int(p["eventid"]), int(p.get("episodeid") or 0)
    lon, lat = (f.get("geometry") or {}).get("coordinates", [None, None])[:2]
    k = (eid, epi)
    # failures are left uncached on purpose: one transient GDACS hiccup would otherwise poison the entry for
    # the whole days_back window (the prune only drops keys that leave the list, and a failed storm stays listed)
    if k not in _geo:
        try:
            _geo[k] = parse_geometry(await _get(client, f"{API}/polygons/getgeometry", {"eventtype": "TC", "eventid": eid, "episodeid": epi}))
        except Exception as e:
            log.warning("GDACS geometry for %s failed: %s", eid, e)
    if k not in _tl:
        try:
            det = await _get(client, f"{API}/events/geteventdata", {"eventtype": "TC", "eventid": eid})
            url = next(((im.get("resource") or {}).get("timeline") for im in ((det or {}).get("properties") or {}).get("impacts") or []
                        if (im.get("resource") or {}).get("timeline")), None)
            _tl[k] = parse_timeline(await _get(client, url)) if url else []
        except Exception as e:
            log.warning("GDACS timeline for %s failed: %s", eid, e)
    geo, track = _geo.get(k) or {"obs": [], "fc": [], "zones": []}, _tl.get(k, [])
    sev = _num((p.get("severitydata") or {}).get("severity"))
    f_unit = _unit(track, sev)
    source = str(p.get("source") or "")
    scale = 0.88 if source.upper() in ONE_MIN_SOURCES else 1.0
    pts = [[round(q["lat"], 3), round(q["lon"], 3), _iso(q["t"]), round(q["w"] * f_unit) if q["w"] else None, q["p"]] for q in track]
    if not pts and geo["obs"]:
        pts = [[a, b, None, None, None] for a, b in geo["obs"]]
    last = track[-1] if track else None
    now_kmh = round(last["w"] * f_unit) if last and last["w"] else None
    motion = None
    timed = [q for q in track if q["t"]]
    if len(timed) >= 2:
        a, b = timed[-2], timed[-1]
        hrs = (b["t"] - a["t"]).total_seconds() / 3600
        dy = (b["lat"] - a["lat"]) * 111.11
        dx = ((b["lon"] - a["lon"] + 540) % 360 - 180) * 111.11 * math.cos(math.radians((a["lat"] + b["lat"]) / 2))
        if 0 < hrs <= 36:
            motion = {"dir": round((math.degrees(math.atan2(dx, dy)) + 360) % 360), "kmh": round(math.hypot(dx, dy) / hrs)}
    # the latest position: the centroid GDACS gives, else the end of the observed track
    if lat is None and pts:
        lat, lon = pts[-1][0], pts[-1][1]
    mean_now = now_kmh * scale if now_kmh else None
    mean_max = sev * scale if sev else None
    url = (p.get("url") or {}).get("report") or f"https://www.gdacs.org/report.aspx?eventid={eid}&episodeid={epi}&eventtype=TC"
    return {
        "id": eid, "episode": epi, "name": nice_name(p), "title": p.get("name"), "source": source,
        "alert": p.get("alertlevel"), "current": str(p.get("iscurrent")).lower() == "true",
        "lat": round(lat, 3) if lat is not None else None, "lon": round(lon, 3) if lon is not None else None,
        "basin": basin(lat, lon) if lat is not None else None,
        "status": (last or {}).get("status") or "", "kmh": now_kmh, "max_kmh": round(sev) if sev else None,
        "pressure": (last or {}).get("p"), "cat": au_category(mean_now), "max_cat": au_category(mean_max),
        "one_minute": scale != 1.0, "motion": motion,
        "from": p.get("fromdate"), "to": p.get("todate"), "updated": p.get("datemodified"),
        "countries": [c.get("countryname") for c in p.get("affectedcountries") or [] if c.get("countryname")] or ([p["country"]] if p.get("country") else []),
        "track": pts, "forecast": geo["fc"], "zones": geo["zones"], "link": url,
    }


async def storms(client: httpx.AsyncClient, days_back=14, keep_ended_h=48):
    now = datetime.now(timezone.utc)
    params = {"eventlist": "TC", "fromDate": (now - timedelta(days=days_back)).strftime("%Y-%m-%d"),
              "toDate": (now + timedelta(days=1)).strftime("%Y-%m-%d"), "alertlevel": "green;orange;red"}
    data = await _get(client, f"{API}/events/geteventlist/SEARCH", params)
    feats = (data or {}).get("features") or []
    out, live = [], set()
    for f in feats:
        p = f.get("properties") or {}
        try:
            eid, epi = int(p["eventid"]), int(p.get("episodeid") or 0)
        except (KeyError, TypeError, ValueError):
            continue
        current = str(p.get("iscurrent")).lower() == "true"
        to = _parse_time(p.get("todate"))
        if not current and (to is None or now - to > timedelta(hours=keep_ended_h)):
            continue
        lon_c, lat_c = ((f.get("geometry") or {}).get("coordinates") or [None, None])[:2]
        if not in_region(lat_c, lon_c, margin=15):       # far away (Atlantic, Japan...): don't even fetch its track
            continue
        live.add((eid, epi))
        try:
            s = await storm(client, f)
            if near_australia(s):
                out.append(s)
        except Exception as e:
            log.warning("GDACS storm %s failed: %s", eid, e)
    for cache in (_geo, _tl):              # forget advisories that are no longer listed
        for k in [k for k in cache if k not in live]:
            del cache[k]
    out.sort(key=lambda s: (not s["current"], -(s["max_kmh"] or 0)))
    return out


# ---------------------------------------------------------------- distances (for alerts and the panel)
def km(la1, lo1, la2, lo2):
    dlo = ((lo2 - lo1 + 540) % 360 - 180) * math.cos(math.radians((la1 + la2) / 2))
    return math.hypot((la2 - la1) * 111.11, dlo * 111.11)


def closest_approach(s, plat, plon):
    """Nearest the forecast track comes to the point: (km, hours from now or None)."""
    line = [[s["lat"], s["lon"]]] + [p for p in s.get("forecast") or [] if km(p[0], p[1], s["lat"], s["lon"]) > 1] if s.get("lat") is not None else s.get("forecast") or []
    if not line:
        return None, None
    best, along, best_along = None, 0.0, 0.0
    for i in range(len(line)):
        a = line[i]
        b = line[i + 1] if i + 1 < len(line) else a
        seg = km(a[0], a[1], b[0], b[1])
        n = max(1, int(seg / 10))
        for j in range(n + 1):
            f = j / n
            la, lo = a[0] + (b[0] - a[0]) * f, a[1] + (b[1] - a[1]) * f
            d = km(la, lo, plat, plon)
            if best is None or d < best:
                best, best_along = d, along + seg * f
        along += seg
    spd = (s.get("motion") or {}).get("kmh")
    hrs = best_along / spd if spd and spd >= 3 and best_along > 0 else (0 if best_along == 0 else None)
    return best, hrs


def in_ring(lat, lon, ring):
    inside = False
    j = len(ring) - 1
    for i in range(len(ring)):
        yi, xi = ring[i]
        yj, xj = ring[j]
        if (yi > lat) != (yj > lat) and lon < (xj - xi) * (lat - yi) / (yj - yi + 1e-12) + xi:
            inside = not inside
        j = i
    return inside


def zone_at(s, lat, lon):
    """The strongest wind swath (km/h) that covers the point, or 0."""
    best = 0
    for z in s.get("zones") or []:
        if any(in_ring(lat, lon, r) for r in z["rings"]):
            best = max(best, z["kmh"])
    return best
