/*
  src/dock/cli/commands.js — the synz container commands.

    run create start stop restart kill rm ps logs exec wait inspect
    images pull push rmi tag build login logout
    cp stats top pause unpause rename update diff port commit save load history import
    volume … network … system … container … image … workspace …

  Each command is async (argv, ctx) → exit code. ctx: { api, out, err }.
  The daemon is started on demand. Compose lives in ./compose.js.
*/

'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const chalk = require('chalk');
const { DockApi, EngineError, demuxer, qs, enc } = require('./api');
const { parseArgs, parseBytes, parseDuration, parseEnvList, parseLabels, UsageError } = require('./args');
const fmt = require('./format');
const { pipeSession } = require('./session');
const { packContext } = require('./context');
const { BUILD_FILE, BUILD_IGNORE_FILE, BUILD_FILE_PARAM } = require('../api/wire');

/* ── shared helpers ───────────────────────────────────────────────────── */

function readEnvFile(file) {
  const out = [];
  for (const line of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
    const t = line.trim();
    if (!t || t.startsWith('#')) continue;
    out.push(t.replace(/^export\s+/, ''));
  }
  return out;
}

/*
  "8080:80", "127.0.0.1:8080:80", "80", "5353:53/udp", "8000-8002:8000-8002",
  "9000-9010:80" → { "80/tcp": [{ HostIp, HostPort }] }. Equal-length ranges map
  port by port; a host range for one container port takes the first free one.
*/
function parsePublish(list) {
  const bindings = {};
  const range = v => {
    const m = /^(\d+)(?:-(\d+))?$/.exec(v);
    if (!m) return null;
    const a = Number(m[1]);
    const b = m[2] ? Number(m[2]) : a;
    return b >= a && b - a < 10000 ? Array.from({ length: b - a + 1 }, (_, i) => a + i) : null;
  };
  for (const spec of list) {
    const [addr, proto = 'tcp'] = spec.split('/');
    if (!['tcp', 'udp'].includes(proto)) throw new UsageError(`invalid protocol "${proto}" in "${spec}" (tcp or udp)`);
    let hostIp = '';
    let rest = addr;
    const v6 = /^\[([^\]]+)\]:(.*)$/.exec(addr);
    if (v6) { hostIp = v6[1]; rest = v6[2]; }
    const parts = rest.split(':');
    const containerPart = parts.pop();
    const hostPart = parts.pop() || '';
    if (!v6) hostIp = parts.join(':') || '';
    const cports = range(containerPart);
    const hports = hostPart ? range(hostPart) : null;
    if (!cports || (hostPart && !hports)) throw new UsageError(`invalid port "${spec}" (examples: -p 8080:80, -p 5353:53/udp, -p 8000-8002:8000-8002)`);
    if (hports && cports.length > 1 && hports.length !== cports.length) throw new UsageError(`port ranges in "${spec}" must have the same length`);
    cports.forEach((cp, i) => {
      const hostPort = !hports ? '' : cports.length > 1 ? String(hports[i]) : hports.length > 1 ? `${hports[0]}-${hports[hports.length - 1]}` : String(hports[0]);
      (bindings[`${cp}/${proto}`] ||= []).push({ HostIp: hostIp, HostPort: hostPort });
    });
  }
  return bindings;
}

// --mount type=bind,source=./x,target=/y,readonly | type=volume,… | type=tmpfs,target=/t,tmpfs-size=64m
function parseMountFlag(spec) {
  const m = { Type: 'volume' };
  for (const part of String(spec).split(',')) {
    if (!part) continue;
    const i = part.indexOf('=');
    const k = (i === -1 ? part : part.slice(0, i)).toLowerCase();
    const v = i === -1 ? 'true' : part.slice(i + 1);
    if (k === 'type') m.Type = v;
    else if (['source', 'src'].includes(k)) m.Source = v;
    else if (['target', 'destination', 'dst'].includes(k)) m.Target = v;
    else if (['readonly', 'ro'].includes(k)) m.ReadOnly = !['false', '0'].includes(v);
    else if (k === 'tmpfs-size') m.TmpfsOptions = { ...(m.TmpfsOptions || {}), SizeBytes: parseBytes(v) };
    else if (k === 'tmpfs-mode') m.TmpfsOptions = { ...(m.TmpfsOptions || {}), Mode: parseInt(v, 8) };
    else if (k === 'bind-propagation' || k === 'consistency' || k === 'volume-nocopy') continue;
    else throw new UsageError(`unknown --mount option "${k}"`);
  }
  if (!m.Target) throw new UsageError(`--mount needs target=… (${spec})`);
  if (!['bind', 'volume', 'tmpfs'].includes(m.Type)) throw new UsageError(`--mount type must be bind, volume or tmpfs (${spec})`);
  if (m.Type === 'bind') {
    if (!m.Source) throw new UsageError(`--mount type=bind needs source=… (${spec})`);
    m.Source = resolveBind(`${m.Source}:/x`).slice(0, -3);
  }
  return m;
}

// --ulimit nofile=1024:2048 → { Name, Soft, Hard }
function parseUlimit(spec) {
  const m = /^([a-z]+)=(-?\d+)(?::(-?\d+))?$/.exec(String(spec));
  if (!m) throw new UsageError(`invalid ulimit "${spec}" (example: --ulimit nofile=1024:2048)`);
  return { Name: m[1], Soft: Number(m[2]), Hard: Number(m[3] ?? m[2]) };
}

