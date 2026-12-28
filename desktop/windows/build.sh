#!/usr/bin/env bash
# Build RadarhoundSetup.exe (the Windows app) on Linux, macOS or in GitHub Actions. Needs Go, Python 3 with
# pip and Pillow, curl and unzip; it downloads Windows' embeddable Python and the Windows builds of
# Radarhound's packages, so no Windows machine is needed.
#
#   desktop/windows/build.sh            ->  desktop/windows/build/RadarhoundSetup.exe
set -euo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
SRC="$(cd "$HERE/../.." && pwd)"
PYVER=3.12.10
OUT="$HERE/build"
PAY="$OUT/payload"
VERSION="$(python3 -c "import json;print(json.load(open('$SRC/app/static/version.json'))['version'])")"
echo "Radarhound $VERSION for Windows"

rm -rf "$PAY" && mkdir -p "$PAY/python" "$OUT/cache"

# ---- Python, embeddable (no installer, nothing in the registry)
ZIP="$OUT/cache/python-$PYVER-embed-amd64.zip"
[ -s "$ZIP" ] || curl -fsSL -o "$ZIP" "https://www.python.org/ftp/python/$PYVER/python-$PYVER-embed-amd64.zip"
unzip -q "$ZIP" -d "$PAY/python"
mv "$PAY/python/python.exe" "$PAY/python/radarhound-server.exe"
rm -f "$PAY/python/pythonw.exe"
# where Python looks for code: its own zip, its folder, the packages, and the folder above (Radarhound's app\)
printf 'python312.zip\r\n.\r\nLib\\site-packages\r\n..\r\nimport site\r\n' > "$PAY/python/python312._pth"

# ---- the packages, as Windows builds. pip judges "only on Windows/Linux" markers by this machine, so the
# list is spelled out: uvicorn without [standard]'s uvloop (Linux only), with what Windows needs.
REQ="$OUT/req-win.txt"
sed -E 's/^uvicorn\[standard\]/uvicorn/' "$SRC/requirements.txt" > "$REQ"
printf 'httptools\ncolorama\ntzdata\n' >> "$REQ"
python3 -m pip install --quiet --disable-pip-version-check --no-warn-conflicts --target "$PAY/python/Lib/site-packages" \
  --platform win_amd64 --only-binary=:all: --python-version 3.12 --implementation cp -r "$REQ"
SP="$PAY/python/Lib/site-packages"
find "$SP" -depth -type d \( -name tests -o -name __pycache__ \) -path "*/site-packages/*" -exec rm -rf {} +
rm -rf "$SP/bin"
# onnxruntime (the alert voice) needs the C++ runtime; scipy carries a copy, so put one where Windows looks first
MSVCP="$(find "$SP" -iname 'msvcp140*.dll' | head -1)"
[ -n "$MSVCP" ] && cp "$MSVCP" "$PAY/python/msvcp140.dll"

# ---- Radarhound itself
mkdir -p "$PAY/app"
( cd "$SRC" && tar --exclude=__pycache__ --exclude='*.pyc' -cf - app ) | tar -xf - -C "$PAY"
cp "$SRC/requirements.txt" "$PAY/requirements.txt"

# ---- icon and manifest into the two programs
python3 - "$SRC/app/static/icon-512.png" "$OUT/radarhound.ico" <<'PY'
import sys
from PIL import Image
Image.open(sys.argv[1]).convert("RGBA").save(sys.argv[2], sizes=[(16, 16), (24, 24), (32, 32), (48, 48), (64, 64), (128, 128), (256, 256)])
PY
cd "$HERE"
RSRC="$(command -v rsrc || echo "$(go env GOPATH)/bin/rsrc")"
[ -x "$RSRC" ] || go install github.com/akavel/rsrc@v0.10.2
for c in radarhound shell setup; do
  "$RSRC" -arch amd64 -ico "$OUT/radarhound.ico" -manifest radarhound.manifest -o "cmd/$c/rsrc_windows_amd64.syso" >/dev/null
done

export GOOS=windows GOARCH=amd64 CGO_ENABLED=0
go build -trimpath -ldflags "-H windowsgui -s -w" -o "$PAY/Radarhound.exe" ./cmd/radarhound
# the app window itself (WebView2; Radarhound.exe opens it when it's there)
go build -trimpath -ldflags "-H windowsgui -s -w" -o "$PAY/radarhound-shell.exe" ./cmd/shell

# ---- everything into the installer
rm -f cmd/setup/payload.zip
( cd "$PAY" && python3 - <<'PY'
import os, zipfile
with zipfile.ZipFile("../../cmd/setup/payload.zip", "w", zipfile.ZIP_DEFLATED, compresslevel=9) as z:
    for d, _, files in os.walk("."):
        for f in sorted(files):
            p = os.path.join(d, f)
            z.write(p, os.path.relpath(p, ".").replace(os.sep, "/"))
PY
)
go build -trimpath -ldflags "-H windowsgui -s -w -X main.version=$VERSION" -o "$OUT/RadarhoundSetup.exe" ./cmd/setup
rm -f cmd/setup/payload.zip cmd/*/rsrc_windows_amd64.syso
ls -la "$OUT/RadarhoundSetup.exe"
echo "Done: $OUT/RadarhoundSetup.exe"
