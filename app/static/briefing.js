/* Radarhound: the chase briefing, from Supercell Chaser's forecast desk, for real days in Australia.
   - Thunderstorm outlook: a forecast layer drawn the way the Bureau's thunderstorm forecast map is
     (storms possible, storms likely, severe possible, severe likely, plus dangerous storms possible),
     worked out per grid point and hour from the model's CAPE, cap, lifted index, rain, shear, helicity,
     STP and SCP, then taken as the worst of the day.
   - The chase briefing panel: a written discussion (where and when storms fire, the storm type and
     motion, the hazards, the boundaries, home), a suggested target, and target picking: tap the map for
     the drive from home (or you), the ingredients there and when storms should start, and its sounding.
   - Boundaries: drylines (sharp moisture edges), troughs and changes (wind shifts with convergence) and
     the low-level jet, on the radar and forecast views.
   - A mesoanalysis bar in the forecast view: one tap for CAPE, CIN, SRH, STP, SCP, shear, dew point,
     the outlook, and back to now.
   Everything here works from the forecast grids the server (or phone mode) already serves; nothing new
   is fetched. It is Radarhound's reading of one model, not a Bureau forecast, and says so. */
"use strict";

const BR = { picking: false, cache: new Map(), pending: null };
const TIER = ["", "Thunderstorms possible", "Thunderstorms likely", "Severe thunderstorms possible", "Severe thunderstorms likely", "Severe storms likely, dangerous storms possible"];
const TIER_SHORT = ["None", "Storms possible", "Storms likely", "Severe possible", "Severe likely", "Dangerous possible"];
const TIER_COL = ["", "#2e8b4a", "#8fd16a", "#f2d43a", "#e0261f", "#d93ad6"];
const brModel = () => S.settings.fcModel || "best";
const brKm = (la1, lo1, la2, lo2) => haversine(la1, lo1, la2, lo2).dist;

// ---------------------------------------------------------------- the grids, lined up hour by hour
// Open-Meteo's free tier allows 600 grid points a minute and every grid is 169 of them, so the briefing
// asks for the two it needs first and the two extras (lifted index, 850 hPa jet) a minute later, unless
// they are already loaded.
function brLater(kind, m) {
  const e = S.fc.cache.get(fcCacheKey(kind, m));
  if (e && e.data) return e.data;
  const key = `${S.radar.id}|${m}`;
  BR.firstAt = BR.firstAt || {};
  if (!BR.firstAt[key]) return null;
  if (Date.now() - BR.firstAt[key] >= 65e3) return fcData(kind, m);
  if (!BR.later) BR.later = setTimeout(() => { BR.later = null; BR.sig = null; renderBriefing(); draw(); }, 66e3 - (Date.now() - BR.firstAt[key]));
  return null;
}
function brGrids() {
  const m = brModel(), svr = fcData("svr", m), sfc = fcData("sfc", m);
  if (!svr || !sfc) return null;
  BR.firstAt = BR.firstAt || {};
  const key = `${S.radar.id}|${m}`;
  if (!BR.firstAt[key]) BR.firstAt[key] = Date.now();
  return { svr, sfc, sfc2: brLater("sfc2", m), p850: brLater("p850", m) };   // used once they have arrived
}
const brIdx = (D, t) => (D ? D.time.indexOf(t) : -1);
function brVal(D, key, ti, p) {
  if (!D || ti < 0 || !D.vars[key]) return null;
  const v = D.vars[key][ti][p];
  return v == null || v !== v ? null : v;
}
// everything about one grid point at one hour
function brPoint(G, t, p) {
  const s = brIdx(G.svr, t), f = brIdx(G.sfc, t), f2 = brIdx(G.sfc2, t), q = brIdx(G.p850, t);
  const o = {
    cape: brVal(G.svr, "cape", s, p), cin: brVal(G.svr, "cin", s, p), shear: brVal(G.svr, "shear6", s, p),
    srh1: brVal(G.svr, "srh1", s, p), srh3: brVal(G.svr, "srh3", s, p), lcl: brVal(G.svr, "lcl", s, p),
    stp: brVal(G.svr, "stp", s, p), scp: brVal(G.svr, "scp", s, p), su: brVal(G.svr, "u", s, p), sv: brVal(G.svr, "v", s, p),
    temp: brVal(G.sfc, "temp", f, p), dew: brVal(G.sfc, "dew", f, p), li: brVal(G.sfc2, "li", f2, p), fzl: brVal(G.sfc2, "fzl", f2, p),
    u850: brVal(G.p850, "u", q, p), v850: brVal(G.p850, "v", q, p),
  };
  let rain = 0;                               // model rain this hour or either side (storms are hit and miss on a 100 km grid)
  for (const k of [f - 1, f, f + 1]) { const r = brVal(G.sfc, "rain", k, p); if (r != null) rain = Math.max(rain, r); }
  o.rain = rain;
  o.tier = brTier(o);
  return o;
}
// the Bureau-style tier: 0 none, 1 storms possible, 2 likely, 3 severe possible, 4 severe likely, 5 dangerous possible
function brTier(o) {
  const cape = o.cape ?? 0, cin = o.cin ?? 0, sh = o.shear ?? 0, scp = o.scp ?? 0, stp = o.stp ?? 0;
  const li = o.li ?? (cape > 500 ? -2 : 0);
  let t = 0;
  if (cape >= 100 && li <= 1 && (o.rain >= 0.1 || cin > -75)) t = 1;
  o.likely = t >= 1 && cape >= 300 && li <= -1 && o.rain >= 0.5 && cin > -125;     // the model actually makes storms here
  if (o.likely) t = 2;
  if (t >= 1 && ((cape >= 800 && sh >= 30) || (cape >= 1500 && sh >= 20) || (cape >= 400 && sh >= 45) || scp >= 1)) t = Math.max(t, 3);
  if (t >= 2 && ((cape >= 1500 && sh >= 35) || scp >= 4 || (stp >= 1 && cape >= 500))) t = 4;
  if (t >= 4 && (scp >= 8 || stp >= 2 || (cape >= 2500 && sh >= 45))) t = 5;
  return t;
}
// the hazards where a storm forms, in the Bureau's words
function brHazards(o) {
  const h = [], cape = o.cape ?? 0, sh = o.shear ?? 0;
  if (cape >= 2000 && sh >= 35) h.push("giant hail");
  else if (cape >= 1000 && sh >= 25 && (o.fzl == null || o.fzl <= 4500)) h.push("large hail");
  const jet = o.u850 != null ? Math.hypot(o.u850, o.v850) : 0;
  if ((o.lcl ?? 0) >= 2200 && cape >= 300) h.push("damaging winds (dry microbursts, dust)");
  else if (jet >= 75 || (sh >= 40 && cape >= 800)) h.push(jet >= 100 ? "destructive winds" : "damaging winds");
  const speed = o.su != null ? Math.hypot(o.su, o.sv) : 30;
  if ((o.dew ?? 0) >= 20 && speed < 25) h.push("heavy rain that may lead to flash flooding");
  if ((o.stp ?? 0) >= 1 && (o.lcl ?? 9999) < 1300) h.push("a tornado is possible");
  return h;
}

