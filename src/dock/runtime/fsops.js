/*
  src/dock/runtime/fsops.js — Files in a container: cp (archive), export, diff.

  Every path is resolved inside the container: the host's static busybox runs
  chrooted into the container root through `tnc-shim inroot`, so a symlink in
  the image (even an absolute one) can never reach a file of the Linux host,
  and no binary from the image ever runs as the host's root.

  The root is /proc/<pid>/root for a running container (its volumes and bind
  mounts included), otherwise the container's overlay, mounted for the
  operation and unmounted again afterwards. For a container that is not
  running, its volumes and bind mounts are added on top of the overlay in a
  private mount namespace that ends with the operation (cp into or out of a
  volume of a created container, as engine clients and `dock migrate` do).
*/

'use strict';

const path = require('path');
const { ENV_MARKER } = require('../api/wire');

function httpError(status, message) {
  const err = new Error(message);
  err.statusCode = status;
  return err;
}

// Go os.FileMode bits, as clients expect them in the path-stat header.
const GO_MODE = { dir: 2 ** 31, symlink: 2 ** 27, device: 2 ** 26, pipe: 2 ** 25, socket: 2 ** 24,
                  setuid: 2 ** 23, setgid: 2 ** 22, char: 2 ** 21, sticky: 2 ** 20 };

function goFileMode(rawHex) {
  const m = parseInt(rawHex, 16);
  let mode = m & 0o777;
  const type = m & 0o170000;
  if (type === 0o040000) mode += GO_MODE.dir;
  else if (type === 0o120000) mode += GO_MODE.symlink;
  else if (type === 0o060000) mode += GO_MODE.device;
  else if (type === 0o020000) mode += GO_MODE.device + GO_MODE.char;
  else if (type === 0o010000) mode += GO_MODE.pipe;
  else if (type === 0o140000) mode += GO_MODE.socket;
  if (m & 0o4000) mode += GO_MODE.setuid;
  if (m & 0o2000) mode += GO_MODE.setgid;
  if (m & 0o1000) mode += GO_MODE.sticky;
  return { mode, isDir: type === 0o040000, isLink: type === 0o120000 };
}

// "/a/b/../c" → "/a/c"; a trailing "/." (copy a folder's contents) is kept.
function cleanPath(p) {
  if (typeof p !== 'string' || !p) throw httpError(400, 'path is required');
  const contents = /\/\.$/.test(p) || p === '.';
  const abs = path.posix.resolve('/', p);
  return { abs, contents };
}

// Paths every container has as mount targets; diff leaves them out like other engines do.
const DIFF_IGNORE = new Set(['/etc/hosts', '/etc/hostname', '/etc/resolv.conf', '/dev', '/proc', '/sys', ENV_MARKER, '/sbin/tnc-init']);

// $1 upper  then lower dirs (top first). Prints "<kind> <path>" lines: A added, C changed, D deleted.
const DIFF = `
upper="$1"; shift
cd "$upper" || exit 0
find . -mindepth 1 | while IFS= read -r f; do
  p="\${f#.}"
  if [ -c "$f" ] && [ "$(stat -c %t:%T "$f")" = 0:0 ]; then echo "D $p"; continue; fi
  kind=A
  for l; do if [ -e "$l$p" ] || [ -L "$l$p" ]; then kind=C; break; fi; done
  echo "$kind $p"
done
`;

// $1 root  $2 mount count, then <source> <destination> <ro|rw> triples, then the command.
// Targets with a symlink or ".." in them are skipped: they could lead outside the root.
const WITH_MOUNTS = `
root="$1"; n="$2"; shift 2
i=0
while [ "$i" -lt "$n" ]; do
  src="$1"; dst="$2"; mode="$3"; shift 3; i=$((i+1))
  [ -e "$src" ] || continue
  case "$dst" in *..*) continue;; esac
  p="$root"; ok=1; IFS=/
  for part in $dst; do [ -z "$part" ] && continue; p="$p/$part"; if [ -L "$p" ]; then ok=0; break; fi; done
  unset IFS
  [ "$ok" = 1 ] || continue
  t="$root$dst"
  if [ -d "$src" ]; then mkdir -p "$t"; else mkdir -p "\${t%/*}"; [ -e "$t" ] || : > "$t"; fi
  mount --bind "$src" "$t" || exit 1
  [ "$mode" = ro ] && mount -o remount,bind,ro "$t"
done
exec "$@"
`;

class ContainerFs {
  constructor(engine) {
    this.engine = engine;
    this.busy = new Map();   // container id → number of operations holding its overlay mounted
    this.mountsFor = new Map(); // overlay root of a stopped container → its volume/bind mounts
  }

  get host() { return this.engine.host; }

