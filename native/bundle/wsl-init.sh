#!/bin/sh
# tnc-wsl-init — runs as root when the "tnc-dock" WSL2 distro starts
# (wsl.conf [boot] command). Prepares what dock expects on its Linux side.
mkdir -p /var/run/netns /var/lib/tnc-dock /run/tnc /tmp
chmod 1777 /tmp
echo 1 > /proc/sys/net/ipv4/ip_forward
# keep the distro (and so the WSL VM) running only while dock uses it; dock
# stops it with "wsl --terminate tnc-dock" when idle
exit 0
