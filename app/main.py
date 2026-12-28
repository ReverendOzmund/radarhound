"""Radarhound - self-hosted radar + weather workstation.

Polls BoM radar loop pages, archives every frame to disk (so loops can run
far longer than BoM's 7 frames), and proxies BoM observations and Open-Meteo
forecasts with caching. All data sources are free and need no API keys.
"""
import asyncio
import ftplib
import hashlib
import hmac
import json
import logging
import math
import os
import re
import time
from contextlib import asynccontextmanager
from datetime import datetime, timedelta, timezone
from pathlib import Path
from urllib.parse import quote

import httpx
from fastapi import FastAPI, HTTPException, Query, Request
from fastapi.concurrency import run_in_threadpool
from fastapi.middleware.gzip import GZipMiddleware
from fastapi.responses import FileResponse, Response
from fastapi.staticfiles import StaticFiles

from . import archive, bomftp, bomwarn, cyclones, derived, dustdevil, extras, heat, himawari, lightning, national, nowcast, satellite, speech, verify, warnings_engine as wxw
from zoneinfo import ZoneInfo
import numpy as np

log = logging.getLogger("radarhound")
logging.getLogger("httpx").setLevel(logging.WARNING)
logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(message)s")

# ---------------------------------------------------------------- config
def env_list(name, default):
    return [x.strip() for x in os.getenv(name, default).split(",") if x.strip()]

BOM = os.getenv("BOM_BASE", "https://reg.bom.gov.au")
# where BoM data (radar, warnings, observations) comes from: "ftp" (BoM's anonymous FTP feed, the channel
# BoM offers for automated access), "web" (the website, which blocks busy addresses with 403s) or "auto"
# (FTP, falling back to the website while FTP is unreachable)
RADAR_SOURCE = os.getenv("BOM_SOURCE", os.getenv("RADAR_SOURCE", "auto")).lower()
RADARS = env_list("RADARS", "70")
PRODUCTS = env_list("PRODUCTS", "4,3,2,1,I,A,B,C,D")
POLL_SECONDS = int(os.getenv("POLL_SECONDS", "120"))
RETENTION_HOURS = float(os.getenv("RETENTION_HOURS", "48"))
STATIONS = env_list("STATIONS", "IDW60901.94608,IDW60901.94151,IDW60901.94602")
OBS_MAP_PRODUCT = os.getenv("OBS_MAP_PRODUCT", "IDW60920")
WXWARN = os.getenv("RADARHOUND_WARNINGS", os.getenv("WXDECK_WARNINGS", "on")).lower() not in ("0", "off", "false", "no")
NATIONAL = os.getenv("NATIONAL", "on").lower() not in ("0", "off", "false", "no")
NATIONAL_POLL = int(os.getenv("NATIONAL_POLL_SECONDS", "360"))
ALL_OBS = ["IDW60920", "IDN60920", "IDV60920", "IDQ60920", "IDS60920", "IDT60920", "IDD60920"]
ALL_WARNINGS = ["IDZ00060.warnings_wa", "IDZ00054.warnings_nsw", "IDZ00059.warnings_vic", "IDZ00056.warnings_qld",
                "IDZ00057.warnings_sa", "IDZ00058.warnings_tas", "IDZ00055.warnings_nt", "IDZ00085.warnings_act"]
WARNINGS_FEED = os.getenv("WARNINGS_FEED", "IDZ00060.warnings_wa")       # BoM public warnings RSS for your state
# BoM forecast districts / areas that count as "near home" for BoM warnings, e.g. "Lower West,Perth Metropolitan"
# (towns within the alert distance of home are matched automatically as well)
BOM_AREAS = [a.strip().lower() for a in os.getenv("BOM_AREAS", "").split(",") if a.strip()]   # state-wide latest obs (WA); IDN/IDV/IDQ/IDS/IDT/IDD60920 elsewhere
HOME = {
    "name": os.getenv("HOME_NAME", "Home"),
    "lat": float(os.getenv("HOME_LAT", "-31.95")),
    "lon": float(os.getenv("HOME_LON", "115.86")),
}
TZ_NAME = os.getenv("TZ_NAME", "Australia/Perth")
SETTINGS_FILE = Path(os.getenv("DATA_DIR", "/data")) / "settings.json"
CASES: list = []
SPOTS: list = []
REPORTS: list = []
OBS_SOUNDING_STATION = os.getenv("OBS_SOUNDING_STATION", "94610")   # Perth Airport radiosonde


def valid_point(x: dict) -> bool:
    try:
        lat, lon = float(x["lat"]), float(x["lon"])
    except (KeyError, TypeError, ValueError):
        return False
    return math.isfinite(lat) and math.isfinite(lon) and -90 <= lat <= 90 and -180 <= lon <= 180


def load_settings():
    """Settings changed in the UI (e.g. home) live in the data volume and override the env defaults."""
    try:
        saved = json.loads(SETTINGS_FILE.read_text())
        if isinstance(saved.get("home"), dict):
            h = saved["home"]
            if valid_point(h):
                HOME.update(name=str(h["name"])[:40], lat=float(h["lat"]), lon=float(h["lon"]))
        if isinstance(saved.get("cases"), list):
            CASES[:] = saved["cases"]
        if isinstance(saved.get("spots"), list):
            SPOTS[:] = [x for x in saved["spots"] if isinstance(x, dict) and "id" in x and valid_point(x)]
        if isinstance(saved.get("reports"), list):
            REPORTS[:] = [x for x in saved["reports"] if isinstance(x, dict) and valid_point(x)
                          and (x.get("size") is None or (isinstance(x["size"], (int, float)) and math.isfinite(x["size"])))]
        if isinstance(saved.get("radars"), list) and saved["radars"]:
            RADARS[:] = [str(r) for r in saved["radars"] if str(r).isdigit()]
    except FileNotFoundError:
        pass
    except Exception as e:
        log.warning("ignoring bad settings.json: %s", e)


def save_settings():
    SETTINGS_FILE.parent.mkdir(parents=True, exist_ok=True)
    tmp = SETTINGS_FILE.with_suffix(".tmp")
    tmp.write_text(json.dumps({"home": HOME, "cases": CASES, "radars": RADARS, "spots": SPOTS, "reports": REPORTS}, indent=2))
    tmp.replace(SETTINGS_FILE)
DATA = Path(os.getenv("DATA_DIR", "/data"))
FRAMES = DATA / "frames"
LAYERS = DATA / "layers"
STATIC = Path(__file__).parent / "static"
# ---------------------------------------------------------------- version and update check
# app/static/version.json is the one place the version lives: the server reads it, phone mode carries it,
# and every Radarhound server checks the copy on GitHub's main branch to say when a new version is out.
try:
    VERSION_INFO = json.loads((STATIC / "version.json").read_text())
except (OSError, ValueError):
    VERSION_INFO = {"version": "0", "app": "0"}
UPDATE_URL = os.getenv("UPDATE_URL", "https://raw.githubusercontent.com/ReverendOzmund/radarhound/main/app/static/version.json")
UPDATE_CHECK = os.getenv("UPDATE_CHECK", "on").lower() not in ("off", "0", "false", "no")
INSTALL_KIND = os.getenv("RADARHOUND_INSTALL", "docker")      # "desktop" from the Linux desktop installer
LATEST = {"info": None, "checked": None, "error": None}


def _ver(v):
    """'2.10.1' -> (2, 10, 1); anything unreadable sorts first."""
    try:
        return tuple(int(x) for x in str(v).split("-")[0].split("."))
    except ValueError:
        return (0,)
# heat map: each station's temperature over the last 30 hours (for "change since yesterday")
HEAT_HISTORY = os.getenv("HEAT_HISTORY", "on").lower() not in ("0", "off", "false", "no")
HEAT_HIST = heat.History(DATA / "heat_history.json")
# tropical cyclones around Australia (GDACS): set CYCLONES=off to stop fetching them
CYCLONES = os.getenv("CYCLONES", "on").lower() not in ("0", "off", "false", "no")
CYCLONE_ALERT_KM = float(os.getenv("CYCLONE_ALERT_KM", "600"))     # a cyclone this close (or forecast within half of it) alerts
UA = {"User-Agent": "Mozilla/5.0 (compatible; Radarhound personal dashboard)"}

PRODUCT_LABELS = {
    "4": "64 km", "3": "128 km", "2": "256 km", "1": "512 km",
    "I": "Doppler wind", "A": "Rain 5 min", "B": "Rain 1 h",
    "C": "Rain since 9am", "D": "Rain 24 h",
}
KM_DIGIT = {64: "4", 128: "3", 256: "2", 512: "1"}
SUFFIX_KM = {"4": 64, "3": 128, "2": 256, "1": 512, "I": 128, "A": 128, "B": 128, "C": 128, "D": 128}
SUFFIX_TYPE = {"I": "2", "A": "1", "B": "1", "C": "1", "D": "1"}      # 0 reflectivity, 1 rainfall, 2 Doppler
# every BoM radar's name and position (the FTP feed only has the images)
SITES = {r["id"]: {"id": r["id"], "name": r["n"], "lat": r["la"], "lon": r["lo"], "state": r.get("st")}
         for r in json.loads((Path(__file__).parent / "radar_sites.json").read_text())}
LAYER_NAMES = ("background", "topography", "range", "locations")
FRAME_RE = re.compile(r"^([A-Z]{3}\w*)\.T\.(\d{12})\.png$")

# runtime state
radars: dict = {}     # "70" -> {id, name, lat, lon}
products: dict = {}   # "IDR703" -> {pid, radar, suffix, label, km, type, layer_id, available, error, last_ok}
cache: dict = {}      # key -> (expires_ts, value)


# ---------------------------------------------------------------- helpers
def frame_time(fname: str):
    m = FRAME_RE.match(fname)
    if not m:
        return None
    return datetime.strptime(m.group(2), "%Y%m%d%H%M").replace(tzinfo=timezone.utc)


def is_png(b: bytes) -> bool:
    return b[:8] == b"\x89PNG\r\n\x1a\n"


async def fetch_bytes(client: httpx.AsyncClient, url: str):
    r = await client.get(url)
    if r.status_code != 200:
        return None
    return r.content


def write_atomic(path: Path, data: bytes):
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_suffix(path.suffix + ".part")
    tmp.write_bytes(data)
    tmp.replace(path)


_inflight: dict = {}


class Partial:
    """Returned by a cached() loader when some of its sources failed: the value is used, but only kept
    for a minute so a BoM or Open-Meteo hiccup doesn't hide warnings or stations for the full TTL."""
    def __init__(self, value):
        self.value = value


async def cached(key: str, ttl: int, fn):
    """Cache a fetch for `ttl` seconds. Requests for the same key while it's being fetched share that one
    fetch (several panes or the warning engine asking at once must not double Open-Meteo usage). The
    fetch runs as its own task, so one browser disconnecting doesn't cancel it for everyone else."""
    hit = cache.get(key)
    if hit and hit[0] > time.time():
        return hit[1]
    task = _inflight.get(key)
    if task is None:
        async def run():
            value = await fn()
            keep = ttl
            if isinstance(value, Partial):
                value, keep = value.value, min(ttl, 60)
            cache[key] = (time.time() + keep, value)
            return value
        task = asyncio.create_task(run())
        _inflight[key] = task
        task.add_done_callback(lambda t: (_inflight.pop(key, None), t.cancelled() or t.exception()))
        if len(cache) > 500:       # drop expired entries now and then
            now = time.time()
            for k in [k for k, v in cache.items() if v[0] < now]:
                cache.pop(k, None)
    return await asyncio.shield(task)


# ---------------------------------------------------------------- radar poller
_layer_missing: dict = {}       # layer file -> time we last found it missing (many radars lack a 64 or 512 km set)


async def ensure_layers(client, layer_id: str):
    for name in LAYER_NAMES:
        p = LAYERS / f"{layer_id}.{name}.png"
        if p.exists() and time.time() - p.stat().st_mtime < 7 * 86400:
            continue
        if time.time() - _layer_missing.get(p.name, 0) < 86400:
            continue                      # don't re-ask BoM for a file it doesn't have every poll cycle
        b = None
        if RADAR_SOURCE != "web" and time.time() >= _ftp_down_until:
            try:
                b = await bomftp.aget(f"{bomftp.TRANSP_DIR}/{layer_id}.{name}.png")
            except Exception:
                b = None
        if not (b and is_png(b)):
            b = await fetch_bytes(client, f"{BOM}/products/radar_transparencies/{layer_id}.{name}.png")
        if b and is_png(b):
            write_atomic(p, b)
        else:
            _layer_missing[p.name] = time.time()
        await asyncio.sleep(0.2)


async def poll_product(client, rid: str, suffix: str, listing=None):
    pid = f"IDR{rid}{suffix}"
    info = products.setdefault(pid, {
        "pid": pid, "radar": rid, "suffix": suffix,
        "label": PRODUCT_LABELS.get(suffix, suffix),
        "km": None, "type": None, "layer_id": None,
        "available": False, "error": None, "last_ok": None,
    })
    site = SITES.get(rid)
    rad = radars.setdefault(rid, {"id": rid, "name": site["name"] if site else f"Radar {rid}",
                                  "lat": site["lat"] if site else None, "lon": site["lon"] if site else None})
    if listing is not None:
        await poll_product_ftp(client, info, rad, listing)
        return
    try:
        r = await client.get(f"{BOM}/products/{pid}.loop.shtml")
        if r.status_code != 200:
            info.update(available=False, error=f"HTTP {r.status_code}")
            return
        html = r.text
        names = re.findall(r'theImageNames\[\d+\]\s*=\s*"(/radar/[^"]+\.png)"', html)
        km = re.search(r"^\s*Km\s*=\s*(\d+)", html, re.M)
        typ = re.search(r'var type\s*=\s*"(\d)"', html)
        lat = re.search(r'var lat\s*=\s*(-?[\d.]+)', html)
        lon = re.search(r'var lon\s*=\s*(-?[\d.]+)', html)
        title = re.search(r"<h1>\s*\d+\s*km\s+(?:composite\s+)?(.+?)\s+Radar Loop", html)

        if km:
            info["km"] = int(km.group(1))
            info["layer_id"] = f"IDR{rid}{KM_DIGIT.get(info['km'], '3')}"
        if typ:
            info["type"] = typ.group(1)
        if lat and lon:
            rad["lat"], rad["lon"] = float(lat.group(1)), float(lon.group(1))
        if title and suffix in "4321" and not site:
            rad["name"] = title.group(1)

        if not names:
            info.update(available=False, error="no frames listed")
            return

        for path in names:
            fname = path.rsplit("/", 1)[-1]
            dest = FRAMES / pid / fname
            if dest.exists():
                continue
            b = await fetch_bytes(client, f"{BOM}{path}")
            if b and is_png(b):
                write_atomic(dest, b)
            await asyncio.sleep(0.15)

        if info["layer_id"]:
            await ensure_layers(client, info["layer_id"])
        info.update(available=True, error=None, last_ok=datetime.now(timezone.utc).isoformat())
    except Exception as e:  # keep polling other products
        info.update(error=str(e))
        log.warning("poll %s failed: %s", pid, e)


_listing_ok = [True]
_bg_tasks: set = set()


def _keep_task(t):
    """Hold a reference to a fire-and-forget task so it isn't garbage-collected mid-run."""
    _bg_tasks.add(t)
    t.add_done_callback(_bg_tasks.discard)
    return t
FTP_MAX_NEW = 36           # at most this many frames per product per cycle (3 hours of 5-minute frames)
_ftp_down_until = 0.0


async def radar_listing():
    """This cycle's file list of BoM's FTP radar folder, or None to use the radar web pages instead."""
    global _ftp_down_until
    if RADAR_SOURCE == "web" or (RADAR_SOURCE == "auto" and time.time() < _ftp_down_until):
        return None
    try:
        names = await bomftp.alist()
        _listing_ok[0] = True
        return names
    except Exception as e:
        if RADAR_SOURCE == "ftp":
            log.warning("BoM FTP listing failed: %s", e)
            _listing_ok[0] = False          # products keep their state this cycle instead of all going "unavailable"
            return []
        _ftp_down_until = time.time() + 600
        log.warning("BoM FTP unreachable (%s); using the radar web pages for 10 minutes", e)
        return None


async def bom_fwo(name: str) -> bytes:
    """A BoM /fwo/ product (warnings RSS, state observations, warning text): FTP first, then the website."""
    err = None
    if RADAR_SOURCE != "web" and time.time() >= _ftp_down_until:
        try:
            return await bomftp.aget(f"{bomftp.FWO_DIR}/{name}")
        except Exception as e:
            err = e
            if RADAR_SOURCE == "ftp":
                raise
    r = await app.state.http.get(f"{BOM}/fwo/{name}")
    if r.status_code != 200 and err is not None:
        raise RuntimeError(f"BoM FTP: {err}; website: HTTP {r.status_code}")
    r.raise_for_status()
    return r.content


async def bom_warnings(feed: str):
    """One state's current BoM warnings: built from the FTP feed's warning products (the website's RSS
    isn't on FTP), or the website RSS when FTP isn't in use or hasn't loaded yet."""
    fresh = bool(bomwarn.state.get("last")) and time.time() - bomwarn.state["last"] < 900
    if RADAR_SOURCE == "ftp" or (RADAR_SOURCE == "auto" and fresh):
        return bomwarn.items(feed)
    return await extras.warnings(app.state.http, BOM, feed)


def warning_feeds():
    return ALL_WARNINGS if NATIONAL else [WARNINGS_FEED]


async def poll_product_ftp(client, info: dict, rad: dict, listing: list):
    pid, suffix = info["pid"], info["suffix"]
    info["km"] = SUFFIX_KM.get(suffix, 128)
    info["type"] = SUFFIX_TYPE.get(suffix, "0")
    info["layer_id"] = f"IDR{info['radar']}{KM_DIGIT.get(info['km'], '3')}"
    names = bomftp.frames_for(pid, listing)
    if not names:
        if not _listing_ok[0]:
            info["error"] = "BoM FTP listing failed this cycle"
        else:
            info.update(available=False, error="not on BoM's FTP feed")
        return
    cutoff = datetime.now(timezone.utc) - timedelta(hours=RETENTION_HOURS)
    todo = [n for n in names if not (FRAMES / pid / n).exists() and (frame_time(n) or cutoff) > cutoff][-FTP_MAX_NEW:]
    try:
        for n in todo:
            try:
                b = await bomftp.aget(f"{bomftp.RADAR_DIR}/{n}")
            except ftplib.error_perm:          # rotated off BoM's server since the listing: skip it
                continue
            if is_png(b):
                write_atomic(FRAMES / pid / n, b)
        await ensure_layers(client, info["layer_id"])
        info.update(available=True, error=None, last_ok=datetime.now(timezone.utc).isoformat())
    except Exception as e:
        info.update(error=f"FTP: {e}", available=any((FRAMES / pid).glob("*.png")) if (FRAMES / pid).exists() else False)
        log.warning("FTP poll %s failed: %s", pid, e)


