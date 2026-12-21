/*
  src/dock/runtime/spec.js — Builds the OCI runtime config (config.json) for crun.

  Defaults match what existing engines give a container: the same capability
  set, masked /proc paths, /dev setup and rlimits, so images behave the same.
*/

'use strict';

const { defaultSeccomp } = require('./seccomp');

const ALL_CAPS = [
  'CAP_CHOWN', 'CAP_DAC_OVERRIDE', 'CAP_DAC_READ_SEARCH', 'CAP_FOWNER', 'CAP_FSETID', 'CAP_KILL', 'CAP_SETGID',
  'CAP_SETUID', 'CAP_SETPCAP', 'CAP_LINUX_IMMUTABLE', 'CAP_NET_BIND_SERVICE', 'CAP_NET_BROADCAST', 'CAP_NET_ADMIN',
  'CAP_NET_RAW', 'CAP_IPC_LOCK', 'CAP_IPC_OWNER', 'CAP_SYS_MODULE', 'CAP_SYS_RAWIO', 'CAP_SYS_CHROOT', 'CAP_SYS_PTRACE',
  'CAP_SYS_PACCT', 'CAP_SYS_ADMIN', 'CAP_SYS_BOOT', 'CAP_SYS_NICE', 'CAP_SYS_RESOURCE', 'CAP_SYS_TIME',
  'CAP_SYS_TTY_CONFIG', 'CAP_MKNOD', 'CAP_LEASE', 'CAP_AUDIT_WRITE', 'CAP_AUDIT_CONTROL', 'CAP_SETFCAP',
  'CAP_MAC_OVERRIDE', 'CAP_MAC_ADMIN', 'CAP_SYSLOG', 'CAP_WAKE_ALARM', 'CAP_BLOCK_SUSPEND', 'CAP_AUDIT_READ',
];

const DEFAULT_CAPS = [
  'CAP_CHOWN', 'CAP_DAC_OVERRIDE', 'CAP_FSETID', 'CAP_FOWNER', 'CAP_MKNOD', 'CAP_NET_RAW',
  'CAP_SETGID', 'CAP_SETUID', 'CAP_SETFCAP', 'CAP_SETPCAP', 'CAP_NET_BIND_SERVICE',
  'CAP_SYS_CHROOT', 'CAP_KILL', 'CAP_AUDIT_WRITE',
];

const MASKED = [
  '/proc/asound', '/proc/acpi', '/proc/kcore', '/proc/keys', '/proc/latency_stats', '/proc/timer_list',
  '/proc/timer_stats', '/proc/sched_debug', '/proc/scsi', '/sys/firmware', '/sys/devices/virtual/powercap',
];
const READONLY = ['/proc/bus', '/proc/fs', '/proc/irq', '/proc/sys', '/proc/sysrq-trigger'];

const DEFAULT_PATH = 'PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin';

function mergeEnv(imageEnv = [], extra = []) {
  const map = new Map();
  for (const kv of [...imageEnv, ...extra]) {
    const i = kv.indexOf('=');
    map.set(i === -1 ? kv : kv.slice(0, i), kv);
  }
  if (!map.has('PATH')) map.set('PATH', DEFAULT_PATH);
  return [...map.values()];
}

// Entrypoint/Cmd rules: an Entrypoint given at create time resets the image's Cmd.
function processArgs(config, imageConfig) {
  const entrypointGiven = Array.isArray(config.Entrypoint);
  const entrypoint = entrypointGiven ? config.Entrypoint.filter(s => s !== '') : (imageConfig.Entrypoint || []);
  const cmd = Array.isArray(config.Cmd) && config.Cmd.length ? config.Cmd : (entrypointGiven ? [] : (imageConfig.Cmd || []));
  return [...(entrypoint || []), ...(cmd || [])];
}

/*
  Resolves "user", "uid", "user:group", "uid:gid" against the rootfs passwd/group
  contents. Returns { uid, gid, additionalGids }.
*/
function resolveUser(spec, passwd = '', group = '') {
  if (!spec) return { uid: 0, gid: 0 };
  const [u, g] = spec.split(':');
  const pw = passwd.split('\n').map(l => l.split(':')).filter(f => f.length >= 4);
  const gr = group.split('\n').map(l => l.split(':')).filter(f => f.length >= 3);
  let uid, gid;
  if (/^\d+$/.test(u)) {
    uid = Number(u);
    const entry = pw.find(f => Number(f[2]) === uid);
    gid = entry ? Number(entry[3]) : 0;
  } else {
    const entry = pw.find(f => f[0] === u);
    if (!entry) {
      const err = new Error(`unable to find user ${u}: no matching entries in passwd file`);
      err.statusCode = 400;
      throw err;
    }
    uid = Number(entry[2]);
    gid = Number(entry[3]);
  }
  if (g !== undefined) {
    if (/^\d+$/.test(g)) gid = Number(g);
    else {
      const entry = gr.find(f => f[0] === g);
      if (!entry) {
        const err = new Error(`unable to find group ${g}: no matching entries in group file`);
        err.statusCode = 400;
        throw err;
      }
      gid = Number(entry[2]);
    }
  }
  return { uid, gid };
}

