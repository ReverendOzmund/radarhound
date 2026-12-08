/* Radarhound: the satellite viewer. Full screen Himawari loops in the style of the Bureau's Satellite Viewer
   (satview.bom.gov.au), from the same public tiles: Day + Night true colour, Visible, Infrared, Infrared + Zehr
   and Lightning (Weatherzone's total lightning on infrared), every 10 minutes, zoomable to about 1 km.
   - Loop the last 2, 4 or 8 hours at 1 to 24 frames a second; step, scrub, jump to the latest.
   - The Bureau's map overlays: coastlines, state boundaries, roads and cities; plus your home, where you
     are, a lat/lon grid and Radarhound's own lightning (Blitzortung) for each frame.
   - Drag, wheel, pinch or double-tap to zoom; arrow keys step, space plays, Esc closes.
   The tiles come straight from the Bureau's tile servers to the browser (nothing goes through Radarhound's
   server), so this works the same in phone mode. A loop of a whole screen is 20 to 40 MB. */
"use strict";

const SV_CDN = "https://d30f2i1nzx9v71.cloudfront.net";
const SV_PRODUCTS = [
  { id: "IDE00436", name: "Day + Night", short: "True colour", desc: "True colour by day, infrared cloud over city lights by night" },
  { id: "IDE00432", name: "Visible", short: "Visible", desc: "Sunlight reflected off cloud: the most detail, daytime only" },
  { id: "IDE00431", name: "Infrared", short: "Infrared", legend: "ir", desc: "Cloud-top temperature: the colder (whiter), the higher the cloud" },
  { id: "IDE00433", name: "Infrared + Zehr", short: "Zehr", legend: "zehr", desc: "Infrared with colder than −30°C coloured: deep storms and cyclones stand out" },
  { id: "Lightning", name: "Lightning", short: "Lightning", legend: "lir", desc: "Infrared with lightning from the Weatherzone Total Lightning Network", credit: "Lightning: Weatherzone Total Lightning Network" },
];
const SV_OVERLAYS = [
  { k: "coast", id: "World", name: "Coastlines", maxZ: 7, on: true },
  { k: "bounds", id: "IDZ10030", name: "Boundaries", maxZ: 8, on: true },
  { k: "roads", id: "IDZ10006", name: "Roads", maxZ: 8, on: false },
  { k: "cities", id: "IDM00013", name: "Cities", maxZ: 7, on: true },
];
const SV_FPS = [1, 2, 4, 8, 16, 24];
const SV_LEGENDS = {
  ir: { title: "Cloud top", stops: [[60, "#000"], [0, "#5a5a5a"], [-60, "#b4b4b4"], [-100, "#fff"]], ticks: [40, 20, 0, -20, -40, -60, -80, -100] },
  zehr: { title: "Cloud top", stops: [[60, "#000"], [40, "#000"], [-20, "#fff"], [-30, "#a5f6f6"], [-40, "#7ca4a4"], [-40.1, "#030364"], [-50, "#0303fe"], [-50.1, "#036403"], [-60, "#03fe03"],
    [-60.1, "#640303"], [-70, "#fe0303"], [-70.1, "#ffff03"], [-80, "#4f4f50"], [-80.1, "#fff"], [-90, "#4c4c4c"], [-90.1, "#030332"], [-100, "#030332"]], ticks: [40, 20, 0, -20, -40, -60, -80, -100] },
  lir: { title: "Lightning", stops: [[0, "#fed976"], [1, "#feb24c"], [2, "#fd8d3c"], [3, "#f03b20"], [4, "#bd0026"]], labels: ["Few strikes", "Many strikes"] },
};
const SV_EXTENT = [85, -55, 180, 20];        // the Bureau's tile extent: lon0, lat0, lon1, lat1
const SV_MAXZ = 6, SV_MINZ = 2;              // source zooms of the 512 px satellite tiles

const SV = { open: false, ts: {}, tsAt: {}, idx: 0, playing: false, imgs: new Map(), queue: [], active: 0, want: null, drag: null, pointers: new Map(), ltg: null };