def prune(fol=None, nat=None):
    """Runs in a worker thread: `fol` (followed radars) and `nat` (national suffixes) are snapshots taken on
    the event loop, so nothing here iterates dicts the loop is changing."""
    cutoff = datetime.now(timezone.utc) - timedelta(hours=RETENTION_HOURS)
    if not FRAMES.exists():
        return
    fol = list(followed()) if fol is None else fol
    nat = {rid: v.get("suffix", "1") for rid, v in list(national.state["radars"].items())} if nat is None else nat
    # radars' 512 km composites fetched only for the national mosaic are needed for an hour at most
    mosaic_only = {f"IDR{rid}{suf}" for rid, suf in nat.items()}
    keep = {f"IDR{rid}{suf}" for rid in fol for suf in (PRODUCTS if rid in RADARS else AUTO_PRODUCTS)}
    short = datetime.now(timezone.utc) - timedelta(hours=2)
    # radars followed only for storms or the seamless map keep 6 hours, not the full retention
    mine = {f"IDR{rid}{suf}" for rid in RADARS for suf in PRODUCTS}
    six = datetime.now(timezone.utc) - timedelta(hours=min(6, RETENTION_HOURS))
    for d in FRAMES.iterdir():
        if d.name in mosaic_only and d.name not in keep:
            cut = short
        elif d.name.startswith("IDR") and d.name not in mine:
            cut = six
        else:
            cut = cutoff
        for f in d.glob("*.png"):
            t = frame_time(f.name)
            if t and t < cut:
                f.unlink(missing_ok=True)


AUTO_RADARS: dict = {}            # radar id -> expiry (epoch s): followed on demand or by the warning engine
AUTO_PRODUCTS = ["3", "2", "I"]     # 128 km + 256 km reflectivity (seamless map fills gaps) and Doppler wind


def followed():
    now = time.time()
    for k in [k for k, t in AUTO_RADARS.items() if t < now]:
        del AUTO_RADARS[k]
    return list(RADARS) + [r for r in AUTO_RADARS if r not in RADARS]


def follow(rid: str, hours: float = 3):
    if rid not in RADARS:
        AUTO_RADARS[rid] = max(AUTO_RADARS.get(rid, 0), time.time() + hours * 3600)


async def poll_now(rid: str):
    async with httpx.AsyncClient(headers=UA, timeout=20, follow_redirects=True) as client:
        listing = await radar_listing()
        for suf in (PRODUCTS if rid in RADARS else AUTO_PRODUCTS):
            try:
                await poll_product(client, rid, suf, listing)
            except Exception as e:
                log.warning("poll %s%s failed: %s", rid, suf, e)
        for digit in "4321":
            try:
                await ensure_layers(client, f"IDR{rid}{digit}")
            except Exception as e:
                log.warning("basemap IDR%s%s failed: %s", rid, digit, e)


async def poller():
    async with httpx.AsyncClient(headers=UA, timeout=20, follow_redirects=True) as client:
        while True:
            start = time.time()
            # every step is guarded: one network hiccup (Wi-Fi drop, PC waking from sleep, BoM refusing a
            # request) must never stop the poller, the warning engine or pruning for good
            listing = await radar_listing()
            for rid in followed():
                for suf in (PRODUCTS if rid in RADARS else AUTO_PRODUCTS):
                    try:
                        await poll_product(client, rid, suf, listing)
                    except Exception as e:
                        log.warning("poll IDR%s%s failed: %s", rid, suf, e)
                    await asyncio.sleep(0.3 if listing is None else 0)
                for digit in "4321":  # basemaps for every range, used by the raw volume viewer
                    try:
                        await ensure_layers(client, f"IDR{rid}{digit}")
                    except Exception as e:
                        log.warning("basemap IDR%s%s failed: %s", rid, digit, e)
            for name, job in (("prune", lambda: run_in_threadpool(prune, list(followed()),
                                                                  {r: v.get("suffix", "1") for r, v in list(national.state["radars"].items())})),
                              ("warnings", run_warnings if WXWARN else None),
                              ("satellite prune", lambda: run_in_threadpool(satellite.prune, DATA, max(RETENTION_HOURS, 24))),
                              ("himawari prune", lambda: run_in_threadpool(himawari.prune, DATA, max(RETENTION_HOURS, 24)))):
                if job is None:
                    continue
                try:
                    await job()
                except Exception:
                    log.exception("%s step failed", name)
            log.info("poll cycle done in %.1fs", time.time() - start)
            await asyncio.sleep(max(10, POLL_SECONDS - (time.time() - start)))


async def run_warnings():
    """Radarhound's own radar-indicated warnings for each followed radar (and the national mosaic), plus
    model-based watches every 6 hours."""
    tz = ZoneInfo(TZ_NAME)
    # every BoM radar's position, so storms can be matched to the nearest Doppler
    wxw.state["radar_sites"] = {k: (v["lat"], v["lon"], v.get("name") or k)
                                for k, v in national.state["radars"].items() if v.get("lat") is not None}
    await refresh_env()
    for rid in followed():
        r = radars.get(rid)
        p3 = products.get(f"IDR{rid}3")
        if not r or r.get("lat") is None or not p3 or not p3.get("available"):
            continue
        dop = f"IDR{rid}I" if products.get(f"IDR{rid}I", {}).get("available") else None
        try:
            await run_in_threadpool(wxw.run_source, rid, r["lat"], r["lon"], f"IDR{rid}3", p3.get("km") or 128, dop,
                                    FRAMES, DATA, dict(HOME), tz)
        except Exception as e:
            log.warning("warning engine failed for %s: %s", rid, e)
    await refresh_local_env()
    if NATIONAL:
        try:
            await run_in_threadpool(wxw.run_source, national.PID, national.LAT0, national.LON0, national.PID, national.HALF_KM,
                                    None, FRAMES, DATA, dict(HOME), tz)
        except Exception as e:
            log.warning("warning engine failed for national: %s", e)
        # storms the national mosaic flags get their nearest radar's live Doppler from the next cycle on
        # (only storms backed by lightning or a warning, and at most 4 extra radars at a time)
        warned = {(round(w["lat"], 1), round(w["lon"], 1)) for w in wxw.state["active"].values() if w.get("source") == national.PID}
        picks = []
        for st in wxw.state["storms"].get(national.PID, []):
            t = st.get("threat") or {}
            if not st.get("nearest_radar") or st["nearest_radar"]["km"] > 150:
                continue
            if st["lightning"] >= 3 or (round(st["lat"], 1), round(st["lon"], 1)) in warned or t.get("supercell") in ("moderate", "high"):
                picks.append((-(st["lightning"] + st["dbz"]), st["nearest_radar"]["id"]))
        for _, rid in sorted(picks):
            if rid in AUTO_RADARS or len([r for r in AUTO_RADARS if r not in RADARS]) < 4:
                follow(rid, 2)
    try:
        bom = [{"id": b["id"], "title": b["title"], "text": b["title"] + " " + _bom_area_text(b["body"], b["kind"])}
               for b in await bom_severe() if b["kind"] in ("thunderstorm", "severe weather")]
        await run_in_threadpool(verify.record, DATA, list(wxw.state["active"].values()), bom,
                                 [r for r in REPORTS if r.get("kind") != "dustdevil"])     # dust devils aren't storm reports
    except Exception:
        log.exception("verification log failed")


LOCAL_ENV: dict = {}       # (lat, lon) rounded -> {"svr", "lat0", "lon0", "t"}: 50 km grids around active storms


async def refresh_local_env():
    """The regional model grid is coarse (100-430 km). Around active storm clusters fetch a fine 7 x 7 grid
    (50 km spacing, ~100 Open-Meteo calls) every 3 hours, so ratings use the environment the storm sees."""
    strong = [st for lst in wxw.state["storms"].values() for st in lst if st["dbz"] >= 55]
    now = time.time()
    for k in [k for k, v in LOCAL_ENV.items() if now - v["t"] > 3 * 3600]:
        del LOCAL_ENV[k]
    for st in strong:
        if any(abs(st["lat"] - v["lat0"]) < 1.2 and abs(st["lon"] - v["lon0"]) < 1.4 for v in LOCAL_ENV.values()):
            continue
        if len(LOCAL_ENV) >= 4:
            break
        key = (round(st["lat"]), round(st["lon"]))
        try:
            g = await extras.forecast_grid(app.state.http, key[0], key[1], TZ_NAME, "best", "svr", 150, 7)
            LOCAL_ENV[key] = {"svr": g, "lat0": key[0], "lon0": key[1], "t": now}
        except Exception as e:
            log.warning("local storm environment failed: %s", e)
            break
    wxw.state["env_local"] = list(LOCAL_ENV.values())


async def refresh_env():
    try:   # the warning engine names towns from this list, so keep it matching the current coverage
        await extras.towns(app.state.http, DATA, map_centres())
    except Exception:
        pass
    if time.time() - wxw.state["watch_time"] > 6 * 3600:
        wxw.state["watch_time"] = time.time()
        region = national.PID if NATIONAL else (RADARS[0] if RADARS else None)
        try:
            lat, lon = radar_point(region)
            half = 2600 if region == national.PID else extras.FC_HALF
            sfc = await cached(f"fcgrid|{region}|best|sfc", 3 * 3600,
                               lambda: extras.forecast_grid(app.state.http, lat, lon, TZ_NAME, "best", "sfc", half))
            svr = await cached(f"fcgrid|{region}|best|svr", 3 * 3600,
                               lambda: extras.forecast_grid(app.state.http, lat, lon, TZ_NAME, "best", "svr", half))
            wxw.state["watches"] = await run_in_threadpool(wxw.build_watches, region, sfc, svr, lat, lon, 12, wxw.state.get("watches"))
            wxw.state["env"] = {"svr": svr, "lat0": lat, "lon0": lon}
        except Exception as e:
            wxw.state["watch_time"] = time.time() - 5.5 * 3600      # retry in 30 minutes
            log.warning("watch build failed: %s", e)
    try:
        await run_in_threadpool(wxw.save_state, DATA)
    except Exception as e:
        log.warning("couldn't save warning state: %s", e)


@asynccontextmanager
async def lifespan(app):
    load_settings()
    FRAMES.mkdir(parents=True, exist_ok=True)
    try:
        wxw.load_state(DATA)                  # storms already warned about stay quiet after a restart
    except Exception as e:
        log.warning("couldn't load warning state: %s", e)
    LAYERS.mkdir(parents=True, exist_ok=True)
    app.state.http = httpx.AsyncClient(headers=UA, timeout=60, follow_redirects=True)
    app.state.strikes = lightning.Store(DATA / "lightning.sqlite")
    async def voice_bg():
        try:
            await speech.ensure_voice(DATA)
        except Exception as e:
            log.warning("alert voice download failed (alerts will use the device's own voice): %s", e)
    tasks = [
        asyncio.create_task(voice_bg()),
        *( [asyncio.create_task(national.run(app.state.http, BOM, FRAMES, NATIONAL_POLL, radar_listing, SITES))] if NATIONAL else []),
        asyncio.create_task(poller()),
        *([asyncio.create_task(update_checker())] if UPDATE_CHECK else []),
        *( [asyncio.create_task(bomwarn.run(DATA, warning_feeds, ftp_ok=lambda: time.time() >= _ftp_down_until))] if RADAR_SOURCE != "web" else []),
        asyncio.create_task(lightning.collector(app.state.strikes, lightning_centres)),
        asyncio.create_task(sightings_backfill()),
        *( [asyncio.create_task(heat_history_loop())] if HEAT_HISTORY else []),
    ]
    yield
    for t in tasks:
        t.cancel()
    await app.state.http.aclose()


def map_centres():
    """Area for towns, roads and fires: the whole continent when the national view is on, so following
    extra radars for the seamless map doesn't trigger rebuilds."""
    if NATIONAL:
        return [(HOME["lat"], HOME["lon"]), (national.LAT0, national.LON0, 2900)]
    return lightning_centres()


def lightning_centres():
    pts = [(HOME["lat"], HOME["lon"])]
    pts += [(r["lat"], r["lon"]) for r in radars.values() if r.get("lat") is not None]
    if NATIONAL:
        pts.append((national.LAT0, national.LON0, 2900))     # the whole continent
    return pts


app = FastAPI(title="Radarhound", lifespan=lifespan)

NO_GZIP = ("/frames/", "/layers/", "/api/sat/", "/api/natbase", "/api/satcoast", "/static/downloads", "/app/radarhound.apk", "/static/icon",
           "/api/speech", "/api/loop/")       # already-compressed images, and audio that players fetch in byte ranges


class FastDelivery:
    """Compress what compresses (JSON, JS, CSS, radar sweeps) but not PNGs or the APK, and let browsers
    keep files that never change: versioned app files for a year, timestamped radar frames for a day."""

    def __init__(self, app):
        self.app = app
        self.gz = GZipMiddleware(app, minimum_size=1024)

    async def __call__(self, scope, receive, send):
        if scope["type"] != "http":
            return await self.app(scope, receive, send)
        path, query = scope["path"], scope.get("query_string", b"")
        cache = None
        if path.startswith("/static/") and b"v=" in query:
            cache = b"public, max-age=31536000, immutable"
        elif path.startswith(("/frames/", "/layers/")):
            cache = b"public, max-age=86400, immutable"

        async def send_with_cache(msg):
            # only successes get the immutable header -- a 404 for a frame that hasn't landed yet must not be
            # cached for a day, or the client shows a broken image long after the file exists
            if cache and msg["type"] == "http.response.start" and msg.get("status", 200) < 400:
                msg["headers"] = [h for h in msg.get("headers", []) if h[0].lower() != b"cache-control"] + [(b"cache-control", cache)]
            await send(msg)
        inner = self.app if path.startswith(NO_GZIP) else self.gz
        await inner(scope, receive, send_with_cache)


app.add_middleware(FastDelivery)

# ---------------------------------------------------------------- optional password (before going public)
PASSWORD = os.getenv("RADARHOUND_PASSWORD", os.getenv("WXDECK_PASSWORD", ""))   # old name still works
AUTH_OPEN = ("/login", "/static/icon-", "/static/logo.svg", "/static/manifest.json", "/static/style.css", "/app", "/static/downloads/", "/favicon")


def _auth_token():
    return hmac.new(PASSWORD.encode(), b"radarhound-login-v1", hashlib.sha256).hexdigest()


class PasswordGate:
    """With RADARHOUND_PASSWORD set, everything needs the login cookie (browsers, the app's web view) or the
    password in an X-Radarhound-Key header (the app's background alert service)."""

    def __init__(self, app):
        self.app = app

    async def __call__(self, scope, receive, send):
        if scope["type"] != "http" or not PASSWORD or scope["path"].startswith(AUTH_OPEN):
            return await self.app(scope, receive, send)
        headers = {k.decode().lower(): v.decode(errors="ignore") for k, v in scope.get("headers", [])}
        cookies = {}
        for part in headers.get("cookie", "").split(";"):
            if "=" in part:
                k, v = part.strip().split("=", 1)
                cookies[k] = v
        ok = hmac.compare_digest(cookies.get("radarhound_auth", "").encode(), _auth_token().encode()) or \
            hmac.compare_digest((headers.get("x-radarhound-key") or headers.get("x-wxdeck-key", "")).encode(), PASSWORD.encode())
        if ok:
            return await self.app(scope, receive, send)
        path = scope["path"]
        if path.startswith(("/api/", "/frames/", "/layers/")):
            resp = Response('{"detail":"login needed"}', status_code=401, media_type="application/json")
        else:
            resp = Response(status_code=302, headers={"Location": "/login?next=" + quote(path)})
        await resp(scope, receive, send)


app.add_middleware(PasswordGate)

LOGIN_HTML = """<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Radarhound login</title><style>
:root{color-scheme:dark}body{margin:0;min-height:100vh;display:grid;place-items:center;background:#0f1a20;color:#d6e2e4;font-family:"Segoe UI",Roboto,system-ui,sans-serif}
form{background:#15232b;border:1px solid #263b44;border-radius:14px;padding:24px;width:min(340px,90vw)}
h1{color:#f2a93b;margin:0 0 14px;font-size:26px}input,button{width:100%;box-sizing:border-box;font-size:17px;padding:12px;border-radius:10px}
input{background:#1b2c35;color:#d6e2e4;border:1px solid #263b44}button{margin-top:12px;border:0;background:#f2a93b;color:#0f1a20;font-weight:600}
p{color:#ef6f5c;min-height:20px;margin:10px 0 0;font-size:14px}</style></head><body>
<form id="f"><img src="/static/logo.svg" alt="" width="72" height="72"><h1>Radarhound</h1><input id="pw" type="password" placeholder="Password" autocomplete="current-password" autofocus>
<button>Log in</button><p id="m"></p></form><script>
document.getElementById("f").onsubmit=async e=>{e.preventDefault();
const r=await fetch("/login",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({password:document.getElementById("pw").value})});
if(r.ok){const n=new URLSearchParams(location.search).get("next")||"/";location.replace(n.startsWith("/")&&!n.startsWith("//")?n:"/");}
else document.getElementById("m").textContent="Wrong password";};</script></body></html>"""


@app.get("/login")
async def login_page():
    return Response(LOGIN_HTML, media_type="text/html")


@app.post("/login")
async def login(body: dict):
    if not PASSWORD:
        return {"ok": True}
    if not hmac.compare_digest(str(body.get("password", "")).encode(), PASSWORD.encode()):
        await asyncio.sleep(1.5)                     # slows down guessing
        raise HTTPException(401, "wrong password")
    r = Response('{"ok":true}', media_type="application/json")
    r.set_cookie("radarhound_auth", _auth_token(), max_age=400 * 86400, httponly=True, samesite="lax")
    return r