// --group-add names or ids → numeric gids (names looked up in the image's /etc/group).
function additionalGids(list = [], group = '') {
  const gr = group.split('\n').map(l => l.split(':')).filter(f => f.length >= 3);
  return (list || []).map(g => {
    if (/^\d+$/.test(String(g))) return Number(g);
    const entry = gr.find(f => f[0] === g);
    if (!entry) {
      const err = new Error(`unable to find group ${g}: no matching entries in group file`);
      err.statusCode = 400;
      throw err;
    }
    return Number(entry[2]);
  });
}

function resources(hostConfig = {}) {
  const r = {};
  const mem = {};
  if (hostConfig.Memory > 0) mem.limit = hostConfig.Memory;
  if (hostConfig.MemorySwap && mem.limit) mem.swap = hostConfig.MemorySwap;          // -1 = unlimited swap
  if (hostConfig.MemoryReservation > 0) mem.reservation = hostConfig.MemoryReservation;
  if (Object.keys(mem).length) r.memory = mem;
  const cpu = {};
  if (hostConfig.NanoCpus > 0) Object.assign(cpu, { quota: Math.round(hostConfig.NanoCpus / 1e9 * 100000), period: 100000 });
  if (hostConfig.CpuQuota > 0) Object.assign(cpu, { quota: hostConfig.CpuQuota, period: hostConfig.CpuPeriod > 0 ? hostConfig.CpuPeriod : 100000 });
  if (hostConfig.CpuShares > 0) cpu.shares = hostConfig.CpuShares;
  if (hostConfig.CpusetCpus) cpu.cpus = hostConfig.CpusetCpus;
  if (hostConfig.CpusetMems) cpu.mems = hostConfig.CpusetMems;
  if (Object.keys(cpu).length) r.cpu = cpu;
  if (hostConfig.PidsLimit > 0) r.pids = { limit: hostConfig.PidsLimit };
  if (hostConfig.BlkioWeight > 0) r.blockIO = { weight: hostConfig.BlkioWeight };
  // Always a deny-all device list: without one the runtime lets a container open any device
  // node it can mknod, such as the MicroVM's data disk. Privileged containers get every device.
  const devices = hostConfig.Devices || [];
  r.devices = hostConfig.Privileged ? [{ allow: true, access: 'rwm' }] : [{ allow: false, access: 'rwm' }, ...DEFAULT_DEVICE_RULES,
    ...devices.map(d => ({ allow: true, type: d.type || 'c', major: d.major, minor: d.minor, access: d.CgroupPermissions || 'rwm' }))];
  return r;
}

// What every container may use under /dev (null, zero, full, random, urandom, tty, console, pts, ptmx,
// tun), and mknod of any node, which stays useless without access to it.
const DEFAULT_DEVICE_RULES = [
  { allow: true, type: 'c', access: 'm' }, { allow: true, type: 'b', access: 'm' },
  { allow: true, type: 'c', major: 10, minor: 200, access: 'rwm' },
  { allow: true, type: 'c', major: 1, minor: 3, access: 'rwm' }, { allow: true, type: 'c', major: 1, minor: 5, access: 'rwm' },
  { allow: true, type: 'c', major: 1, minor: 7, access: 'rwm' }, { allow: true, type: 'c', major: 1, minor: 8, access: 'rwm' },
  { allow: true, type: 'c', major: 1, minor: 9, access: 'rwm' }, { allow: true, type: 'c', major: 5, minor: 0, access: 'rwm' },
  { allow: true, type: 'c', major: 5, minor: 1, access: 'rwm' }, { allow: true, type: 'c', major: 5, minor: 2, access: 'rwm' },
  { allow: true, type: 'c', major: 136, access: 'rwm' },
];

// --ulimit nofile=1024:2048 → OCI rlimits; RLIMIT_NOFILE gets the usual high default.
function rlimits(ulimits = []) {
  const out = new Map([['RLIMIT_NOFILE', { type: 'RLIMIT_NOFILE', hard: 1048576, soft: 1048576 }]]);
  for (const u of ulimits || []) {
    const type = `RLIMIT_${String(u.Name).toUpperCase()}`;
    out.set(type, { type, soft: u.Soft, hard: u.Hard });
  }
  return [...out.values()];
}

// Only namespaced sysctls may be set per container.
const NAMESPACED_SYSCTL = /^(net\.|kernel\.(shm|msg|sem)|fs\.mqueue\.)/;

function sysctls(map = {}) {
  for (const k of Object.keys(map || {})) {
    if (!NAMESPACED_SYSCTL.test(k)) {
      const err = new Error(`sysctl "${k}" is not allowed: only namespaced ones (net.*, kernel.shm*, kernel.msg*, kernel.sem, fs.mqueue.*)`);
      err.statusCode = 400;
      throw err;
    }
  }
  return map || {};
}

