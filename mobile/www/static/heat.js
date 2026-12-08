/* Radarhound: heat across Australia. A heat map built from every BoM station (temperature now, feels-like,
   today's high, overnight low, change since yesterday, dew point), and a panel that answers what (hottest
   and coldest places), who (roughly how many people are in each heat band) and why (the wind, the air mass
   overhead, cloud, humidity, sea breezes and changes on the way, place by place).
   Data: /api/heat (the server, or phone-server.js in phone mode). Uses globals from app.js and layers.js. */
"use strict";

const SC_HEAT = scale([[-5, "#3b2f8f"], [0, "#2f5fb0"], [8, "#3fb0d0"], [15, "#7dd36a"], [22, "#f7e83a"], [28, "#f5a623"], [33, "#f07b17"],
  [38, "#e0261f"], [42, "#b0153f"], [45, "#8f1a5f"], [48, "#4a0a3a"]]);
const SC_D24 = scale([[-12, "#2c3f9e"], [-7, "#2f6fb0"], [-3, "#7fb6d6"], [0, "#d9dde0"], [3, "#f7c98a"], [7, "#f07b17"], [12, "#b0151a"]]);
const SC_DEWP = scale([[-10, "#5a3a14"], [0, "#a0743a"], [8, "#d8c89a"], [14, "#7dd36a"], [18, "#2fc0a0"], [22, "#2f6fb0"], [26, "#5a2fb0"]]);
const HEAT_VARS = {
  t: { name: "Temperature now", key: "t", sc: SC_HEAT },
  app: { name: "Feels like", key: "app", sc: SC_HEAT },
  tmax: { name: "Today's high so far", key: "tmax", sc: SC_HEAT },
  tmin: { name: "Overnight low", key: "tmin", sc: SC_HEAT },
  d24: { name: "Change since yesterday", fn: s => (s.t != null && s.t24 != null ? s.t - s.t24 : null), sc: SC_D24, signed: true },
  td: { name: "Dew point (mugginess)", key: "td", sc: SC_DEWP },
};
S.heat = { data: null, fetched: 0, loading: false, field: null, warn: [], warnFetched: 0, error: null, bins: null };
const heatVar = () => HEAT_VARS[S.settings.heatVar] || HEAT_VARS.t;
const heatVal = (s, V = heatVar()) => { const v = V.fn ? V.fn(s) : s[V.key]; return v == null || !Number.isFinite(+v) ? null : +v; };
const kmLL = (la1, lo1, la2, lo2) => Math.hypot((la2 - la1) * KM_PER_DEG, (lo2 - lo1) * KM_PER_DEG * Math.cos((la1 + la2) / 2 * Math.PI / 180));
const degC = (v, dp = 0) => (v == null ? "–" : `${v.toFixed(dp)}°`);
const signC = v => (v == null ? "–" : `${v > 0 ? "+" : v < 0 ? "−" : "±"}${Math.abs(v).toFixed(0)}°`);
const fmtHeat = (v, V = heatVar()) => (V.signed ? signC(v) : degC(v, 1));

// ---------------------------------------------------------------- data
async function ensureHeat(force = false) {
  if (!S.settings.heat || S.heat.loading || !S.cfg) return;           // after the config (time zone, home) has loaded
  if (!force && Date.now() - S.heat.fetched < 10 * 60e3) return;
  S.heat.loading = true;
  try {
    const r = await fetch("/api/heat");
    if (!r.ok) throw new Error((await r.json().catch(() => ({}))).detail || `HTTP ${r.status}`);
    const d = await r.json();
    // Australia only: BoM's Tasmanian feed also carries Antarctic and Macquarie Island stations, always the "coldest"
    d.stations = d.stations.filter(s => s.lat != null && s.lon != null && s.lat > -44.5);
    S.heat.data = d; S.heat.fetched = Date.now(); S.heat.error = null; S.heat.field = null; S.heat.bins = null; S.heat.towns = null;
  } catch (e) {
    S.heat.error = String(e.message || e); S.heat.fetched = Date.now() - 8 * 60e3;       // try again in two minutes
  } finally { S.heat.loading = false; }
  ensureHeatWarnings();
  renderHeatPanel(); draw();
}
async function ensureHeatWarnings() {
  if (Date.now() - S.heat.warnFetched < 10 * 60e3) return;
  S.heat.warnFetched = Date.now();
  const r = await getJson("/api/warnings?scope=national");
  if (r) { S.heat.warn = r.warnings || []; renderHeatPanel(); if (typeof renderCyclonePanel === "function") renderCyclonePanel(); }
}