@app.get("/logout")
async def logout():
    r = Response(status_code=302, headers={"Location": "/login"})
    r.delete_cookie("radarhound_auth")
    return r


# ---------------------------------------------------------------- API
@app.get("/api/config")
async def get_config():
    out = []
    for rid in followed():
        nat = national.state["radars"].get(rid, {})
        rad = radars.get(rid, {"id": rid, "name": nat.get("name") or f"Radar {rid}", "lat": nat.get("lat"), "lon": nat.get("lon")})
        if rad.get("name", "").startswith("Radar ") and nat.get("name"):
            rad = {**rad, "name": nat["name"]}
        prods = []
        for suf in (PRODUCTS if rid in RADARS else AUTO_PRODUCTS):
            p = products.get(f"IDR{rid}{suf}")
            if not p:
                continue
            n = len(list((FRAMES / p["pid"]).glob("*.png"))) if (FRAMES / p["pid"]).exists() else 0
            prods.append({**p, "frames": n})
        layer_sets = [
            {"id": f"IDR{rid}{dg}", "km": km}
            for km, dg in KM_DIGIT.items()
            if (LAYERS / f"IDR{rid}{dg}.background.png").exists()
        ]
        out.append({**rad, "products": prods, "layer_sets": layer_sets, "auto": rid not in RADARS})
    if NATIONAL:
        d = FRAMES / national.PID
        n = len(list(d.glob("*.png"))) if d.exists() else 0
        out.append({"id": national.PID, "name": "Australia (all radars)", "lat": national.LAT0, "lon": national.LON0,
                    "national": True, "layer_sets": [],
                    "products": [{"pid": national.PID, "radar": national.PID, "suffix": "N", "label": "National mosaic",
                                  "km": national.HALF_KM, "px": national.SIZE, "type": "0", "layer_id": None,
                                  "available": n > 0, "error": None if n else "building the first mosaic", "frames": n}]})
    on = set(followed())
    for r in out:
        if r["id"] in SITES:
            r["state"] = SITES[r["id"]]["state"]
    all_radars = sorted(({"id": k, "name": v["name"], "lat": v["lat"], "lon": v["lon"], "state": v["state"]}
                         for k, v in SITES.items() if k not in on), key=lambda r: r["name"])
    return {
        "radars": out, "all_radars": all_radars, "home": HOME, "tz": TZ_NAME,
        "retention_hours": RETENTION_HOURS, "poll_seconds": POLL_SECONDS,
        "auth": bool(PASSWORD), "webcams": bool(WEBCAM_KEY), "ltg_alert_km": LTG_ALERT_KM,
    }


@app.get("/api/frames/{pid}")
async def get_frames(pid: str, hours: float = Query(3, gt=0, le=168)):
    if not (re.fullmatch(r"IDR\w{3,4}", pid) or pid == national.PID):
        raise HTTPException(400, "bad product id")
    d = FRAMES / pid
    if not d.exists():
        return {"pid": pid, "frames": []}
    cutoff = datetime.now(timezone.utc) - timedelta(hours=hours)
    frames = []
    for f in d.glob("*.png"):
        t = frame_time(f.name)
        if t and t >= cutoff:
            frames.append({"t": t.isoformat(), "url": f"/frames/{pid}/{f.name}"})
    frames.sort(key=lambda x: x["t"])
    return {"pid": pid, "frames": frames}


def _num(v):
    try:
        return float(v)
    except (TypeError, ValueError):
        return None


@app.get("/api/loop/{pid}")
async def get_loop(pid: str, names: str):
    """Several radar frames in one response: [count][length, name, PNG bytes]... Saves a round trip per
    frame, which matters on phones and over Tailscale."""
    if not (re.fullmatch(r"IDR\w{3,4}", pid) or pid == national.PID):
        raise HTTPException(400, "bad product")
    def pack():                                 # disk reads off the event loop (up to 600 frames)
        out = bytearray()
        files = []
        for n in names.split(",")[:600]:
            if not re.fullmatch(r"[A-Z]{3}\w*\.T\.\d{12}\.png", n):
                continue
            f = FRAMES / pid / n
            try:
                files.append((n, f.read_bytes()))
            except FileNotFoundError:           # pruned since the page listed it
                continue
        out += len(files).to_bytes(4, "little")
        for n, b in files:
            nb = n.encode()
            out += len(nb).to_bytes(2, "little") + nb + len(b).to_bytes(4, "little") + b
        return bytes(out)
    return Response(await run_in_threadpool(pack), media_type="application/octet-stream", headers={"Cache-Control": "max-age=60"})


OBS_SEEN: dict = {}          # station id -> {time: row}: history kept from the state observations file


async def obs_from_state(st: str, prod: str, wmo: str):
    state_prod = prod[:3] + "60920"                     # IDW60901 (one station) -> IDW60920 (whole state)
    xml = await cached(f"obsxml|{state_prod}", 240, lambda: bom_fwo(f"{state_prod}.xml"))
    for a, tm, v in extras.station_rows(xml):
        if a.get("wmo-id") != wmo or not tm:
            continue
        row = {"t": datetime.fromisoformat(tm.replace("Z", "+00:00")).astimezone(timezone.utc).isoformat(),
               "temp": _num(v.get("air_temperature")), "app": _num(v.get("apparent_temp")),
               "dew": _num(v.get("dew_point")), "rh": _num(v.get("rel-humidity")),
               "press": _num(v.get("msl_pres")), "wind": _num(v.get("wind_spd_kmh")),
               "gust": _num(v.get("gust_kmh")), "dir": v.get("wind_dir"), "rain": _num(v.get("rainfall"))}
        seen = OBS_SEEN.setdefault(st, {})
        seen[row["t"]] = row
        for k in sorted(seen)[:-150]:
            del seen[k]
        hist = [seen[k] for k in sorted(seen)]
        return {"id": st, "name": a.get("description") or a.get("stn-name"), "lat": _num(a.get("lat")),
                "lon": _num(a.get("lon")), "latest": hist[-1], "history": hist}
    raise RuntimeError(f"station {wmo} not in {state_prod}")


async def station_history(st: str):
    """One station's last 72 hours ("IDW60801.94608"): BoM's per-station JSON from the website, or, when only the
    FTP feed is used or the website fails, the history Radarhound has built itself from the state file."""
    prod, wmo = st.split(".", 1)
    try:
        if RADAR_SOURCE == "ftp":
            raise RuntimeError("FTP only")
        async def fetch():
            r = await app.state.http.get(f"{BOM}/fwo/{prod}/{prod}.{wmo}.json")
            r.raise_for_status()
            return r.json()["observations"]["data"]
        rows = await cached(f"obsjson|{st}", 300, fetch)
    except Exception as e:
        try:
            return await obs_from_state(st, prod, wmo)
        except Exception as e2:
            return {"id": st, "error": f"{e}; FTP: {e2}"}
    hist = []
    for x in reversed(rows):
        t = x.get("aifstime_utc")
        if not t:
            continue
        hist.append({
            "t": datetime.strptime(t, "%Y%m%d%H%M%S").replace(tzinfo=timezone.utc).isoformat(),
            "temp": _num(x.get("air_temp")), "app": _num(x.get("apparent_t")),
            "dew": _num(x.get("dewpt")), "rh": _num(x.get("rel_hum")),
            "press": _num(x.get("press_msl")), "wind": _num(x.get("wind_spd_kmh")),
            "gust": _num(x.get("gust_kmh")), "dir": x.get("wind_dir"),
            "rain": _num(x.get("rain_trace")),
        })
    latest = rows[0] if rows else {}
    return {"id": st, "name": latest.get("name"), "lat": latest.get("lat"), "lon": latest.get("lon"),
            "latest": hist[-1] if hist else None, "history": hist}


@app.get("/api/obs")
async def get_obs():
    async def load():
        return [await station_history(st) for st in STATIONS]
    return await cached("obs", 300, load)


@app.get("/api/mesonet")
async def get_mesonet(lat: float, lon: float, n: int = 3):
    """The mobile mesonet: the BoM stations nearest a point (you, a pin or home), each with its 72-hour
    history, nearest first. The page works out the trends and the callouts."""
    stations = (await get_obsmap("national"))["stations"]
    n = max(1, min(n, 5))
    near = sorted((s for s in stations if s.get("wmo") and s.get("st")),
                  key=lambda s: cyclones.km(lat, lon, s["lat"], s["lon"]))[:n + 3]
    out = []
    for s in near:
        h = await station_history(f"ID{s['st']}60801.{s['wmo']}")
        h.update(name=h.get("name") or s["name"], lat=s["lat"], lon=s["lon"], km=round(cyclones.km(lat, lon, s["lat"], s["lon"]), 1))
        out.append(h)
    # some stations only report a few times a day: the ones with a reading in the last 3 hours come first
    def fresh(h):
        try:
            return (datetime.now(timezone.utc) - datetime.fromisoformat(h["latest"]["t"])).total_seconds() < 3 * 3600
        except (KeyError, TypeError, ValueError):
            return False
    out.sort(key=lambda h: (not fresh(h), h["km"]))
    return {"lat": lat, "lon": lon, "stations": out[:n], "generated": datetime.now(timezone.utc).isoformat()}


async def get_retry(url, params, tries=3):
    """GET that tries again after a dropped connection or a 5xx (home internet and Open-Meteo both hiccup)."""
    for i in range(tries):
        try:
            r = await app.state.http.get(url, params=params)
            if r.status_code < 500 or i == tries - 1:
                r.raise_for_status()
                return r
        except httpx.TransportError:
            if i == tries - 1:
                raise
        await asyncio.sleep(2 * (i + 1))


def query_point(lat, lon):
    """lat/lon from a query string, or home when they're left out."""
    if lat is None or lon is None:
        return HOME["lat"], HOME["lon"]
    if not valid_point({"lat": lat, "lon": lon}):
        raise HTTPException(400, "lat/lon out of range")
    return round(lat, 3), round(lon, 3)


@app.get("/api/forecast")
async def get_forecast(lat: float | None = None, lon: float | None = None):
    base = "https://api.open-meteo.com/v1/forecast"
    plat, plon = query_point(lat, lon)
    common = {"latitude": plat, "longitude": plon, "timezone": TZ_NAME, "timeformat": "unixtime"}
    ck = f"{plat},{plon}"

    async def load_main():
        params = {
            **common, "forecast_days": 7,
            "hourly": ",".join([
                "temperature_2m", "apparent_temperature", "dew_point_2m",
                "precipitation_probability", "precipitation", "wind_speed_10m",
                "wind_gusts_10m", "wind_direction_10m", "cape", "lifted_index",
                "cloud_cover", "pressure_msl",
            ]),
            "daily": ",".join([
                "weather_code", "temperature_2m_max", "temperature_2m_min",
                "precipitation_sum", "precipitation_probability_max", "wind_gusts_10m_max",
            ]),
        }
        r = await get_retry(base, params)
        return r.json()

    async def load_models():
        params = {
            **common, "forecast_hours": 72,
            "hourly": "temperature_2m,precipitation",
            "models": "ecmwf_ifs025,gfs_seamless,icon_seamless",
        }
        r = await get_retry(base, params)
        return r.json()

    async def load_ens():
        # ECMWF's 51-member ensemble -> BoM-style daily rain wording: "5 to 15 mm" (75% chance of at least
        # the low number, 25% chance of more than the high one) and the chance of any rain
        r = await get_retry("https://ensemble-api.open-meteo.com/v1/ensemble", {
            "latitude": plat, "longitude": plon, "hourly": "precipitation", "models": "ecmwf_ifs025",
            "forecast_days": 7, "timezone": TZ_NAME, "timeformat": "unixtime"})
        return await run_in_threadpool(_rain_ranges, r.json())

    try:
        main = await cached(f"fc_main|{ck}", 900, load_main)
        models = await cached(f"fc_models|{ck}", 900, load_models)
    except httpx.HTTPStatusError as e:
        if e.response.status_code == 429:
            raise HTTPException(429, "Open-Meteo's free rate limit was hit; the forecast comes back within the hour")
        raise HTTPException(502, f"forecast source unavailable: {e}")
    except Exception as e:
        raise HTTPException(502, f"forecast source unavailable: {type(e).__name__} {e}")
    try:
        ens = await cached(f"fc_ens|{ck}", 3600, load_ens)
    except Exception:
        ens = None
    return {"main": main, "models": models, "rain_range": ens}


def _rain_ranges(d):
    H = d["hourly"]
    off = d.get("utc_offset_seconds", 0)
    members = [k for k in H if k.startswith("precipitation")]
    days = {}
    for i, t in enumerate(H["time"]):
        day = datetime.fromtimestamp(t + off, timezone.utc).strftime("%Y-%m-%d")
        for k in members:
            v = H[k][i]
            if v is not None:
                days.setdefault(day, {}).setdefault(k, 0.0)
                days[day][k] += v
    out = {}
    for day, sums in days.items():
        vals = sorted(sums.values())
        if len(vals) < 10:
            continue
        q = lambda f: vals[min(len(vals) - 1, int(f * len(vals)))]
        out[day] = {"chance": round(100 * sum(v >= 0.2 for v in vals) / len(vals)), "low": round(q(0.25), 1), "high": round(q(0.75), 1)}
    return out


# The Radarhound forecast (rhforecast.js writes it): the 7-day point forecast above plus what it takes to say what
# the weather could do there: humidity, the sky, visibility (fog), the cap, the freezing level, the 850 and
# 500 hPa winds (shear and storm motion), UV, sunrise and sunset, and the last two days' rain (fire weather, dust).
RHFC_HOURLY = ["relative_humidity_2m", "weather_code", "visibility", "convective_inhibition", "freezing_level_height",
               "wind_speed_850hPa", "wind_direction_850hPa", "wind_speed_500hPa", "wind_direction_500hPa", "uv_index", "precipitation"]


@app.get("/api/rhforecast")
async def get_rhforecast(lat: float | None = None, lon: float | None = None):
    plat, plon = query_point(lat, lon)
    fc = await get_forecast(plat, plon)

    async def load():
        r = await get_retry("https://api.open-meteo.com/v1/forecast", {
            "latitude": plat, "longitude": plon, "timezone": TZ_NAME, "timeformat": "unixtime", "forecast_days": 7, "past_days": 2,
            "hourly": ",".join(RHFC_HOURLY), "daily": "sunrise,sunset,uv_index_max"})
        return r.json()
    try:
        ex = await cached(f"rhfc|{plat},{plon}", 1800, load)
    except Exception:
        ex = None
    return rhforecast_merge(fc, ex, plat, plon)


def rhforecast_merge(fc, ex, lat, lon):
    """One set of hourly and daily arrays on the main forecast's times, the extras lined up by time."""
    H = dict(fc["main"]["hourly"])
    D = dict(fc["main"]["daily"])
    past = None
    if ex:
        EH = ex.get("hourly") or {}
        at = {t: i for i, t in enumerate(EH.get("time") or [])}
        idx = [at.get(t) for t in H["time"]]
        for k in RHFC_HOURLY:
            if k == "precipitation":
                continue
            src = EH.get(k) or []
            H[k] = [src[i] if i is not None and i < len(src) else None for i in idx]
        rain = EH.get("precipitation") or []
        now = time.time()
        past = round(sum(v or 0 for t, v in zip(EH.get("time") or [], rain) if now - 48 * 3600 <= t <= now), 1)
        ED = ex.get("daily") or {}
        dat = {t: i for i, t in enumerate(ED.get("time") or [])}
        for k in ("sunrise", "sunset", "uv_index_max"):
            src = ED.get(k) or []
            D[k] = [src[dat[t]] if t in dat and dat[t] < len(src) else None for t in D["time"]]
    return {"lat": lat, "lon": lon, "utc_offset_seconds": fc["main"].get("utc_offset_seconds", 0), "hourly": H, "daily": D,
            "rain_range": fc.get("rain_range"), "rain_past_48h": past, "extras": ex is not None,
            "generated": datetime.now(timezone.utc).isoformat()}


# ---------------------------------------------------------------- satellite
def radar_point(rid):
    if rid == national.PID:
        return national.LAT0, national.LON0
    r = radars.get(rid)
    if not r or r.get("lat") is None:
        r = SITES.get(rid)                  # every BoM radar's position is built in: no wait for the first poll
    if not r or r.get("lat") is None:
        raise HTTPException(404, "unknown radar")
    return r["lat"], r["lon"]


@app.get("/api/natbase")
async def get_natbase(half: int = 2600):
    if half not in satellite.SIZES:
        raise HTTPException(400, "bad size")
    try:
        path = await satellite.national_base(app.state.http, DATA, national.LAT0, national.LON0, half)
    except httpx.HTTPError as e:
        raise HTTPException(502, f"basemap unavailable: {e}")
    path = await run_in_threadpool(webp_of, path, 88)
    return FileResponse(path, media_type="image/webp", headers={"Cache-Control": "max-age=604800"})


@app.get("/api/satcoast")
async def get_sat_coast(radar: str, half: int = 1536):
    lat, lon = radar_point(radar)
    try:
        path = await satellite.get_coastlines(app.state.http, DATA, radar, lat, lon, half)
    except ValueError:
        raise HTTPException(400, "bad size")
    except httpx.HTTPError as e:
        raise HTTPException(502, f"coastline source unavailable: {e}")
    return FileResponse(path, media_type="image/png", headers={"Cache-Control": "max-age=604800"})


def _when(t):
    when = datetime.fromisoformat(t.replace("Z", "+00:00")) if t else datetime.now(timezone.utc)
    return when if when.tzinfo else when.replace(tzinfo=timezone.utc)


@app.get("/api/hsd/{product}")
async def get_hsd(product: str, radar: str, t: str | None = None, half: int = 512):
    """Brightness temperature grid (uint8: 0 = none, else Tb = 170 K + 0.6 K * value)."""
    if product not in himawari.BANDS or half not in himawari.SIZES:
        raise HTTPException(400, "unknown product or size")
    lat, lon = radar_point(radar)
    try:
        path, slot = await himawari.get_band(app.state.http, DATA, product, radar, lat, lon, _when(t), half)
    except httpx.HTTPError as e:
        raise HTTPException(502, f"Himawari source unavailable: {e}")
    if not path:
        raise HTTPException(404, "no Himawari scan in the last 2 hours")
    return FileResponse(path, media_type="application/octet-stream", headers={
        "X-Sat-Time": slot.isoformat(), "X-Sat-Half-Km": str(half), "X-Size": str(himawari.SIZES[half]),
        "X-Enc": f"{himawari.ENC_MIN}:{himawari.ENC_STEP}", "Cache-Control": "max-age=86400",
    })


