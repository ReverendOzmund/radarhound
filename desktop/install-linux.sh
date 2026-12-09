#!/usr/bin/env bash
# Radarhound as a desktop app on Linux (Bazzite, Fedora, SteamOS, Ubuntu, Mint, Arch...).
#
#   ./desktop/install-linux.sh              build the server and add Radarhound to the app menu and desktop
#   ./desktop/install-linux.sh --uninstall  take the icons and launcher away (your data and settings stay)
#
# The icon starts the Radarhound server in Podman (or Docker) if it isn't running, waits for it, and opens
# Radarhound in its own window (Chromium, Chrome, Brave, Edge or Vivaldi app window; any other browser
# opens it as a tab). The server keeps running after you close the window, so the phone app, alerts and
# the radar history keep working; right-click the icon for "Stop the server" and "Update Radarhound".
set -euo pipefail

SRC="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
BIN="$HOME/.local/bin/radarhound"
APPS="${XDG_DATA_HOME:-$HOME/.local/share}/applications"
ICONS="${XDG_DATA_HOME:-$HOME/.local/share}/icons/hicolor"
DESKTOP_DIR="$(xdg-user-dir DESKTOP 2>/dev/null || echo "$HOME/Desktop")"

if [ "${1:-}" = "--uninstall" ]; then
  rm -f "$BIN" "$APPS/radarhound.desktop" "$DESKTOP_DIR/radarhound.desktop" \
        "$ICONS/512x512/apps/radarhound.png" "$ICONS/192x192/apps/radarhound.png"
  update-desktop-database "$APPS" >/dev/null 2>&1 || true
  echo "Radarhound's icons and launcher are gone. The server container and your data are still there:"
  echo "  podman rm -f radarhound && podman volume rm radarhound-data    (removes those too)"
  exit 0
fi

if command -v podman >/dev/null 2>&1; then ENGINE=podman
elif command -v docker >/dev/null 2>&1; then ENGINE=docker
else
  echo "Radarhound needs Podman or Docker. Bazzite, Fedora and SteamOS-based systems have Podman already;"
  echo "on Ubuntu or Mint: sudo apt install podman"
  exit 1
fi