// ---------------------------------------------------------------- settings and projection
function svSet() {
  if (!S.settings.sv) S.settings.sv = {};
  const s = S.settings.sv;
  s.prod ??= "Lightning"; s.frames ??= innerWidth < 700 ? 12 : 24; s.fps ??= 4; s.ltgWin ??= 10;
  s.layers ??= Object.fromEntries(SV_OVERLAYS.map(o => [o.k, o.on]));
  s.home ??= true; s.grid ??= false; s.ltg ??= true;
  return s;
}
const svX = lon => (lon + 180) / 360;
const svY = lat => { const r = lat * Math.PI / 180; return (1 - Math.log(Math.tan(r) + 1 / Math.cos(r)) / Math.PI) / 2; };
const svLon = x => x * 360 - 180;
const svLat = y => Math.atan(Math.sinh(Math.PI * (1 - 2 * y))) * 180 / Math.PI;
const svWorld = z => 512 * 2 ** z;            // world size in CSS px at zoom z
function svToScreen(nx, ny) { const W = svWorld(SV.z); return [(nx - SV.cx) * W + SV.w / 2, (ny - SV.cy) * W + SV.h / 2]; }
function svFromScreen(px, py) { const W = svWorld(SV.z); return [SV.cx + (px - SV.w / 2) / W, SV.cy + (py - SV.h / 2) / W]; }
function svClamp() {
  const zmin = Math.max(1.5, Math.log2(Math.max(SV.w / (svX(SV_EXTENT[2]) - svX(SV_EXTENT[0])), SV.h / (svY(SV_EXTENT[1]) - svY(SV_EXTENT[3]))) / 512));
  SV.z = Math.max(zmin, Math.min(9, SV.z));
  const W = svWorld(SV.z), hw = SV.w / 2 / W, hh = SV.h / 2 / W;
  const x0 = svX(SV_EXTENT[0]), x1 = svX(SV_EXTENT[2]), y0 = svY(SV_EXTENT[3]), y1 = svY(SV_EXTENT[1]);
  SV.cx = x1 - x0 < 2 * hw ? (x0 + x1) / 2 : Math.max(x0 + hw, Math.min(x1 - hw, SV.cx));
  SV.cy = y1 - y0 < 2 * hh ? (y0 + y1) / 2 : Math.max(y0 + hh, Math.min(y1 - hh, SV.cy));
}
function svFit(lon0, lat0, lon1, lat1) {
  SV.cx = (svX(lon0) + svX(lon1)) / 2; SV.cy = (svY(lat1) + svY(lat0)) / 2;
  SV.z = Math.log2(Math.min(SV.w / (svX(lon1) - svX(lon0)), SV.h / (svY(lat0) - svY(lat1))) / 512);
  svClamp();
}