def webp_of(path: Path, quality=82) -> Path:
    """Visual satellite images as WebP: a third to a fifth of the PNG size. Converted once, cached beside the PNG."""
    out = path.with_suffix(".webp")
    if not out.exists() or out.stat().st_mtime < path.stat().st_mtime:
        from PIL import Image
        im = Image.open(path)
        im = im.convert("RGBA") if im.mode in ("RGBA", "LA", "P") else im.convert("RGB")
        tmp = out.with_suffix(".part")
        im.save(tmp, "WEBP", quality=quality, method=4)
        tmp.replace(out)
    return out


@app.get("/api/sat/{layer}")
async def get_sat(layer: str, radar: str, t: str | None = None, half: int = 512):
    lat, lon = radar_point(radar)
    when = _when(t)
    if layer in himawari.RGBS:
        if half not in himawari.SIZES:
            raise HTTPException(400, "bad size")
        try:
            path, slot = await himawari.get_rgb(app.state.http, DATA, layer, radar, lat, lon, when, half)
        except httpx.HTTPError as e:
            raise HTTPException(502, f"Himawari source unavailable: {e}")
        if not path:
            raise HTTPException(404, "no Himawari scan in the last 2 hours")
        path = await run_in_threadpool(webp_of, path)
        return FileResponse(path, media_type="image/webp", headers={
            "X-Sat-Time": slot.isoformat(), "X-Sat-Half-Km": str(half), "Cache-Control": "max-age=86400"})
    if layer == "geocolor":
        if half not in himawari.SIZES:
            raise HTTPException(400, "bad size")
        try:
            path, slot = await himawari.get_geocolor(app.state.http, DATA, radar, lat, lon, when, half)
        except httpx.HTTPError as e:
            raise HTTPException(502, f"GeoColor source unavailable: {e}")
        if not path:
            raise HTTPException(404, "no GeoColor image available")
        path = await run_in_threadpool(webp_of, path)
        return FileResponse(path, media_type="image/webp", headers={
            "X-Sat-Time": slot.isoformat(), "X-Sat-Half-Km": str(half), "Cache-Control": "max-age=86400"})
    try:
        path, slot = await satellite.get_image(app.state.http, DATA, layer, radar, lat, lon, when, half)
    except ValueError:
        raise HTTPException(400, "unknown layer")
    except httpx.HTTPError as e:
        raise HTTPException(502, f"satellite source unavailable: {e}")
    if not path:
        raise HTTPException(404, "no satellite image in the last 2 hours")
    path = await run_in_threadpool(webp_of, path)
    return FileResponse(path, media_type="image/webp", headers={
        "X-Sat-Time": slot.isoformat(), "X-Sat-Half-Km": str(half), "Cache-Control": "max-age=86400",
        "Access-Control-Expose-Headers": "X-Sat-Time, X-Sat-Half-Km",
    })


# ---------------------------------------------------------------- lightning
@app.get("/api/lightning")
async def get_lightning(radar: str, start: str, end: str, radius: float = 600, fmt: str = "json"):
    lat, lon = radar_point(radar)
    try:
        t0 = int(datetime.fromisoformat(start.replace("Z", "+00:00")).timestamp() * 1000)
        t1 = int(datetime.fromisoformat(end.replace("Z", "+00:00")).timestamp() * 1000)
    except ValueError:
        raise HTTPException(400, "start and end must be ISO times")
    if t1 - t0 > 3 * 86400 * 1000 or t1 < t0:
        raise HTTPException(400, "window must be 0-3 days")
    radius = max(1.0, min(radius, 3000.0)) if math.isfinite(radius) else 600.0
    rows = await run_in_threadpool(app.state.strikes.query, t0, t1, lat, lon, radius)
    if fmt == "bin":
        # [header length][JSON header][uint32 seconds since t0][float32 lat][float32 lon]  (~12 bytes a strike)
        a = np.array(rows, dtype=np.float64).reshape(-1, 3) if rows else np.zeros((0, 3))
        secs = ((a[:, 0] - t0) / 1000).astype("<u4")
        hdr = json.dumps({"t0": t0, "n": len(rows), "status": lightning.status}).encode()
        body = len(hdr).to_bytes(4, "little") + hdr + b"\0" * ((4 - len(hdr) % 4) % 4)
        body += secs.tobytes() + a[:, 1].astype("<f4").tobytes() + a[:, 2].astype("<f4").tobytes()
        return Response(body, media_type="application/octet-stream")
    return {"strikes": rows, "status": lightning.status}


# ---------------------------------------------------------------- raw archive
def _check_ids(radar, date=None, hhmmss=None):
    if not radar.isdigit() or (date and not (date.isdigit() and len(date) == 8)) or (hhmmss and not (hhmmss.isdigit() and len(hhmmss) == 6)):
        raise HTTPException(400, "bad id")


@app.get("/api/archive/days")
async def archive_days(radar: str):
    _check_ids(radar)
    y = datetime.now(timezone.utc).year
    try:
        days = await archive.list_days(app.state.http, radar, [y, y - 1])
    except httpx.HTTPError as e:
        raise HTTPException(502, f"archive unavailable: {e}")
    return {"radar": radar, "days": days}


@app.get("/api/archive/scans")
async def archive_scans(radar: str, date: str):
    _check_ids(radar, date)
    try:
        idx = await archive.day_index(app.state.http, DATA, radar, date)
    except FileNotFoundError as e:
        raise HTTPException(404, str(e))
    except (httpx.HTTPError, RuntimeError) as e:
        raise HTTPException(502, f"archive unavailable: {e}")
    cached = {p.stem for p in (DATA / "archive" / radar / date).glob("*.h5")}
    return {"radar": radar, "date": date, "scans": sorted(idx), "cached": sorted(cached)}


async def _volume_path(radar, date, hhmmss):
    _check_ids(radar, date, hhmmss)
    try:
        return await archive.fetch_volume(app.state.http, DATA, radar, date, hhmmss)
    except FileNotFoundError as e:
        raise HTTPException(404, str(e))
    except (httpx.HTTPError, RuntimeError) as e:
        raise HTTPException(502, f"archive unavailable: {e}")


@app.get("/api/archive/volume")
async def archive_volume(radar: str, date: str, time: str):
    path = await _volume_path(radar, date, time)
    try:
        return await run_in_threadpool(archive.volume_meta, path)
    except OSError:
        path.unlink(missing_ok=True)
        raise HTTPException(500, "volume file was corrupt and has been removed, try again")


@app.get("/api/archive/sweep")
async def archive_sweep(radar: str, date: str, time: str, tilt: str, data: str):
    if not (tilt.startswith("dataset") and (data.startswith("data") or data in ("HCA", "RR"))):
        raise HTTPException(400, "bad keys")
    path = await _volume_path(radar, date, time)
    try:
        if data in ("HCA", "RR"):
            m = await run_in_threadpool(archive.volume_meta, path)
            fz = await freezing_levels(m["lat"], m["lon"], date)
            h0 = fz[min(23, int(time[:2]))][0] if fz else 3.0
            body, dtype = await run_in_threadpool(archive.polarimetric_sweep, path, tilt, data, h0)
        else:
            body, dtype = await run_in_threadpool(archive.sweep_bytes, path, tilt, data)
    except KeyError:
        raise HTTPException(404, "no such sweep or moment")
    return Response(body, media_type="application/octet-stream", headers={"X-Dtype": dtype, "Cache-Control": "max-age=86400"})


# ---------------------------------------------------------------- volume products
_fz_cache: dict = {}


async def freezing_levels(lat, lon, date):
    """(0 C height km, -20 C height km) for each UTC hour of a day, from Open-Meteo's historical forecasts."""
    key = (round(lat, 2), round(lon, 2), date)
    if key in _fz_cache:
        return _fz_cache[key]
    day = f"{date[:4]}-{date[4:6]}-{date[6:]}"
    levels = [700, 600, 500, 400, 300]
    hourly = ["freezing_level_height"] + [f"temperature_{p}hPa" for p in levels] + [f"geopotential_height_{p}hPa" for p in levels]
    out = None
    try:
        r = await app.state.http.get("https://historical-forecast-api.open-meteo.com/v1/forecast", params={
            "latitude": lat, "longitude": lon, "start_date": day, "end_date": day,
            "hourly": ",".join(hourly), "timezone": "UTC"})
        r.raise_for_status()
        H = r.json()["hourly"]
        out = []
        for i in range(len(H["time"])):
            h0 = (H["freezing_level_height"][i] or 3000) / 1000
            hm20 = None
            pts = [(H[f"geopotential_height_{p}hPa"][i], H[f"temperature_{p}hPa"][i]) for p in levels]
            for (za, ta), (zb, tb) in zip(pts, pts[1:]):
                if None in (za, ta, zb, tb):
                    continue
                if ta >= -20 >= tb:
                    hm20 = (za + (zb - za) * (ta + 20) / (ta - tb)) / 1000
                    break
            out.append((h0, hm20 or h0 + 3.1))
        _fz_cache[key] = out
    except Exception as e:
        log.warning("freezing level lookup failed: %s", e)
    return out


@app.get("/api/archive/derived")
async def archive_derived(radar: str, date: str, time: str, product: str):
    if product not in derived.ENC:
        raise HTTPException(400, "unknown product")
    path = await _volume_path(radar, date, time)
    cache = path.with_suffix(".derived.npz")
    meta = path.with_suffix(".derived.txt")
    if not cache.exists():
        m = await run_in_threadpool(archive.volume_meta, path)
        lat, lon = m["lat"], m["lon"]
        fz = await freezing_levels(lat, lon, date)
        h0, hm20 = fz[min(23, int(time[:2]))] if fz else (3.0, 6.1)
        grids = await run_in_threadpool(derived.grid_products, path, h0, hm20, lat < 0)
        meta.write_text(f"{h0:.2f} {hm20:.2f} {'model' if fz else 'default'}")
        tmp = path.with_suffix(f".{os.getpid()}.{id(grids)}.part.npz")       # written whole, then renamed
        await run_in_threadpool(lambda: np.savez_compressed(tmp, **grids))
        tmp.replace(cache)

    def read():
        with np.load(cache) as z:
            return z[product].tobytes()
    data = await run_in_threadpool(read)
    h0, hm20, src = meta.read_text().split() if meta.exists() else ("3.0", "6.1", "default")
    gain, off = derived.ENC[product]
    return Response(data, media_type="application/octet-stream", headers={
        "X-Size": str(derived.GRID_SIZE), "X-Half-Km": str(derived.GRID_HALF), "X-Gain": str(gain), "X-Offset": str(off),
        "X-Freezing": f"{h0},{hm20},{src}", "Cache-Control": "max-age=86400"})


@app.get("/api/archive/rotation")
async def archive_rotation(radar: str, date: str, time: str):
    """Mesocyclone / TVS / debris detections for one archive volume (cached beside it)."""
    path = await _volume_path(radar, date, time)
    cache = path.with_suffix(".rotation.json")
    if cache.exists():
        return json.loads(cache.read_text())
    m = await run_in_threadpool(archive.volume_meta, path)
    dets = await run_in_threadpool(derived.rotation_detections, path, m["lat"] < 0)
    for d in dets:
        d["lat"] = round(m["lat"] + d["y"] / 111.11, 4)
        d["lon"] = round(m["lon"] + d["x"] / (111.11 * math.cos(math.radians(d["lat"]))), 4)
    out = {"detections": dets}
    write_atomic(cache, json.dumps(out).encode())
    return out


@app.get("/api/archive/xsect")
async def archive_xsect(radar: str, date: str, time: str, moment: str, x1: float, y1: float, x2: float, y2: float,
                        mdir: float = 0, mspd: float = 0):
    if not re.fullmatch(r"[A-Z_]{2,12}", moment):
        raise HTTPException(400, "bad moment")
    path = await _volume_path(radar, date, time)
    xs = await run_in_threadpool(derived.cross_section, path, moment, x1, y1, x2, y2, 320, 160, 16.0, (mdir, mspd))
    if xs is None:
        raise HTTPException(404, "moment not in this volume")
    m = await run_in_threadpool(archive.volume_meta, path)
    fz = await freezing_levels(m["lat"], m["lon"], date)
    h0, hm20 = fz[min(23, int(time[:2]))] if fz else (None, None)
    return Response(xs.astype("<f4").tobytes(), media_type="application/octet-stream", headers={
        "X-Nx": "320", "X-Nz": "160", "X-Ztop": "16", "X-Freezing": f"{h0},{hm20}" if h0 else ""})


@app.post("/api/home")
async def set_home(body: dict):
    try:
        name = str(body.get("name") or "Home").strip()[:40] or "Home"
        lat, lon = float(body["lat"]), float(body["lon"])
    except (KeyError, TypeError, ValueError):
        raise HTTPException(400, "need name, lat and lon")
    if not (-90 <= lat <= 90 and -180 <= lon <= 180):
        raise HTTPException(400, "lat/lon out of range")
    HOME.update(name=name, lat=round(lat, 5), lon=round(lon, 5))
    save_settings()
    for k in [k for k in cache if k.startswith("fc_")]:
        cache.pop(k, None)
    return HOME


SOUNDING_LEVELS = [1000, 975, 950, 925, 900, 850, 800, 700, 600, 500, 400, 300, 250, 200, 150, 100]


@app.get("/api/sounding")
async def get_sounding(lat: float | None = None, lon: float | None = None):
    """Model forecast profiles (Open-Meteo best match) for skew-T / hodograph, next 48 h."""
    plat, plon = query_point(lat, lon)
    hourly = ["temperature_2m", "dew_point_2m", "surface_pressure", "wind_speed_10m", "wind_direction_10m", "cape", "lifted_index",
              "freezing_level_height"]
    for p in SOUNDING_LEVELS:
        hourly += [f"temperature_{p}hPa", f"dew_point_{p}hPa", f"wind_speed_{p}hPa", f"wind_direction_{p}hPa", f"geopotential_height_{p}hPa"]

    async def load():
        r = await get_retry("https://api.open-meteo.com/v1/forecast", {
            "latitude": plat, "longitude": plon, "hourly": ",".join(hourly), "forecast_hours": 48,
            "wind_speed_unit": "ms", "timeformat": "unixtime", "timezone": TZ_NAME})
        return r.json()
    try:
        data = await cached(f"snd|{plat},{plon}", 1800, load)
    except (httpx.HTTPError, ValueError) as e:
        raise HTTPException(502, f"sounding source unavailable: {e}")
    return {"levels": SOUNDING_LEVELS, "data": data}


@app.get("/api/cases")
async def list_cases():
    return {"cases": CASES}


@app.post("/api/cases")
async def add_case(body: dict):
    try:
        case = {"radar": str(body["radar"]), "date": str(body["date"]), "scan": str(body["scan"]),
                "name": str(body.get("name") or "Saved case").strip()[:60]}
    except KeyError:
        raise HTTPException(400, "need radar, date, scan")
    _check_ids(case["radar"], case["date"], case["scan"])
    case["id"] = f"{case['radar']}-{case['date']}-{case['scan']}"
    CASES[:] = [c for c in CASES if c.get("id") != case["id"]] + [case]
    save_settings()
    return {"cases": CASES}


@app.delete("/api/cases/{case_id}")
async def delete_case(case_id: str):
    CASES[:] = [c for c in CASES if c.get("id") != case_id]
    save_settings()
    return {"cases": CASES}


@app.get("/api/spots")
async def list_spots():
    return {"spots": SPOTS}


@app.post("/api/spots")
async def add_spot(body: dict):
    try:
        spot = {"name": str(body.get("name") or "Spot").strip()[:40] or "Spot", "lat": round(float(body["lat"]), 4), "lon": round(float(body["lon"]), 4)}
    except (KeyError, TypeError, ValueError):
        raise HTTPException(400, "need name, lat, lon")
    if not valid_point(spot):
        raise HTTPException(400, "lat/lon out of range")
    spot["id"] = f"{spot['lat']},{spot['lon']}"
    SPOTS[:] = [x for x in SPOTS if x["id"] != spot["id"]] + [spot]
    save_settings()
    return {"spots": SPOTS}


@app.delete("/api/spots/{spot_id}")
async def delete_spot(spot_id: str):
    SPOTS[:] = [x for x in SPOTS if x["id"] != spot_id]
    save_settings()
    return {"spots": SPOTS}


@app.post("/api/radars")
async def set_radars(body: dict):
    ids = [str(r).strip() for r in body.get("radars", []) if str(r).strip().isdigit()]
    if not ids:
        raise HTTPException(400, "need at least one radar number")
    if len(set(ids)) > 8:
        raise HTTPException(400, "up to 8 radars")
    added = [r for r in dict.fromkeys(ids) if r not in RADARS]
    RADARS[:] = list(dict.fromkeys(ids))
    save_settings()
    for rid in added:                       # start the newly pinned radar's loops now, not next cycle
        _keep_task(asyncio.create_task(poll_now(rid)))
    return {"radars": RADARS}


@app.get("/api/fcgrid")
async def get_fcgrid(radar: str, model: str = "best", kind: str = "sfc", fmt: str = "json"):
    if model not in extras.FC_MODELS or kind not in extras.KINDS:
        raise HTTPException(400, "unknown model or kind")
    lat, lon = radar_point(radar)
    try:
        half = 2600 if radar == national.PID else extras.FC_HALF
        D = await cached(f"fcgrid|{radar}|{model}|{kind}", 3 * 3600,
                         lambda: extras.forecast_grid(app.state.http, lat, lon, TZ_NAME, model, kind, half))
        if fmt != "bin":
            return D
        # [header length][JSON header][int16 per variable, time-major]; value = raw * scale, missing = -32768
        names, scales, blobs = [], [], []
        for k, arr in D["vars"].items():
            a = np.array([[np.nan if v is None else v for v in row] for row in arr], dtype=np.float64)
            amax = np.nanmax(np.abs(a)) if np.isfinite(a).any() else 1.0
            sc = max(amax / 32000.0, 1e-4)
            q = np.where(np.isfinite(a), np.round(a / sc), -32768).astype("<i2")
            names.append(k); scales.append(sc); blobs.append(q.tobytes())
        hdr = json.dumps({"half": D["half"], "n": D["n"], "time": D["time"], "kind": D["kind"], "vars": names, "scales": scales}).encode()
        body = len(hdr).to_bytes(4, "little") + hdr + b"\0" * ((2 - len(hdr) % 2) % 2) + b"".join(blobs)
        return Response(body, media_type="application/octet-stream")
    except httpx.HTTPStatusError as e:
        if e.response.status_code == 429:
            raise HTTPException(429, "Open-Meteo's free rate limit was hit; try again in a minute (or later today)")
        raise HTTPException(502, f"forecast grid unavailable: {e}")
    except (httpx.HTTPError, ValueError) as e:      # ValueError: a response that arrived cut short, three times
        raise HTTPException(502, f"forecast grid unavailable: {e}")


