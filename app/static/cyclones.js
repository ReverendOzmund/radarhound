/* Radarhound: tropical cyclones. Live positions, the track so far (coloured by strength), the forecast
   track, and the 60 / 90 / 120 km/h wind swaths for every cyclone active anywhere, from GDACS (which
   republishes JTWC, BoM and the other warning centres). A panel lists them nearest first with how far
   away each is, where it's heading and how close the forecast brings it; BoM's own cyclone warnings sit
   on top. Data: /api/cyclones (the server, or phone-server.js in phone mode). Globals from app.js. */
"use strict";

S.tc = { list: [], fetched: 0, loading: false, error: null };
const TC_COL = ["#7fb6d6", "#f7e83a", "#f5a623", "#f07b17", "#e0261f", "#e23ad6"];
const TC_ZONE = { 60: ["rgba(247,232,58,.13)", "rgba(247,232,58,.55)"], 90: ["rgba(240,123,23,.18)", "rgba(240,123,23,.7)"], 120: ["rgba(224,38,31,.24)", "rgba(224,38,31,.8)"] };
const tcCat = (s, kmh) => { const m = kmh == null ? null : kmh * (s.one_minute ? 0.88 : 1); return m == null ? null : m >= 200 ? 5 : m >= 160 ? 4 : m >= 118 ? 3 : m >= 89 ? 2 : m >= 63 ? 1 : 0; };
const tcLabel = c => (c == null ? "Tropical system" : c === 0 ? "Tropical low" : `Category ${c}`);
const tcAus = s => s.basin === "Australian region" || (s.lat != null && s.lat < 0 && s.lon > 85 && s.lon < 170);
// km from the current map centre, keeping storms across the date line on the right side of the map
function tcKm(lat, lon) {
  const r = S.radar, dlon = ((lon - r.lon) % 360 + 540) % 360 - 180;
  return [dlon * KM_PER_DEG * Math.cos(lat * Math.PI / 180), (lat - r.lat) * KM_PER_DEG];
}
const tcDist = (la1, lo1, la2, lo2) => { const dlo = ((lo2 - lo1 + 540) % 360) - 180; return Math.hypot((la2 - la1) * KM_PER_DEG, dlo * KM_PER_DEG * Math.cos((la1 + la2) / 2 * Math.PI / 180)); };
function tcWide() { return !!(S.settings.cyclones && S.tc.list.some(s => s.current)); }

async function ensureCyclones(force = false) {
  if (!S.settings.cyclones || S.tc.loading || !S.cfg) return;
  if (!force && Date.now() - S.tc.fetched < 15 * 60e3) return;
  S.tc.loading = true;
  try {
    const r = await fetch("/api/cyclones");
    if (!r.ok) throw new Error((await r.json().catch(() => ({}))).detail || `HTTP ${r.status}`);
    const d = await r.json();
    S.tc.list = (d.storms || []).filter(s => s.lat != null && s.lon != null);
    S.tc.enabled = d.enabled !== false; S.tc.error = null; S.tc.fetched = Date.now();
  } catch (e) {
    S.tc.error = String(e.message || e); S.tc.fetched = Date.now() - 12 * 60e3;
  } finally { S.tc.loading = false; }
  if (typeof ensureHeatWarnings === "function") ensureHeatWarnings();          // BoM's cyclone warnings (national feed)
  renderCyclonePanel(); draw();
}

// closest the forecast brings a storm to a point: { km, hours (rough, from its current speed) }
function tcClosest(s, lat, lon) {
  const line = [[s.lat, s.lon], ...(s.forecast || []).filter(p => tcDist(p[0], p[1], s.lat, s.lon) > 1)];
  let best = null, along = 0, bestAlong = 0;
  for (let i = 0; i < line.length; i++) {
    const a = line[i], b = line[i + 1] || a, seg = tcDist(a[0], a[1], b[0], b[1]), n = Math.max(1, Math.floor(seg / 10));
    for (let j = 0; j <= n; j++) {
      const f = j / n, d = tcDist(a[0] + (b[0] - a[0]) * f, a[1] + (b[1] - a[1]) * f, lat, lon);
      if (best == null || d < best) { best = d; bestAlong = along + seg * f; }
    }
    along += seg;
  }
  const v = s.motion && s.motion.kmh;
  return { km: best, hours: bestAlong === 0 ? 0 : v >= 3 ? bestAlong / v : null };
}
function tcInRing(lat, lon, ring) {
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const [yi, xi] = ring[i], [yj, xj] = ring[j];
    if ((yi > lat) !== (yj > lat) && lon < (xj - xi) * (lat - yi) / (yj - yi + 1e-12) + xi) inside = !inside;
  }
  return inside;
}
const tcZoneAt = (s, lat, lon) => (s.zones || []).reduce((m, z) => (z.rings.some(r => tcInRing(lat, lon, r)) ? Math.max(m, z.kmh) : m), 0);

