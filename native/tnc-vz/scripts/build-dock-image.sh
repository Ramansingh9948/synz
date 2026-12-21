#!/usr/bin/env bash
#
# build-dock-image.sh — Adds the dock runtime to the tnc-vz MicroVM initramfs.
#
# Adds:
#   /sbin/tnc-init           guest-init with the spawn/connect primitives
#   /usr/bin/tnc-shim        per-container supervisor (logs + exit codes)
#   iproute2-minimal, iptables (+ libs)   pinned in ../dock-image.lock
#   netfilter/NAT kernel modules from modloop-virt + /etc/tnc/modules.load
#
# Idempotent: always starts from ~/.tnc/kernel/initramfs.base.img (saved from
# the current initramfs on first run). Requires: zig, unsquashfs, python3.
#
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/../../.." && pwd)"
VZ_DIR="$ROOT/native/tnc-vz"
LOCK="$VZ_DIR/dock-image.lock"
TNC_DIR="$HOME/.tnc"
KERNEL_DIR="$TNC_DIR/kernel"
CACHE="$TNC_DIR/cache/dock-image"
INITRAMFS="$KERNEL_DIR/initramfs.img"
BASE="$KERNEL_DIR/initramfs.base.img"
MODLOOP="$KERNEL_DIR/modloop-virt"

case "$(uname -m)" in
  arm64|aarch64) ARCH=aarch64 ;;
  x86_64)        ARCH=x86_64 ;;
  *) echo "unsupported arch $(uname -m)" >&2; exit 1 ;;
esac

for tool in zig unsquashfs python3 cpio gzip shasum curl; do
  command -v "$tool" >/dev/null || { echo "missing tool: $tool" >&2; exit 1; }
done
[[ -f "$INITRAMFS" && -f "$MODLOOP" ]] || { echo "MicroVM kernel not set up. Run: thinknsh vm setup" >&2; exit 1; }
grep -q "^apk $ARCH " "$LOCK" || { echo "no pinned packages for $ARCH in $LOCK" >&2; exit 1; }

mkdir -p "$CACHE/apk" "$TNC_DIR/bin"
[[ -f "$BASE" ]] || cp "$INITRAMFS" "$BASE"

WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT
export ZIG_GLOBAL_CACHE_DIR="$CACHE/zig"

if [[ "$(uname -s)" == Darwin ]]; then
  echo "▸ building tnc-vz (host launcher)"
  clang -framework Virtualization -framework Foundation -ObjC -fobjc-arc -O2 \
    -mmacosx-version-min=12.0 -Wno-unguarded-availability-new \
    -o "$WORK/tnc-vz" "$VZ_DIR/main.m"
  codesign -s - --entitlements "$VZ_DIR/entitlements.plist" -f "$WORK/tnc-vz" 2>/dev/null
  NEW_TNC_VZ="$WORK/tnc-vz"
fi

echo "▸ building guest-init and tnc-shim ($ARCH-linux-musl)"
zig cc -target "$ARCH-linux-musl" -static -O2 -o "$WORK/tnc-init" "$VZ_DIR/guest-init.c" -lpthread
zig cc -target "$ARCH-linux-musl" -static -O2 -o "$WORK/tnc-shim" "$ROOT/native/tnc-shim/shim.c"
cp "$WORK/tnc-shim" "$TNC_DIR/bin/tnc-shim-linux-$ARCH"

echo "▸ fetching pinned packages"
while read -r kind arch pkg sum; do
  [[ "$kind" == apk && "$arch" == "$ARCH" ]] || continue
  file="$CACHE/apk/$pkg.apk"
  if [[ ! -f "$file" ]] || [[ "$(shasum -a 256 "$file" | cut -d' ' -f1)" != "$sum" ]]; then
    curl -fsSL -o "$file.part" "https://dl-cdn.alpinelinux.org/alpine/v3.20/main/$ARCH/$pkg.apk"
    mv "$file.part" "$file"
  fi
  got="$(shasum -a 256 "$file" | cut -d' ' -f1)"
  [[ "$got" == "$sum" ]] || { echo "sha256 mismatch for $pkg: $got" >&2; rm -f "$file"; exit 1; }