@app.get("/api/obsmap")
async def get_obsmap(scope: str = "state"):
    scope = "national" if scope == "national" else "state"
    prods = ALL_OBS if scope == "national" else [OBS_MAP_PRODUCT]

    async def load():
        out, failed = [], 0
        for p in prods:
            try:
                out += await extras.station_obs(app.state.http, BOM, p, bom_fwo)
            except Exception as e:
                failed += 1
                log.warning("station obs %s failed: %s", p, e)
        if failed == len(prods):
            raise HTTPException(502, "BoM station observations didn't load")
        return Partial(out) if failed else out
    try:
        return {"stations": await cached(f"obsmap|{scope}", 600, load)}
    except HTTPException:
        raise
    except Exception as e:
        raise HTTPException(502, f"station observations unavailable: {e}")


@app.get("/api/warnings")
async def get_warnings(scope: str = "state"):
    feeds = ALL_WARNINGS if scope == "national" else [WARNINGS_FEED]

    async def load():
        out, failed = [], 0
        for f in feeds:
            try:
                out += await bom_warnings(f)
            except Exception as e:
                failed += 1
                log.warning("warnings feed %s failed: %s", f, e)
        if failed == len(feeds):
            raise HTTPException(502, "BoM warnings feed didn't load")
        return Partial(out) if failed else out
    try:
        return {"warnings": await cached(f"warnings|{scope}", 300, load)}
    except HTTPException:
        raise
    except Exception as e:
        raise HTTPException(502, f"warnings unavailable: {e}")


@app.get("/api/highways")
async def get_highways():
    try:
        return {"lines": await extras.highways(app.state.http, DATA, map_centres())}
    except Exception as e:
        raise HTTPException(502, f"highways unavailable: {e}")


@app.get("/api/fires")
async def get_fires():
    try:
        return {"fires": await cached("fires", 900, lambda: extras.fires(app.state.http, map_centres()))}
    except Exception as e:
        raise HTTPException(502, f"fire data unavailable: {e}")


async def heat_history_loop():
    """Every 20 minutes, note each station's temperature, so the heat map can show the change since
    yesterday (the national observations are cached anyway, so this costs at most 7 small BoM files)."""
    await asyncio.sleep(90)
    while True:
        try:
            HEAT_HIST.add((await get_obsmap("national"))["stations"])
        except Exception as e:
            log.info("heat history: observations unavailable (%s)", getattr(e, "detail", e))
        await asyncio.sleep(1200)


@app.get("/api/heat")
async def get_heat():
    """Everything the heat map and its "who" and "why" need: every BoM station across Australia (now,
    feels-like, humidity, today's max and min, 24 hours ago), model numbers for the main towns, home and
    the hottest stations, and town populations. The page does the analysis."""
    stations = (await get_obsmap("national"))["stations"]
    if HEAT_HISTORY:
        HEAT_HIST.add(stations)
    out = heat.enrich(stations, HEAT_HIST if HEAT_HISTORY else None)
    fixed = heat.ANCHORS + [(HOME["name"] or "Home", round(HOME["lat"], 2), round(HOME["lon"], 2))]
    hot = sorted((s for s in out if s["t"] is not None), key=lambda s: -s["t"])[:3]
    extra = [(s["name"], round(s["lat"], 1), round(s["lon"], 1)) for s in hot
             if not any(cyclones.km(s["lat"], s["lon"], p[1], p[2]) < 40 for p in fixed)]      # already covered by a listed town
    anchors, notes = [], []
    try:
        anchors += await cached(f"heatmodel|{HOME['lat']:.2f},{HOME['lon']:.2f}", 3600, lambda: heat.model_points(app.state.http, fixed))
    except Exception as e:
        notes.append(f"model numbers unavailable ({getattr(e, 'detail', e)})")
    try:
        if extra:
            key = "|".join(f"{p[1]},{p[2]}" for p in extra)
            anchors += await cached(f"heatmodel-hot|{key}", 3600, lambda: heat.model_points(app.state.http, extra))
    except Exception:
        pass
    try:
        towns = await cached("heattowns", 86400, lambda: heat.pop_towns(app.state.http, DATA))
    except Exception as e:
        towns = []
        notes.append(f"town populations unavailable ({e})")
    return {"stations": out, "anchors": anchors, "towns": towns, "home": HOME,
            "history_hours": HEAT_HIST.hours() if HEAT_HISTORY else 0, "notes": notes,
            "generated": datetime.now(timezone.utc).isoformat()}


async def cyclone_list():
    if not CYCLONES:
        return []
    return await cached("cyclones", 1200, lambda: cyclones.storms(app.state.http))


@app.get("/api/cyclones")
async def get_cyclones():
    """Tropical cyclones active now (or in the last two days) in the Australian region, from GDACS."""
    if not CYCLONES:
        return {"storms": [], "enabled": False}
    try:
        return {"storms": await cyclone_list(), "enabled": True, "source": "GDACS",
                "generated": datetime.now(timezone.utc).isoformat()}
    except Exception as e:
        raise HTTPException(502, f"cyclone data unavailable: {e}")


def cyclone_alert(s, plat, plon, near_km, tz):
    """An alert when a live cyclone is within CYCLONE_ALERT_KM of the point, or its forecast track comes
    within half that, or its gale swath covers the point. Two stages, each alerting once."""
    if not s.get("current") or s.get("lat") is None:
        return None
    d0 = cyclones.km(s["lat"], s["lon"], plat, plon)
    dmin, hrs = cyclones.closest_approach(s, plat, plon)
    zone = cyclones.zone_at(s, plat, plon)
    if zone >= 90 or (dmin is not None and dmin <= max(100, near_km)) or d0 <= 150:
        stage, sev = "warn", 2
    elif d0 <= CYCLONE_ALERT_KM or (dmin is not None and dmin <= CYCLONE_ALERT_KM / 2):
        stage, sev = "watch", 1
    else:
        return None
    brg = (math.degrees(math.atan2((s["lon"] - plon) * math.cos(math.radians(plat)), s["lat"] - plat)) + 360) % 360
    dirs = ["north", "north-east", "east", "south-east", "south", "south-west", "west", "north-west"]
    where = f"{d0:.0f} kilometres {dirs[round(brg / 45) % 8]} of {HOME['name'] if (plat, plon) == (HOME['lat'], HOME['lon']) else 'you'}"
    kind = f"Category {s['cat']} tropical cyclone" if s.get("cat") else "Tropical system"
    say = f"{kind} {s['name']} is {where}"
    if s.get("motion"):
        say += f", moving {dirs[round(s['motion']['dir'] / 45) % 8]} at {s['motion']['kmh']} kilometres per hour"
    say += "."
    if dmin is not None and dmin < d0 - 20:
        say += f" The forecast track brings it within {max(5, round(dmin, -1)):.0f} kilometres" + (f" in about {round(hrs)} hours." if hrs else ".")
    if zone:
        say += f" Winds of {zone} kilometres per hour or more are forecast to reach your area."
    say += " Follow Bureau of Meteorology advice."
    return {"id": f"tc-{s['id']}-{stage}", "source": "radarhound", "type": "TC", "severity": sev,
            "title": f"{'Cyclone threat' if stage == 'warn' else 'Cyclone nearby'}: {s['name']}", "areas": [], "inside": zone >= 90,
            "near": True, "distance_km": round(d0), "issued": s.get("updated"), "expires": None,
            "text": say, "hazards": [], "lat": s["lat"], "lon": s["lon"], "link": s.get("link"), "speech": _speakable(say)}


@app.get("/api/obssounding")
async def get_obssounding(station: str | None = None):
    st = station or OBS_SOUNDING_STATION
    if not st.isdigit():
        raise HTTPException(400, "bad station")
    try:
        snd = await cached(f"obssnd|{st}", 1800, lambda: extras.observed_sounding(app.state.http, st))
    except httpx.HTTPError as e:
        raise HTTPException(502, f"sounding archive unavailable: {e}")
    if not snd:
        raise HTTPException(404, "no recent sounding found")
    return snd


# ---------------------------------------------------------------- sightings (your own spotter log)
# Each sighting keeps where and when, an optional photo, a copy of the radar frame nearest that time and the
# model environment at that spot and hour, so it can be compared against forecasts and radar afterwards
# (radar frames are only kept for RETENTION_HOURS otherwise).
SIGHTINGS = DATA / "sightings"
SIGHTING_KINDS = ("thunderstorm", "dustdevil", "funnel", "tornado", "hail", "wind", "rain", "lightning", "wallcloud", "shelf", "other")
SIGHTING_PHOTOS_MAX = 6
_RID_RE = re.compile(r"^r\d{6,20}$")


def _km(lat1, lon1, lat2, lon2):
    return math.hypot((lat2 - lat1) * 111.11, (lon2 - lon1) * 111.11 * math.cos(math.radians((lat1 + lat2) / 2)))


async def point_env(lat, lon, past_days=0):
    """Hourly model environment at a point: surface, dust devil potential and storm ingredients.
    The current series is cached; a look back (past_days) is a one-off for one sighting, so it isn't kept."""
    lat, lon = round(lat, 2), round(lon, 2)

    async def load():
        r = await get_retry("https://api.open-meteo.com/v1/forecast", dustdevil.env_params(lat, lon, TZ_NAME, past_days))
        return await run_in_threadpool(dustdevil.env_series, r.json(), extras._svr_point, lat < 0)
    if past_days:
        return await load()
    return await cached(f"env|{lat},{lon}", 1800, load)


@app.get("/api/env")
async def get_env(lat: float | None = None, lon: float | None = None):
    """Environment for the next 48 hours at a point (home when left out), with the dust devil outlook."""
    plat, plon = query_point(lat, lon)
    try:
        series = await point_env(plat, plon)
    except httpx.HTTPStatusError as e:
        raise HTTPException(429 if e.response.status_code == 429 else 502, f"environment unavailable: {e}")
    except Exception as e:
        raise HTTPException(502, f"environment unavailable: {type(e).__name__} {e}")
    now = time.time()
    ahead = [r for r in series if now - 3600 <= r["t"] <= now + 48 * 3600]
    cur = dustdevil.env_at(series, now)
    today = [r for r in ahead if r["t"] <= now + 18 * 3600 and r.get("ddp") is not None]
    peak = max(today, key=lambda r: r["ddp"], default=None)
    return {"point": [plat, plon], "now": cur, "peak": peak, "hours": ahead,
            "label": dustdevil.label(cur.get("ddp") if cur else None), "peak_label": dustdevil.label(peak["ddp"] if peak else None)}


def _snapshot_radar(rep_, pid_hint):
    """Copy the reflectivity frame nearest the sighting time into the sightings folder."""
    rt = datetime.fromisoformat(rep_["t"])
    cands = []
    known = list(products.items())            # the poller changes this dict while we look
    hint = products.get(pid_hint) if pid_hint else None
    hr = radars.get(hint.get("radar")) if hint else None
    if (hint and (hint.get("type") or "0") == "0" and hint.get("km") and hr and hr.get("lat") is not None
            and _km(rep_["lat"], rep_["lon"], hr["lat"], hr["lon"]) <= hint["km"]):      # only if it covers the spot
        cands.append(pid_hint)
    near = []
    for pid, p in known:
        r = radars.get(p.get("radar"))
        if (p.get("type") or "0") != "0" or not p.get("km") or not r or r.get("lat") is None:
            continue
        d = _km(rep_["lat"], rep_["lon"], r["lat"], r["lon"])
        if d <= p["km"]:
            near.append((p["km"], d, pid))             # the tightest range that still covers the spot
    cands += [pid for _, _, pid in sorted(near)]
    for pid in dict.fromkeys(cands):
        best = None
        d = FRAMES / pid
        if not d.exists():
            continue
        for f in d.glob("*.png"):
            ft = frame_time(f.name)
            if ft and (best is None or abs(ft - rt) < abs(best[0] - rt)):
                best = (ft, f)
        if best and abs(best[0] - rt) <= timedelta(minutes=20):
            SIGHTINGS.mkdir(parents=True, exist_ok=True)
            (SIGHTINGS / f"{rep_['id']}-radar.png").write_bytes(best[1].read_bytes())
            p, r = products[pid], radars.get(products[pid].get("radar")) or {}
            out = {"pid": pid, "frame": best[0].isoformat(), "km": p["km"], "radar": r.get("name")}
            if r.get("lat") is not None:
                rng = _km(rep_["lat"], rep_["lon"], r["lat"], r["lon"])
                out.update(range_km=round(rng, 1), beam_km=round(beam_height_km(rng), 2))
            return out
    return None


def beam_height_km(range_km, elev_deg=0.5):
    """Height of the centre of the lowest radar beam above the radar (4/3 Earth refraction)."""
    return range_km * math.sin(math.radians(elev_deg)) + range_km ** 2 / (2 * 8495.0)


async def _snapshot_env(rep_):
    """Model environment at the sighting's spot and hour. Returns "saved", "none" (the model has nothing for
    that hour, or it's too old) or raises when Open-Meteo or the internet is unavailable."""
    ts = datetime.fromisoformat(str(rep_["t"])).timestamp()
    age_days = (time.time() - ts) / 86400
    if not -2 <= age_days <= 90:
        return "none"
    midnight = datetime.now(ZoneInfo(TZ_NAME)).replace(hour=0, minute=0, second=0, microsecond=0).timestamp()
    past = 0
    if ts < midnight + 3600:                  # before today's first model hour: ask for the days before as well
        need = math.ceil((midnight - ts) / 86400) + 1
        past = next(b for b in (2, 7, 31, 92) if b >= min(need, 92))
    series = await point_env(rep_["lat"], rep_["lon"], past)
    env = dustdevil.env_at(series, ts)
    if not env or env.get("temp") is None:    # far enough back the model keeps only upper-air fields: not worth saving
        return "none"
    rep_["env"] = {k: v for k, v in env.items() if v is not None}
    return "saved"


def _radar_due(rep_):
    """A radar frame is still wanted: none saved yet, or the one saved is older than the sighting and a
    newer frame should have arrived by now (frames come every 5 to 10 minutes)."""
    try:
        rt = datetime.fromisoformat(str(rep_["t"]))
        age = (datetime.now(timezone.utc) - rt).total_seconds()
        if not 0 <= age <= RETENTION_HOURS * 3600:
            return False
        rad = rep_.get("radar")
        if not rad:
            return True
        return datetime.fromisoformat(rad["frame"]) < rt and 600 < age < 3600
    except Exception:
        return False


async def _snapshot_sighting(rid, pid_hint):
    rep_ = next((r for r in REPORTS if r.get("id") == rid), None)
    if not rep_:
        return
    try:
        rad = await run_in_threadpool(_snapshot_radar, rep_, pid_hint)
        if rad:
            rep_["radar"] = rad
    except Exception as e:
        log.warning("sighting radar snapshot failed: %s", e)
    try:
        await _snapshot_env(rep_)
    except Exception as e:      # Open-Meteo busy or the internet's down: sightings_backfill() tries again
        log.warning("sighting environment snapshot failed (will retry): %s", str(e)[:160])
    if not any(r.get("id") == rid for r in REPORTS):      # deleted while the snapshot ran: don't leave files behind
        _drop_sighting_files(rid)
        return
    save_settings()


async def sightings_backfill():
    """Every 10 minutes: sightings logged while Open-Meteo or the internet was unavailable get their environment,
    and recent ones get the radar frame that arrived after they were logged. Gentle on Open-Meteo: a few per
    round with a pause between, and an outage doesn't use up a sighting's attempts."""
    empty: dict = {}             # id -> rounds where the model answered but had nothing for that hour
    while True:
        await asyncio.sleep(600)
        try:
            done = 0
            for rep_ in list(REPORTS):
                rid = rep_.get("id")
                if not rid or not isinstance(rep_.get("t"), str):
                    continue
                changed = False
                if _radar_due(rep_):
                    try:
                        rad = await run_in_threadpool(_snapshot_radar, rep_, (rep_.get("radar") or {}).get("pid"))
                        if rad and rad != rep_.get("radar"):
                            rep_["radar"] = rad
                            changed = True
                    except Exception as e:
                        log.info("sighting radar retry failed: %s", str(e)[:120])
                if "env" not in rep_ and empty.get(rid, 0) < 6 and done < 8:
                    try:
                        if await _snapshot_env(rep_) == "saved":
                            changed = True
                        else:
                            empty[rid] = empty.get(rid, 0) + 1
                    except Exception as e:
                        log.info("sighting environment retry failed: %s", str(e)[:120])
                        done = 99                # the source is down: no more this round, and it doesn't count as a try
                    else:
                        done += 1
                        await asyncio.sleep(5)
                if changed and any(r.get("id") == rid for r in REPORTS):
                    save_settings()
        except asyncio.CancelledError:
            raise
        except Exception:
            log.exception("sightings backfill round failed")


@app.get("/api/reports")
async def list_reports():
    return {"reports": REPORTS}


_report_lock = asyncio.Lock()
SIGHTING_BODY_MAX = 24 * 1048576      # up to 6 photos, each shrunk to a few hundred kB on the device


