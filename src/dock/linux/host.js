/*
  src/dock/linux/host.js — Where dock's Linux work actually runs.

  dock's control plane (API, state, images, logs) always runs on the user's
  machine. Everything that needs a Linux kernel — overlayfs mounts, crun,
  network namespaces, iptables — goes through a LinuxHost:

    LocalLinuxHost  Linux: plain child processes (dock runs as root)
    RootlessLinuxHost  Linux as a normal user: user + mount + network namespaces (nsenter)
    VmLinuxHost     macOS: the tnc-vz MicroVM, via guest-init's spawn/connect
                    primitives over ~/.tnc/vmctl.sock
    WslLinuxHost    Windows: the "tnc-dock" WSL2 distro, via wsl.exe --exec

  Both expose the same three operations, so every runtime module is written
  once:
    run(argv, opts)      → { code, stdout, stderr }      (buffered)
    spawn(argv, opts)    → { stdout, stderr, write(), end(), kill(), exited }
    connect(ip, port)    → net.Socket-like duplex to a container port
  plus guestPath(hostPath): the path under which a host directory is visible
  to the Linux side (identity on Linux, VirtioFS mount on macOS).
*/

'use strict';

const fs    = require('fs');
const os    = require('os');
const net   = require('net');
const path  = require('path');
const { spawn: cpSpawn } = require('child_process');
const { PassThrough } = require('stream');
const { EventEmitter } = require('events');

const FRAME = { STDIN: 0, STDOUT: 1, STDERR: 2, EXIT: 3, SIGNAL: 4 };
const SIGNALS = { SIGHUP: 1, SIGINT: 2, SIGQUIT: 3, SIGKILL: 9, SIGUSR1: 10, SIGUSR2: 12, SIGTERM: 15 };

function collect(proc) {
  return new Promise(resolve => {
    const out = [], err = [];
    proc.stdout.on('data', c => out.push(c));
    proc.stderr.on('data', c => err.push(c));
    proc.exited.then(code => resolve({
      code,
      stdout: Buffer.concat(out).toString('utf8'),
      stderr: Buffer.concat(err).toString('utf8'),
    }));
  });
}

class LinuxHostBase {
  async run(argv, opts = {}) {
    const proc = this.spawn(argv, opts);
    const result = collect(proc);
    if (opts.input !== undefined) proc.write(opts.input);
    proc.end();
    return result;
  }

  // run() that throws with the command's stderr on a non-zero exit.
  async check(argv, opts = {}) {
    const r = await this.run(argv, opts);
    if (r.code !== 0) {
      const what = argv[0] === '/bin/sh' ? 'Linux step' : `${argv[0]} ${argv.slice(1, 3).join(' ')}`;
      const err = new Error(`${what} failed (exit ${r.code}): ${(r.stderr || r.stdout).trim().slice(0, 500) || 'no output'}`);
      err.result = r;
      throw err;
    }
    return r;
  }

  // Runs a fixed shell script. Values must be passed as positional args ($1..),
  // never interpolated, so nothing user-controlled is ever parsed by the shell.
  sh(script, args = [], opts = {}) {
    return this.check(['/bin/sh', '-c', script, 'dock', ...args.map(String)], opts);
  }
}

/* ─── Linux: local processes ─────────────────────────────────────────────── */

class LocalLinuxHost extends LinuxHostBase {
  constructor() {
    super();
    this.kind = 'local';
  }

  async ready() {
    if (process.getuid && process.getuid() !== 0) {
      throw new Error('dock on Linux must run as root (it manages namespaces, mounts and iptables)');
    }
  }

  guestPath(hostPath) { return hostPath; }

  async isUp() { return true; }

  binaries() {
    const arch = process.arch === 'arm64' ? 'aarch64' : 'x86_64';
    const synzBin = path.join(process.env.SYNZ_HOME || path.join(os.homedir(), '.synz'), 'bin');
    const bundled = path.join(synzBin, `crun-linux-${arch}`);   // from synz setup
    const busybox = process.env.SYNZ_BUSYBOX || process.env.TNC_BUSYBOX || path.join(synzBin, `tnc-busybox-linux-${arch}`);
    return {
      crun: process.env.SYNZ_CRUN || process.env.TNC_CRUN || (fs.existsSync(bundled) ? bundled : 'crun'),
      shim: process.env.SYNZ_SHIM || process.env.TNC_SHIM || path.join(synzBin, `tnc-shim-linux-${arch}`),
      busybox: fs.existsSync(busybox) ? busybox : null,     // static, for cp (from synz setup)
    };
  }

