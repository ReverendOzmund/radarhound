/* Radarhound: the mobile mesonet, from Supercell Chaser's car instruments. The BoM stations nearest
   you (your live position when "Me" is on, else a pinned point, else home): wind, gust, temperature,
   dew point and pressure with how each has moved in the last hour and three, the cloud base the dew
   point gives, 24-hour charts, and the callouts a chase partner would make: pressure falling quickly,
   a wind change through, the temperature crashing (storm outflow), moisture surging in or drying out
   (a dryline or trough going by), damaging gusts, heavy rain.
   Data: /api/mesonet (the server, or phone-server.js in phone mode). Uses chart() from panels.js. */
"use strict";

const MN = { data: null, fetched: 0, loading: false, at: null, error: null };
const DIR16 = ["N", "NNE", "NE", "ENE", "E", "ESE", "SE", "SSE", "S", "SSW", "SW", "WSW", "W", "WNW", "NW", "NNW"];
const dirDeg = d => { const i = DIR16.indexOf(String(d || "").toUpperCase()); return i < 0 ? null : i * 22.5; };
const angDiff = (a, b) => Math.abs(((a - b) % 360 + 540) % 360 - 180);

function mnPoint() {
  if (S.me && Date.now() - S.me.t < 10 * 60e3) return { lat: S.me.lat, lon: S.me.lon, label: "you" };
  if (S.pin && S.radar) { const [lat, lon] = kmToLatLon(...S.pin); return { lat, lon, label: "the pin" }; }
  return { lat: S.cfg.home.lat, lon: S.cfg.home.lon, label: S.cfg.home.name };
}
async function ensureMesonet(force = false) {
  if (!S.settings.mesonet || MN.loading || !S.cfg) return;
  const pt = mnPoint(), moved = !MN.at || haversine(MN.at.lat, MN.at.lon, pt.lat, pt.lon).dist > 5;
  if (!force && !moved && Date.now() - MN.fetched < 5 * 60e3) return;
  MN.loading = true;
  try {
    const r = await fetch(`/api/mesonet?lat=${pt.lat.toFixed(4)}&lon=${pt.lon.toFixed(4)}&n=3`);
    if (!r.ok) throw new Error((await r.json().catch(() => ({}))).detail || `HTTP ${r.status}`);
    MN.data = await r.json(); MN.at = pt; MN.fetched = Date.now(); MN.error = null;
  } catch (e) { MN.error = String(e.message || e); MN.fetched = Date.now() - 4 * 60e3; }
  finally { MN.loading = false; }
  renderMesonet();
}

// how far a value moved over the last `mins` minutes (from the reading nearest that long ago)
function mnDelta(hist, key, mins) {
  if (!hist || hist.length < 2) return null;
  const last = hist[hist.length - 1], want = new Date(last.t) - mins * 60e3;
  let best = null;
  for (const h of hist) if (h[key] != null && Math.abs(new Date(h.t) - want) <= Math.max(15, mins / 4) * 60e3) { if (!best || Math.abs(new Date(h.t) - want) < Math.abs(new Date(best.t) - want)) best = h; }
  return best && last[key] != null ? last[key] - best[key] : null;
}
const arrow = (d, flat = 0.3) => (d == null ? "" : d > flat ? "↑" : d < -flat ? "↓" : "→");
const signed = (d, dp = 1) => (d == null ? "–" : `${d > 0 ? "+" : d < 0 ? "−" : "±"}${Math.abs(d).toFixed(dp)}`);

