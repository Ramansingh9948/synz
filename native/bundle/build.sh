#!/usr/bin/env bash
#
# native/bundle/build.sh — builds the dock runtime bundles from pinned inputs.
#
#   build.sh <x86_64|aarch64> <outdir>   Linux-side artifacts for one architecture:
#       tnc-dock-vm-<arch>.tar.gz    vmlinuz + initramfs.img for the macOS MicroVM
#       tnc-dock-wsl-<arch>.tar.gz   rootfs for the Windows WSL2 distro "tnc-dock"
#       tnc-shim-linux-<arch>        static supervisor for native Linux
#       tnc-busybox-linux-<arch>     static busybox for cp on native Linux
#       crun-linux-<arch>            static OCI runtime (pinned crun release) for native Linux
#   build.sh darwin <outdir>              tnc-vz-darwin-universal and tnc-tray-darwin-universal.tar.gz
#                                         (the menu-bar app), Intel + Apple Silicon; macOS only
#   build.sh manifest <outdir> <version>  manifest.json with sha256 of everything in outdir
#
# Inputs: native/bundle/bundle.lock (sha256-pinned). Tools: zig, unsquashfs,
# python3, cpio, gzip, tar, shasum, curl (clang + codesign for darwin).
#
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
LOCK="$ROOT/native/bundle/bundle.lock"
PY="python3 -I $ROOT/native/bundle/bundle.py"
CACHE="${TNC_BUNDLE_CACHE:-$HOME/.tnc/cache/dock-artifacts}"
TARGET="${1:?usage: build.sh <x86_64|aarch64|darwin|manifest> <outdir> [version]}"
OUT="${2:?outdir required}"
mkdir -p "$OUT"
OUT="$(cd "$OUT" && pwd)"

sha() { shasum -a 256 "$1" | cut -d' ' -f1; }

# fetch <arch> <name> → path in cache, verified against the lock
fetch() {
  local arch="$1" name="$2" line sum url file
  line="$(awk -v a="$arch" -v n="$name" '$1=="base" && $2==a && $3==n' "$LOCK")"
  [[ -n "$line" ]] || { echo "not pinned: $arch $name" >&2; exit 1; }
  sum="$(echo "$line" | awk '{print $4}')"; url="$(echo "$line" | awk '{print $5}')"
  file="$CACHE/$arch/$name"
  mkdir -p "$CACHE/$arch"
  if [[ ! -f "$file" || "$(sha "$file")" != "$sum" ]]; then curl -fsSL -o "$file.part" "$url"; mv "$file.part" "$file"; fi
  [[ "$(sha "$file")" == "$sum" ]] || { echo "sha256 mismatch: $file" >&2; rm -f "$file"; exit 1; }
  echo "$file"
}

fetch_apks() {
  local arch="$1" dir="$CACHE/$arch/apk"
  mkdir -p "$dir"
  awk -v a="$arch" '$1=="apk" && $2==a {print $3, $4}' "$LOCK" | while read -r pkg sum; do
    local f="$dir/$pkg.apk"
    if [[ ! -f "$f" || "$(sha "$f")" != "$sum" ]]; then
      curl -fsSL -o "$f.part" "https://dl-cdn.alpinelinux.org/alpine/v3.20/main/$arch/$pkg.apk"; mv "$f.part" "$f"
    fi
    [[ "$(sha "$f")" == "$sum" ]] || { echo "sha256 mismatch: $f" >&2; rm -f "$f"; exit 1; }
    echo "$f"
  done
}