// stations bucketed by 2° so lookups only look nearby
function heatBins() {
  if (S.heat.bins) return S.heat.bins;
  const B = new Map();
  for (const s of S.heat.data.stations) {
    const k = `${Math.floor(s.lat / 2)},${Math.floor(s.lon / 2)}`;
    (B.get(k) || B.set(k, []).get(k)).push(s);
  }
  return (S.heat.bins = B);
}
// inverse-distance estimate at a point from the nearest stations (within `reach` km); null if none
function heatAt(lat, lon, V = heatVar(), reach = 300) {
  if (!S.heat.data) return null;
  const B = heatBins(), bi = Math.floor(lat / 2), bj = Math.floor(lon / 2), near = [];
  for (let i = bi - 2; i <= bi + 2; i++) for (let j = bj - 2; j <= bj + 2; j++) for (const s of B.get(`${i},${j}`) || []) {
    const v = heatVal(s, V);
    if (v == null) continue;
    const d = kmLL(lat, lon, s.lat, s.lon);
    if (d <= reach) near.push([d, v, s]);
  }
  if (!near.length) return null;
  near.sort((a, b) => a[0] - b[0]);
  let ws = 0, vs = 0;
  for (const [d, v] of near.slice(0, 6)) { const w = 1 / Math.max(25, d * d); ws += w; vs += w * v; }
  return { v: vs / ws, d: near[0][0], s: near[0][2] };
}
function nearestStation(lat, lon, maxKm = 60) {
  if (!S.heat.data) return null;
  let best = null;
  for (const s of S.heat.data.stations) { const d = kmLL(lat, lon, s.lat, s.lon); if (d <= maxKm && (!best || d < best.d)) best = { s, d }; }
  return best && best.s;
}

// ---------------------------------------------------------------- the map layer
function heatMaskReady() {
  if (isNational()) return !!S.nat.base;
  isLand(0, 0);                                    // builds the radar's land mask once its map has loaded
  return !!(seaMask && seaMask.radar === S.radar.id);
}
function heatField() {
  const D = S.heat.data, V = heatVar();
  if (!D || !S.radar) return null;
  const masked = heatMaskReady(), nat = isNational();
  const key = `${S.radar.id}|${S.settings.heatVar}|${D.generated}|${masked}`;
  if (S.heat.field && S.heat.field.key === key) return S.heat.field;
  const half = nat ? 2600 : 512, N = nat ? 260 : 256, k = 2 * half / N;
  const pts = [];
  for (const s of D.stations) { const v = heatVal(s, V); if (v != null) { const [x, y] = latLonToKm(s.lat, s.lon); pts.push([x, y, v]); } }
  const CELL = 150, grid = new Map();
  for (const p of pts) { const g = `${Math.floor(p[0] / CELL)},${Math.floor(p[1] / CELL)}`; (grid.get(g) || grid.set(g, []).get(g)).push(p); }
  const reach = nat ? 450 : 300, cv = document.createElement("canvas"); cv.width = cv.height = N;
  const g = cv.getContext("2d"), img = g.createImageData(N, N), px = img.data, vals = new Float32Array(N * N).fill(NaN);
  const near = [];
  for (let j = 0; j < N; j++) for (let i = 0; i < N; i++) {
    const x = -half + (i + 0.5) * k, y = half - (j + 0.5) * k;
    if (masked && !isLand(x, y)) continue;
    near.length = 0;
    const gx = Math.floor(x / CELL), gy = Math.floor(y / CELL), r = Math.ceil(reach / CELL);
    for (let a = gx - r; a <= gx + r; a++) for (let b = gy - r; b <= gy + r; b++) {
      const L = grid.get(`${a},${b}`);
      if (L) for (const p of L) { const d = Math.hypot(p[0] - x, p[1] - y); if (d <= reach) near.push([d, p[2]]); }
    }
    if (!near.length) continue;
    near.sort((a, b) => a[0] - b[0]);
    let ws = 0, vs = 0;
    for (let q = 0; q < Math.min(6, near.length); q++) { const w = 1 / Math.max(25, near[q][0] ** 2); ws += w; vs += w * near[q][1]; }
    const v = vs / ws, c = V.sc(v), o = (j * N + i) * 4;
    vals[j * N + i] = v;
    if (!c) continue;
    const dn = near[0][0], fade = dn <= 200 ? 1 : Math.max(0, 1 - (dn - 200) / (reach - 200));
    px[o] = c[0]; px[o + 1] = c[1]; px[o + 2] = c[2]; px[o + 3] = Math.round(255 * fade);
  }
  g.putImageData(img, 0, 0);
  return (S.heat.field = { key, canvas: cv, vals, N, half });
}
function drawHeat(p) {
  if (!S.settings.heat || S.settings.view === "fc" || !S.heat.data || !S.radar || S.radar.lat == null) return;
  const f = heatField();
  if (!f) return;
  ctx.globalAlpha = (S.settings.heatOpacity ?? 70) / 100;
  ctx.imageSmoothingEnabled = true;
  drawCentered(f.canvas, f.N, f.half);
  ctx.imageSmoothingEnabled = S.settings.smooth;
  ctx.globalAlpha = 1;
}
// station numbers and the hottest / coldest markers, above everything but the tools
function drawHeatLabels() {
  if (!S.settings.heat || S.settings.view === "fc" || !S.heat.data || !S.radar || S.radar.lat == null) return;
  const V = heatVar(), d = dpr(), used = [];
  const list = S.heat.data.stations.map(s => ({ s, v: heatVal(s, V) })).filter(o => o.v != null);
  if (!list.length) return;
  list.sort((a, b) => (V.signed ? Math.abs(b.v) - Math.abs(a.v) : b.v - a.v));
  const hi = list.reduce((a, b) => (b.v > a.v ? b : a)), lo = list.reduce((a, b) => (b.v < a.v ? b : a));
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  ctx.font = `600 ${11 * d}px "Barlow Semi Condensed", sans-serif`;
  const label = (o, txt, col) => {
    const [sx, sy] = kmToScreen(...latLonToKm(o.s.lat, o.s.lon));
    if (sx < 0 || sy < 0 || sx > canvas.width || sy > canvas.height) return false;
    if (used.some(([ux, uy]) => Math.abs(ux - sx) < 34 * d && Math.abs(uy - sy) < 18 * d)) return false;
    used.push([sx, sy]);
    ctx.lineWidth = 3 * d; ctx.strokeStyle = "rgba(10,18,22,.9)"; ctx.strokeText(txt, sx - 8 * d, sy + 4 * d);
    ctx.fillStyle = col; ctx.fillText(txt, sx - 8 * d, sy + 4 * d);
    return true;
  };
  for (const [o, tag, col] of [[hi, "▲", "#ff8a8a"], [lo, "▼", "#8ac8ff"]]) {     // extremes first so they always show
    if (o === lo && V.signed && lo.v >= 0) continue;
    label(o, `${tag} ${fmtHeat(o.v, V)}`, col);
  }
  if (S.settings.stations || S.settings.heatLabels === false) return;
  const cap = Math.max(20, Math.round(canvas.width * canvas.height / (d * d) / 7000));
  let n = 0;
  for (const o of list) if (o !== hi && o !== lo && label(o, V.signed ? signC(o.v) : `${Math.round(o.v)}`, "#ffffff") && ++n >= cap) break;
}
function heatReadout(x, y) {
  if (!S.settings.heat || !S.heat.data || !S.radar) return "";
  const [lat, lon] = kmToLatLon(x, y), V = heatVar(), e = heatAt(lat, lon, V, 250);
  if (!e) return "";
  const c = V.sc(e.v);
  return `<div class="heat-ro">${c ? `<span class="swatch" style="background:rgb(${c.join(",")})"></span>` : ""}<small>${esc(V.name)}:</small> about ${fmtHeat(e.v, V)}`
    + ` <small>(nearest: ${esc(e.s.name)} ${fmtHeat(heatVal(e.s, V), V)}, ${Math.round(e.d)} km)</small></div>`;
}