// the chase partner's callouts, newest conditions only (last 90 minutes)
function mnCallouts(hist) {
  const out = [];
  if (!hist || hist.length < 3) return out;
  const last = hist[hist.length - 1], recent = hist.filter(h => new Date(last.t) - new Date(h.t) <= 90 * 60e3);
  const p3 = mnDelta(hist, "press", 180), p1 = mnDelta(hist, "press", 60);
  if (p3 != null && p3 <= -3) out.push(["warn", `Pressure falling quickly: ${signed(p3)} hPa in 3 hours. A trough or change is on its way.`]);
  else if (p1 != null && p1 <= -1.5) out.push(["warn", `Pressure dropping fast: ${signed(p1)} hPa in the last hour.`]);
  // a jump in pressure with cooling and a gust: the gust front of a storm went through
  const pj = mnDelta(hist, "press", 30), tj = mnDelta(hist, "temp", 30);
  if (pj != null && pj >= 1.5 && tj != null && tj <= -3) out.push(["storm", `Pressure jumped ${signed(pj)} hPa as it cooled ${Math.abs(tj).toFixed(0)}°: a storm's outflow (gust front) just went through.`]);
  // temperature crash
  let crash = null;
  for (const h of recent) if (h.temp != null && last.temp != null && h.temp - last.temp >= 5) { const mins = Math.round((new Date(last.t) - new Date(h.t)) / 60e3); if (!crash || h.temp - last.temp > crash.d) crash = { d: h.temp - last.temp, mins }; }
  if (crash && !(pj != null && pj >= 1.5)) out.push(["storm", `Temperature crashed ${crash.d.toFixed(0)}° in ${crash.mins} minutes: storm outflow or a change.`]);
  // wind change: direction swung 90° or more within the hour with real wind behind it
  const hr = hist.filter(h => new Date(last.t) - new Date(h.t) <= 60 * 60e3 && dirDeg(h.dir) != null && (h.wind ?? 0) >= 10);
  if (hr.length >= 2 && (last.wind ?? 0) >= 12) {
    const a = dirDeg(hr[0].dir), b = dirDeg(last.dir);
    if (a != null && b != null && angDiff(a, b) >= 90) out.push(["info", `Wind change: ${hr[0].dir} to ${last.dir}${tj != null && tj <= -2 ? ", and cooler" : ""}.${tj != null && tj <= -2 ? " A change (or trough) has come through." : ""}`]);
  }
  const d1 = mnDelta(hist, "dew", 60);
  if (d1 != null && d1 >= 4) out.push(["info", `Moisture surging in: dew point ${signed(d1)}° in an hour.`]);
  else if (d1 != null && d1 <= -5) out.push(["info", `Drying out fast: dew point ${signed(d1)}° in an hour. A dryline or trough is going by.`]);
  if ((last.gust ?? 0) >= 90) out.push(["warn", `Damaging gust: ${Math.round(last.gust)} km/h.`]);
  else if ((last.gust ?? 0) >= 70) out.push(["info", `Strong gust: ${Math.round(last.gust)} km/h.`]);
  // heavy rain: rain since 9 am climbing fast
  const r30 = mnDelta(hist, "rain", 30);
  if (r30 != null && r30 >= 10) out.push(["warn", `Heavy rain: ${r30.toFixed(0)} mm in 30 minutes.`]);
  return out;
}

