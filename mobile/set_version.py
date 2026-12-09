"""Copy the version in app/static/version.json into the Android build and the app's user agent.

    python3 mobile/set_version.py

"app" is the version of the APK in app/static/downloads, so only raise it in the same commit as the
new signed APK: servers and phones offer that APK to anyone on an older app. Run this after changing
version.json (and before building the APK). The versionCode goes up by one each
time the app version changes, so Android installs the new APK over the old one.
"""
import json
import re
from pathlib import Path

root = Path(__file__).resolve().parent.parent
info = json.loads((root / "app/static/version.json").read_text(encoding="utf-8"))
app_ver = info["app"]

gradle = root / "mobile/android/app/build.gradle"
g = gradle.read_text(encoding="utf-8")
old_name = re.search(r'versionName "([^"]+)"', g).group(1)
if old_name != app_ver:
    code = int(re.search(r"versionCode (\d+)", g).group(1)) + 1
    g = re.sub(r"versionCode \d+", f"versionCode {code}", g, count=1)
    g = re.sub(r'versionName "[^"]+"', f'versionName "{app_ver}"', g, count=1)
    gradle.write_text(g, encoding="utf-8")
    print(f"Android app {old_name} -> {app_ver} (versionCode {code})")
else:
    print(f"Android app already {app_ver}")

cap = root / "mobile/capacitor.config.json"
c = json.loads(cap.read_text(encoding="utf-8"))
c.setdefault("android", {})["appendUserAgent"] = f"radarhound-app/{app_ver}"   # the page reads the app's version from this
cap.write_text(json.dumps(c, indent=2) + "\n", encoding="utf-8")