@app.post("/api/reports")
async def add_report(request: Request):
    try:
        if int(request.headers.get("content-length") or 0) > SIGHTING_BODY_MAX:
            raise HTTPException(413, "too big: photos are shrunk before sending, this one wasn't")
    except ValueError:
        raise HTTPException(400, "bad request")
    raw_body = b""
    async for chunk in request.stream():
        raw_body += chunk
        if len(raw_body) > SIGHTING_BODY_MAX:
            raise HTTPException(413, "too big: photos are shrunk before sending, this one wasn't")
    try:
        body = json.loads(raw_body)
    except ValueError:
        raise HTTPException(400, "not JSON")
    if not isinstance(body, dict):
        raise HTTPException(400, "need lat, lon, kind")
    try:
        kind = str(body.get("kind", "other"))
        rep_ = {"lat": round(float(body["lat"]), 4), "lon": round(float(body["lon"]), 4),
                "kind": kind if kind in SIGHTING_KINDS else "other", "size": float(body["size"]) if body.get("size") not in (None, "") else None,
                "note": str(body.get("note") or "")[:200], "t": str(body.get("t") or datetime.now(timezone.utc).isoformat())}
        rt = datetime.fromisoformat(rep_["t"].replace("Z", "+00:00"))
        rep_["t"] = (rt if rt.tzinfo else rt.replace(tzinfo=timezone.utc)).astimezone(timezone.utc).isoformat()
        if body.get("olat") not in (None, "") and body.get("olon") not in (None, ""):      # where you were standing
            obs = {"lat": float(body["olat"]), "lon": float(body["olon"])}
            if valid_point(obs):
                rep_.update(olat=round(obs["lat"], 4), olon=round(obs["lon"], 4))
        cid = body.get("cid")
        if isinstance(cid, str) and re.fullmatch(r"[\w.-]{6,64}", cid):
            rep_["cid"] = cid
        if body.get("src") in ("gps", "pin", "home", "map"):
            rep_["src"] = body["src"]
        if body.get("acc") not in (None, ""):
            acc = float(body["acc"])
            if math.isfinite(acc) and acc >= 0:
                rep_["acc"] = round(min(acc, 1e6))
    except (KeyError, TypeError, ValueError, OverflowError):
        raise HTTPException(400, "need lat, lon, kind")
    if not valid_point(rep_) or (rep_["size"] is not None and not (math.isfinite(rep_["size"]) and 0 <= rep_["size"] <= 300)):
        raise HTTPException(400, "lat/lon or size out of range")
    # "photos": a list of up to SIGHTING_PHOTOS_MAX JPEG data URLs; "photo" (one) still works
    raw_photos = body.get("photos")
    if raw_photos in (None, ""):
        raw_photos = [body.get("photo")] if body.get("photo") not in (None, "") else []
    if not isinstance(raw_photos, list) or len(raw_photos) > SIGHTING_PHOTOS_MAX:
        raise HTTPException(400, f"up to {SIGHTING_PHOTOS_MAX} photos")
    import base64
    photos_bytes = []
    for photo in raw_photos:
        if not (isinstance(photo, str) and photo.startswith("data:image/jpeg;base64,")):
            raise HTTPException(400, "photo must be a JPEG")
        try:
            pb = base64.b64decode(photo.split(",", 1)[1], validate=True)
        except Exception:
            raise HTTPException(400, "photo isn't valid base64")
        if len(pb) > 3 * 1048576 or pb[:3] != b"\xff\xd8\xff":
            raise HTTPException(400, "photo must be a JPEG under 3 MB")
        photos_bytes.append(pb)
    # One at a time from the duplicate check to the append: the photo is written in a worker thread, and
    # without the lock the same sighting arriving twice at once (the page's Save and its resend queue), or two
    # in the same millisecond, would both pass the checks before either was stored.
    async with _report_lock:
        if rep_.get("cid"):
            for old in REPORTS:              # the same sighting sent again (its first answer was lost): don't store it twice
                if old.get("cid") == rep_["cid"]:
                    return {"reports": REPORTS, "id": old.get("id")}
        n = int(time.time() * 1000)
        taken = {r.get("id") for r in REPORTS}
        while f"r{n}" in taken:                  # two sightings in the same millisecond still get their own id
            n += 1
        rep_["id"] = f"r{n}"
        if photos_bytes:
            def write():
                SIGHTINGS.mkdir(parents=True, exist_ok=True)
                for i, pb in enumerate(photos_bytes):
                    write_atomic(SIGHTINGS / _photo_name(rep_["id"], i + 1), pb)
            await run_in_threadpool(write)
            rep_["photo"] = True
            rep_["photos"] = len(photos_bytes)
        REPORTS.append(rep_)
        for old in REPORTS[:-500]:
            _drop_sighting_files(old.get("id"))
        REPORTS[:] = REPORTS[-500:]
        save_settings()
    pid = str(body.get("pid") or "")
    _keep_task(asyncio.create_task(_snapshot_sighting(rep_["id"], pid if re.fullmatch(r"IDR\w{2,5}", pid) else None)))
    return {"reports": REPORTS, "id": rep_["id"]}


def _photo_name(rid, n):
    """Photo n of a sighting (1 = the first, kept as r123.jpg as before multiple photos)."""
    return f"{rid}.jpg" if n == 1 else f"{rid}-p{n}.jpg"


def _drop_sighting_files(rid):
    if rid and _RID_RE.fullmatch(str(rid)):
        (SIGHTINGS / f"{rid}-radar.png").unlink(missing_ok=True)
        for n in range(1, SIGHTING_PHOTOS_MAX + 1):
            (SIGHTINGS / _photo_name(rid, n)).unlink(missing_ok=True)


@app.delete("/api/reports/{rid}")
async def delete_report(rid: str):
    REPORTS[:] = [r for r in REPORTS if r.get("id") != rid]
    _drop_sighting_files(rid)
    save_settings()
    return {"reports": REPORTS}


@app.patch("/api/reports/{rid}")
async def edit_report(rid: str, request: Request):
    """Change a sighting afterwards: its type, hail size and note, and which photos it keeps.
    "keep" lists the photo numbers to keep (1 = first) in the order wanted, "add" new JPEG data URLs; up to 6 in all.
    Where and when it was aren't editable: the saved radar frame and forecast numbers belong to them."""
    try:
        if int(request.headers.get("content-length") or 0) > SIGHTING_BODY_MAX:
            raise HTTPException(413, "too big: photos are shrunk before sending, this one wasn't")
    except ValueError:
        raise HTTPException(400, "bad request")
    raw_body = b""
    async for chunk in request.stream():
        raw_body += chunk
        if len(raw_body) > SIGHTING_BODY_MAX:
            raise HTTPException(413, "too big: photos are shrunk before sending, this one wasn't")
    try:
        body = json.loads(raw_body)
    except ValueError:
        raise HTTPException(400, "not JSON")
    if not isinstance(body, dict) or not _RID_RE.fullmatch(rid):
        raise HTTPException(400, "bad request")
    upd = {}
    if "kind" in body:
        upd["kind"] = str(body["kind"]) if str(body["kind"]) in SIGHTING_KINDS else "other"
    if "note" in body:
        upd["note"] = str(body.get("note") or "")[:200]
    if "size" in body:
        try:
            size = float(body["size"]) if body["size"] not in (None, "") else None
        except (TypeError, ValueError):
            raise HTTPException(400, "hail size must be a number")
        if size is not None and not (math.isfinite(size) and 0 <= size <= 300):
            raise HTTPException(400, "hail size out of range")
        upd["size"] = size
    keep, add = body.get("keep"), body.get("add") or []
    if keep is not None and not (isinstance(keep, list) and all(isinstance(n, int) and 1 <= n <= SIGHTING_PHOTOS_MAX for n in keep)
                                 and len(set(keep)) == len(keep)):
        raise HTTPException(400, "keep: a list of photo numbers")
    if not isinstance(add, list):
        raise HTTPException(400, "add: a list of photos")
    import base64
    new_bytes = []
    for photo in add:
        if not (isinstance(photo, str) and photo.startswith("data:image/jpeg;base64,")):
            raise HTTPException(400, "photo must be a JPEG")
        try:
            pb = base64.b64decode(photo.split(",", 1)[1], validate=True)
        except Exception:
            raise HTTPException(400, "photo isn't valid base64")
        if len(pb) > 3 * 1048576 or pb[:3] != b"\xff\xd8\xff":
            raise HTTPException(400, "photo must be a JPEG under 3 MB")
        new_bytes.append(pb)
    async with _report_lock:
        rep_ = next((r for r in REPORTS if r.get("id") == rid), None)
        if not rep_:
            raise HTTPException(404, "no such sighting")
        had = int(rep_.get("photos") or 1) if rep_.get("photo") else 0
        if keep is not None or new_bytes:
            kept = [n for n in (keep if keep is not None else range(1, had + 1)) if n <= had]
            if len(kept) + len(new_bytes) > SIGHTING_PHOTOS_MAX:
                raise HTTPException(400, f"up to {SIGHTING_PHOTOS_MAX} photos")

            def rewrite():
                old = [(SIGHTINGS / _photo_name(rid, n)) for n in kept]
                pics = [f.read_bytes() for f in old if f.exists()] + new_bytes
                for i, pb in enumerate(pics):
                    write_atomic(SIGHTINGS / _photo_name(rid, i + 1), pb)
                for n in range(len(pics) + 1, SIGHTING_PHOTOS_MAX + 1):
                    (SIGHTINGS / _photo_name(rid, n)).unlink(missing_ok=True)
                return len(pics)
            n = await run_in_threadpool(rewrite)
            if n:
                rep_["photo"], rep_["photos"] = True, n
            else:
                rep_.pop("photo", None); rep_.pop("photos", None)
            rep_["pv"] = int(rep_.get("pv") or 0) + 1      # the pictures changed: pages fetch them again
        rep_.update(upd)
        if rep_.get("kind") != "hail":
            rep_["size"] = None
        save_settings()
    return {"reports": REPORTS, "id": rid}


@app.get("/api/reports/{rid}/{what}")
async def report_file(rid: str, what: str):
    m = re.fullmatch(r"photo([2-9])?", what)
    if not _RID_RE.fullmatch(rid) or not (m or what == "radar") or (m and int(m.group(1) or 1) > SIGHTING_PHOTOS_MAX):
        raise HTTPException(404, "not found")
    f = SIGHTINGS / (_photo_name(rid, int(m.group(1) or 1)) if m else f"{rid}-radar.png")
    if not f.exists():
        raise HTTPException(404, "not saved for this sighting")
    return FileResponse(f, media_type="image/jpeg" if m else "image/png", headers={"Cache-Control": "private, max-age=86400", "X-Content-Type-Options": "nosniff"})


SIGHTING_CSV = ["id", "t", "kind", "size", "lat", "lon", "olat", "olon", "src", "acc", "note", "photo", "radar_pid", "radar_frame",
                "radar_range_km", "radar_beam_km", "ddp", "wstar", "blh", "dts", "temp", "dew", "rh", "wind", "wdir", "gust", "cloud", "rain",
                "cape", "cin", "li", "lcl", "shear6", "srh1", "srh3", "stp", "scp", "lr75", "lr85"]


@app.get("/api/reports.csv")
async def reports_csv():
    import csv
    import io
    buf = io.StringIO()
    w = csv.writer(buf)
    w.writerow(SIGHTING_CSV)
    for r in REPORTS:
        env, rad = r.get("env") or {}, r.get("radar") or {}
        flat = {**env, **r, "radar_pid": rad.get("pid"), "radar_frame": rad.get("frame"), "radar_range_km": rad.get("range_km"),
                "radar_beam_km": rad.get("beam_km"), "photo": str(r.get("photos") or 1) if r.get("photo") else ""}
        row = ["" if flat.get(k) is None else flat.get(k) for k in SIGHTING_CSV]
        # text a spreadsheet would run as a formula gets a leading apostrophe (numbers such as -31.65 are left alone)
        w.writerow([f"'{v}" if isinstance(v, str) and v and v[0] in "=+-@\t\r" else v for v in row])
    return Response(buf.getvalue(), media_type="text/csv", headers={"Content-Disposition": 'attachment; filename="radarhound-sightings.csv"'})


@app.get("/api/borders")
async def get_borders():
    try:
        return {"lines": await extras.state_borders(app.state.http, DATA)}
    except Exception as e:
        raise HTTPException(502, f"borders unavailable: {e}")


@app.get("/api/towns")
async def get_towns():
    try:
        return {"towns": await extras.towns(app.state.http, DATA, map_centres())}
    except Exception as e:
        raise HTTPException(502, f"town list unavailable: {e}")


def _speakable(t: str) -> str:
    """BoM titles shout (DAMAGING WINDS) and abbreviate; make them read naturally."""
    t = re.sub(r"\b([A-Z]{4,}(?:\s+[A-Z]{2,})*)\b", lambda m: m.group(1).lower(), t)
    t = t.replace("km/h", " kilometres per hour").replace("&", " and ")
    t = re.sub(r"(\d)\s*km\b", r"\1 kilometres", t)
    points = {"N": "north", "NNE": "north north-east", "NE": "north-east", "ENE": "east north-east", "E": "east",
              "ESE": "east south-east", "SE": "south-east", "SSE": "south south-east", "S": "south",
              "SSW": "south south-west", "SW": "south-west", "WSW": "west south-west", "W": "west",
              "WNW": "west north-west", "NW": "north-west", "NNW": "north north-west"}
    t = re.sub(r"\b(N|NNE|NE|ENE|E|ESE|SE|SSE|S|SSW|SW|WSW|W|WNW|NW|NNW)\b(?= of )", lambda m: points[m.group(1)], t)
    return re.sub(r"\s+", " ", t).strip()


def _nearby_towns(lat, lon, km, limit=60):
    try:
        towns = json.loads((DATA / "towns.json").read_text()).get("towns", [])
    except Exception:
        return []
    out = []
    for t in towns:
        if math.hypot((t["la"] - lat) * 111.11, (t["lo"] - lon) * 111.11 * math.cos(math.radians(lat))) <= km:
            out.append(t["n"])
            if len(out) >= limit:
                break
    return out


async def bom_severe():
    """BoM warnings worth an alert (severe thunderstorm, severe weather, cyclone, tsunami, fire, heatwave,
    moderate or major flood), each with its page text."""
    try:
        bom = await cached("warnings|state", 300, lambda: bom_warnings(WARNINGS_FEED))
    except Exception:
        return []
    out = []
    for b in bom:
        title = re.sub(r"^\d{2}/\d{2}:\d{2}\s+\w+\s+", "", re.sub(r"\s+", " ", b["title"])).strip()
        low = title.lower()
        if low.startswith("cancellation") or low.startswith("final") or "marine wind" in low or "sheep graziers" in low:
            continue
        if not (b["level"] == "severe" or any(k in low for k in ("severe weather", "fire weather", "heatwave", "bushfire"))
                or (b["level"] == "flood" and ("major" in low or "moderate" in low))):
            continue
        kind = "severe weather" if "severe weather" in low else "flood" if "flood" in low else "thunderstorm" if "thunderstorm" in low else "other"
        try:
            body = await cached(f"wtext|{b['link']}", 600, lambda: extras.warning_text(app.state.http, b["link"], bom_fwo))
        except Exception:
            body = ""
        if b.get("areas"):                       # FTP warnings list their districts directly
            body = (body + " Districts: " + ", ".join(b["areas"])).strip()
        # The id names the warning, not this issue of it: BoM reissues the same warning with the district
        # list changed ("for parts of Central West, Great Southern ..."), and the FTP feed and the website
        # link it differently. A new id each time meant a new notification on every phone each time.
        core = re.sub(r"\s+for\s+(?:parts\s+of|people\s+in)\b.*$", "", title, flags=re.I)
        core = re.sub(r"\s+(?:district|districts)\b.*$", "", core, flags=re.I).strip().lower()
        wid = "bom-" + hashlib.sha1(f"{WARNINGS_FEED}|{core}".encode()).hexdigest()[:12]
        same = next((o for o in out if o["id"] == wid), None)
        if same:                                   # two BoM products of one kind at once: one alert, both texts
            same["body"] = (same["body"] + " " + body).strip()
            continue
        out.append({"id": wid, "title": title, "kind": kind, "link": b["link"], "pub": b.get("pub"), "body": body})
    return out


STORM_QUIET_MIN = 30        # a place gets a fresh storm alert only after this long with none near it


def _merge_near_storms(out, plat, plon, now):
    """One alert per warning type near a place, however many storm cells it is. A multicell cluster keeps
    spawning cells more than 20 km from the old ones, and each new cell is a new Radarhound warning: as
    separate alerts that meant a notification every few minutes for one storm. The merged alert keeps its id
    while storms keep coming, so phones update it instead of announcing again, until STORM_QUIET_MIN
    minutes pass with no warning of that type near the place."""
    alias = wxw.state.setdefault("alias", {})
    for k in [k for k, v in alias.items() if now - datetime.fromisoformat(v["seen"]) > timedelta(hours=6)]:
        alias.pop(k, None)
    groups = {}
    for a in out:
        if a["source"] == "radarhound" and a["near"]:
            groups.setdefault(a["type"], []).append(a)
    if not groups:
        return out
    result = [a for a in out if not (a["source"] == "radarhound" and a["near"])]
    for typ, grp in groups.items():
        key = f"{plat:.2f},{plon:.2f}|{typ}"
        prev = alias.get(key)
        grp.sort(key=lambda a: (not a["inside"], a["distance_km"]))
        oldest = min(grp, key=lambda a: a["issued"])
        if prev and now - datetime.fromisoformat(prev["seen"]) <= timedelta(minutes=STORM_QUIET_MIN):
            aid = prev["id"]
        else:
            aid = oldest["id"]
        alias[key] = {"id": aid, "seen": now.isoformat()}
        top = grp[0]
        if len(grp) == 1:
            result.append({**top, "id": aid})
            continue
        areas = list(dict.fromkeys(t for a in grp for t in a["areas"]))[:8]
        title = top["title"]
        result.append({**top, "id": aid, "areas": areas, "count": len(grp),
                       "inside": any(a["inside"] for a in grp), "issued": oldest["issued"],
                       "expires": max(a["expires"] for a in grp),
                       "hazards": list(dict.fromkeys(h for a in grp for h in a["hazards"])),
                       "text": f"{len(grp)} storms near you. " + top["text"],
                       "speech": _speakable(f"{title}s for {len(grp)} storms near you"
                                            + (f", including {_say_list(areas[:4])}" if areas else "") + ".")
                                 + (" This includes your location." if any(a["inside"] for a in grp) else "")})
    return result


def _say_list(names):
    names = [n for n in names if n][:5]
    return names[0] if len(names) == 1 else ", ".join(names[:-1]) + " and " + names[-1] if names else ""


