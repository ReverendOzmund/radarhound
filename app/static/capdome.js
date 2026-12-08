/* Radarhound: see the cap and the heat dome.
   - The cap: the warm layer aloft that stops surface air rising into storms. On the map, where the model's
     CIN is -50 J/kg or stronger the land is hatched (heavier as it strengthens, solid hatch at -200), with
     the "Cap edge" line along -50, where storms can break through first. The forecast layer "Cap: 700 hPa
     temperature" shows the classic gauge: 700 hPa (about 3 km up) at 10 °C or more caps most summer days,
     12 °C or more is a strong cap.
   - The heat dome: a big high-pressure ridge aloft whose sinking air warms, dries and clears the sky under
     it. On the map, the 500 hPa height lines at 5,880 m and 5,940 m, with an H at its centre and its height;
     the forecast layer "Heat dome: 500 hPa height" shades it. The Heat panel's "why" mentions it when one
     sits over the map.
   Both work from the forecast grids the server (or phone mode) already serves: CIN from the severe-weather
   grid, temperature and height from the 700 and 500 hPa grids. */
"use strict";

const CD = { cache: new Map(), tmp: null, hatch: null };

Object.assign(FC_LAYERS, {
  cap700: { name: "Cap: 700 hPa temperature", unit: "°C", kind: "p700", key: "temp", group: "Severe weather",
    sc: scale([[-4, "#2f5fb0"], [2, "#3fb0d0"], [6, "#7dd36a"], [8, "#d9e04a"], [10, "#f5a623"], [12, "#e0261f"], [14, "#b0153f"], [16, "#d93ad6"]]) },
  dome: { name: "Heat dome: 500 hPa height", unit: "m", kind: "p500", key: "gph", group: "Upper air",
    sc: scale([[5640, "#2c3f9e"], [5720, "#2f6fb0"], [5790, "#3fb0a0"], [5840, "#9ccf5a"], [5880, "#f2d43a"], [5910, "#f07b17"], [5940, "#e0261f"], [5980, "#b0153f"], [6020, "#d93ad6"]]) },
});

// the hour to show: the forecast frame in Forecast view, else the hour nearest the radar time
function cdTime(D) {
  if (typeof brBoundTime === "function") return brBoundTime(D);
  return S.settings.view === "fc" ? fcIndexIn(D) : 0;
}
const cdModel = () => (S.settings.view === "fc" ? fcModelOf(PANES[0]) : S.settings.fcModel || "best");