// ---------------------------------------------------------------- one day, worked out once per grid load
const dayKey = t => fmtDate.format(new Date(t * 1000));
function brDayTimes(G, dayOffset) {
  const want = dayKey(Date.now() / 1000 + dayOffset * 86400);
  return G.svr.time.filter(t => dayKey(t) === want && (dayOffset > 0 || t >= Date.now() / 1000 - 3600));
}
function brDay(dayOffset) {
  const G = brGrids();
  if (!G) return null;
  const key = `${S.radar.id}|${brModel()}|${dayOffset}|${G.svr.fetched}|${G.sfc.fetched}|${G.sfc2 ? G.sfc2.fetched : 0}|${G.p850 ? G.p850.fetched : 0}`;
  if (BR.cache.has(key)) return BR.cache.get(key);
  const D = G.svr, n = D.n, step = 2 * D.half / (n - 1), times = brDayTimes(G, dayOffset);
  const pts = [];
  for (let p = 0; p < n * n; p++) {
    const i = p % n, j = Math.floor(p / n), x = -D.half + i * step, y = D.half - j * step;
    let best = null, first = null, peak = null;
    for (const t of times) {
      const o = brPoint(G, t, p);
      const score = o.tier + (o.stp ?? 0) * 0.6 + (o.scp ?? 0) * 0.08;
      if (!best || score > best.score) best = { ...o, t, score };
      if (o.likely && first == null) first = t;
      if (!peak || o.tier > peak.tier) peak = { tier: o.tier, t };
    }
    pts.push({ p, x, y, ...(best || { tier: 0, score: 0 }), first, peakT: peak ? peak.t : null });
  }
  const out = { key, dayOffset, times, n, half: D.half, step, pts, max: Math.max(0, ...pts.map(q => q.tier)), G };
  BR.cache.set(key, out);
  while (BR.cache.size > 6) BR.cache.delete(BR.cache.keys().next().value);
  return out;
}

// the outlook as a forecast layer: the worst tier of the day the forecast frame is on
const brStepScale = scale([[0.5, TIER_COL[1]], [1.49, TIER_COL[1]], [1.5, TIER_COL[2]], [2.49, TIER_COL[2]], [2.5, TIER_COL[3]], [3.49, TIER_COL[3]],
  [3.5, TIER_COL[4]], [4.49, TIER_COL[4]], [4.5, TIER_COL[5]], [5.5, TIER_COL[5]]], { clearBelow: true });