// ---------------------------------------------------------------- who: people in each heat band
function heatTowns() {
  if (S.heat.towns) return S.heat.towns;
  // one entry per population centre: drop places inside a bigger town's footprint (suburbs)
  const raw = (S.heat.data.towns || []).slice().sort((a, b) => b.pop - a.pop), kept = [];
  const radius = t => Math.min(45, Math.max(3, 6 * Math.sqrt(t.pop / 1e5)));
  for (const t of raw) {
    if (!(t.pop > 0)) continue;
    if (kept.some(k => Math.abs(k.la - t.la) < 0.5 && kmLL(k.la, k.lo, t.la, t.lo) < radius(k))) continue;
    kept.push(t);
  }
  return (S.heat.towns = kept);
}
function peopleBands(V) {
  const towns = heatTowns();
  if (!towns.length) return null;
  const bands = [[45, "45° and over"], [40, "40–45°"], [35, "35–40°"], [30, "30–35°"]].map(([lo, name]) => ({ lo, name, pop: 0, towns: [] }));
  let total = 0, counted = 0;
  for (const t of towns) {
    total += t.pop;
    const e = heatAt(t.la, t.lo, V, 150);
    if (!e) continue;
    counted += t.pop;
    const b = bands.find(b => e.v >= b.lo);
    if (b) { b.pop += t.pop; b.towns.push({ ...t, v: e.v }); }
  }
  return { bands, total, counted };
}
const people = n => (n >= 1e6 ? `${(n / 1e6).toFixed(n >= 1e7 ? 0 : 1)} million` : n >= 1e4 ? `${Math.round(n / 1e3)},000` : n >= 1000 ? `${(n / 1000).toFixed(1)}k`.replace(".0k", ",000") : `${Math.round(n / 10) * 10}`);