// ---------------------------------------------------------------- the cap
const heatMaskOk = () => (typeof heatMaskReady === "function" ? heatMaskReady() : false);
function capMask(D, t) {
  const key = `cap|${S.radar.id}|${D.fetched}|${t}|${heatMaskOk() ? 1 : 0}`;
  if (CD.cache.has(key)) return CD.cache.get(key);
  const N = 140, half = D.half, k = 2 * half / N, cv = document.createElement("canvas");
  cv.width = cv.height = N;
  const g = cv.getContext("2d"), img = g.createImageData(N, N), px = img.data;
  let strongest = null;
  for (let j = 0; j < N; j++) for (let i = 0; i < N; i++) {
    const x = -half + (i + 0.5) * k, y = half - (j + 0.5) * k, c = fcSample("cin", x, y, t, D);
    if (c == null || c > -50) continue;
    const o = (j * N + i) * 4, a = Math.min(1, 0.35 + 0.65 * (-c - 50) / 150);
    px[o] = px[o + 1] = px[o + 2] = 255; px[o + 3] = Math.round(a * 255);
    if ((!strongest || c < strongest.c) && (!heatMaskOk() || isLand(x, y))) strongest = { x, y, c };     // label it on land
  }
  g.putImageData(img, 0, 0);
  const edge = isoSegments(`${key}|edge`, D.half > 1000 ? 81 : 61, half, (x, y) => fcSample("cin", x, y, t, D), () => [-50]);
  const out = { cv, N, half, edge, strongest };
  CD.cache.set(key, out);
  while (CD.cache.size > 12) CD.cache.delete(CD.cache.keys().next().value);
  return out;
}
function hatchPattern(d) {
  if (CD.hatch && CD.hatch.d === d) return CD.hatch.p;
  const c = document.createElement("canvas"), s = Math.round(10 * d);
  c.width = c.height = s;
  const g = c.getContext("2d");
  g.strokeStyle = "rgba(214,196,255,.75)"; g.lineWidth = 1.4 * d;
  g.beginPath(); g.moveTo(0, s); g.lineTo(s, 0); g.moveTo(-s / 2, s / 2); g.lineTo(s / 2, -s / 2); g.moveTo(s / 2, s + s / 2); g.lineTo(s + s / 2, s / 2); g.stroke();
  CD.hatch = { d, p: ctx.createPattern(c, "repeat") };
  return CD.hatch.p;
}
function drawCap() {
  if (!S.settings.cap || !S.radar || S.radar.lat == null) return;
  const D = fcData("svr", cdModel());
  if (!D) return;
  const t = cdTime(D);
  if (t < 0) return;
  const M = capMask(D, t), d = dpr(), W = canvas.width, H = canvas.height;
  // hatch the whole screen, keep it only where the mask says capped, then lay it over the map
  if (!CD.tmp || CD.tmp.width !== W || CD.tmp.height !== H) { CD.tmp = document.createElement("canvas"); CD.tmp.width = W; CD.tmp.height = H; }
  const tc = CD.tmp.getContext("2d");
  tc.setTransform(1, 0, 0, 1, 0, 0); tc.globalCompositeOperation = "source-over"; tc.clearRect(0, 0, W, H);
  tc.fillStyle = hatchPattern(d); tc.fillRect(0, 0, W, H);
  tc.globalCompositeOperation = "destination-in"; tc.imageSmoothingEnabled = true;
  const keep = ctx; ctx = tc; drawCentered(M.cv, M.N, M.half); ctx = keep;
  tc.globalCompositeOperation = "source-over";
  ctx.setTransform(1, 0, 0, 1, 0, 0); ctx.globalAlpha = S.settings.view === "fc" ? 0.85 : 0.6; ctx.drawImage(CD.tmp, 0, 0); ctx.globalAlpha = 1;
  // the edge, where storms break through first
  ctx.strokeStyle = "#b998ff"; ctx.lineWidth = 2.2 * d; ctx.setLineDash([3 * d, 4 * d]);
  for (const { segs } of M.edge) strokeSegments(segs);
  ctx.setLineDash([]);
  const lab = (x, y, txt) => {
    const [a, b] = kmToScreen(x, y);
    if (a < 0 || b < 0 || a > W || b > H) return;
    ctx.font = `700 ${11 * d}px "Barlow Semi Condensed", sans-serif`;
    ctx.lineWidth = 3 * d; ctx.strokeStyle = "rgba(10,18,22,.9)"; ctx.strokeText(txt, a + 6 * d, b - 6 * d);
    ctx.fillStyle = "#d6c4ff"; ctx.fillText(txt, a + 6 * d, b - 6 * d);
  };
  const segs = M.edge.flatMap(e => { const o = []; for (let q = 0; q < e.segs.length; q += 5) o.push(e.segs.slice(q, q + 4)); return o; });
  if (segs.length) { const s = segs[Math.floor(segs.length / 2)]; lab((s[0] + s[2]) / 2, (s[1] + s[3]) / 2, "Cap edge"); }
  if (M.strongest) lab(M.strongest.x, M.strongest.y, `Capped (CIN ${Math.round(M.strongest.c)})`);
}
// strokeSegments draws with the active ctx in screen space from km segments (layers.js)

