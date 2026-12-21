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