// ---------------------------------------------------------------- why: plain-English reasons, place by place
const WIND_WORD = deg => `${["northerly", "north-easterly", "easterly", "south-easterly", "southerly", "south-westerly", "westerly", "north-westerly"][Math.round(deg / 45) % 8]}`;
function modelAt(A, key, t) {
  const T = A.hourly && A.hourly.time;
  if (!T || !T.length) return null;
  let b = -1, bd = Infinity;
  for (let i = 0; i < T.length; i++) { const d = Math.abs(T[i] - t); if (d < bd) { bd = d; b = i; } }
  const v = bd <= 5400 ? A.hourly[key][b] : null;
  return v == null ? null : +v;
}
function modelDay(A, nowS) {
  const T = (A.daily && A.daily.time) || [];
  let k = -1;
  for (let i = 0; i < T.length; i++) if (T[i] <= nowS) k = i;
  return k < 0 ? null : { today: { max: A.daily.tmax[k], min: A.daily.tmin[k] }, tomorrow: k + 1 < T.length ? { max: A.daily.tmax[k + 1], min: A.daily.tmin[k + 1] } : null };
}
// is it sea at a lat/lon? (null when the land mask doesn't reach there)
function seaAt(lat, lon) {
  if (!S.radar) return null;
  const [x, y] = latLonToKm(lat, lon);
  if (isNational()) return S.nat.base ? !isLand(x, y) : null;
  if (Math.abs(x) > 500 || Math.abs(y) > 500 || !heatMaskReady()) return null;
  return !isLand(x, y);
}
const offset = (lat, lon, brg, km) => [lat + km * Math.cos(brg * Math.PI / 180) / KM_PER_DEG, lon + km * Math.sin(brg * Math.PI / 180) / (KM_PER_DEG * Math.cos(lat * Math.PI / 180))];