function brOutlookAt(x, y, D) {
  const t = D.time[fcIndexIn(D)];
  if (t == null) return null;
  const k = dayKey(t), now = Date.now() / 1000;
  const day = brDay(k === dayKey(now) ? 0 : k === dayKey(now + 86400) ? 1 : 2);
  if (!day) return null;
  const gx = (x + day.half) / day.step, gy = (day.half - y) / day.step, n = day.n;
  if (gx < 0 || gy < 0 || gx > n - 1 || gy > n - 1) return null;
  const i0 = Math.min(n - 2, Math.floor(gx)), j0 = Math.min(n - 2, Math.floor(gy)), fx = gx - i0, fy = gy - j0;
  const v = k => day.pts[k].tier;
  return v(j0 * n + i0) * (1 - fx) * (1 - fy) + v(j0 * n + i0 + 1) * fx * (1 - fy) + v((j0 + 1) * n + i0) * (1 - fx) * fy + v((j0 + 1) * n + i0 + 1) * fx * fy;
}
Object.assign(FC_LAYERS, {
  outlook: { name: "Thunderstorm outlook (whole day)", unit: "", kind: "svr", key: "stp", fn: brOutlookAt, sc: brStepScale, group: "Severe weather",
    cacheKey: () => { const G = S.radar ? brGrids() : null; return G ? `${G.sfc.fetched}|${G.sfc2 ? G.sfc2.fetched : 0}` : "wait"; },
    legend: ["Storms possible", "Severe possible", "Dangerous"] },
});

// ---------------------------------------------------------------- places and words
function brPlace(lat, lon) {
  const towns = (S.towns && S.towns.list) || [];
  let best = null;
  for (const t of towns) {
    const d = brKm(lat, lon, t.la, t.lo);
    const score = d - Math.min(60, Math.log10(Math.max(10, t.p || 10)) * 8);       // a well-known town a little further away beats a hamlet
    if (d < 300 && (!best || score < best.score)) best = { t, d, score };
  }
  if (!best) return `${Math.abs(lat).toFixed(1)}°${lat < 0 ? "S" : "N"} ${lon.toFixed(1)}°E`;
  if (best.d < 15) return best.t.n;
  return `${Math.round(best.d / 10) * 10} km ${compass(haversine(best.t.la, best.t.lo, lat, lon).brg)} of ${best.t.n}`;
}
const brClock = t => fmtTime.format(new Date(t * 1000)).replace(/^0/, "");
const brWhen = t => { const h = +fmtH23.format(new Date(t * 1000)); return h < 6 ? "overnight" : h < 12 ? "in the morning" : h < 17 ? "in the afternoon" : h < 21 ? "in the evening" : "tonight"; };
const brMove = o => (o.su == null ? null : { dir: compass(bearingOf(o.su, o.sv)), kmh: Math.round(Math.hypot(o.su, o.sv)) });
const brList = a => (a.length <= 1 ? a.join("") : `${a.slice(0, -1).join(", ")} and ${a[a.length - 1]}`);
const brOrigin = () => (S.me && Date.now() - S.me.t < 10 * 60e3 ? { lat: S.me.lat, lon: S.me.lon, name: "you" } : S.cfg.home);

function brStormType(o) {
  const sh = o.shear ?? 0, cape = o.cape ?? 0;
  if (sh >= 35 && cape >= 800) return `supercells${S.radar.lat < 0 ? " (left-movers are the ones to chase in the south)" : ""}`;
  if (sh >= 25) return "organised multicell clusters and lines, with the odd supercell";
  if (sh >= 15) return "multicell clusters";
  return "pulse storms that go up and come down within the hour";
}
// the best place to be: high tier and good tornado/supercell numbers, not too far from where you start
function brSuggest(day) {
  const o = brOrigin();
  let best = null;
  for (const q of day.pts) {
    if (q.tier < 2) continue;
    const [lat, lon] = kmToLatLon(q.x, q.y), d = brKm(o.lat, o.lon, lat, lon);
    const score = q.score - Math.max(0, d - 150) / 250;
    if (!best || score > best.score2) best = { ...q, lat, lon, d, score2: score };
  }
  return best;
}

