/*
  src/dock/runtime/rootfs.js — Image layers → overlayfs container rootfs (Linux side).

  Layout on the Linux host:
    <root>/layers/<hex>/        one extracted layer (OCI whiteouts converted)
    <root>/layers/<hex>.done    marker: extraction finished
    <root>/containers/<id>/{upper,work,merged}

  Layers are a cache: blobs stay on the user's disk, so after a MicroVM
  restart they are simply re-extracted on the next start.
*/

'use strict';

const fs = require('fs');
const crypto = require('crypto');
const { pipeline } = require('stream/promises');

// $1 root  $2 mount-tmpfs(0|1)  $3 shim  $4 container id  $5 workdir
// then triples: <layer hex> <blob path> <gzip|tar>, bottom layer first.
// In the MicroVM, bulk file work (layer unpacking, build commits) runs in a
// cgroup with a small memory.high: its page cache is recycled inside the
// cgroup instead of touching fresh guest pages, which macOS never gets back.
const IO_CGROUP = `
if [ "$DOCK_IO_CGROUP" = 1 ] && [ -d /sys/fs/cgroup ]; then
  mkdir -p /sys/fs/cgroup/tnc-io 2>/dev/null
  echo +memory > /sys/fs/cgroup/cgroup.subtree_control 2>/dev/null
  echo 96M > /sys/fs/cgroup/tnc-io/memory.high 2>/dev/null
  echo $$ > /sys/fs/cgroup/tnc-io/cgroup.procs 2>/dev/null
fi
true
`;

const PREPARE = `
set -e
root="$1"; tmpfs="$2"; shim="$3"; cid="$4"; workdir="$5"; shift 5
DOCK_IO_CGROUP="$tmpfs"
${IO_CGROUP}
mkdir -p "$root"
if [ "$tmpfs" = 1 ] && ! mountpoint -q "$root"; then mount -t tmpfs -o mode=0711 tnc-dock "$root"; fi
# userns-remap: layers unpacked once more for each id range, owners moved into it
layers="$root/layers"
if [ -n "\${REMAP:-}" ]; then layers="$root/layers-\${REMAP%% *}"; fi
mkdir -p "$layers" "$root/containers"
lower=""
while [ $# -gt 0 ]; do
  hex="$1"; blob="$2"; comp="$3"; shift 3
  d="$layers/$hex"
  if [ ! -f "$d.done" ]; then
    # containers that start together may share a layer: each unpacks into its
    # own folder, and only the first to finish moves it in (under a lock)
    x="$d.tmp.$$"
    rm -rf "$x"; mkdir -p "$x"
    if [ "$comp" = gzip ]; then tar -xzf "$blob" -C "$x"; else tar -xf "$blob" -C "$x"; fi
    opq="$x.opq"; find "$x" -name '.wh..wh..opq' -type f > "$opq"
    while IFS= read -r f; do rm -f "$f"; done < "$opq"
    if [ "$TNC_ROOTLESS" = 1 ]; then
      # rootless: mknod is not allowed in a user namespace, but overlayfs makes the
      # whiteouts itself when the paths are deleted through a mount with this layer as upper
      wl="$x.wl"; list="$x.whl"; rm -rf "$wl" "$x.ww" "$x.wm"; mkdir -p "$wl" "$x.ww" "$x.wm"; : > "$list"
      find "$x" -name '.wh.*' | while IFS= read -r f; do
        b=$(basename "$f"); rel="\${f#"$x"/}"; rel="$(dirname "$rel")/\${b#.wh.}"
        rm -f "$f"; rm -rf "$x/$rel"; mkdir -p "$wl/$(dirname "$rel")"; touch "$wl/$rel"; echo "$rel" >> "$list"
      done
      if [ -s "$list" ]; then
        mount -t overlay tnc-wh -o "lowerdir=$wl,upperdir=$x,workdir=$x.ww,userxattr" "$x.wm"
        while IFS= read -r rel; do rm -rf "$x.wm/$rel"; done < "$list"
        umount "$x.wm"
      fi
      rm -rf "$wl" "$x.ww" "$x.wm" "$list"
    else
      find "$x" -name '.wh.*' | while IFS= read -r f; do
        b=$(basename "$f"); t="$(dirname "$f")/\${b#.wh.}"
        rm -f "$f"; rm -rf "$t"; mknod "$t" c 0 0
      done
    fi
    # opaque folders last: an opaque upper hides the lower entries the whiteouts above are made against
    xns=trusted; [ "$TNC_ROOTLESS" = 1 ] && xns=user
    while IFS= read -r f; do "$shim" setxattr "$(dirname "$f")" "$xns.overlay.opaque" y; done < "$opq"
    rm -f "$opq"
    if [ -n "\${REMAP:-}" ]; then "$shim" idshift "$x" $REMAP to; fi
    n=0
    until mkdir "$d.lock" 2>/dev/null; do
      n=$((n+1)); [ "$n" -gt 600 ] && { rm -rf "$d.lock"; continue; }   # a holder that died
      sleep 0.1
    done
    if [ -f "$d.done" ]; then rm -rf "$x"; else rm -rf "$d"; mv "$x" "$d"; touch "$d.done"; fi
    rmdir "$d.lock"
  fi
  lower="$d\${lower:+:$lower}"
done
if [ -z "$lower" ]; then mkdir -p "$layers/empty"; lower="$layers/empty"; fi
c="$root/containers/$cid"
mkdir -p "$c/upper" "$c/work" "$c/merged"
if [ -n "\${REMAP:-}" ]; then
  set -- $REMAP
  # the container's root owns / (the upper dir), and may reach its folder on the way to it
  [ "$(stat -c %u "$c/upper")" = "$1" ] || chown "$1:$2" "$c/upper"
  chmod 0711 "$root" "$root/containers" "$c"
fi
rm -f "$c/stdin" "$c/ctl" "$c/console.sock"; mkfifo "$c/stdin" "$c/ctl"
mountpoint -q "$c/merged" || mount -t overlay overlay -o "lowerdir=$lower,upperdir=$c/upper,workdir=$c/work\${TNC_ROOTLESS:+,userxattr}" "$c/merged"
if [ ! -e "$c/merged$workdir" ]; then
  # a WORKDIR the image lacks: made for the container's root (remap: the range's)
  p="$workdir"; top=""; while [ "$p" != / ] && [ ! -e "$c/merged$p" ]; do top="$p"; p=$(dirname "$p"); done
  mkdir -p "$c/merged$workdir"
  if [ -n "\${REMAP:-}" ] && [ -n "$top" ]; then set -- $REMAP; chown -R "$1:$2" "$c/merged$top"; fi
fi
`;