function heatWhy(A) {
  const now = Date.now() / 1000, st = nearestStation(A.la, A.lo, 60), why = [];
  const t = st && st.t != null ? st.t : modelAt(A, "t", now);
  const localH = ((now + (A.utc_offset || 0)) / 3600 % 24 + 24) % 24, day = localH >= 9 && localH < 18, night = localH >= 20 || localH < 6;
  const dir = st && st.dir != null ? st.dir : modelAt(A, "wd", now), spd = st && st.spd != null ? st.spd : modelAt(A, "ws", now);
  // 1. where the air is coming from: the stations upwind, or the sea
  if (dir != null && spd != null && spd >= 8 && t != null) {
    const ups = S.heat.data.stations.filter(s => {
      if (s.t == null) return false;
      const d = kmLL(A.la, A.lo, s.lat, s.lon);
      if (d < 100 || d > 600) return false;
      const brg = haversine(A.la, A.lo, s.lat, s.lon).brg, diff = Math.abs(((brg - dir) + 540) % 360 - 180);
      return diff <= 35;
    });
    const seaSamples = [40, 90, 160].map(km => seaAt(...offset(A.la, A.lo, dir, km)));
    const fromSea = seaSamples.every(v => v === true);
    if (fromSea) {
      const tx = st && st.tmax != null && day && localH >= 12 && st.tmax - t >= 3
        ? `the sea breeze has arrived (${WIND_WORD(dir)}, ${Math.round(spd)} km/h): down ${Math.round(st.tmax - t)}° from ${degC(st.tmax, 1)} earlier`
        : `the wind is blowing in off the sea (${WIND_WORD(dir)}, ${Math.round(spd)} km/h), which keeps it milder than inland`;
      why.push({ w: 3, k: "cool", t: tx[0].toUpperCase() + tx.slice(1) + "." });
    } else if (ups.length) {
      const mean = ups.reduce((a, s) => a + s.t, 0) / ups.length, hot = ups.reduce((a, b) => (b.t > a.t ? b : a));
      const dd = mean - t;
      const inland = seaSamples.every(v => v === false) && ups.some(s => kmLL(A.la, A.lo, s.lat, s.lon) > 250) ? " from inland" : "";
      if (dd >= 2.5) why.push({ w: 3 + dd / 3, k: "hot", t: `${WIND_WORD(dir)[0].toUpperCase() + WIND_WORD(dir).slice(1)} winds (${Math.round(spd)} km/h) are carrying hotter air in${inland}: upwind it's ${degC(mean)} on average (${esc(hot.name)} ${degC(hot.t, 1)}).` });
      else if (dd <= -2.5) why.push({ w: t >= 38 ? 1.2 : 3 - dd / 3, k: "cool", t: `${WIND_WORD(dir)[0].toUpperCase() + WIND_WORD(dir).slice(1)} winds (${Math.round(spd)} km/h) are bringing cooler air: upwind it's ${degC(mean)} on average.` });
      else why.push({ w: 1, k: "", t: `Air arriving on the ${WIND_WORD(dir)} wind is about the same temperature (${degC(mean)} upwind).` });
    }
  } else if (spd != null && spd < 8 && day) {
    why.push({ w: 1.5, k: "", t: "Light winds: the sun heats the same air all day with little mixing in from elsewhere." });
  }
  // 2. the air mass overhead
  const t850 = modelAt(A, "t850", now), wd850 = modelAt(A, "wd850", now), ws850 = modelAt(A, "ws850", now);
  if (t850 != null) {
    const src = ws850 != null && ws850 >= 20 && wd850 != null ? `, streaming in from the ${compass(wd850)}` : "";
    if (t850 >= 27) why.push({ w: 4, k: "hot", t: `A very hot air mass sits overhead: ${degC(t850)} at about 1.5 km up${src}. Air that warm aloft supports low-to-mid 40s at the ground in sunshine.` });
    else if (t850 >= 21) why.push({ w: 2.5, k: "hot", t: `A hot air mass overhead: ${degC(t850)} at about 1.5 km up${src}.` });
    else if (t850 <= 3) why.push({ w: 3, k: "cool", t: `Cold air aloft: ${degC(t850)} at about 1.5 km up${src}, the kind that comes up from the Southern Ocean.` });
    else if (t850 <= 8) why.push({ w: 1.5, k: "cool", t: `A cool air mass overhead (${degC(t850)} at about 1.5 km up${src}).` });
  }
  // 3. cloud and sun
  const cc = modelAt(A, "cc", now);
  if (cc != null) {
    if (day && cc >= 75 && t != null && t >= 36) why.push({ w: 0.8, k: "", t: `Plenty of cloud about (${Math.round(cc)}%), probably thin high cloud: the heat is getting through anyway.` });
    else if (day && cc >= 75) why.push({ w: 2, k: "cool", t: `Thick cloud (${Math.round(cc)}%) is blocking the sun and holding temperatures down.` });
    else if (day && cc <= 15 && t != null && t >= 28) why.push({ w: 1.5, k: "hot", t: "Clear skies: full sun heating the ground." });
    else if (night && cc >= 70) why.push({ w: 1.5, k: "hot", t: `Cloud (${Math.round(cc)}%) is trapping the day's heat overnight.` });
    else if (night && cc <= 15) why.push({ w: 1, k: "cool", t: "Clear night: heat escapes to space, so it cools quickly." });
  }
  // 4. humidity: feels hotter (or cooler) than the thermometer
  if (st && st.t != null) {
    if (st.td != null && st.td >= 20 && st.t >= 27) why.push({ w: 2.5, k: "hot", t: `Humid (dew point ${degC(st.td)}): sweat can't evaporate well, so it feels like ${degC(st.app ?? st.t)}.` });
    else if (st.app != null && st.app - st.t >= 3) why.push({ w: 1.5, k: "hot", t: `Feels like ${degC(st.app)}: humidity and light wind make it feel hotter than ${degC(st.t)}.` });
    else if (st.app != null && st.t - st.app >= 5 && st.t >= 24) why.push({ w: 1, k: "", t: `Feels like ${degC(st.app)}: dry air and wind make it feel cooler than ${degC(st.t)}.` });
  }
  // 5. compared with yesterday
  const ago = st && st.t24 != null ? st.t24 : modelAt(A, "t", now - 86400);
  if (t != null && ago != null && Math.abs(t - ago) >= 4)
    why.push({ w: 2 + Math.abs(t - ago) / 4, k: t > ago ? "hot" : "cool", t: `${Math.abs(t - ago).toFixed(0)}° ${t > ago ? "hotter" : "cooler"} than this time yesterday.` });
  // 6. what's coming
  const dd = modelDay(A, now);
  if (dd && dd.tomorrow && dd.today.max != null && dd.tomorrow.max != null) {
    const ch = dd.tomorrow.max - dd.today.max;
    if (ch <= -5) why.push({ w: 2.5 - ch / 5, k: "cool", t: `A cooler change is on the way: tomorrow's top is forecast around ${degC(dd.tomorrow.max)}, ${Math.abs(ch).toFixed(0)}° cooler than today.` });
    else if (ch >= 5) why.push({ w: 2 + ch / 5, k: "hot", t: `Heating up: tomorrow's top is forecast around ${degC(dd.tomorrow.max)}, ${ch.toFixed(0)}° hotter than today.` });
    else if (dd.today.max >= 38 && day) why.push({ w: 1.5, k: "hot", t: `Forecast top today: ${degC(dd.today.max)}.` });
  }
  if (night && st && st.tmin != null) why.push({ w: 0.5, k: "", t: `Night-time: lowest so far ${degC(st.tmin, 1)}.` });
  why.sort((a, b) => b.w - a.w);
  return { a: A, st, t, app: st ? st.app : null, tmax: st ? st.tmax : null, why, t850, tomorrow: dd && dd.tomorrow ? dd.tomorrow.max : null, today: dd ? dd.today.max : null };
}

