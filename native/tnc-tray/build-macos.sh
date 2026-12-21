#!/usr/bin/env bash
#
# native/tnc-tray/build-macos.sh — builds Thinknsh.app, the menu-bar app (Intel + Apple Silicon).
#
#   build-macos.sh <outdir>         <outdir>/Thinknsh.app
#
# Signing: TNC_SIGN_IDENTITY="Developer ID Application: …" signs with the
# hardened runtime (needed for notarization); without it the app is signed ad hoc.
#
set -euo pipefail

HERE="$(cd "$(dirname "$0")" && pwd)"
OUT="${1:?usage: build-macos.sh <outdir>}"
VERSION="${TNC_APP_VERSION:-$(node -p "require('$HERE/../../package.json').version" 2>/dev/null || echo 0.0.0)}"
mkdir -p "$OUT"
OUT="$(cd "$OUT" && pwd)"
APP="$OUT/Thinknsh.app"
WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT

rm -rf "$APP"
mkdir -p "$APP/Contents/MacOS" "$APP/Contents/Resources"

for arch in arm64 x86_64; do
  xcrun swiftc -O -target "$arch-apple-macos13" -o "$WORK/tray-$arch" "$HERE/main.swift"
done
lipo -create -output "$APP/Contents/MacOS/thinknsh-tray" "$WORK/tray-arm64" "$WORK/tray-x86_64"
# ThinkNCollab icons (native/brand, made by make-icons.py): the app icon and the menu bar template
for f in AppIcon.icns menubar.png menubar@2x.png; do
  cp "$HERE/../brand/$f" "$APP/Contents/Resources/$f"
done

cat > "$APP/Contents/Info.plist" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleName</key><string>Thinknsh</string>
  <key>CFBundleDisplayName</key><string>Thinknsh</string>
  <key>CFBundleIdentifier</key><string>com.thinkncollab.thinknsh</string>
  <key>CFBundleExecutable</key><string>thinknsh-tray</string>
  <key>CFBundlePackageType</key><string>APPL</string>
  <key>CFBundleIconFile</key><string>AppIcon</string>
  <key>CFBundleShortVersionString</key><string>${VERSION}</string>
  <key>CFBundleVersion</key><string>${VERSION}</string>
  <key>LSMinimumSystemVersion</key><string>13.0</string>
  <key>LSUIElement</key><true/>
  <key>NSHighResolutionCapable</key><true/>
  <key>NSAppleEventsUsageDescription</key><string>Opens Terminal windows for container logs and shells.</string>
</dict>
</plist>
PLIST

if [[ -n "${TNC_SIGN_IDENTITY:-}" ]]; then
  codesign --force --options runtime --timestamp --sign "$TNC_SIGN_IDENTITY" "$APP"
else
  codesign --force --sign - "$APP"
fi
echo "✓ $APP"
