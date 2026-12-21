#!/bin/bash
# ThinkNCollab MicroVM Setup Script
# Downloads Alpine Linux kernel + builds guest-init binary for MicroVM
#
# Usage: bash scripts/setup-microvm.sh
# Run this once. Subsequent boots take 0.3s.

set -euo pipefail

TNC_DIR="$HOME/.tnc"
KERNEL_DIR="$TNC_DIR/kernel"
BIN_DIR="$TNC_DIR/bin"
IMAGES_DIR="$TNC_DIR/images"

mkdir -p "$KERNEL_DIR" "$BIN_DIR" "$IMAGES_DIR"

# ─── Colors ───────────────────────────────────────────────────────────────────
GREEN='\033[0;32m'; CYAN='\033[0;36m'; YELLOW='\033[1;33m'; RED='\033[0;31m'; NC='\033[0m'
ok()   { echo -e "${GREEN}[✓]${NC} $1"; }
info() { echo -e "${CYAN}[•]${NC} $1"; }
warn() { echo -e "${YELLOW}[!]${NC} $1"; }
fail() { echo -e "${RED}[✗]${NC} $1"; exit 1; }

echo ""
echo -e "${CYAN}┌─────────────────────────────────────────────────┐${NC}"
echo -e "${CYAN}│  ThinkNCollab MicroVM Setup (tnc-vz)            │${NC}"
echo -e "${CYAN}│  Zero-Daemon Dev Runner      •  60MB RAM        │${NC}"
echo -e "${CYAN}└─────────────────────────────────────────────────┘${NC}"
echo ""

# ─── 1. Check macOS version ────────────────────────────────────────────────────
MACOS_MAJOR=$(sw_vers -productVersion | cut -d. -f1)
if [[ "$MACOS_MAJOR" -lt 12 ]]; then
    fail "macOS 12.0+ required for Virtualization.framework (you have $(sw_vers -productVersion))"
fi
ok "macOS $(sw_vers -productVersion) — Virtualization.framework supported"

# ─── 2. Download Alpine Linux virt kernel (Tiny: ~15MB) ───────────────────────
ALPINE_VERSION="3.20.3"
ALPINE_ARCH=$(uname -m | sed 's/x86_64/x86_64/' | sed 's/arm64/aarch64/')
ALPINE_KERNEL_URL="https://dl-cdn.alpinelinux.org/alpine/v3.20/releases/${ALPINE_ARCH}/alpine-virt-${ALPINE_VERSION}-${ALPINE_ARCH}.iso"

ALPINE_ISO="$TNC_DIR/alpine-virt.iso"
VMLINUZ="$KERNEL_DIR/vmlinuz"
INITRAMFS="$KERNEL_DIR/initramfs.img"

if [[ -f "$VMLINUZ" && -f "$INITRAMFS" ]]; then
    ok "Alpine Linux kernel already present (skip download)"
else
    info "Downloading Alpine Linux virt kernel (${ALPINE_VERSION} / ${ALPINE_ARCH}) ~15MB..."
    curl -L --progress-bar -o "$ALPINE_ISO" "$ALPINE_KERNEL_URL" || \
        fail "Download failed. Check your internet connection."

    info "Extracting kernel + initramfs from ISO..."
    MOUNT_POINT=$(mktemp -d)
    hdiutil attach "$ALPINE_ISO" -mountpoint "$MOUNT_POINT" -quiet -nobrowse

    # Alpine virt ISO layout: /boot/vmlinuz-virt and /boot/initramfs-virt
    KERNEL_SRC=$(find "$MOUNT_POINT/boot" -name "vmlinuz*" 2>/dev/null | head -1)
    INITRD_SRC=$(find "$MOUNT_POINT/boot" -name "initramfs*" 2>/dev/null | head -1)

    if [[ -z "$KERNEL_SRC" || -z "$INITRD_SRC" ]]; then
        hdiutil detach "$MOUNT_POINT" -quiet
        fail "Could not find kernel or initramfs in Alpine ISO"
    fi

    cp "$KERNEL_SRC" "$VMLINUZ"
    cp "$INITRD_SRC" "$INITRAMFS"
    hdiutil detach "$MOUNT_POINT" -quiet
    rm -f "$ALPINE_ISO"
    rmdir "$MOUNT_POINT"

    ok "Alpine kernel: $VMLINUZ ($(du -sh "$VMLINUZ" | cut -f1))"
    ok "Alpine initrd: $INITRAMFS ($(du -sh "$INITRAMFS" | cut -f1))"
