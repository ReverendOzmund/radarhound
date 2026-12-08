/* Radarhound: the Radarhound forecast. A written forecast for one place (home, a saved spot, a pin, where you
   are, or the chase target) in Radarhound's own words, the way the Bureau writes town forecasts, but saying
   what the weather there is capable of and why:
   - a headline, anything in force there now, and what the next seven days could do (storms and their hazards,
     heat, wind, heavy rain, fire weather, fog, frost, dust), each with its worst day;
   - today (or this afternoon), tonight, tomorrow and tomorrow night in full: sky, rain chance and timing,
     temperatures and how it feels, wind and gust timing, wind changes, and storms: how likely, what they
     could bring, which way they would move, and the ingredients behind it (CAPE, shear, the cap);
   - the days after in a line each, and the big changes in the week (cool changes, heat building, runs of hot days).
   It reads the point forecast (/api/rhforecast: Open-Meteo's best model, the ECMWF ensemble for rain amounts)
   with the same storm tiers and hazard rules as the chase briefing, and the briefing's grids when they are
   already loaded. It is Radarhound's reading of the models, not a Bureau forecast, and says so. */
"use strict";

const RF = { data: null, key: null, loading: false, alerts: [], sig: null, fmtTz: null };
const RF_DIR = { N: "northerly", NNE: "north to north-easterly", NE: "north-easterly", ENE: "east to north-easterly", E: "easterly",
  ESE: "east to south-easterly", SE: "south-easterly", SSE: "south to south-easterly", S: "southerly", SSW: "south to south-westerly",
  SW: "south-westerly", WSW: "west to south-westerly", W: "westerly", WNW: "west to north-westerly", NW: "north-westerly", NNW: "north to north-westerly" };

const RF_PT = { N: "north", NNE: "north-northeast", NE: "northeast", ENE: "east-northeast", E: "east", ESE: "east-southeast", SE: "southeast",
  SSE: "south-southeast", S: "south", SSW: "south-southwest", SW: "southwest", WSW: "west-southwest", W: "west", WNW: "west-northwest", NW: "northwest", NNW: "north-northwest" };