  spawn(argv, { env, cwd } = {}) {
    const child = cpSpawn(argv[0], argv.slice(1), {
      cwd: cwd || '/',
      env: env ? Object.fromEntries(env.map(kv => { const i = kv.indexOf('='); return [kv.slice(0, i), kv.slice(i + 1)]; })) : process.env,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    const exited = new Promise(resolve => {
      child.on('error', () => resolve(127));
      child.on('close', (code, signal) => resolve(code ?? 128 + (os.constants.signals[signal] || 0)));
    });
    child.stdin.on('error', () => {});
    return {
      stdout: child.stdout,
      stderr: child.stderr,
      write: d => child.stdin.write(d),
      end: () => child.stdin.end(),
      kill: (sig = 'SIGTERM') => { try { child.kill(sig); } catch (_) {} },
      exited,
    };
  }

  connect(ip, port) {
    return net.createConnection({ host: ip, port });
  }
}

/* ─── Linux without root: user namespaces ────────────────────────────────── */

/*
  Rootless mode (a normal user, no sudo). The Linux side is a set of
  namespaces this user owns, kept by a small holder process, the way the
  MicroVM is on macOS:
    user   this user is root inside; the rest of its /etc/subuid and
           /etc/subgid ranges map the other ids (images with several users)
    mount  a private /run (netns files, crun state) and /var/lib/tnc-dock,
           which lives in <dock home>/rootless/lib
    net    the bridges, veths and iptables rules of every dock network;
           pasta (or slirp4netns) connects it to this machine's network
  Commands run in it through nsenter; container ports are reached through
  tnc-shim connect inside it. The holder outlives daemon restarts, so
  containers keep running; `dock vm-restart` and `dock reset` stop it.
  Overlay mounts use userxattr; cgroup limits are not available (crun runs
  with --cgroup-manager=disabled) and /info says so.
*/
const ROOTLESS_SETUP = `
set -e
data="$1"
mkdir -p "$data/lib" "$data/save"
# the host's resolver files live under /run, which is replaced below: keep copies
[ -r /run/systemd/resolve/resolv.conf ] && cp /run/systemd/resolve/resolv.conf "$data/save/resolved.conf" || true
real=$(readlink -f /etc/resolv.conf 2>/dev/null || echo /etc/resolv.conf)
[ -r "$real" ] && cp "$real" "$data/save/resolv.conf" || true
mount -t tmpfs -o mode=755 tnc-run /run
mkdir -p /run/netns /run/tnc-dock /run/crun /run/tnc-xdg /run/systemd/resolve
[ -f "$data/save/resolved.conf" ] && cp "$data/save/resolved.conf" /run/systemd/resolve/resolv.conf || true
case "$real" in /run/*) mkdir -p "$(dirname "$real")"; cp "$data/save/resolv.conf" "$real" 2>/dev/null || true;; esac
mount -t tmpfs -o mode=755 tnc-lib /var/lib
mkdir -p /var/lib/tnc-dock
mount --bind "$data/lib" /var/lib/tnc-dock
echo tnc-rootless-ready
exec sleep 2147483647
`;

const ROOTLESS_MARK = 'tnc-rootless-ready';
const ROOTLESS_DNS = '10.0.2.3';
const which = cmd => (process.env.PATH || '').split(path.delimiter).map(d => path.join(d, cmd)).find(f => { try { fs.accessSync(f, fs.constants.X_OK); return true; } catch (_) { return false; } }) || null;
const pidAlive = pid => { try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; } };

/*
  What rootless mode needs on this machine. Returns a list of problems, each
  with the command that fixes it (empty: ready).
*/
function rootlessProblems({ user = os.userInfo().username, read = f => fs.readFileSync(f, 'utf8'), has = which } = {}) {
  const out = [];
  const [maj, min] = os.release().split('.').map(Number);
  if (maj < 5 || (maj === 5 && min < 11)) out.push(`Linux ${os.release()} is too old: rootless mode needs 5.11 or newer (overlay mounts in user namespaces)`);
  for (const c of ['unshare', 'nsenter', 'newuidmap', 'newgidmap', 'iptables', 'ip']) {
    if (!has(c)) out.push(`${c} is missing: sudo apt-get install -y uidmap util-linux iproute2 iptables   (Fedora: sudo dnf install shadow-utils util-linux iproute iptables)`);
  }
  if (!has('pasta') && !has('slirp4netns')) out.push('no user-mode network: sudo apt-get install -y passt   (or slirp4netns)');
  const ranges = f => { try { return read(f).split('\n').some(l => l.split(':')[0] === user || l.split(':')[0] === String(process.getuid())); } catch (_) { return false; } };
  if (!ranges('/etc/subuid') || !ranges('/etc/subgid')) out.push(`no subordinate ids for ${user}: sudo usermod --add-subuids 100000-165535 --add-subgids 100000-165535 ${user}`);
  try { if (read('/proc/sys/kernel/apparmor_restrict_unprivileged_userns').trim() === '1') out.push('AppArmor blocks user namespaces (Ubuntu 23.10+): sudo sysctl -w kernel.apparmor_restrict_unprivileged_userns=0   (keep it: add the line to /etc/sysctl.d/60-synz.conf)'); } catch (_) {}
  try { if (read('/proc/sys/kernel/unprivileged_userns_clone').trim() === '0') out.push('user namespaces are off: sudo sysctl -w kernel.unprivileged_userns_clone=1'); } catch (_) {}
  try { if (Number(read('/proc/sys/user/max_user_namespaces').trim()) === 0) out.push('user namespaces are off: sudo sysctl -w user.max_user_namespaces=28633'); } catch (_) {}
  return [...new Set(out)];
}

class RootlessLinuxHost extends LocalLinuxHost {
  constructor({ log = () => {}, home = process.env.SYNZ_DOCK_HOME || process.env.TNC_DOCK_HOME || path.join(os.homedir(), '.synz', 'dock') } = {}) {
    super();
    this.kind = 'rootless';
    this.log = log;
    this.dir = path.join(home, 'rootless');
    this.pidFile = path.join(this.dir, 'holder.pid');
    this.netPidFile = path.join(this.dir, 'net.pid');
    this.pid = null;
    this.gateway = null;
    this._starting = null;
    this.cgroupBase = null;          // the parent of container cgroups, when this user has a delegated tree
    this.cgroupControllers = [];
  }