fi

# ─── 3. Build tnc-vz host binary (Apple Virtualization.framework) ─────────────
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
VZ_SRC_DIR="$(dirname "$SCRIPT_DIR")"
TNV_VZ_SRC="$VZ_SRC_DIR/main.m"
TNV_VZ_OUT="$BIN_DIR/tnc-vz"

if [[ ! -f "$TNV_VZ_SRC" ]]; then
    fail "tnc-vz source not found: $TNV_VZ_SRC"
fi

info "Building tnc-vz (Apple Virtualization.framework host binary)..."
clang \
    -framework Virtualization \
    -framework Foundation \
    -ObjC \
    -fobjc-arc \
    -O2 \
    -mmacosx-version-min=12.0 \
    -Wno-unguarded-availability-new \
    -o "$TNV_VZ_OUT" \
    "$TNV_VZ_SRC" || fail "tnc-vz build failed"

chmod +x "$TNV_VZ_OUT"
codesign -s - --entitlements "$VZ_SRC_DIR/entitlements.plist" -f "$TNV_VZ_OUT" 2>/dev/null || true
ok "tnc-vz built: $TNV_VZ_OUT"

# ─── 4. Build guest-init (runs INSIDE MicroVM as PID 1) ──────────────────────
#
# Cross-compile a static Linux/Alpine binary from macOS using zig cc.
# zig is a zero-dependency cross-compiler that ships its own musl libc.
# Much simpler than setting up a Linux sysroot on macOS.
#
GUEST_INIT_SRC="$VZ_SRC_DIR/guest-init.c"
GUEST_INIT_OUT="$TNC_DIR/kernel/guest-init"

if command -v zig &>/dev/null; then
    info "Building guest-init with zig cc (static Linux ${ALPINE_ARCH} binary)..."
    ZIG_TARGET=$(uname -m | sed 's/x86_64/x86_64/' | sed 's/arm64/aarch64/')
    ZIG_GLOBAL_CACHE_DIR="${ZIG_GLOBAL_CACHE_DIR:-/tmp/zig-cache}" zig cc \
        -target "${ZIG_TARGET}-linux-musl" \
        -static \
        -O2 \
        -o "$GUEST_INIT_OUT" \
        "$GUEST_INIT_SRC" \
        -lpthread || fail "guest-init cross-compile failed"
    ok "guest-init built: $GUEST_INIT_OUT"
else
    warn "zig not found — cannot cross-compile guest-init for Linux."
    warn "Install zig: brew install zig"
    warn "Or build inside an Alpine Linux container / GitHub Actions."
    warn "A pre-built binary can be downloaded on first VM start."

    # Fallback: download pre-built binary from GitHub releases
    GUEST_INIT_URL="https://github.com/ThinkNCollab/shell/releases/download/v2.1.0/tnc-guest-init-linux-${ALPINE_ARCH}"
    info "Downloading pre-built guest-init binary..."
    if curl -L --fail --progress-bar -o "$GUEST_INIT_OUT" "$GUEST_INIT_URL" 2>/dev/null; then
        chmod +x "$GUEST_INIT_OUT"
        ok "guest-init downloaded: $GUEST_INIT_OUT"
    else
        warn "Download failed. Will try again on first 'thinknsh vm start'."
    fi
fi