// ---------------------------------------------------------------- boundaries: dryline, troughs and changes, low-level jet
function brBoundTime(D) {
  if (S.settings.view === "fc") return fcIndexIn(D);
  const t = currentTime();
  if (!t) return -1;
  let ti = -1, bd = Infinity;
  D.time.forEach((tt, i) => { const dd = Math.abs(tt * 1000 - t); if (dd < bd) { bd = dd; ti = i; } });
  return bd <= 3 * 3600e3 ? ti : -1;
}
function brBoundaries() {
  const m = S.settings.view === "fc" ? fcModelOf(PANES[0]) : brModel();
  const F = fcData("sfc", m);
  if (!F || !F.vars.dew) return null;
  const t = brBoundTime(F);
  if (t < 0) return null;
  BR.firstAt = BR.firstAt || {};
  BR.firstAt[`${S.radar.id}|${m}`] = BR.firstAt[`${S.radar.id}|${m}`] || Date.now();
  const P = brLater("p850", m);
  const key = `bnd|${S.radar.id}|${m}|${F.fetched}|${P ? P.fetched : 0}|${t}`;
  if (BR.cache.has(key)) return BR.cache.get(key);
  // on the all-Australia grid (about 200 km between points) edges come out softer, so the thresholds drop
  const coarse = F.half > 1000 ? 0.6 : 1, sm = (k, x, y) => fcSample(k, x, y, t, F), h = F.half > 1000 ? 100 : 50;
  const grad = (k, x, y) => { const a = sm(k, x + h, y), b = sm(k, x - h, y), c = sm(k, x, y + h), d = sm(k, x, y - h); return a == null || b == null || c == null || d == null ? null : Math.hypot(a - b, c - d) / (2 * h) * 100; };
  // divergence of the surface wind, in 1e-5 per second (km/h over km: divide by 3600, times 1e5)
  const div = (x, y) => { const a = sm("u", x + h, y), b = sm("u", x - h, y), c = sm("v", x, y + h), d = sm("v", x, y - h); return a == null || b == null || c == null || d == null ? null : ((a - b) + (c - d)) / (2 * h) / 3600 * 1e5; };
  const M = F.half > 1000 ? 81 : 61;
  const mid = segs => { const out = []; for (let q = 0; q < segs.length; q += 5) out.push([segs[q], segs[q + 1], segs[q + 2], segs[q + 3]]); return out; };
  // dryline: the 12 °C dew point line, only where the moisture changes fast (3 °C or more per 100 km)
  const dryL = isoSegments(`${key}|dry`, M, F.half, (x, y) => sm("dew", x, y), () => [12]);
  const dry = [];
  for (const { segs } of dryL) for (const [x1, y1, x2, y2] of mid(segs)) { const g = grad("dew", (x1 + x2) / 2, (y1 + y2) / 2); if (g != null && g >= 3 * coarse) dry.push([x1, y1, x2, y2]); }
  // troughs and changes: where the wind swings (north to south, or east to west) with the air converging
  const trough = [];
  for (const comp of ["u", "v"]) {
    const L = isoSegments(`${key}|${comp}0`, M, F.half, (x, y) => sm(comp, x, y), () => [0]);
    for (const { segs } of L) for (const [x1, y1, x2, y2] of mid(segs)) {
      const cx = (x1 + x2) / 2, cy = (y1 + y2) / 2, dv = div(cx, cy), gw = grad(comp, cx, cy);
      if (dv == null || dv > -1.5 * coarse || gw == null || gw < 10 * coarse) continue;
      const gt = grad("temp", cx, cy);
      trough.push([x1, y1, x2, y2, gt != null && gt >= 3 * coarse ? 1 : 0]);
    }
  }
  // low-level jet: 850 hPa winds of 35 knots or more
  const jet = [];
  if (P) {
    const tj = P.time.indexOf(F.time[t]), sp = F.half > 1000 ? 300 : 150;
    if (tj >= 0) for (let y = -F.half + sp / 2; y < F.half; y += sp) for (let x = -F.half + sp / 2; x < F.half; x += sp) {
      const u = fcSample("u", x, y, tj, P), v = fcSample("v", x, y, tj, P);
      if (u != null && Math.hypot(u, v) >= 65) jet.push([x, y, u, v, Math.hypot(u, v) / 1.852]);
    }
  }
  const out = { dry, trough, jet, t: F.time[t] };
  BR.cache.set(key, out);
  return out;
}
function drawBoundaries() {
  if (!S.settings.bounds || !S.radar || S.radar.lat == null) return;
  const B = brBoundaries();
  if (!B) return;
  const d = dpr();
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  const line = (segs, col, w, dash) => {
    ctx.strokeStyle = col; ctx.lineWidth = w * d; ctx.setLineDash(dash.map(v => v * d)); ctx.beginPath();
    for (const s of segs) { const [a, b] = kmToScreen(s[0], s[1]), [c, e] = kmToScreen(s[2], s[3]); ctx.moveTo(a, b); ctx.lineTo(c, e); }
    ctx.stroke(); ctx.setLineDash([]);
  };
  const label = (segs, txt, col) => {
    if (!segs.length) return;
    const s = segs[Math.floor(segs.length / 2)], [a, b] = kmToScreen((s[0] + s[2]) / 2, (s[1] + s[3]) / 2);
    if (a < 0 || b < 0 || a > canvas.width || b > canvas.height) return;
    ctx.font = `700 ${11 * d}px "Barlow Semi Condensed", sans-serif`;
    ctx.lineWidth = 3 * d; ctx.strokeStyle = "rgba(10,18,22,.9)"; ctx.strokeText(txt, a + 6 * d, b - 6 * d);
    ctx.fillStyle = col; ctx.fillText(txt, a + 6 * d, b - 6 * d);
  };
  // jet first, underneath
  for (const [x, y, u, v, kt] of B.jet) {
    const [sx, sy] = kmToScreen(x, y), a = Math.atan2(-v, u), len = (10 + Math.min(12, (kt - 35) / 2)) * d;
    const col = kt >= 55 ? "#e0261f" : kt >= 45 ? "#f07b17" : "#f2d43a";
    ctx.globalAlpha = 0.75; ctx.strokeStyle = ctx.fillStyle = col; ctx.lineWidth = 2 * d;
    const ex = sx + Math.cos(a) * len, ey = sy + Math.sin(a) * len;
    ctx.beginPath(); ctx.moveTo(sx - Math.cos(a) * len, sy - Math.sin(a) * len); ctx.lineTo(ex, ey); ctx.stroke();
    ctx.beginPath(); ctx.moveTo(ex, ey); ctx.lineTo(ex - Math.cos(a - 0.45) * 8 * d, ey - Math.sin(a - 0.45) * 8 * d); ctx.lineTo(ex - Math.cos(a + 0.45) * 8 * d, ey - Math.sin(a + 0.45) * 8 * d); ctx.fill();
  }
  ctx.globalAlpha = 1;
  if (B.jet.length) {
    const top = B.jet.reduce((a, b) => (b[4] > a[4] ? b : a));
    label([[top[0], top[1], top[0], top[1]]], `Low-level jet ${Math.round(top[4])} kt`, "#f2d43a");
  }
  const changes = B.trough.filter(s => s[4]), troughs = B.trough.filter(s => !s[4]);
  line(troughs, "#f5a623", 2.4, [9, 6]); label(troughs, "Trough", "#f5a623");
  line(changes, "#4da3ff", 2.8, [12, 5]); label(changes, "Change", "#4da3ff");
  line(B.dry, "#c8873a", 3, []); label(B.dry, "Dryline", "#e0a35a");
  // scallops on the dryline, every few segments
  ctx.strokeStyle = "#c8873a"; ctx.lineWidth = 2 * d;
  B.dry.forEach((s, k) => {
    if (k % 3) return;
    const [a, b] = kmToScreen(s[0], s[1]), [c, e] = kmToScreen(s[2], s[3]), mx = (a + c) / 2, my = (b + e) / 2, ang = Math.atan2(e - b, c - a);
    ctx.beginPath(); ctx.arc(mx, my, 4 * d, ang, ang + Math.PI); ctx.stroke();
  });
}