// ---------------------------------------------------------------- timesteps and tiles
const svTsDate = s => new Date(Date.UTC(+s.slice(0, 4), +s.slice(4, 6) - 1, +s.slice(6, 8), +s.slice(8, 10), +s.slice(10, 12)));
async function svTimesteps(force = false) {
  const p = svSet().prod;
  if (!force && SV.ts[p] && Date.now() - SV.tsAt[p] < 120e3) return SV.ts[p];
  const r = await fetch(`${SV_CDN}/himawari/${p}/Himawari/timesteps.json`, { cache: "no-store" }).then(r => (r.ok ? r.json() : null)).catch(() => null);
  if (Array.isArray(r) && r.length) { SV.ts[p] = r; SV.tsAt[p] = Date.now(); }
  return SV.ts[p] || [];
}
function svFrames() { const all = SV.ts[svSet().prod] || []; return all.slice(-svSet().frames); }
const svTileUrl = (p, ts, z, x, y) => `${SV_CDN}/himawari/${p}/Himawari/${ts}/${z}/${x}/${2 ** z - 1 - y}.jpg`;
const svOverlayUrl = (id, z, x, y) => `${SV_CDN}/tiles/${id}/GoogleMapsCompatible/000/${z}/${x}/${2 ** z - 1 - y}.png`;
function svImg(url, prio) {
  let e = SV.imgs.get(url);
  if (e) { e.used = Date.now(); return e; }
  e = { img: new Image(), ok: false, failed: false, used: Date.now(), url };
  SV.imgs.set(url, e);
  e.img.decoding = "async";
  e.img.onload = () => { if (!e.loading) return; e.loading = false; e.ok = true; SV.active--; svPump(); svDirty(); };
  e.img.onerror = () => { if (!e.loading) return; e.loading = false; e.failed = true; SV.active--; svPump(); };
  SV.queue[prio ? "unshift" : "push"](e);
  svPump();
  // keep memory in hand: a decoded 512 px tile is about 1 MB
  if (SV.imgs.size > 900) {
    const old = [...SV.imgs.values()].sort((a, b) => a.used - b.used).slice(0, 200);
    for (const o of old) { if (!o.ok && !o.failed) continue; SV.imgs.delete(o.url); o.img.removeAttribute("src"); }
  }
  return e;
}
function svPump() {
  while (SV.active < 8 && SV.queue.length) {
    const e = SV.queue.shift();
    if (e.loading || e.ok || e.failed) continue;
    SV.active++; e.loading = true;
    e.img.src = e.url;
  }
}
// the satellite tiles that cover the screen at the source zoom
function svCover() {
  const sz = Math.max(SV_MINZ, Math.min(SV_MAXZ, Math.round(SV.z))), n = 2 ** sz;
  const [ax, ay] = svFromScreen(0, 0), [bx, by] = svFromScreen(SV.w, SV.h);
  const out = [];
  for (let y = Math.max(0, Math.floor(ay * n)); y <= Math.min(n - 1, Math.floor(by * n)); y++)
    for (let x = Math.floor(ax * n); x <= Math.floor(bx * n); x++) out.push([sz, ((x % n) + n) % n, y, x]);
  return out;
}
// load every frame's tiles for this view, newest first, so the loop plays without gaps
function svPreload() {
  const fr = svFrames(), p = svSet().prod, cov = svCover();
  for (const e of SV.queue) SV.imgs.delete(e.url);           // not started: forget them, so they can be asked for again
  SV.queue = [];
  for (let i = fr.length - 1; i >= 0; i--) for (const [z, x, y] of cov) svImg(svTileUrl(p, fr[i], z, x, y), i === SV.idx);
  svStatus();
}
function svFrameReady(i) {
  const ts = svFrames()[i];
  if (!ts) return false;
  const p = svSet().prod;
  return svCover().every(([z, x, y]) => { const e = SV.imgs.get(svTileUrl(p, ts, z, x, y)); return e && (e.ok || e.failed); });
}
function svStatus() {
  const fr = svFrames(), n = fr.length;
  let ready = 0;
  for (let i = 0; i < n; i++) if (svFrameReady(i)) ready++;
  SV.readyCount = ready;
  const el = $("svLoad");
  if (el) { el.hidden = ready >= n; el.textContent = `Loading ${ready} / ${n} frames`; }
}