# ─── 5. Build custom Alpine initramfs with guest-init ────────────────────────
if [[ -f "$GUEST_INIT_OUT" ]]; then
    info "Injecting guest-init into Alpine initramfs..."

    WORK_DIR=$(mktemp -d)
    INITRAMFS_WORK="$WORK_DIR/initramfs"
    mkdir -p "$INITRAMFS_WORK"

    # Decompress Alpine initramfs
    cd "$INITRAMFS_WORK"
    if gzip -dc "$INITRAMFS" | cpio -id --quiet 2>/dev/null; then
        # Replace /init or /sbin/init with our guest-init
        cp "$GUEST_INIT_OUT" "$INITRAMFS_WORK/sbin/tnc-init"
        chmod +x "$INITRAMFS_WORK/sbin/tnc-init"

        # Patch /init to exec our tnc-init
        cat > "$INITRAMFS_WORK/init" << 'INIT_SCRIPT'
#!/bin/sh
exec /sbin/tnc-init "$@"
INIT_SCRIPT
        chmod +x "$INITRAMFS_WORK/init"

        # Ensure crun is present (try to copy from host or download)
        CRUN_HOST="$BIN_DIR/crun-linux"
        CRUN_DEST="$INITRAMFS_WORK/usr/bin/crun"
        mkdir -p "$INITRAMFS_WORK/usr/bin"
        if [[ -f "$CRUN_HOST" ]]; then
            cp "$CRUN_HOST" "$CRUN_DEST"
            chmod +x "$CRUN_DEST"
            ok "crun injected into initramfs"
        else
            info "crun not found in $BIN_DIR — will use Alpine's package in VM"
            # In the initramfs, we'll rely on Alpine's crun package
            # Added to apk during first boot via init script
        fi

        # Repack initramfs
        CUSTOM_INITRAMFS="$KERNEL_DIR/initramfs-tnc.img"
        find . | cpio --quiet -o -H newc 2>/dev/null | gzip -9 > "$CUSTOM_INITRAMFS"
        ok "Custom initramfs built: $CUSTOM_INITRAMFS"

        # Replace default initramfs with custom one
        mv "$CUSTOM_INITRAMFS" "$INITRAMFS"
    else
        warn "Could not unpack initramfs (unusual format?). Using default Alpine init."
        warn "Containers will still work, but VM boot may be slightly slower."
    fi
    cd - > /dev/null
    rm -rf "$WORK_DIR"
fi

# ─── 6. Install static crun for Linux (for the VM) ───────────────────────────
CRUN_VERSION="1.14.4"
CRUN_ARCH=$(uname -m | sed 's/x86_64/amd64/' | sed 's/arm64/arm64/')
CRUN_URL="https://github.com/containers/crun/releases/download/${CRUN_VERSION}/crun-${CRUN_VERSION}-linux-${CRUN_ARCH}"
CRUN_DEST="$BIN_DIR/crun-linux"

if [[ ! -f "$CRUN_DEST" ]]; then
    info "Downloading static crun ${CRUN_VERSION} (OCI runtime for Linux containers)..."
    if curl -L --fail --progress-bar -o "$CRUN_DEST" "$CRUN_URL" 2>/dev/null; then
        chmod +x "$CRUN_DEST"
        ok "crun downloaded: $CRUN_DEST"
    else
        warn "crun download failed — will install inside VM via apk"
    fi
fi

# ─── Summary ─────────────────────────────────────────────────────────────────
echo ""
echo -e "${GREEN}━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━${NC}"
echo -e "${GREEN}  ThinkNCollab MicroVM Setup Complete!             ${NC}"
echo -e "${GREEN}━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━${NC}"
echo ""
echo "  Kernel:   $VMLINUZ"
echo "  Initrd:   $INITRAMFS"
echo "  tnc-vz:   $TNV_VZ_OUT"
echo ""
echo "  Start MicroVM:  thinknsh vm start"
echo "  Run container:  thinknsh run postgres:16"
echo "  Other tools:    thinknsh dock use   (engine CLI context, Dev Containers, testcontainers)"
echo ""
echo -e "  ${CYAN}Idle RAM: ~60MB  |  Boot: ~0.3s  |  Real Linux: ✅${NC}"
echo ""