  _tools() {
    const { shim, busybox } = this.host.binaries();
    if (!busybox) throw httpError(501, 'this dock runtime has no file tools for cp; update it with: synz dock setup');
    return { shim, busybox };
  }

  // argv that runs a busybox applet chrooted into root.
  _inroot(root, applet, args) {
    const { shim, busybox } = this._tools();
    const argv = [shim, 'inroot', root, busybox, applet, ...args];
    const mounts = this.mountsFor.get(root);
    if (!mounts || !mounts.length) return argv;
    const triples = mounts.flatMap(m => [m.source, m.destination, (m.options || []).includes('ro') ? 'ro' : 'rw']);
    return ['unshare', '-m', '--propagation', 'private', '/bin/sh', '-c', WITH_MOUNTS, 'dock', root, String(mounts.length), ...triples, ...argv];
  }

  idle(id) {
    return !this.busy.get(id);
  }

  // Runs fn(root) with the container's filesystem reachable at root.
  async withRoot(ref, fn, { volumes = true } = {}) {
    const engine = this.engine;
    const c = engine.findContainer(ref);
    await engine.ready();
    if (c.state === 'running' && c.runtime.pid > 0) return fn(`/proc/${c.runtime.pid}/root`, c);
    const image = engine.store.getImage(c.image);
    if (!image) throw httpError(404, `No such image: ${c.config.imageRef}`);
    this.busy.set(c.id, (this.busy.get(c.id) || 0) + 1);
    try {
      const root = await engine.rootfs.prepare(c.id, image, '/', { userns: c.runtime.userns });
      const mounts = volumes ? (c.runtime.ociMounts || []).filter(m => m.type === 'bind' && m.source && m.destination) : [];
      if (mounts.length) this.mountsFor.set(root, [...mounts].sort((a, b) => a.destination.split('/').length - b.destination.split('/').length));
      try {
        return await fn(root, c);
      } finally {
        if (!this.busy.get(c.id) || this.busy.get(c.id) <= 1) this.mountsFor.delete(root);
      }
    } finally {
      const left = (this.busy.get(c.id) || 1) - 1;
      if (left) this.busy.set(c.id, left); else this.busy.delete(c.id);
      const cur = engine.store.getContainer(c.id);
      if (!left && cur && cur.state !== 'running' && !engine.starting.has(c.id)) await engine.rootfs.unmount(c.id).catch(() => {});
    }
  }