function nationalStory(rows) {
  const out = [];
  const dome = typeof domeStory === "function" ? domeStory() : null;
  if (dome) out.push(dome);
  const withT = rows.filter(r => r.t != null);
  const air = rows.filter(r => r.t850 != null).sort((a, b) => b.t850 - a.t850);
  if (air.length && air[0].t850 >= 21) {
    const hot = air.filter(r => r.t850 >= air[0].t850 - 3).slice(0, 3).map(r => r.a.n);
    out.push(`The heat source: the hottest air aloft is over ${listWords(hot)} (${degC(air[0].t850)} at about 1.5 km up). Wherever winds carry that air, the ground heats fast.`);
  }
  const cooling = rows.filter(r => r.today != null && r.tomorrow != null && r.tomorrow - r.today <= -5).sort((a, b) => (a.tomorrow - a.today) - (b.tomorrow - b.today));
  const warming = rows.filter(r => r.today != null && r.tomorrow != null && r.tomorrow - r.today >= 5).sort((a, b) => (b.tomorrow - b.today) - (a.tomorrow - a.today));
  if (cooling.length) out.push(`Cooler change coming for ${listWords(cooling.slice(0, 4).map(r => `${r.a.n} (${degC(r.today)} → ${degC(r.tomorrow)})`))}.`);
  if (warming.length) out.push(`Heating up tomorrow: ${listWords(warming.slice(0, 4).map(r => `${r.a.n} (${degC(r.today)} → ${degC(r.tomorrow)})`))}.`);
  const muggy = withT.filter(r => r.st && r.st.td != null && r.st.td >= 22).sort((a, b) => b.st.td - a.st.td);
  if (muggy.length) out.push(`Most humid: ${listWords(muggy.slice(0, 3).map(r => `${r.a.n} (dew point ${degC(r.st.td)}, feels like ${degC(r.st.app ?? r.t)})`))}.`);
  const breezes = withT.filter(r => r.why.some(w => /sea breeze/.test(w.t))).map(r => r.a.n);
  if (breezes.length) out.push(`Sea breezes are cooling ${listWords(breezes.slice(0, 4))}.`);
  return out;
}
const listWords = a => (a.length <= 1 ? a.join("") : `${a.slice(0, -1).join(", ")} and ${a[a.length - 1]}`);