def _bom_area_text(body: str, kind: str) -> str:
    """The parts of a BoM warning that say where it applies ("For people in ...", "Locations which may be
    affected include ..."). Matching the whole page is wrong: every WA warning says "Bureau of
    Meteorology, Perth" in its header and gives advice like "secure your home"."""
    parts = []
    for pat in (r"[Ff]or people in (.{0,500}?)(?:\.\s|Issued at)",
                r"[Ll]ocations (?:which|that) (?:may|could) be affected (?:include|are)\s*:?\s*(.{0,700}?)\.(?:\s|$)"):
        parts += re.findall(pat, body)
    if kind == "flood":
        # flood warnings name towns and gauges through the body; drop the header and the safety advice
        b = re.sub(r"Bureau of Meteorology[^.]{0,120}", " ", body)
        cut = re.search(r"(Emergency services advise|Safety advice|For emergency help)", b)
        parts.append(b[:cut.start()] if cut else b)
    return " ".join(parts)


@app.get("/api/alerts")
async def get_alerts(lat: float | None = None, lon: float | None = None, near: float = 50, far: float = 300, scope: str = "near"):
    """One alert feed for the web page and the phone app: Radarhound's own warnings and watches, BoM's severe
    ones, and damaging gusts measured near home, each with a short sentence to read aloud.
    Every alert says whether it is "near" (covers, or is within `near` km of, the point: home by default).
    scope "near" = only those; "all" = also Radarhound warnings, watches and gusts within `far` km (BoM
    warnings, which cover whole districts, only when they name a place near home). Near alerts come first."""
    if lat is not None and lon is not None and not (math.isfinite(lat) and math.isfinite(lon)):
        raise HTTPException(400, "bad position")
    plat, plon = (lat, lon) if lat is not None and lon is not None else (HOME["lat"], HOME["lon"])
    near, far = max(1.0, min(near, 500.0)), max(near, min(far, 5000.0))
    tz = ZoneInfo(TZ_NAME)
    now = datetime.now(timezone.utc)
    coslat = math.cos(math.radians(plat))
    km = lambda la, lo: math.hypot((la - plat) * 111.11, (lo - plon) * 111.11 * coslat)
    out = []
    names = {"TOR": "Tornado warning", "SVR": "Severe thunderstorm warning", "FFW": "Flash flood warning"}
    active = list(wxw.state["active"].values())          # the engine swaps in a new dict, so this is a safe snapshot
    for w in _dedupe([w for w in active if datetime.fromisoformat(w["expires"]) > now]):
        inside = wxw._in_poly(plat, plon, w["polygon"])
        # distance to the nearest corner of the warning area (0 inside), not to the storm's middle
        dist = 0.0 if inside else min(km(la, lo) for la, lo in w["polygon"])
        is_near = inside or dist <= near
        if not is_near and (scope != "all" or dist > far):
            continue
        until = datetime.fromisoformat(w["expires"]).astimezone(tz).strftime("%-I:%M %p")
        areas = w.get("towns") or []
        where = _say_list(areas) or "the area " + w["text"].split(" was located ")[-1].split(",")[0]
        # the event id stays the same when the national mosaic hands a storm to a radar (or back)
        out.append({"id": w.get("event") or w["id"], "source": "radarhound", "type": w["type"], "severity": 3 if w["type"] == "TOR" else 2,
                    "title": names.get(w["type"], w["title"]), "areas": areas, "inside": inside, "near": is_near, "distance_km": round(dist),
                    "issued": w["issued"], "expires": w["expires"], "text": w["text"], "hazards": w.get("hazards", []),
                    "lat": w["lat"], "lon": w["lon"],
                    "speech": _speakable(f"{names.get(w['type'], w['title'])} issued for {where}, until {until}.")
                              + (" This includes your location." if inside else "")})
    out = _merge_near_storms(out, plat, plon, now)
    local_names = [n.lower() for n in _nearby_towns(plat, plon, near) if n and len(n) > 3]
    for b in await bom_severe():
        title, kind, body = b["title"], b["kind"], b["body"]
        hay = (title + " " + _bom_area_text(body, kind)).lower()
        hits = [n for n in local_names if re.search(r"\b" + re.escape(n) + r"\b", hay)]
        is_near = bool(hits) or any(a in hay for a in BOM_AREAS)
        if not is_near and far < 1000:        # statewide feed: districts elsewhere in the state aren't "further away" alerts
            continue
        out.append({"id": b["id"],   # no issue time: updates don't re-alert
                    "source": "BoM", "type": "BOM", "bom_kind": kind, "severity": 2, "title": title,
                    "areas": [h.title() for h in hits[:6]], "inside": None, "near": is_near, "distance_km": None,
                    "issued": b.get("pub"), "expires": None, "text": title, "hazards": [], "link": b["link"],
                    "speech": f"Bureau of Meteorology. {_speakable(title).rstrip('.')}."
                              + (f" This includes {_say_list([h.title() for h in hits[:3]])}." if hits else "")})
    # Radarhound's model watches (damaging wind, severe thunderstorm, tornado, extreme heat, fire weather)
    for w in wxw.state.get("watches", []):
        if datetime.fromisoformat(w["valid_to"]) <= now:
            continue
        inside = wxw._in_poly(plat, plon, w["polygon"])
        dist = 0.0 if inside else min(km(la, lo) for la, lo in w["polygon"])
        is_near = inside or dist <= near
        if not is_near and (scope != "all" or dist > far):
            continue
        until = datetime.fromisoformat(w["valid_to"]).astimezone(tz)
        out.append({"id": w["id"], "source": "radarhound", "type": w["type"], "severity": 1,
                    "title": w["title"], "areas": [], "inside": inside, "near": is_near, "distance_km": round(dist),
                    "issued": w.get("valid_from"), "expires": w["valid_to"], "text": w["text"], "hazards": [],
                    "speech": f"{w['title']} {'for your area' if inside else 'near your area'}, until {until.strftime('%-I %p').lower()}. "
                              + _speakable(w["text"])})
    # damaging wind gusts actually measured at stations (90 km/h or more, last 40 minutes)
    try:
        stations = await cached("obsmap|state", 600, lambda: extras.station_obs(app.state.http, BOM, OBS_MAP_PRODUCT, bom_fwo))
    except Exception:
        stations = []
    for st in stations:
        g = st.get("gust")
        if not g or g < 90 or not st.get("time"):
            continue
        d = km(st["lat"], st["lon"])
        is_near = d <= near
        if not is_near and (scope != "all" or d > far):
            continue
        try:
            obs_t = datetime.fromisoformat(st["time"].replace("Z", "+00:00"))
        except ValueError:
            continue
        if now - obs_t > timedelta(minutes=40):
            continue
        out.append({"id": f"gust-{st['name']}-{obs_t:%Y%m%d%H}", "source": "radarhound", "type": "WIND", "severity": 2,
                    "title": "Damaging wind gust observed", "areas": [st["name"]], "inside": None, "near": is_near,
                    "distance_km": round(d), "issued": st["time"], "expires": None,
                    "text": f"A gust of {g:.0f} km/h was measured at {st['name']}.", "hazards": [],
                    "speech": f"Damaging wind gust of {g:.0f} kilometres per hour measured at {st['name']}."})
    out += await _extra_alerts(plat, plon, now, tz)
    # tropical cyclones close by, or forecast to come close
    try:
        for s in await cyclone_list():
            a = cyclone_alert(s, plat, plon, near, tz)
            if a:
                out.append(a)
    except Exception as e:
        log.info("cyclone alerts skipped: %s", e)
    # near ones first (most severe first), then the rest by distance
    out.sort(key=lambda a: (not a["near"], -a["severity"], a["distance_km"] if a["distance_km"] is not None else 0))
    return {"alerts": out, "point": [plat, plon], "generated": now.isoformat()}


LTG_ALERT_KM = float(os.getenv("LIGHTNING_ALERT_KM", "15"))


def nowcast_for(lat, lon):
    """Rain nowcast at a point from the nearest live radar covering it (or the national mosaic)."""
    # the 128 km loop (finer) for places up to 110 km out, the 256 km loop out to 230 km (it still leaves
    # room upwind to see rain coming); nearest radar first, finer loop first for the same radar
    cands = []
    for rid in list(RADARS) + [r for r in list(AUTO_RADARS) if r not in RADARS]:   # no pruning from a thread
        r = radars.get(rid) or SITES.get(rid) or {}
        if r.get("lat") is None:
            continue
        d = math.hypot((r["lat"] - lat) * 111.11, (r["lon"] - lon) * 111.11 * math.cos(math.radians(lat)))
        for suf, reach, rank in (("3", 110, 0), ("2", 230, 1)):
            p = products.get(f"IDR{rid}{suf}") or {}
            if p.get("available") and d <= reach:
                cands.append((rank, d, f"IDR{rid}{suf}", p.get("km") or (128 if suf == "3" else 256), r["lat"], r["lon"]))
    cands.sort(key=lambda c: (c[1] > 110, c[0], c[1]))     # within 110 km: 128 km loop; beyond: 256 km loop
    tries = [c[2:] for c in cands[:2]]
    if NATIONAL:
        tries.append((national.PID, national.HALF_KM, national.LAT0, national.LON0))
    for pid, km, la, lo in tries:
        nc = nowcast.nowcast(FRAMES, pid, km, la, lo, lat, lon)
        if nc:
            return nc
    return None


async def _extra_alerts(plat, plon, now, tz):
    """Lightning close by, a storm heading for the point, and rain about to start (flagged "rain" so the
    page and app only use it when switched on)."""
    out = []
    t1 = int(time.time() * 1000)
    try:
        rows = await run_in_threadpool(app.state.strikes.query, t1 - 10 * 60_000, t1, plat, plon, LTG_ALERT_KM)
    except Exception:
        rows = []
    near_rows = [r for r in rows if lightning.dist_km(plat, plon, r[1], r[2]) <= LTG_ALERT_KM]
    if near_rows:
        first = min(r[0] for r in near_rows)
        closest = min(lightning.dist_km(plat, plon, r[1], r[2]) for r in near_rows)
        out.append({"id": f"ltg-{first // 1_800_000}", "source": "radarhound", "type": "LTG", "severity": 1,
                    "title": "Lightning nearby", "areas": [], "inside": None, "near": True, "distance_km": round(closest),
                    "issued": datetime.fromtimestamp(first / 1000, timezone.utc).isoformat(), "expires": None,
                    "text": f"{len(near_rows)} lightning strike{'s' if len(near_rows) != 1 else ''} within {LTG_ALERT_KM:.0f} km in the last 10 minutes, the closest {closest:.0f} km away.",
                    "hazards": [], "speech": f"Lightning within {max(1, round(closest))} kilometres. Head indoors."})
    # storms tracked by the warning engine whose path passes close to the point within the hour
    coslat = math.cos(math.radians(plat))
    fresh = {k for k, t in wxw.state.get("storms_t", {}).items() if time.time() - t < 20 * 60}
    seen = set()
    for src, lst in list(wxw.state.get("storms", {}).items()):
        if src not in fresh:
            continue
        for st in lst:
            if not st.get("dir") or st.get("speed", 0) < 10 or st.get("age", 1) < 3:
                continue
            x, y = (st["lon"] - plon) * 111.11 * coslat, (st["lat"] - plat) * 111.11
            a = math.radians(st["dir"])
            vx, vy = st["speed"] * math.sin(a), st["speed"] * math.cos(a)
            tca = -(x * vx + y * vy) / (vx * vx + vy * vy)           # hours to closest approach
            if not 0 < tca <= 1:
                continue
            miss = math.hypot(x + vx * tca, y + vy * tca)
            if miss > 8:
                continue
            key = (round(st["lat"], 1), round(st["lon"], 1))
            if key in seen:
                continue
            seen.add(key)
            eta = now + timedelta(hours=tca)
            dist = math.hypot(x, y)
            heavy = st["dbz"] >= 55
            out.append({"id": f"arr-{st['id']}", "source": "radarhound", "type": "ARR", "severity": 1, "near": True,
                        "title": "Storm approaching", "areas": [], "inside": None, "distance_km": round(dist),
                        "issued": now.isoformat(), "expires": (eta + timedelta(minutes=20)).isoformat(),
                        "lat": st["lat"], "lon": st["lon"],
                        "text": f"A {'strong ' if heavy else ''}thunderstorm ({st['dbz']} dBZ) {dist:.0f} km away is moving towards you at {st['speed']} km/h, arriving around {eta.astimezone(tz):%-I:%M %p}.",
                        "hazards": [], "speech": f"{'Strong thunderstorm' if heavy else 'Thunderstorm'} approaching, arriving in about {max(5, round(tca * 60 / 5) * 5)} minutes."})
    # rain about to start (opt-in on each device)
    try:
        nc = await run_in_threadpool(nowcast_for, plat, plon)
    except Exception:
        nc = None
    if nc:
        w = nowcast.words(nc, tz)
        if w["starts_min"] is not None and 0 < w["starts_min"] <= 30:
            start = now + timedelta(minutes=w["starts_min"])
            out.append({"id": f"rain-{int(start.timestamp()) // 3600}", "source": "radarhound", "type": "RAIN", "severity": 0,
                        "near": True, "title": "Rain soon", "areas": [], "inside": None, "distance_km": None,
                        "issued": now.isoformat(), "expires": None, "text": w["text"], "hazards": [], "rain": True,
                        "speech": w["text"].replace(" min)", " minutes)")})
    return out


WMO_WORDS = {0: "clear", 1: "mostly clear", 2: "partly cloudy", 3: "cloudy", 45: "foggy", 48: "foggy", 51: "drizzly", 53: "drizzly",
             55: "drizzly", 61: "rainy", 63: "rainy", 65: "heavy rain", 80: "showers", 81: "showers", 82: "heavy showers",
             95: "thunderstorms", 96: "thunderstorms with hail", 99: "thunderstorms with hail"}


@app.get("/api/brief")
async def get_brief(lat: float | None = None, lon: float | None = None):
    """A short spoken-style summary for the day: forecast, rain range, storms and anything in force."""
    plat, plon = query_point(lat, lon)
    tz = ZoneInfo(TZ_NAME)
    now = datetime.now(tz)
    try:
        fc = await get_forecast(plat, plon)
    except HTTPException:
        fc = None
    parts = [f"Good {'morning' if now.hour < 12 else 'afternoon' if now.hour < 17 else 'evening'}."]
    if fc:
        parts += _brief_forecast(fc, now, tz)
    else:
        parts.append("The forecast isn't available right now.")
    al = await get_alerts(plat, plon, scope="near")
    warns = [a for a in al["alerts"] if a["severity"] >= 1 and a["type"] not in ("LTG", "RAIN")]
    if warns:
        parts.append("In force now: " + _say_list([a["title"] for a in warns[:3]]) + ".")
    else:
        parts.append("No warnings near you.")
    nc = await run_in_threadpool(nowcast_for, plat, plon)
    w = nowcast.words(nc, tz)
    if nc and w["starts_min"] is not None:
        parts.append(w["text"].replace(" min)", " minutes)"))
    return {"text": " ".join(parts), "point": [plat, plon]}


def _brief_forecast(fc, now, tz):
    D = fc["main"]["daily"]
    i = 0
    for k, t in enumerate(D["time"]):
        if datetime.fromtimestamp(t, tz).date() == now.date():
            i = k
    sky = WMO_WORDS.get(D["weather_code"][i], "mixed")
    lo, hi = D["temperature_2m_min"][i], D["temperature_2m_max"][i]
    parts = [f"Today looks {sky}, {round(lo)} to {round(hi)} degrees."]
    rr = (fc.get("rain_range") or {}).get(now.strftime("%Y-%m-%d"))
    if rr:
        if rr["chance"] < 15:
            parts.append("No rain expected.")
        else:
            lo_mm, hi_mm = (0 if rr["low"] < 1 else round(rr["low"])), max(1, round(rr["high"]))
            amt = f"up to {hi_mm} millimetres" if lo_mm == 0 else f"{lo_mm} to {hi_mm} millimetres"
            parts.append(f"{rr['chance']} percent chance of rain, {amt}.")
    g = D["wind_gusts_10m_max"][i]
    if g and g >= 50:
        parts.append(f"Gusts up to {round(g)} kilometres per hour.")
    H = fc["main"]["hourly"]
    capes = [c for t, c in zip(H["time"], H["cape"]) if c is not None and datetime.fromtimestamp(t, tz).date() == now.date()]
    if capes and max(capes) >= 800:
        parts.append(f"Storms possible, with instability up to {round(max(capes), -2):.0f}.")
    return parts


@app.get("/api/nowcast")
async def get_nowcast(lat: float | None = None, lon: float | None = None):
    plat, plon = query_point(lat, lon)
    nc = await run_in_threadpool(nowcast_for, plat, plon)
    return {"point": [plat, plon], "nowcast": nc, **nowcast.words(nc, ZoneInfo(TZ_NAME))}


@app.get("/api/verify")
async def get_verify(days: int = 30):
    return await run_in_threadpool(verify.summary, DATA, max(1, min(days, 365)))


@app.get("/api/metar")
async def get_metar():
    """Airport observations (METAR) from the US Aviation Weather Center, around home and every radar."""
    async def load():
        boxes = []
        for c in map_centres():
            r = c[2] if len(c) > 2 else 400
            dl, dn = r / 111.0, r / (111.0 * max(0.2, math.cos(math.radians(c[0]))))
            boxes.append((c[0] - dl, c[1] - dn, c[0] + dl, c[1] + dn))
        if NATIONAL:
            boxes = [(-45.0, 110.0, -9.0, 155.0)]
        seen, out = set(), []
        for b in boxes[:6]:
            r = await get_retry("https://aviationweather.gov/api/data/metar", {"bbox": ",".join(f"{v:.2f}" for v in b), "format": "json"})
            for m in r.json() if r.content.strip() else []:
                if m.get("icaoId") in seen or m.get("lat") is None:
                    continue
                seen.add(m["icaoId"])
                out.append({k: m.get(k) for k in ("icaoId", "name", "lat", "lon", "temp", "dewp", "wdir", "wspd", "wgst", "visib",
                                                  "altim", "rawOb", "reportTime", "fltCat", "cover", "wxString")})
        return out
    try:
        return {"metars": await cached("metar", 600, load)}
    except (httpx.HTTPError, ValueError) as e:
        raise HTTPException(502, f"METAR source unavailable: {e}")


