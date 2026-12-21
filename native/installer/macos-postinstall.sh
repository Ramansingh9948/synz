#!/bin/sh
# native/installer/macos-postinstall.sh — runs as root after SYNZ.pkg is installed.
#
# Links the command, installs Rosetta 2 on Apple Silicon (amd64 images), then, as
# the user who ran the installer: installs the runtime from the app, turns on
# auto-start and opens the menu-bar app.
# Images, containers and volumes of an earlier install are kept.

APP=/Applications/SYNZ.app
RES="$APP/Contents/Resources"
LOG=/tmp/synz-install.log

mkdir -p /usr/local/bin
ln -sf "$RES/bin/synz" /usr/local/bin/synz
ln -sf "$RES/bin/synz" /usr/local/bin/tnc

# Apple Silicon: Rosetta 2 runs linux/amd64 images in the VM. Installed here, as root, so
# the first amd64 image just works; best effort (no network: dock asks for it later).
if [ "$(uname -m)" = arm64 ] && [ ! -e /Library/Apple/usr/libexec/oah/libRosettaRuntime ]; then
  /usr/sbin/softwareupdate --install-rosetta --agree-to-license >>"$LOG" 2>&1 || echo "Rosetta 2 not installed; amd64 images will ask for it" >>"$LOG"
fi

USER_NAME="$(stat -f %Su /dev/console 2>/dev/null)"
[ -n "$USER_NAME" ] && [ "$USER_NAME" != root ] || { echo "no console user; run synz dock setup --from $RES/runtime yourself" >>"$LOG"; exit 0; }
USER_ID="$(id -u "$USER_NAME")"
as_user() { launchctl asuser "$USER_ID" sudo -u "$USER_NAME" -H "$@"; }

{
  echo "== $(date) synz install for $USER_NAME"
  # a dock started by an older copy keeps the old code: stop it first
  as_user "$RES/bin/synz" dock stop || true
  as_user "$RES/bin/synz" dock setup --from "$RES/runtime"
  as_user "$RES/bin/synz" dock autostart on
  as_user "$RES/bin/synz" dock start
  as_user /usr/bin/open "$APP"
} >>"$LOG" 2>&1
exit 0
