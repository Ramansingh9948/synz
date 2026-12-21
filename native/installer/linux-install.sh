#!/bin/sh
# synz install.sh — installs this folder to /opt/synz (run with sudo).
#
#   sudo ./install.sh              install or upgrade; images and volumes are kept
#   sudo ./install.sh --uninstall  remove the program (data under /root/.tnc stays)
set -eu

[ "$(id -u)" = 0 ] || { echo "run with sudo: sudo $0" >&2; exit 1; }
HERE="$(cd "$(dirname "$0")" && pwd)"
PREFIX=/opt/synz

if [ "${1:-}" = "--uninstall" ]; then
  "$PREFIX/bin/synz" dock autostart off 2>/dev/null || true
  "$PREFIX/bin/synz" dock stop 2>/dev/null || true
  rm -f /usr/local/bin/synz /usr/local/bin/tnc
  rm -rf "$PREFIX"
  echo "✓ synz removed (data in /root/.tnc/dock and /var/lib/tnc-dock is kept)"
  exit 0
fi

[ -x "$PREFIX/bin/synz" ] && "$PREFIX/bin/synz" dock stop >/dev/null 2>&1 || true
rm -rf "$PREFIX.new"
mkdir -p "$PREFIX.new/bin"
cp -R "$HERE/node" "$HERE/cli" "$HERE/runtime" "$PREFIX.new/"
cat > "$PREFIX.new/bin/synz" <<'SH'
#!/bin/sh
exec /opt/synz/node/bin/node /opt/synz/cli/bin/synz.js "$@"
SH
chmod 755 "$PREFIX.new/bin/synz"
rm -rf "$PREFIX" && mv "$PREFIX.new" "$PREFIX"
ln -sf "$PREFIX/bin/synz" /usr/local/bin/synz
ln -sf "$PREFIX/bin/synz" /usr/local/bin/tnc

"$PREFIX/bin/synz" dock setup --from "$PREFIX/runtime"
getent group tnc-dock >/dev/null || groupadd tnc-dock
if [ -n "${SUDO_USER:-}" ] && [ "$SUDO_USER" != root ]; then
  usermod -aG tnc-dock "$SUDO_USER"
  echo "  $SUDO_USER is in the tnc-dock group (log out and in once to use synz without sudo)"
fi
if command -v systemctl >/dev/null 2>&1 && [ -d /run/systemd/system ]; then
  "$PREFIX/bin/synz" dock autostart on
  systemctl start tnc-dock.service
else
  "$PREFIX/bin/synz" dock start
fi
echo "✓ synz installed: synz run --rm alpine echo hello"