build_arch() {
  local arch="$1" work
  # $TMPDIR named explicitly: macOS mktemp -d does not always honour it
  work="$(mktemp -d "${TMPDIR:-/tmp}/tnc-bundle.XXXXXX")"
  trap 'rm -rf "$work"' RETURN
  # Linux images hold files whose names differ only by case (iptables' libxt_MARK.so and
  # libxt_mark.so): on a case-insensitive disk (macOS by default) one would silently replace the other
  touch "$work/.case-A"
  if [[ -e "$work/.case-a" ]]; then
    echo "$work is on a case-insensitive disk; build there and files go missing." >&2
    echo "Set TMPDIR to a case-sensitive volume, e.g.: hdiutil create -size 4g -fs 'Case-sensitive APFS' -type SPARSE -volname tncbuild /tmp/tncbuild && hdiutil attach /tmp/tncbuild.sparseimage, then TMPDIR=/Volumes/tncbuild" >&2
    exit 1
  fi
  rm -f "$work/.case-A"
  export ZIG_GLOBAL_CACHE_DIR="$CACHE/zig"

  echo "▸ [$arch] building guest-init and tnc-shim"
  zig cc -target "$arch-linux-musl" -static -O2 -o "$work/tnc-init" "$ROOT/native/tnc-vz/guest-init.c" -lpthread
  zig cc -target "$arch-linux-musl" -static -O2 -o "$work/tnc-shim" "$ROOT/native/tnc-shim/shim.c"
  install -m 0755 "$work/tnc-shim" "$OUT/tnc-shim-linux-$arch"

  local vmlinuz initramfs modloop minirootfs crun apks
  vmlinuz="$(fetch "$arch" vmlinuz-virt)"; initramfs="$(fetch "$arch" initramfs-virt)"
  modloop="$(fetch "$arch" modloop-virt)"; minirootfs="$(fetch "$arch" minirootfs.tar.gz)"
  crun="$(fetch "$arch" crun)"
  apks="$(fetch_apks "$arch")"
  install -m 0755 "$crun" "$OUT/crun-linux-$arch"

  # ── macOS MicroVM image ──────────────────────────────────────────────────
  echo "▸ [$arch] MicroVM image"
  mkdir -p "$work/vm/root" "$work/modloop"
  $PY kernel "$vmlinuz" "$work/vm/vmlinuz"
  ( cd "$work/vm/root" && gzip -dc "$initramfs" | cpio -id --quiet 2>/dev/null )
  # shellcheck disable=SC2086
  $PY apks "$work/vm/root" $apks
  unsquashfs -q -f -d "$work/modloop" "$modloop" >/dev/null
  local kver
  kver="$(ls "$work/modloop/modules" | head -1)"
  mkdir -p "$work/vm/root/lib/modules/extra" "$work/vm/root/etc/tnc"
  : > "$work/vm/root/etc/tnc/modules.load"
  # shellcheck disable=SC2046
  $PY modules "$work/modloop" "$kver" $(awk '$1=="module" {for (i=2;i<=NF;i++) print $i}' "$LOCK") | while read -r rel; do
    cp "$work/modloop/modules/$kver/$rel" "$work/vm/root/lib/modules/extra/"
    echo "/lib/modules/extra/$(basename "$rel")" >> "$work/vm/root/etc/tnc/modules.load"
  done
  # static busybox (busybox-static apk): cp runs it chrooted into containers
  install -m 0755 "$work/vm/root/bin/busybox.static" "$OUT/tnc-busybox-linux-$arch"
  install -m 0755 "$work/tnc-init" "$work/vm/root/sbin/tnc-init"
  install -m 0755 "$work/tnc-shim" "$work/vm/root/usr/bin/tnc-shim"
  install -m 0755 "$crun" "$work/vm/root/usr/bin/crun"
  install -m 0755 "$ROOT/native/bundle/vm-init.sh" "$work/vm/root/init"
  ( cd "$work/vm/root" && find . | LC_ALL=C sort | cpio --quiet -o -H newc | gzip -n -6 > "$work/vm/initramfs.img" )
  tar -C "$work/vm" --no-xattrs -czf "$OUT/tnc-dock-vm-$arch.tar.gz" vmlinuz initramfs.img

  # ── Windows WSL2 distro rootfs ───────────────────────────────────────────
  echo "▸ [$arch] WSL rootfs"
  mkdir -p "$work/wsl"
  tar -xzf "$minirootfs" -C "$work/wsl"
  # shellcheck disable=SC2086
  $PY apks "$work/wsl" $apks
  install -m 0755 "$work/tnc-shim" "$work/wsl/usr/bin/tnc-shim"
  install -m 0755 "$crun" "$work/wsl/usr/bin/crun"
  install -m 0755 "$ROOT/native/bundle/wsl-init.sh" "$work/wsl/usr/local/bin/tnc-wsl-init"
  install -m 0644 "$ROOT/native/bundle/wsl.conf" "$work/wsl/etc/wsl.conf"
  mkdir -p "$work/wsl/var/lib/tnc-dock"
  tar -C "$work/wsl" --numeric-owner --no-xattrs -czf "$OUT/tnc-dock-wsl-$arch.tar.gz" .
  echo "✓ [$arch] $(ls "$OUT" | grep -c "$arch") artifacts in $OUT"
}

build_darwin() {
  [[ "$(uname -s)" == Darwin ]] || { echo "darwin artifacts need macOS (clang + Virtualization.framework)" >&2; exit 1; }
  echo "▸ tnc-vz universal (arm64 + x86_64)"
  clang -arch arm64 -arch x86_64 -framework Virtualization -framework Foundation -ObjC -fobjc-arc -O2 \
    -mmacosx-version-min=12.0 -Wno-unguarded-availability-new \
    -o "$OUT/tnc-vz-darwin-universal" "$ROOT/native/tnc-vz/main.m"
  codesign -s - --entitlements "$ROOT/native/tnc-vz/entitlements.plist" -f "$OUT/tnc-vz-darwin-universal"
  lipo -archs "$OUT/tnc-vz-darwin-universal"

  echo "▸ Thinknsh.app menu-bar app (arm64 + x86_64)"
  local work
  work="$(mktemp -d)"
  "$ROOT/native/tnc-tray/build-macos.sh" "$work" >/dev/null
  tar -C "$work" -czf "$OUT/tnc-tray-darwin-universal.tar.gz" Thinknsh.app
  rm -rf "$work"
}

write_manifest() {
  local version="${3:?version required}"
  python3 -I - "$OUT" "$version" <<'PYEOF'
import hashlib, json, os, sys
out, version = sys.argv[1], sys.argv[2]
files = {}
for name in sorted(os.listdir(out)):
    if name == 'manifest.json' or name.startswith('.'):
        continue
    h = hashlib.sha256()
    with open(os.path.join(out, name), 'rb') as f:
        for chunk in iter(lambda: f.read(1 << 20), b''):
            h.update(chunk)
    files[name] = {'sha256': h.hexdigest(), 'size': os.path.getsize(os.path.join(out, name))}
json.dump({'version': version, 'files': files}, open(os.path.join(out, 'manifest.json'), 'w'), indent=2)
print(f'manifest: {len(files)} files, version {version}')
PYEOF
}

case "$TARGET" in
  x86_64|aarch64) build_arch "$TARGET" ;;
  darwin)         build_darwin ;;
  manifest)       write_manifest "$@" ;;
  *) echo "unknown target $TARGET" >&2; exit 1 ;;
esac