// ---------------------------------------------------------------- the briefing panel
function brDiscussion(day) {
  const P = [], o = brOrigin();
  const name = day.dayOffset ? "Tomorrow" : "Today";
  if (!day.times.length) return [`${name}: no forecast hours left for today. Switch to tomorrow.`];
  if (day.max === 0) {
    P.push(`${name}: no thunderstorms expected across the map. The air is either too stable, too dry or too capped.`);
    return P;
  }
  // the worst area: centre of the grid points at the day's top tier
  const top = day.pts.filter(q => q.tier === day.max);
  const cx = top.reduce((a, q) => a + q.x, 0) / top.length, cy = top.reduce((a, q) => a + q.y, 0) / top.length;
  const centre = top.reduce((a, q) => (Math.hypot(q.x - cx, q.y - cy) < Math.hypot(a.x - cx, a.y - cy) ? q : a));
  const [clat, clon] = kmToLatLon(centre.x, centre.y);
  const firsts = top.map(q => q.first).filter(Boolean).sort((a, b) => a - b);
  const start = firsts.length ? firsts[Math.floor(firsts.length / 4)] : null;
  const spread = top.length >= 6 ? "across a wide area centred" : "around";
  P.push(`<b>${name}: ${TIER[day.max].toLowerCase().replace(/^./, c => c.toUpperCase())}</b> ${spread} ${esc(brPlace(clat, clon))}. `
    + (start ? `Storms should start forming about ${brClock(start)} (${brWhen(start)})${centre.t && centre.t > start ? ` and be at their worst around ${brClock(centre.t)}` : ""}.`
      : `The model makes few storms itself, so any that form will be isolated; the ingredients peak around ${brClock(centre.t)}.`));
  // ingredients where it's worst
  const ing = [];
  if (centre.cape != null) ing.push(`instability ${Math.round(centre.cape / 50) * 50} J/kg CAPE`);
  if (centre.shear != null) ing.push(`${Math.round(centre.shear)} kt of 0–6 km shear`);
  if (centre.srh1 != null && centre.srh1 >= 50) ing.push(`${Math.round(centre.srh1)} m²/s² of low-level helicity`);
  if (centre.lcl != null) ing.push(`cloud bases near ${Math.round(centre.lcl / 100) * 100} m`);
  if (centre.dew != null) ing.push(`dew points around ${Math.round(centre.dew)} °C`);
  const cap = centre.cin != null && centre.cin < -50 ? ` A cap (${Math.round(centre.cin)} J/kg) holds things back until it is broken, so the first storms may be late or few.` : "";
  P.push(`Ingredients there: ${brList(ing)}.${cap} Expect ${brStormType(centre)}.`);
  const mv = brMove(centre);
  if (mv) P.push(`Storms will move toward the ${mv.dir} at about ${mv.kmh} km/h${mv.kmh < 20 ? ", slowly, so heavy rain piles up" : ""}.`);
  const hz = brHazards(centre);
  if (hz.length) P.push(`Hazards: ${brList(hz)}.`);
  // boundaries at the start time
  const B = brBoundaries();
  const bits = [];
  if (B && B.dry.length) { const s = B.dry[Math.floor(B.dry.length / 2)], [la, lo] = kmToLatLon((s[0] + s[2]) / 2, (s[1] + s[3]) / 2); bits.push(`a dryline near ${esc(brPlace(la, lo))}`); }
  if (B && B.trough.length) {
    const ch = B.trough.filter(s => s[4]), tr = ch.length ? ch : B.trough, s = tr[Math.floor(tr.length / 2)], [la, lo] = kmToLatLon((s[0] + s[2]) / 2, (s[1] + s[3]) / 2);
    bits.push(`${ch.length ? "a change (wind shift and temperature drop)" : "a trough"} near ${esc(brPlace(la, lo))}`);
  }
  if (B && B.jet.length) { const j = B.jet.reduce((a, b) => (b[4] > a[4] ? b : a)); bits.push(`a ${Math.round(j[4])} kt low-level jet`); }
  if (bits.length) P.push(`On the map ${S.settings.view === "fc" ? "now" : "at radar time"}: ${brList(bits)}. Storms tend to fire along these lines first.`);
  // home
  const H = S.cfg.home, [hx, hy] = latLonToKm(H.lat, H.lon);
  const hi = Math.round((hx + day.half) / day.step), hj = Math.round((day.half - hy) / day.step);
  if (hi >= 0 && hj >= 0 && hi < day.n && hj < day.n) {
    const hq = day.pts[hj * day.n + hi];
    P.push(`At ${esc(H.name)}: ${hq.tier ? `${TIER[hq.tier].toLowerCase()}${hq.first ? `, from about ${brClock(hq.first)}` : ""}` : "no storms expected"}.`);
  }
  // suggested target
  const sug = brSuggest(day);
  if (sug) {
    const drive = sug.d * 1.25 / 85;
    P.push(`<b>Suggested target:</b> ${esc(brPlace(sug.lat, sug.lon))}, about ${Math.round(sug.d)} km ${compass(haversine(o.lat, o.lon, sug.lat, sug.lon).brg)} of ${o.name === "you" ? "you" : esc(o.name)} `
      + `(${drive < 1 ? `${Math.round(drive * 60)} min` : `${drive.toFixed(1)} h`} drive). ${sug.first ? `Be there by ${brClock(Math.floor((sug.first - 3600) / 900) * 900)}, an hour before storms are due.` : ""} `
      + `<button class="link-btn" id="brUseSug" data-lat="${sug.lat}" data-lon="${sug.lon}">Make it my target</button>`);
  }
  return P;
}
function brTargetHtml(day) {
  const T = S.settings.brTarget;
  if (!T) return `<p class="dim small">No target picked. Tap <b>Pick target</b>, then a spot on the map.</p>`;
  const o = brOrigin(), hv = haversine(o.lat, o.lon, T.lat, T.lon), drive = hv.dist * 1.25 / 85;
  const [x, y] = latLonToKm(T.lat, T.lon), i = Math.round((x + day.half) / day.step), j = Math.round((day.half - y) / day.step);
  const inside = i >= 0 && j >= 0 && i < day.n && j < day.n;
  const q = inside ? day.pts[j * day.n + i] : null;
  const rows = [[`From ${o.name === "you" ? "you" : esc(o.name)}`, `${Math.round(hv.dist)} km ${compass(hv.brg)}, about ${drive < 1 ? `${Math.round(drive * 60)} min` : `${drive.toFixed(1)} h`} by road`]];
  if (q) {
    rows.push(["Outlook", q.tier ? `<span class="tier-dot" style="background:${TIER_COL[q.tier]}"></span>${TIER[q.tier]}` : "No storms expected"]);
    if (q.first) rows.push(["Storms from", `about ${brClock(q.first)}`]);
    if (q.t) rows.push(["Best hour", brClock(q.t)]);
    const v = (val, dp, u) => (val == null ? "–" : `${val.toFixed(dp)}${u}`);
    rows.push(["CAPE / cap", `${v(q.cape, 0, " J/kg")} / ${v(q.cin, 0, " J/kg")}`], ["Shear 0–6 km", v(q.shear, 0, " kt")], ["Helicity 0–1 / 0–3 km", `${v(q.srh1, 0, "")} / ${v(q.srh3, 0, " m²/s²")}`],
      ["Cloud base", v(q.lcl, 0, " m")], ["STP / SCP", `${v(q.stp, 1, "")} / ${v(q.scp, 1, "")}`]);
    const mv = brMove(q);
    if (mv) rows.push(["Storm motion", `toward ${mv.dir}, ${mv.kmh} km/h`]);
    const hz = q.tier >= 2 ? brHazards(q) : [];
    if (hz.length) rows.push(["Hazards", brList(hz)]);
  } else rows.push(["Outlook", "Outside this map's forecast grid: switch radar or to Australia (all radars)"]);
  return `<div class="br-target"><div class="br-target-head"><b>🎯 ${esc(brPlace(T.lat, T.lon))}</b></div><dl class="ro-grid">${rows.map(([a, b]) => `<dt>${a}</dt><dd>${b}</dd>`).join("")}</dl>
    <div class="tc-actions"><button class="tbtn" id="brSnd">Sounding here</button><button class="tbtn" id="brGo">Show on map</button><button class="tbtn" id="brClear">Clear target</button></div></div>`;
}
function renderBriefing(force = true) {
  const panel = $("briefPanel");
  if (!panel) return;
  panel.hidden = !S.settings.briefing;
  if (!S.settings.briefing || !S.radar || !S.cfg) return;
  const day = brDay(+$("brDay").value || 0), body = $("brBody");
  // called on every frame change too: only rebuild when something it shows has changed
  const sig = `${day && day.key}|${JSON.stringify(S.settings.brTarget)}|${S.settings.bounds}|${S.settings.view}|${S.settings.fcLayer}|${BR.picking}|${S.towns.list ? 1 : 0}|${S.me ? 1 : 0}`;
  if (!force && sig === BR.sig) return;
  BR.sig = sig;
  if (!day) {
    body.innerHTML = `<p class="dim">Loading the forecast grids (${FC_MODEL_NAMES[brModel()] || brModel()})…</p>`;
    BR.sig = null; clearTimeout(BR.pending); BR.pending = setTimeout(renderBriefing, 1500);
    return;
  }
  ensureTowns(true);
  const html = [];
  html.push(`<div class="br-head" style="--tier:${TIER_COL[day.max] || "#33454d"}"><span class="br-badge">${day.max ? TIER_SHORT[day.max] : "No storms"}</span><span>${day.max ? "worst on this map" : "on this map"}</span></div>`);
  html.push(`<div class="tc-actions"><button class="tbtn" id="brMap">${S.settings.view === "fc" && S.settings.fcLayer === "outlook" ? "Back to radar" : "Outlook map"}</button>`
    + `<button class="tbtn${S.settings.bounds ? " on" : ""}" id="brBounds">Boundaries ${S.settings.bounds ? "on" : "off"}</button>`
    + `<button class="tbtn${BR.picking ? " on" : ""}" id="brPick">${BR.picking ? "Tap the map…" : "Pick target"}</button></div>`);
  html.push(`<div class="br-disc">${brDiscussion(day).map(p => `<p>${p}</p>`).join("")}</div>`);
  html.push(`<h3>Your target</h3>${brTargetHtml(day)}`);
  html.push(`<p class="dim small">Radarhound's reading of the ${esc(FC_MODEL_NAMES[brModel()] || brModel())} model (Open-Meteo, ${day.step > 200 ? "~200" : "~100"} km grid), not a Bureau forecast. `
    + `Check the Bureau's thunderstorm forecast and warnings before you go. The outlook tiers follow the Bureau's map: storms possible, likely, severe possible, severe likely.</p>`);
  body.innerHTML = html.join("");
  $("brMap").onclick = () => {
    if (S.settings.view === "fc" && S.settings.fcLayer === "outlook") { $("viewSeg")?.querySelector('[data-view="radar"]')?.click(); return; }
    S.settings.fcLayer = "outlook"; save();
    const b = document.querySelector('#viewSeg [data-view="fc"]'); if (b) b.click(); else { S.settings.view = "fc"; save(); location.reload(); }
    setTimeout(renderBriefing, 300);
  };
  $("brBounds").onclick = () => { S.settings.bounds = !S.settings.bounds; save(); if ($("lyrBounds")) $("lyrBounds").checked = S.settings.bounds; draw(); renderBriefing(); };
  $("brPick").onclick = () => { BR.picking = !BR.picking; canvas.style.cursor = BR.picking ? "crosshair" : ""; renderBriefing(); if (BR.picking) toast("Tap the map where you want to chase."); };
  if ($("brUseSug")) $("brUseSug").onclick = e => brSetTarget(+e.target.dataset.lat, +e.target.dataset.lon);
  if ($("brSnd")) $("brSnd").onclick = () => { const T = S.settings.brTarget; S.fcPoint = { lat: +T.lat.toFixed(3), lon: +T.lon.toFixed(3), name: brPlace(T.lat, T.lon) }; openSounding(); };
  if ($("brGo")) $("brGo").onclick = () => { const T = S.settings.brTarget, [x, y] = latLonToKm(T.lat, T.lon); usePane(PANES[0]); S.view.cx = x; S.view.cy = y; draw(); };
  if ($("brClear")) $("brClear").onclick = () => { S.settings.brTarget = null; save(); renderBriefing(); draw(); };
}
function brSetTarget(lat, lon) {
  S.settings.brTarget = { lat: +lat.toFixed(4), lon: +lon.toFixed(4) }; save();
  BR.picking = false; canvas.style.cursor = "";
  renderBriefing(); draw();
}
// a tap while picking sets the target instead of dropping a pin
const _brRenderPin = renderPin;
renderPin = function () {
  if (BR.picking && S.pin) { const [lat, lon] = kmToLatLon(...S.pin); S.pin = null; _brRenderPin(); brSetTarget(lat, lon); return; }
  return _brRenderPin();
};
function drawTarget() {
  const T = S.settings.brTarget;
  if (!T || !S.radar || S.radar.lat == null) return;
  const d = dpr(), o = brOrigin(), [sx, sy] = kmToScreen(...latLonToKm(T.lat, T.lon)), [ox, oy] = kmToScreen(...latLonToKm(o.lat, o.lon));
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  ctx.strokeStyle = "rgba(242,169,59,.7)"; ctx.lineWidth = 1.5 * d; ctx.setLineDash([6 * d, 5 * d]);
  ctx.beginPath(); ctx.moveTo(ox, oy); ctx.lineTo(sx, sy); ctx.stroke(); ctx.setLineDash([]);
  ctx.strokeStyle = "#f2a93b"; ctx.lineWidth = 2.5 * d;
  for (const r of [12, 6]) { ctx.beginPath(); ctx.arc(sx, sy, r * d, 0, 7); ctx.stroke(); }
  ctx.beginPath(); ctx.moveTo(sx - 18 * d, sy); ctx.lineTo(sx - 8 * d, sy); ctx.moveTo(sx + 8 * d, sy); ctx.lineTo(sx + 18 * d, sy);
  ctx.moveTo(sx, sy - 18 * d); ctx.lineTo(sx, sy - 8 * d); ctx.moveTo(sx, sy + 8 * d); ctx.lineTo(sx, sy + 18 * d); ctx.stroke();
  ctx.font = `700 ${12 * d}px "Barlow Semi Condensed", sans-serif`;
  const km = Math.round(haversine(o.lat, o.lon, T.lat, T.lon).dist), txt = `Target · ${km} km`;
  ctx.lineWidth = 3 * d; ctx.strokeStyle = "rgba(10,18,22,.9)"; ctx.strokeText(txt, sx + 16 * d, sy - 12 * d);
  ctx.fillStyle = "#f2a93b"; ctx.fillText(txt, sx + 16 * d, sy - 12 * d);
}
function setBriefing(on) {
  S.settings.briefing = !!on; save();
  renderBriefing();
  if (on) $("briefPanel").scrollIntoView({ behavior: "smooth", block: "start" });
}