  // With a delegated cgroup tree (see _setupCgroups) crun manages cgroups as for root; without one it runs without.
  cgroupManager() { return this.cgroupBase ? 'cgroupfs' : 'disabled'; }

  cgroupParent() { return this.cgroupBase || undefined; }

  // Containers ask the forwarder of the user-mode network (see _startNetwork).
  resolvConf() { return `nameserver ${ROOTLESS_DNS}\n`; }

  warnings() {
    if (!this.cgroupBase) {
      return ['rootless mode without a delegated cgroup: memory, CPU and process limits (-m, --cpus, --pids-limit) are not enforced and pause is not available; start dock from a systemd user session (synz autostart on) to get them'];
    }
    const missing = ['memory', 'cpu', 'pids', 'io'].filter(c => !this.cgroupControllers.includes(c));
    return missing.length ? [`rootless mode: the ${missing.join(', ')} controller${missing.length > 1 ? 's are' : ' is'} not delegated to this user, so those limits are not enforced (sudo systemctl edit user@.service: [Service] Delegate=cpu cpuset io memory pids)`] : [];
  }

  /*
    cgroups without root: only in a tree this user owns. systemd delegates
    user@UID.service to its user; daemon-main.js starts the daemon in a
    Delegate=yes scope under it (the user service of `dock autostart on` has
    Delegate=yes too). In that cgroup D:
      D/holder            the namespace holder
      D/daemon            the daemon that set it up (D itself must hold no
                          processes to hand controllers to its children)
      D/containers/<id>   one per container (crun --cgroup-manager=cgroupfs)
    A restarted daemon finds D again through the holder. Without a delegated
    cgroup, containers run without limits (cgroupManager() = disabled).
  */
  _setupCgroups(fresh) {
    this.cgroupBase = null;
    this.cgroupControllers = [];
    const cg = '/sys/fs/cgroup';
    const cgroupOf = pid => {
      try { return (fs.readFileSync(`/proc/${pid}/cgroup`, 'utf8').split('\n').find(l => l.startsWith('0::')) || '').slice(3).trim() || null; } catch (_) { return null; }
    };
    const writable = p => { try { fs.accessSync(p, fs.constants.W_OK); return true; } catch (_) { return false; } };
    let base = null;
    if (fresh) {
      base = cgroupOf(process.pid);
      if (!base || base === '/' || !writable(`${cg}${base}`) || !writable(`${cg}${base}/cgroup.procs`)) return;
      try {
        for (const d of ['daemon', 'holder', 'containers']) fs.mkdirSync(`${cg}${base}/${d}`, { recursive: true });
        // everything in D moves down one level: the holder to holder/, the rest (this daemon, its helpers) to daemon/
        const pids = fs.readFileSync(`${cg}${base}/cgroup.procs`, 'utf8').split('\n').filter(Boolean);
        for (const pid of pids) {
          try { fs.writeFileSync(`${cg}${base}/${Number(pid) === this.pid ? 'holder' : 'daemon'}/cgroup.procs`, pid); } catch (_) {}
        }
        if (cgroupOf(this.pid) !== `${base}/holder`) fs.writeFileSync(`${cg}${base}/holder/cgroup.procs`, String(this.pid));
      } catch (err) {
        this.log?.(`rootless cgroups: ${err.message}`);
        return;
      }
    } else {
      const h = cgroupOf(this.pid);
      if (!h || !h.endsWith('/holder')) return;
      base = h.slice(0, -'/holder'.length);
      if (!writable(`${cg}${base}/containers`)) return;
    }
    let available = [];
    try { available = fs.readFileSync(`${cg}${base}/cgroup.controllers`, 'utf8').trim().split(/\s+/).filter(Boolean); } catch (_) { return; }
    for (const dir of [`${cg}${base}`, `${cg}${base}/containers`]) {
      for (const c of ['cpu', 'cpuset', 'io', 'memory', 'pids']) {
        if (available.includes(c)) { try { fs.writeFileSync(`${dir}/cgroup.subtree_control`, `+${c}`); } catch (_) {} }
      }
    }
    try { this.cgroupControllers = fs.readFileSync(`${cg}${base}/containers/cgroup.controllers`, 'utf8').trim().split(/\s+/).filter(Boolean); } catch (_) {}
    this.cgroupBase = `${base}/containers`;
  }

