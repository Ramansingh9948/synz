/*
  src/dock/runtime/volumes.js — Named, anonymous and bind mounts.

  Volume data lives on the user's disk (~/.synz/dock/volumes/<name>/_data),
  so it survives MicroVM restarts. On macOS the Linux side sees it through
  the VirtioFS share.
*/

'use strict';

const fs     = require('fs');
const path   = require('path');
const crypto = require('crypto');
const { ENGINE_SOCKETS: ENGINE_SOCKET_PATHS } = require('../api/wire');

const VOLUME_NAME = /^[a-zA-Z0-9][a-zA-Z0-9_.-]+$/;
const WIN_DRIVE = /^[A-Za-z]:[\\/]/;

// "src:dst[:mode]" — src may be a Windows drive path whose colon is not a separator.
function splitBind(spec) {
  const m = /^([A-Za-z]:[\\/][^:]*):(.+)$/.exec(spec);
  if (m) {
    const [target, mode = ''] = m[2].split(':');
    return [m[1], target, mode];
  }
  return spec.split(':');
}

function httpError(status, message) {
  const err = new Error(message);
  err.statusCode = status;
  return err;
}

// Paths clients bind to hand a container the engine API (Traefik, Portainer, CI runners, Testcontainers).
const ENGINE_SOCKETS = new Set(ENGINE_SOCKET_PATHS);

class Volumes {
  constructor({ store, host, dir, emit = () => {}, engineSocket = null, guestEngineSocket = null }) {
    this.store = store;
    this.host = host;
    this.dir = dir;
    this.emit = emit;
    this.engineSocket = engineSocket;            // this daemon's socket on the host
    this.guestEngineSocket = guestEngineSocket;  // the relayed one on the Linux side (MicroVM)
    // Windows: volume data lives on the WSL distro's ext4 disk, not on NTFS via
    // /mnt/c, so databases get real Linux permissions and full speed.
    this.linuxSide = host.kind === 'wsl';
  }

  linuxDir(name) { return `/var/lib/tnc-dock/volumes/${name}/_data`; }

  create(name, labels = {}, anonymous = false) {
    if (!name) {
      name = crypto.randomBytes(32).toString('hex');
      anonymous = true;
    }
    if (!VOLUME_NAME.test(name)) throw httpError(400, `"${name}" includes invalid characters for a local volume name, only "[a-zA-Z0-9][a-zA-Z0-9_.-]" are allowed`);
    const existing = this.store.getVolume(name);
    if (existing) return existing;
    const mountpoint = this.linuxSide ? this.linuxDir(name) : path.join(this.dir, name, '_data');
    if (!this.linuxSide) fs.mkdirSync(mountpoint, { recursive: true });   // linux-side dirs are made at container start
    const v = this.store.insertVolume({ name, mountpoint, labels, anonymous });
    this.emit('volume', 'create', name, { driver: 'local' });
    return v;
  }

  usedBy(name) {
    return this.store.listContainers().filter(c => (c.runtime.volumes || []).includes(name)).map(c => c.id);
  }

  remove(name, force = false) {
    const v = this.store.getVolume(name);
    if (!v) throw httpError(404, `get ${name}: no such volume`);
    const users = this.usedBy(name);
    if (users.length && !force) throw httpError(409, `remove ${name}: volume is in use - [${users.join(', ')}]`);
    if (this.linuxSide) this.host.sh('rm -rf "$1"', [`/var/lib/tnc-dock/volumes/${name}`]).catch(() => {});
    else fs.rmSync(path.join(this.dir, name), { recursive: true, force: true });
    this.store.deleteVolume(name);
    this.emit('volume', 'destroy', name, { driver: 'local' });
  }

  toApi(v) {
    return {
      Name: v.name,
      Driver: v.driver,
      Mountpoint: v.mountpoint,
      Labels: v.labels,
      Scope: 'local',
      Options: null,
      CreatedAt: new Date(v.createdAt).toISOString(),
    };
  }