TZ_NAME="$(timedatectl show -p Timezone --value 2>/dev/null || true)"
[ -n "$TZ_NAME" ] || TZ_NAME="$(readlink /etc/localtime 2>/dev/null | sed 's#.*/zoneinfo/##')"
case "$TZ_NAME" in Australia/*) ;; *) TZ_NAME="Australia/Perth" ;; esac

echo "Building the Radarhound server with $ENGINE (a few minutes the first time)..."
"$ENGINE" build -t radarhound "$SRC"

# ---------------------------------------------------------------- the launcher
mkdir -p "$(dirname "$BIN")" "$APPS" "$ICONS/512x512/apps" "$ICONS/192x192/apps"
cat > "$BIN" <<LAUNCHER
#!/usr/bin/env bash
# Radarhound launcher (written by desktop/install-linux.sh). radarhound [open|stop|update|logs]
SRC="$SRC"
ENGINE="$ENGINE"
TZ_NAME="$TZ_NAME"
URL="http://127.0.0.1:8686"
LAUNCHER
cat >> "$BIN" <<'LAUNCHER'
say() { command -v notify-send >/dev/null 2>&1 && notify-send -a Radarhound -i radarhound "Radarhound" "$1"; echo "$1"; }
running() { [ "$("$ENGINE" inspect -f '{{.State.Running}}' radarhound 2>/dev/null)" = "true" ]; }
create() {
  "$ENGINE" run -d --name radarhound --restart=always -p 8686:8686 -v radarhound-data:/data -e TZ_NAME="$TZ_NAME" -e RADARHOUND_INSTALL=desktop radarhound >/dev/null
}
start() {
  running && return 0
  if "$ENGINE" inspect radarhound >/dev/null 2>&1; then "$ENGINE" start radarhound >/dev/null; else create; fi
}
ready() { curl -fs -o /dev/null --max-time 2 "$URL/api/config"; }
wait_ready() {
  for _ in $(seq 1 60); do ready && return 0; sleep 1; done
  say "The server didn't answer within a minute. See what it says with: radarhound logs"
  return 1
}
open_window() {
  local b id
  for b in chromium chromium-browser google-chrome google-chrome-stable brave brave-browser microsoft-edge microsoft-edge-stable vivaldi; do
    if command -v "$b" >/dev/null 2>&1; then exec "$b" --app="$URL" >/dev/null 2>&1; fi
  done
  if command -v flatpak >/dev/null 2>&1; then
    for id in org.chromium.Chromium com.google.Chrome com.brave.Browser com.microsoft.Edge com.vivaldi.Vivaldi io.github.ungoogled_software.ungoogled_chromium; do
      if flatpak info "$id" >/dev/null 2>&1; then exec flatpak run "$id" --app="$URL" >/dev/null 2>&1; fi
    done
  fi
  exec xdg-open "$URL"
}
case "${1:-open}" in
  open)
    if ! running || ! ready; then
      say "Starting the Radarhound server..."
      start || { say "Couldn't start the server. See: radarhound logs"; exit 1; }
      wait_ready || exit 1
    fi
    open_window ;;
  stop)
    "$ENGINE" stop radarhound >/dev/null 2>&1 && say "Radarhound server stopped. The icon starts it again." ;;
  update)
    say "Updating Radarhound (this takes a few minutes)..."
    cd "$SRC" || exit 1
    if [ -d .git ]; then git pull --ff-only || { say "git pull failed: update by hand in $SRC"; exit 1; }; fi
    "$ENGINE" build -t radarhound . || { say "The build failed. Run 'radarhound update' in a terminal to see why."; exit 1; }
    "$ENGINE" rm -f radarhound >/dev/null 2>&1
    create && wait_ready && say "Radarhound is up to date." ;;
  logs)
    exec "$ENGINE" logs -f --tail 100 radarhound ;;
  *)
    echo "radarhound [open|stop|update|logs]"; exit 2 ;;
esac
LAUNCHER
chmod +x "$BIN"

# ---------------------------------------------------------------- icon and menu entry
cp "$SRC/app/static/icon-512.png" "$ICONS/512x512/apps/radarhound.png"
cp "$SRC/app/static/icon-192.png" "$ICONS/192x192/apps/radarhound.png"
cat > "$APPS/radarhound.desktop" <<DESKTOP
[Desktop Entry]
Type=Application
Name=Radarhound
GenericName=Weather radar
Comment=Australian radar, forecasts, warnings and storm tools
Exec=$BIN open
Icon=radarhound
Terminal=false
Categories=Utility;Science;Education;
Keywords=radar;weather;storm;BoM;forecast;lightning;cyclone;
Actions=update;stop;logs;

[Desktop Action update]
Name=Update Radarhound
Exec=$BIN update

[Desktop Action stop]
Name=Stop the server
Exec=$BIN stop

[Desktop Action logs]
Name=Server log
Exec=$BIN logs
Terminal=true
DESKTOP
chmod +x "$APPS/radarhound.desktop"
update-desktop-database "$APPS" >/dev/null 2>&1 || true
gtk-update-icon-cache -q "$ICONS" >/dev/null 2>&1 || true
if [ -d "$DESKTOP_DIR" ]; then
  cp "$APPS/radarhound.desktop" "$DESKTOP_DIR/radarhound.desktop"
  chmod +x "$DESKTOP_DIR/radarhound.desktop"
  gio set "$DESKTOP_DIR/radarhound.desktop" metadata::trusted true >/dev/null 2>&1 || true
fi

# ---------------------------------------------------------------- start the new build (replacing any older container)
"$ENGINE" rm -f radarhound >/dev/null 2>&1 || true
"$ENGINE" run -d --name radarhound --restart=always -p 8686:8686 -v radarhound-data:/data -e TZ_NAME="$TZ_NAME" -e RADARHOUND_INSTALL=desktop radarhound >/dev/null

# ---------------------------------------------------------------- keep the server running across reboots
if [ "$ENGINE" = podman ]; then
  systemctl --user enable podman-restart.service >/dev/null 2>&1 || true
fi

echo
echo "Done. Radarhound is in your app menu and on your desktop."
echo "  Its own window needs a Chromium-type browser (Chromium, Chrome, Brave, Edge, Vivaldi); otherwise it opens in your browser."
echo "  Right-click the icon for Update Radarhound, Stop the server and Server log."
echo "  From a terminal: radarhound [open|stop|update|logs]"
if [ "$ENGINE" = podman ]; then
  echo "  To have the server start at boot before you log in (for the phone app and alerts): sudo loginctl enable-linger \$USER"
fi