// ---------------------------------------------------------------- the map
function drawCyclones() {
  if (!S.settings.cyclones || !S.tc.list.length || !S.radar || S.radar.lat == null) return;
  const d = dpr();
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  const P = (la, lo) => kmToScreen(...tcKm(la, lo));
  for (const s of S.tc.list.slice().reverse()) {
    ctx.globalAlpha = s.current ? 1 : 0.45;
    for (const z of s.zones || []) {             // wind swaths, weakest underneath
      const [fill, line] = TC_ZONE[z.kmh] || TC_ZONE[60];
      ctx.fillStyle = fill; ctx.strokeStyle = line; ctx.lineWidth = 1 * d;
      for (const ring of z.rings) {
        ctx.beginPath();
        ring.forEach(([la, lo], i) => { const [x, y] = P(la, lo); i ? ctx.lineTo(x, y) : ctx.moveTo(x, y); });
        ctx.closePath(); ctx.fill(); ctx.stroke();
      }
    }
    // the forecast track: dashed, from where it is now
    const fc = [[s.lat, s.lon], ...(s.forecast || [])];
    if (fc.length > 1) {
      ctx.strokeStyle = "rgba(255,255,255,.85)"; ctx.lineWidth = 2 * d; ctx.setLineDash([7 * d, 5 * d]);
      ctx.beginPath(); fc.forEach(([la, lo], i) => { const [x, y] = P(la, lo); i ? ctx.lineTo(x, y) : ctx.moveTo(x, y); }); ctx.stroke();
      ctx.setLineDash([]);
      for (const [la, lo] of fc.slice(1)) { const [x, y] = P(la, lo); ctx.beginPath(); ctx.arc(x, y, 3 * d, 0, 7); ctx.fillStyle = "#0f1a20"; ctx.fill(); ctx.strokeStyle = "#fff"; ctx.lineWidth = 1.3 * d; ctx.stroke(); }
    }
    // the track so far, coloured by strength
    const tr = s.track || [];
    ctx.lineWidth = 3 * d; ctx.lineCap = "round";
    for (let i = 1; i < tr.length; i++) {
      const [x1, y1] = P(tr[i - 1][0], tr[i - 1][1]), [x2, y2] = P(tr[i][0], tr[i][1]), c = tcCat(s, tr[i][3]);
      ctx.strokeStyle = c == null ? "#c8d4d8" : TC_COL[c]; ctx.beginPath(); ctx.moveTo(x1, y1); ctx.lineTo(x2, y2); ctx.stroke();
    }
    ctx.lineCap = "butt";
    for (const q of tr) { const [x, y] = P(q[0], q[1]), c = tcCat(s, q[3]); ctx.beginPath(); ctx.arc(x, y, 2.4 * d, 0, 7); ctx.fillStyle = c == null ? "#c8d4d8" : TC_COL[c]; ctx.fill(); }
    tcSymbol(...P(s.lat, s.lon), s, d);
  }
  ctx.globalAlpha = 1;
}
// the cyclone symbol: a disc with two curling arms (southern-hemisphere storms turn clockwise)
function tcSymbol(x, y, s, d) {
  const c = s.cat, col = c == null ? "#c8d4d8" : TC_COL[c], r = 8 * d, south = s.lat < 0 ? 1 : -1;
  ctx.save(); ctx.translate(x, y);
  ctx.strokeStyle = col; ctx.lineWidth = 3 * d;
  for (const a0 of [0, Math.PI]) {
    ctx.beginPath();
    for (let k = 0; k <= 12; k++) { const a = a0 + south * k * 0.13, rr = r + k * 1.1 * d; const px = Math.cos(a) * rr, py = Math.sin(a) * rr; k ? ctx.lineTo(px, py) : ctx.moveTo(px, py); }
    ctx.stroke();
  }
  ctx.beginPath(); ctx.arc(0, 0, r, 0, 7); ctx.fillStyle = col; ctx.fill(); ctx.lineWidth = 2 * d; ctx.strokeStyle = "#0f1a20"; ctx.stroke();
  ctx.fillStyle = "#0f1a20"; ctx.font = `700 ${10 * d}px "Barlow Semi Condensed", sans-serif`; ctx.textAlign = "center";
  ctx.fillText(c ? String(c) : "L", 0, 3.5 * d);
  ctx.textAlign = "start";
  const txt = `${s.name}${s.current ? "" : " (ended)"}`, sub = `${tcLabel(c)}${s.kmh ? ` · ${s.kmh} km/h` : ""}`;
  ctx.font = `700 ${13 * d}px "Barlow Semi Condensed", sans-serif`;
  ctx.lineWidth = 3.5 * d; ctx.strokeStyle = "rgba(10,18,22,.9)";
  ctx.strokeText(txt, r + 14 * d, -2 * d); ctx.fillStyle = "#ffffff"; ctx.fillText(txt, r + 14 * d, -2 * d);
  ctx.font = `600 ${11 * d}px "Barlow Semi Condensed", sans-serif`;
  ctx.strokeText(sub, r + 14 * d, 11 * d); ctx.fillStyle = col; ctx.fillText(sub, r + 14 * d, 11 * d);
  ctx.restore();
}
function tcReadout(x, y) {
  if (!S.settings.cyclones || !S.tc.list.length || !S.radar) return "";
  let best = null;
  for (const s of S.tc.list) {
    for (const q of [[s.lat, s.lon, null, s.kmh, s.pressure, true], ...(s.track || [])]) {
      const [kx, ky] = tcKm(q[0], q[1]), dd = Math.hypot(kx - x, ky - y);
      if (!best || dd < best.dd) best = { s, q, dd };
    }
  }
  if (!best || best.dd * S.view.scale > 16 * dpr()) return "";
  const { s, q } = best, c = tcCat(s, q[3]);
  const when = q[2] ? `${fmtDate.format(new Date(q[2]))} ${fmtTime.format(new Date(q[2]))}` : q[5] ? "latest" : "";
  return `<div class="heat-ro"><small>Cyclone ${esc(s.name)}${when ? ` (${when})` : ""}:</small> ${tcLabel(c)}${q[3] ? `, ${q[3]} km/h` : ""}${q[4] ? `, ${Math.round(q[4])} hPa` : ""}</div>`;
}