// ---------------------------------------------------------------- drawing
let svRaf = 0;
function svDirty() { if (!svRaf) svRaf = requestAnimationFrame(() => { svRaf = 0; svDraw(); }); }
function svDrawTile(c, url, sz, x, y, size, xw) {
  const e = SV.imgs.get(url);
  if (!e || !e.ok) return false;
  e.used = Date.now();
  const n = 2 ** sz, [sx, sy] = svToScreen(xw / n, y / n), s = svWorld(SV.z) / n;
  c.drawImage(e.img, 0, 0, size, size, sx, sy, s + 0.6, s + 0.6);
  return true;
}
function svDraw() {
  if (!SV.open) return;
  const cv = $("svCanvas"), c = cv.getContext("2d"), d = devicePixelRatio || 1;
  if (cv.width !== Math.round(SV.w * d) || cv.height !== Math.round(SV.h * d)) { cv.width = Math.round(SV.w * d); cv.height = Math.round(SV.h * d); }
  c.setTransform(d, 0, 0, d, 0, 0);
  c.fillStyle = "#05090b"; c.fillRect(0, 0, SV.w, SV.h);
  const set = svSet(), p = set.prod, fr = svFrames(), ts = fr[SV.idx];
  c.imageSmoothingEnabled = true; c.imageSmoothingQuality = "high";
  if (ts) {
    for (const [sz, x, y, xw] of svCover()) {
      if (svDrawTile(c, svTileUrl(p, ts, sz, x, y), sz, x, y, 512, xw)) continue;
      // not in yet: the same frame's coarser tile, cropped, or the nearest frame that has this tile
      let done = false;
      for (let k = 1; k <= 3 && !done; k++) {
        const pz = sz - k; if (pz < SV_MINZ) break;
        const e = SV.imgs.get(svTileUrl(p, ts, pz, x >> k, y >> k));
        if (e && e.ok) {
          const f = 2 ** k, part = 512 / f, n = 2 ** sz, [sx, sy] = svToScreen(xw / n, y / n), s = svWorld(SV.z) / n;
          c.drawImage(e.img, (x % f) * part, (y % f) * part, part, part, sx, sy, s + 0.6, s + 0.6); done = true;
        }
      }
      for (let j = 1; j < fr.length && !done; j++) for (const i of [SV.idx - j, SV.idx + j]) if (!done && fr[i]) done = svDrawTile(c, svTileUrl(p, fr[i], sz, x, y), sz, x, y, 512, xw);
    }
  }
  // the Bureau's map overlays (256 px tiles)
  for (const o of SV_OVERLAYS) {
    if (!set.layers[o.k]) continue;
    const oz = Math.max(2, Math.min(o.maxZ, Math.round(SV.z) + 1)), n = 2 ** oz;
    const [ax, ay] = svFromScreen(0, 0), [bx, by] = svFromScreen(SV.w, SV.h);
    for (let y = Math.max(0, Math.floor(ay * n)); y <= Math.min(n - 1, Math.floor(by * n)); y++)
      for (let xw = Math.floor(ax * n); xw <= Math.floor(bx * n); xw++) {
        const x = ((xw % n) + n) % n, url = svOverlayUrl(o.id, oz, x, y);
        svImg(url, true);
        svDrawTile(c, url, oz, x, y, 256, xw);
      }
  }
  if (set.grid) svDrawGrid(c);
  $("svLtgInfo").hidden = !(set.ltg && ts);
  if (set.ltg && ts) svDrawLightning(c, ts);
  if (set.home) svDrawMarks(c);
  // the frame's time
  if (ts) {
    const t = svTsDate(ts), ago = Math.round((Date.now() - t) / 60e3);
    $("svTime").textContent = `${fmtDate.format(t)} ${fmtTime.format(t)}`;
    $("svAgo").textContent = ago < 1 ? "just now" : ago < 120 ? `${ago} min ago` : `${(ago / 60).toFixed(1)} h ago`;
    $("svCount").textContent = `${SV.idx + 1} / ${fr.length}`;
    $("svScrub").max = Math.max(0, fr.length - 1); $("svScrub").value = SV.idx;
  }
}
function svDrawGrid(c) {
  const [ax, ay] = svFromScreen(0, 0), [bx, by] = svFromScreen(SV.w, SV.h);
  const span = svLon(bx) - svLon(ax), step = span > 60 ? 10 : span > 25 ? 5 : span > 10 ? 2 : 1;
  c.strokeStyle = "rgba(255,255,255,.22)"; c.lineWidth = 1; c.fillStyle = "rgba(255,255,255,.6)"; c.font = "11px 'Barlow Semi Condensed', sans-serif";
  for (let lon = Math.ceil(svLon(ax) / step) * step; lon <= svLon(bx); lon += step) {
    const [x] = svToScreen(svX(lon), 0); c.beginPath(); c.moveTo(x, 0); c.lineTo(x, SV.h); c.stroke(); c.fillText(`${lon}°E`, x + 3, SV.h - 6);
  }
  for (let lat = Math.ceil(svLat(by) / step) * step; lat <= svLat(ay); lat += step) {
    const [, y] = svToScreen(0, svY(lat)); c.beginPath(); c.moveTo(0, y); c.lineTo(SV.w, y); c.stroke(); c.fillText(`${Math.abs(lat)}°${lat < 0 ? "S" : "N"}`, 4, y - 3);
  }
}
function svMark(c, lat, lon, col, label) {
  const [x, y] = svToScreen(svX(lon), svY(lat));
  if (x < -20 || y < -20 || x > SV.w + 20 || y > SV.h + 20) return;
  c.lineWidth = 3; c.strokeStyle = "rgba(0,0,0,.8)"; c.beginPath(); c.arc(x, y, 6, 0, 7); c.stroke();
  c.lineWidth = 2; c.strokeStyle = col; c.beginPath(); c.arc(x, y, 6, 0, 7); c.stroke();
  c.font = "600 12px 'Barlow Semi Condensed', sans-serif"; c.lineWidth = 3; c.strokeStyle = "rgba(0,0,0,.85)";
  c.strokeText(label, x + 10, y + 4); c.fillStyle = col; c.fillText(label, x + 10, y + 4);
}
function svDrawMarks(c) {
  if (S.cfg && S.cfg.home) svMark(c, S.cfg.home.lat, S.cfg.home.lon, "#79d3e6", S.cfg.home.name || "Home");
  if (S.me && Date.now() - S.me.t < 15 * 60e3) svMark(c, S.me.lat, S.me.lon, "#f2a93b", "You");
}

