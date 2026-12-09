# Radarhound

**A RadarScope + Windy style weather workstation for Australia that you run yourself.** Live BoM radar
and Doppler, every radar stitched into one map, raw dual-pol volumes, Himawari satellite, live lightning,
Windy-style forecast maps, soundings, a national heat map, tropical cyclone tracking, storm tracking,
supercell and tornado tools, and its own automated NWS-style warnings with spoken alerts. Free data sources, no API keys, one Docker container. Plus an
Android app that connects to your server or runs the whole thing on the phone.

![Radarhound: national view with Himawari true colour, the rain-in-the-next-hour card and model watches](docs/img/satellite.jpg)

> Radarhound is a hobby project. Its own warnings are automated and **unofficial**: always follow the
> Bureau of Meteorology. Weather data belongs to its providers and is for your personal use; see
> [NOTICE.md](NOTICE.md) before running Radarhound anywhere other people can reach it.

Project page: https://reverendozmund.github.io/radarhound/

**Contents:** [Quick start](#quick-start) · [What's new](#whats-new) · [Updating](#updating) ·
[What's in it](#whats-in-it) · [Phone app](#phone-app-and-pc) · [Configure](#configure) ·
[Radarhound forecast](#radarhound-forecast) · [Satellite viewer](#satellite-viewer) · [Chase briefing](#chase-briefing) · [Mobile mesonet](#mobile-mesonet) ·
[Heat map](#heat-map) · [Tropical cyclones](#tropical-cyclones) · [Modes](#modes) ·
[Radarhound warnings](#radarhound-warnings-automated-unofficial) · [Data and terms](NOTICE.md)

## Quick start

You need [Docker](https://docs.docker.com/get-docker/) (Docker Desktop on Windows or macOS).

    git clone https://github.com/ReverendOzmund/radarhound.git
    cd radarhound
    docker compose up -d --build

No git? Download the [zip](https://github.com/ReverendOzmund/radarhound/archive/refs/heads/main.zip),
unzip it, and run `docker compose up -d --build` in the unzipped folder.

Open http://localhost:8686 (or `http://<server-ip>:8686` from another device). The welcome tour asks how
much detail you want (Simple, Storm chaser or Pro) and where home is. To follow your local radars from the
start, set `RADARS` (BoM radar numbers) and `WARNINGS_FEED` (your state) in `docker-compose.yml`; see
[Configure](#configure).

**Already running Radarhound?** See [Updating](#updating) for Windows and Linux.

| | |
|---|---|
| ![Radar picker: your radars, nearest first, then by state](docs/img/radar-picker.jpg) | ![Phone app start screen](docs/img/app-start.jpg) |
| The radar picker: search, pin your radars (★), nearest first | The Android app: your server, or no server at all |

## What's new

**9 December 2026 (2.8.1): Windows app, edit sightings**
- 🪟 **Windows app:** RadarhoundSetup.exe installs Radarhound on Windows 10 and 11 with no Docker: Start
  menu and desktop icons, its own window, the server starting at sign-in, and Update/Uninstall in the
  Start menu. [More](#windows-app)
- ✏️ **Edit sightings:** change the type, hail size or note, and add or remove photos.
- Android app 2.8.1 (sighting editing in phone mode).

**9 December 2026: update notices, calmer storm alerts, more photos**
- 🔔 **Update notices:** when a new version is out, the page shows a bar at the bottom with what's new
  and the exact command to update your server. The Android app gets an "App updates" notification and a
  Download button. From this version on, nobody has to watch GitHub. [More](#update-notices)
- **One alert per storm cluster:** a big storm that splits into several cells now gives one "Severe
  thunderstorm warnings for 3 storms near you" alert that updates, instead of a notification per cell.
  Alerts no longer repeat after a server restart, and Bureau warnings keep the same ID as they're reissued.
- **Rain nowcast for country towns** up to 230 km from a radar (it used the 128 km loop only before).
- **Sightings:** up to 6 photos each (tap one for full size), a **Thunderstorm** category, and **edit**
  in the sightings log to change the type, hail size or note and add or remove photos.
- **Android app 2.8.0, signed with a new key:** uninstall the old app once, then install 2.8.0 (Android
  says "App not installed" if you try to put it over the old one). You'll enter your server and home again.
  Later updates install over the top as usual.

**8 December 2026: the satellite viewer**
- 🛰 **Sat viewer** above the map: full screen Himawari loops like the Bureau's Satellite Viewer, from the
  same images: Day + Night true colour, Visible, Infrared, Infrared + Zehr and **Lightning**, every
  10 minutes, zoomable to about 1 km, 2 to 8 hour loops at 1 to 24 frames a second.
- Lightning first: it opens on the Bureau's lightning image, and ⚡ **Lightning** puts Radarhound's live
  strikes on any product (10, 30 or 60 minutes per frame, live to now on the latest frame), with a count
  and the nearest strike to home. [More](#satellite-viewer)
- Android app 2.7.0.

**8 December 2026: the Radarhound forecast**
- A written forecast for home, a saved spot, a pin, where you are or your chase target, in plain words
  like the Bureau's town forecasts, that says what the weather there can do and why: storms (how likely,
  hail, damaging winds, heavy rain, dry lightning, which way they'd move, and the CAPE, shear and cap
  behind it), heat, wind and gusty changes, heavy rain, fire weather, fog, frost and dust. Today, tonight,
  tomorrow and tomorrow night in full, the rest of the week a line a day, the week's worst at a glance,
  and **read** to hear it. 🗒 **Forecast** above the map. [More](#radarhound-forecast)
- Fixed: the "Read me today" button did nothing since the Briefing button arrived (they shared a name).
- **Linux desktop app:** one command adds a Radarhound icon to the app menu and desktop that starts the
  server and opens Radarhound in its own window. [How](#pc-windows-macos-linux)
- Fixed: on a freshly started server (one radar frame playing), the page asked for the whole country's
  lightning every second, which made everything slow. Now once a minute.
- Fixed: on rootless Podman (Bazzite, Fedora), `localhost` could get an empty reply; the server now listens
  on IPv6 too when it can.
- Android app 2.6.1.

**8 December 2026: see the cap and the heat dome**
- **Cap** (Map tab): hatching where the cap holds storms back, heavier as it strengthens, and the cap
  edge where storms break through first; plus a **Cap: 700 hPa temperature** forecast layer.
- **Heat dome** (Map tab): the 5,880 m and 5,940 m lines of 500 hPa height and an H on the dome's centre;
  plus a **Heat dome: 500 hPa height** forecast layer, and a line in the Heat panel's "why" when one
  sits over the map. [More](#the-cap-and-the-heat-dome)
- Android app 2.5.0.

**December 2026: chase tools** (from the forecast desk and car instruments in Supercell Chaser)
- **Chase briefing:** a thunderstorm outlook drawn like the Bureau's map, a written discussion (where and
  when storms fire, storm type and motion, hazards, boundaries, home), a suggested target, and target
  picking with drive time, the ingredients there and its sounding. Modes → **Chase day**. [More](#chase-briefing)
- **Boundaries:** drylines, troughs, changes and the low-level jet on the radar and forecast maps.
- **Mesoanalysis:** one-tap CAPE, CIN, SRH, STP, SCP, shear, dew point and outlook in Forecast view.
  Modes → **Mesoanalysis**.
- **Mobile mesonet:** the BoM stations nearest you while you chase, with trends, cloud base, 24-hour
  charts and callouts (pressure falling quickly, wind change, outflow, dryline passing). [More](#mobile-mesonet)
- Android app 2.4.0 brought all of it to phone mode.

**Earlier in December 2026**
- **Heat map:** every BoM station across Australia as one heat map (now, feels like, today's high,
  overnight low, change since yesterday, dew point), with the hottest places, roughly how many people are
  in each heat band, and plain-English reasons place by place. Modes → **Heat**. [More](#heat-map)
- **Tropical cyclones:** every cyclone in the Australian region, with its track, forecast track and wind
  zones, distance and closest approach to home, BoM's cyclone warnings, and a "Cyclones nearby" alert.
  Modes → **Cyclone watch**. [More](#tropical-cyclones)
- Both are on the web page and in the app's server mode as soon as you [update](#updating) the server.
- **Android app 2.3.0** brought them to phone mode too (plus Log sighting and dust devil potential, which
  phone mode didn't have yet). Get it from your server (`http://<server-ip>:8686/app`) or
  [Releases](https://github.com/ReverendOzmund/radarhound/releases/latest).
  **One-off:** 2.3.0 is signed with a new key, so Android won't install it over an older Radarhound app.
  Uninstall the old app first, then install 2.3.0 and enter your server address again. Updates after
  this install over the top as normal.

## What's in it

- **Radar:** BoM radar loops at 64 to 512 km, Doppler wind and rainfall, archived locally (default 48 h);
  a seamless all-Australia map; raw volumes from BoM's Level 1 archive (every tilt, dealiased velocity,
  dual-pol, storm-relative velocity, cross-sections, echo tops, VIL, hail size, rotation detection)
- **Storms:** cell tracking with arrival times, live Doppler couplets, supercell and tornado ratings,
  Radarhound's own tornado / severe thunderstorm / flash flood warnings and model watches, a verification log
- **Satellite:** Himawari-9 raw infrared and water vapour (real cloud-top temperatures), GeoColor, day
  cloud phase, night microphysics, dust, air mass
- **Sightings:** a Log sighting button for what you can see (dust devil, funnel, hail, damage), kept with
  your photo, the radar frame and the forecast model's numbers for that spot and hour, plus a dust devil
  potential layer and a range caveat on storm cells far from the radar
- **Lightning:** Blitzortung's community network, with thunder rings and nearby-strike alerts
- **Heat:** a heat map from every BoM station across Australia (now, feels-like, today's high, overnight
  low, change since yesterday, dew point), with who's hottest, roughly how many people are in each heat
  band, and why, place by place
- **Tropical cyclones:** every active cyclone around Australia (GDACS): track so far, forecast track, wind zones,
  distance and closest approach to home, BoM's cyclone warnings, and an alert when one heads your way
- **Satellite viewer:** full screen Himawari loops like the Bureau's Satellite Viewer (true colour,
  visible, infrared, Zehr, lightning) with Radarhound's live lightning on top
- **Radarhound forecast:** a written forecast for any spot that says what the weather can do there and why:
  storms and their hazards, heat, wind, heavy rain, fire weather, fog, frost and dust
- **Forecasts:** 30+ Windy-style map layers (wind particles, CAPE, SCP/STP, helicity, upper air, sea,
  air quality), model comparison, skew-T soundings, a rain-in-the-next-hour nowcast and BoM-style rain ranges
- **Alerts:** tone and spoken alerts (NWS style) on the page and the phone for warnings, lightning,
  approaching storms, rain and nearby cyclones, with quiet hours and a spoken morning summary
- **Friendly:** detail levels, a welcome tour, Explain for every product, command search, share links,
  favourites and a kiosk view

## Phone app and PC

### Android app
1. Start Radarhound on your PC or server (see Run below).
2. On the phone, open `http://<server-ip>:8686/app` in Chrome and tap **Download for Android**.
3. Open the downloaded `radarhound.apk`. The first time, Android asks you to allow installs from Chrome.
   (Coming from an app older than 2.3.0? Uninstall it first: 2.3.0 is signed with a new key.)
4. Open Radarhound and enter the server address shown on that page (for example `http://192.168.1.50:8686`).
   The app remembers it; tap ⇄ at the top of Radarhound to switch servers.

### Warning alerts (tone + voice)
- **Phone app (Android):** with "Warning alerts when the app is closed" ticked on the start screen, the
  app keeps a small "Radarhound is watching" notification and checks your server every minute. A new warning
  near home (or any warning, if you choose) pops up a notification, plays an attention tone and reads it
  out: "Radarhound alert. Tornado warning issued for Perth, Cannington, Bentley and Victoria Park, until
  7:32 PM. This includes your location." Tornado warnings use the alarm volume, so they are heard on
  silent. Allow notifications, and say yes to "ignore battery optimisation" so Android doesn't put the
  check to sleep. To change these options later, tap the switch-server button at the top of Radarhound.
- **Web page:** Layers and settings, Alerts tab. Same tone and voice while the page is open (touch the page once after
  opening it; browsers block sound until you do). "Test alert" plays a sample.
- Alerts include BoM's own severe warnings (labelled BoM) as well as Radarhound's, unless you untick it.
- What alerts: Radarhound tornado, severe thunderstorm and flash flood warnings; BoM severe thunderstorm,
  severe weather (damaging winds, heavy rain, etc.), fire weather, heatwave, cyclone and tsunami
  warnings, and moderate or major flood warnings; Radarhound's model watches (damaging wind, severe
  thunderstorm, tornado, extreme heat, fire weather) covering home; and damaging gusts (90 km/h or
  more) measured at weather stations near home.
- BoM warnings count as near home when the warning page names a town within your alert distance; you
  can also list your forecast districts in BOM_AREAS (for Perth: "Lower West,Perth Metropolitan").
- "Near" is measured to the edge of the warning area (25 / 50 / 100 / 200 km, default 50). Warnings
  further away still get a quiet notification (app) or a chime and banner (web page).
- The voice is made on the server with Piper (a small neural text-to-speech engine), so phones,
  Android's web view and Linux browsers all hear it. The ~60 MB voice downloads once into the data
  volume on first start (ALERT_VOICE picks another Piper voice). If it's missing, devices fall back to
  their own voice.
- Severe thunderstorm alerts follow your phone's volume; tick "sound on silent too" on the app's start
  screen to make them as loud as tornado alerts.
- Several new warnings at once: one tone, then each nearby one read out in turn (up to three).
- Storm mode (app): while the feed lists any warning or watch within range, the app keeps the phone's
  processor awake so the minute-by-minute check isn't delayed by Android's deep sleep. This costs some
  battery on stormy days only; on quiet days the phone sleeps normally and checks as often as Android
  allows (a backup alarm wakes it). The "watching" notification says which mode it's in, and says so
  if it can't reach your server.
- The same storm keeps one warning as it passes from the national mosaic to a radar (or between
  radars), so it's announced once, not again at every handover.

### Lightning source
Lightning comes from the Blitzortung network through LightningMaps' area feed, which sends every located
stroke in the area (the global map feed only sends a small sample, which is why strikes were missing).
It falls back to the global feed if the area feed is down. Blitzortung coverage in WA is thinner than
in the east, so some strikes you see may still not be located.

### iPhone and iPad
Open the server in Safari, tap Share, then **Add to Home Screen**. Radarhound opens full screen like an app.

### Using it away from home (Tailscale, free)
1. Install Tailscale on the server and on your phone, and sign in to the same account on both.
2. In the Tailscale admin console, under DNS, turn on **HTTPS certificates**.
3. On the server, in an administrator PowerShell (or terminal): `tailscale serve --bg 8686`
4. It prints an address like `https://myserver.tail1234.ts.net`. Use that in the app (or in Safari).
   Because it's https, the "Me" location button and app install prompts work too.

### PC (Windows, macOS, Linux)
On Windows, the [Windows app](#windows-app) is the easy way. Otherwise install Docker Desktop, unzip Radarhound, then in the Radarhound folder run `docker compose up -d --build` and
open `http://localhost:8686`. In Chrome or Edge, the install icon in the address bar turns it into a
desktop app window.

**Linux desktop app (Bazzite, Fedora, SteamOS, Ubuntu, Mint, Arch):** one command puts a Radarhound icon in
your app menu and on your desktop. It builds the server with Podman (or Docker), and the icon starts the
server if it isn't running and opens Radarhound in its own window:

```
cd ~ && git clone https://github.com/ReverendOzmund/radarhound.git && ~/radarhound/desktop/install-linux.sh
```

- Its own window needs a Chromium-type browser (Chromium, Chrome, Brave, Edge or Vivaldi, normal or
  Flatpak); with only Firefox it opens as a tab. On Bazzite: `flatpak install -y flathub org.chromium.Chromium`
- Right-click the icon for **Update Radarhound**, **Stop the server** and **Server log**, or use
  `radarhound update`, `radarhound stop`, `radarhound logs` in a terminal.
- The server keeps running when you close the window, so the phone app and alerts keep working, and it
  starts again after a reboot once you log in. To have it start at boot before you log in:
  `sudo loginctl enable-linger $USER`
- For the phone app to reach it, open the port: `sudo firewall-cmd --permanent --add-port=8686/tcp && sudo firewall-cmd --reload`
  (Bazzite and Fedora), then use `http://<the PC's IP>:8686` (`hostname -I` shows the IP).
- Remove the icons with `~/radarhound/desktop/install-linux.sh --uninstall` (your data stays).

<a id="windows-app"></a>**Windows app (Windows 10 and 11, no Docker):** download **RadarhoundSetup.exe** from the
[latest release](https://github.com/ReverendOzmund/radarhound/releases/latest) and run it. It brings its own
Python, installs for your user only (no admin), and puts Radarhound in the Start menu and on the desktop.
The icon starts the server if it isn't running and opens Radarhound in its own Edge (or Chrome) window.

- Windows SmartScreen may say "Windows protected your PC" because the installer isn't code-signed:
  click **More info**, then **Run anyway**.
- The first time the server starts, Windows asks whether "radarhound-server" may use the network. Allow
  **private networks** so your phone can reach it at `http://<the PC's IP>:8686` (`ipconfig` shows the IP).
- The server starts when you sign in and keeps running when you close the window, so the phone app and
  alerts keep working while the PC is on.
- In the Start menu, under Radarhound: **Update Radarhound** (gets the newest version from GitHub and
  restarts the server; when an update needs new parts it sends you to the new installer instead),
  **Stop the Radarhound server** and **Uninstall Radarhound** (also in Settings, Apps). Running a newer
  RadarhoundSetup.exe updates in place.
- The program is in `%LOCALAPPDATA%\Programs\Radarhound`; your data (settings, sightings, history) is in
  `%LOCALAPPDATA%\Radarhound\data`, with the server's log in `server.log` there. Uninstalling asks
  whether to keep the data.
- Building the installer yourself (on Linux, macOS or in GitHub Actions; needs Go and Python 3):
  `desktop/windows/build.sh`. Every published release gets RadarhoundSetup.exe attached automatically
  by the "Windows app" workflow, which also installs and runs it on Windows to test it.

### Rebuilding the Android app yourself (optional)
A ready-built APK is in `app/static/downloads/radarhound.apk` (and on the
[Releases](https://github.com/ReverendOzmund/radarhound/releases) page). To build your own, make your own
signing key first; the original key is not in this repository:

    keytool -genkeypair -v -keystore mobile/radarhound-release.jks -alias radarhound -keyalg RSA -keysize 2048 -validity 10000

then create `mobile/keystore.properties` with:

    storeFile=../../radarhound-release.jks
    storePassword=YOUR_PASSWORD
    keyAlias=radarhound
    keyPassword=YOUR_PASSWORD

and build with only Docker:

    docker build -t radarhound-apk mobile
    docker run --rm -v "${PWD}/mobile/out:/out" radarhound-apk

Copy `mobile/out/radarhound.apk` to `app/static/downloads/` and rebuild the server. Both key files are in
`.gitignore`: never commit them. An app signed with a different key can't install over one signed with
another, so uninstall the old app first. If you change the page (`app/static`), run
`python3 mobile/build_phone.py` first so phone mode gets the same page.

Server mode always shows the server's current page, so it picks up new features as soon as the server is
updated. Phone mode carries its own copy of the page inside the APK, so new features reach phone mode
only when the APK is rebuilt and reinstalled.

## Run
    docker compose up -d --build
Then open http://localhost:8686 (or http://<server-ip>:8686).

## Configure
Edit the `environment:` block in docker-compose.yml, then run `docker compose up -d` again.

| Variable | Meaning |
|---|---|
| RADARS | BoM radar numbers, comma separated. 70 Perth/Serpentine, 79 Watheroo, 58 South Doodlakine, 31 Albany |
| PRODUCTS | 4=64km 3=128km 2=256km 1=512km I=Doppler wind A/B/C/D=rainfall 5min/1h/since 9am/24h |
| POLL_SECONDS | How often to check BoM (default 120) |
| BOM_SOURCE | Where BoM data comes from: `auto` (default: BoM's anonymous FTP feed, falling back to the website if FTP is blocked on your network), `ftp` or `web`. BoM blocks busy addresses on its website with 403 errors; FTP is the channel BoM offers for automated access, and one folder listing covers every radar |
| RETENTION_HOURS | How long frames are kept on disk (default 48) |
| STATIONS | BoM obs as PRODUCT.WMO. Perth 94608, Perth Airport 94151, Rottnest 94602, Jandakot 94609, Swanbourne 94614, Pearce 94612, Mandurah 94605 (all IDW60901) |
| HOME_NAME / HOME_LAT / HOME_LON | Your point for forecasts and distance/bearing readouts |
| TZ_NAME | Display time zone |
| ARCHIVE_CACHE_GB | Disk cap for downloaded raw volumes (oldest dropped first) |
| LIGHTNING | on/off |
| LIGHTNING_RADIUS_KM | Keep strikes within this distance of home or any radar |
| LIGHTNING_RETENTION_DAYS | How long strikes are kept |
| NATIONAL | on/off: the all-Australia mosaic and seamless map (default on) |
| NATIONAL_POLL_SECONDS | How often the national mosaic is rebuilt (default 360) |
| RADARHOUND_WARNINGS | on/off: Radarhound's own automated warnings and watches (default on) |
| WARNINGS_FEED | Your state's BoM warnings (from FTP warning products, or the website RSS): IDZ00060.warnings_wa (WA), IDZ00054.warnings_nsw, IDZ00059.warnings_vic, IDZ00056.warnings_qld, IDZ00057.warnings_sa, IDZ00058.warnings_tas, IDZ00055.warnings_nt, IDZ00085.warnings_act |
| BOM_AREAS | Extra BoM district names that count as "near home" for alerts, comma separated (e.g. `lower west, perth metropolitan`) |
| OBS_MAP_PRODUCT | BoM state-wide latest observations for the station map: IDW60920 (WA); IDN/IDV/IDQ/IDS/IDT/IDD60920 elsewhere |
| OBS_SOUNDING_STATION | Radiosonde station for observed soundings (default 94610, Perth Airport) |
| FC_GRID | Forecast grid points per side (default 13; more = finer but more Open-Meteo calls) |
| GEOCODE_COUNTRY | Country searched by Find and the home search (default `au`) |
| ALERT_VOICE | Piper voice for spoken alerts (default `en_GB-alan-medium`; downloaded once into the data folder) |
| DATA_DIR | Where frames, settings and caches live (default `/data`, the Docker volume) |
| RADARHOUND_PASSWORD | Ask for a password before anything loads (set it before opening Radarhound to the internet). The phone app takes it on its start screen |
| WINDY_WEBCAMS_KEY | Free Windy Webcams API key: turns on the Webcams layer |
| LIGHTNING_ALERT_KM | Distance for the "lightning nearby" alert (default 15) |
| HEAT_HISTORY | on/off: keep each station's temperature for 30 hours so the heat map can show the change since yesterday (default on) |
| CYCLONES | on/off: fetch tropical cyclones from GDACS (default on) |
| CYCLONE_ALERT_KM | A cyclone this close to home, or forecast within half this, alerts (default 600) |

## Easy mode, explanations and shortcuts

- **Detail level** (first-run tour, or Layers and settings, More): *Simple* shows radar, lightning, warnings
  and the forecast; *Storm chaser* adds Doppler couplets, storm cells, SCP/STP overlays, model spread and
  4 panes; *Pro* shows everything (raw volumes, dual-pol, cross-sections, rotation detection, verification).
- **Right now** card (top of the side panel, under the map on phones): "Moderate rain starting around
  9:00 pm (in about 5 min)" with a bar for every 5 minutes of the next hour. It moves the radar echoes
  along their recent motion (like RainViewer or the BoM app), so it's good for about an hour.
- **Tap or click anywhere**: the pinned point shows the value there, the next hour's rain, a 12-hour
  forecast for that spot, the nearest airport report and webcam.
- **ⓘ Explain** (or I): what the product on screen is, how to read its colours and what to look for.
  Every setting has a small ⓘ too, and a new product shows a one-time hint.
- **Command search** (Ctrl + K or /): type anything (a layer, radar, mode, setting or place) and press Enter.
- **Share links**: the address bar always holds the current radar, product, view and zoom; "Copy link"
  under More, or just copy the address.
- **Thunder rings**: each new strike sends out a ring at the speed of sound (when it reaches you, you hear
  the thunder), with 10, 20 and 40 km circles around home.
- **Week** forecast rain is worded like BoM's: "70%, 2–8 mm" from the 51-member ECMWF ensemble (at
  least 2 mm likely, more than 8 mm unlikely).
- The frame time turns yellow when the radar is more than 12 minutes old and orange after 30 or in archive.
- **Airport obs (METAR)**, coloured by flight category; **Webcams** with `WINDY_WEBCAMS_KEY`.
- **Day cloud phase** satellite channel: ice tops yellow/orange, water cloud cyan, new towers green.
- **🔊 Read me today** (Right now card): today's forecast, rain range, storm chances, anything in force
  and the next hour's rain, read aloud. The app can do this every morning (start screen, Morning summary).
- **Favourites**: in the command search press Shift+Enter (or the ☆) to pin anything as a chip above the
  map; right-click or long-press a chip to remove it.
- **Legend**: tap it to switch between words, mm/h and dBZ.
- **Warning tags**: Radarhound warnings show their threats at a glance (HAIL, ROTATION ΔV, FLASH FLOODING…).
- **Kiosk view** (`/?kiosk=1`, or More, Kiosk view): radar, rain card and warnings only, big, looping and
  kept awake. For a wall tablet or spare screen; double-click for full screen.
- **Quiet hours** (web Alerts tab and the app's start screen): lightning, storm-approaching and rain
  alerts stay silent; warnings still sound.

## Extra alerts

Besides warnings: **Lightning nearby** (within 15 km in 10 minutes), **Storm approaching** (a tracked
storm whose path passes within 8 km in the next hour, with its arrival time), **Rain soon** (radar
nowcast, off unless you turn it on) and **Cyclones nearby** (a tropical cyclone within 600 km, or
forecast to come within 300 km; a second, louder alert if its forecast track comes within 100 km or its
90 km/h wind zone covers you). Each has its own switch on the web page (Alerts tab) and the app's
start screen. Alerts can follow **where you are** instead of home: in the app, pick "where the phone is"
and allow location "all the time"; in a browser it needs https.

## Warning verification (Pro)

Every Radarhound warning is logged with its peak core, rotation and lightning, the towns it covered, storm
reports inside it, and whether BoM warned for those towns. The Warning verification panel shows the last
30 days, plus BoM thunderstorm warnings Radarhound didn't match. Use it (and your logged sightings) to
tune the thresholds.

## Password

Set `RADARHOUND_PASSWORD` in docker-compose.yml and recreate the container. Browsers get a login page (the
login lasts about a year); the phone app's start screen has a Password box for its background alerts.

## Phone app: server mode or phone mode

The app's start screen offers two ways to run, and ⇄ at the top switches between them any time:

- **My Radarhound server**: the full build, everything above.
- **Run on this phone**: the same Radarhound page, with no server. A small stand-in for the server inside the
  app fetches straight from BoM, Open-Meteo, NASA, LightningMaps and the Aviation Weather Center, and the
  storm logic runs on the phone. You get live radar at every range plus Doppler (BoM's last hour or so,
  building up while the app stays open), the all-Australia mosaic (stitched on the phone from every BoM
  radar; about 30 seconds the first time), storm cells and couplets, Radarhound's own warnings and model
  watches, lightning, forecast map layers, soundings, the rain-in-the-next-hour card, BoM warnings,
  station and airport obs, NASA satellite, Find, Read me today and all the alerts while it's open.
  With the app closed, phone mode alerts cover BoM warnings near you and lightning within 15 km.
  The heat map and tropical cyclones are in phone mode from app 2.3.0. Phone mode runs the page inside
  the APK, so new features reach it with each app release (server mode has them as soon as the server
  is updated).
  Server only: 48-hour history, raw volume scans (rotation and hail detection, cross-sections), raw
  Himawari bands with cloud-top temperatures, observed soundings and the verification log.
  Phone mode uses more data and battery while open, since the phone does the server's fetching.

If you change the web page files (`app/static`), run `python3 mobile/build_phone.py` before rebuilding
the app so phone mode gets the same page.

## Find a place

🔎 Find (or press F) searches for a town, suburb or address and jumps the map there with a pin and
its readout. If the place is beyond the current radar, the map switches to the all-Australia view.

## Home, radars and saved cases
Layers and settings → Map → **Set home** opens the home dialog: type an address, suburb or town into the search box and pick
the match (OpenStreetMap / Open-Meteo search, Australia only; GEOCODE_COUNTRY changes the country),
or type coordinates, pick on the map, or use your location (browsers
only allow that over https or on localhost). The same dialog sets which BoM radars to follow. You can
also pin a point and choose "make home" or "forecast here". Everything is saved in the data volume
(settings.json), so rebuilding the container keeps it.

The radar picker (click the radar name at the top, or press R) lists your pinned radars, the four
nearest to home, then every BoM radar grouped by state, with a live / loading dot and the distance from
home. Type to search by name, state or IDR number. The star pins a radar to Your radars (up to 8): pinned
radars keep every range, Doppler, rainfall and the full history, and start downloading straight away.
Press * in the search box to pin the highlighted one.

The pill next to the clock shows feed health: Live, Delayed or Problem. Click it to see when each radar
last sent a frame, the national mosaic, BoM warnings and lightning, and whether BoM data is coming over
FTP or the website.

In Raw volume mode, "Save case" bookmarks the current scan; the Saved cases menu jumps back to it.

## Storm cells (live)
The Cells button (or C) tracks reflectivity cores above the Cell threshold across the live loop:
outlines, 60-minute projected paths with 15-minute ticks, and arrival times at home in the side panel.
Cells whose path passes within ~12 km of home are drawn in red.

Far from the radar the lowest beam is high above the ground (roughly 1 km up at 80 km, 3 km at 165 km,
6 km at 255 km, 13 km at 400 km, 19 km at 500 km, taking BoM's lowest scan as 0.5 degrees), so a cell's
dBZ there is measured in the upper part of the storm and says little about what's reaching the ground.
From 3 km up the label shows the beam height (`60▲ ↑4.2 km`); from 6 km the number gets a `~` and the
note turns red, and the Storm cells panel says so in words. The pinned point and the cursor readout show
the beam height too. Pick a closer radar or a shorter range for a truer reading.

## Log sighting
**Log sighting** (toolbar, or S on the live radar; in raw volume mode S is still storm-relative velocity) records what you can actually see: thunderstorm, dust devil, funnel cloud, tornado,
hail, wind damage, heavy rain, lightning damage, wall cloud, shelf cloud or anything else.

- **Where:** your GPS position (https, localhost or the app's phone mode), the pinned point, home or the
  middle of the map. If it's off in the distance, pick a direction and a distance ("to the N, 6 km") and
  it's plotted there, with a dashed line back to where you stood.
- **When:** now, or any time you set. **Photos:** up to 6, optional, each shrunk to 1600 px before it's sent.
- **No connection?** It's kept on the device and sent when the connection comes back.
- Every sighting is saved with the **radar frame nearest that time** (radar frames are otherwise only
  kept for `RETENTION_HOURS`) and the **forecast model's numbers for that spot and hour**: dust devil
  potential, thermal strength, mixed-layer depth, temperature, humidity, wind, CAPE, CIN, shear,
  helicity, STP, SCP and lapse rates.
- **Sightings log** (Layers and settings, Map) lists them with those numbers, the photos (tap one for full size) and the radar
  frame; **Export CSV** gives one row per sighting for a spreadsheet. `GET /api/reports.csv` is the same
  file from the server. Sightings show on the map for 24 hours, and all except dust devils count as
  storm reports in the warning verification log.
- **Edit** (in the log) changes the type, hail size and note, and removes or adds photos (up to 6). Where
  and when stay as logged, because the saved radar frame and forecast numbers belong to them; to move
  one, delete it and log it again. `PATCH /api/reports/{id}` with `kind`, `note`, `size`, `keep` (photo
  numbers to keep, in order) and `add` (new JPEG data URLs).

Files live in the data volume under `sightings/`; the list itself is in `settings.json`.

## Dust devil potential
Dust devils are too small and shallow for weather radar, so this is worked out from the forecast model
(Open-Meteo): sunshine on dry ground gives a heat flux, the boundary layer depth says how big the
thermals can get, and together they give the convective velocity scale w*. That's then scaled down for
humid air, wind that's too strong (or dead calm), a ground that's no hotter than the air, and rain.

- **0 to 10:** under 2 unlikely, 2 to 4 possible, 4 to 7 likely, 7 and over very likely.
- **Right now card:** a line appears when it's 2 or more now or later today, with the peak time. Tap it
  for the map.
- **Forecast layers** (Severe weather group): Dust devil potential, Thermal strength (w*) and Boundary
  layer depth. The **Dust devil day** mode puts them side by side with temperature.
- **Environment overlay** (Layers and settings, Storms): dust devil contours at 2, 4 and 7 over the radar.

It is a heuristic, not a verified forecast. Log every dust devil you see (and the hot days you don't see
any): the saved numbers are how the thresholds get tuned.

## Forecast soundings
"sounding" in the forecast panel opens a model skew-T and hodograph for home (or the pinned point), with
surface CAPE/CIN, LCL, shear, helicity and Bunkers storm motion. "Use left mover" copies the
cyclonic storm motion into the storm-relative velocity settings.

## Lightning alerts and video export
"Beep for strikes within" plays a short tone and flashes the map when a new strike lands that close
to home. Export records the current loop (all panes) as a WebM video.

## Forecast view (Windy-style)
The Forecast button on the toolbar swaps the radar for model forecast fields on a ~100 km grid out to
48 hours: wind, gusts, temperature, rain, cloud, pressure and CAPE, with animated wind particles and
optional isobars. Pick the model (best match, ECMWF, GFS, ICON, ACCESS-G); the loop bar steps through
forecast hours.

## Map extras (Layers and settings)
- Station obs: every BoM station in the state plotted with temperature, wind barb and big gusts
  (OBS_MAP_PRODUCT, default IDW60920 = WA; use IDN/IDV/IDQ/IDS/IDT/IDD60920 elsewhere).
- Town labels: "Sharp" draws GeoNames towns (downloaded once) so labels stay crisp at any zoom.
- Mosaic other radars: overlays the same range product from your other followed radars.
- Strike density: a glow where lightning clusters, plus a 2-hour strikes-per-5-minutes chart.
- Palettes: export all colour tables to JSON, edit, import them back (saved in the browser).
- Smooth display: bilinear smoothing of raw volume gates.
- Favourite spots: pin a point and "save spot"; pick spots from the forecast panel menu.

## Warnings
The side panel lists current BoM warnings for your state (WARNINGS_FEED: IDZ00060.warnings_wa for WA;
IDZ00054 NSW, 55 NT, 56 QLD, 57 SA, 58 TAS, 59 VIC, 85 ACT). They're built from the warning products on BoM's
anonymous FTP feed, or BoM's RSS when FTP isn't available. A badge on the toolbar shows the count and turns
red for thunderstorm, severe weather, cyclone or tsunami warnings. Each one links to the full BoM text.

## More satellite and map options
- Night microphysics (fog and low cloud at night) and Dust RGB composites, built from the raw 2 km
  infrared bands. Each frame needs three bands, about 15 MB of downloads, so they're slower to loop.
- Zoom far out in Satellite or Both view for an Australia-wide image (about 5,200 km across).
- Highways: Natural Earth major and secondary highways (a ~50 MB file is downloaded once and trimmed).

## Install as an app
Radarhound has a web app manifest, so phones and desktop Chrome/Edge offer "Install" when the page is
served over https (for example behind a reverse proxy) or opened on localhost.

## Forecast layers
- 30+ layers in groups: Surface (wind, gusts, temperature, dew point, humidity, wet-bulb, pressure, UV),
  Rain and storms (rain, rain accumulation, CAPE, lifted index), Clouds (total, low, mid, high,
  visibility, freezing level), Upper air at 925 to 250 hPa (wind with jet-stream particles,
  temperature, humidity, geopotential height), Sea (waves, swell with swell-direction particles,
  swell period, sea temperature, currents; hidden over land) and Air quality (PM2.5, PM10, dust,
  aerosol optical depth, AQI, carbon monoxide for bushfire smoke).
- Isolines of pressure, geopotential height, temperature (0 C bold) or freezing level.
- Switch to 2 or 4 panes in Forecast view to compare models side by side (each pane picks a model).
- Open-Meteo's free tier allows 10,000 calls a day and counts every grid point as a call, so the
  grid is 13 x 13 (100 km) and cached for 3 hours. If you hit the limit the view says so; it resets.

## More radar tools
- Hydrometeor class (raw volume): rule-based dual-pol classification per gate: biological, clutter,
  ice crystals, dry snow, wet snow (melting layer), rain, heavy rain, big drops, graupel, hail, large
  hail. Uses the freezing level for the scan time. Plus a dual-pol rain rate (R(Z) and R(KDP)).
- Contours: overlay hail size (MESH 10/20/40/60 mm), rotation, 45 dBZ tops or VIL on any raw pane.
- Storm cells now show a trend (strengthening / weakening) and the strongest cells in view.
- Sightings: Log sighting (or pin a point, "log sighting") for hail size, wind damage, flooding, funnels, dust devils and so on.
- Fires: NASA FIRMS satellite hotspots from the last 24 hours (VIIRS and MODIS).
- Me: your live position and heading on the map (needs https or localhost), for chasing.
- Soundings: observed radiosonde (University of Wyoming archive, OBS_SOUNDING_STATION) as well as
  model, and a time-height chart of humidity, isotherms and winds for the next 48 hours.

## All of Australia
Pick "Australia (all radars)" in the radar menu. Radarhound polls the 512 km composite of every BoM radar
(about 66) and stitches a national mosaic every ~6 minutes (5 km pixels, strongest echo wins where
radars overlap). The national view has its own terrain basemap, coastlines, state borders and town
labels, and lightning, warnings (all states), station obs (all states), satellite, fires, forecast
layers and storm-cell tracking all switch to continent-wide coverage. Raw volumes stay per radar.
Wide satellite and coastline images are now reprojected onto Radarhound's map projection, so they line
up with radar and towns even thousands of kilometres from the centre.

## Supercell and tornado toolkit
- Rotation detection (raw volumes): every archive scan is searched for cyclonic velocity couplets on
  each tilt (Southern Hemisphere: clockwise), stacked vertically into mesocyclones (weak, moderate,
  strong by rotational velocity) with a tornado vortex signature (TVS) flag for strong gate-to-gate
  shear near the ground, and a debris (TDS) flag when low CC, high reflectivity and near-zero ZDR sit
  on the couplet. Markers on every pane plus a Rotation panel.
- Vrot probe: hover any velocity or storm-relative velocity pane to read the strongest inbound and
  outbound within 2.5 km and the rotational velocity in knots.
- Live Doppler couplets: BoM's real-time Doppler wind images are scanned for cyclonic couplets inside
  40+ dBZ cores (coarse 10 km/h steps, so a heads-up rather than a measurement).
- Environment: forecast layers for STP, SCP, 0-6 km shear, 0-1 and 0-3 km cyclonic helicity, LCL
  height and CIN, and an "Environment overlay" that contours STP, SCP, helicity or shear on the radar.
- Soundings now report SCP and STP (cyclonic helicity, left mover in the south).
- Existing tools that matter here: storm-relative velocity, dealiased velocity, ZDR/CC/KDP (ZDR arc,
  KDP foot, debris ball), hydrometeor class, cross-sections through the hook, echo tops, MESH,
  storm cell tracking with arrival times, and Bunkers storm motion.

## Modes
"Modes" on the toolbar sets everything for one job in a click: Storm watch, National overview,
Rotation hunt, Tornado and debris, Hail, Supercell environment, Wind shear, Instability (CAPE),
Jet stream, Synoptic chart, Satellite and lightning, Fire weather, Smoke and air, Heavy rain and
flooding, Surf and sea, Chase day, Mesoanalysis, Heat, Cyclone watch. "Save current setup" stores your own. In Forecast view, each extra pane can
show another model or another layer (e.g. SCP | STP | shear | helicity).

## Satellite viewer

🛰 **Sat viewer** above the map (or search "satellite viewer") opens a full screen Himawari viewer in the
style of the Bureau's [Satellite Viewer](http://satview.bom.gov.au/), from the same image tiles.

- **Products:** Day + Night (true colour by day, infrared cloud over city lights at night), Visible,
  Infrared (with a cloud-top temperature legend), Infrared + Zehr (colder than −30°C coloured: deep storms
  and cyclones), and **Lightning** (infrared with the Weatherzone Total Lightning Network's strikes, which
  is where it opens).
- **⚡ Lightning:** Radarhound's own live strikes (Blitzortung) on any product: the 10, 30 or 60 minutes up
  to each frame, white when fresh through yellow and orange to red. On the latest frame they run to *now*,
  since the newest satellite image is already 10 to 25 minutes old. Shows the strikes in view and the
  nearest one to home.
- **Loop:** the last 2, 4 or 8 hours of 10-minute images, 1 to 24 frames a second, step, scrub, Latest.
  It loads every frame for what's on screen first, so it plays without gaps.
- **Map:** drag, wheel, pinch or double-tap to zoom down to about 1 km; Australia and Home buttons;
  Layers for coastlines, boundaries, roads, cities, home and you, and a lat/lon grid.
- **Keys:** space plays and pauses, ← → step, + − zoom, Esc closes.

The images come from the Bureau's tile servers straight to your browser (not through your Radarhound
server), so it works the same in phone mode. A full-screen 4-hour loop is about 20 to 40 MB; on mobile data
use 2 h.

## Radarhound forecast

The **Radarhound forecast** panel sits under "Right now" (🗒 **Forecast** above the map shows or hides it).
It writes a forecast in plain words for one place: home, or the spot the forecast charts are on (a saved
spot or a pin's **Forecast here**), where you are (needs ◎ Me), or your chase target. **read** says it aloud.

- **Headline:** the worst thing in the next day and a half, or how it looks if nothing stands out.
- **In force:** Bureau and Radarhound warnings covering the place right now.
- **Next 7 days could bring:** storms (in the Bureau's outlook tiers), heat, damaging gusts, heavy rain,
  fire weather, fog, frost and dust, each with its worst day.
- **Today (or this afternoon), tonight, tomorrow, tomorrow night:** sky, rain chance and when it's most
  likely, the rain range (ECMWF ensemble, like the 7-day list), temperatures and feels-like, wind and when
  it turns, gusts, and a gusty change with the temperature drop. When storms are in it: how likely,
  from when, what they could bring (large or giant hail, damaging winds and dry microbursts, heavy rain
  and flash flooding, a tornado), whether they'd be high-based with dry lightning, which way they'd move,
  and **why**: how unstable the air is, the shear, the cap and the cloud base. Unstable but capped days
  say so. Plus extreme heat and hot, humid days, hot nights, frost, fog, raised dust and fire weather.
- **The days after:** a line each, and the big changes in the week (cool changes, heating up, a run of
  35° days and whether the nights stay warm).

It reads Open-Meteo's best model at that point with the same storm tiers and hazard rules as the chase
briefing (and the briefing's grids when they're already loaded). Fire weather is a rough McArthur index
with the last two days' rain, not the Fire Danger Rating. It's Radarhound's reading of the models,
not a Bureau forecast: check the Bureau's forecast and warnings when it matters. Each place costs about
three Open-Meteo calls per half hour.

## Chase briefing

📋 **Briefing** above the map (or Modes → **Chase day**, which also puts the outlook and the boundaries on
the forecast map). Pick Today, Tomorrow or the day after. It covers the map you are on: one radar's
area, or the whole country on Australia (all radars).

- **Thunderstorm outlook:** a forecast layer in the Bureau's tiers: dark green thunderstorms possible,
  light green likely, yellow severe thunderstorms possible, red severe likely, magenta dangerous storms
  possible. Each grid point and hour is rated from the model's CAPE, cap (CIN), lifted index, rain,
  0–6 km shear, helicity, STP and SCP, and the map shows the worst of the day.
- **Discussion:** where the worst storms are expected (named by the nearest towns), when they should
  start and peak, the ingredients there (CAPE, shear, helicity, cloud base, dew points, a cap), the
  storm type (pulse storms to supercells; left-movers in the south), which way they move, the hazards
  in the Bureau's words (large or giant hail, damaging winds or dry microbursts, heavy rain, a
  tornado on the worst days), the boundaries on the map, what home gets, and a **suggested target**:
  the best spot not too far from you, with the drive time and when to be there.
- **Pick target:** tap it, then the map. The card shows the distance and drive from home (or from you
  when Me is on), the tier there, when storms start and the best hour, CAPE and cap, shear, helicity,
  cloud base, STP and SCP, storm motion and hazards. **Sounding here** opens the skew-T for the target.
- **Boundaries** (Map tab, or the briefing): a brown scalloped line is a dryline (dew point 12 °C where
  it changes 3 °C or more per 100 km), orange dashes a trough and blue dashes a change (where the wind
  swings with the air converging; a change also cools), and arrows the low-level jet (850 hPa winds of
  35 knots or more). Storms tend to fire along these lines first.
- **Mesoanalysis bar** (Forecast view, under the layer menu): one tap for CAPE, CIN, SRH, STP, SCP,
  shear, dew point or the outlook, and **Now** to jump back to the current hour.

It is Radarhound's reading of one model on a 100 km grid (200 km nationally), not a Bureau forecast:
check the Bureau's thunderstorm forecast and warnings too. To stay inside Open-Meteo's free limit of
600 grid points a minute, the briefing loads the two grids it needs first and the lifted-index and
850 hPa grids a minute later.

## The cap and the heat dome

**Cap** (Map tab, on in the Chase day and Mesoanalysis modes). The cap is a warm layer of air aloft that
stops air from the ground rising into storms. Where the model's CIN (convective inhibition) is −50 J/kg
or stronger the map is hatched in violet, more heavily as it strengthens (solid hatching from −200).
The dashed violet line is the cap's edge (−50 J/kg): with daytime heating, or a trough or dryline
pushing air up, storms break through there first. The strongest capping on land is labelled. In
Forecast view, the **Cap: 700 hPa temperature** layer is the classic gauge: 700 hPa (about 3 km up) at
10 °C or more caps most summer days, 12 °C or more is a strong cap. The **CIN** and **Cap 700** buttons
are on the mesoanalysis bar.

**Heat dome** (Map tab, on in the Heat mode). A heat dome is a big ridge of high pressure aloft: the air
under it sinks, warms and dries on the way down, the sky clears and storms are shut down, so the heat
builds day after day. Radarhound draws the 5,880 m (orange) and 5,940 m (red) lines of 500 hPa height
and puts an **H** with its height on the dome's centre. In Forecast view, **Heat dome: 500 hPa height**
(or **500 hPa** on the mesoanalysis bar) shades the heights. With the heat map on, the Heat panel's
"why" starts with the dome when one sits over the map. Storms often ride around a dome's edge instead.

Hover (or tap) the map with either on for the CIN and the 500 hPa height at that spot. Both use the
forecast grids Radarhound already loads: CIN from the severe-weather grid, heights and temperatures from
the 500 and 700 hPa grids.

## Mobile mesonet

Map tab, **Mobile mesonet**. The three BoM stations nearest you (your phone's position when **Me** is on,
else a pinned point, else home), stations that reported in the last 3 hours first. For the nearest:
temperature, dew point and pressure with how much each moved in the last hour and three hours, wind and
gust, cloud base (125 m per degree between temperature and dew point), rain since 9 am, and 24-hour
charts. The other two get a one-line summary. It refetches every 5 minutes, or when you have moved 5 km.

Callouts, like a chase partner reading the instruments:
- pressure falling quickly (3 hPa in 3 hours) or fast (1.5 hPa in an hour),
- a pressure jump with cooling: a storm's gust front went through,
- the temperature crashing (5° or more within 90 minutes): outflow or a change,
- a wind change (90° or more within the hour), and whether it cooled,
- moisture surging in, or drying out fast (a dryline or trough going by),
- strong and damaging gusts, and heavy rain (10 mm in 30 minutes).

## Heat map

Map tab, **Heat map** (or the **Heat** mode, which also switches to Australia (all radars)). Every BoM
weather station's latest reading is blended into one map, over land only, faded where stations are far
apart. ▲ marks the hottest station and ▼ the coldest. **Heat shows** picks what's coloured: temperature
now, feels like, today's high so far, overnight low, change since yesterday, or dew point (mugginess).
The change since yesterday needs a day of readings: the server notes every station's temperature every
20 minutes (HEAT_HISTORY), so it fills in after Radarhound has been running for 24 hours.

The **Heat across Australia** panel answers:
- **What:** the hottest and coldest places, how many stations are at 40°+ and 35–40°, and home.
- **Who:** roughly how many people are in each heat band (45°+, 40–45, 35–40, 30–35), from GeoNames town
  populations and the temperature estimated at each town. Rough, and labelled so.
- **Why:** for the capitals, big regional towns, home and the hottest spots: whether the wind is
  carrying hotter (or cooler) air in, judged from the stations upwind, or blowing in off the sea, and
  whether a sea breeze has arrived; how hot the air mass is 1.5 km up (850 hPa); cloud; humidity and
  feels-like; the change since yesterday; and whether a cooler change or more heat is coming tomorrow.
  A summary on top says where the hottest air aloft is, who's getting a change and who's humid.
- **Heat warnings:** BoM's heatwave warnings and Radarhound's extreme heat watches.

Model numbers come from Open-Meteo: about 40 places, refreshed hourly while someone has the heat map
open (40 of the free 10,000 calls a day per refresh).

## Tropical cyclones

On by default (Map tab, **Tropical cyclones**), or the **Cyclone watch** mode (infrared satellite on the
all-Australia map). For every cyclone in the Australian region (the equator to 45°S, 85°E to 170°E, so the
Timor, Arafura and Coral seas too), or forecast to move into it, active now or in the last two days,
Radarhound draws:
- the track so far, coloured by category (Australian scale: yellow 1, orange 2 and 3, red 4, magenta 5),
- the forecast track (dashed),
- the 60, 90 and 120 km/h wind zones (yellow, orange and red shading),
- a cyclone symbol with its name, category and wind.

The **Tropical cyclones** panel lists BoM's cyclone warnings first, then each storm, nearest first: category, winds, pressure,
movement, how far it is from home, how close the forecast track brings it and when, and whether its wind
zones reach home. A 🌀 chip appears above the map while one is active near Australia.

Data comes from GDACS (the UN / EU Global Disaster Alert and Coordination System), which republishes JTWC,
BoM and the other warning centres' advisories as open data, checked every 20 minutes. JTWC and NHC give
1-minute winds; Radarhound scales them to 10-minute means for the Australian category, so categories are
approximate. Always follow BoM's warnings.

## Radarhound warnings (automated, unofficial)
After every radar poll Radarhound runs its own warning engine, in the spirit of the US National Weather
Service, for things BoM doesn't issue:
- Tornado warning: a cyclonic Doppler couplet (dV >= 100 km/h) inside a >= 50 dBZ core.
- Severe thunderstorm warning: a real >= 55 dBZ core (or >= 50 dBZ with rotation or frequent
  lightning), confirmed over two scans or by lightning (the coarse national mosaic needs lightning).
- Flash flood warning: a near-stationary >= 50 dBZ core for 30+ minutes.
Tornado warnings need the couplet on two Doppler scans in a row, and every couplet is checked as two
broad patches of opposite flow (median velocity either side), not single pixels: BoM's live Doppler
images carry streaks of top-of-scale pixels at echo edges that caused a false tornado warning near
Yanchep on 6 October 2026. A single-scan couplet still adds "Rotation detected" to a severe
thunderstorm warning.
Warnings are storm-based polygons (the cell plus where it will be in 45 minutes), list the towns in
the path, hazards (hail size class, rotation, lightning rate, slow movement), are updated every cycle
and cancelled when the storm weakens. A new warning covering home sounds an alarm and flashes.
Model watches (refreshed every 6 h from the forecast grid): tornado (STP >= 1), severe thunderstorm
(SCP >= 2), damaging wind (gusts >= 90 km/h), extreme heat (>= 40 C), fire weather (FFDI >= 50,
drought factor assumed 10). These are automated and unofficial: always follow BoM warnings.
There is a Fire danger (FFDI) forecast layer too.

## Updating

Updating swaps in the new code and rebuilds the container. Your saved data (home, radars, history,
sightings, heat history) lives in the Docker volume and is kept. Every way below keeps your own
`docker-compose.yml` too.

New settings get sensible defaults, so an old `docker-compose.yml` keeps working. To see every option,
compare yours with the [one in the repo](docker-compose.yml) or read [Configure](#configure).

### Which folder is Radarhound in?

It's the folder with `docker-compose.yml` in it, where you first ran `docker compose up`. To ask Docker
(the same line works in a Linux shell and in Windows PowerShell; add `sudo` in front on Linux if your
Docker needs it):

    docker ps --filter name=radarhound --format '{{.Names}}  {{.Label `com.docker.compose.project.working_dir`}}'

On ZimaOS it is often under `/DATA/AppData/radarhound/`.

### Linux, ZimaOS, Unraid and other NAS boxes

Over SSH. Drop `sudo` if your user can run Docker without it.

**If you installed with `git clone`:**

    cd /path/to/radarhound
    git pull
    sudo docker compose up -d --build

(If `git pull` complains about your local changes to `docker-compose.yml`, run `git stash`, `git pull`,
then `git stash pop`.)

**If you installed from a zip, or there's no git on the box** (ZimaOS has none by default):

    cd /path/to/radarhound
    sudo cp docker-compose.yml /tmp/rh-compose.yml
    curl -L https://github.com/ReverendOzmund/radarhound/archive/refs/heads/main.tar.gz | sudo tar xz --strip-components=1
    sudo cp /tmp/rh-compose.yml docker-compose.yml
    sudo docker compose up -d --build

### Windows

In PowerShell. Docker Desktop must be running.

**If you installed with `git clone`:**

    cd C:\path\to\radarhound
    git pull
    docker compose up -d --build

**If you installed from a zip:**

    cd C:\path\to\radarhound
    Remove-Item $env:TEMP\rh-new -Recurse -Force -ErrorAction SilentlyContinue
    Invoke-WebRequest https://github.com/ReverendOzmund/radarhound/archive/refs/heads/main.zip -OutFile $env:TEMP\rh.zip
    Expand-Archive $env:TEMP\rh.zip -DestinationPath $env:TEMP\rh-new -Force
    robocopy $env:TEMP\rh-new\radarhound-main . /E /XF docker-compose.yml
    docker compose up -d --build

(robocopy lists the files it copied; that's normal, not an error.)

### macOS

Same as Linux, in Terminal, without `sudo`.

### Check it worked

    docker compose ps
    docker compose logs --tail 30

The container should say `Up`, and the log should end with `Application startup complete`. Reload the
page in your browser: app files carry a fingerprint of their contents, so a normal reload picks up the
new version. If it still looks old, press Ctrl+F5 (Cmd+Shift+R on a Mac).

Docker keeps the old image around after a rebuild. To free the space: `docker image prune -f`.

### The phone app

- **Server mode** shows your server's page, so it has everything new as soon as the server is updated.
- **Phone mode** runs its own copy of the page inside the APK, so new features reach it only with a new
  APK: open `http://<server-ip>:8686/app` on the phone and tap **Download for Android** when a new one is
  out (it installs over the old one and keeps your settings).

### If something goes wrong

- `docker: 'compose' is not a docker command`: your Docker is older. Use `docker-compose` (with a dash)
  instead of `docker compose`.
- `permission denied ... docker.sock` on Linux: put `sudo` in front of the docker commands.
- `port is already allocated`: something else uses port 8686. Change the left number in `ports:` in
  `docker-compose.yml` (for example `"8687:8686"`) and open that port instead.
- The build fails part-way (network blip): run `docker compose up -d --build` again.

### Coming from wxdeck
Radarhound was called wxdeck. The old environment names (WXDECK_PASSWORD, WXDECK_WARNINGS) still work,
browser settings move across by themselves, and the server still answers the old app's links. Docker
names changed, so copy your saved data (home, radars, history) into the new volume once:

    docker compose down
    docker volume create radarhound-data
    docker run --rm -v wxdeck_wxdeck-data:/from -v radarhound-data:/to alpine sh -c "cp -a /from/. /to/"
    docker compose up -d --build

(`docker volume ls` shows the old volume's exact name if yours differs.) The Android app is a new app
(au.radarhound.app): install it, then uninstall the old wxdeck app.

### Update notices

Radarhound checks GitHub every 6 hours for a newer version. When there is one, the page shows a bar at
the bottom: **What's new and how to update** lists the changes and the exact command for your kind of
install, with a Copy button. **Later** hides it for 3 days.

The Android app checks twice a day and posts an **App updates** notification when a newer app is out;
tap it (or **Download** in the bar) to get the new APK. It installs over the old one and keeps your
settings. In phone mode the app checks GitHub itself.

Only a small `version.json` is fetched from GitHub; nothing about you or your server is sent. To turn
it off, add `UPDATE_CHECK: "off"` under `environment:` in `docker-compose.yml`. `UPDATE_URL` points it at
another `version.json` (a fork, say).

## Disk use
Your own radars keep RETENTION_HOURS of frames. Radars followed only for storms or the seamless map
keep 6 hours, and the national mosaic's source images 2 hours.

## Speed
- Press P (or Layers and settings → More → Performance overlay) for frame rate, draw and decode times, and how long each
  API call took.
- Raw volumes render on the GPU (WebGL). If the GPU turns out slower than the CPU (software
  emulation), Radarhound switches to the CPU by itself; "GPU rendering" (Layers and settings → More) forces it off.
- Radar loops arrive in one request and are decoded in a background worker, along with storm-cell
  detection and the live couplet finder, so the map never stalls.
- Satellite images are WebP (about 8x smaller), forecast grids and lightning come as compact binary,
  and on https or localhost the app shell is cached so Radarhound opens instantly.

## Seamless all-Australia radar
"Australia (all radars)" is now one linked map. Zoomed out you see the 5 km national mosaic; zoom in
anywhere and Radarhound pulls the live loops of the radars in view (128 km near each radar, 256 km filling
the gaps between them) and blends them on the GPU, each reprojected so neighbouring radars line up,
with the nearest radar winning where they overlap. Radars are followed in the background for 2 hours
as you pan. The readout names the radar it's reading from. Turn it off with "Seamless national" in
Layers and settings → Radar. Single-radar modes picked from the national map use the radar nearest to where you're
looking, and the national map stays one pane (extra panes would only repeat the same mosaic).

## Storm threats: supercell and tornado ratings
Every storm with a 50+ dBZ core gets two plain ratings, Supercell and Tornado (low / moderate / high),
shown on Radarhound warnings, in the Storm threats panel and as tags on the map, with a "Why" list:
- Environment at the storm: SCP, STP, 0-6 km shear, 0-1 km helicity and cloud-base height. Around
  active storms Radarhound fetches a fine 50 km model grid (refreshed every 3 hours).
- What the radar shows: core size, how long the storm has lasted, whether it moves left of the mean
  wind (classic Southern Hemisphere supercell motion), lightning rate, and rotation on Doppler.
- The national mosaic has no Doppler, so storms seen only there say "rotation unknown". Radarhound then
  follows the nearest BoM radar automatically (when it is within 150 km and the storm is warned, has
  lightning or rates moderate+), and each card has an "Open <radar> radar (Doppler)" button that
  switches to that radar's live reflectivity and Doppler side by side, zoomed onto the storm.
- The radar menu now lists every BoM radar; picking one follows it (128 km + Doppler) for 3 hours.
- "Tornado watch" (live) mode jumps straight to the radar nearest the highest-rated storm.

## Views
The switch at the top of the map picks Radar, Both (satellite under radar) or Satellite. Satellite view
has its own 10-minute Himawari loop and zooms out to a ~3000 km regional view with coastlines.
The Lightning button (or L) toggles strikes. Satellite channel and opacity are in Layers and settings → Satellite.
Infrared and water vapour channels show the brightness temperature under the cursor (cloud-top
temperature over cloud). Himawari skips the 02:40 UTC scan every day, so that frame is never there.

## Panes and tools
The 1 / 2 / 4 switch splits the map into synced panes (same time, zoom and cursor). Pane 1 follows the
tabs and product menu; the others have their own picker in their bottom-left corner.
Click to pin a point (its readout stays in the side panel), Shift+drag or the Ruler button to measure
distance and bearing, Esc clears. Press ? for all shortcuts.

## Raw volume mode
Click "Raw volume". Pick a day (the archive is published daily, so the newest is usually yesterday),
then scrub or play through the 5-minute scans. Each scan is about 5 MB and is downloaded on first view,
then cached. Products: reflectivity (raw and clutter-removed), dealiased and raw velocity, spectrum width,
ZDR, CC, KDP, PHIDP. The readout shows exact gate values and beam height.

Storm-relative velocity (SRV) subtracts the storm motion you set ("storm motion toward ° at km/h")
from the dealiased velocity, which makes rotation couplets much easier to see.

Whole-volume products (computed on the server on a 1 km grid, cached per scan): composite reflectivity,
echo tops (18 and 45 dBZ), VIL, MESH hail size, probability of severe hail, and low-level rotation
(cyclonic azimuthal shear from dealiased velocity in the lowest 3 km; 8+ is mesocyclone strength). MESH/POSH use the freezing
level and -20 C height from Open-Meteo's historical forecasts for that hour (shown in the status line).

Cross-sections: press X (or the Section button), then drag a line A to B on the map. The panel shows
a vertical slice through all tilts for any product, with the 0 C and -20 C heights marked, and follows
the loop as you play.

Keys: space play/pause, left/right step, up/down change tilt, R reflectivity, V velocity, S storm-relative velocity. X cross-section tool.

## Notes
- Values under the cursor come from the colour of BoM's rendered image, so dBZ is approximate
  (BoM rain-rate levels converted with Z = 200R^1.6). True per-gate values need raw volume data.
- Live mode keys: space = play/pause, arrow keys = step frames. Scroll to zoom, drag to pan.
- Blitzortung data is for private, non-commercial use only. Turn it off with LIGHTNING: "off" if this goes public.
- BoM imagery is © Commonwealth of Australia. Fine for personal use; check BoM's copyright
  terms before making anything public.