// ---------------------------------------------------------------- the panel
function heatLegendHtml(V) {
  const st = V.sc.stops, lo = st[0][0], hi = st[st.length - 1][0];
  const cols = Array.from({ length: 32 }, (_, i) => { const c = V.sc(lo + (hi - lo) * i / 31); return `rgb(${c.join(",")})`; });
  return `<div class="legend heat-legend">${cols.map(c => `<span style="background:${c}"></span>`).join("")}</div>
    <div class="legend-labels"><span>${V.signed ? signC(lo) : degC(lo)}</span><span>${esc(V.name)}</span><span>${V.signed ? signC(hi) : degC(hi)}</span></div>`;
}
function heatRow(s, v, V, extra = "") {
  const c = V.sc(v);
  return `<button class="heat-row" data-lat="${+s.lat}" data-lon="${+s.lon}"><span class="swatch" style="background:rgb(${c ? c.join(",") : "40,50,56"})"></span>`
    + `<span class="heat-name">${esc(s.name)}</span><b>${fmtHeat(v, V)}</b>${extra ? `<small>${extra}</small>` : ""}</button>`;
}
function renderHeatPanel() {
  const panel = $("heatPanel");
  if (!panel) return;
  panel.hidden = !S.settings.heat;
  if (!S.settings.heat) return;
  const V = heatVar(), D = S.heat.data, body = $("heatBody");
  $("heatVar").value = S.settings.heatVar || "t";
  if (!D) { body.innerHTML = `<p class="dim">${S.heat.error ? `Heat data didn't load: ${esc(S.heat.error)}. Trying again shortly.` : "Loading every BoM station…"}</p>`; return; }
  const list = D.stations.map(s => ({ s, v: heatVal(s, V) })).filter(o => o.v != null);
  const html = [heatLegendHtml(V)];
  if (V.key === "d24" || V.signed) {
    if (!list.length) html.push(`<p class="dim">The change since yesterday builds up once Radarhound has a day of readings${D.history_hours ? ` (it has ${D.history_hours} hours so far)` : ""}. Until then the "why" below uses the forecast model's numbers for yesterday.</p>`);
  }
  if (list.length) {
    const sorted = list.slice().sort((a, b) => b.v - a.v), n = sorted.length;
    const hi = sorted[0], lo = sorted[n - 1], med = sorted[Math.floor(n / 2)].v;
    if (V.signed) {
      html.push(`<p class="heat-head">Biggest rise: <b>${esc(hi.s.name)} ${signC(hi.v)}</b> · biggest drop: <b>${esc(lo.s.name)} ${signC(lo.v)}</b></p>`);
      html.push(`<h3>Warmer than yesterday</h3>${sorted.slice(0, 5).filter(o => o.v > 0).map(o => heatRow(o.s, o.v, V, `now ${degC(o.s.t, 1)}`)).join("") || `<p class="dim">Nowhere.</p>`}`);
      html.push(`<h3>Cooler than yesterday</h3>${sorted.slice(-5).reverse().filter(o => o.v < 0).map(o => heatRow(o.s, o.v, V, `now ${degC(o.s.t, 1)}`)).join("") || `<p class="dim">Nowhere.</p>`}`);
    } else {
      const feel = o => (o.s.app != null && V.key !== "app" ? `feels ${degC(o.s.app)}` : o.s.t != null && V.key !== "t" ? `now ${degC(o.s.t, 1)}` : "");
      html.push(`<p class="heat-head">${V.key === "tmin" ? "Warmest night" : "Hottest"}: <b>${esc(hi.s.name)} ${degC(hi.v, 1)}</b> · ${V.key === "tmin" ? "coldest" : "coolest"}: <b>${esc(lo.s.name)} ${degC(lo.v, 1)}</b> · middle of the pack ${degC(med)}</p>`);
      if (V.key !== "td") {
        const c40 = list.filter(o => o.v >= 40).length, c35 = list.filter(o => o.v >= 35 && o.v < 40).length;
        if (c40 || c35) html.push(`<p class="heat-chips">${c40 ? `<span class="chip-s hot">${c40} station${c40 > 1 ? "s" : ""} at 40°+</span>` : ""}${c35 ? `<span class="chip-s warm">${c35} at 35–40°</span>` : ""}</p>`);
      }
      html.push(`<h3>${V.key === "tmin" ? "Warmest nights" : V.key === "td" ? "Muggiest" : "Hottest"}</h3>${sorted.slice(0, 6).map(o => heatRow(o.s, o.v, V, feel(o))).join("")}`);
      html.push(`<details class="heat-more"><summary>${V.key === "td" ? "Driest" : "Coldest"}</summary>${sorted.slice(-5).reverse().map(o => heatRow(o.s, o.v, V, feel(o))).join("")}</details>`);
    }
  }
  // home
  const H = (S.cfg && S.cfg.home) || D.home;
  if (H) {
    const hs = nearestStation(H.lat, H.lon, 60);
    if (hs && hs.t != null) {
      const bits = [`${degC(hs.t, 1)} now`];
      if (hs.app != null) bits.push(`feels like ${degC(hs.app)}`);
      if (hs.tmax != null) bits.push(`high so far ${degC(hs.tmax, 1)}`);
      if (hs.t24 != null) bits.push(`${signC(hs.t - hs.t24)} on yesterday`);
      html.push(`<p class="heat-home"><b>${esc(H.name)}</b> (${esc(hs.name)}): ${bits.join(", ")}.</p>`);
    }
  }
  // who
  const pb = list.length && !V.signed && V.key !== "td" ? peopleBands(V.key === "tmin" ? HEAT_VARS.t : V) : null;
  if (pb && pb.counted) {
    const rows = pb.bands.filter(b => b.pop > 0);
    html.push(`<h3>Who's in the heat</h3>`);
    if (!rows.length) html.push(`<p class="dim">Nowhere with a sizeable town is at 30° or more ${V.key === "tmax" ? "today" : "right now"}.</p>`);
    for (const b of rows) {
      const top = b.towns.sort((a, c) => c.pop - a.pop).slice(0, 4).map(t => `${esc(t.n)} ${degC(t.v)}`);
      html.push(`<div class="heat-band"><span class="swatch" style="background:rgb(${V.sc(b.lo + 2).join(",")})"></span><b>${b.name}</b>`
        + `<span>about ${people(b.pop)} people</span><small>${top.join(", ")}${b.towns.length > 4 ? ` and ${b.towns.length - 4} more places` : ""}</small></div>`);
    }
    html.push(`<p class="dim small">${V.key === "tmax" ? "Today's highs" : V.key === "app" ? "Feels-like temperatures" : "Temperatures now"}, estimated at each town from the nearest stations. Populations are GeoNames' town counts, so these are rough.</p>`);
  }
  // why
  const anchors = [];
  for (const a of D.anchors || []) {
    const isHome = !!H && a.n === (H.name || "Home") && Math.abs(a.la - H.lat) < 0.02 && Math.abs(a.lo - H.lon) < 0.02;     // the server adds home after the towns
    const twin = anchors.find(b => kmLL(a.la, a.lo, b.la, b.lo) < 25);
    if (twin) { if (isHome) twin.home = true; continue; }
    anchors.push(isHome ? { ...a, home: true } : a);
  }
  const rows = anchors.map(heatWhy).filter(r => r.t != null);
  if (rows.length) {
    const story = nationalStory(rows);
    html.push(`<h3>Why</h3>`);
    if (story.length) html.push(`<ul class="heat-story">${story.map(s => `<li>${s}</li>`).join("")}</ul>`);
    const homeRow = rows.find(r => r.a.home) || null;
    const byT = rows.filter(r => r !== homeRow).sort((a, b) => b.t - a.t);
    const pick = [homeRow, ...byT.slice(0, 3), ...byT.filter(r => r.why[0] && r.why[0].w >= 4).slice(0, 2), byT[byT.length - 1]].filter(Boolean);
    const shown = [...new Set(pick)];
    const card = (r, open) => `<details class="heat-why"${open ? " open" : ""}><summary><b>${esc(r.a.home && H && H.name && H.name !== "Home" && H.name !== r.a.n ? H.name : r.a.n)}</b>${r.a.home ? ` <small>home</small>` : ""} ${degC(r.t, 1)}${r.app != null ? ` <small>feels ${degC(r.app)}</small>` : ""}`
      + `${r.tomorrow != null ? ` <small>tomorrow ${degC(r.tomorrow)}</small>` : ""}</summary>`
      + (r.why.length ? `<ul>${r.why.slice(0, 5).map(w => `<li class="${w.k}">${w.t}</li>`).join("")}</ul>` : `<p class="dim">Nothing unusual going on.</p>`) + `</details>`;
    html.push(shown.map((r, i) => card(r, i === 0)).join(""));
    const rest = rows.filter(r => !shown.includes(r)).sort((a, b) => a.a.n.localeCompare(b.a.n));
    if (rest.length) html.push(`<details class="heat-more"><summary>Every place (${rest.length})</summary>${rest.map(r => card(r, false)).join("")}</details>`);
  } else if (D.notes && D.notes.length) {
    html.push(`<p class="dim">The "why" needs the forecast model's numbers, which didn't load (${esc(D.notes.join("; "))}).</p>`);
  }
  // heat warnings: BoM's, and Radarhound's extreme heat watches
  const bomHeat = (S.heat.warn || []).filter(w => /heat/i.test(w.title));
  const watches = (S.wxw && S.wxw.watches || []).filter(w => w.type === "HEA");
  if (bomHeat.length || watches.length) {
    html.push(`<h3>Heat warnings</h3>` + bomHeat.map(w => `<a class="warn-row severe" href="${/^https?:\/\//.test(w.link) ? esc(w.link) : "#"}" target="_blank" rel="noopener">${esc(w.title)}</a>`).join("")
      + watches.map(w => `<div class="warn-row other">${esc(w.title)}<small>${esc(w.text)}</small></div>`).join(""));
  }
  const when = D.generated && fmtTime ? fmtTime.format(new Date(D.generated)) : "";
  html.push(`<p class="dim small">${D.stations.length} BoM stations${when ? `, checked ${when}` : ""}. Reasons are worked out from the stations upwind, the land and sea, and Open-Meteo's model.`
    + `</p>`);
  body.innerHTML = html.join("");
  body.querySelectorAll(".heat-row").forEach(b => b.onclick = () => heatZoomTo(+b.dataset.lat, +b.dataset.lon));
}
function heatZoomTo(lat, lon) {
  if (!S.radar) return;
  const [x, y] = latLonToKm(lat, lon);
  if (!isNational() && (Math.abs(x) > 600 || Math.abs(y) > 600)) { toast("That's outside this radar's map: switch to Australia (all radars) to see it."); return; }
  usePane(PANES[0]);
  S.view.cx = x; S.view.cy = y;
  S.view.scale = Math.max(S.view.scale, Math.min(canvas.width, canvas.height) / (2 * 350));
  S.pin = [x, y]; renderPin();
  draw();
}

// ---------------------------------------------------------------- controls
function setupHeat() {
  const st = S.settings;
  const opts = Object.entries(HEAT_VARS).map(([k, V]) => `<option value="${k}">${V.name}</option>`).join("");
  for (const id of ["heatVar", "heatVarMap"]) { const el = $(id); if (el) { el.innerHTML = opts; el.value = st.heatVar || "t"; } }
  const setVar = v => { st.heatVar = HEAT_VARS[v] ? v : "t"; save(); S.heat.field = null; $("heatVar").value = $("heatVarMap").value = st.heatVar; renderHeatPanel(); draw(); updateReadout(); };
  $("heatVar").onchange = e => setVar(e.target.value);
  $("heatVarMap").onchange = e => setVar(e.target.value);
  $("lyrHeat").checked = !!st.heat;
  $("lyrHeat").onchange = e => setHeat(e.target.checked);
  $("heatOpacity").value = st.heatOpacity ?? 70;
  $("heatOpacity").oninput = e => { st.heatOpacity = +e.target.value; save(); draw(); };
  $("heatLabels").checked = st.heatLabels !== false;
  $("heatLabels").onchange = e => { st.heatLabels = e.target.checked; save(); draw(); };
  $("heatClose").onclick = () => setHeat(false);
  renderHeatPanel();
  const kick = setInterval(() => { if (S.cfg) { clearInterval(kick); ensureHeat(); } }, 400);       // once the config is in
  setInterval(() => { if (S.settings.heat) ensureHeat(); }, 60e3);
}
function setHeat(on) {
  S.settings.heat = !!on; save();
  $("lyrHeat").checked = !!on;
  renderHeatPanel();
  if (on) { ensureHeat(true); if (!isNational() && S.cfg && S.cfg.radars.some(r => r.national)) toast(`Heat map on. For the whole country, pick <b>Australia (all radars)</b>, or the <b>Heat</b> mode.`, 6000); }
  draw();
}
setupHeat();