const UNMOUNT = `c="$1/containers/$2"; mountpoint -q "$c/merged" && umount "$c/merged" || true`;
const REMOVE  = `c="$1/containers/$2"; mountpoint -q "$c/merged" && umount -l "$c/merged"; rm -rf "$c"`;

function layerCompression(mediaType) {
  return /gzip/.test(mediaType || '') ? 'gzip' : /zstd/.test(mediaType || '') ? 'zstd' : 'tar';
}

/*
  zstd layers: the Linux side's tar has no zstd, so the blob is decompressed
  once on this machine into <blob>.tar (kept next to it, removed with it) and
  that copy is unpacked. The blob itself, and so the image's digests, stay as pulled.
*/
async function zstdToTar(blob) {
  const out = `${blob}.tar`;
  if (fs.existsSync(out)) return out;
  const zlib = require('zlib');
  if (typeof zlib.createZstdDecompress !== 'function') {
    const err = new Error(`zstd-compressed layers need Node 22.15+ or 23.8+ (this is ${process.version})`);
    err.statusCode = 501;
    throw err;
  }
  const tmp = `${out}.${crypto.randomBytes(6).toString('hex')}.part`;   // unique: parallel starts may share a layer
  try {
    await pipeline(fs.createReadStream(blob), zlib.createZstdDecompress(), fs.createWriteStream(tmp));
    fs.renameSync(tmp, out);
  } catch (err) {
    fs.rmSync(tmp, { force: true });
    throw err;
  }
  return out;
}

class Rootfs {
  constructor({ host, blobsDir, root = '/var/lib/tnc-dock' }) {
    this.host = host;
    this.blobsDir = blobsDir;
    this.root = root;
  }

  mergedPath(id) {
    return `${this.root}/containers/${id}/merged`;
  }

  // Per-container control files on the Linux side (created by prepare()).
  stdinFifo(id)   { return `${this.root}/containers/${id}/stdin`; }
  ctlFifo(id)     { return `${this.root}/containers/${id}/ctl`; }
  consoleSock(id) { return `${this.root}/containers/${id}/console.sock`; }

  // userns: { uid, gid, size } of a remapped container (runtime/userns.js), else null.
  async prepare(id, image, workdir = '/', { userns = null } = {}) {
    const { shim } = this.host.binaries();
    const args = [this.root, this.host.kind === 'vm' ? 1 : 0, shim, id, workdir];
    for (const l of image.layers || []) {
      const hex = l.digest.replace(/^sha256:/, '');
      const comp = layerCompression(l.mediaType);
      const blob = comp === 'zstd' ? await zstdToTar(`${this.blobsDir}/${hex}`) : `${this.blobsDir}/${hex}`;
      args.push(hex, this.host.guestPath(blob), comp === 'zstd' ? 'tar' : comp);
    }
    await this.host.sh(userns ? `REMAP="${Number(userns.uid)} ${Number(userns.gid)} ${Number(userns.size)}"\n${PREPARE}` : PREPARE, args);
    return this.mergedPath(id);
  }

  unmount(id) {
    return this.host.sh(UNMOUNT, [this.root, id]);
  }

  remove(id) {
    return this.host.sh(REMOVE, [this.root, id]);
  }

  // Reads a file from a mounted rootfs (used to resolve user names).
  async readFile(id, file) {
    const r = await this.host.run(['cat', `${this.mergedPath(id)}${file}`]);
    return r.code === 0 ? r.stdout : '';
  }
}

module.exports = { Rootfs, IO_CGROUP, PREPARE, layerCompression, zstdToTar };