// ---------------------------------------------------------------- Radarhound's lightning (Blitzortung), per frame
// Strikes in the chosen window up to each frame's time; on the latest frame, up to now (the satellite image is
// 10 to 25 minutes old by the time it's out, the lightning is live). Refreshed every minute while open.
async function svLoadLightning(force = false) {
  const fr = svFrames();
  if (!fr.length || SV.ltgLoading) return;
  const a = +svTsDate(fr[0]) - 60 * 60e3;
  if (!force && SV.ltg && Date.now() - SV.ltg.at < 60e3 && SV.ltg.a <= a) return;
  SV.ltgLoading = true;
  try {
    const buf = await fetch(`/api/lightning?radar=AUS&radius=2900&fmt=bin&start=${new Date(a).toISOString()}&end=${new Date().toISOString()}`).then(r => (r.ok ? r.arrayBuffer() : null));
    if (buf) {
      const v = new DataView(buf), hl = v.getUint32(0, true), hdr = JSON.parse(new TextDecoder().decode(new Uint8Array(buf, 4, hl)));
      let o = 4 + hl; o += (4 - (o % 4)) % 4;
      const n = hdr.n, secs = new Uint32Array(buf, o, n), la = new Float32Array(buf, o + 4 * n, n), lo = new Float32Array(buf, o + 8 * n, n);
      const t = new Float64Array(n);
      for (let i = 0; i < n; i++) t[i] = hdr.t0 + secs[i] * 1000;
      SV.ltg = { at: Date.now(), a, t, la, lo, n };
      svDirty();
    }
  } catch { /* the satellite still works */ }
  SV.ltgLoading = false;
}
function svLtgEnd(ts) { return SV.idx === svFrames().length - 1 ? Date.now() : +svTsDate(ts); }
const SV_LTG_COL = ["#ffffff", "#ffe14a", "#ff9a2e", "#e0412f"];
function svDrawLightning(c, ts) {
  if (!SV.ltg) { svLoadLightning(); return; }
  const L = SV.ltg, win = svSet().ltgWin * 60e3, t1 = svLtgEnd(ts), t0 = t1 - win;
  const big = SV.z >= 4.5, r = big ? 6 : 3;
  let inView = 0, near = null;
  const h = S.cfg && S.cfg.home;
  c.lineWidth = big ? 1.8 : 1.2;
  for (let i = 0; i < L.n; i++) {
    const t = L.t[i];
    if (t <= t0 || t > t1) continue;
    if (h) { const d = haversine(h.lat, h.lon, L.la[i], L.lo[i]); if (!near || d.dist < near.dist) near = { ...d, t }; }
    const [x, y] = svToScreen(svX(L.lo[i]), svY(L.la[i]));
    if (x < -5 || y < -5 || x > SV.w + 5 || y > SV.h + 5) continue;
    inView++;
    const age = (t1 - t) / win, col = SV_LTG_COL[age < 0.15 ? 0 : age < 0.4 ? 1 : age < 0.7 ? 2 : 3];
    c.strokeStyle = "rgba(0,0,0,.55)"; c.lineWidth = big ? 3.4 : 2.4;
    c.beginPath(); c.moveTo(x - r, y); c.lineTo(x + r, y); c.moveTo(x, y - r); c.lineTo(x, y + r); c.stroke();
    c.strokeStyle = col; c.lineWidth = big ? 1.8 : 1.2;
    c.beginPath(); c.moveTo(x - r, y); c.lineTo(x + r, y); c.moveTo(x, y - r); c.lineTo(x, y + r); c.stroke();
  }
  const live = SV.idx === svFrames().length - 1, mins = svSet().ltgWin;
  let txt = `⚡ ${inView.toLocaleString("en-AU")} strike${inView === 1 ? "" : "s"} in view, ${live ? `last ${mins} min to now` : `${mins} min to this frame`}`;
  if (near && near.dist < 300) txt += ` · nearest ${Math.round(near.dist)} km ${compass(near.brg)} of home, ${Math.max(0, Math.round((Date.now() - near.t) / 60e3))} min ago`;
  $("svLtgInfo").textContent = txt;
}