  _holderPid() {
    let pid;
    try { pid = Number(fs.readFileSync(this.pidFile, 'utf8').trim()); } catch (_) { return null; }
    if (!pid || !pidAlive(pid)) return null;
    // the pid may have been reused: it must be our holder, in a user namespace of its own
    try {
      if (!fs.readFileSync(`/proc/${pid}/cmdline`, 'utf8').includes('2147483647')) return null;
      if (fs.readlinkSync(`/proc/${pid}/ns/user`) === fs.readlinkSync('/proc/self/ns/user')) return null;
    } catch (_) { return null; }
    return pid;
  }

  async isUp() { return !!this._holderPid(); }

  ready() {
    if (this.pid && this._holderPid() === this.pid) return Promise.resolve();
    if (!this._starting) this._starting = this._start().finally(() => { this._starting = null; });
    return this._starting;
  }

  async _start() {
    const found = this._holderPid();
    if (found) {
      this.pid = found;
      this._setupCgroups(false);
    } else {
      const problems = rootlessProblems();
      if (problems.length) throw new Error(`rootless mode is not ready on this machine:\n  - ${problems.join('\n  - ')}`);
      fs.mkdirSync(this.dir, { recursive: true, mode: 0o700 });
      this.pid = await this._startHolder();
      this._setupCgroups(true);           // before pasta starts, so D holds no stray processes
      await this._startNetwork();
    }
    const r = await this.run(['/bin/sh', '-c', "ip -4 route show default | awk '{print $3; exit}'"]);
    this.gateway = r.stdout.trim() || null;
    if (!this.gateway) throw new Error('rootless network is not up (no default route in the namespace); see ' + path.join(this.dir, 'net.log'));
  }

  _startHolder() {
    return new Promise((resolve, reject) => {
      const log = fs.openSync(path.join(this.dir, 'holder.log'), 'a');
      const child = cpSpawn('unshare', ['--user', '--map-root-user', '--map-auto', '--mount', '--net', '--propagation', 'private',
        '--', '/bin/sh', '-c', ROOTLESS_SETUP, 'tnc-rootless', this.dir], { stdio: ['ignore', 'pipe', log], detached: true });
      fs.closeSync(log);
      let out = '';
      const timer = setTimeout(() => { child.kill('SIGKILL'); reject(new Error(`the rootless namespace did not start; see ${path.join(this.dir, 'holder.log')}`)); }, 15000);
      child.stdout.on('data', d => {
        out += d;
        if (!out.includes(ROOTLESS_MARK)) return;
        clearTimeout(timer);
        child.stdout.destroy();
        child.unref();
        fs.writeFileSync(this.pidFile, String(child.pid));
        resolve(child.pid);
      });
      child.on('error', err => { clearTimeout(timer); reject(err); });
      child.on('exit', code => { clearTimeout(timer); reject(new Error(`the rootless namespace exited (code ${code}); see ${path.join(this.dir, 'holder.log')}`)); });
    });
  }

  /*
    pasta (preferred) or slirp4netns gives the namespace this machine's network,
    without root. Both use the same small, fixed layout, so it never overlaps the
    machine's own addresses or dock's bridges: the namespace is 10.0.2.100/24,
    10.0.2.2 reaches this machine (host.tnc.internal), 10.0.2.3 forwards DNS to
    its resolver (also when that is systemd-resolved's 127.0.0.53).
  */
  async _startNetwork() {
    const log = fs.openSync(path.join(this.dir, 'net.log'), 'a');
    const pasta = which('pasta');
    const args = pasta
      ? [pasta, ['--config-net', '--quiet', '--foreground', '-a', '10.0.2.100', '-n', '24', '-g', '10.0.2.2', '--dns-forward', ROOTLESS_DNS,
                 '-t', 'none', '-u', 'none', '-T', 'none', '-U', 'none', String(this.pid)]]
      : [which('slirp4netns'), ['--configure', '--mtu=65520', String(this.pid), 'tap0']];
    const child = cpSpawn(args[0], args[1], { stdio: ['ignore', log, log], detached: true });
    fs.closeSync(log);
    child.unref();
    fs.writeFileSync(this.netPidFile, String(child.pid));
    for (let i = 0; i < 50; i++) {
      const r = await this.run(['/bin/sh', '-c', 'ip -4 route show default']);
      if (r.stdout.trim()) return;
      if (child.exitCode !== null) break;
      await new Promise(res => setTimeout(res, 100));
    }
    throw new Error(`${path.basename(args[0])} did not bring up the rootless network; see ${path.join(this.dir, 'net.log')}`);
  }