/*
  devices: [{ path, type, major, minor, uid, gid, fileMode }] already looked up
  on the Linux side (see Engine._devices); hostConfig.Devices carries the
  same numbers for the cgroup rules.
*/
function buildSpec({ id, rootfs, args, env, cwd, user, hostname, nsPath, mounts, hostConfig, terminal = false, devices = [], cgroupParent = '/tnc-dock', userns = null }) {
  const namespaces = [{ type: 'pid' }, { type: 'ipc' }, { type: 'uts' }, { type: 'mount' }];
  // Private cgroup namespace (the cgroup v2 default): /sys/fs/cgroup shows the
  // container's own memory.max, cpu.max and pids.max, not the whole VM tree.
  if (hostConfig.CgroupnsMode !== 'host') namespaces.push({ type: 'cgroup' });
  if (nsPath) namespaces.push({ type: 'network', path: nsPath });
  // userns-remap: root in the container is an unprivileged id range on the host
  if (userns) namespaces.push({ type: 'user' });

  const shmSize = hostConfig.ShmSize > 0 ? hostConfig.ShmSize : 64 * 1024 * 1024;
  const norm = x => 'CAP_' + String(x).toUpperCase().replace(/^CAP_/, '');
  const privileged = !!hostConfig.Privileged;
  const add = (hostConfig.CapAdd || []).map(norm);
  const drop = (hostConfig.CapDrop || []).map(norm);
  const base = privileged || add.includes('CAP_ALL') ? ALL_CAPS : DEFAULT_CAPS;
  // drops apply to the base set; explicit adds always survive (--cap-drop ALL --cap-add X = only X)
  const kept = drop.includes('CAP_ALL') ? [] : base.filter(c => !drop.includes(c));
  const caps = [...new Set([...kept, ...add.filter(c => c !== 'CAP_ALL')])];

  const secOpts = hostConfig.SecurityOpt || [];
  const unconfined = privileged || secOpts.some(o => /^seccomp[=:]unconfined$/.test(o));
  const noNewPrivileges = secOpts.some(o => /^no-new-privileges(:true|=true)?$/.test(o));

  return {
    ociVersion: '1.0.2',
    process: {
      terminal,
      user,
      args,
      env,
      cwd,
      capabilities: { bounding: caps, effective: caps, permitted: caps },
      rlimits: rlimits(hostConfig.Ulimits),
      noNewPrivileges,
    },
    root: { path: rootfs, readonly: !!hostConfig.ReadonlyRootfs },
    hostname,
    mounts: [
      { destination: '/proc', type: 'proc', source: 'proc' },
      { destination: '/dev', type: 'tmpfs', source: 'tmpfs', options: ['nosuid', 'strictatime', 'mode=755', 'size=65536k'] },
      { destination: '/dev/pts', type: 'devpts', source: 'devpts', options: ['nosuid', 'noexec', 'newinstance', 'ptmxmode=0666', 'mode=0620', 'gid=5'] },
      { destination: '/dev/shm', type: 'tmpfs', source: 'shm', options: ['nosuid', 'noexec', 'nodev', 'mode=1777', `size=${shmSize}`] },
      { destination: '/dev/mqueue', type: 'mqueue', source: 'mqueue', options: ['nosuid', 'noexec', 'nodev'] },
      { destination: '/sys', type: 'sysfs', source: 'sysfs', options: ['nosuid', 'noexec', 'nodev', privileged ? 'rw' : 'ro'] },
      // privileged: writable, so systemd as PID 1 (kind, k3d, systemd images) can build its own tree in the container's cgroup
      { destination: '/sys/fs/cgroup', type: 'cgroup', source: 'cgroup', options: ['nosuid', 'noexec', 'nodev', 'relatime', privileged ? 'rw' : 'ro'] },
      ...mounts,
    ],
    linux: {
      namespaces,
      ...(userns ? require('./userns').idMappings(userns) : {}),
      cgroupsPath: `${cgroupParent}/${id}`,      // rootless: inside the user's delegated tree (linux/host.js)
      resources: resources({ ...hostConfig, Devices: devices }),
      ...(devices.length ? { devices: devices.map(({ path, type, major, minor, fileMode, uid, gid }) => ({ path, type, major, minor, fileMode, uid, gid })) } : {}),
      ...(Object.keys(hostConfig.Sysctls || {}).length ? { sysctl: sysctls(hostConfig.Sysctls) } : {}),
      maskedPaths: privileged ? [] : MASKED,
      readonlyPaths: privileged ? [] : READONLY,
      ...(unconfined ? {} : { seccomp: defaultSeccomp(process.arch, caps) }),
    },
  };
}

module.exports = { buildSpec, mergeEnv, processArgs, resolveUser, additionalGids, rlimits, sysctls, DEFAULT_CAPS, ALL_CAPS };