// ---------------------------------------------------------------- the panel
function tcCard(s, H) {
  const c = s.cat, col = c == null ? "#c8d4d8" : TC_COL[c], bits = [];
  if (s.kmh) bits.push(`winds ${s.kmh} km/h${s.one_minute ? " (1-min)" : ""}`);
  if (s.pressure) bits.push(`${Math.round(s.pressure)} hPa`);
  if (s.motion) bits.push(`moving ${compass(s.motion.dir)} at ${s.motion.kmh} km/h`);
  let where = "";
  if (H && s.current) {
    const d0 = tcDist(H.lat, H.lon, s.lat, s.lon), brg = haversine(H.lat, H.lon, s.lat, s.lon).brg;
    where = `${Math.round(d0).toLocaleString()} km ${compass(brg)} of ${esc(H.name)}`;
    const ca = tcClosest(s, H.lat, H.lon), z = tcZoneAt(s, H.lat, H.lon);
    if (ca.km != null && ca.km < d0 - 50 && ca.km < 1500) where += `; forecast to come within <b>${Math.round(ca.km / 10) * 10} km</b>${ca.hours ? ` in about ${Math.round(ca.hours)} h` : ""}`;
    if (z) where += `. <b class="tc-zone">Winds of ${z}+ km/h forecast at ${esc(H.name)}</b>`;
  }
  const peak = s.max_cat != null && s.max_cat !== c ? ` <small>peak ${tcLabel(s.max_cat).toLowerCase()}</small>` : "";
  const status = s.current ? "" : ` <small>ended or no longer tracked</small>`;
  return `<div class="tc-card${s.current ? "" : " ended"}"><div class="tc-head"><span class="tc-badge" style="background:${col}">${c == null ? "?" : c || "L"}</span>`
    + `<b>${esc(s.name)}</b><span>${tcLabel(c)}${peak}${status}</span></div>`
    + `<div class="tc-meta">${esc(s.basin || "")}${s.countries && s.countries.length ? ` · ${esc(s.countries.slice(0, 3).join(", "))}` : ""}</div>`
    + (bits.length ? `<div class="tc-meta">${bits.join(" · ")}</div>` : "")
    + (where ? `<div class="tc-where">${where}</div>` : "")
    + `<div class="tc-actions"><button class="tbtn tc-show" data-id="${s.id}">Show on map</button>`
    + `<a class="tbtn" href="${/^https:\/\//.test(s.link) ? esc(s.link) : "https://www.gdacs.org"}" target="_blank" rel="noopener">GDACS report</a>`
    + (tcAus(s) ? `<a class="tbtn" href="https://www.bom.gov.au/cyclone/" target="_blank" rel="noopener">BoM cyclones</a>` : "") + `</div></div>`;
}
function renderCyclonePanel() {
  const panel = $("tcPanel");
  if (!panel) return;
  const bomTc = (S.heat && S.heat.warn || []).filter(w => /cyclone|tropical low/i.test(w.title));
  const live = S.tc.list.filter(s => s.current), aus = S.tc.list.filter(tcAus), others = S.tc.list.filter(s => !tcAus(s));
  const show = S.settings.cyclones && (live.length || bomTc.length || S.settings.mode === "cyclones");
  panel.hidden = !show;
  const chip = $("tcChip");
  if (chip) {
    const n = live.filter(tcAus).length;
    chip.hidden = !S.settings.cyclones || !(n || bomTc.length);
    chip.textContent = `🌀 ${n ? `${n} cyclone${n > 1 ? "s" : ""}` : "Cyclone warning"}`;
  }
  if (!show) return;
  const H = S.cfg && S.cfg.home, html = [];
  if (bomTc.length) html.push(`<h3>BoM cyclone warnings</h3>` + bomTc.map(w => `<a class="warn-row severe" href="${/^https?:\/\//.test(w.link) ? esc(w.link) : "#"}" target="_blank" rel="noopener">${esc(w.title)}</a>`).join(""));
  const byDist = L => L.slice().sort((a, b) => (b.current - a.current) || (H ? tcDist(H.lat, H.lon, a.lat, a.lon) - tcDist(H.lat, H.lon, b.lat, b.lon) : 0));
  if (aus.length) html.push(`<h3>Australian region</h3>` + byDist(aus).map(s => tcCard(s, H)).join(""));
  else html.push(`<p class="dim">${S.tc.error ? `Cyclone data didn't load: ${esc(S.tc.error)}.` : "No tropical cyclones in the Australian region right now."} The season runs November to April.</p>`);
  if (others.length) html.push(`<details class="heat-more"${aus.length ? "" : " open"}><summary>Elsewhere in the world (${others.length})</summary>${byDist(others).map(s => tcCard(s, H)).join("")}</details>`);
  html.push(`<p class="dim small">Positions, tracks and wind swaths from GDACS, which republishes JTWC, BoM and the other warning centres. Categories are on the Australian scale and approximate. Always follow the Bureau of Meteorology's official warnings.</p>`);
  $("tcBody").innerHTML = html.join("");
  $("tcBody").querySelectorAll(".tc-show").forEach(b => b.onclick = () => tcShow(S.tc.list.find(s => String(s.id) === b.dataset.id)));
}
function tcShow(s) {
  if (!s) return;
  const nat = S.cfg && S.cfg.radars.find(r => r.national);
  if (!isNational() && nat) { $("radarSel").value = nat.id; selectRadar(nat.id); }
  usePane(PANES[0]);
  const [x, y] = tcKm(s.lat, s.lon);
  S.view.cx = x; S.view.cy = y;
  S.view.scale = Math.min(canvas.width, canvas.height) / (2 * 900);
  draw();
}

function setupCyclones() {
  const st = S.settings;
  $("lyrCyclones").checked = st.cyclones !== false;
  $("lyrCyclones").onchange = e => { st.cyclones = e.target.checked; save(); if (st.cyclones) ensureCyclones(true); renderCyclonePanel(); draw(); };
  $("tcChip").onclick = () => { const p = $("tcPanel"); p.hidden = false; p.scrollIntoView({ behavior: "smooth", block: "start" }); };
  const kick = setInterval(() => { if (S.cfg) { clearInterval(kick); ensureCyclones(); } }, 400);
  setInterval(() => ensureCyclones(), 60e3);
}
setupCyclones();