// ---------------------------------------------------------------- the mesoanalysis bar (forecast view)
const MESO = [["cape", "CAPE"], ["cin", "CIN"], ["cap700", "Cap 700"], ["srh1", "SRH"], ["stp", "STP"], ["scp", "SCP"], ["shear6", "Shear"], ["dew", "Dew pt"], ["dome", "500 hPa"], ["outlook", "Outlook"]];
function renderMesoBar() {
  const el = $("mesoChips");
  if (!el) return;
  el.innerHTML = `<span class="meso-lab">Meso</span>` + MESO.map(([k, n]) => `<button class="meso-chip${S.settings.fcLayer === k ? " on" : ""}" data-k="${k}">${n}</button>`).join("")
    + `<button class="meso-chip" data-k="__now" title="Jump to the current hour">Now</button>`;
  el.querySelectorAll(".meso-chip").forEach(b => b.onclick = () => {
    if (b.dataset.k === "__now") { const D = S.fc.data; if (D) showFcFrame(Math.max(0, D.time.findIndex(t => t >= Date.now() / 1000 - 1800))); return; }
    S.settings.fcLayer = b.dataset.k; save();
    $("fcLayer").value = b.dataset.k; $("fcLayer").dispatchEvent(new Event("change"));
    renderMesoBar();
  });
}

function setupBriefing() {
  $("brDay").onchange = renderBriefing;
  $("brClose").onclick = () => setBriefing(false);
  $("briefBtn").onclick = () => setBriefing(!S.settings.briefing);
  $("lyrBounds").checked = !!S.settings.bounds;
  $("lyrBounds").onchange = e => { S.settings.bounds = e.target.checked; save(); draw(); renderBriefing(); };
  $("fcLayer").addEventListener("change", () => setTimeout(renderMesoBar, 0));
  renderMesoBar();
  const kick = setInterval(() => { if (S.cfg && S.radar) { clearInterval(kick); renderBriefing(); } }, 500);
  setInterval(() => { if (S.settings.briefing) renderBriefing(); }, 10 * 60e3);
}
setupBriefing();
