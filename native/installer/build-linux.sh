#!/usr/bin/env bash
#
# native/installer/build-linux.sh — synz-<version>-linux-<arch>.tar.gz, a self-contained install.
#
#   build-linux.sh <x86_64|aarch64> <bundle-dir> <outdir>
#
# The archive holds Node.js (node.lock), synz, the native runtime (crun,
# tnc-shim, busybox) and install.sh, which puts it under /opt/synz, links
# /usr/local/bin/synz, sets up the runtime, creates the tnc-dock group and
# installs the systemd unit. Users run:
#   tar -xzf synz-*-linux-*.tar.gz && sudo ./synz/install.sh
#
set -euo pipefail
source "$(dirname "$0")/common.sh"

ARCH="${1:?usage: build-linux.sh <x86_64|aarch64> <bundle-dir> <outdir>}"
BUNDLE="$(cd "${2:?bundle dir required}" && pwd)"
OUT="${3:?outdir required}"
mkdir -p "$OUT"; OUT="$(cd "$OUT" && pwd)"
case "$ARCH" in x86_64) NODE_KEY=linux-x64 ;; aarch64) NODE_KEY=linux-arm64 ;; *) echo "unknown arch $ARCH" >&2; exit 1 ;; esac
VERSION="$(node -p "require('$ROOT/package.json').version")"
WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT
DEST="$WORK/synz"

mkdir -p "$DEST/node"
tar -xJf "$(fetch_node "$NODE_KEY")" -C "$DEST/node" --strip-components 1
rm -rf "$DEST/node/include" "$DEST/node/share" "$DEST/node/lib/node_modules/npm" "$DEST/node/bin/npm" "$DEST/node/bin/npx" "$DEST/node/bin/corepack"
stage_cli "$DEST/cli"
stage_runtime "$BUNDLE" "$DEST/runtime" "tnc-shim-linux-$ARCH" "crun-linux-$ARCH" "tnc-busybox-linux-$ARCH"
cp "$ROOT/native/installer/linux-install.sh" "$DEST/install.sh"
chmod 755 "$DEST/install.sh"
# built on a Mac, bsdtar would add macOS metadata that GNU tar warns about on every extract
TAR_FLAGS=(); [[ "$(uname -s)" == Darwin ]] && TAR_FLAGS=(--no-xattrs --no-mac-metadata)
tar ${TAR_FLAGS[@]+"${TAR_FLAGS[@]}"} -C "$WORK" -czf "$OUT/synz-$VERSION-linux-$ARCH.tar.gz" synz
echo "✓ $OUT/synz-$VERSION-linux-$ARCH.tar.gz"