  _ns(argv) {
    // after a daemon restart, ports and health checks are restored before ready(): find the holder now
    if (!this.pid) this.pid = this._holderPid();
    if (!this.pid) throw new Error('the rootless namespace is not running');
    return ['nsenter', '--target', String(this.pid), '--user', '--mount', '--net', '--', ...argv];
  }

  spawn(argv, opts = {}) {
    // crun keeps its state under XDG_RUNTIME_DIR in a user namespace: point it at the private /run.
    // TNC_ROOTLESS tells the Linux-side scripts (rootfs.js) to use user.* overlay xattrs.
    const base = opts.env || Object.entries(process.env).map(([k, v]) => `${k}=${v}`);
    return super.spawn(this._ns(argv), { ...opts, env: [...base, 'XDG_RUNTIME_DIR=/run/tnc-xdg', 'TNC_ROOTLESS=1'] });
  }

  // TCP to a container: tnc-shim connect inside the namespace relays the bytes.
  connect(ip, port) {
    const [cmd, ...args] = this._ns([this.binaries().shim, 'connect', ip, String(port)]);
    const child = cpSpawn(cmd, args, { stdio: ['pipe', 'pipe', 'ignore'] });
    const duplex = require('stream').Duplex.from({ writable: child.stdin, readable: child.stdout });
    child.on('error', err => duplex.destroy(err));
    child.on('close', code => { if (code) duplex.destroy(Object.assign(new Error(`connect ${ip}:${port} failed`), { code: 'ECONNREFUSED' })); });
    duplex.on('close', () => { try { child.kill(); } catch (_) {} });
    return duplex;
  }

  // Ends the namespace (and every container in it).
  stop() {
    for (const f of [this.netPidFile, this.pidFile]) {
      try { const pid = Number(fs.readFileSync(f, 'utf8')); if (pid) process.kill(pid, 'SIGKILL'); } catch (_) {}
      fs.rmSync(f, { force: true });
    }
    this.pid = null;
  }
}

const { rootlessMode } = require('../paths');

/* ─── macOS: tnc-vz MicroVM ──────────────────────────────────────────────── */

const VM_DIR    = path.join(os.homedir(), '.tnc');
const VM_SOCK   = path.join(VM_DIR, 'vmctl.sock');
const TNC_VZ    = path.join(VM_DIR, 'bin', 'tnc-vz');
const VZ_CTL    = path.join(VM_DIR, 'vzctl.sock');
const DATA_DISK = path.join(require('../paths').dockHome(), 'vm-disk.img');

// Opens a vmctl connection, sends one JSON request line, resolves with the
// socket and the parsed reply line; any bytes after the line stay buffered.
function vmRequest(request, timeout = 5000) {
  return new Promise((resolve, reject) => {
    const sock = net.createConnection(VM_SOCK);
    let buf = Buffer.alloc(0);
    const timer = setTimeout(() => { sock.destroy(); reject(new Error(`MicroVM did not answer "${request.cmd}"`)); }, timeout);
    const onData = chunk => {
      buf = Buffer.concat([buf, chunk]);
      const nl = buf.indexOf(10);
      if (nl === -1) return;
      clearTimeout(timer);
      sock.removeListener('data', onData);
      sock.pause();
      let reply;
      try { reply = JSON.parse(buf.subarray(0, nl).toString('utf8')); } catch (e) {
        sock.destroy();
        return reject(new Error(`bad MicroVM reply: ${buf.subarray(0, nl)}`));
      }
      resolve({ sock, reply, rest: buf.subarray(nl + 1) });
    };
    sock.on('connect', () => sock.write(JSON.stringify(request) + '\n'));
    sock.on('data', onData);
    sock.on('error', err => { clearTimeout(timer); reject(new Error(`MicroVM unreachable: ${err.message}`)); });
  });
}

const b64argv = list => Buffer.from(list.map(s => s + '\0').join(''), 'utf8').toString('base64');

/*
  Mac folders the MicroVM sees (VirtioFS): $HOME at /workspace and /private/tmp
  at /tmp_host (mounted by guest-init), plus /Volumes, /private/var/folders and
  the folders in `synz config --share`, mounted by tag on first use.
*/
function vmShares(extra = []) {
  const list = [
    { host: '/private/tmp', also: ['/tmp'], guest: '/tmp_host' },
    { host: '/private/var/folders', also: ['/var/folders'], guest: '/mnt/tnc/varfolders', tag: 'tnc_varfolders' },
    { host: '/Volumes', also: [], guest: '/mnt/tnc/volumes', tag: 'tnc_volumes' },
    ...extra.map((h, i) => ({ host: h, also: [], guest: `/mnt/tnc/share-${i}`, tag: `tnc_share_${i}` })),
  ];
  return list;
}

class VmLinuxHost extends LinuxHostBase {
  // memMB is a ceiling: VZ backs guest memory lazily, so the footprint is what
  // the guest actually touches. Set with `synz config` (or SYNZ_DOCK_VM_MEMORY_MB).
  constructor({ log = () => {}, memMB, cpus } = {}) {
    super();
    const cfg = require('../config').effective();
    this.kind = 'vm';
    this.log = log;
    this.memMB = memMB || cfg.memoryMB;
    this.cpus = cpus || cfg.cpus;
    this.diskGB = cfg.diskGB;
    this.home = os.homedir();
    this.shares = vmShares(cfg.shares);
    this.unmounted = new Set();     // share tags this MicroVM could not mount (an older tnc-vz)
    this._sharesReady = false;
    this._booting = null;
  }