  /*
    Resolves Binds, Mounts, Tmpfs and the image's declared VOLUMEs into
    OCI mounts. Returns { ociMounts, apiMounts, volumes } where volumes are
    the names this container uses (for "in use" checks and rm -v).
  */
  resolve(hostConfig = {}, imageConfig = {}) {
    const ociMounts = [];
    const apiMounts = [];
    const volumes = [];
    const anonymous = [];
    const targets = new Set();

    const addBind = (source, target, readOnly) => {
      const engine = this._engineSocketSource(source);
      if (engine) {
        ociMounts.push({ destination: target, type: 'bind', source: engine, options: ['rbind', readOnly ? 'ro' : 'rw'] });
        apiMounts.push({ Type: 'bind', Source: source, Destination: target, Mode: readOnly ? 'ro' : '', RW: !readOnly, Propagation: 'rprivate' });
        targets.add(target);
        return;
      }
      ociMounts.push({ destination: target, type: 'bind', source: this.host.guestPath(source), options: ['rbind', readOnly ? 'ro' : 'rw'] });
      apiMounts.push({ Type: 'bind', Source: source, Destination: target, Mode: readOnly ? 'ro' : '', RW: !readOnly, Propagation: 'rprivate' });
      targets.add(target);
    };
    const addVolume = (name, target, readOnly, anon = false) => {
      const v = this.create(name, {}, anon);
      volumes.push(v.name);
      if (v.anonymous) anonymous.push(v.name);
      ociMounts.push({ destination: target, type: 'bind', source: this.linuxSide ? v.mountpoint : this.host.guestPath(v.mountpoint), options: ['rbind', readOnly ? 'ro' : 'rw'] });
      apiMounts.push({ Type: 'volume', Name: v.name, Source: v.mountpoint, Destination: target, Driver: 'local', Mode: readOnly ? 'ro' : 'z', RW: !readOnly, Propagation: '' });
      targets.add(target);
    };

    for (const spec of hostConfig.Binds || []) {
      const parts = splitBind(spec);
      if (parts.length < 2) throw httpError(400, `invalid volume specification: '${spec}'`);
      const [source, target, mode = ''] = parts;
      if (!target.startsWith('/')) throw httpError(400, `invalid mount config: mount path must be absolute: '${target}'`);
      const ro = mode.split(',').includes('ro');
      if (source.startsWith('/') || WIN_DRIVE.test(source)) {
        if (!this._engineSocketSource(source) && !fs.existsSync(source)) fs.mkdirSync(source, { recursive: true });
        addBind(source, target, ro);
      } else {
        addVolume(source, target, ro);
      }
    }

    for (const m of hostConfig.Mounts || []) {
      const target = m.Target || m.Destination;
      if (!target) throw httpError(400, 'invalid mount config: Target is required');
      if (m.Type === 'bind') {
        if (!this._engineSocketSource(m.Source) && !fs.existsSync(m.Source)) throw httpError(400, `invalid mount config for type "bind": bind source path does not exist: ${m.Source}`);
        addBind(m.Source, target, !!m.ReadOnly);
      } else if (m.Type === 'volume') {
        addVolume(m.Source || null, target, !!m.ReadOnly, !m.Source);
      } else if (m.Type === 'tmpfs') {
        const size = m.TmpfsOptions?.SizeBytes;
        ociMounts.push({ destination: target, type: 'tmpfs', source: 'tmpfs', options: ['nosuid', 'nodev', ...(size ? [`size=${size}`] : [])] });
        apiMounts.push({ Type: 'tmpfs', Source: '', Destination: target, Mode: '', RW: true, Propagation: '' });
        targets.add(target);
      } else {
        throw httpError(400, `mount type "${m.Type}" is not supported`);
      }
    }

    for (const [target, opts] of Object.entries(hostConfig.Tmpfs || {})) {
      ociMounts.push({ destination: target, type: 'tmpfs', source: 'tmpfs', options: ['nosuid', 'nodev', ...(opts ? opts.split(',') : [])] });
      targets.add(target);
    }

    // VOLUME instructions in the image get an anonymous volume unless covered. Not over the
    // kernel's filesystems: systemd images declare VOLUME /sys/fs/cgroup, and an empty folder
    // there hides the container's cgroups (systemd then thinks it is on cgroup v1 and stops).
    for (const target of Object.keys(imageConfig.Volumes || {})) {
      const t = path.posix.normalize(target);
      if (/^\/(proc|sys|dev)(\/|$)/.test(t)) continue;
      if (!targets.has(target)) addVolume(null, target, false, true);
    }

    return { ociMounts, apiMounts, volumes, anonymous };
  }
}

/* The engine socket asked for by a bind, as the Linux side should mount it, or null. */
Volumes.prototype._engineSocketSource = function (source) {
  const own = this.engineSocket && path.resolve(source) === path.resolve(this.engineSocket);
  if (!own && !ENGINE_SOCKETS.has(source)) return null;
  if (this.host.kind === 'vm' || this.host.kind === 'wsl') return this.guestEngineSocket;
  // native Linux: our socket as it is; the standard engine socket path only when no other engine owns it
  if (own) return source;
  return fs.existsSync(source) ? null : this.engineSocket;
};

module.exports = { Volumes, splitBind, ENGINE_SOCKETS };