done < "$LOCK"

echo "▸ unpacking base initramfs"
mkdir -p "$WORK/root"
( cd "$WORK/root" && gzip -dc "$BASE" | cpio -id --quiet 2>/dev/null )

echo "▸ installing packages"
grep "^apk $ARCH " "$LOCK" | awk '{print $3}' | while read -r pkg; do echo "$CACHE/apk/$pkg.apk"; done \
  | python3 -I -c '
import sys, tarfile
dest = sys.argv[1]
for path in sys.stdin.read().split():
    # .apk = signature + control + data gzip streams; read them as one tar stream
    with tarfile.open(path, "r:gz", ignore_zeros=True) as t:
        members = [m for m in t.getmembers() if not m.name.startswith(".")]
        t.extractall(dest, members=members, filter="tar")
' "$WORK/root"

echo "▸ adding kernel modules"
KVER="$(ls "$WORK/root/lib/modules" | grep -v '\.ko$' | head -1)"
mkdir -p "$WORK/modloop" "$WORK/root/lib/modules/extra" "$WORK/root/etc/tnc"
: > "$WORK/root/etc/tnc/modules.load"
grep '^module ' "$LOCK" | awk '{print $2}' | while read -r mod; do
  unsquashfs -q -f -d "$WORK/modloop" "$MODLOOP" "modules/$KVER/$mod" >/dev/null
  cp "$WORK/modloop/modules/$KVER/$mod" "$WORK/root/lib/modules/extra/"
  echo "/lib/modules/extra/$(basename "$mod")" >> "$WORK/root/etc/tnc/modules.load"
done

echo "▸ installing dock binaries"
install -m 0755 "$WORK/tnc-init" "$WORK/root/sbin/tnc-init"
install -m 0755 "$WORK/tnc-shim" "$WORK/root/usr/bin/tnc-shim"

# The kernel's initramfs root cannot be pivot_root'ed away from, and crun
# needs pivot_root to isolate containers (its --no-pivot fallback uses
# chroot, which a container with CAP_SYS_CHROOT can escape). So /init moves
# the system onto a tmpfs and switch_root's into it; switch_root frees the
# initramfs copy, so RAM use stays the same.
cat > "$WORK/root/init" <<'INIT'
#!/bin/sh
# busybox applet links are not installed yet at this point
bb=/bin/busybox
if [ "$$" = 1 ] && [ -z "$TNC_SWITCHED" ]; then
  $bb mkdir -p /newroot
  $bb mount -t tmpfs -o mode=0755 tncroot /newroot
  cd /
  for e in *; do
    case "$e" in proc|sys|dev|newroot) ;; *) $bb cp -a "/$e" /newroot/ ;; esac
  done
  $bb mkdir -p /newroot/proc /newroot/sys /newroot/dev /newroot/var /newroot/tmp
  $bb chmod 1777 /newroot/tmp
  $bb ln -sfn ../run /newroot/var/run
  export TNC_SWITCHED=1
  exec $bb switch_root /newroot /sbin/tnc-init "$@"
fi
exec /sbin/tnc-init "$@"
INIT
chmod 0755 "$WORK/root/init"

echo "▸ repacking initramfs"
( cd "$WORK/root" && find . | cpio --quiet -o -H newc | gzip -6 > "$WORK/initramfs.img" )
mv "$WORK/initramfs.img" "$INITRAMFS"
shasum -a 256 "$INITRAMFS" | cut -d' ' -f1 > "$KERNEL_DIR/dock-image.sha256"
if [[ -n "${NEW_TNC_VZ:-}" ]]; then
  # replacing a running binary is safe on macOS (the old inode stays mapped)
  install -m 0755 "$NEW_TNC_VZ" "$TNC_DIR/bin/tnc-vz"
fi
echo "✓ dock VM image ready: $INITRAMFS ($(du -h "$INITRAMFS" | cut -f1))"
echo "  restart the MicroVM to use it: thinknsh vm stop"
