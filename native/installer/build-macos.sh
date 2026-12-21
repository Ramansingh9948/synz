#!/usr/bin/env bash
#
# native/installer/build-macos.sh — SYNZ.pkg and SYNZ.dmg for macOS (Apple Silicon + Intel).
#
#   build-macos.sh <bundle-dir> <outdir>
#
# <bundle-dir> is a runtime bundle (native/bundle/build.sh output with manifest.json).
# The package installs /Applications/SYNZ.app, which carries everything:
#   Contents/MacOS/thinknsh-tray     the menu-bar app
#   Contents/Resources/node/         Node.js (universal binary from node.lock)
#   Contents/Resources/cli/          synz
#   Contents/Resources/runtime/      the Linux VM image and tnc-vz for `dock setup --from`
#   Contents/Resources/bin/synz  the command, linked into /usr/local/bin
# and its postinstall sets up the runtime, auto-start and the menu-bar app for
# the user who installs it. No Node.js or npm needed on the machine.
#
# Signing and notarization (all optional; without them the build is ad hoc):
#   TNC_SIGN_IDENTITY       "Developer ID Application: …"  signs node, tnc-vz and the app (hardened runtime)
#   TNC_INSTALLER_IDENTITY  "Developer ID Installer: …"    signs the .pkg
#   TNC_NOTARY_PROFILE      a notarytool keychain profile   notarizes and staples the .pkg and .dmg
#
set -euo pipefail
source "$(dirname "$0")/common.sh"

BUNDLE="$(cd "${1:?usage: build-macos.sh <bundle-dir> <outdir>}" && pwd)"
OUT="${2:?outdir required}"
mkdir -p "$OUT"; OUT="$(cd "$OUT" && pwd)"
[[ "$(uname -s)" == Darwin ]] || { echo "the macOS installer is built on macOS" >&2; exit 1; }
VERSION="$(node -p "require('$ROOT/package.json').version")"
WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT

echo "▸ menu-bar app"
"$ROOT/native/tnc-tray/build-macos.sh" "$WORK" >/dev/null
APP="$WORK/SYNZ.app"
RES="$APP/Contents/Resources"

echo "▸ Node.js (universal)"
for a in arm64 x64; do
  mkdir -p "$WORK/node-$a"
  tar -xzf "$(fetch_node "darwin-$a")" -C "$WORK/node-$a" --strip-components 1
done
mkdir -p "$RES/node/bin"
lipo -create -output "$RES/node/bin/node" "$WORK/node-arm64/bin/node" "$WORK/node-x64/bin/node"
cp "$WORK/node-arm64/LICENSE" "$RES/node/LICENSE"

echo "▸ synz"
stage_cli "$RES/cli"

echo "▸ runtime"
stage_runtime "$BUNDLE" "$RES/runtime" tnc-dock-vm-aarch64.tar.gz tnc-dock-vm-x86_64.tar.gz tnc-vz-darwin-universal

mkdir -p "$RES/bin"
cat > "$RES/bin/synz" <<'SH'
#!/bin/sh
# synz, from SYNZ.app (the app's own Node.js and CLI)
APP="$(cd "$(dirname "$(readlink -f "$0" 2>/dev/null || echo "$0")")/../../.." && pwd)"
exec "$APP/Contents/Resources/node/bin/node" "$APP/Contents/Resources/cli/bin/synz.js" "$@"
SH
chmod 755 "$RES/bin/synz"

if [[ -n "${TNC_SIGN_IDENTITY:-}" ]]; then
  echo "▸ signing with $TNC_SIGN_IDENTITY"
  codesign --force --options runtime --timestamp --entitlements "$ROOT/native/installer/node.entitlements" --sign "$TNC_SIGN_IDENTITY" "$RES/node/bin/node"
  codesign --force --options runtime --timestamp --entitlements "$ROOT/native/tnc-vz/entitlements.plist" --sign "$TNC_SIGN_IDENTITY" "$RES/runtime/tnc-vz-darwin-universal"
  codesign --force --options runtime --timestamp --sign "$TNC_SIGN_IDENTITY" "$APP"
else
  codesign --force --entitlements "$ROOT/native/installer/node.entitlements" --sign - "$RES/node/bin/node"
  codesign --force --sign - "$APP"
fi

echo "▸ package"
mkdir -p "$WORK/root/Applications" "$WORK/scripts"
mv "$APP" "$WORK/root/Applications/"
cp "$ROOT/native/installer/macos-postinstall.sh" "$WORK/scripts/postinstall"
chmod 755 "$WORK/scripts/postinstall"
pkgbuild --root "$WORK/root" --scripts "$WORK/scripts" --identifier com.thinkncollab.synz \
  --version "$VERSION" --install-location / "$WORK/synz-component.pkg" >/dev/null
SIGN_PKG=()
[[ -n "${TNC_INSTALLER_IDENTITY:-}" ]] && SIGN_PKG=(--sign "$TNC_INSTALLER_IDENTITY" --timestamp)
productbuild --package "$WORK/synz-component.pkg" ${SIGN_PKG[@]+"${SIGN_PKG[@]}"} "$OUT/SYNZ-$VERSION.pkg" >/dev/null

notarize() {
  [[ -n "${TNC_NOTARY_PROFILE:-}" ]] || return 0
  xcrun notarytool submit "$1" --keychain-profile "$TNC_NOTARY_PROFILE" --wait
  xcrun stapler staple "$1"
}
notarize "$OUT/SYNZ-$VERSION.pkg"

echo "▸ disk image"
mkdir -p "$WORK/dmg"
cp "$OUT/SYNZ-$VERSION.pkg" "$WORK/dmg/Install SYNZ.pkg"
hdiutil create -quiet -volname "SYNZ $VERSION" -srcfolder "$WORK/dmg" -ov -format UDZO "$OUT/SYNZ-$VERSION.dmg"
[[ -n "${TNC_SIGN_IDENTITY:-}" ]] && codesign --force --timestamp --sign "$TNC_SIGN_IDENTITY" "$OUT/SYNZ-$VERSION.dmg"
notarize "$OUT/SYNZ-$VERSION.dmg"

echo "✓ $OUT/SYNZ-$VERSION.pkg"
echo "✓ $OUT/SYNZ-$VERSION.dmg"
