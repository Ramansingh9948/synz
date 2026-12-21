#!/usr/bin/env bash
#
# native/installer/build-windows-zip.sh — synz-<version>-win-<arch>.zip
#
set -euo pipefail
source "$(dirname "$0")/common.sh"

ARCH="${1:?usage: build-windows-zip.sh <x64|arm64> <bundle-dir> <outdir>}"
BUNDLE="$(cd "${2:?bundle dir required}" && pwd)"
OUT="${3:?outdir required}"
mkdir -p "$OUT"; OUT="$(cd "$OUT" && pwd)"

case "$ARCH" in
  x64)
    NODE_KEY=win-x64
    WSL_FILE="tnc-dock-wsl-x86_64.tar.gz"
    ;;
  arm64)
    NODE_KEY=win-arm64
    WSL_FILE="tnc-dock-wsl-aarch64.tar.gz"
    ;;
  *)
    echo "unknown arch $ARCH" >&2
    exit 1
    ;;
esac

VERSION="$(node -p "require('$ROOT/package.json').version")"
WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT
DEST="$WORK/synz"

mkdir -p "$DEST/node" "$DEST/bin" "$DEST/runtime"

echo "▸ extracting node.exe ($NODE_KEY)"
NODE_ZIP="$(fetch_node "$NODE_KEY")"
unzip -q -o -j "$NODE_ZIP" "*/node.exe" -d "$DEST/node"
unzip -q -o -j "$NODE_ZIP" "*/LICENSE" -d "$DEST/node"

echo "▸ staging cli"
stage_cli "$DEST/cli"

echo "▸ staging runtime"
stage_runtime "$BUNDLE" "$DEST/runtime" "$WSL_FILE"

echo "▸ writing launcher scripts"
cat > "$DEST/bin/synz.cmd" << 'CMD'
@echo off
"%~dp0..\node\node.exe" "%~dp0..\cli\bin\synz.js" %*
CMD
cp "$DEST/bin/synz.cmd" "$DEST/bin/tnc.cmd"

cat > "$DEST/install.cmd" << 'CMD'
@echo off
setlocal
echo ========================================================
echo       SYNZ Windows Setup (v)
echo ========================================================

rem Check WSL2
where wsl.exe >nul 2>nul
if %errorlevel% neq 0 (
    echo [ERROR] WSL2 is not installed.
    echo Please run: wsl --install --no-distribution
    echo and reboot your PC before running setup.
    pause
    exit /b 1
)

echo [*] Adding synz to User PATH...
set "TARGET_DIR=%~dp0bin"
for /f "tokens=2*" %%a in ('reg query "HKCU\Environment" /v Path 2^>nul') do set "USER_PATH=%%b"
echo %USER_PATH% | findstr /I /C:"%TARGET_DIR%" >nul
if %errorlevel% neq 0 (
    setx Path "%USER_PATH%;%TARGET_DIR%" >nul
    echo [OK] PATH updated!
) else (
    echo [OK] PATH already includes synz.
)

echo [*] Initializing dock runtime...
"%~dp0bin\synz.cmd" dock setup --from "%~dp0runtime"
if %errorlevel% neq 0 (
    echo [ERROR] dock setup failed.
    pause
    exit /b 1
)

echo [*] Starting dock daemon...
"%~dp0bin\synz.cmd" dock start

echo ========================================================
echo [SUCCESS] SYNZ has been installed successfully!
echo You can now open a new terminal and run: synz
echo ========================================================
pause
CMD

echo "▸ packaging zip"
( cd "$WORK" && zip -q -r "$OUT/synz-$VERSION-win-$ARCH.zip" synz )
echo "✓ $OUT/synz-$VERSION-win-$ARCH.zip"