// ---------------------------------------------------------------- the heat dome
function domeData() {
  const D = fcData("p500", cdModel());
  if (!D || !D.vars.gph) return null;
  const t = cdTime(D);
  if (t < 0) return null;
  const key = `dome|${S.radar.id}|${D.fetched}|${t}`;
  if (CD.cache.has(key)) return CD.cache.get(key);
  const lines = isoSegments(`${key}|iso`, D.half > 1000 ? 81 : 61, D.half, (x, y) => fcSample("gph", x, y, t, D), () => [5880, 5940]);
  // the dome's centre: the highest point on the grid, if it's 5,880 m or more
  let top = null;
  const n = D.n, step = 2 * D.half / (n - 1), g = D.vars.gph[t];
  for (let p = 0; p < n * n; p++) if (g[p] != null && (!top || g[p] > top.h)) top = { h: g[p], x: -D.half + (p % n) * step, y: D.half - Math.floor(p / n) * step };
  const out = { lines, top: top && top.h >= 5880 ? top : null, max: top ? top.h : null, D, t };
  CD.cache.set(key, out);
  return out;
}
function drawDome() {
  if (!S.settings.dome || !S.radar || S.radar.lat == null) return;
  const Q = domeData();
  if (!Q) return;
  // the Heat panel's "why" mentions the dome: refresh it when the dome changes
  const sk = Q.top ? `${Math.round(Q.top.h)}|${Q.top.x}|${Q.top.y}` : "";
  if (sk !== CD.lastStory) { CD.lastStory = sk; if (S.settings.heat && typeof renderHeatPanel === "function") setTimeout(renderHeatPanel, 0); }
  const d = dpr();
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  for (const { lev: level, segs } of Q.lines) {
    // a dark casing first, so the line shows on the orange and red of the height shading too
    ctx.strokeStyle = "rgba(10,18,22,.85)"; ctx.lineWidth = (level >= 5940 ? 5.6 : 4.6) * d; strokeSegments(segs);
    ctx.strokeStyle = level >= 5940 ? "#ff5a3c" : "#ffc04d"; ctx.lineWidth = (level >= 5940 ? 3.2 : 2.4) * d;
    strokeSegments(segs);
    // label each line once, at the point furthest from the dome's centre (keeps it clear of the H)
    let q = 0, far = -1;
    for (let k = 0; k < segs.length; k += 5) { const dd = Q.top ? Math.hypot(segs[k] - Q.top.x, segs[k + 1] - Q.top.y) : 0; if (dd > far) { far = dd; q = k; } }
    if (segs.length >= 5) {
      const [a, b] = kmToScreen((segs[q] + segs[q + 2]) / 2, (segs[q + 1] + segs[q + 3]) / 2);
      ctx.font = `700 ${11 * d}px "Barlow Semi Condensed", sans-serif`;
      ctx.lineWidth = 3 * d; ctx.strokeStyle = "rgba(10,18,22,.9)"; ctx.strokeText(`${level.toLocaleString()} m`, a + 5 * d, b - 5 * d);
      ctx.fillStyle = level >= 5940 ? "#ff8a6a" : "#ffc76a"; ctx.fillText(`${level.toLocaleString()} m`, a + 5 * d, b - 5 * d);
    }
  }
  if (Q.top) {
    const [a, b] = kmToScreen(Q.top.x, Q.top.y);
    ctx.font = `800 ${26 * d}px "Barlow Semi Condensed", sans-serif`; ctx.textAlign = "center";
    ctx.lineWidth = 4 * d; ctx.strokeStyle = "rgba(10,18,22,.9)"; ctx.strokeText("H", a, b + 9 * d);
    ctx.fillStyle = "#ff5a3c"; ctx.fillText("H", a, b + 9 * d);
    ctx.font = `700 ${12 * d}px "Barlow Semi Condensed", sans-serif`;
    const txt = `Heat dome ${Math.round(Q.top.h).toLocaleString()} m`;
    ctx.lineWidth = 3 * d; ctx.strokeStyle = "rgba(10,18,22,.9)"; ctx.strokeText(txt, a, b - 16 * d); ctx.fillStyle = "#ffc76a"; ctx.fillText(txt, a, b - 16 * d);
    ctx.textAlign = "start";
  }
}
// for the Heat panel: one line when a dome sits over the map
function domeStory() {
  if (!S.settings.dome || !S.radar) return null;
  const Q = domeData();
  if (!Q || !Q.top) return null;
  const [lat, lon] = kmToLatLon(Q.top.x, Q.top.y), where = typeof brPlace === "function" ? brPlace(lat, lon) : `${lat.toFixed(1)}°, ${lon.toFixed(1)}°`;
  return `A heat dome sits near ${esc(where)}: 500 hPa heights up to ${Math.round(Q.top.h).toLocaleString()} m. Air sinking under the ridge warms and dries as it comes down, clears the sky and keeps storms away, so the heat builds day after day until the ridge moves on.`;
}

// what the cap and the dome are where the cursor is
function capDomeReadout(x, y) {
  const out = [];
  if (S.settings.cap) {
    const D = fcData("svr", cdModel()), t = D ? cdTime(D) : -1, c = t >= 0 ? fcSample("cin", x, y, t, D) : null;
    if (c != null) out.push(`<div class="heat-ro"><small>Cap:</small> CIN ${Math.round(c)} J/kg <small>(${c > -25 ? "no cap" : c > -50 ? "weak" : c > -100 ? "moderate" : c > -200 ? "strong" : "very strong"})</small></div>`);
  }
  if (S.settings.dome) {
    const Q = domeData(), h = Q ? fcSample("gph", x, y, Q.t, Q.D) : null;
    if (h != null) out.push(`<div class="heat-ro"><small>500 hPa height:</small> ${Math.round(h).toLocaleString()} m <small>${h >= 5940 ? "(strong heat dome)" : h >= 5880 ? "(heat dome)" : h >= 5820 ? "(ridge)" : ""}</small></div>`);
  }
  return out.join("");
}

function setupCapDome() {
  for (const [id, key] of [["lyrCap", "cap"], ["lyrDome", "dome"]]) {
    $(id).checked = !!S.settings[key];
    $(id).onchange = e => { S.settings[key] = e.target.checked; save(); draw(); if (typeof renderHeatPanel === "function") renderHeatPanel(); };
  }
}
setupCapDome();