// ---------------------------------------------------------------- small helpers
function rfFmts() {
  const tz = fmtDay.resolvedOptions().timeZone;
  if (RF.fmtTz !== tz) {
    RF.fmtTz = tz;
    RF.long = new Intl.DateTimeFormat("en-AU", { timeZone: tz, weekday: "long" });
    RF.iso = new Intl.DateTimeFormat("en-CA", { timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit" });
  }
}
const rfH = t => +fmtH23.format(new Date(t * 1000)) % 24;
const rfIso = t => RF.iso.format(new Date(t * 1000));
const rfDayName = t => RF.long.format(new Date(t * 1000));
const rfDailyIso = t => new Date(t * 1000 + 12 * 3600e3).toISOString().slice(0, 10);    // Open-Meteo's daily time is local midnight
function rfClock(t) {
  const h = rfH(t);
  return h === 0 ? "midnight" : h === 12 ? "midday" : h < 12 ? `${h} am` : `${h - 12} pm`;
}
function rfPart(t) {
  const h = rfH(t);
  return h < 5 ? "overnight" : h < 9 ? "early in the morning" : h < 12 ? "in the morning" : h < 15 ? "around the middle of the day"
    : h < 18 ? "in the afternoon" : h < 21 ? "in the evening" : "late in the evening";
}
const rfR = (v, n = 1) => Math.round(v / n) * n;
const rfCap = s => s.charAt(0).toUpperCase() + s.slice(1);
const rfAng = (a, b) => { const d = Math.abs(a - b) % 360; return d > 180 ? 360 - d : d; };
const rfRh = (T, Td) => (T == null || Td == null ? null : 100 * Math.exp(17.625 * Td / (243.04 + Td)) / Math.exp(17.625 * T / (243.04 + T)));
const rfUV = (dir, s) => { const r = dir * Math.PI / 180; return [-s * Math.sin(r), -s * Math.cos(r)]; };   // wind from `dir` -> u, v toward
function rfMeanDir(hs) {
  let u = 0, v = 0, n = 0;
  for (const h of hs) if (h.wd != null && h.ws != null) { const [a, b] = rfUV(h.wd, h.ws); u += a; v += b; n++; }
  if (!n) return null;
  return { dir: (Math.atan2(-u, -v) * 180 / Math.PI + 360) % 360, speed: Math.hypot(u, v) / n };
}
// McArthur forest fire danger index with a drought factor from recent rain: a rough read of fire weather, not the rating
function rfFfdi(T, rh, v, df) {
  if (T == null || rh == null || v == null) return 0;
  return 2 * Math.exp(-0.45 + 0.987 * Math.log(df) - 0.0345 * rh + 0.0338 * T + 0.0234 * v);
}

// ---------------------------------------------------------------- the hours, with the storm reading per hour
function rfHours(d) {
  const H = d.hourly, n = H.time.length, g = (k, i) => (H[k] && H[k][i] != null && H[k][i] === H[k][i] ? H[k][i] : null);
  const out = [];
  for (let i = 0; i < n; i++) {
    const T = g("temperature_2m", i), Td = g("dew_point_2m", i), ws = g("wind_speed_10m", i), wd = g("wind_direction_10m", i);
    const h = { i, t: H.time[i], temp: T, app: g("apparent_temperature", i), dew: Td, rh: g("relative_humidity_2m", i) ?? rfRh(T, Td),
      pop: g("precipitation_probability", i), mm: g("precipitation", i) ?? 0, ws, wg: g("wind_gusts_10m", i), wd,
      cape: g("cape", i), li: g("lifted_index", i), cloud: g("cloud_cover", i), code: g("weather_code", i), vis: g("visibility", i),
      fzl: g("freezing_level_height", i), uv: g("uv_index", i) };
    const cin = g("convective_inhibition", i);
    h.cin = cin == null ? null : -Math.abs(cin);
    h.lcl = T != null && Td != null ? Math.max(0, 125 * (T - Td)) : null;
    const s8 = g("wind_speed_850hPa", i), d8 = g("wind_direction_850hPa", i), s5 = g("wind_speed_500hPa", i), d5 = g("wind_direction_500hPa", i);
    if (s8 != null && d8 != null) [h.u850, h.v850] = rfUV(d8, s8);
    if (s5 != null && d5 != null && ws != null && wd != null) {
      const [u5, v5] = rfUV(d5, s5), [u0, v0] = rfUV(wd, ws);
      h.shear = Math.hypot(u5 - u0, v5 - v0) / 1.852;                 // 0 to ~5.5 km, in knots like the briefing's 0–6 km shear
      if (h.u850 != null) { h.su = (u5 + h.u850) / 2; h.sv = (v5 + h.v850) / 2; }
    }
    h.ffdi = 0;
    out.push(h);
  }
  // rain "this hour or either side", as the briefing does (storms are hit and miss in a model)
  for (let i = 0; i < n; i++) {
    const o = out[i];
    o.rain = Math.max(out[i - 1]?.mm ?? 0, o.mm, out[i + 1]?.mm ?? 0);
    o.tier = o.cape != null && typeof brTier === "function" ? brTier(o) : 0;
  }
  // fire weather, with a drought factor from the last two days' rain (observed before now, forecast after)
  for (let i = 0; i < n; i++) {
    const o = out[i];
    if (o.temp == null || o.temp < 25) continue;
    let r = 0;
    for (let k = Math.max(0, i - 48); k <= i; k++) r += out[k].mm;
    if (i < 48) r += (d.rain_past_48h ?? 0) * (48 - i) / 48;
    o.ffdi = rfFfdi(o.temp, o.rh, o.ws, Math.max(2, Math.min(10, 10 - 0.8 * r)));
  }
  return out;
}

// the chase briefing's grids, only when they are already loaded (never fetched just for this)
function rfGridTier(lat, lon, dayOffset) {
  try {
    if (typeof brDay !== "function" || !S.radar || !S.fc || !S.fc.cache) return null;
    const m = brModel(), a = S.fc.cache.get(fcCacheKey("svr", m)), b = S.fc.cache.get(fcCacheKey("sfc", m));
    if (!a || !a.data || !b || !b.data) return null;
    const day = brDay(dayOffset);
    if (!day) return null;
    const [x, y] = latLonToKm(lat, lon), i = Math.round((x + day.half) / day.step), j = Math.round((day.half - y) / day.step);
    if (i < 0 || j < 0 || i >= day.n || j >= day.n) return null;
    return day.pts[j * day.n + i];
  } catch { return null; }
}

// ---------------------------------------------------------------- one period, in words
const RF_SKY_DAY = ["Sunny", "Mostly sunny", "Partly cloudy", "Mostly cloudy", "Cloudy"];
const RF_SKY_NIGHT = ["Clear", "Mostly clear", "Partly cloudy", "Mostly cloudy", "Cloudy"];
function rfSky(hs, night) {
  const c = hs.map(h => h.cloud).filter(v => v != null);
  if (!c.length) return null;
  const m = c.reduce((a, b) => a + b, 0) / c.length;
  return (night ? RF_SKY_NIGHT : RF_SKY_DAY)[m < 20 ? 0 : m < 40 ? 1 : m < 70 ? 2 : m < 88 ? 3 : 4];
}
const rfChance = p => (p < 30 ? "a slight chance of" : p < 60 ? "a medium chance of" : p < 85 ? "a high chance of" : "a very high chance of");
function rfPrecipKind(hs, storms) {
  let sh = 0, rn = 0, dz = 0;
  for (const h of hs) { const c = h.code; if (c >= 80 && c <= 82) sh++; else if (c >= 61 && c <= 65) rn++; else if (c >= 51 && c <= 57) dz++; }
  if (storms) return "showers";
  if (rn > sh && rn >= dz) return "rain";
  if (dz > sh && dz > rn) return "drizzle";
  return "showers";
}
const rfMax = (hs, k) => hs.reduce((b, h) => (h[k] != null && (!b || h[k] > b[k]) ? h : b), null);
const rfMin = (hs, k) => hs.reduce((b, h) => (h[k] != null && (!b || h[k] < b[k]) ? h : b), null);

function rfWind(hs) {
  const sp = hs.map(h => h.ws).filter(v => v != null).sort((a, b) => a - b);
  if (!sp.length) return null;
  const q = f => sp[Math.min(sp.length - 1, Math.floor(f * sp.length))];
  if (q(0.9) < 12) return "Light winds.";
  const third = Math.max(1, Math.floor(hs.length / 3));
  const a = rfMeanDir(hs.slice(0, third)), b = rfMeanDir(hs.slice(-third)), all = rfMeanDir(hs);
  const lo = Math.max(5, rfR(q(0.25), 5)), hi = Math.max(lo + 5, rfR(q(0.9), 5));
  const words = d => RF_DIR[compass(d)];
  if (a && b && a.speed >= 8 && b.speed >= 8 && rfAng(a.dir, b.dir) >= 67.5) {
    const turn = hs.find((h, k) => k >= third / 2 && h.wd != null && rfAng(h.wd, b.dir) < 45);
    return `Winds ${words(a.dir)} ${lo} to ${hi} km/h, turning ${words(b.dir)}${turn ? ` ${rfPart(turn.t)}` : " later"}.`;
  }
  return `Winds ${all ? words(all.dir) : ""} ${lo} to ${hi} km/h.`.replace("Winds  ", "Winds ");
}
// a sharp wind change: the temperature falls 4° or more within two hours as the wind swings round
function rfChange(hs) {
  for (let k = 0; k + 2 < hs.length; k++) {
    const a = hs[k], b = hs[k + 2];
    if (a.temp == null || b.temp == null || a.wd == null || b.wd == null) continue;
    if (a.temp - b.temp >= 4 && rfAng(a.wd, b.wd) >= 60 && (b.ws ?? 0) >= 15) {
      const after = hs.slice(k + 2, k + 6).reduce((m, h) => (h.temp != null && h.temp < m ? h.temp : m), b.temp);
      return { t: hs[k + 1].t, from: a.temp, to: after, dir: RF_DIR[compass(b.wd)] };
    }
  }
  return null;
}

function rfStorm(hs, grid) {
  const worst = hs.reduce((b, h) => (!b || h.tier > b.tier || (h.tier === b.tier && (h.cape ?? 0) > (b.cape ?? 0)) ? h : b), null);
  let tier = worst ? worst.tier : 0, src = worst;
  if (grid && grid.tier > tier) { tier = grid.tier; src = { ...worst, ...grid }; }
  const first = hs.find(h => h.tier >= 1);
  return { tier, src, first: first ? first.t : grid && grid.first ? grid.first : null };
}
function rfStormWhy(o) {
  const bits = [], c = o.cape ?? 0, sh = o.shear, n = v => rfR(v, 100).toLocaleString("en-AU");
  if (c >= 100) bits.push(`The air is ${c >= 2500 ? "extremely" : c >= 1500 ? "very" : c >= 700 ? "quite" : "a little"} unstable (CAPE up to ${n(c)} J/kg).`);
  if (sh != null) bits.push(sh >= 40 ? `Strong winds aloft (${Math.round(sh)} kt of shear) can organise storms into long-lived, rotating ones.`
    : sh >= 25 ? `There's enough change in the wind with height (${Math.round(sh)} kt of shear) to organise storms.`
    : `Winds aloft are weak (${Math.round(sh)} kt of shear), so storms pulse up and rain out.`);
  if (o.cin != null && o.cin < -75) bits.push(`A cap (CIN ${Math.round(o.cin)} J/kg) holds storms back until something breaks it.`);
  if (o.lcl != null && o.lcl >= 2200 && c >= 300) bits.push(`Cloud bases are high (${n(o.lcl)} m) with dry air below, good for downbursts and dust.`);
  return bits.length ? `Why: ${bits.join(" ")}` : "";
}

// one period: { title, when: "day" | "night", hs, dayIso } -> html pieces and tags
function rfPeriod(P, d, ctx) {
  const hs = P.hs, night = P.when === "night", L = [], tags = [];
  if (!hs.length) return null;
  const grid = P.gridDay != null ? rfGridTier(d.lat, d.lon, P.gridDay) : null;
  const st = rfStorm(night ? hs : hs, grid && !night ? grid : null);
  const pop = rfMax(hs, "pop"), popV = pop ? pop.pop : 0;
  // sky and rain
  const sky = rfSky(hs, night);
  let rain = "";
  if (popV >= 15 || st.tier >= 1) {
    const kind = rfPrecipKind(hs, st.tier >= 1);
    rain = `${rfCap(rfChance(Math.max(popV, st.tier >= 2 ? 50 : 20)))} ${kind}${pop && hs.length > 4 ? `, most likely ${rfPart(pop.t)}` : ""}.`;
  }
  const wetSky = popV >= 50 || st.tier >= 2 ? { Sunny: "Partly cloudy", "Mostly sunny": "Partly cloudy", Clear: "Partly cloudy", "Mostly clear": "Partly cloudy" }[sky] || sky : sky;
  L.push(`${wetSky ? `${wetSky}. ` : ""}${rain}`.trim());
  // storms: how likely, what they could do, which way they would go, and why
  const o = st.src;
  if (st.tier >= 1 && o) {
    const hz = typeof brHazards === "function" ? brHazards(o) : [];
    const lead = TIER[st.tier] + (st.first && st.first !== hs[0].t ? ` from about ${rfClock(st.first)}` : o.t ? ` ${rfPart(o.t)}` : "");
    let s = `<b>${lead}</b>`;
    if (hz.length) s += st.tier >= 3 ? `, with ${brList(hz)}` : `. Any storm could bring ${brList(hz)}`;
    s += ".";
    if (!night && (o.lcl ?? 0) >= 2000 && popV < 50) s += " Storms would be high-based with little rain: dry lightning could start fires.";
    if (o.su != null) { const mv = brMove(o); if (mv && mv.kmh >= 5) s += ` Storms would move toward the ${RF_PT[mv.dir] || mv.dir} at about ${rfR(mv.kmh, 5)} km/h.`; }
    L.push(s);
    const why = rfStormWhy(o);
    if (why) L.push(`<span class="rf-why">${why}</span>`);
    tags.push({ k: "storm", lvl: st.tier, text: TIER_SHORT[st.tier], col: TIER_COL[st.tier], hz });
  } else if (!night) {
    const big = rfMax(hs, "cape");
    if (big && big.cape >= 1000) {
      const capped = big.cin != null && big.cin <= -100;
      L.push(`<span class="rf-why">The air will be unstable (CAPE up to ${rfR(big.cape, 100).toLocaleString("en-AU")} J/kg)${capped
        ? ` but capped (CIN ${Math.round(big.cin)} J/kg): storms are unlikely, though one that breaks through could be strong.`
        : ", but the model doesn't trigger storms here: worth watching the radar in case something does."}</span>`);
    }
  }
  // temperatures
  const tx = rfMax(hs, "temp"), tn = rfMin(hs, "temp"), ap = rfMax(hs, "app");
  if (!night && tx) {
    let s = `${P.partial ? "Up to" : "Top of"} ${Math.round(tx.temp)}°`;
    if (ap && (ap.app - tx.temp >= 3 || ap.app >= 40)) s += `, feeling like ${Math.round(ap.app)}°`;
    if (tx.temp >= 40 || (ap && ap.app >= 46)) { s += ". <b>Extreme heat</b>: dangerous for anyone working or exercising outside, keep out of the sun in the middle of the day and check on older people"; tags.push({ k: "heat", lvl: 3, text: `${Math.round(tx.temp)}°`, col: "#e0261f" }); }
    else if (tx.temp >= 35) { s += ". Hot: take it easy in the middle of the day"; tags.push({ k: "heat", lvl: 2, text: `${Math.round(tx.temp)}°`, col: "#f2a93b" }); }
    else if (ap && ap.app >= 38) { s += ". Hot and humid: drink plenty and take breaks in the shade"; tags.push({ k: "heat", lvl: 2, text: `feels ${Math.round(ap.app)}°`, col: "#f2a93b" }); }
    L.push(s + ".");
  }
  if (night && tn) {
    let s = `Down to ${Math.round(tn.temp)}°`;
    if (tn.temp >= 25) { s += ": a hot night that won't give much relief"; tags.push({ k: "heat", lvl: 2, text: `${Math.round(tn.temp)}° night`, col: "#f2a93b" }); }
    else if (tn.temp >= 21 && (tn.dew ?? 0) >= 17) s += ", a warm and sticky night";
    else if (tn.temp <= 5) s += ", a cold night";
    const frost = hs.find(h => h.temp != null && h.temp <= 2 && (h.ws ?? 0) < 10 && (h.cloud ?? 100) < 40);
    if (frost) { s += `. <b>Frost ${frost.temp <= -1 ? "likely, could be heavy" : "possible"}</b> ${rfPart(frost.t)}`; tags.push({ k: "frost", lvl: 1, text: "Frost", col: "#79d3e6" }); }
    L.push(s + ".");
  }
  // wind, gusts and changes
  const w = rfWind(hs);
  const g = rfMax(hs, "wg"), ch = rfChange(hs);
  let ws = w || "";
  if (g && g.wg >= 50) ws += ` Gusts to ${rfR(g.wg, 5)} km/h ${rfPart(g.t)}.`;
  if (ch) ws += ` <b>A gusty ${ch.dir} change</b> around ${rfClock(ch.t)}: the temperature drops from ${Math.round(ch.from)}° to ${Math.round(ch.to)}°.`;
  if (ws) L.push(ws.trim());
  if (g && g.wg >= 90) tags.push({ k: "wind", lvl: 3, text: `Gusts ${rfR(g.wg, 5)}`, col: "#e0261f" });
  else if (g && g.wg >= 60) tags.push({ k: "wind", lvl: 2, text: `Gusts ${rfR(g.wg, 5)}`, col: "#f2a93b" });
  // heavy rain
  const sum = hs.reduce((a, h) => a + h.mm, 0), rr = !night && P.dayIso && d.rain_range ? d.rain_range[P.dayIso] : null;
  const wet = Math.max(sum, rr ? rr.high : 0), burst = rfMax(hs, "mm");
  if (wet >= 40 || (burst && burst.mm >= 20)) {
    L.push(`<b>Heavy rain</b> could lead to flash flooding${burst && burst.mm >= 15 ? ` (bursts of ${Math.round(burst.mm)} mm in an hour ${rfPart(burst.t)})` : ""}.`);
    tags.push({ k: "rain", lvl: 3, text: `${Math.round(wet)} mm`, col: "#3a8ee0" });
  } else if (wet >= 15) tags.push({ k: "rain", lvl: 2, text: `${Math.round(wet)} mm`, col: "#79d3e6" });
  // fire weather (daytime), dust, fog
  if (!night) {
    const f = rfMax(hs, "ffdi");
    if (f && f.ffdi >= 50) { L.push(`<b>Dangerous fire weather</b> ${rfPart(f.t)}: hot, dry and windy (${Math.round(f.temp)}°, humidity ${Math.round(f.rh)}%). A fire would start easily and spread fast. Check the official Fire Danger Rating and any Total Fire Ban.`); tags.push({ k: "fire", lvl: 3, text: "Dangerous", col: "#e0261f" }); }
    else if (f && f.ffdi >= 25) { L.push(`Elevated fire weather ${rfPart(f.t)}: dry and breezy (humidity ${Math.round(f.rh)}%). Check the Fire Danger Rating before burning off or using machinery.`); tags.push({ k: "fire", lvl: 2, text: "Elevated", col: "#f2a93b" }); }
    const dusty = hs.find(h => (h.wg ?? 0) >= 50 && (h.rh ?? 100) < 25) ;
    if (dusty && (d.rain_past_48h ?? 0) + sum < 2) { L.push(`Raised dust possible in the gusty winds ${rfPart(dusty.t)}.`); tags.push({ k: "dust", lvl: 1, text: "Dust", col: "#c9a36b" }); }
  }
  const fog = hs.find(h => { const hr = rfH(h.t); return hr >= 2 && hr <= 9 && ((h.vis != null && h.vis < 1000) || (h.temp != null && h.dew != null && h.temp - h.dew <= 1 && (h.ws ?? 99) < 8 && (h.cloud ?? 0) < 70)); });
  if (fog) { L.push(`Fog possible ${rfPart(fog.t)}${fog.vis != null && fog.vis < 1000 ? `, down to ${fog.vis < 200 ? "under 200 m" : `${rfR(fog.vis, 100)} m`} visibility` : ""}.`); tags.push({ k: "fog", lvl: 1, text: "Fog", col: "#9aa7ab" }); }
  // the facts strip
  const facts = [];
  if (!night && tx) facts.push(`<span>🌡 ${tn ? `${Math.round(tn.temp)}–` : ""}${Math.round(tx.temp)}°</span>`);
  if (night && tn) facts.push(`<span>🌡 ${Math.round(tn.temp)}°</span>`);
  if (rr && !night) facts.push(`<span title="ECMWF ensemble: chance of any rain, and the likely range">💧 ${rr.chance < 15 ? "no rain" : `${rr.chance}%, ${rr.low < 1 ? `up to ${Math.max(1, Math.round(rr.high))}` : `${Math.round(rr.low)}–${Math.max(1, Math.round(rr.high))}`} mm`}</span>`);
  else if (popV >= 15) facts.push(`<span>💧 ${Math.round(popV)}%${sum >= 1 ? `, ~${Math.round(sum)} mm` : ""}</span>`);
  if (g) facts.push(`<span>💨 gusts ${rfR(g.wg, 5)}</span>`);
  const uv = !night ? rfMax(hs, "uv") : null;
  if (uv && uv.uv >= 3) facts.push(`<span>☀ UV ${Math.round(uv.uv)}${uv.uv >= 11 ? " extreme" : uv.uv >= 8 ? " very high" : uv.uv >= 6 ? " high" : ""}</span>`);
  return { title: P.title, lines: L.filter(Boolean), tags, facts, tier: st.tier, hz: tags.find(t => t.k === "storm")?.hz || [], night, tx, tn, st, pop: popV, sky: wetSky, ch };
}

// ---------------------------------------------------------------- the whole forecast
const RF_TIER_LINE = ["", "storms possible", "storms likely", "severe storms possible", "severe storms likely", "dangerous storms possible"];
const rfShortHz = x => x.replace(/ \(.*\)/, "").replace(" that may lead to flash flooding", "").replace("a tornado is possible", "a tornado");
const rfWhenWord = title => (/^Tomorrow night/.test(title) ? "tomorrow night" : /^Tomorrow/.test(title) ? "tomorrow" : /^This afternoon|^Today/.test(title) ? "today" : title.toLowerCase());
function rfBuild(d) {
  rfFmts();
  const hrs = rfHours(d), now = Date.now() / 1000, todayIso = rfIso(now);
  const dayIsos = d.daily.time.map(rfDailyIso), off0 = dayIsos.indexOf(todayIso);
  const offOf = t => dayIsos.indexOf(rfIso(t)) - off0;
  // split the coming hours into day (6 am–6 pm) and night (6 pm–6 am) parts
  const parts = new Map();
  for (const h of hrs) {
    if (h.t < now - 3600) continue;
    const hr = rfH(h.t), off = offOf(h.t);
    const key = hr >= 6 && hr < 18 ? `${off}d` : hr >= 18 ? `${off}n` : `${off - 1}n`;
    if (!parts.has(key)) parts.set(key, []);
    parts.get(key).push(h);
  }
  const h0 = rfH(now), out = [];
  const tomorrow = hrs.find(h => offOf(h.t) === 1);
  const titles = {
    "-1n": "Tonight", "0d": h0 < 12 ? "Today" : "This afternoon", "0n": "Tonight",
    "1d": `Tomorrow${tomorrow ? `, ${rfDayName(tomorrow.t)}` : ""}`, "1n": "Tomorrow night",
  };
  for (const key of ["-1n", "0d", "0n", "1d", "1n"]) {
    const hs = parts.get(key);
    if (!hs || hs.length < 2) continue;
    const off = parseInt(key, 10), night = key.endsWith("n");
    const P = rfPeriod({ title: titles[key], when: night ? "night" : "day", hs, partial: key === "0d" && h0 >= 9,
      dayIso: !night ? dayIsos[off0 + off] : null, gridDay: !night && off >= 0 && off <= 2 ? off : null }, d);
    if (P) out.push(P);
  }
  // the days after, in a line each
  const days = [];
  for (let off = 2; off < dayIsos.length - off0; off++) {
    const iso = dayIsos[off0 + off], hs = hrs.filter(h => rfIso(h.t) === iso);
    if (hs.length < 12) continue;
    const day = hs.filter(h => rfH(h.t) >= 6 && rfH(h.t) < 21);
    const P = rfPeriod({ title: rfDayName(hs[0].t), when: "day", hs: day, dayIso: iso, gridDay: off <= 2 ? off : null }, d);
    const i = off0 + off, D = d.daily;
    const bits = [P.sky || ""];
    if (P.tier >= 1) bits.push(`${RF_TIER_LINE[P.tier]}${P.hz.length ? ` (${brList(P.hz.map(rfShortHz))})` : ""}`);
    else if (P.pop >= 15) bits.push(`${rfChance(P.pop).replace("a ", "")} ${rfPrecipKind(day, false)}`);
    if (P.ch) bits.push(`${P.ch.dir} change`);
    for (const t of P.tags) if (t.lvl >= 3 && t.k !== "storm") bits.push({ heat: "extreme heat", fire: "dangerous fire weather", wind: "damaging gusts", rain: "heavy rain" }[t.k]);
    days.push({ name: P.title, lo: D.temperature_2m_min[i], hi: D.temperature_2m_max[i], text: bits.filter(Boolean).join(", "), tags: P.tags,
      rain: d.rain_range && d.rain_range[iso], gust: D.wind_gusts_10m_max[i] });
  }
  // what the week could do: the worst of each kind and the day it comes
  const week = new Map();
  const note = (tag, when) => { const cur = week.get(tag.k); if (!cur || tag.lvl > cur.lvl) week.set(tag.k, { ...tag, when }); };
  for (const P of out) for (const t of P.tags) note(t, rfWhenWord(P.title));
  for (const D of days) for (const t of D.tags) note(t, D.name.slice(0, 3));
  // the big changes in the week
  const trend = [], D = d.daily, idx = [...dayIsos.keys()].filter(i => i >= off0);
  for (let k = 0; k + 1 < idx.length; k++) {
    const a = idx[k], b = idx[k + 1], ta = D.temperature_2m_max[a], tb = D.temperature_2m_max[b];
    if (ta == null || tb == null) continue;
    const nm = i => (i === off0 ? "today" : i === off0 + 1 ? "tomorrow" : RF.long.format(new Date(D.time[i] * 1000 + 12 * 3600e3)));
    if (ta - tb >= 6) trend.push(`A cool change ${nm(a) === "today" ? "comes through today or tonight" : `on ${nm(b) === "tomorrow" ? "tomorrow" : nm(b)}`}: ${Math.round(ta)}° ${nm(a)}, ${Math.round(tb)}° ${nm(b)}.`);
    if (tb - ta >= 6) trend.push(`Heating up: ${Math.round(ta)}° ${nm(a)} to ${Math.round(tb)}° ${nm(b)}.`);
  }
  let run = 0, runStart = null;
  for (const i of idx) {
    if ((D.temperature_2m_max[i] ?? 0) >= 35) { if (!run) runStart = i; run++; } else { if (run >= 3) break; run = 0; }
  }
  if (run >= 3) {
    const warmNights = idx.filter(i => i >= runStart && i < runStart + run).every(i => (D.temperature_2m_min[i] ?? 0) >= 22);
    trend.push(`${run} days in a row of 35° or more from ${runStart === off0 ? "today" : RF.long.format(new Date(D.time[runStart] * 1000 + 12 * 3600e3))}${warmNights ? ", with warm nights that give little relief" : ""}. The Bureau's heatwave service says whether that counts as a heatwave where you are.`);
  }
  // the headline: the worst thing in the next two days, else how the first period looks
  let head = null;
  const near = out.slice(0, 3);
  const worstStorm = near.reduce((b, P) => (P.tier > (b ? b.tier : 0) ? P : b), null);
  if (worstStorm && worstStorm.tier >= 3) head = `${TIER[worstStorm.tier]} ${rfWhenWord(worstStorm.title).replace(/^today$/, worstStorm.title.toLowerCase())}${worstStorm.hz.length ? `: ${brList(worstStorm.hz.map(rfShortHz))}` : ""}`;
  if (!head) {
    const hot = near.flatMap(P => P.tags.filter(t => t.lvl >= 3).map(t => ({ ...t, P })))[0];
    if (hot) head = { heat: "Extreme heat", wind: "Damaging winds", rain: "Heavy rain", fire: "Dangerous fire weather" }[hot.k] + ` ${rfWhenWord(hot.P.title).replace(/^today$/, hot.P.title.toLowerCase())}` + (hot.k === "heat" ? `: ${hot.text}` : hot.k === "wind" ? `: ${hot.text.toLowerCase()} km/h` : "");
  }
  if (!head && worstStorm && worstStorm.tier >= 1) head = `${TIER[worstStorm.tier]} ${rfWhenWord(worstStorm.title).replace(/^today$/, worstStorm.title.toLowerCase())}`;
  if (!head && out[0]) {
    const P = out[0];
    head = `${P.sky || "Fine"}${P.pop >= 30 ? `, ${rfChance(P.pop).replace("a ", "")} rain` : ""}${P.tx ? `, ${Math.round(P.tx.temp)}°` : P.tn ? `, down to ${Math.round(P.tn.temp)}°` : ""} ${rfWhenWord(P.title).replace(/^today$/, P.title.toLowerCase())}`;
  }
  return { periods: out, days, week: [...week.values()].sort((a, b) => b.lvl - a.lvl), trend, head };
}

// ---------------------------------------------------------------- where, loading and the panel
function rfPoint() {
  const w = S.settings.rfWhere || "fc";
  // where you are, to about 10 km, so driving around doesn't fetch a new forecast every minute
  if (w === "me" && S.me && Date.now() - S.me.t < 15 * 60e3) return { lat: +S.me.lat.toFixed(1), lon: +S.me.lon.toFixed(1), name: typeof brPlace === "function" ? brPlace(S.me.lat, S.me.lon) : "where you are", where: "me" };
  if (w === "target" && S.settings.brTarget) { const T = S.settings.brTarget; return { lat: +T.lat.toFixed(3), lon: +T.lon.toFixed(3), name: brPlace(T.lat, T.lon), where: "target" }; }
  if (S.fcPoint) return { lat: S.fcPoint.lat, lon: S.fcPoint.lon, name: S.fcPoint.id ? S.fcPoint.name : brPlace(S.fcPoint.lat, S.fcPoint.lon), where: "fc" };
  return { lat: S.cfg.home.lat, lon: S.cfg.home.lon, name: S.cfg.home.name, where: "home" };
}
async function rfLoad(force = false) {
  if (!S.cfg || !S.settings.rhfc) return;
  const p = rfPoint(), key = `${p.lat},${p.lon}`;
  if (!force && RF.key === key && RF.data && Date.now() - RF.at < 20 * 60e3) { rfRender(); return; }
  if (RF.loading === key) return;
  RF.loading = key;
  if (RF.key !== key) { RF.data = null; RF.alerts = []; RF.key = key; rfRender(); }
  const q = `?lat=${p.lat}&lon=${p.lon}`;
  // warnings in force there arrive on their own (they can be slow when the Bureau is), the forecast doesn't wait
  fetch(`/api/alerts${q}&scope=near`).then(r => (r.ok ? r.json() : null)).catch(() => null).then(al => {
    if (RF.key !== key || !al || !al.alerts) return;
    RF.alerts = al.alerts.filter(a => a.near && a.severity >= 1 && !["LTG", "RAIN"].includes(a.type));
    RF.sig = null; rfRender();
  });
  const d = await fetch(`/api/rhforecast${q}`).then(r => (r.ok ? r.json() : r.status)).catch(() => null);
  RF.loading = false;
  if (RF.key !== key) return;                     // the place changed while this was loading
  if (d && typeof d === "object") RF.data = d;    // a failed refresh keeps the last good forecast
  RF.err = d === 429 ? "Open-Meteo's free limit was hit; the forecast comes back within the hour." : "The forecast isn't available right now.";
  RF.at = Date.now();
  RF.sig = null;
  rfRender();
}
function rfRender() {
  const panel = $("rfPanel");
  if (!panel) return;
  panel.hidden = !S.settings.rhfc;
  $("rfChip")?.setAttribute("aria-pressed", String(!!S.settings.rhfc));
  if (!S.settings.rhfc || !S.cfg) return;
  const p = rfPoint(), body = $("rfBody");
  $("rfName").textContent = p.name;
  const sel = $("rfWhere");
  sel.innerHTML = `<option value="fc">${esc(S.fcPoint ? "Forecast spot" : "Home")}</option><option value="me">Where I am</option>${S.settings.brTarget ? `<option value="target">Chase target</option>` : ""}`;
  sel.value = p.where === "home" ? "fc" : p.where;
  if (!RF.data) { body.innerHTML = `<p class="dim">${RF.loading ? "Writing the forecast…" : esc(RF.err || "Writing the forecast…")}</p>`; return; }
  const sig = `${RF.key}|${RF.at}|${Math.floor(Date.now() / 1800e3)}|${S.fc && S.fc.cache ? S.fc.cache.size : 0}`;
  if (sig === RF.sig) return;
  RF.sig = sig;
  let F;
  try { F = rfBuild(RF.data); } catch (e) { console.error(e); body.innerHTML = `<p class="dim">Couldn't write the forecast: ${esc(e.message)}</p>`; return; }
  RF.built = F;
  const ICON = { storm: "⛈", heat: "🌡", wind: "💨", rain: "🌧", fire: "🔥", fog: "🌫", frost: "❄", dust: "🌪" };
  const NAME = { storm: "Storms", heat: "Heat", wind: "Wind", rain: "Rain", fire: "Fire weather", fog: "Fog", frost: "Frost", dust: "Dust" };
  const html = [];
  html.push(`<div class="rf-head">${esc(rfCap(F.head || ""))}</div>`);
  if (RF.alerts.length) html.push(`<div class="rf-alerts">${RF.alerts.slice(0, 4).map(a => `<div>⚠ ${esc(a.title)}</div>`).join("")}</div>`);
  html.push(`<div class="rf-week"><span class="rf-lab">Next 7 days could bring</span>${F.week.length
    ? F.week.map(t => `<span class="rf-tag" style="--c:${t.col}" title="${esc(NAME[t.k])}${t.hz && t.hz.length ? `: ${esc(brList(t.hz))}` : ""}">${ICON[t.k]} ${esc(t.k === "storm" ? t.text : `${NAME[t.k]}${t.k === "fog" || t.k === "frost" || t.k === "dust" ? "" : ` · ${t.text}`}`)} <i>${esc(t.when)}</i></span>`).join("")
    : `<span class="rf-tag" style="--c:#2e8b4a">Nothing dangerous</span>`}</div>`);
  for (const P of F.periods) {
    html.push(`<div class="rf-per${P.tier >= 3 ? " rf-sev" : ""}"${P.tier ? ` style="--tier:${TIER_COL[P.tier]}"` : ""}><div class="rf-per-head"><b>${esc(P.title)}</b><span class="rf-facts">${P.facts.join("")}</span></div>`
      + P.lines.map(l => `<p>${l}</p>`).join("") + `</div>`);
  }
  if (F.trend.length) html.push(`<div class="rf-trend">${F.trend.map(t => `<p>📈 ${esc(t)}</p>`).join("").replace(/📈 A cool/g, "📉 A cool")}</div>`);
  if (F.days.length) html.push(`<div class="rf-days">${F.days.map(D => `<span class="d">${esc(D.name.slice(0, 3))}</span><span class="desc">${esc(rfCap(D.text || "–"))}${D.gust >= 50 ? `, gusts ${rfR(D.gust, 5)}` : ""}</span>`
    + `<span class="mm">${fmt(D.lo, 0)}° / <b>${fmt(D.hi, 0)}°</b></span><span class="rain">${D.rain ? (D.rain.chance < 15 ? "dry" : `${D.rain.chance}%`) : ""}</span>`).join("")}</div>`);
  html.push(`<p class="dim small">Radarhound's reading of Open-Meteo's best model for ${esc(p.name)} (${p.lat.toFixed(2)}, ${p.lon.toFixed(2)}), with rain amounts from the ECMWF ensemble`
    + `${RF.data.extras ? "" : " (the extra fields didn't load, so fog, the cap and shear are missing)"}. Not a Bureau forecast: check the Bureau's forecast and warnings when it matters.</p>`);
  body.innerHTML = html.join("");
}
// the forecast read aloud: the headline, what's in force and the first two periods
function rfSpeakText() {
  const F = RF.built;
  if (!F) return "";
  const strip = s => s.replace(/<[^>]+>/g, "").replace(/°/g, " degrees").replace(/km\/h/g, "kilometres an hour").replace(/J\/kg/g, "").replace(/(\d) mm/g, "$1 millimetres");
  const parts = [rfCap(F.head) + "."];
  if (RF.alerts.length) parts.push("In force: " + brList(RF.alerts.slice(0, 3).map(a => a.title)) + ".");
  for (const P of F.periods.slice(0, 2)) parts.push(`${P.title}: ${P.lines.filter(l => !l.includes("rf-why")).join(" ")}`);
  return strip(parts.join(" "));
}
function setRhfc(on) {
  S.settings.rhfc = !!on; save();
  rfRender(); rfLoad();
  if (on) $("rfPanel").scrollIntoView({ behavior: "smooth", block: "start" });
}

function setupRhfc() {
  if (S.settings.rhfc == null) S.settings.rhfc = true;
  $("rfChip").onclick = () => setRhfc(!S.settings.rhfc);
  $("rfClose").onclick = () => setRhfc(false);
  $("rfWhere").onchange = e => {
    S.settings.rfWhere = e.target.value; save();
    if (e.target.value === "me" && !(S.me && Date.now() - S.me.t < 15 * 60e3)) { toast("Turn on ◎ Me to use where you are."); $("meChip")?.click(); }
    rfLoad();
  };
  $("rfSpeak").onclick = async () => {
    const t = rfSpeakText();
    if (!t) return;
    unlockAudio();
    const was = S.settings.alertVoice; S.settings.alertVoice = true;
    try { await speak(t); } finally { S.settings.alertVoice = was; }
  };
  // follow the forecast charts' place (home, a spot or a pin)
  const _rfLoadForecast = loadForecast;
  loadForecast = async function (...a) { const r = await _rfLoadForecast(...a); rfLoad(); return r; };
  const kick = setInterval(() => { if (S.cfg) { clearInterval(kick); rfLoad(); } }, 500);
  setInterval(() => rfLoad(), 30 * 60e3);
  setInterval(() => { if (S.settings.rhfc) rfLoad(); }, 60e3);     // follows you when you move, and picks up the briefing's grids once they arrive
}
setupRhfc();