// --device /dev/fuse[:/dev/fuse[:rwm]]
/*
  --gpus all | N | device=0,1 | '"device=0,1",capabilities=compute,utility' → a DeviceRequest
  (resolved from the machine's CDI specs on Linux and WSL, see runtime/cdi.js).
*/
function gpuRequest(spec) {
  // comma-separated; a key=… token starts a field, bare tokens after it continue that field's list
  const fields = { count: [], device: [], capabilities: [], driver: [] };
  let cur = 'count';
  for (const tok of String(spec).replace(/"/g, '').split(',').map(t => t.trim()).filter(Boolean)) {
    const m = /^(count|device|capabilities|driver)=(.*)$/.exec(tok);
    if (m) { cur = m[1]; fields[cur].push(m[2]); } else fields[cur].push(tok);
  }
  const count = fields.count[0];
  if (!fields.device.length && !/^(all|\d+)$/.test(count || '')) throw new UsageError(`invalid --gpus value "${spec}" (all, a number, or device=0,1)`);
  return {
    Driver: fields.driver[0] || 'nvidia',
    Count: fields.device.length ? 0 : count === 'all' ? -1 : Number(count),
    DeviceIDs: fields.device,
    Capabilities: [['gpu', ...fields.capabilities]],
  };
}

function parseDevice(spec) {
  const [host, cont, perms] = String(spec).split(':');
  return { PathOnHost: host, PathInContainer: cont || host, CgroupPermissions: perms || 'rwm' };
}

// "./data:/x" and "~/x:/y" become absolute; named volumes and absolute paths pass through.
function resolveBind(spec) {
  if (/^[A-Za-z]:[\\/]/.test(spec)) return spec;   // Windows drive path
  const i = spec.indexOf(':');
  if (i === -1) return spec;
  let src = spec.slice(0, i);
  if (src === '.' || src.startsWith('./') || src.startsWith('../') || src.startsWith('.\\')) src = path.resolve(src);
  else if (src === '~' || src.startsWith('~/')) src = path.join(os.homedir(), src.slice(1));
  return src + spec.slice(i);
}

function restartPolicy(v) {
  if (!v || v === 'no') return { Name: 'no' };
  const [name, count] = v.split(':');
  if (!['always', 'unless-stopped', 'on-failure'].includes(name)) throw new UsageError(`invalid restart policy "${v}" (no, always, unless-stopped, on-failure[:N])`);
  return { Name: name, MaximumRetryCount: count ? parseInt(count, 10) : 0 };
}

function filtersOf(list) {
  const f = {};
  for (const kv of list) {
    const i = kv.indexOf('=');
    if (i === -1) throw new UsageError(`invalid filter "${kv}" (expected key=value)`);
    (f[kv.slice(0, i)] ||= []).push(kv.slice(i + 1));
  }
  return Object.keys(f).length ? f : undefined;
}

// "repo/name:tag" → { repo, tag } (a port in the registry host is not a tag)
function splitRepoTag(ref) {
  const slash = ref.lastIndexOf('/');
  const colon = ref.lastIndexOf(':');
  return colon > slash ? { repo: ref.slice(0, colon), tag: ref.slice(colon + 1) } : { repo: ref, tag: 'latest' };
}

async function pullImage(api, ref, { quiet = false, err = process.stderr, platform } = {}) {
  const { repo, tag } = splitRepoTag(ref.includes('@') ? ref.split('@')[0] : ref);
  const printer = fmt.pullPrinter(err);
  const query = { ...(ref.includes('@') ? { fromImage: ref.split('@')[0], tag: ref.split('@')[1] } : { fromImage: repo, tag }), platform };
  await api.progress('POST', `/images/create${qs(query)}`, null, msg => { if (!quiet) printer.onMessage(msg); });
  printer.done();
}

const isMissingImage = e => e instanceof EngineError && e.status === 404 && /image/i.test(e.message);

async function createContainer(api, name, body, { pull = 'missing', quiet = false, err, platform }) {
  if (pull === 'always') await pullImage(api, body.Image, { quiet, err, platform });
  try {
    return await api.json('POST', `/containers/create${qs({ name, platform })}`, body);
  } catch (e) {
    if (!isMissingImage(e) || pull === 'never') throw e;
    if (!quiet) err.write(`Unable to find image '${body.Image}'${platform ? ` for ${platform}` : ''} locally\n`);
    await pullImage(api, body.Image, { quiet, err, platform });
    return api.json('POST', `/containers/create${qs({ name, platform })}`, body);
  }
}

/* ── run / create ─────────────────────────────────────────────────────── */

const CREATE_FLAGS = {
  name: { type: 'string' },
  platform: { type: 'string' },
  init: { type: 'bool' },
  ulimit: { type: 'list' },
  dns: { type: 'list' },
  'dns-search': { type: 'list' },
  'dns-option': { type: 'list' },
  mount: { type: 'list' },
  sysctl: { type: 'list' },
  'memory-swap': { type: 'string' },
  'memory-reservation': { type: 'string' },
  'cpuset-cpus': { type: 'string' },
  'cpu-shares': { short: 'c', type: 'string' },
  device: { type: 'list' },
  gpus: { type: 'string' },
  'volumes-from': { type: 'list' },
  'group-add': { type: 'list' },
  'security-opt': { type: 'list' },
  'log-driver': { type: 'string' },
  'log-opt': { type: 'list' },
  'label-file': { type: 'list' },
  cidfile: { type: 'string' },
  publish: { short: 'p', type: 'list' },
  env: { short: 'e', type: 'list' },
  'env-file': { type: 'list' },
  volume: { short: 'v', type: 'list' },
  tmpfs: { type: 'list' },
  workdir: { short: 'w', type: 'string' },
  user: { short: 'u', type: 'string' },
  entrypoint: { type: 'string' },
  network: { type: 'string' },
  net: { type: 'string' },
  'network-alias': { type: 'list' },
  hostname: { type: 'string' },
  restart: { type: 'string' },
  memory: { short: 'm', type: 'string' },
  cpus: { type: 'string' },
  'pids-limit': { type: 'string' },
  'shm-size': { type: 'string' },
  cgroupns: { type: 'string' }, userns: { type: 'string' },
  privileged: { type: 'bool' },
  'cap-add': { type: 'list' },
  'cap-drop': { type: 'list' },
  'read-only': { type: 'bool' },
  'add-host': { type: 'list' },
  label: { short: 'l', type: 'list' },
  'health-cmd': { type: 'string' },
  'health-interval': { type: 'string' },
  'health-timeout': { type: 'string' },
  'health-retries': { type: 'string' },
  'health-start-period': { type: 'string' },
  'no-healthcheck': { type: 'bool' },
  'stop-signal': { type: 'string' },
  'stop-timeout': { type: 'string' },
  pull: { type: 'string', default: 'missing' },
  interactive: { short: 'i', type: 'bool' },
  tty: { short: 't', type: 'bool' },
  rm: { type: 'bool' },
  quiet: { short: 'q', type: 'bool' },
};

function createBody(o, image, cmd) {
  const env = [];
  for (const f of o['env-file']) env.push(...readEnvFile(f));
  env.push(...parseEnvList(o.env));
  const network = o.network || o.net;
  if (o.cgroupns && !['host', 'private'].includes(o.cgroupns)) throw new UsageError(`invalid --cgroupns "${o.cgroupns}" (private or host)`);
  if (o.userns && o.userns !== 'host') throw new UsageError(`invalid --userns "${o.userns}" (host: leave out userns-remap for this container)`);
  let healthcheck;
  if (o['no-healthcheck']) healthcheck = { Test: ['NONE'] };
  else if (o['health-cmd'] || o['health-interval'] || o['health-timeout'] || o['health-retries'] || o['health-start-period']) {
    healthcheck = {
      ...(o['health-cmd'] ? { Test: ['CMD-SHELL', o['health-cmd']] } : {}),
      ...(o['health-interval'] ? { Interval: parseDuration(o['health-interval']) } : {}),
      ...(o['health-timeout'] ? { Timeout: parseDuration(o['health-timeout']) } : {}),
      ...(o['health-retries'] ? { Retries: parseInt(o['health-retries'], 10) } : {}),
      ...(o['health-start-period'] ? { StartPeriod: parseDuration(o['health-start-period']) } : {}),
    };
  }
  const portBindings = parsePublish(o.publish);
  const deviceRequests = o.gpus ? [gpuRequest(o.gpus)] : [];
  const labels = {};
  for (const f of o['label-file']) Object.assign(labels, parseLabels(readEnvFile(f)));
  Object.assign(labels, parseLabels(o.label));
  const logOpts = parseLabels(o['log-opt']);
  const body = {
    Image: image,
    ...(cmd.length ? { Cmd: cmd } : {}),
    ...(o.entrypoint !== undefined ? { Entrypoint: o.entrypoint === '' ? [''] : [o.entrypoint] } : {}),
    Env: env,
    Labels: labels,
    ...(o.workdir ? { WorkingDir: o.workdir } : {}),
    ...(o.user ? { User: o.user } : {}),
    ...(o.hostname ? { Hostname: o.hostname } : {}),
    Tty: o.tty,
    OpenStdin: o.interactive,
    StdinOnce: o.interactive,
    AttachStdin: o.interactive,
    AttachStdout: true,
    AttachStderr: true,
    ExposedPorts: Object.fromEntries(Object.keys(portBindings).map(k => [k, {}])),
    ...(healthcheck ? { Healthcheck: healthcheck } : {}),
    ...(o['stop-signal'] ? { StopSignal: o['stop-signal'] } : {}),
    ...(o['stop-timeout'] ? { StopTimeout: parseInt(o['stop-timeout'], 10) } : {}),
    HostConfig: {
      Binds: o.volume.map(resolveBind),
      PortBindings: portBindings,
      ...(network ? { NetworkMode: network } : {}),
      RestartPolicy: restartPolicy(o.restart),
      AutoRemove: o.rm,
      ...(o.memory ? { Memory: parseBytes(o.memory) } : {}),
      ...(o.cpus ? { NanoCpus: Math.round(parseFloat(o.cpus) * 1e9) } : {}),
      ...(o['pids-limit'] ? { PidsLimit: parseInt(o['pids-limit'], 10) } : {}),
      ...(o['shm-size'] ? { ShmSize: parseBytes(o['shm-size']) } : {}),
      ...(o.cgroupns ? { CgroupnsMode: o.cgroupns } : {}),
      ...(o.userns ? { UsernsMode: o.userns } : {}),
      Privileged: o.privileged,
      CapAdd: o['cap-add'],
      CapDrop: o['cap-drop'],
      ReadonlyRootfs: o['read-only'],
      ExtraHosts: o['add-host'],
      Tmpfs: Object.fromEntries(o.tmpfs.map(t => { const i = t.indexOf(':'); return i === -1 ? [t, ''] : [t.slice(0, i), t.slice(i + 1)]; })),
      ...(o.init ? { Init: true } : {}),
      ...(o.mount.length ? { Mounts: o.mount.map(parseMountFlag) } : {}),
      ...(o.ulimit.length ? { Ulimits: o.ulimit.map(parseUlimit) } : {}),
      ...(o.dns.length ? { Dns: o.dns } : {}),
      ...(o['dns-search'].length ? { DnsSearch: o['dns-search'] } : {}),
      ...(o['dns-option'].length ? { DnsOptions: o['dns-option'] } : {}),
      ...(o.sysctl.length ? { Sysctls: parseLabels(o.sysctl) } : {}),
      ...(o['memory-swap'] ? { MemorySwap: o['memory-swap'] === '-1' ? -1 : parseBytes(o['memory-swap']) } : {}),
      ...(o['memory-reservation'] ? { MemoryReservation: parseBytes(o['memory-reservation']) } : {}),
      ...(o['cpuset-cpus'] ? { CpusetCpus: o['cpuset-cpus'] } : {}),
      ...(o['cpu-shares'] ? { CpuShares: parseInt(o['cpu-shares'], 10) } : {}),
      ...(o.device.length ? { Devices: o.device.map(parseDevice) } : {}),
      ...(deviceRequests.length ? { DeviceRequests: deviceRequests } : {}),
      ...(o['volumes-from'].length ? { VolumesFrom: o['volumes-from'] } : {}),
      ...(o['group-add'].length ? { GroupAdd: o['group-add'] } : {}),
      ...(o['security-opt'].length ? { SecurityOpt: o['security-opt'] } : {}),
      ...(o['log-driver'] || o['log-opt'].length ? { LogConfig: { Type: o['log-driver'] || 'json-file', Config: logOpts } } : {}),
    },
    ...(network && o['network-alias'].length ? { NetworkingConfig: { EndpointsConfig: { [network]: { Aliases: o['network-alias'] } } } } : {}),
  };
  return body;
}

async function resizeTo(api, kind, id, h, w) {
  await api.json('POST', `/${kind}/${enc(id)}/resize${qs({ h, w })}`).catch(() => {});
}

// Attaches, starts and waits; returns the exit code. Used by run and start -a.
async function attachAndWait(api, id, { stdin, tty, startIt, sigProxy = true, err }) {
  const conn = await api.hijack(`/containers/${enc(id)}/attach${qs({ stream: 1, stdout: 1, stderr: 1, stdin: stdin ? 1 : 0 })}`);
  const waiting = api.stream('POST', `/containers/${enc(id)}/wait${qs({ condition: 'next-exit' })}`);
  await waiting;   // registered before the container starts, so a fast exit is not missed
  const waitBody = waiting.then(res => DockApi._read(res));
  if (startIt) await api.json('POST', `/containers/${enc(id)}/start`);

  // without a TTY, Ctrl-C and friends go to the container's main process
  const signals = ['SIGINT', 'SIGTERM', 'SIGHUP'];
  const forward = sig => api.json('POST', `/containers/${enc(id)}/kill${qs({ signal: sig })}`).catch(() => {});
  if (!tty && sigProxy) signals.forEach(s => process.on(s, forward));
  try {
    const { detached } = await pipeSession(conn, { stdin, resize: tty ? (h, w) => resizeTo(api, 'containers', id, h, w) : null });
    if (detached) return { detached: true, code: 0 };
    const result = await waitBody;
    const r = typeof result === 'string' ? JSON.parse(result.trim().split('\n').pop() || '{}') : result;
    if (r?.Error?.Message) err.write(`${r.Error.Message}\n`);
    return { detached: false, code: r?.StatusCode ?? 0 };
  } finally {
    if (!tty && sigProxy) signals.forEach(s => process.removeListener(s, forward));
  }
}

const RUN_FLAGS = { ...CREATE_FLAGS, detach: { short: 'd', type: 'bool' }, attach: { short: 'a', type: 'list' }, 'sig-proxy': { type: 'bool', default: true } };

async function run(argv, { api, out, err }) {
  const { opts: o, args } = parseArgs(argv, RUN_FLAGS, { stopAtPositional: true });
  if (!args.length) throw new UsageError('run needs an image, e.g. synz run -it alpine sh');
  if (o.tty && !process.stdin.isTTY && o.interactive) throw new UsageError('the input device is not a TTY; drop -t when piping input');
  const [image, ...cmd] = args;
  const body = createBody(o, image, cmd);
  if (o.detach) body.AttachStdout = body.AttachStderr = false;
  else if (o.attach.length) {
    const set = new Set(o.attach.map(s => s.toUpperCase()));
    body.AttachStdin = set.has('STDIN');
    body.AttachStdout = set.has('STDOUT');
    body.AttachStderr = set.has('STDERR');
  }
  if (o.cidfile && fs.existsSync(o.cidfile)) throw new UsageError(`container ID file found, make sure the other container isn't running or delete ${o.cidfile}`);
  const { Id } = await createContainer(api, o.name, body, { pull: o.pull, quiet: o.quiet, err, platform: o.platform });
  if (o.cidfile) fs.writeFileSync(o.cidfile, Id);
  if (o.detach) {
    await api.json('POST', `/containers/${Id}/start`);
    out.write(`${Id}\n`);
    return 0;
  }
  const { detached, code } = await attachAndWait(api, Id, { stdin: o.interactive, tty: o.tty, startIt: true, sigProxy: o['sig-proxy'], err });
  if (detached) out.write(`${fmt.shortId(Id)}\n`);
  return code;
}

async function create(argv, { api, out, err }) {
  const { opts: o, args } = parseArgs(argv, CREATE_FLAGS, { stopAtPositional: true });
  if (!args.length) throw new UsageError('create needs an image');
  const [image, ...cmd] = args;
  const { Id } = await createContainer(api, o.name, createBody(o, image, cmd), { pull: o.pull, quiet: o.quiet, err, platform: o.platform });
  if (o.cidfile) fs.writeFileSync(o.cidfile, Id);
  out.write(`${Id}\n`);
  return 0;
}

/* ── lifecycle ────────────────────────────────────────────────────────── */

// Runs fn for each name; prints the name on success, the error otherwise. Exit 1 if any failed.
async function each(names, fn, { out, err }, what) {
  if (!names.length) throw new UsageError(`${what} needs at least one container`);
  let failed = 0;
  for (const n of names) {
    try { await fn(n); out.write(`${n}\n`); } catch (e) { failed++; err.write(`Error: ${e.message}\n`); }
  }
  return failed ? 1 : 0;
}

async function start(argv, ctx) {
  const { opts: o, args } = parseArgs(argv, { attach: { short: 'a', type: 'bool' }, interactive: { short: 'i', type: 'bool' } });
  if (o.attach || o.interactive) {
    if (args.length !== 1) throw new UsageError('start -a takes exactly one container');
    const info = await ctx.api.json('GET', `/containers/${enc(args[0])}/json`);
    const { code } = await attachAndWait(ctx.api, info.Id, { stdin: o.interactive, tty: info.Config.Tty, startIt: true, err: ctx.err });
    return code;
  }
  return each(args, n => ctx.api.json('POST', `/containers/${enc(n)}/start`), ctx, 'start');
}

async function stop(argv, ctx) {
  const { opts: o, args } = parseArgs(argv, { time: { short: 't', type: 'string' }, timeout: { type: 'string' } });
  const t = o.time ?? o.timeout;
  return each(args, n => ctx.api.json('POST', `/containers/${enc(n)}/stop${qs({ t })}`), ctx, 'stop');
}

async function restart(argv, ctx) {
  const { opts: o, args } = parseArgs(argv, { time: { short: 't', type: 'string' } });
  return each(args, n => ctx.api.json('POST', `/containers/${enc(n)}/restart${qs({ t: o.time })}`), ctx, 'restart');
}

async function kill(argv, ctx) {
  const { opts: o, args } = parseArgs(argv, { signal: { short: 's', type: 'string', default: 'SIGKILL' } });
  return each(args, n => ctx.api.json('POST', `/containers/${enc(n)}/kill${qs({ signal: o.signal })}`), ctx, 'kill');
}

async function rm(argv, ctx) {
  const { opts: o, args } = parseArgs(argv, { force: { short: 'f', type: 'bool' }, volumes: { short: 'v', type: 'bool' } });
  return each(args, n => ctx.api.json('DELETE', `/containers/${enc(n)}${qs({ force: o.force, v: o.volumes })}`), ctx, 'rm');
}

async function wait(argv, { api, out }) {
  const { args } = parseArgs(argv, {});
  if (!args.length) throw new UsageError('wait needs at least one container');
  let last = 0;
  for (const n of args) {
    const r = await api.json('POST', `/containers/${enc(n)}/wait`);
    const body = typeof r === 'string' ? JSON.parse(r.trim()) : r;
    last = body.StatusCode;
    out.write(`${last}\n`);
  }
  return 0;
}

/* ── ps / logs / exec / inspect ───────────────────────────────────────── */

async function ps(argv, { api, out }) {
  const { opts: o } = parseArgs(argv, {
    all: { short: 'a', type: 'bool' }, quiet: { short: 'q', type: 'bool' }, filter: { short: 'f', type: 'list' },
    'no-trunc': { type: 'bool' }, json: { type: 'bool' }, last: { short: 'n', type: 'string' }, format: { type: 'string' },
  });
  const list = await api.json('GET', `/containers/json${qs({ all: o.all || undefined, filters: filtersOf(o.filter), limit: o.last })}`);
  if (o.format) {
    for (const c of list) {
      const obj = {
        ID: o['no-trunc'] ? c.Id : fmt.shortId(c.Id),
        Image: c.Image,
        Command: c.Command || '',
        CreatedAt: new Date((c.Created || 0) * 1000).toISOString(),
        RunningFor: fmt.ago(c.Created),
        Status: c.Status,
        State: c.State,
        Ports: fmt.ports(c.Ports),
        Names: (c.Names || []).map(n => n.replace(/^\//, '')).join(','),
      };
      out.write(`${fmt.formatTemplate(o.format, obj)}\n`);
    }
    return 0;
  }
  if (o.json) { out.write(JSON.stringify(list, null, 2) + '\n'); return 0; }
  if (o.quiet) { for (const c of list) out.write(`${o['no-trunc'] ? c.Id : fmt.shortId(c.Id)}\n`); return 0; }
  const trunc = (s, n) => (o['no-trunc'] || s.length <= n ? s : s.slice(0, n - 1) + '…');
  fmt.table(['CONTAINER ID', 'IMAGE', 'COMMAND', 'CREATED', 'STATUS', 'PORTS', 'NAMES'], list.map(c => [
    o['no-trunc'] ? c.Id : fmt.shortId(c.Id),
    c.Image,
    `"${trunc(c.Command || '', 20)}"`,
    fmt.ago(c.Created),
    c.Status,
    fmt.ports(c.Ports),
    (c.Names || []).map(n => n.replace(/^\//, '')).join(','),
  ]), { out });
  return 0;
}

async function logs(argv, { api }) {
  const { opts: o, args } = parseArgs(argv, {
    follow: { short: 'f', type: 'bool' }, tail: { short: 'n', type: 'string' }, timestamps: { short: 't', type: 'bool' },
    since: { type: 'string' }, until: { type: 'string' },
  });
  if (args.length !== 1) throw new UsageError('logs takes exactly one container');
  const res = await api.stream('GET', `/containers/${enc(args[0])}/logs${qs({
    stdout: 1, stderr: 1, follow: o.follow, tail: o.tail, timestamps: o.timestamps, since: o.since, until: o.until,
  })}`);
  const raw = (res.headers['content-type'] || '').includes('raw-stream');
  const feed = raw ? d => process.stdout.write(d) : demuxer(d => process.stdout.write(d), d => process.stderr.write(d));
  for await (const c of res) feed(c);
  return 0;
}

async function exec(argv, { api, out }) {
  const { opts: o, args } = parseArgs(argv, {
    interactive: { short: 'i', type: 'bool' }, tty: { short: 't', type: 'bool' }, detach: { short: 'd', type: 'bool' },
    env: { short: 'e', type: 'list' }, 'env-file': { type: 'list' }, workdir: { short: 'w', type: 'string' },
    user: { short: 'u', type: 'string' }, privileged: { type: 'bool' },
  }, { stopAtPositional: true });
  if (args.length < 2) throw new UsageError('exec needs a container and a command, e.g. synz exec -it web sh');
  const [name, ...cmd] = args;
  const env = [];
  for (const f of o['env-file']) env.push(...readEnvFile(f));
  env.push(...parseEnvList(o.env));
  const { Id } = await api.json('POST', `/containers/${enc(name)}/exec`, {
    Cmd: cmd, AttachStdin: o.interactive && !o.detach, AttachStdout: !o.detach, AttachStderr: !o.detach, Tty: o.tty,
    Env: env, ...(o.workdir ? { WorkingDir: o.workdir } : {}), ...(o.user ? { User: o.user } : {}), Privileged: o.privileged,
  });
  if (o.detach) {
    await api.json('POST', `/exec/${Id}/start`, { Detach: true, Tty: o.tty });
    return 0;
  }
  const conn = await api.hijack(`/exec/${Id}/start`, { Detach: false, Tty: o.tty });
  const { detached } = await pipeSession(conn, { stdin: o.interactive, resize: o.tty ? (h, w) => resizeTo(api, 'exec', Id, h, w) : null });
  if (detached) return 0;
  const info = await api.json('GET', `/exec/${Id}/json`);
  void out;
  return info.ExitCode ?? 0;
}

async function inspect(argv, { api, out }) {
  const { opts: o, args } = parseArgs(argv, { type: { type: 'string' }, format: { short: 'f', type: 'string' } });
  if (!args.length) throw new UsageError('inspect needs at least one name');
  const kinds = {
    container: n => `/containers/${enc(n)}/json`,
    image: n => `/images/${n}/json`,
    volume: n => `/volumes/${enc(n)}`,
    network: n => `/networks/${enc(n)}`,
  };
  const order = o.type ? [o.type] : Object.keys(kinds);
  const found = [];
  let failed = 0;
  for (const n of args) {
    let hit = null;
    for (const k of order) {
      if (!kinds[k]) throw new UsageError(`unknown type "${k}" (container, image, volume, network)`);
      try { hit = await api.json('GET', kinds[k](n)); break; } catch (e) { if (!(e instanceof EngineError) || e.status !== 404) throw e; }
    }
    if (hit) found.push(hit);
    else { failed++; process.stderr.write(`Error: no such object: ${n}\n`); }
  }
  if (o.format) {
    for (const obj of found) out.write(`${fmt.formatTemplate(o.format, obj)}\n`);
  } else {
    out.write(JSON.stringify(found, null, 2) + '\n');
  }
  return failed ? 1 : 0;
}

/* ── images ───────────────────────────────────────────────────────────── */

async function images(argv, { api, out }) {
  const { opts: o, args } = parseArgs(argv, {
    quiet: { short: 'q', type: 'bool' }, all: { short: 'a', type: 'bool' }, filter: { short: 'f', type: 'list' },
    json: { type: 'bool' }, 'no-trunc': { type: 'bool' },
  });
  const filters = filtersOf(o.filter) || {};
  if (args[0]) filters.reference = [args[0]];
  const list = await api.json('GET', `/images/json${qs({ all: o.all || undefined, filters: Object.keys(filters).length ? filters : undefined })}`);
  if (o.json) { out.write(JSON.stringify(list, null, 2) + '\n'); return 0; }
  const id = i => (o['no-trunc'] ? i.Id : fmt.shortId(i.Id));
  if (o.quiet) { [...new Set(list.map(id))].forEach(i => out.write(`${i}\n`)); return 0; }
  const rows = [];
  for (const i of list) {
    const tags = i.RepoTags?.length ? i.RepoTags : ['<none>:<none>'];
    for (const t of tags) {
      const { repo, tag } = splitRepoTag(t);
      rows.push([repo, tag, id(i), fmt.ago(i.Created), fmt.size(i.Size)]);
    }
  }
  fmt.table(['REPOSITORY', 'TAG', 'IMAGE ID', 'CREATED', 'SIZE'], rows, { out });
  return 0;
}

async function pull(argv, { api, err }) {
  const { opts: o, args } = parseArgs(argv, { quiet: { short: 'q', type: 'bool' }, platform: { type: 'string' } });
  if (args.length !== 1) throw new UsageError('pull takes one image, e.g. synz pull postgres:16');
  await pullImage(api, args[0], { quiet: o.quiet, err, platform: o.platform });
  if (o.quiet) process.stdout.write(`${args[0]}\n`);
  return 0;
}

async function rmi(argv, { api, out, err }) {
  const { opts: o, args } = parseArgs(argv, { force: { short: 'f', type: 'bool' } });
  if (!args.length) throw new UsageError('rmi needs at least one image');
  let failed = 0;
  for (const n of args) {
    try {
      const r = await api.json('DELETE', `/images/${n}${qs({ force: o.force })}`);
      for (const e of r || []) out.write(e.Untagged ? `Untagged: ${e.Untagged}\n` : `Deleted: ${e.Deleted}\n`);
    } catch (e) { failed++; err.write(`Error: ${e.message}\n`); }
  }
  return failed ? 1 : 0;
}

async function tag(argv, { api }) {
  const { args } = parseArgs(argv, {});
  if (args.length !== 2) throw new UsageError('tag takes SOURCE TARGET, e.g. synz tag myapp:dev myapp:1.0');
  const { repo, tag: t } = splitRepoTag(args[1]);
  await api.json('POST', `/images/${args[0]}/tag${qs({ repo, tag: t })}`);
  return 0;
}

/* ── registry: login / logout / push ──────────────────────────────────── */

async function readStdin(stdin = process.stdin) {
  const chunks = [];
  for await (const c of stdin) chunks.push(c);
  return Buffer.concat(chunks).toString('utf8');
}

function promptLine(question, { err = process.stderr } = {}) {
  const rl = require('readline').createInterface({ input: process.stdin, output: err });
  return new Promise(r => rl.question(question, a => { rl.close(); r(a); }));
}

// Reads a line from the terminal without echoing it.
function promptHidden(question, { err = process.stderr } = {}) {
  return new Promise((resolve, reject) => {
    const stdin = process.stdin;
    err.write(question);
    stdin.setRawMode(true);
    stdin.resume();
    let value = '';
    const done = result => {
      stdin.setRawMode(false);
      stdin.pause();
      stdin.removeListener('data', onData);
      err.write('\n');
      result instanceof Error ? reject(result) : resolve(result);
    };
    const onData = buf => {
      for (const ch of buf.toString('utf8')) {
        if (ch === '\r' || ch === '\n' || ch === '\u0004') return done(value);
        if (ch === '\u0003') return done(new UsageError('login cancelled'));
        if (ch === '\u007f' || ch === '\b') value = value.slice(0, -1);
        else value += ch;
      }
    };
    stdin.on('data', onData);
  });
}

async function login(argv, { api, out, err }) {
  const { opts: o, args } = parseArgs(argv, {
    username: { short: 'u', type: 'string' }, 'password-stdin': { type: 'bool' },
  });
  if (args.length > 1) throw new UsageError('login takes at most one registry, e.g. synz login -u me ghcr.io');
  const registry = args[0] || '';
  const tty = process.stdin.isTTY;
  let username = o.username;
  let password;
  if (o['password-stdin']) {
    if (!username) throw new UsageError('--password-stdin needs --username (-u)');
    password = (await readStdin()).replace(/\r?\n$/, '');
  } else {
    if (!tty) throw new UsageError('no terminal to ask for the password; pipe it in with --password-stdin');
    if (!username) username = (await promptLine('Username: ', { err })).trim();
    password = await promptHidden('Password: ', { err });
  }
  if (!username) throw new UsageError('a username is required');
  if (!password) throw new UsageError('a password is required');
  const r = await api.json('POST', '/auth', { username, password, serveraddress: registry });
  out.write(`Login Succeeded${r.Registry ? ` (${r.Registry})` : ''}\n`);
  return 0;
}

async function logout(argv, { api, out }) {
  const { args } = parseArgs(argv, {});
  if (args.length > 1) throw new UsageError('logout takes at most one registry');
  const r = await api.json('DELETE', `/auth${qs({ serveraddress: args[0] })}`);
  out.write(r.Removed ? `Removing login credentials for ${r.Registry}\n` : `Not logged in to ${r.Registry}\n`);
  return 0;
}

async function push(argv, { api, out, err }) {
  const { opts: o, args } = parseArgs(argv, { 'all-tags': { short: 'a', type: 'bool' }, quiet: { short: 'q', type: 'bool' } });
  if (args.length !== 1) throw new UsageError('push takes one image, e.g. synz push ghcr.io/me/app:1.0');
  if (args[0].includes('@')) throw new UsageError('push a tag, not a digest');
  const { repo, tag: t } = splitRepoTag(args[0]);
  const explicitTag = args[0].lastIndexOf(':') > args[0].lastIndexOf('/');
  if (o['all-tags'] && explicitTag) throw new UsageError('--all-tags takes a repository without a tag');
  const printer = fmt.pullPrinter(err);
  let last = null;
  await api.progress('POST', `/images/${repo}/push${qs({ tag: o['all-tags'] ? undefined : t })}`, null, msg => {
    if (msg.aux?.Digest) last = msg.aux;
    if (!o.quiet) printer.onMessage(msg);
  });
  printer.done();
  if (o.quiet && last) out.write(`${repo}:${last.Tag}@${last.Digest}\n`);
  return 0;
}

async function build(argv, { api, out, err }) {
  const { opts: o, args } = parseArgs(argv, {
    tag: { short: 't', type: 'list' }, file: { short: 'f', type: 'string' }, 'build-arg': { type: 'list' },
    target: { type: 'string' }, 'no-cache': { type: 'bool' }, pull: { type: 'bool' }, quiet: { short: 'q', type: 'bool' },
    label: { type: 'list' }, network: { type: 'string' }, platform: { type: 'string' }, secret: { type: 'list' }, ssh: { type: 'list' },
    push: { type: 'bool' }, 'cache-from': { type: 'list' }, 'cache-to': { type: 'list' }, iidfile: { type: 'string' }, 'build-context': { type: 'list' },
  });
  const { parseSshSpec, openSession } = require('../build/sshagent');
  let sshSpecs;
  try { sshSpecs = o.ssh.map(x => parseSshSpec(x)); } catch (e) { throw new UsageError(e.message); }
  const cacheFrom = o['cache-from'].map(localCachePath);
  const cacheTo = o['cache-to'].map(localCachePath);
  const platforms = (o.platform || '').split(',').map(x => x.trim()).filter(Boolean);
  if (o.push && !o.tag.length) throw new UsageError('--push needs a name: -t registry/repo:tag');
  const target = args[0] || '.';
  const isRemote = /^(https?|git):\/\//i.test(target);
  let tar = Buffer.alloc(0);
  let buildFile = o.file || undefined;
  let remote;
  if (isRemote) {
    remote = target;
    if (!o.quiet) err.write(chalk.dim(`fetching remote build context ${remote}\n`));
  } else {
    const dir = path.resolve(target);
    if (!fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) throw new UsageError(`build context ${dir} is not a folder`);
    const buildContexts = {};
    for (const spec of o['build-context']) {
      const i = spec.indexOf('=');
      if (i <= 0) throw new UsageError(`--build-context expects NAME=DIR: ${spec}`);
      const ctxName = spec.slice(0, i).trim();
      const ctxDir = path.resolve(spec.slice(i + 1).trim());
      if (!fs.existsSync(ctxDir) || !fs.statSync(ctxDir).isDirectory()) throw new UsageError(`build context ${ctxDir} is not a folder`);
      buildContexts[ctxName] = ctxDir;
    }
    const packed = packContext(dir, o.file, { secrets: o.secret.map(parseSecret), buildContexts });
    tar = packed.tar;
    buildFile = packed.buildFile;
    if (!o.quiet) err.write(chalk.dim(`sending build context (${fmt.size(tar.length)})\n`));
  }
  const buildargs = Object.fromEntries(o['build-arg'].map(kv => { const i = kv.indexOf('='); return i === -1 ? [kv, process.env[kv] ?? null] : [kv.slice(0, i), kv.slice(i + 1)]; }));
  const agent = sshSpecs.length ? await openSession(api, sshSpecs) : null;
  try {
    return await buildWith({ api, out, err, o, tar, buildFile, remote, buildargs, platforms, cacheFrom, cacheTo, agent });
  } finally {
    agent?.close();
  }
}

// --cache-from/--cache-to type=local paths are this machine's: made absolute for the engine.
function localCachePath(spec) {
  return String(spec).replace(/(^|,)(src|dest)=([^,]+)/, (m, pre, k, v) => `${pre}${k}=${path.resolve(v)}`);
}

async function buildWith({ api, out, err, o, tar, buildFile, remote, buildargs, platforms, cacheFrom, cacheTo, agent }) {
  const once = async (platform, tags, prefix = '') => {
    let imageId = null;
    await api.progress('POST', `/build${qs({
      t: tags, [BUILD_FILE_PARAM]: buildFile, remote, buildargs, target: o.target, nocache: o['no-cache'], pull: o.pull, q: o.quiet,
      labels: o.label.length ? parseLabels(o.label) : undefined, networkmode: o.network, platform,
      cachefrom: cacheFrom.length ? JSON.stringify(cacheFrom) : undefined, cacheto: cacheTo.length ? JSON.stringify(cacheTo) : undefined,
      sshsession: agent?.session,
    })}`, tar, msg => {
      if (msg.aux?.ID) imageId = msg.aux.ID;
      if (msg.stream && !o.quiet) out.write(prefix ? msg.stream.replace(/^(?=.)/gm, prefix) : msg.stream);
      else if (msg.status && !o.quiet) err.write(`${prefix}${msg.status}\n`);
    }, { 'Content-Type': 'application/x-tar' });
    return imageId;
  };

  if (platforms.length <= 1) {
    const imageId = await once(platforms[0], o.tag);
    if (o.iidfile && imageId) fs.writeFileSync(path.resolve(o.iidfile), imageId);
    if (o.quiet && imageId) out.write(`${imageId}\n`);
    if (o.push) for (const t of o.tag) await push([t, ...(o.quiet ? ['-q'] : [])], { api, out, err });
    return 0;
  }

  // Several platforms: one build per platform; the one for this machine gets the tags here,
  // and --push publishes all of them as one multi-platform image (an OCI image index).
  const ids = [];
  for (const p of platforms) {
    if (!o.quiet) err.write(chalk.bold(`\n▸ ${p}\n`));
    ids.push({ platform: p, id: await once(p, [], chalk.dim(`[${p}] `)) });
  }
  const hostArch = { arm64: 'arm64', x64: 'amd64' }[process.arch];
  const local = ids.find(x => x.platform.split('/')[1] === hostArch) || ids[0];
  for (const t of o.tag) {
    const { repo, tag } = splitRepoTag(t);
    await api.json('POST', `/images/${enc(local.id)}/tag${qs({ repo, tag })}`);
  }
  if (o.push) {
    for (const t of o.tag) {
      const printer = fmt.pullPrinter(err);
      let last = null;
      await api.progress('POST', `/tnc/manifests/${t}/push`, { Images: ids.map(x => x.id) }, msg => {
        if (msg.aux?.Digest) last = msg.aux;
        if (!o.quiet) printer.onMessage(msg);
      });
      printer.done();
      if (last) out.write(`${t}@${last.Digest} (${ids.length} platforms)\n`);
    }
  } else if (!o.quiet) {
    err.write(chalk.dim(`\n  ${o.tag.length ? `${o.tag.join(', ')} → ${local.platform} here` : `${local.platform}: ${local.id}`}; ${ids.filter(x => x !== local).map(x => `${x.platform}: ${x.id.replace(/^sha256:/, '').slice(0, 12)}`).join(', ')}\n`));
    err.write(chalk.dim('  publish all platforms as one image with --push (or: synz manifest create NAME IMAGE… && synz manifest push NAME)\n'));
  }
  if (o.quiet) for (const x of ids) out.write(`${x.id}\n`);
  return 0;
}

/* ── manifest lists, search, events ───────────────────────────────────── */

// Local manifest lists (manifest create … / push): <dock home>/manifests/<name>.json
function manifestFile(name) {
  const { dockPaths } = require('../paths');
  return path.join(dockPaths().home, 'manifests', `${encodeURIComponent(name)}.json`);
}

async function manifest(argv, { api, out, err }) {
  const [sub, ...rest] = argv;
  switch (sub) {
    case 'create': {
      const { opts: o, args } = parseArgs(rest, { amend: { short: 'a', type: 'bool' } });
      if (args.length < 2) throw new UsageError('manifest create NAME IMAGE… (the images are local, one per platform)');
      const [name, ...images] = args;
      const file = manifestFile(name);
      const prev = o.amend && fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')).images : [];
      if (!o.amend && fs.existsSync(file)) throw new UsageError(`a manifest list ${name} exists; add to it with --amend or remove it: synz manifest rm ${name}`);
      const list = [...prev];
      for (const ref of images) {
        const i = await api.json('GET', `/images/${ref}/json`);
        list.push({ ref, id: i.Id, platform: `${i.Os || 'linux'}/${i.Architecture}${i.Variant ? '/' + i.Variant : ''}` });
      }
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, JSON.stringify({ name, images: list }, null, 2) + '\n');
      out.write(`Created manifest list ${name} (${list.map(x => x.platform).join(', ')})\n`);
      return 0;
    }
    case 'inspect': {
      const { args } = parseArgs(rest, {});
      if (args.length !== 1) throw new UsageError('manifest inspect NAME');
      const file = manifestFile(args[0]);
      if (fs.existsSync(file)) { out.write(fs.readFileSync(file, 'utf8')); return 0; }
      const r = await api.json('GET', `/tnc/manifests/${args[0]}`);
      out.write(JSON.stringify(r.Manifest, null, 2) + '\n');
      return 0;
    }
    case 'push': {
      const { opts: o, args } = parseArgs(rest, { purge: { short: 'p', type: 'bool' }, quiet: { short: 'q', type: 'bool' } });
      if (args.length !== 1) throw new UsageError('manifest push NAME');
      const file = manifestFile(args[0]);
      if (!fs.existsSync(file)) throw new UsageError(`no manifest list ${args[0]}: synz manifest create ${args[0]} IMAGE…`);
      const list = JSON.parse(fs.readFileSync(file, 'utf8'));
      const printer = fmt.pullPrinter(err);
      let last = null;
      await api.progress('POST', `/tnc/manifests/${args[0]}/push`, { Images: list.images.map(x => x.id) }, msg => {
        if (msg.aux?.Digest) last = msg.aux;
        if (!o.quiet) printer.onMessage(msg);
      });
      printer.done();
      if (last) out.write(`${last.Digest}\n`);
      if (o.purge) fs.rmSync(file);
      return 0;
    }
    case 'rm': {
      const { args } = parseArgs(rest, {});
      for (const n of args) {
        const file = manifestFile(n);
        if (!fs.existsSync(file)) throw new UsageError(`no manifest list ${n}`);
        fs.rmSync(file);
        out.write(`${n}\n`);
      }
      return 0;
    }
    default: throw new UsageError('manifest create | inspect | push | rm');
  }
}

async function search(argv, { api, out }) {
  const { opts: o, args } = parseArgs(argv, { limit: { type: 'string' }, filter: { short: 'f', type: 'list' }, 'no-trunc': { type: 'bool' }, json: { type: 'bool' } });
  if (args.length !== 1) throw new UsageError('search takes one term, e.g. synz search postgres');
  const list = await api.json('GET', `/images/search${qs({ term: args[0], limit: o.limit || 25, filters: filtersOf(o.filter) })}`);
  if (o.json) { out.write(JSON.stringify(list, null, 2) + '\n'); return 0; }
  const trunc = (t, n) => (o['no-trunc'] || t.length <= n ? t : t.slice(0, n - 1) + '…');
  fmt.table(['NAME', 'DESCRIPTION', 'STARS', 'OFFICIAL'], list.map(r => [r.name, trunc(r.description.replace(/\s+/g, ' '), 54), r.star_count, r.is_official ? '[OK]' : '']), { out });
  return 0;
}

async function events(argv, { api, out }) {
  const { opts: o } = parseArgs(argv, { since: { type: 'string' }, until: { type: 'string' }, filter: { short: 'f', type: 'list' }, json: { type: 'bool' }, format: { type: 'string' } });
  const toTime = v => {
    if (!v) return undefined;
    const d = /^(\d+)(s|m|h)$/.exec(v);
    return d ? String(Math.floor(Date.now() / 1000) - Number(d[1]) * { s: 1, m: 60, h: 3600 }[d[2]]) : v;
  };
  const res = await api.stream('GET', `/events${qs({ since: toTime(o.since), until: toTime(o.until), filters: filtersOf(o.filter) })}`);
  let buf = '';
  const show = line => {
    if (!line.trim()) return;
    let ev;
    try { ev = JSON.parse(line); } catch (_) { return; }
    if (o.format) { out.write(`${fmt.formatTemplate(o.format, ev)}\n`); return; }
    if (o.json) { out.write(line.trim() + '\n'); return; }
    const when = new Date((ev.timeNano ? ev.timeNano / 1e6 : ev.time * 1000)).toISOString();
    const attrs = Object.entries(ev.Actor?.Attributes || {}).filter(([k]) => !k.includes('.')).map(([k, v]) => `${k}=${v}`).join(', ');
    out.write(`${when} ${ev.Type} ${ev.Action} ${ev.Actor?.ID || ''}${attrs ? ` (${attrs})` : ''}\n`);
  };
  for await (const c of res) {
    buf += c.toString('utf8');
    let i;
    while ((i = buf.indexOf('\n')) !== -1) { show(buf.slice(0, i)); buf = buf.slice(i + 1); }
  }
  show(buf);
  return 0;
}

// --secret id=npmrc,src=$HOME/.npmrc | id=token,env=GITHUB_TOKEN → { id, data }
function parseSecret(spec) {
  const kv = parseLabels(String(spec).split(','));
  const id = kv.id;
  if (!id || !/^[A-Za-z0-9._-]+$/.test(id)) throw new UsageError(`--secret needs id=NAME (letters, digits, . _ -): ${spec}`);
  const src = kv.src || kv.source;
  if (src) {
    const file = path.resolve(src.replace(/^~(?=\/|$)/, os.homedir()));
    if (!fs.existsSync(file)) throw new UsageError(`secret file ${file} not found`);
    return { id, data: fs.readFileSync(file) };
  }
  const envName = kv.env || id;
  if (process.env[envName] === undefined) throw new UsageError(`--secret ${id}: set src=FILE or env=VAR (${envName} is not set)`);
  return { id, data: Buffer.from(process.env[envName]) };
}

/* ── volumes / networks / system ──────────────────────────────────────── */

async function confirm(question, force) {
  if (force) return true;
  if (!process.stdin.isTTY) throw new UsageError('refusing to prune without confirmation; pass -f');
  const rl = require('readline').createInterface({ input: process.stdin, output: process.stderr });
  const answer = await new Promise(r => rl.question(`${question} [y/N] `, r));
  rl.close();
  return /^y(es)?$/i.test(answer.trim());
}

async function volume(argv, ctx) {
  const { api, out } = ctx;
  const [sub = 'ls', ...rest] = argv;
  switch (sub) {
    case 'ls': case 'list': {
      const { opts: o } = parseArgs(rest, { quiet: { short: 'q', type: 'bool' }, filter: { short: 'f', type: 'list' } });
      const r = await api.json('GET', `/volumes${qs({ filters: filtersOf(o.filter) })}`);
      const vols = r.Volumes || [];
      if (o.quiet) vols.forEach(v => out.write(`${v.Name}\n`));
      else fmt.table(['DRIVER', 'VOLUME NAME'], vols.map(v => [v.Driver, v.Name]), { out });
      return 0;
    }
    case 'create': {
      const { opts: o, args } = parseArgs(rest, { label: { type: 'list' } });
      const v = await api.json('POST', '/volumes/create', { Name: args[0] || '', Labels: parseLabels(o.label) });
      out.write(`${v.Name}\n`);
      return 0;
    }
    case 'rm': case 'remove': {
      const { opts: o, args } = parseArgs(rest, { force: { short: 'f', type: 'bool' } });
      return each(args, n => api.json('DELETE', `/volumes/${enc(n)}${qs({ force: o.force })}`), ctx, 'volume rm');
    }
    case 'inspect': return inspect(['--type', 'volume', ...rest], ctx);
    case 'prune': {
      const { opts: o } = parseArgs(rest, { force: { short: 'f', type: 'bool' }, all: { short: 'a', type: 'bool' } });
      if (!(await confirm('Remove all unused volumes?', o.force))) return 0;
      const r = await api.json('POST', `/volumes/prune${qs({ filters: o.all ? { all: ['true'] } : undefined })}`);
      (r.VolumesDeleted || []).forEach(v => out.write(`${v}\n`));
      out.write(`Total reclaimed space: ${fmt.size(r.SpaceReclaimed || 0)}\n`);
      return 0;
    }
    default: throw new UsageError(`unknown volume command "${sub}" (ls, create, rm, inspect, prune)`);
  }
}

async function network(argv, ctx) {
  const { api, out } = ctx;
  const [sub = 'ls', ...rest] = argv;
  switch (sub) {
    case 'ls': case 'list': {
      const { opts: o } = parseArgs(rest, { quiet: { short: 'q', type: 'bool' }, filter: { short: 'f', type: 'list' } });
      const nets = await api.json('GET', `/networks${qs({ filters: filtersOf(o.filter) })}`);
      if (o.quiet) nets.forEach(n => out.write(`${fmt.shortId(n.Id)}\n`));
      else fmt.table(['NETWORK ID', 'NAME', 'DRIVER', 'SCOPE'], nets.map(n => [fmt.shortId(n.Id), n.Name, n.Driver, n.Scope]), { out });
      return 0;
    }
    case 'create': {
      const { opts: o, args } = parseArgs(rest, { label: { type: 'list' }, internal: { type: 'bool' }, driver: { short: 'd', type: 'string' },
                                                   ipv6: { type: 'bool' }, subnet: { type: 'list' }, opt: { short: 'o', type: 'list' }, parent: { type: 'string' },
                                                   gateway: { type: 'list' }, 'ip-range': { type: 'list' } });
      if (args.length !== 1) throw new UsageError('network create takes one name');
      const options = parseLabels(o.opt);
      if (o.parent) options.parent = o.parent;
      // --subnet / --gateway / --ip-range pair up in order, as with the engine CLI
      const ipam = o.subnet.map((s, i) => ({ Subnet: s, ...(o.gateway[i] ? { Gateway: o.gateway[i] } : {}), ...(o['ip-range'][i] ? { IPRange: o['ip-range'][i] } : {}) }));
      const r = await api.json('POST', '/networks/create', {
        Name: args[0], Driver: o.driver || 'bridge', Internal: o.internal, Labels: parseLabels(o.label),
        EnableIPv6: o.ipv6, IPAM: { Config: ipam }, Options: options,
      });
      out.write(`${r.Id}\n`);
      return 0;
    }
    case 'rm': case 'remove': {
      const { args } = parseArgs(rest, {});
      return each(args, n => api.json('DELETE', `/networks/${enc(n)}`), ctx, 'network rm');
    }
    case 'inspect': return inspect(['--type', 'network', ...rest], ctx);
    case 'connect': case 'disconnect': {
      const { opts: o, args } = parseArgs(rest, { alias: { type: 'list' }, force: { short: 'f', type: 'bool' } });
      if (args.length !== 2) throw new UsageError(`network ${sub} takes NETWORK CONTAINER`);
      const body = sub === 'connect' ? { Container: args[1], EndpointConfig: { Aliases: o.alias } } : { Container: args[1], Force: o.force };
      await api.json('POST', `/networks/${enc(args[0])}/${sub}`, body);
      return 0;
    }
    case 'prune': {
      const { opts: o } = parseArgs(rest, { force: { short: 'f', type: 'bool' } });
      if (!(await confirm('Remove all unused networks?', o.force))) return 0;
      const r = await api.json('POST', '/networks/prune');
      (r.NetworksDeleted || []).forEach(n => out.write(`${n}\n`));
      return 0;
    }
    default: throw new UsageError(`unknown network command "${sub}" (ls, create, rm, inspect, connect, disconnect, prune)`);
  }
}

async function system(argv, ctx) {
  const { api, out } = ctx;
  const [sub = 'info', ...rest] = argv;
  switch (sub) {
    case 'df': {
      const d = await api.json('GET', '/system/df');
      const imgSize = (d.Images || []).reduce((s, i) => s + (i.Size || 0), 0);
      const ctrSize = (d.Containers || []).reduce((s, c) => s + (c.SizeRw || 0), 0);
      const volSize = (d.Volumes || []).reduce((s, v) => s + (v.UsageData?.Size > 0 ? v.UsageData.Size : 0), 0);
      const cacheSize = (d.BuildCache || []).reduce((s, b) => s + (b.Size || 0), 0);
      fmt.table(['TYPE', 'TOTAL', 'ACTIVE', 'SIZE'], [
        ['Images', (d.Images || []).length, (d.Images || []).filter(i => i.Containers > 0).length, fmt.size(imgSize)],
        ['Containers', (d.Containers || []).length, (d.Containers || []).filter(c => c.State === 'running').length, fmt.size(ctrSize)],
        ['Local Volumes', (d.Volumes || []).length, (d.Volumes || []).filter(v => v.UsageData?.RefCount > 0).length, fmt.size(volSize)],
        ['Build Cache', (d.BuildCache || []).length, 0, fmt.size(cacheSize)],
      ], { out });
      return 0;
    }
    case 'prune': {
      const { opts: o } = parseArgs(rest, { force: { short: 'f', type: 'bool' }, all: { short: 'a', type: 'bool' }, volumes: { type: 'bool' } });
      const what = ['all stopped containers', 'all unused networks', o.all ? 'all unused images' : 'all dangling images', 'the build cache', ...(o.volumes ? ['all unused volumes'] : [])];
      if (!(await confirm(`This removes:\n  - ${what.join('\n  - ')}\nContinue?`, o.force))) return 0;
      let reclaimed = 0;
      const c = await api.json('POST', '/containers/prune');
      reclaimed += c.SpaceReclaimed || 0;
      await api.json('POST', '/networks/prune');
      const i = await api.json('POST', `/images/prune${qs({ filters: { dangling: [o.all ? 'false' : 'true'] } })}`);
      reclaimed += i.SpaceReclaimed || 0;
      const b = await api.json('POST', `/build/prune${qs({ all: o.all })}`);
      reclaimed += b.SpaceReclaimed || 0;
      if (o.volumes) reclaimed += (await api.json('POST', '/volumes/prune')).SpaceReclaimed || 0;
      out.write(`Total reclaimed space: ${fmt.size(reclaimed)}\n`);
      return 0;
    }
    case 'info': {
      const [v, info] = await Promise.all([api.json('GET', '/version'), api.json('GET', '/info')]);
      out.write(`dock ${v.Version}  (${info.OperatingSystem || ''} ${info.Architecture || ''})\n`);
      out.write(`  containers  ${info.Containers} (${info.ContainersRunning} running, ${info.ContainersStopped} stopped)\n`);
      out.write(`  images      ${info.Images}\n`);
      out.write(`  cpus        ${info.NCPU}   memory ${fmt.size(info.MemTotal)}\n`);
      if ((info.SecurityOptions || []).includes('name=rootless')) out.write('  mode        rootless\n');
      if ((info.SecurityOptions || []).includes('name=userns')) out.write('  userns      remapped: the root of containers is an unprivileged id range\n');
      for (const w of info.Warnings || []) out.write(chalk.yellow(`  warning     ${w}\n`));
      return 0;
    }
    default: throw new UsageError(`unknown system command "${sub}" (info, df, prune)`);
  }
}

const COMMANDS = { run, create, start, stop, restart, kill, rm, wait, ps, logs, exec, inspect, images, pull, push, rmi, tag, build, login, logout, volume, network, system, manifest, search, events };
// the newer commands live in files.js (cp, export, diff, save, load, import) and manage.js (stats, top, …)
for (const name of ['cp', 'diff', 'save', 'load', 'import']) COMMANDS[name] = (argv, ctx) => require('./files')[name](argv, ctx);
COMMANDS.export = (argv, ctx) => require('./files').exportCmd(argv, ctx);
for (const name of ['stats', 'top', 'pause', 'unpause', 'rename', 'update', 'commit', 'history', 'port']) COMMANDS[name] = (argv, ctx) => require('./manage')[name](argv, ctx);
COMMANDS.info = (argv, ctx) => system(['info', ...argv], ctx);
COMMANDS.version = async (argv, ctx) => {
  const { api, out } = ctx;
  const { opts: o } = parseArgs(argv, { format: { short: 'f', type: 'string' } });
  try {
    const v = await api.json('GET', '/version');
    const pkg = (() => { try { return require('../../../package.json'); } catch (_) { return require('../../../../package.json'); } })();
    if (o.format) {
      const obj = {
        Client: { Version: pkg.version || '0.2.10', ApiVersion: v.ApiVersion, Context: 'synz' },
        Server: v,
      };
      out.write(`${fmt.formatTemplate(o.format, obj)}\n`);
      return 0;
    }
    out.write(`Client: SYNZ CLI\n Version:\t${pkg.version || '0.2.10'}\n Context:\tthinknsh\n\nServer: SYNZ dock\n Engine:\n  Version:\t${v.Version}\n  API version:\t${v.ApiVersion} (minimum version ${v.MinAPIVersion})\n  OS/Arch:\t${v.Os || process.platform}/${v.Arch || process.arch}\n  Kernel Version:\t${v.KernelVersion || ''}\n`);
    return 0;
  } catch (err) {
    const pkg = (() => { try { return require('../../../package.json'); } catch (_) { return require('../../../../package.json'); } })();
    out.write(`Client: SYNZ CLI\n Version:\t${pkg.version || '0.2.10'}\n\nServer: dock daemon is not running (${err.message})\n`);
    return 0;
  }
};

// "container ls" / "image rm" groups map onto the flat commands.
async function container(argv, ctx) {
  const [sub = 'ls', ...rest] = argv;
  const map = { ls: 'ps', list: 'ps', remove: 'rm', prune: null };
  // container-only names that are not top-level commands of their own
  if (sub === 'export') return COMMANDS.export(rest, ctx);
  if (sub === 'prune') {
    const { opts: o } = parseArgs(rest, { force: { short: 'f', type: 'bool' } });
    if (!(await confirm('Remove all stopped containers?', o.force))) return 0;
    const r = await ctx.api.json('POST', '/containers/prune');
    (r.ContainersDeleted || []).forEach(id => ctx.out.write(`${id}\n`));
    ctx.out.write(`Total reclaimed space: ${fmt.size(r.SpaceReclaimed || 0)}\n`);
    return 0;
  }
  const name = map[sub] || sub;
  if (!COMMANDS[name] || ['images', 'pull', 'push', 'rmi', 'tag', 'build', 'login', 'logout', 'volume', 'network', 'system', 'save', 'load', 'history', 'import', 'manifest', 'search', 'events'].includes(name)) {
    throw new UsageError(`unknown container command "${sub}"`);
  }
  return COMMANDS[name](rest, ctx);
}

async function image(argv, ctx) {
  const [sub = 'ls', ...rest] = argv;
  if (sub === 'prune') {
    const { opts: o } = parseArgs(rest, { force: { short: 'f', type: 'bool' }, all: { short: 'a', type: 'bool' } });
    if (!(await confirm(o.all ? 'Remove all images without a container?' : 'Remove all dangling images?', o.force))) return 0;
    const r = await ctx.api.json('POST', `/images/prune${qs({ filters: { dangling: [o.all ? 'false' : 'true'] } })}`);
    (r.ImagesDeleted || []).forEach(e => ctx.out.write(e.Untagged ? `Untagged: ${e.Untagged}\n` : `Deleted: ${e.Deleted}\n`));
    ctx.out.write(`Total reclaimed space: ${fmt.size(r.SpaceReclaimed || 0)}\n`);
    return 0;
  }
  const map = { ls: 'images', list: 'images', rm: 'rmi', remove: 'rmi', pull: 'pull', push: 'push', tag: 'tag', build: 'build', inspect: null,
                save: 'save', load: 'load', history: 'history', import: 'import' };
  if (sub === 'inspect') return inspect(['--type', 'image', ...rest], ctx);
  if (sub === 'scan') return require('./trust').scan(rest, ctx);
  if (!map[sub]) throw new UsageError(`unknown image command "${sub}" (ls, pull, push, build, tag, rm, inspect, prune, save, load, history, import, scan)`);
  return COMMANDS[map[sub]](rest, ctx);
}

Object.assign(COMMANDS, { container, image });
COMMANDS.compose = (argv, ctx) => require('./compose').compose(argv, ctx);   // lazy: compose uses helpers from here
COMMANDS.workspace = (argv, ctx) => require('./workspace').workspace(argv, ctx);
COMMANDS.trust = (argv, ctx) => require('./trust').trust(argv, ctx);
COMMANDS.scan = (argv, ctx) => require('./trust').scan(argv, ctx);
COMMANDS.service = (argv, ctx) => require('./services').service(argv, ctx);
COMMANDS.registry = (argv, ctx) => require('./services').registry(argv, ctx);
COMMANDS.k8s = (argv, ctx) => require('./k8s').k8s(argv, ctx);
COMMANDS.context = (argv, ctx) => require('./compat-cmds').contextCmd(argv, ctx);
COMMANDS.buildx = (argv, ctx) => require('./compat-cmds').buildxCmd(argv, ctx, build);
COMMANDS.builder = (argv, ctx) => require('./compat-cmds').builderCmd(argv, ctx);
for (const name of ['capsule', 'vault', 'mesh', 'stack', 'vm']) COMMANDS[name] = (argv, ctx) => require('./moved')[name](argv, ctx);

const USAGE = {
  run: `Usage: synz run [OPTIONS] IMAGE [COMMAND] [ARG…]

Create and start a container. Pulls the image if it is not here yet.

  -d, --detach             Run in the background and print the container ID
  -i, --interactive        Keep stdin open        -t, --tty   Allocate a terminal
      --rm                 Remove the container when it exits
      --name NAME          Container name
  -p, --publish H:C        Publish container port C on host port H (C/udp for udp, ranges 8000-8002:8000-8002)
  -e, --env K=V            Set an environment variable   --env-file FILE
  -v, --volume SRC:DST     Named volume or host folder (./relative works)
  -w, --workdir DIR        -u, --user USER     --entrypoint CMD    --hostname NAME
      --network NET        --network-alias A   --add-host HOST:IP
      --restart POLICY     no | always | unless-stopped | on-failure[:N]
  -m, --memory 512m        --cpus 1.5          --pids-limit N      --shm-size 64m
      --cgroupns private|host  (private: the container sees only its own cgroup)
      --userns host            Run as real root although dock config --userns-remap is on
      --health-cmd CMD     --health-interval 30s  --health-retries N  --no-healthcheck
      --privileged         --cap-add CAP       --cap-drop CAP      --read-only
  -l, --label K=V          --pull missing|always|never           -q, --quiet
      --platform linux/amd64   Run an image built for another CPU (Rosetta 2 on Apple Silicon)
      --init               A tiny PID 1 that forwards signals and reaps zombies
      --mount type=bind|volume|tmpfs,source=…,target=…[,readonly]
      --ulimit nofile=1024:2048   --sysctl net.core.somaxconn=1024
      --dns IP   --dns-search DOMAIN   --dns-option OPT
      --memory-swap 1g     --memory-reservation 256m   --cpuset-cpus 0-1   -c, --cpu-shares N
      --device /dev/x      --volumes-from NAME[:ro]    --group-add GROUP   --security-opt OPT
      --log-opt max-size=10m   --cidfile FILE   --label-file FILE

Detach from a -it session with Ctrl-P Ctrl-Q.`,
  create: 'Usage: synz create [OPTIONS] IMAGE [COMMAND] [ARG…]\n\nLike run, without starting the container. Same options as run.',
  start: 'Usage: synz start [-a] [-i] CONTAINER…\n\n  -a, --attach   Attach to its output and wait\n  -i             Attach stdin too',
  stop: 'Usage: synz stop [-t SECONDS] CONTAINER…\n\nSends the stop signal, then SIGKILL after the timeout (default 10s).',
  restart: 'Usage: synz restart [-t SECONDS] CONTAINER…',
  kill: 'Usage: synz kill [-s SIGNAL] CONTAINER…',
  rm: 'Usage: synz rm [-f] [-v] CONTAINER…\n\n  -f, --force    Stop it first if running\n  -v, --volumes  Also remove its anonymous volumes',
  wait: 'Usage: synz wait CONTAINER…\n\nBlocks until each container stops, then prints its exit code.',
  ps: 'Usage: synz ps [-a] [-q] [-f KEY=VALUE] [--no-trunc] [--json]\n\n  -a  All containers (default: running only)\n  -q  IDs only\n  -f  Filter: name=, label=, status=, ancestor=, id=',
  logs: 'Usage: synz logs [-f] [-n N] [-t] [--since T] CONTAINER\n\n  -f, --follow   Keep streaming\n  -n, --tail N   Last N lines\n  -t             Show timestamps',
  exec: 'Usage: synz exec [-it] [-d] [-e K=V] [-w DIR] [-u USER] CONTAINER COMMAND [ARG…]\n\nRuns a command in a running container and exits with its code.',
  inspect: 'Usage: synz inspect [--type container|image|volume|network] NAME…',
  images: 'Usage: synz images [-a] [-q] [REPOSITORY[:TAG]]',
  pull: 'Usage: synz pull [-q] [--platform linux/amd64] IMAGE[:TAG|@DIGEST]',
  push: `Usage: synz push [-a] [-q] IMAGE[:TAG]

Upload an image to its registry (the host in its name; no host = the public
default registry). Tag it first: synz tag myapp:dev ghcr.io/me/myapp:1.0
Uses the login saved by synz login for that registry.

  -a, --all-tags   Push every local tag of the repository
  -q, --quiet      Print only NAME:TAG@DIGEST`,
  login: `Usage: synz login [-u USER] [--password-stdin] [REGISTRY]

Check a registry login and save it for pull and push (default: the public
default registry). Saved per registry host in ~/.synz/dock/auth.json (mode 0600).
Asks for the password without echo, or reads it from stdin:
  echo "$TOKEN" | synz login -u me --password-stdin ghcr.io

  -u, --username USER    --password-stdin   Read the password from stdin`,
  logout: 'Usage: synz logout [REGISTRY]\n\nForget the saved login for REGISTRY (default: the public default registry).',
  rmi: 'Usage: synz rmi [-f] IMAGE…',
  manifest: 'Usage: synz manifest create [--amend] NAME IMAGE… | inspect NAME | push [--purge] NAME | rm NAME…\n\n' +
    'A multi-platform image from local images (one per platform), e.g.\n' +
    '  synz build --platform linux/arm64 -t app:arm64 .  &&  synz build --platform linux/amd64 -t app:amd64 .\n' +
    '  synz manifest create ghcr.io/me/app:1 app:arm64 app:amd64  &&  synz manifest push ghcr.io/me/app:1\n' +
    'inspect on a name with no local list shows the registry\'s manifest (or index).',
  search: 'Usage: synz search [--limit N] [-f is-official=true|stars=N] [--no-trunc] [--json] TERM\n\nSearches the public default registry.',
  events: 'Usage: synz events [--since 10m|TIME] [--until TIME] [-f type=container|event=start|container=NAME|label=K=V] [--json]\n\nStreams engine events (Ctrl-C stops). With --until it ends there.',
  tag: 'Usage: synz tag SOURCE TARGET',
  build: `Usage: synz build [OPTIONS] [FOLDER]

Build an image from the build file (${BUILD_FILE} or Containerfile) in FOLDER (default: .).
Files listed in .tncignore (or an existing ${BUILD_IGNORE_FILE}) are not sent.

  -t, --tag NAME:TAG       Name the image (repeatable)
  -f, --file FILE          Build file to use
      --build-arg K=V      --target STAGE    --no-cache    --pull    -q, --quiet
      --platform linux/amd64   Build for another CPU (FROM --platform, TARGETARCH, … work)
      --platform linux/amd64,linux/arm64   Several at once: one build each; this machine's gets the tags
      --push                   Push the tags when done (several platforms: as one multi-platform image)
      --secret id=NAME,src=FILE | id=NAME,env=VAR   For RUN --mount=type=secret,id=NAME
      --ssh default | ID=AGENT_SOCKET   This machine's SSH agent for RUN --mount=type=ssh (git clone of private repos)
      --cache-from REF | type=registry,ref=REF | type=local,src=DIR      Reuse a cache another build exported
      --cache-to type=registry,ref=REF[,mode=max] | type=local,dest=DIR | type=inline   Export this build's cache

Build files may use RUN --mount=type=cache|secret|bind|tmpfs|ssh and heredocs (RUN <<EOF, COPY <<EOF /file).
Independent stages are built at the same time.`,
  cp: `Usage: synz cp [-a] [-L] SRC DEST

Copy files or folders between a container and this machine. One side is CONTAINER:PATH.
"PATH/." copies a folder's contents. "-" as SRC or DEST is a tar on stdin or stdout.

  -a, --archive       Keep owners (uid/gid)      -L, --follow-link   Follow a symlink in SRC

  synz cp web:/etc/nginx/nginx.conf ./nginx.conf
  synz cp ./site/. web:/usr/share/nginx/html`,
  stats: 'Usage: synz stats [-a] [--no-stream] [--json] [CONTAINER…]\n\nLive CPU, memory, network, disk and process counts, read from the kernel (cgroups).',
  top: 'Usage: synz top CONTAINER',
  pause: 'Usage: synz pause CONTAINER…\n\nFreezes every process (cgroup freezer); unpause thaws them.',
  unpause: 'Usage: synz unpause CONTAINER…',
  rename: 'Usage: synz rename CONTAINER NEW_NAME',
  update: 'Usage: synz update [OPTIONS] CONTAINER…\n\n  -m, --memory 1g   --memory-swap 2g   --memory-reservation 256m   --cpus 1.5\n  -c, --cpu-shares N   --cpuset-cpus 0-1   --pids-limit N   --restart POLICY\n\nA running container gets the new limits at once.',
  diff: 'Usage: synz diff CONTAINER\n\nA added, C changed, D deleted, compared with its image.',
  port: 'Usage: synz port CONTAINER [PRIVATE_PORT[/PROTO]]',
  commit: 'Usage: synz commit [-m MSG] [-a AUTHOR] [-c CHANGE]… [--no-pause] CONTAINER [REPO[:TAG]]\n\nMakes an image from the container\'s changes. -c applies build file instructions (CMD, ENV, EXPOSE, …).',
  save: 'Usage: synz save [-o FILE] IMAGE…\n\nWrites images (OCI layout + manifest.json) to FILE or stdout; loads in any engine.',
  load: 'Usage: synz load [-i FILE] [-q]\n\nReads images from FILE or stdin (plain or gzip tar).',
  import: 'Usage: synz import [-c CHANGE]… [-m MSG] [--platform P] FILE|- [REPO[:TAG]]\n\nMakes a one-layer image from a root filesystem tar.',
  export: 'Usage: synz container export [-o FILE] CONTAINER\n\nWrites the container\'s filesystem (without volumes) as a tar.',
  volume: 'Usage: synz volume ls | create [NAME] | rm [-f] NAME… | inspect NAME… | prune [-f] [-a]',
  network: 'Usage: synz network ls | create [--ipv6] [--subnet fd00:1::/64] [--internal] NAME | rm NAME… | inspect NAME… | connect NET CONTAINER | disconnect NET CONTAINER | prune [-f]\n\n' +
    '  --ipv6   containers get an IPv6 address too (a /64: given with --subnet, or a unique local one); names resolve to both\n' +
    '  -d macvlan|ipvlan --subnet 192.168.1.0/24 --gateway 192.168.1.1 [--ip-range 192.168.1.192/27] [--parent eth0] [-o macvlan_mode=bridge]\n' +
    '           containers on this machine\'s LAN with their own addresses (Linux as root only)\n' +
    '  -d overlay --subnet 10.20.0.0/16 --ip-range 10.20.1.0/24 -o peers=192.168.1.11,192.168.1.12 [-o vni=4242] [-o local=IP]\n' +
    '           one network across machines (VXLAN, UDP 4789): create it on each, same subnet, own --ip-range (Linux as root only)\n' +
    '           -o encrypted -o key=HEX|key-file=PATH   IPsec (AES-256-GCM) between the machines; the same 32-byte key on each\n' +
    '           (make one with: openssl rand -hex 32)',
  system: 'Usage: synz system info | df | prune [-f] [-a] [--volumes]',
  container: 'Usage: synz container ls | run | create | start | stop | restart | kill | rm | logs | exec | inspect | wait | prune\n                          | cp | export | diff | stats | top | pause | unpause | rename | update | commit | port',
  image: 'Usage: synz image ls | pull | push | build | tag | rm | inspect | prune | save | load | history | import | scan',
  get trust() { return require('./trust').USAGE; },
  get scan() { return require('./trust').SCAN_USAGE; },
  history: 'Usage: synz image history [-q] [--no-trunc] IMAGE',
  get workspace() { return require('./workspace').USAGE; },
  get context() { return require('./compat-cmds').CONTEXT_USAGE; },
  get buildx() { return require('./compat-cmds').BUILDX_USAGE; },
  get builder() { return require('./compat-cmds').BUILDER_USAGE; },
};

/*
  Runs a command by name. Returns the process exit code; never throws.
  Usage errors exit 2 with a hint; daemon errors exit 1 (run keeps the container's code).
*/
async function runCommand(name, argv, { api = new DockApi(), out = process.stdout, err = process.stderr, autoStart = true } = {}) {
  const fn = COMMANDS[name];
  if (!fn) { err.write(`unknown command ${name}\n`); return 2; }
  const wantsHelp = ['--help', '-h', 'help'].includes(argv[0]) || (!['run', 'create', 'exec', 'compose', 'workspace', 'context', 'buildx'].includes(name) && argv.includes('--help'));
  if (wantsHelp && USAGE[name]) { out.write(USAGE[name] + '\n'); return 0; }
  try {
    // joining a teammate's workspace, or trusting a teammate's registry, needs no engine on this machine
    const engineFree = (name === 'workspace' && ['join', 'joined', 'leave', 'proxy'].includes(argv[0])) ||
      (name === 'registry' && argv[0] === 'trust') ||     // pinning another machine's registry certificate
      name === 'context' ||
      (name === 'buildx' && argv[0] === 'version');
    if (autoStart && !engineFree) await api.ensureRunning({ quiet: true });
    return await fn(argv, { api, out, err });
  } catch (e) {
    if (e instanceof UsageError) {
      err.write(`${chalk.red('Error:')} ${e.message}\n${chalk.dim(`See: synz ${name} --help`)}\n`);
      return 2;
    }
    err.write(`${chalk.red('Error:')} ${e.message}\n`);
    return name === 'run' ? 125 : 1;
  }
}

module.exports = { COMMANDS, USAGE, runCommand, promptHidden, parsePublish, parseMountFlag, parseUlimit, resolveBind, splitRepoTag, createBody, pullImage, readStdin, confirm, each, CREATE_FLAGS, attachAndWait, gpuRequest };