  // Mac paths → where the Linux side sees them.
  guestPath(hostPath) {
    const abs = path.resolve(hostPath);
    if (abs === this.home) return '/workspace';
    if (abs.startsWith(this.home + path.sep)) return '/workspace' + abs.slice(this.home.length).split(path.sep).join('/');
    for (const sh of this.shares) {
      for (const prefix of [sh.host, ...sh.also]) {
        if (abs !== prefix && !abs.startsWith(prefix + path.sep)) continue;
        if (sh.tag && this.unmounted.has(sh.tag)) break;
        return sh.guest + abs.slice(prefix.length).split(path.sep).join('/');
      }
    }
    const shared = [this.home, ...this.shares.filter(s => !this.unmounted.has(s.tag)).map(s => s.host)].join(', ');
    const err = new Error(`${abs} is not in a folder shared with the MicroVM (${shared}); add one with: synz config --share /path`);
    err.statusCode = 400;
    throw err;
  }

  // Mounts the tagged shares once per boot; a tag the VM lacks makes guestPath refuse that folder.
  async _mountShares() {
    if (this._sharesReady) return;
    // right after boot the virtiofs devices may still be probing: a failed tag is retried for ~3 s
    let tagged = this.shares.filter(s => s.tag);
    for (let attempt = 0; attempt < 15 && tagged.length; attempt++) {
      if (attempt) await new Promise(r => setTimeout(r, 200));
      const r = await this.run(['/bin/sh', '-c',
        'while [ $# -gt 1 ]; do mkdir -p "$2"; mountpoint -q "$2" || mount -t virtiofs "$1" "$2" 2>/dev/null || echo "$1"; shift 2; done',
        'dock', ...tagged.flatMap(s => [s.tag, s.guest])]);
      const failed = new Set(r.stdout.split('\n').map(x => x.trim()).filter(Boolean));
      tagged = tagged.filter(s => failed.has(s.tag));
    }
    this.unmounted = new Set(tagged.map(s => s.tag));
    if (this.unmounted.size) this.log(`shared folders not available in this MicroVM: ${[...this.unmounted].join(', ')} (an older tnc-vz? run: synz setup)`);
    this._sharesReady = true;
  }

  binaries() {
    return { crun: '/usr/bin/crun', shim: '/usr/bin/tnc-shim', busybox: '/bin/busybox.static' };
  }

  // Sets the memory balloon target (MB); resolves with the target tnc-vz applied.
  balloon(mb) {
    return new Promise(resolve => {
      const s = net.createConnection(VZ_CTL, () => s.write(mb ? `balloon ${Math.round(mb)}\n` : 'target\n'));
      let buf = '';
      s.on('data', d => { buf += d; });
      s.on('end', () => { const m = /^ok (\d+)/.exec(buf); resolve(m ? Number(m[1]) : null); });
      s.on('error', () => resolve(null));
      s.setTimeout(3000, () => { s.destroy(); resolve(null); });
    });
  }

  // Stops the MicroVM (idle sleep). It boots again on the next ready().
  async stop() {
    this._sharesReady = false;
    await new Promise(resolve => {
      const p = cpSpawn(TNC_VZ, ['stop'], { stdio: 'ignore' });
      p.on('close', resolve);
      p.on('error', resolve);
    });
  }

  async _ping() {
    try {
      const { sock, reply } = await vmRequest({ cmd: 'ping' }, 1500);
      sock.destroy();
      return reply;
    } catch (_) {
      return null;
    }
  }

  // True when the MicroVM is running with the dock runtime (never boots it).
  async isUp() {
    const pong = await this._ping();
    return !!(pong && pong.dock === 1);
  }

  async ready() {
    const pong = await this._ping();
    if (pong && pong.dock === 1) return this._mountShares();
    if (pong && !pong.dock) {
      throw new Error('The running MicroVM has no dock runtime. Run: synz setup');
    }
    this._sharesReady = false;
    if (!this._booting) this._booting = this._boot().finally(() => { this._booting = null; });
    await this._booting;
    return this._mountShares();
  }