// ---------------------------------------------------------------- playing
let svTimer = 0;
function svPlay(on) {
  SV.playing = on;
  $("svPlay").textContent = on ? "❚❚" : "▶";
  clearTimeout(svTimer);
  if (on) svTick();
}
function svTick() {
  if (!SV.playing || !SV.open) return;
  const fr = svFrames(), n = fr.length;
  if (n) {
    const next = SV.idx >= n - 1 ? 0 : SV.idx + 1;
    if (svFrameReady(next) || (SV.readyCount || 0) >= n) { SV.idx = next; svDraw(); }   // wait for frames still loading
  }
  const fps = svSet().fps;
  svTimer = setTimeout(svTick, SV.idx === n - 1 ? Math.max(1000 / fps * 4, 700) : 1000 / fps);
}
function svStep(d) { svPlay(false); const n = svFrames().length; SV.idx = (SV.idx + d + n) % n; svDraw(); }
function svSpeed(d) {
  const s = svSet(), i = Math.max(0, Math.min(SV_FPS.length - 1, SV_FPS.indexOf(s.fps) + d));
  s.fps = SV_FPS[i < 0 ? 2 : i]; save();
  $("svFps").textContent = `${s.fps} fps`;
}

// ---------------------------------------------------------------- the panel
function svLegend() {
  const P = SV_PRODUCTS.find(p => p.id === svSet().prod), L = P && SV_LEGENDS[P.legend], el = $("svLegend");
  if (!L) { el.hidden = true; return; }
  el.hidden = false;
  if (L.labels) {
    el.innerHTML = `<span class="sv-lt">${L.title}</span><span class="sv-ramp" style="background:linear-gradient(90deg,${L.stops.map(s => s[1]).join(",")})"></span><span class="sv-ticks"><i>${L.labels[0]}</i><i>${L.labels[1]}</i></span>`;
    return;
  }
  const hi = L.stops[0][0], lo = L.stops[L.stops.length - 1][0], pc = v => ((hi - v) / (hi - lo) * 100).toFixed(1);
  el.innerHTML = `<span class="sv-lt">${L.title}</span><span class="sv-ramp" style="background:linear-gradient(90deg,${L.stops.map(([v, c]) => `${c} ${pc(v)}%`).join(",")})"></span>`
    + `<span class="sv-ticks">${L.ticks.map(v => `<i style="left:${pc(v)}%">${v}°</i>`).join("")}</span>`;
}
function svRenderControls() {
  const s = svSet();
  $("svProds").innerHTML = SV_PRODUCTS.map(p => `<button class="sv-prod${p.id === s.prod ? " on" : ""}" data-p="${p.id}" title="${esc(p.desc)}">${esc(p.name)}</button>`).join("");
  $("svProds").querySelectorAll("button").forEach(b => b.onclick = () => svProduct(b.dataset.p));
  $("svLayers").innerHTML = SV_OVERLAYS.map(o => `<label><input type="checkbox" data-k="${o.k}"${s.layers[o.k] ? " checked" : ""}> ${o.name}</label>`).join("")
    + `<label><input type="checkbox" data-x="home"${s.home ? " checked" : ""}> Home and you</label>`
    + `<label><input type="checkbox" data-x="grid"${s.grid ? " checked" : ""}> Lat/lon grid</label>`;
  $("svLayers").querySelectorAll("input").forEach(i => i.onchange = () => {
    if (i.dataset.k) s.layers[i.dataset.k] = i.checked; else s[i.dataset.x] = i.checked;
    save(); svDirty();
  });
  $("svFrames").value = String(s.frames);
  $("svLtgBtn").classList.toggle("on", !!s.ltg);
  $("svLtgWin").value = String(s.ltgWin); $("svLtgWin").hidden = !s.ltg;
  $("svFps").textContent = `${s.fps} fps`;
  const P = SV_PRODUCTS.find(p => p.id === s.prod);
  $("svCredit").textContent = `Himawari-9 (JMA) via the Bureau of Meteorology${P && P.credit ? ` · ${P.credit}` : ""}`;
  $("svDesc").textContent = P ? P.desc : "";
  svLegend();
}
async function svProduct(p) {
  const s = svSet();
  s.prod = p; save();
  svRenderControls();
  await svTimesteps();
  SV.idx = Math.max(0, svFrames().length - 1);
  svPreload(); svDraw();
}
function svResize() {
  const r = $("svCanvas").getBoundingClientRect();
  SV.w = r.width; SV.h = r.height;
}
let svViewTimer = 0;
function svViewChanged() {
  svClamp(); svDirty();
  clearTimeout(svViewTimer);
  svViewTimer = setTimeout(() => {
    svPreload();
    const s = svSet(); s.view = { cx: +SV.cx.toFixed(5), cy: +SV.cy.toFixed(5), z: +SV.z.toFixed(2) }; save();
  }, 250);
}
async function openSatViewer(on = true) {
  SV.open = on;
  $("svWrap").hidden = !on;
  document.body.classList.toggle("sv-open", on);
  if (!on) { svPlay(false); return; }
  const s = svSet();
  svResize();
  if (s.view) { SV.cx = s.view.cx; SV.cy = s.view.cy; SV.z = s.view.z; svClamp(); }
  else if (SV.z == null) svFit(108, -45, 158, -8);
  svRenderControls();
  $("svLoad").hidden = false; $("svLoad").textContent = "Getting the latest images…";
  const ts = await svTimesteps(true);
  if (!ts.length) { $("svLoad").textContent = "The Bureau's satellite images aren't available right now."; return; }
  SV.idx = svFrames().length - 1;
  svPreload(); svDraw();
  if (!SV.statusTimer) SV.statusTimer = setInterval(() => {
    if (!SV.open) return;
    svStatus();
    svTimesteps().then(() => {          // new images every 10 minutes: follow them when on the latest frame
      const n = svFrames().length;
      if (SV.lastLen && n && SV.idx >= SV.lastLen - 1 && !SV.playing) SV.idx = n - 1;
      SV.lastLen = n;
      if (svSet().ltg) { svLoadLightning(); if (SV.idx === svFrames().length - 1) svDirty(); }
    });
  }, 1500);
  svPlay(true);
}