WEBCAM_KEY = os.getenv("WINDY_WEBCAMS_KEY", "")


@app.get("/api/webcams")
async def get_webcams(lat: float | None = None, lon: float | None = None, radius: int = 100):
    """Public webcams near a point (Windy Webcams API; needs a free key in WINDY_WEBCAMS_KEY)."""
    if not WEBCAM_KEY:
        return {"webcams": [], "enabled": False}
    plat, plon = query_point(lat, lon)
    radius = max(5, min(radius, 250))
    async def load():
        r = await app.state.http.get("https://api.windy.com/webcams/api/v3/webcams", params={
            "nearby": f"{plat},{plon},{radius}", "include": "images,location,urls", "limit": 50},
            headers={"x-windy-api-key": WEBCAM_KEY}, timeout=20)
        r.raise_for_status()
        out = []
        for w in r.json().get("webcams", []):
            loc, img = w.get("location") or {}, (w.get("images") or {}).get("current") or {}
            out.append({"id": w.get("webcamId"), "title": w.get("title"), "lat": loc.get("latitude"), "lon": loc.get("longitude"),
                        "thumb": img.get("thumbnail") or img.get("preview"), "preview": img.get("preview"),
                        "url": ((w.get("urls") or {}).get("detail")), "updated": w.get("lastUpdatedOn")})
        return out
    try:
        return {"webcams": await cached(f"cams|{plat:.1f},{plon:.1f},{radius}", 900, load), "enabled": True}
    except (httpx.HTTPError, ValueError) as e:
        raise HTTPException(502, f"webcams unavailable: {e}")


GEO_COUNTRY = os.getenv("GEOCODE_COUNTRY", "au")


@app.get("/api/geocode")
async def geocode(q: str):
    """Find an address, suburb or town. Street addresses come from OpenStreetMap's Nominatim (used
    lightly, as its policy asks: cached, one search per request); place names from Open-Meteo."""
    q = q.strip()
    if len(q) < 3 or len(q) > 120:
        raise HTTPException(400, "type at least 3 characters")

    async def load():
        out, failed = [], 0
        try:
            r = await app.state.http.get("https://nominatim.openstreetmap.org/search", params={
                "q": q, "countrycodes": GEO_COUNTRY, "format": "jsonv2", "limit": 6, "addressdetails": 1},
                headers={"User-Agent": "radarhound/1.0 (self-hosted weather dashboard)"}, timeout=15)
            if r.status_code == 200:
                for x in r.json():
                    a = x.get("address", {})
                    short = (a.get("suburb") or a.get("town") or a.get("city") or a.get("village") or a.get("hamlet")
                             or x.get("name") or x["display_name"].split(",")[0])
                    out.append({"label": x["display_name"].replace(", Australia", ""), "name": short[:40],
                                "lat": round(float(x["lat"]), 5), "lon": round(float(x["lon"]), 5)})
            else:
                failed += 1
        except (httpx.HTTPError, ValueError, KeyError):
            failed += 1
        if len(out) < 3:
            try:
                r = await app.state.http.get("https://geocoding-api.open-meteo.com/v1/search", params={
                    "name": q, "count": 6, "language": "en", "format": "json", "countryCode": GEO_COUNTRY.upper()}, timeout=15)
                for x in (r.json().get("results") or []):
                    label = ", ".join(v for v in (x["name"], x.get("admin2"), x.get("admin1")) if v)
                    if not any(abs(o["lat"] - x["latitude"]) < 0.01 and abs(o["lon"] - x["longitude"]) < 0.01 for o in out):
                        out.append({"label": label, "name": x["name"][:40], "lat": round(x["latitude"], 5), "lon": round(x["longitude"], 5)})
            except (httpx.HTTPError, ValueError, KeyError):
                failed += 1
        return Partial(out[:8]) if failed or not out else out[:8]
    return {"results": await cached(f"geo|{q.lower()}", 86400, load)}


@app.get("/api/speech")
async def get_speech(text: str):
    """Spoken version of an alert (WAV), made on the server so it works on every device."""
    text = text.strip()[:400]
    if not text:
        raise HTTPException(400, "no text")
    if not (DATA / "voices" / f"{speech.VOICE}.onnx").exists():
        # never make a caller (the phone's alert service) wait for the 60 MB voice download
        if not getattr(app.state, "voice_task", None) or app.state.voice_task.done():
            app.state.voice_task = asyncio.create_task(speech.ensure_voice(DATA))
        raise HTTPException(503, "the alert voice is still downloading")
    try:
        path = await run_in_threadpool(speech.synthesize, DATA, text)
    except Exception as e:
        raise HTTPException(503, f"speech unavailable: {e}")
    return FileResponse(path, media_type="audio/wav", headers={"Cache-Control": "max-age=86400"})


@app.post("/api/follow")
async def follow_radar(body: dict):
    """Start following a BoM radar (128 km reflectivity + Doppler) for a few hours. BoM's loop page already
    holds the last hour or so, so the loop is ready as soon as the first poll finishes."""
    ids = [str(x) for x in (body.get("radars") or [body.get("radar", "")])]
    known = set(SITES) | set(radars) | national.known_ids(DATA)     # every BoM radar
    ids = [x for x in ids if x.isdigit() and (len(known) < 20 or x in known)][:16]
    if not ids:
        raise HTTPException(400, "bad radar")
    try:
        hours = float(body.get("hours", 3))
    except (TypeError, ValueError):
        hours = 3.0
    hours = min(max(hours, 0.25), 24.0) if math.isfinite(hours) else 3.0
    new = [x for x in ids if x not in followed()]
    for rid in ids:
        follow(rid, hours)
    if body.get("wait", True):
        # also a radar that is followed but has nothing to show yet (the seamless map started it a moment ago)
        need = [x for x in ids if x in new or (x not in RADARS and not any(
            products.get(f"IDR{x}{s}", {}).get("available") for s in AUTO_PRODUCTS))]

        async def fetch_loops():
            listing = await radar_listing()
            async with httpx.AsyncClient(headers=UA, timeout=20, follow_redirects=True) as client:
                for rid in need:
                    for suf in (PRODUCTS if rid in RADARS else AUTO_PRODUCTS):
                        try:
                            await poll_product(client, rid, suf, listing)
                        except Exception as e:
                            log.warning("poll %s%s failed: %s", rid, suf, e)
        # its own task, shielded: the browser reloading or giving up mustn't cancel the fetch half way.
        # The other ranges' basemaps come with the next poll cycle rather than holding up the click.
        if need:
            await asyncio.shield(_keep_task(asyncio.create_task(fetch_loops())))
    else:                        # seamless map: fetch in the background, the page checks back shortly
        async def bg():
            # loops first, several radars at once; basemaps follow in the normal poll cycle
            sem = asyncio.Semaphore(4)
            listing = await radar_listing()           # FTP when available (the website blocks busy addresses)
            async with httpx.AsyncClient(headers=UA, timeout=20, follow_redirects=True) as client:
                async def one(rid):
                    async with sem:
                        try:
                            for suf in AUTO_PRODUCTS:
                                await poll_product(client, rid, suf, listing)
                        except Exception as e:
                            log.warning("follow %s failed: %s", rid, e)
                await asyncio.gather(*(one(r) for r in new))
        _keep_task(asyncio.create_task(bg()))
    return {"radars": followed(), "new": new}


def _dedupe(items):
    """Prefer a radar's own (Doppler-backed) result over the coarse national mosaic for the same storm, and
    show a storm two radars both see (same event) once."""
    own, events = [], set()
    for w in items:
        if w.get("source") != national.PID:
            ev = w.get("event")
            if ev and ev in events:
                continue
            if ev:
                events.add(ev)
            own.append(w)
    nat = [w for w in items if w.get("source") == national.PID and (not w.get("event") or w["event"] not in events)
           and not any(abs(o["lat"] - w["lat"]) < 0.3 and abs(o["lon"] - w["lon"]) < 0.35 for o in own)]
    return own + nat


@app.get("/api/wxwarnings")
async def get_wxwarnings():
    now = datetime.now(timezone.utc)
    active = _dedupe([w for w in wxw.state["active"].values() if datetime.fromisoformat(w["expires"]) > now])
    order = {"TOR": 0, "SVR": 1, "FFW": 2}
    active.sort(key=lambda w: (order.get(w["type"], 9), -w.get("dbz", 0)))
    # only storms from sources still being watched and recently evaluated (a radar dropped after 2 hours
    # would otherwise leave its last ratings on screen forever)
    fresh = {k for k, t in wxw.state.get("storms_t", {}).items() if time.time() - t < 20 * 60 and (k == national.PID or k in followed())}
    storms = _dedupe([s for k, lst in wxw.state["storms"].items() if k in fresh for s in lst])
    rank = {"high": 2, "moderate": 1, "low": 0}
    storms.sort(key=lambda s: (-rank[(s["threat"] or {}).get("tornado", "low")], -rank[(s["threat"] or {}).get("supercell", "low")], -s["dbz"]))
    return {"active": active, "recent": wxw.state["recent"][-20:], "watches": wxw.state["watches"], "storms": storms[:30],
            "last_run": wxw.state["last_run"], "enabled": WXWARN}


@app.get("/api/status")
async def status():
    return {"products": products, "radars": radars, "lightning": lightning.status,
            "national": {k: v for k, v in national.state.items() if k != "radars"} | {"radars": len(national.state["radars"])}}


def _newest_frame_age(pid: str):
    d = FRAMES / pid
    newest = None
    if d.exists():
        for f in d.glob("*.png"):
            t = frame_time(f.name)
            if t and (newest is None or t > newest):
                newest = t
    return None if newest is None else (datetime.now(timezone.utc) - newest).total_seconds() / 60


def _health_level(age_min, ok_min, warn_min):
    if age_min is None:
        return "down"
    return "ok" if age_min <= ok_min else "warn" if age_min <= warn_min else "down"


@app.get("/api/health")
async def health():
    """A short traffic-light summary of every feed, for the indicator in the page header."""
    def ago(m):
        if m is None:
            return "no data"
        return "just now" if m < 1.5 else f"{m:.0f} min ago" if m < 90 else f"{m / 60:.1f} h ago"
    checks = []
    src = "FTP" if RADAR_SOURCE != "web" and time.time() >= _ftp_down_until else "website"
    for rid in RADARS:
        p3 = products.get(f"IDR{rid}3") or {}
        age = await run_in_threadpool(_newest_frame_age, f"IDR{rid}3")
        name = (SITES.get(rid) or radars.get(rid) or {}).get("name", f"Radar {rid}")
        lvl = _health_level(age, 15, 45)
        detail = f"newest frame {ago(age)}, via BoM {src}"
        if p3.get("error") and lvl != "ok":
            detail += f" ({p3['error']})"
        checks.append({"id": f"radar-{rid}", "name": f"Radar: {name}", "level": lvl, "detail": detail})
    if NATIONAL:
        age = await run_in_threadpool(_newest_frame_age, national.PID)
        lvl = _health_level(age, 15, 45)
        used = national.state.get("radars_used")
        checks.append({"id": "national", "name": "National mosaic", "level": lvl,
                       "detail": f"built {ago(age)}" + (f" from {used} radars" if used else "")
                       + (f" ({national.state['error']})" if national.state.get("error") and lvl != "ok" else "")})
    if RADAR_SOURCE != "web":
        ws = bomwarn.state
        age = (time.time() - ws["last"]) / 60 if ws.get("last") else None
        lvl = "ok" if age is not None and age < 15 else "warn" if ws.get("loaded") else "down"
        detail = (f"checked {ago(age)} via FTP" if age is not None else "not loaded yet") + (f" ({ws['error']})" if ws.get("error") else "")
        if lvl != "ok" and RADAR_SOURCE == "auto":      # bom_warnings() uses the website's RSS meanwhile
            lvl, detail = "warn", f"from the BoM website while FTP is unavailable (FTP: {detail})"
        checks.append({"id": "warnings", "name": "BoM warnings", "level": lvl, "detail": detail})
    if bomftp.state.get("ok") is False:
        checks.append({"id": "ftp", "name": "BoM FTP feed", "level": "warn" if RADAR_SOURCE == "auto" else "down",
                       "detail": f"unreachable ({bomftp.state.get('error')})" + ("; using the website meanwhile" if RADAR_SOURCE == "auto" else "")})
    ls = lightning.status
    if ls.get("error") == "disabled":
        pass
    else:
        last = (time.time() - ls["last_strike"] / 1000) / 60 if ls.get("last_strike") else None
        lvl = "ok" if ls.get("connected") else "warn" if last is not None and last < 30 else "down"
        checks.append({"id": "lightning", "name": "Lightning", "level": lvl,
                       "detail": ("connected" if ls.get("connected") else f"reconnecting ({ls.get('error') or 'no connection'})")
                       + (f", last strike in range {ago(last)}" if last is not None else "")})
    order = {"ok": 0, "warn": 1, "down": 2}
    overall = max((c["level"] for c in checks), key=order.get, default="ok")
    return {"level": overall, "checks": checks, "source": src}


# ---------------------------------------------------------------- static
FRAMES.mkdir(parents=True, exist_ok=True)
LAYERS.mkdir(parents=True, exist_ok=True)
app.mount("/frames", StaticFiles(directory=FRAMES), name="frames")
app.mount("/layers", StaticFiles(directory=LAYERS), name="layers")
app.mount("/static", StaticFiles(directory=STATIC), name="static")


async def update_checker():
    """Look at GitHub's version.json a minute after start, then every 6 hours."""
    await asyncio.sleep(60)
    while True:
        try:
            r = await app.state.http.get(UPDATE_URL, timeout=20)
            r.raise_for_status()
            info = r.json()
            if not isinstance(info, dict) or "version" not in info:
                raise ValueError("no version in it")
            LATEST.update(info={k: info.get(k) for k in ("version", "app", "date", "notes")}, error=None)
            if _ver(info["version"]) > _ver(VERSION_INFO.get("version")):
                log.info("Radarhound %s is out (this server runs %s)", info["version"], VERSION_INFO.get("version"))
        except Exception as e:
            LATEST["error"] = str(e) or type(e).__name__
        LATEST["checked"] = datetime.now(timezone.utc).isoformat()
        await asyncio.sleep(6 * 3600)


@app.get("/api/version")
async def get_version():
    """This server's version, the app version it hands out, and the newest on GitHub (checked every 6 h)."""
    latest = LATEST["info"]
    return {"version": VERSION_INFO.get("version"), "app": VERSION_INFO.get("app"), "install": INSTALL_KIND,
            "reinstall_below": VERSION_INFO.get("reinstall_below"),
            "latest": latest, "checked": LATEST["checked"], "check": UPDATE_CHECK,
            "update": bool(latest and _ver(latest.get("version")) > _ver(VERSION_INFO.get("version"))),
            "notes": VERSION_INFO.get("notes")}


@app.get("/app")
async def app_page():
    """Phone-friendly download page for the Android app."""
    apk = STATIC / "downloads" / "radarhound.apk"
    size = f"{apk.stat().st_size / 1e6:.1f} MB" if apk.exists() else "not built"
    return Response(f"""<!doctype html><html><head><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Get Radarhound</title><style>body{{background:#0f1a20;color:#d6e2e4;font-family:system-ui,sans-serif;padding:28px 22px;line-height:1.5}}
a.b{{display:block;text-align:center;background:#f2a93b;color:#0f1a20;font-weight:700;padding:14px;border-radius:10px;text-decoration:none;margin:18px 0}}
h1{{color:#f2a93b;margin:0}} code{{background:#1b2c35;padding:1px 5px;border-radius:5px}} small{{color:#8aa0a6}}</style></head><body>
<img src="/static/logo.svg" alt="" width="64" height="64"><h1>Radarhound</h1><p>Install the Android app, then connect it to this server.</p>
<a class="b" href="/app/radarhound.apk">Download for Android ({size})</a>
<p><small><b>Have the old app (2.7.0 or earlier)?</b> Uninstall it first: 2.8.0 is signed with a new key, so Android
won't install it over the old one ("App not installed"). You'll enter the server address and home again once.
Later updates install over the top.</small></p>
<p><small>Android will ask you to allow installs from your browser the first time. When the app opens, enter this server's address:</small><br>
<code id="u"></code></p>
<p><b>iPhone / iPad:</b> open this server in Safari, tap Share, then <b>Add to Home Screen</b>. Radarhound opens full screen like an app.</p>
<p><b>PC:</b> in Chrome or Edge, use the install icon in the address bar (works on <code>localhost</code> or an https address).</p>
<script>document.getElementById("u").textContent = location.origin;</script></body></html>""", media_type="text/html")


@app.get("/app/radarhound.apk")
@app.get("/app/wxdeck.apk")            # the old name, for links saved before the rename
async def app_apk():
    apk = STATIC / "downloads" / "radarhound.apk"
    if not apk.exists():
        raise HTTPException(404, "the Android app hasn't been built into this server")
    return FileResponse(apk, media_type="application/vnd.android.package-archive", filename="radarhound.apk")


@app.get("/sw.js")
async def service_worker():
    return FileResponse(STATIC / "sw.js", media_type="application/javascript")


_index_cache = {"key": None, "html": None}


def _asset_versions():
    """Content hash of every app file, so browsers (which keep /static files for a year) always load
    the current version after an update without anyone bumping version numbers by hand."""
    import hashlib
    out = {}
    for f in STATIC.glob("*.*"):
        if f.suffix in (".js", ".css"):
            out[f.name] = hashlib.md5(f.read_bytes()).hexdigest()[:10]
    return out


@app.get("/")
async def index():
    files = sorted(STATIC.glob("*.*"))
    key = tuple((f.name, f.stat().st_mtime) for f in files)
    if _index_cache["key"] != key:
        v = _asset_versions()
        html = (STATIC / "index.html").read_text(encoding="utf-8")  # not cp1252: index.html has non-ASCII bytes
        html = re.sub(r'(/static/([\w.-]+\.(?:js|css)))\?v=\w+', lambda m: f"{m.group(1)}?v={v.get(m.group(2), '1')}", html)
        html = html.replace("<head>", f"<head>\n<script>window.WXV = {json.dumps(v)};</script>", 1)
        _index_cache.update(key=key, html=html)
    return Response(_index_cache["html"], media_type="text/html", headers={"Cache-Control": "no-cache"})