  // follow: stat what a symlink points to (inside the container), like an extraction target is resolved.
  async _stat(root, abs, { follow = false } = {}) {
    const r = await this.host.run(this._inroot(root, 'stat', [...(follow ? ['-L'] : []), '-c', '%f %s %Y', abs]));
    if (r.code !== 0 && (/tnc-shim: open|usage: tnc-shim/.test(r.stderr))) {
      throw httpError(501, 'this dock runtime is too old for cp; update it with: synz dock setup');
    }
    if (r.code !== 0) {
      if (/No such file|can't stat/i.test(r.stderr)) return null;
      throw httpError(500, `stat ${abs}: ${(r.stderr || r.stdout).trim()}`);
    }
    const [raw, size, mtime] = r.stdout.trim().split(/\s+/);
    const m = goFileMode(raw);
    let linkTarget = '';
    if (m.isLink) {
      const l = await this.host.run(this._inroot(root, 'readlink', ['-f', abs]));
      linkTarget = l.code === 0 ? l.stdout.trim() : '';
    }
    return {
      name: abs === '/' ? '/' : path.posix.basename(abs),
      size: Number(size), mode: m.mode, isDir: m.isDir,
      mtime: new Date(Number(mtime) * 1000).toISOString(), linkTarget,
    };
  }

  // { name, size, mode, mtime, linkTarget } like clients expect, or 404.
  async stat(ref, p) {
    const { abs } = cleanPath(p);
    return this.withRoot(ref, async root => {
      const st = await this._stat(root, abs);
      if (!st) throw httpError(404, `Could not find the file ${p} in container ${ref}`);
      const { isDir, ...out } = st;
      return out;
    });
  }

  /*
    Streams a tar of path to sink ({ write, end }). The tar holds the file or
    folder under its own name, or a folder's contents when path ends in "/.".
    onStat(stat) runs before the first byte (for the response header).
  */
  async getArchive(ref, p, onStat, sink) {
    const { abs, contents } = cleanPath(p);
    return this.withRoot(ref, async root => {
      const st = await this._stat(root, abs);
      if (!st) throw httpError(404, `Could not find the file ${p} in container ${ref}`);
      const { isDir, ...stat } = st;
      const args = contents && isDir ? ['-c', '-f', '-', '-C', abs, '.'] : ['-c', '-f', '-', '-C', path.posix.dirname(abs), path.posix.basename(abs) || '.'];
      await onStat(stat);
      await this._pipeOut(this._inroot(root, 'tar', args), this._unshift(ref, sink));
    });
  }

  // userns-remap: tars leaving a remapped container carry the container's own ids.
  _unshift(ref, sink) {
    const r = this.engine.findContainer(ref).runtime.userns;
    return r ? require('./userns').shiftTarSink(sink, r, false) : sink;
  }

  /*
    Extracts the tar from source (an async iterable of Buffers) into the
    existing folder path. Owners are reset to root unless copyUIDGID.
  */
  async putArchive(ref, p, source, { copyUIDGID = false, noOverwriteDirNonDir = false } = {}) {
    const { abs } = cleanPath(p);
    const c = this.engine.findContainer(ref);
    if (c.config.HostConfig.ReadonlyRootfs) throw httpError(403, 'container rootfs is marked read-only');
    return this.withRoot(ref, async root => {
      const st = await this._stat(root, abs, { follow: true });
      if (!st) throw httpError(404, `Could not find the file ${p} in container ${ref}`);
      if (!st.isDir) throw httpError(400, `extraction point is not a directory: ${p}`);
      const args = ['-x', '-f', '-', '-C', abs];
      const r = c.runtime.userns;
      // remap: owners are moved into the container's range instead (its root unless copyUIDGID)
      if (r) source = require('./userns').shiftTarStream(source, r, true, { asRoot: !copyUIDGID });
      else if (!copyUIDGID) args.push('-o');
      if (noOverwriteDirNonDir) args.push('-k');
      const proc = this.host.spawn(this._inroot(root, 'tar', args));
      let errText = '';
      proc.stdout.resume();
      proc.stderr.on('data', d => { if (errText.length < 4096) errText += d; });
      for await (const chunk of source) proc.write(chunk);
      proc.end();
      const code = await proc.exited;
      if (code !== 0) throw httpError(400, `extracting into ${p} failed: ${errText.trim() || `exit ${code}`}`);
      this.engine.emitEvent('container', 'extract-to-dir', c.id, this.engine._attrs(c));
    });
  }

  // Streams the container's filesystem (without volumes) as a tar.
  async exportTar(ref, sink) {
    const c = this.engine.findContainer(ref);
    await this.engine.ready();
    const image = this.engine.store.getImage(c.image);
    this.busy.set(c.id, (this.busy.get(c.id) || 0) + 1);
    try {
      // the overlay itself, not /proc/<pid>/root: volumes are not part of an export
      const root = c.state === 'running' ? this.engine.rootfs.mergedPath(c.id) : await this.engine.rootfs.prepare(c.id, image, '/', { userns: c.runtime.userns });
      await this._pipeOut(this._inroot(root, 'tar', ['-c', '-f', '-', '-C', '/', '.']), this._unshift(c.id, sink));
      this.engine.emitEvent('container', 'export', c.id, this.engine._attrs(c));
    } finally {
      const left = (this.busy.get(c.id) || 1) - 1;
      if (left) this.busy.set(c.id, left); else this.busy.delete(c.id);
      const cur = this.engine.store.getContainer(c.id);
      if (!left && cur && cur.state !== 'running' && !this.engine.starting.has(c.id)) await this.engine.rootfs.unmount(c.id).catch(() => {});
    }
  }

  // [{ Path, Kind }] with Kind 0 changed, 1 added, 2 deleted.
  async changes(ref) {
    const c = this.engine.findContainer(ref);
    await this.engine.ready();
    const image = this.engine.store.getImage(c.image);
    const root = this.engine.rootfs.root;
    const layers = c.runtime.userns ? `layers-${c.runtime.userns.uid}` : 'layers';
    const lowers = [...(image?.layers || [])].reverse().map(l => `${root}/${layers}/${l.digest.replace(/^sha256:/, '')}`);
    const r = await this.host.run(['/bin/sh', '-c', DIFF, 'dock', `${root}/containers/${c.id}/upper`, ...lowers]);
    const kinds = { C: 0, A: 1, D: 2 };
    return r.stdout.split('\n').filter(Boolean).map(l => ({ Kind: kinds[l[0]], Path: l.slice(2) }))
      .filter(ch => ch.Kind !== undefined && !DIFF_IGNORE.has(ch.Path));
  }

  async _pipeOut(argv, sink) {
    const proc = this.host.spawn(argv);
    let errText = '';
    proc.stderr.on('data', d => { if (errText.length < 4096) errText += d; });
    proc.stdout.on('data', d => sink.write(d));
    proc.end();
    const code = await proc.exited;
    if (code !== 0) this.engine.log(`tar in container: exit ${code}: ${errText.trim()}`);
  }
}

module.exports = { ContainerFs, goFileMode, cleanPath };