// ---------------------------------------------------------------- input: drag, wheel, pinch, keys
function svZoomAt(px, py, dz) {
  const [nx, ny] = svFromScreen(px, py);
  SV.z += dz; svClamp();
  const [mx, my] = svFromScreen(px, py);
  SV.cx += nx - mx; SV.cy += ny - my;
  svViewChanged();
}
function setupSatViewer() {
  const cv = $("svCanvas");
  cv.addEventListener("wheel", e => { e.preventDefault(); const r = cv.getBoundingClientRect(); svZoomAt(e.clientX - r.left, e.clientY - r.top, -e.deltaY * (e.deltaMode ? 0.05 : 0.0022)); }, { passive: false });
  cv.addEventListener("pointerdown", e => { cv.setPointerCapture(e.pointerId); SV.pointers.set(e.pointerId, [e.clientX, e.clientY]); SV.pinch = null; });
  cv.addEventListener("pointermove", e => {
    const r = cv.getBoundingClientRect();
    if (!SV.pointers.has(e.pointerId)) {
      const [nx, ny] = svFromScreen(e.clientX - r.left, e.clientY - r.top), la = svLat(ny), lo = svLon(nx);
      $("svPos").textContent = `${Math.abs(la).toFixed(2)}°${la < 0 ? "S" : "N"} ${lo.toFixed(2)}°E`;
      return;
    }
    const prev = SV.pointers.get(e.pointerId);
    SV.pointers.set(e.pointerId, [e.clientX, e.clientY]);
    if (SV.pointers.size === 2) {
      const [a, b] = [...SV.pointers.values()], dist = Math.hypot(a[0] - b[0], a[1] - b[1]), mid = [(a[0] + b[0]) / 2 - r.left, (a[1] + b[1]) / 2 - r.top];
      if (SV.pinch) svZoomAt(mid[0], mid[1], Math.log2(dist / SV.pinch));
      SV.pinch = dist;
      return;
    }
    const W = svWorld(SV.z);
    SV.cx -= (e.clientX - prev[0]) / W; SV.cy -= (e.clientY - prev[1]) / W;
    svViewChanged();
  });
  const up = e => { SV.pointers.delete(e.pointerId); if (SV.pointers.size < 2) SV.pinch = null; };
  cv.addEventListener("pointerup", up); cv.addEventListener("pointercancel", up);
  cv.addEventListener("dblclick", e => { const r = cv.getBoundingClientRect(); svZoomAt(e.clientX - r.left, e.clientY - r.top, 1); });
  addEventListener("resize", () => { if (SV.open) { svResize(); svViewChanged(); } });
  addEventListener("keydown", e => {
    if (!SV.open || e.target.matches("input, select, textarea")) return;
    if (e.key === "Escape") openSatViewer(false);
    else if (e.key === " ") { e.preventDefault(); svPlay(!SV.playing); }
    else if (e.key === "ArrowLeft") svStep(-1);
    else if (e.key === "ArrowRight") svStep(1);
    else if (e.key === "+" || e.key === "=") svZoomAt(SV.w / 2, SV.h / 2, 0.5);
    else if (e.key === "-") svZoomAt(SV.w / 2, SV.h / 2, -0.5);
    else return;
    e.stopPropagation();
  }, true);
  $("svClose").onclick = () => openSatViewer(false);
  $("svPlay").onclick = () => svPlay(!SV.playing);
  $("svPrev").onclick = () => svStep(-1);
  $("svNext").onclick = () => svStep(1);
  $("svLatest").onclick = () => { svPlay(false); SV.idx = svFrames().length - 1; svDraw(); };
  $("svSlower").onclick = () => svSpeed(-1);
  $("svFaster").onclick = () => svSpeed(1);
  $("svScrub").oninput = e => { svPlay(false); SV.idx = +e.target.value; svDraw(); };
  $("svFrames").onchange = e => { svSet().frames = +e.target.value; save(); svTimesteps().then(() => { SV.idx = svFrames().length - 1; svPreload(); svDraw(); }); };
  $("svHome").onclick = () => { const h = S.cfg.home; SV.cx = svX(h.lon); SV.cy = svY(h.lat); SV.z = 6; svViewChanged(); };
  $("svAus").onclick = () => { svFit(108, -45, 158, -8); svViewChanged(); };
  $("svLayersBtn").onclick = () => { $("svLayers").hidden = !$("svLayers").hidden; };
  $("svChip").onclick = () => openSatViewer(true);
  $("svLtgBtn").onclick = () => { const s = svSet(); s.ltg = !s.ltg; save(); svRenderControls(); if (s.ltg) svLoadLightning(true); svDirty(); };
  $("svLtgWin").onchange = e => { svSet().ltgWin = +e.target.value; save(); svDirty(); };
}
setupSatViewer();
