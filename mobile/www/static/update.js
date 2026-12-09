// "A new version is out": the server checks GitHub every 6 hours (/api/version); in phone mode the app
// checks GitHub itself (phone-server.js answers /api/version). Shows:
//  - the server is behind GitHub: a banner with what's new and the command to update it
//  - this phone's app is older than the one available: a banner with a Download button
// "Later" hides a banner for 3 days; it comes back until the update is done, so nobody drifts far behind.
(function () {
  const PHONE_MODE = typeof WXP !== "undefined";
  const IN_APP = /radarhound-app/.test(navigator.userAgent);
  const plug = () => (window.Capacitor && Capacitor.Plugins && Capacitor.Plugins.WxAlerts) || null;
  const ver = v => String(v || "0").split("-")[0].split(".").map(n => parseInt(n, 10) || 0);
  const newer = (a, b) => { const x = ver(a), y = ver(b); for (let i = 0; i < Math.max(x.length, y.length); i++) { if ((x[i] || 0) !== (y[i] || 0)) return (x[i] || 0) > (y[i] || 0); } return false; };
  const escH = s => String(s == null ? "" : s).replace(/[&<>"]/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));
  const later = (k) => { try { return +localStorage.getItem("radarhound.updLater." + k) > Date.now(); } catch { return false; } };
  const setLater = (k) => { try { localStorage.setItem("radarhound.updLater." + k, String(Date.now() + 3 * 86400e3)); } catch { /* private */ } };

  async function appVersion() {
    const p = plug();
    if (p && p.appInfo) { try { const r = await p.appInfo(); if (r && r.version) return r.version; } catch { /* older app */ } }
    const m = navigator.userAgent.match(/radarhound-app\/([\d.]+)/);
    return m ? m[1] : "2.7.0";        // apps before 2.8.0 send a bare "radarhound-app": they're 2.7.0
  }
  function openOutside(url) {
    const p = plug();
    if (p && p.openExternal) return p.openExternal({ url }).then(() => true).catch(() => false);
    return Promise.resolve(false);
  }

  let bar = null;
  function show(key, html, actions) {
    if (bar) bar.remove();
    bar = document.createElement("div");
    bar.className = "upd-bar"; bar.setAttribute("role", "status");
    bar.innerHTML = `<span class="upd-txt">${html}</span><span class="upd-act"></span>`;
    for (const [label, fn, primary] of actions) {
      const b = document.createElement("button");
      b.type = "button"; b.className = primary ? "upd-go" : "upd-later"; b.textContent = label; b.onclick = fn;
      bar.querySelector(".upd-act").appendChild(b);
    }
    const l = document.createElement("button");
    l.type = "button"; l.className = "upd-later"; l.textContent = "Later";
    l.onclick = () => { setLater(key); bar.remove(); bar = null; };
    bar.querySelector(".upd-act").appendChild(l);
    document.body.appendChild(bar);
  }

  function howTo(info) {
    const L = info.latest || {};
    const tar = "https://github.com/ReverendOzmund/radarhound/archive/refs/heads/main";
    const cmds = info.install === "desktop" ? [["Linux desktop app", "radarhound update"]]
      : info.install === "windows" ? [["Windows app: Start menu, Radarhound, Update Radarhound. Or press Win+R and paste", '"%LOCALAPPDATA%\\Programs\\Radarhound\\Radarhound.exe" --update']] : [
      ["Linux, ZimaOS or a NAS (in the folder with docker-compose.yml)",
        `sudo cp docker-compose.yml /tmp/rh-compose.yml && curl -L ${tar}.tar.gz | sudo tar xz --strip-components=1 && sudo cp /tmp/rh-compose.yml docker-compose.yml && sudo docker compose up -d --build`],
      ["Installed with git clone", "git pull && sudo docker compose up -d --build"],
      ["Windows (PowerShell, in the Radarhound folder)",
        `Invoke-WebRequest ${tar}.zip -OutFile $env:TEMP\\rh.zip; Expand-Archive $env:TEMP\\rh.zip $env:TEMP\\rh-new -Force; robocopy $env:TEMP\\rh-new\\radarhound-main . /E /XF docker-compose.yml; docker compose up -d --build`],
      ["Linux desktop app", "radarhound update"],
      ["Windows app (Win+R)", '"%LOCALAPPDATA%\\Programs\\Radarhound\\Radarhound.exe" --update']];
    const d = document.createElement("div");
    d.className = "help upd-dlg"; d.setAttribute("role", "dialog"); d.setAttribute("aria-modal", "true"); d.setAttribute("aria-label", "Update Radarhound");
    d.innerHTML = `<div class="help-card"><div class="snd-head"><h2>Radarhound ${escH(L.version)}</h2><button class="upd-x" title="Close">×</button></div>
      <p class="dim">This server runs ${escH(info.version)}${L.date ? `. ${escH(L.version)} came out ${escH(L.date)}` : ""}.</p>
      ${(L.notes || []).length ? `<h3>What's new</h3><ul>${L.notes.map(n => `<li>${escH(n)}</li>`).join("")}</ul>` : ""}
      <h3>How to update</h3><p class="dim">On the computer that runs Radarhound. Your settings, radars, history and sightings are kept.</p>
      ${cmds.map(([t, c]) => `<div class="upd-cmd"><small>${escH(t)}</small><pre>${escH(c)}</pre><button type="button" class="tbtn upd-copy">Copy</button></div>`).join("")}
      <p class="dim">Then reload this page. Phones in server mode get the new page straight away; the app itself
      asks to update when there's a new one.</p></div>`;
    const close = () => d.remove();
    d.onclick = e => { if (e.target === d) close(); };
    d.querySelector(".upd-x").onclick = close;
    d.addEventListener("keydown", e => { if (e.key === "Escape") { e.stopPropagation(); close(); } });
    d.querySelectorAll(".upd-copy").forEach(b => b.onclick = async () => {
      const t = b.previousElementSibling.textContent;
      try { await navigator.clipboard.writeText(t); b.textContent = "Copied"; } catch { b.textContent = "Select and copy"; }
      setTimeout(() => { b.textContent = "Copy"; }, 2000);
    });
    document.body.appendChild(d);
    d.querySelector(".upd-x").focus();
  }

  async function check() {
    let info;
    try {
      const r = await fetch("/api/version", { cache: "no-store" });
      if (!r.ok) return;
      info = await r.json();
    } catch { return; }
    // 1) this phone's app is behind the one on offer (the server's copy, or GitHub's in phone mode)
    if (IN_APP) {
      const mine = await appVersion();
      const offer = PHONE_MODE ? (info.latest && info.latest.app) : info.app;
      const url = PHONE_MODE ? info.apk_url : location.origin + "/app/radarhound.apk";
      const fresh = PHONE_MODE ? (info.latest && info.latest.reinstall_below) : info.reinstall_below;
      const reinstall = fresh && newer(fresh, mine);     // signed with a new key: Android won't install over this one
      if (offer && url && newer(offer, mine) && !later("app" + offer)) {
        show("app" + offer, `<b>New Radarhound app ${escH(offer)}</b> <small>(this one is ${escH(mine)}${reinstall ? "; uninstall this one first" : ""})</small>`, [
          ["Download", async () => {
            const page = url.replace(/\/radarhound\.apk$/, "");
            const how = reinstall
              ? `It has a new signing key, so <b>uninstall this app first</b> (hold its icon, App info, Uninstall), then install the download and enter <b>${escH(location.origin)}</b> as the server again. Later updates install over the top.`
              : "It installs over this app and keeps your settings.";
            if (await openOutside(url)) { if (reinstall) toast(how, 20000); return; }
            // apps before 2.8.0 can't open the browser themselves
            toast(`Open <b>${escH(page)}</b> in Chrome on this phone and tap Download for Android. ${how}`, 25000);
          }, true]]);
        return;
      }
    }
    // 2) the server is behind GitHub (not in phone mode: there the app is the whole thing)
    if (!PHONE_MODE && info.update && info.latest && !later("srv" + info.latest.version)) {
      show("srv" + info.latest.version, `<b>Radarhound ${escH(info.latest.version)} is out</b> <small>(this server runs ${escH(info.version)})</small>`,
        [["What's new and how to update", () => howTo(info), true]]);
    }
  }
  setTimeout(check, 4000);
  setInterval(check, 6 * 3600e3);
  window.radarhoundUpdateCheck = check;
})();