  async _boot() {
    if (!fs.existsSync(TNC_VZ)) throw new Error('The dock runtime is not installed. Run: synz setup');
    this.log(`booting MicroVM (${this.cpus} CPUs, ${this.memMB} MB)`);
    const out = fs.openSync(path.join(VM_DIR, 'tnc-vz.log'), 'a');
    fs.mkdirSync(path.dirname(DATA_DISK), { recursive: true });
    const child = cpSpawn(TNC_VZ, ['start', '--cpus', String(this.cpus), '--mem', String(this.memMB), '--workspace', this.home,
                                   '--disk', DATA_DISK, '--disk-size', String(this.diskGB || 64),
                                   '--shares', this.shares.filter(s => s.tag).map(s => `${s.tag}=${s.host}`).join(',')], {
      detached: true, stdio: ['ignore', out, out],
    });
    child.unref();
    fs.closeSync(out);
    const deadline = Date.now() + 30000;
    while (Date.now() < deadline) {
      const pong = await this._ping();
      if (pong) {
        if (!pong.dock) throw new Error('MicroVM booted without the dock runtime. Run: synz setup');
        return;
      }
      await new Promise(r => setTimeout(r, 200));
    }
    throw new Error('MicroVM did not become ready within 30s (see ~/.tnc/tnc-vz.log)');
  }

  spawn(argv, { env, cwd } = {}) {
    const stdout = new PassThrough();
    const stderr = new PassThrough();
    const events = new EventEmitter();
    let sock = null;
    let exitCode = null;
    const pending = [];
    const send = (type, payload = Buffer.alloc(0)) => {
      const hdr = Buffer.alloc(5);
      hdr[0] = type;
      hdr.writeUInt32BE(payload.length, 1);
      const frame = Buffer.concat([hdr, payload]);
      if (sock) sock.write(frame); else pending.push(frame);
    };

    const exited = new Promise(resolve => events.once('exit', resolve));
    const finish = code => {
      if (exitCode !== null) return;
      exitCode = code;
      stdout.end();
      stderr.end();
      events.emit('exit', code);
    };

    const request = { cmd: 'spawn', argv_b64: b64argv(argv), cwd: cwd || '/' };
    if (env) request.env_b64 = b64argv(env);

    vmRequest(request, 10000).then(({ sock: s, reply, rest }) => {
      if (!reply.ok) {
        stderr.write(`${reply.error}\n`);
        s.destroy();
        return finish(127);
      }
      sock = s;
      for (const f of pending.splice(0)) sock.write(f);
      let buf = rest;
      const parse = () => {
        while (buf.length >= 5) {
          const len = buf.readUInt32BE(1);
          if (buf.length < 5 + len) return;
          const type = buf[0];
          const payload = buf.subarray(5, 5 + len);
          buf = buf.subarray(5 + len);
          if (type === FRAME.STDOUT) stdout.write(payload);
          else if (type === FRAME.STDERR) stderr.write(payload);
          else if (type === FRAME.EXIT) { finish(payload.readInt32BE(0)); sock.end(); }
        }
      };
      sock.on('data', chunk => { buf = Buffer.concat([buf, chunk]); parse(); });
      sock.on('close', () => finish(exitCode ?? 255));
      sock.on('error', () => {});
      sock.resume();
      parse();
    }).catch(err => {
      stderr.write(`${err.message}\n`);
      finish(127);
    });

    return {
      stdout,
      stderr,
      write: d => send(FRAME.STDIN, Buffer.isBuffer(d) ? d : Buffer.from(String(d))),
      end: () => send(FRAME.STDIN),
      kill: (sig = 'SIGTERM') => send(FRAME.SIGNAL, Buffer.from([SIGNALS[sig] || 15])),
      exited,
    };
  }

  // Returns a duplex stream immediately; bytes written before the VM accepts
  // the connection are queued.
  connect(ip, port) {
    const client = new PassThrough();
    const fromVm = new PassThrough();
    const duplex = require('stream').Duplex.from({ writable: client, readable: fromVm });
    vmRequest({ cmd: 'connect', host: ip, port }, 5000).then(({ sock, reply, rest }) => {
      if (!reply.ok) {
        sock.destroy();
        duplex.destroy(new Error(reply.error));
        return;
      }
      if (rest.length) fromVm.write(rest);
      duplex.emit('ready');              // the guest's TCP connect succeeded
      sock.pipe(fromVm);
      client.pipe(sock);
      sock.on('error', e => duplex.destroy(e));
      duplex.on('close', () => sock.destroy());
      sock.resume();
    }).catch(err => duplex.destroy(err));
    return duplex;
  }
}

/* ─── Windows: WSL2 distro "tnc-dock" ────────────────────────────────────── */

// C:\Users\me\x → /mnt/c/Users/me/x (WSL automount). UNC and relative paths are rejected.
function windowsToWsl(winPath) {
  const m = /^([A-Za-z]):[\\/]?(.*)$/.exec(winPath);
  if (!m) {
    const err = new Error(`${winPath} is not a local Windows drive path; dock can only share drive paths (C:\\...) with WSL`);
    err.statusCode = 400;
    throw err;
  }
  const rest = m[2].split(/[\\/]+/).filter(Boolean).join('/');
  return `/mnt/${m[1].toLowerCase()}${rest ? '/' + rest : ''}`;
}

class WslLinuxHost extends LinuxHostBase {
  constructor({ log = () => {}, distro = process.env.SYNZ_WSL_DISTRO || process.env.TNC_WSL_DISTRO || 'tnc-dock', wsl = process.env.SYNZ_WSL_EXE || process.env.TNC_WSL_EXE || 'wsl.exe' } = {}) {
    super();
    this.kind = 'wsl';
    this.log = log;
    this.distro = distro;
    this.wslCmd = Array.isArray(wsl) ? wsl : [wsl];   // tests pass [node, fake-wsl.js]
    this._readyAt = 0;
  }