function mnCard(st, main) {
  if (st.error || !st.latest) return `<div class="mn-small"><b>${esc(st.name || st.id)}</b> <small>${st.km != null ? `${st.km} km` : ""} · no readings (${esc(st.error || "no data")})</small></div>`;
  const L = st.latest, H = st.history, age = Math.round((Date.now() - new Date(L.t)) / 60e3);
  const d = k => [mnDelta(H, k, 60), mnDelta(H, k, 180)];
  const [t1, t3] = d("temp"), [d1, d3] = d("dew"), [p1, p3] = d("press"), [w1] = d("wind");
  const base = L.temp != null && L.dew != null ? Math.max(0, Math.round(125 * (L.temp - L.dew) / 50) * 50) : null;
  const ageTxt = `${fmtTime.format(new Date(L.t))}${age > 45 ? ` (${age < 120 ? `${age} min` : `${Math.round(age / 60)} h`} old)` : ""}`;
  if (!main) {
    return `<div class="mn-small"><b>${esc(st.name)}</b> <small>${st.km} km · ${ageTxt}</small><div>${fmt(L.temp, 1, "°")} ${arrow(t1)} · dew ${fmt(L.dew, 0, "°")} · ${esc(L.dir || "–")} ${fmt(L.wind, 0)}${L.gust ? `–${Math.round(L.gust)}` : ""} km/h · ${fmt(L.press, 1)} ${arrow(p3)}</div></div>`;
  }
  const row = (lab, val, a, b, unit, dp = 1) => `<div class="mn-row"><span>${lab}</span><b>${val}</b><small>${arrow(a)} ${signed(a, dp)}${unit} 1 h · ${signed(b, dp)}${unit} 3 h</small></div>`;
  return `<div class="mn-main"><div class="mn-head"><b>${esc(st.name)}</b><small>${st.km} km from ${esc(MN.at.label)} · ${ageTxt}</small></div>
    <div class="mn-grid">
      ${row("Temperature", fmt(L.temp, 1, "°C"), t1, t3, "°")}
      ${row("Dew point", fmt(L.dew, 1, "°C"), d1, d3, "°")}
      ${row("Pressure", fmt(L.press, 1, " hPa"), p1, p3, "")}
      <div class="mn-row"><span>Wind</span><b>${esc(L.dir || "–")} ${fmt(L.wind, 0, " km/h")}</b><small>gust ${fmt(L.gust, 0, " km/h")} · ${arrow(w1, 3)} ${signed(w1, 0)} 1 h</small></div>
      <div class="mn-row"><span>Cloud base</span><b>${base == null ? "–" : `${base} m`}</b><small>from temperature − dew point${L.rh != null ? ` · RH ${Math.round(L.rh)}%` : ""}</small></div>
      <div class="mn-row"><span>Rain since 9 am</span><b>${fmt(L.rain, 1, " mm")}</b><small>feels like ${fmt(L.app, 0, "°")}</small></div>
    </div></div>`;
}
function renderMesonet() {
  const panel = $("mesoPanel");
  if (!panel) return;
  panel.hidden = !S.settings.mesonet;
  if (!S.settings.mesonet) return;
  const body = $("mnBody");
  if (!MN.data) { body.innerHTML = `<p class="dim">${MN.error ? `Station readings didn't load: ${esc(MN.error)}.` : "Finding the nearest stations…"}</p>`; return; }
  const st = MN.data.stations || [], main = st.find(s => s.latest) || st[0];
  if (!main) { body.innerHTML = `<p class="dim">No BoM stations found near ${esc(MN.at.label)}.</p>`; return; }
  const calls = mnCallouts(main.history);
  body.innerHTML = (calls.length ? `<div class="mn-calls">${calls.map(([k, t]) => `<div class="mn-call ${k}">${t}</div>`).join("")}</div>` : "")
    + mnCard(main, true)
    + `<div id="mnChartT" class="chart"></div><div id="mnChartP" class="chart"></div><div id="mnChartW" class="chart"></div>`
    + st.filter(s => s !== main).map(s => mnCard(s, false)).join("")
    + `<p class="dim small">Following ${esc(MN.at.label)}${MN.at.label !== "you" ? ` (turn on <b>Me</b> to follow your phone's position while you chase)` : ""}. BoM stations report every 10 to 30 minutes.</p>`;
  const H = (main.history || []).filter(h => Date.now() - new Date(h.t) <= 24 * 3600e3);
  if (H.length >= 2 && typeof chart === "function") {
    const t = H.map(h => new Date(h.t) / 1000);
    chart($("mnChartT"), { t, title: "Temperature and dew point, 24 h", unit: "°", height: 90, series: [
      { name: "Temp", v: H.map(h => h.temp), color: "#f2a93b" }, { name: "Dew pt", v: H.map(h => h.dew), color: "#3fb0a0" }] });
    chart($("mnChartP"), { t, title: "Pressure, 24 h", unit: " hPa", height: 80, series: [{ name: "MSL", v: H.map(h => h.press), color: "#79d3e6" }] });
    chart($("mnChartW"), { t, title: "Wind and gust, 24 h", unit: " km/h", height: 80, minZero: true, series: [
      { name: "Wind", v: H.map(h => h.wind), color: "#d6e2e4", dp: 0 }, { name: "Gust", v: H.map(h => h.gust), color: "#e0261f", dp: 0, dash: "3 2" }] });
  }
  // a callout that's new since last time is said on screen once
  const top = calls.find(c => c[0] !== "info");
  const sig = top ? `${main.id}|${top[1]}` : null;
  if (sig && sig !== MN.lastCall && MN.lastCall !== undefined) toast(`📟 ${main.name}: ${top[1]}`, 8000);
  MN.lastCall = sig;
}
function setMesonet(on) {
  S.settings.mesonet = !!on; save();
  $("lyrMesonet").checked = !!on;
  renderMesonet();
  if (on) { ensureMesonet(true); $("mesoPanel").scrollIntoView({ behavior: "smooth", block: "start" }); }
}
function setupMesonet() {
  $("lyrMesonet").checked = !!S.settings.mesonet;
  $("lyrMesonet").onchange = e => setMesonet(e.target.checked);
  $("mnClose").onclick = () => setMesonet(false);
  $("mnRefresh").onclick = () => ensureMesonet(true);
  renderMesonet();
  const kick = setInterval(() => { if (S.cfg) { clearInterval(kick); ensureMesonet(); } }, 500);
  setInterval(() => ensureMesonet(), 60e3);           // refetches every 5 minutes, or when you've moved 5 km
}
setupMesonet();