  guestPath(hostPath) { return windowsToWsl(path.win32.resolve(hostPath)); }

  binaries() {
    return { crun: '/usr/bin/crun', shim: '/usr/bin/tnc-shim', busybox: '/bin/busybox.static' };
  }

  _wslArgs(argv, { env, cwd } = {}) {
    return ['-d', this.distro, '-u', 'root', '--cd', cwd || '/', '--exec',
            ...(env ? ['/usr/bin/env', '-i', ...env] : []), ...argv];
  }

  _list(running) {
    return new Promise(resolve => {
      const child = cpSpawn(this.wslCmd[0], [...this.wslCmd.slice(1), '--list', '--quiet', ...(running ? ['--running'] : [])], { windowsHide: true });
      const chunks = [];
      child.stdout.on('data', c => chunks.push(c));
      child.on('error', () => resolve(null));
      child.on('close', code => {
        if (code !== 0) return resolve(running ? [] : null);
        // wsl.exe writes UTF-16LE
        const raw = Buffer.concat(chunks);
        const text = raw.includes(0) ? raw.toString('utf16le') : raw.toString('utf8');
        resolve(text.split(/\r?\n/).map(x => x.replace(/\0/g, '').trim()).filter(Boolean));
      });
    });
  }

  async isUp() {
    const running = await this._list(true);
    return !!running && running.includes(this.distro);
  }

  async ready() {
    if (Date.now() - this._readyAt < 5000) return;
    const distros = await this._list(false);
    if (distros === null) throw new Error(require('../setup').wslMissingMessage());
    if (!distros.includes(this.distro)) throw new Error(`The WSL distro "${this.distro}" is missing. Run: synz setup`);
    const r = await this.run(['/usr/local/bin/tnc-wsl-init']);     // also starts the distro
    if (r.code !== 0) throw new Error(`could not start WSL distro ${this.distro}: ${r.stderr || r.stdout}`);
    this._readyAt = Date.now();
  }

  // Idle sleep: stopping the distro lets WSL shut its VM down and free the memory.
  async stop() {
    this._readyAt = 0;
    await new Promise(resolve => {
      const p = cpSpawn(this.wslCmd[0], [...this.wslCmd.slice(1), '--terminate', this.distro], { stdio: 'ignore', windowsHide: true });
      p.on('close', resolve);
      p.on('error', resolve);
    });
  }

  spawn(argv, opts = {}) {
    const child = cpSpawn(this.wslCmd[0], [...this.wslCmd.slice(1), ...this._wslArgs(argv, opts)], { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
    const exited = new Promise(resolve => {
      child.on('error', () => resolve(127));
      child.on('close', code => resolve(code ?? 255));
    });
    child.stdin.on('error', () => {});
    return {
      stdout: child.stdout,
      stderr: child.stderr,
      write: d => child.stdin.write(d),
      end: () => child.stdin.end(),
      kill: (sig = 'SIGTERM') => { try { child.kill(sig); } catch (_) {} },
      exited,
    };
  }

  // TCP to a container: tnc-shim connect inside the distro relays the bytes.
  connect(ip, port) {
    const child = cpSpawn(this.wslCmd[0], [...this.wslCmd.slice(1), ...this._wslArgs(['/usr/bin/tnc-shim', 'connect', ip, String(port)])],
                          { stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true });
    const duplex = require('stream').Duplex.from({ writable: child.stdin, readable: child.stdout });
    child.on('error', err => duplex.destroy(err));
    child.on('close', code => { if (code) duplex.destroy(Object.assign(new Error(`connect ${ip}:${port} failed`), { code: 'ECONNREFUSED' })); });
    duplex.on('close', () => { try { child.kill(); } catch (_) {} });
    return duplex;
  }

  async probe(ip, port) {
    return (await this.run(['/usr/bin/tnc-shim', 'probe', ip, String(port)])).code === 0;
  }
}

function createLinuxHost(opts = {}) {
  if (process.platform === 'linux') return rootlessMode() ? new RootlessLinuxHost(opts) : new LocalLinuxHost(opts);
  if (process.platform === 'darwin') return new VmLinuxHost(opts);
  if (process.platform === 'win32') return new WslLinuxHost(opts);
  throw new Error(`dock does not support ${process.platform}`);
}

module.exports = { createLinuxHost, LocalLinuxHost, RootlessLinuxHost, VmLinuxHost, WslLinuxHost, windowsToWsl, vmRequest, vmShares, rootlessMode, rootlessProblems, ROOTLESS_SETUP };
