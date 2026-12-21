/*
  src/dock/cli/compose.js — synz compose: multi-container apps from a compose file.

    up [-d] [--build] [--force-recreate] [--no-recreate] [--remove-orphans] [services…]
    down [-v] [--rmi local|all] [-t N]
    ps [-a] [-q]   logs [-f] [--tail N] [services…]   config
    build | pull | start | stop | restart | rm [services…]
    exec [-T] SERVICE CMD…

  The file is compose.yaml / compose.yml (the older file names in COMPOSE_LEGACY_FILES
  are read too, so existing projects work as they are). Resources carry tnc.compose.* labels: containers are
  "<project>-<service>-<n>", networks "<project>_<name>", volumes "<project>_<name>".
  Containers are recreated only when their resolved configuration changes.

  Several -f files merge in order (later files override, lists append, volumes
  merge by target). include: pulls in other compose files, extends: builds a
  service on another one (in this file or another). Relative paths always
  resolve against the file that wrote them. secrets: and configs: become
  read-only files in the container (/run/secrets/<name>, /<name>), from a file,
  an environment variable or inline content.
*/

'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const yaml = require('js-yaml');
const chalk = require('chalk');
const { EngineError, demuxer, qs, enc } = require('./api');
const { parseArgs, parseBytes, UsageError } = require('./args');
const os = require('os');
const { splitWords } = require('../build/buildfile');
const { readDotEnv, interpolate } = require('../deploy/compose');
const { packContext } = require('./context');
const { pullImage } = require('./commands');
const { pipeSession } = require('./session');
const fmt = require('./format');
const { COMPOSE_LEGACY_FILES, BUILD_FILE_PARAM } = require('../api/wire');

const FILES = ['compose.yaml', 'compose.yml', ...COMPOSE_LEGACY_FILES];
const L = {
  project: 'tnc.compose.project',
  service: 'tnc.compose.service',
  number: 'tnc.compose.number',
  hash: 'tnc.compose.config-hash',
  file: 'tnc.compose.file',
};
const COLORS = [chalk.cyan, chalk.yellow, chalk.green, chalk.magenta, chalk.blue, chalk.red];

const sleep = ms => new Promise(r => setTimeout(r, ms));
const seconds = v => {
  if (v === undefined || v === null) return undefined;
  if (typeof v === 'number') return v;
  let total = 0;
  const re = /(\d+(?:\.\d+)?)(ms|s|m|h)/g;
  let m;
  while ((m = re.exec(String(v)))) total += parseFloat(m[1]) * { ms: 0.001, s: 1, m: 60, h: 3600 }[m[2]];
  if (!total && /^\d+(\.\d+)?$/.test(String(v))) total = parseFloat(v);
  return total;
};
const ns = v => (v === undefined ? undefined : Math.round(seconds(v) * 1e9));
const toList = v => (v === undefined || v === null ? undefined : Array.isArray(v) ? v.map(String) : splitWords(String(v)));
const mapOrList = v => {
  if (!v) return {};
  if (!Array.isArray(v)) return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, x === null ? null : String(x)]));
  return Object.fromEntries(v.map(kv => { const s = String(kv); const i = s.indexOf('='); return i === -1 ? [s, null] : [s.slice(0, i), s.slice(i + 1)]; }));
};

/* ── loading ──────────────────────────────────────────────────────────── */

function findFile(start) {
  let dir = path.resolve(start);
  for (;;) {
    for (const f of FILES) if (fs.existsSync(path.join(dir, f))) return path.join(dir, f);
    const up = path.dirname(dir);
    if (up === dir) return null;
    dir = up;
  }
}

/* ── merging (several -f files, include, extends) ─────────────────────── */

const isObj = v => v && typeof v === 'object' && !Array.isArray(v);
const APPEND = new Set(['ports', 'expose', 'dns', 'dns_search', 'dns_opt', 'cap_add', 'cap_drop', 'devices', 'tmpfs', 'env_file',
                        'external_links', 'security_opt', 'group_add', 'volumes_from', 'profiles', 'links']);
const AS_MAP = new Set(['environment', 'labels', 'extra_hosts', 'sysctls', 'annotations']);

function volumeTarget(v) {
  if (isObj(v)) return v.target;
  const parts = String(v).replace(/^[A-Za-z]:[\\/]/, 'X').split(':');
  return parts.length === 1 ? parts[0] : parts[1];
}

function extraHostsMap(v) {
  if (!Array.isArray(v)) return mapOrList(v);
  return Object.fromEntries(v.map(e => { const s = String(e); const i = s.search(/[:=]/); return [s.slice(0, i), s.slice(i + 1)]; }));
}

function mergeDeep(a, b) {
  if (!isObj(a) || !isObj(b)) return b;
  const out = { ...a };
  for (const [k, v] of Object.entries(b)) out[k] = isObj(out[k]) && isObj(v) ? mergeDeep(out[k], v) : v;
  return out;
}

// The compose merge rules for one service: b overrides a.
function mergeService(a = {}, b = {}) {
  const out = { ...a };
  for (const [k, v] of Object.entries(b)) {
    const cur = out[k];
    if (cur === undefined || v === null) { out[k] = v; continue; }
    if (k === 'command' || k === 'entrypoint') out[k] = v;
    else if (AS_MAP.has(k)) out[k] = k === 'extra_hosts' ? { ...extraHostsMap(cur), ...extraHostsMap(v) } : { ...mapOrList(cur), ...mapOrList(v) };
    else if (APPEND.has(k)) {
      const list = [...[].concat(cur), ...[].concat(v)];
      out[k] = list.filter((x, i) => list.findIndex(y => JSON.stringify(y) === JSON.stringify(x)) === i);
    } else if (k === 'volumes') {
      const byTarget = new Map([...cur, ...v].map(x => [volumeTarget(x), x]));
      out[k] = [...byTarget.values()];
    } else if (k === 'secrets' || k === 'configs') {
      const src = x => (isObj(x) ? x.source : x);
      const bySource = new Map([...cur, ...v].map(x => [src(x), x]));
      out[k] = [...bySource.values()];
    } else if (k === 'depends_on') out[k] = { ...depsOf({ depends_on: cur }), ...depsOf({ depends_on: v }) };
    else if (k === 'networks') {
      const asMap = n => (Array.isArray(n) ? Object.fromEntries(n.map(x => [x, null])) : n || {});
      out[k] = mergeDeep(asMap(cur), asMap(v));
    } else if (k === 'build' && (typeof cur === 'string' || typeof v === 'string')) {
      out[k] = mergeDeep(typeof cur === 'string' ? { context: cur } : cur, typeof v === 'string' ? { context: v } : v);
    } else if (isObj(cur) && isObj(v)) out[k] = mergeDeep(cur, v);
    else out[k] = v;
  }
  return out;
}

function mergeDocs(a, b) {
  const out = { ...a };
  for (const [k, v] of Object.entries(b)) {
    if (k === 'services') {
      out.services = { ...(a.services || {}) };
      for (const [n, svc] of Object.entries(v || {})) out.services[n] = mergeService(out.services[n], svc || {});
    } else if (['networks', 'volumes', 'secrets', 'configs'].includes(k)) out[k] = mergeDeep(a[k] || {}, v || {});
    else if (k === 'include') out.include = [...(a.include || []), ...(v || [])];
    else out[k] = v;
  }
  return out;
}

// Rewrites a service's relative paths (build, env_file, binds, extends.file) against dir.
function absolutizeService(s, dir) {
  if (!isObj(s)) return s || {};
  const abs = p => (typeof p !== 'string' ? p : p.startsWith('~') ? path.join(os.homedir(), p.slice(1))
                    : path.isAbsolute(p) || /^[A-Za-z]:[\\/]/.test(p) ? p : path.resolve(dir, p));
  const out = { ...s };
  if (typeof out.build === 'string') out.build = { context: abs(out.build) };
  else if (isObj(out.build)) out.build = { ...out.build, context: abs(out.build.context || '.') };
  if (out.env_file) out.env_file = [].concat(out.env_file).map(f => (isObj(f) ? { ...f, path: abs(f.path) } : abs(f)));
  if (Array.isArray(out.volumes)) {
    out.volumes = out.volumes.map(v => {
      if (isObj(v)) return v.source && /^[.~]/.test(v.source) ? { ...v, source: abs(v.source) } : v;
      const str = String(v);
      return /^[.~]/.test(str) ? abs(str.split(':')[0]) + str.slice(str.split(':')[0].length) : str;
    });
  }
  if (isObj(out.extends) && out.extends.file) out.extends = { ...out.extends, file: abs(out.extends.file) };
  return out;
}

function absolutizeDoc(doc, dir) {
  const out = { ...doc };
  if (isObj(doc.services)) out.services = Object.fromEntries(Object.entries(doc.services).map(([n, s]) => [n, absolutizeService(s, dir)]));
  for (const key of ['secrets', 'configs']) {
    if (!isObj(doc[key])) continue;
    out[key] = Object.fromEntries(Object.entries(doc[key]).map(([n, d]) => [n, isObj(d) && d.file ? { ...d, file: path.resolve(dir, d.file) } : d]));
  }
  return out;
}

// One file, with its include: entries merged in (paths resolved per file).
function readComposeFile(f, varEnv, seen = new Set()) {
  if (seen.has(f)) throw new UsageError(`include cycle: ${[...seen, f].map(x => path.basename(x)).join(' → ')}`);
  if (!fs.existsSync(f)) throw new UsageError(`compose file ${f} not found`);
  const dir = path.dirname(f);
  let doc = absolutizeDoc(interpolate(yaml.load(fs.readFileSync(f, 'utf8')) || {}, varEnv), dir);
  for (const inc of [].concat(doc.include || [])) {
    const entries = isObj(inc) ? [].concat(inc.path) : [inc];
    for (const e of entries) {
      const incFile = path.resolve(isObj(inc) && inc.project_directory ? path.resolve(dir, inc.project_directory) : dir, String(e));
      const incEnv = isObj(inc) && inc.env_file ? { ...[].concat(inc.env_file).reduce((a, x) => ({ ...a, ...readDotEnv(path.resolve(dir, x)) }), {}), ...process.env } : varEnv;
      const sub = readComposeFile(incFile, incEnv, new Set([...seen, f]));
      for (const n of Object.keys(sub.services || {})) {
        if (doc.services?.[n]) throw new UsageError(`service ${n} is defined in ${path.basename(f)} and in the included ${path.basename(incFile)}`);
      }
      const { include: _ignored, name: _n, ...rest } = sub;
      doc = mergeDocs(rest, doc);
    }
  }
  delete doc.include;
  return doc;
}

// Resolves extends: chains (same file or another one).
function resolveExtends(services, varEnv) {
  const done = {};
  const fileCache = new Map();
  const resolve = (pool, name, trail) => {
    const s = pool[name];
    if (!s) throw new UsageError(`cannot extend service "${name}": it is not defined`);
    if (!s.extends) return s;
    if (trail.includes(`${name}`)) throw new UsageError(`extends cycle: ${[...trail, name].join(' → ')}`);
    const ext = typeof s.extends === 'string' ? { service: s.extends } : s.extends;
    let basePool = pool;
    if (ext.file) {
      if (!fileCache.has(ext.file)) fileCache.set(ext.file, readComposeFile(ext.file, varEnv).services || {});
      basePool = fileCache.get(ext.file);
    }
    const base = resolve(basePool, ext.service, [...trail, name]);
    const { extends: _e, ...own } = s;
    return mergeService(base, own);
  };
  for (const n of Object.keys(services)) done[n] = resolve(services, n, []);
  return done;
}

function loadProject({ file, files, projectName, profiles = [], envFile } = {}) {
  const list = [].concat(files || file || []).filter(Boolean).map(f => path.resolve(f));
  const f = list[0] || findFile(process.cwd());
  if (!f || !fs.existsSync(f)) throw new UsageError(`no compose file found (looked for ${FILES.slice(0, 2).join(', ')} here and in parent folders); pass -f <file>`);
  const dir = path.dirname(f);
  const varEnv = { ...readDotEnv(envFile ? path.resolve(envFile) : path.join(dir, '.env')), ...process.env };
  let doc = {};
  for (const one of list.length ? list : [f]) doc = mergeDocs(doc, readComposeFile(one, varEnv));
  if (!doc.services || typeof doc.services !== 'object') throw new UsageError(`${path.basename(f)} has no services`);
  doc.services = resolveExtends(doc.services, varEnv);
  const name = String(projectName || (process.env.SYNZ_COMPOSE_PROJECT || process.env.TNC_COMPOSE_PROJECT) || doc.name || path.basename(dir)).toLowerCase().replace(/[^a-z0-9_-]/g, '');
  if (!name) throw new UsageError('could not derive a project name; pass -p <name>');

  const services = {};
  for (const [svc, s] of Object.entries(doc.services)) {
    if (s.profiles?.length && !s.profiles.some(p => profiles.includes(p))) continue;
    services[svc] = s || {};
  }
  for (const [svc, s] of Object.entries(services)) {
    for (const dep of Object.keys(depsOf(s))) if (!services[dep]) throw new UsageError(`service ${svc} depends on undefined service ${dep}`);
    for (const key of ['secrets', 'configs']) {
      for (const ref of s[key] || []) {
        const src = isObj(ref) ? ref.source : ref;
        if (!doc[key]?.[src]) throw new UsageError(`service ${svc} refers to undefined ${key.slice(0, -1)} ${src}; declare it under top-level "${key}:"`);
      }
    }
  }
  return { file: f, files: list.length ? list : [f], dir, name, doc, services, varEnv };
}

/*
  secrets: and configs: of a service → read-only bind mounts. Values from an
  environment variable or inline content are written to a 0600 file under
  ~/.synz/dock/compose/<project>/ first (the Linux side reads files only).
*/
function fileMounts(p, svc, s) {
  const binds = [];
  for (const key of ['secrets', 'configs']) {
    for (const ref of s[key] || []) {
      const src = isObj(ref) ? ref.source : String(ref);
      const def = p.doc[key][src] || {};
      if (def.external) throw new UsageError(`service ${svc}: external ${key} need a cluster; use file: or environment: here`);
      const target = isObj(ref) && ref.target
        ? (ref.target.startsWith('/') ? ref.target : key === 'secrets' ? `/run/secrets/${ref.target}` : `/${ref.target}`)
        : key === 'secrets' ? `/run/secrets/${src}` : `/${src}`;
      let file = def.file;
      // the MicroVM only sees $HOME: a file elsewhere is copied into the project's folder (re-copied on every up)
      if (file && process.platform === 'darwin' && fs.existsSync(file) && !path.resolve(file).startsWith(os.homedir() + path.sep)) {
        const dirOut = path.join(process.env.SYNZ_HOME || path.join(os.homedir(), '.synz'), 'dock', 'compose', p.name, key);
        fs.mkdirSync(dirOut, { recursive: true, mode: 0o700 });
        const copy = path.join(dirOut, src);
        fs.writeFileSync(copy, fs.readFileSync(file), { mode: 0o600 });
        file = copy;
      }
      if (!file) {
        let value;
        if (def.environment !== undefined) {
          value = p.varEnv[def.environment];
          if (value === undefined) throw new UsageError(`${key.slice(0, -1)} ${src}: environment variable ${def.environment} is not set`);
        } else if (def.content !== undefined) value = String(def.content);
        else throw new UsageError(`${key.slice(0, -1)} ${src} needs file:, environment: or content:`);
        const dirOut = path.join(process.env.SYNZ_HOME || path.join(os.homedir(), '.synz'), 'dock', 'compose', p.name, key);
        fs.mkdirSync(dirOut, { recursive: true, mode: 0o700 });
        file = path.join(dirOut, src);
        fs.writeFileSync(file, value, { mode: 0o600 });
      }
      if (!fs.existsSync(file)) throw new UsageError(`${key.slice(0, -1)} ${src}: file ${file} not found`);
      binds.push(`${file}:${target}:ro`);
    }
  }
  return binds;
}

function depsOf(s) {
  const d = s.depends_on;
  // network_mode: service:<x> needs x running first
  const viaNet = /^service:(.+)$/.exec(s.network_mode || '')?.[1];
  const extra = viaNet ? { [viaNet]: { condition: 'service_started' } } : {};
  if (!d) return extra;
  if (Array.isArray(d)) return { ...extra, ...Object.fromEntries(d.map(n => [n, { condition: 'service_started' }])) };
  return { ...extra, ...Object.fromEntries(Object.entries(d).map(([n, v]) => [n, { condition: v?.condition || 'service_started' }])) };
}

// Dependency order (dependencies first); throws on cycles.
function order(services, only) {
  const out = [];
  const state = {};
  const visit = (n, trail) => {
    if (state[n] === 2) return;
    if (state[n] === 1) throw new UsageError(`dependency cycle: ${[...trail, n].join(' → ')}`);
    state[n] = 1;
    for (const d of Object.keys(depsOf(services[n]))) visit(d, [...trail, n]);
    state[n] = 2;
    out.push(n);
  };
  for (const n of only?.length ? only : Object.keys(services)) {
    if (!services[n]) throw new UsageError(`no such service: ${n}`);
    visit(n, []);
  }
  return out;
}

/* ── resource names and specs ─────────────────────────────────────────── */

const netName = (p, key) => {
  const def = p.doc.networks?.[key] || {};
  return def.external ? (def.name || key) : (def.name || `${p.name}_${key}`);
};
const volName = (p, key) => {
  const def = p.doc.volumes?.[key] || {};
  return def.external ? (def.name || key) : (def.name || `${p.name}_${key}`);
};
const imageOf = (p, svc, s) => s.image || `${p.name}-${svc}`;
const replicas = s => s.deploy?.replicas ?? s.scale ?? 1;

function serviceNetworks(p, s) {
  if (s.network_mode) return null;
  const nets = s.networks;
  if (!nets) return { default: { aliases: [] } };
  if (Array.isArray(nets)) return Object.fromEntries(nets.map(n => [n, { aliases: [] }]));
  return Object.fromEntries(Object.entries(nets).map(([n, v]) => [n, { aliases: v?.aliases || [] }]));
}

function bindSpecs(p, svc, s) {
  const binds = [];
  const tmpfs = {};
  const vols = [];
  const resolveSrc = src => (src.startsWith('.') ? path.resolve(p.dir, src) : src.startsWith('~') ? path.join(require('os').homedir(), src.slice(1)) : src);
  const isPath = src => src.startsWith('.') || src.startsWith('/') || src.startsWith('~') || /^[A-Za-z]:[\\/]/.test(src);
  for (const v of s.volumes || []) {
    if (typeof v === 'object') {
      if (v.type === 'tmpfs') { tmpfs[v.target] = v.tmpfs?.size ? `size=${v.tmpfs.size}` : ''; continue; }
      if (v.type === 'bind' || (v.source && isPath(v.source))) { binds.push(`${resolveSrc(v.source)}:${v.target}${v.read_only ? ':ro' : ''}`); continue; }
      if (v.source) { const n = volName(p, v.source); vols.push(v.source); binds.push(`${n}:${v.target}${v.read_only ? ':ro' : ''}`); continue; }
      binds.push(`${p.name}-${svc}-${crypto.createHash('sha1').update(v.target).digest('hex').slice(0, 8)}:${v.target}`);   // anonymous
      continue;
    }
    const spec = String(v);
    const drive = /^[A-Za-z]:[\\/]/.test(spec);
    const parts = drive ? [spec.slice(0, 2) + spec.slice(2).split(':')[0], ...spec.slice(2).split(':').slice(1)] : spec.split(':');
    if (parts.length === 1) {   // "/data": anonymous volume, kept per service so recreation keeps the data
      binds.push(`${p.name}-${svc}-${crypto.createHash('sha1').update(parts[0]).digest('hex').slice(0, 8)}:${parts[0]}`);
      continue;
    }
    const [src, target, mode] = parts;
    if (isPath(src)) binds.push(`${resolveSrc(src)}:${target}${mode ? `:${mode}` : ''}`);
    else {
      if (!p.doc.volumes || !(src in p.doc.volumes)) throw new UsageError(`service ${svc} refers to undefined volume ${src}; declare it under top-level "volumes:"`);
      vols.push(src);
      binds.push(`${volName(p, src)}:${target}${mode ? `:${mode}` : ''}`);
    }
  }
  for (const t of [].concat(s.tmpfs || [])) { const [k, o] = String(t).split(/:(.*)/s); tmpfs[k] = o || ''; }
  return { binds, tmpfs, vols };
}

function portBindings(svc, s) {
  const { parsePublish } = require('./commands');
  const out = {};
  const exposed = {};
  for (const p of s.ports || []) {
    let spec;
    if (typeof p === 'object') {
      const proto = p.protocol || 'tcp';
      const ip = p.host_ip ? (p.host_ip.includes(':') ? `[${p.host_ip}]:` : `${p.host_ip}:`) : '';
      spec = `${p.published ? `${ip}${p.published}:` : ''}${p.target}/${proto}`;
    } else spec = String(p);
    let b;
    try { b = parsePublish([spec]); } catch (e) { throw new UsageError(`service ${svc}: ${e.message}`); }
    for (const [k, list] of Object.entries(b)) { (out[k] ||= []).push(...list); exposed[k] = {}; }
  }
  for (const e of s.expose || []) { const [port, proto = 'tcp'] = String(e).split('/'); exposed[`${port}/${proto}`] = {}; }
  return { bindings: out, exposed };
}

function envOf(p, s) {
  const env = {};
  for (const f of [].concat(s.env_file || [])) {
    const file = path.resolve(p.dir, typeof f === 'object' ? f.path : f);
    if (!fs.existsSync(file)) { if (typeof f === 'object' && f.required === false) continue; throw new UsageError(`env file ${file} not found`); }
    Object.assign(env, readDotEnv(file));
  }
  for (const [k, v] of Object.entries(mapOrList(s.environment))) {
    if (v === null) { if (p.varEnv[k] !== undefined) env[k] = p.varEnv[k]; } else env[k] = v;
  }
  return Object.entries(env).map(([k, v]) => `${k}=${v}`);
}

function healthOf(s) {
  const h = s.healthcheck;
  if (!h) return undefined;
  if (h.disable) return { Test: ['NONE'] };
  const test = h.test === undefined ? undefined : Array.isArray(h.test) ? h.test.map(String) : ['CMD-SHELL', String(h.test)];
  return {
    ...(test ? { Test: test } : {}),
    ...(h.interval ? { Interval: ns(h.interval) } : {}),
    ...(h.timeout ? { Timeout: ns(h.timeout) } : {}),
    ...(h.retries !== undefined ? { Retries: Number(h.retries) } : {}),
    ...(h.start_period ? { StartPeriod: ns(h.start_period) } : {}),
    ...(h.start_interval ? { StartInterval: ns(h.start_interval) } : {}),
  };
}

function restartOf(s) {
  const r = s.restart || s.deploy?.restart_policy?.condition;
  if (!r || r === 'no' || r === 'none') return { Name: 'no' };
  if (r === 'any') return { Name: 'always' };
  const [name, count] = String(r).split(':');
  return { Name: name, MaximumRetryCount: count ? Number(count) : 0 };
}

function containerBody(p, svc, s, n, imageId) {
  const nets = serviceNetworks(p, s);
  const { binds, tmpfs } = bindSpecs(p, svc, s);
  binds.push(...fileMounts(p, svc, s));
  const { bindings, exposed } = portBindings(svc, s);
  const limits = s.deploy?.resources?.limits || {};
  const reservations = s.deploy?.resources?.reservations || {};
  // deploy.resources.reservations.devices and `gpus:` → DeviceRequests (resolved through CDI, runtime/cdi.js)
  const deviceRequests = (reservations.devices || []).map(d => ({
    Driver: d.driver || ((d.capabilities || []).flat().includes('gpu') ? 'nvidia' : ''),
    Count: d.device_ids ? 0 : d.count === undefined || d.count === 'all' ? -1 : Number(d.count),
    DeviceIDs: (d.device_ids || []).map(String),
    Capabilities: [[...new Set((d.capabilities || []).flat().map(String))]],
  }));
  if (s.gpus) deviceRequests.push({ Driver: 'nvidia', Count: s.gpus === 'all' ? -1 : 0, DeviceIDs: s.gpus === 'all' ? [] : [].concat(s.gpus).map(g => String(g.device_ids || g)), Capabilities: [['gpu']] });
  const ulimits = Object.entries(s.ulimits || {}).map(([n, v]) => (isObj(v) ? { Name: n, Soft: Number(v.soft), Hard: Number(v.hard) } : { Name: n, Soft: Number(v), Hard: Number(v) }));
  const memory = s.mem_limit || limits.memory;
  const cpus = s.cpus || limits.cpus;
  const netKeys = nets ? Object.keys(nets) : [];
  const labels = { ...mapOrList(s.labels) };
  const body = {
    Image: imageOf(p, svc, s),
    ...(s.command !== undefined ? { Cmd: toList(s.command) } : {}),
    ...(s.entrypoint !== undefined ? { Entrypoint: toList(s.entrypoint) } : {}),
    Env: envOf(p, s),
    ...(s.working_dir ? { WorkingDir: s.working_dir } : {}),
    ...(s.user !== undefined ? { User: String(s.user) } : {}),
    ...(s.hostname ? { Hostname: s.hostname } : {}),
    Tty: !!s.tty,
    OpenStdin: !!s.stdin_open,
    ExposedPorts: exposed,
    ...(healthOf(s) ? { Healthcheck: healthOf(s) } : {}),
    ...(s.stop_signal ? { StopSignal: s.stop_signal } : {}),
    ...(s.stop_grace_period ? { StopTimeout: Math.ceil(seconds(s.stop_grace_period)) } : {}),
    HostConfig: {
      Binds: binds,
      PortBindings: replicas(s) > 1 && Object.values(bindings).some(b => b.some(x => x.HostPort)) && n > 1 ? {} : bindings,
      NetworkMode: /^service:/.test(s.network_mode || '') ? `container:${p.name}-${s.network_mode.slice(8)}-1` : (s.network_mode || netName(p, netKeys[0])),
      RestartPolicy: restartOf(s),
      ...(memory ? { Memory: parseBytes(memory) } : {}),
      ...(cpus ? { NanoCpus: Math.round(parseFloat(cpus) * 1e9) } : {}),
      ...(s.pids_limit ? { PidsLimit: Number(s.pids_limit) } : {}),
      ...(s.shm_size ? { ShmSize: parseBytes(s.shm_size) } : {}),
      ...(s.cgroup ? { CgroupnsMode: s.cgroup } : {}),
      ...(s.userns_mode ? { UsernsMode: s.userns_mode } : {}),
      Privileged: !!s.privileged,
      CapAdd: s.cap_add || [],
      CapDrop: s.cap_drop || [],
      ReadonlyRootfs: !!s.read_only,
      ExtraHosts: Array.isArray(s.extra_hosts) ? s.extra_hosts : Object.entries(s.extra_hosts || {}).map(([h, ip]) => `${h}:${ip}`),
      Tmpfs: tmpfs,
      ...(s.init ? { Init: true } : {}),
      ...(ulimits.length ? { Ulimits: ulimits } : {}),
      ...(s.sysctls ? { Sysctls: mapOrList(s.sysctls) } : {}),
      ...(s.dns ? { Dns: [].concat(s.dns) } : {}),
      ...(s.dns_search ? { DnsSearch: [].concat(s.dns_search) } : {}),
      ...(s.dns_opt ? { DnsOptions: [].concat(s.dns_opt) } : {}),
      ...(deviceRequests.length ? { DeviceRequests: deviceRequests } : {}),
      ...(s.devices?.length ? { Devices: s.devices.map(d => { const [h, c, perm] = String(isObj(d) ? `${d.source}:${d.target}:${d.permissions || 'rwm'}` : d).split(':'); return { PathOnHost: h, PathInContainer: c || h, CgroupPermissions: perm || 'rwm' }; }) } : {}),
      ...(s.group_add ? { GroupAdd: s.group_add.map(String) } : {}),
      ...(s.security_opt ? { SecurityOpt: s.security_opt } : {}),
      ...(s.mem_reservation || reservations.memory ? { MemoryReservation: parseBytes(s.mem_reservation || reservations.memory) } : {}),
      ...(s.memswap_limit ? { MemorySwap: String(s.memswap_limit) === '-1' ? -1 : parseBytes(s.memswap_limit) } : {}),
      ...(s.cpuset ? { CpusetCpus: String(s.cpuset) } : {}),
      ...(s.cpu_shares ? { CpuShares: Number(s.cpu_shares) } : {}),
      ...(s.logging ? { LogConfig: { Type: s.logging.driver || 'json-file', Config: s.logging.options || {} } } : {}),
      ...(s.volumes_from ? { VolumesFrom: s.volumes_from.map(v => { const [n, mode] = String(v).replace(/^service:/, '').split(':'); return `${p.services[n] ? `${p.name}-${n}-1` : n.replace(/^container:/, '')}${mode ? `:${mode}` : ''}`; }) } : {}),
    },
    ...(nets ? {
      NetworkingConfig: {
        EndpointsConfig: Object.fromEntries(netKeys.map(k => [netName(p, k), { Aliases: [svc, ...nets[k].aliases] }])),
      },
    } : {}),
  };
  const hash = crypto.createHash('sha256').update(JSON.stringify([body, labels, imageId])).digest('hex');
  body.Labels = { ...labels, [L.project]: p.name, [L.service]: svc, [L.number]: String(n), [L.hash]: hash, [L.file]: p.file };
  return body;
}

/* ── engine helpers ───────────────────────────────────────────────────── */

async function projectContainers(api, project, { all = true, service } = {}) {
  const label = [`${L.project}=${project}`, ...(service ? [`${L.service}=${service}`] : [])];
  return api.json('GET', `/containers/json${qs({ all: all || undefined, filters: { label } })}`);
}

const cname = c => (c.Names?.[0] || '').replace(/^\//, '');

function reporter(out) {
  const tty = out.isTTY;
  return (kind, name, status, ok = true) => {
    const mark = ok ? chalk.green('✔') : chalk.red('✘');
    out.write(` ${tty ? mark : ok ? 'ok ' : 'err'} ${kind.padEnd(9)} ${name.padEnd(28)} ${ok ? status : chalk.red(status)}\n`);
  };
}

async function exists(api, p) {
  try { await api.json('GET', p); return true; } catch (e) { if (e instanceof EngineError && e.status === 404) return false; throw e; }
}

async function ensureNetworks(api, p, services, report) {
  const needed = new Set();
  for (const s of Object.values(services)) { const nets = serviceNetworks(p, s); if (nets) Object.keys(nets).forEach(k => needed.add(k)); }
  for (const key of needed) {
    if (key !== 'default' && !(p.doc.networks && key in p.doc.networks)) throw new UsageError(`undefined network ${key}; declare it under top-level "networks:"`);
    const def = p.doc.networks?.[key] || {};
    const name = netName(p, key);
    if (await exists(api, `/networks/${enc(name)}`)) continue;
    if (def.external) throw new UsageError(`network ${name} is declared external but does not exist; create it with: synz network create ${name}`);
    await api.json('POST', '/networks/create', {
      Name: name, Driver: def.driver || 'bridge', Internal: !!def.internal, Labels: { ...mapOrList(def.labels), [L.project]: p.name, 'tnc.compose.network': key },
      EnableIPv6: !!def.enable_ipv6, IPAM: { Config: (def.ipam?.config || []).map(c => ({ Subnet: c.subnet, Gateway: c.gateway, IPRange: c.ip_range })) },
      Options: mapOrList(def.driver_opts),
    });
    report('Network', name, 'Created');
  }
}

/*
  Networks this project's services join: [{ key, name, external }], e.g.
  { key: 'default', name: 'shop_default' }. A workspace joins the same ones so
  it reaches the services by name.
*/
function projectNetworks(p) {
  const keys = new Set();
  for (const s of Object.values(p.services)) { const nets = serviceNetworks(p, s); if (nets) Object.keys(nets).forEach(k => keys.add(k)); }
  return [...keys].map(key => ({ key, name: netName(p, key), external: !!p.doc.networks?.[key]?.external }));
}

async function ensureVolumes(api, p, services, report) {
  const needed = new Set();
  for (const [svc, s] of Object.entries(services)) bindSpecs(p, svc, s).vols.forEach(v => needed.add(v));
  for (const key of needed) {
    const def = p.doc.volumes?.[key] || {};
    const name = volName(p, key);
    if (await exists(api, `/volumes/${enc(name)}`)) continue;
    if (def.external) throw new UsageError(`volume ${name} is declared external but does not exist; create it with: synz volume create ${name}`);
    await api.json('POST', '/volumes/create', { Name: name, Labels: { ...mapOrList(def.labels), [L.project]: p.name, 'tnc.compose.volume': key } });
    report('Volume', name, 'Created');
  }
}

async function buildService(api, p, svc, s, { out, noCache = false, pull = false } = {}) {
  const b = typeof s.build === 'string' ? { context: s.build } : s.build;
  const dir = path.resolve(p.dir, b.context || '.');
  const file = b[BUILD_FILE_PARAM] ? path.resolve(dir, b[BUILD_FILE_PARAM]) : undefined;
  const secrets = (b.secrets || []).map(ref => {
    const src = isObj(ref) ? ref.source : String(ref);
    const def = p.doc.secrets?.[src];
    if (!def) throw new UsageError(`service ${svc}: build secret ${src} is not declared under top-level "secrets:"`);
    const data = def.file ? fs.readFileSync(def.file) : def.environment !== undefined ? Buffer.from(String(p.varEnv[def.environment] ?? '')) : Buffer.from(String(def.content ?? ''));
    return { id: isObj(ref) && ref.target ? path.posix.basename(ref.target) : src, data };
  });
  const { tar, buildFile } = packContext(dir, file, { secrets });
  // ssh: [default] or { id: socket } / ["id=socket"]; cache_from / cache_to: like build --cache-from/--cache-to
  const { parseSshSpec, openSession } = require('../build/sshagent');
  const sshList = Array.isArray(b.ssh) ? b.ssh.map(String) : isObj(b.ssh) ? Object.entries(b.ssh).map(([k, v]) => (v ? `${k}=${v}` : k)) : b.ssh ? [String(b.ssh)] : [];
  let agent = null;
  try { agent = sshList.length ? await openSession(api, sshList.map(x => parseSshSpec(x.replace(/=(\.{0,2}\/)/, (m, rel) => `=${path.resolve(p.dir, rel)}`)))) : null; }
  catch (e) { throw new UsageError(`service ${svc}: ${e.message}`); }
  const local = v => String(v).replace(/(^|,)(src|dest)=([^,]+)/, (m, pre, k, d) => `${pre}${k}=${path.resolve(p.dir, d)}`);
  const cacheFrom = (b.cache_from || []).map(local);
  const cacheTo = (b.cache_to || []).map(local);
  try {
    const color = chalk.cyan;
    out.write(`${color(`[${svc}]`)} building ${imageOf(p, svc, s)} (context ${fmt.size(tar.length)})\n`);
    const buildargs = Object.fromEntries(Object.entries(mapOrList(b.args)).map(([k, v]) => [k, v === null ? (p.varEnv[k] ?? null) : v]));
    let partial = '';
    await api.progress('POST', `/build${qs({
      t: [imageOf(p, svc, s), ...(b.tags || [])], [BUILD_FILE_PARAM]: buildFile, buildargs, target: b.target, nocache: noCache, pull,
      labels: Object.keys(mapOrList(b.labels)).length ? mapOrList(b.labels) : undefined, networkmode: b.network,
      platform: (b.platforms || [])[0] || s.platform,
      cachefrom: cacheFrom.length ? JSON.stringify(cacheFrom) : undefined, cacheto: cacheTo.length ? JSON.stringify(cacheTo) : undefined,
      sshsession: agent?.session,
    })}`, tar, msg => {
      if (!msg.stream) return;
      partial += msg.stream;
      const lines = partial.split('\n');
      partial = lines.pop();
      for (const l of lines) if (l.trim()) out.write(`${color(`[${svc}]`)} ${l}\n`);
    }, { 'Content-Type': 'application/x-tar' });
    if (partial.trim()) out.write(`${color(`[${svc}]`)} ${partial}\n`);
  } finally {
    agent?.close();
  }
}

async function imageId(api, ref) {
  try { return (await api.json('GET', `/images/${ref}/json`)).Id; } catch (e) { if (e instanceof EngineError && e.status === 404) return null; throw e; }
}

async function ensureImage(api, p, svc, s, { build, out, err }) {
  const ref = imageOf(p, svc, s);
  const policy = s.pull_policy || 'missing';
  if (s.build && (build || policy === 'build' || !(await imageId(api, ref)))) await buildService(api, p, svc, s, { out });
  else if (policy === 'always' || (!(await imageId(api, ref)) && policy !== 'never')) {
    if (s.build && policy === 'never') throw new UsageError(`image ${ref} for service ${svc} is missing`);
    out.write(`${chalk.cyan(`[${svc}]`)} pulling ${ref}\n`);
    await pullImage(api, ref, { err, platform: s.platform });
  }
  const id = await imageId(api, ref);
  if (id && s.platform) {
    const info = await api.json('GET', `/images/${ref}/json`);
    const want = s.platform.split('/')[1];
    if (info.Architecture && want && info.Architecture !== want && policy !== 'never') {
      out.write(`${chalk.cyan(`[${svc}]`)} pulling ${ref} for ${s.platform}\n`);
      await pullImage(api, ref, { err, platform: s.platform });
      return imageId(api, ref);
    }
  }
  if (!id) throw new UsageError(`image ${ref} for service ${svc} is missing and has no build section`);
  return id;
}

async function waitForCondition(api, p, dep, condition, timeoutMs = 300000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const list = await projectContainers(api, p.name, { service: dep });
    if (!list.length) throw new Error(`dependency ${dep} has no container`);
    const infos = await Promise.all(list.map(c => api.json('GET', `/containers/${c.Id}/json`)));
    if (condition === 'service_healthy') {
      const test = infos[0].Config.Healthcheck?.Test;
      if (!test || test[0] === 'NONE') throw new Error(`dependency ${dep} has no healthcheck, so "service_healthy" can never be met`);
      const dead = infos.find(i => !i.State.Running);
      if (dead) throw new Error(`dependency failed to start: ${dep} exited with code ${dead.State.ExitCode}; see: synz compose logs ${dep}`);
      const st = infos.map(i => i.State.Health?.Status || 'starting');
      if (st.includes('unhealthy')) throw new Error(`dependency failed to start: ${dep} is unhealthy; see: synz compose logs ${dep}`);
      if (st.every(x => x === 'healthy')) return;
    } else if (condition === 'service_completed_successfully') {
      const done = infos.filter(i => i.State.Status === 'exited');
      const bad = done.find(i => i.State.ExitCode !== 0);
      if (bad) throw new Error(`service ${dep} didn't complete successfully: exit ${bad.State.ExitCode}`);
      if (done.length === infos.length) return;
    } else return;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${dep} (${condition})`);
    await sleep(500);
  }
}

/* ── commands ─────────────────────────────────────────────────────────── */

const GLOBAL = {
  file: { short: 'f', type: 'list' }, 'project-name': { short: 'p', type: 'string' },
  profile: { type: 'list' }, 'env-file': { type: 'string' },
};

async function up(p, argv, ctx) {
  const { api, out, err } = ctx;
  const { opts: o, args } = parseArgs(argv, {
    detach: { short: 'd', type: 'bool' }, build: { type: 'bool' }, 'force-recreate': { type: 'bool' },
    'no-recreate': { type: 'bool' }, 'remove-orphans': { type: 'bool' }, 'no-start': { type: 'bool' },
    'abort-on-container-exit': { type: 'bool' }, timeout: { short: 't', type: 'string' }, wait: { type: 'bool' },
  });
  const names = order(p.services, args);
  const report = reporter(out);
  const selected = Object.fromEntries(names.map(n => [n, p.services[n]]));

  // orphans: containers of this project whose service is no longer in the file
  const existing = await projectContainers(api, p.name);
  for (const c of existing.filter(c => !p.services[c.Labels[L.service]])) {
    if (o['remove-orphans']) { await api.json('DELETE', `/containers/${c.Id}?force=1`); report('Container', cname(c), 'Removed'); }
    else err.write(chalk.yellow(`found orphan container ${cname(c)} (service ${c.Labels[L.service]} is no longer in the file); remove it with --remove-orphans\n`));
  }

  await ensureNetworks(api, p, selected, report);
  await ensureVolumes(api, p, selected, report);

  const images = {};
  for (const n of names) images[n] = await ensureImage(api, p, n, p.services[n], { build: o.build, out, err });

  const started = [];
  for (const n of names) {
    const s = p.services[n];
    for (const [dep, { condition }] of Object.entries(depsOf(s))) {
      if (condition !== 'service_started' && !o['no-start']) {
        out.write(chalk.dim(` … waiting for ${dep} (${condition.replace('service_', '')})\n`));
        await waitForCondition(api, p, dep, condition);
      }
    }
    const current = (await projectContainers(api, p.name, { service: n })).sort((a, b) => Number(a.Labels[L.number]) - Number(b.Labels[L.number]));
    const want = replicas(s);
    for (const c of current.filter(c => Number(c.Labels[L.number]) > want)) {
      await api.json('DELETE', `/containers/${c.Id}?force=1`);
      report('Container', cname(c), 'Removed');
    }
    for (let i = 1; i <= want; i++) {
      const body = containerBody(p, n, s, i, images[n]);
      const name = s.container_name && want === 1 ? s.container_name : `${p.name}-${n}-${i}`;
      const have = current.find(c => Number(c.Labels[L.number]) === i);
      let id = have?.Id;
      let status;
      if (have && !o['force-recreate'] && (o['no-recreate'] || have.Labels[L.hash] === body.Labels[L.hash])) {
        status = have.State === 'running' ? 'Running' : 'Started';
      } else {
        if (have) await api.json('DELETE', `/containers/${have.Id}?force=1`);
        id = (await api.json('POST', `/containers/create${qs({ name, platform: s.platform })}`, body)).Id;
        status = have ? 'Recreated' : 'Created';
      }
      if (!o['no-start'] && status !== 'Running') {
        await api.json('POST', `/containers/${id}/start`);
        if (status === 'Created' || status === 'Recreated') status = `${status}, started`;
      }
      report('Container', name, status);
      started.push({ id, name, service: n, fresh: status !== 'Running' });
    }
  }

  if (o.wait) {
    for (const n of names) if (p.services[n].healthcheck) await waitForCondition(api, p, n, 'service_healthy');
    out.write(chalk.green(' all services are up and healthy\n'));
  }
  if (o.detach || o['no-start'] || o.wait) return 0;

  // foreground: follow every container's output until they all stop; Ctrl-C stops the project
  out.write(chalk.dim('Attaching to ' + started.map(s => s.name).join(', ') + '   (Ctrl-C stops them)\n'));
  let stopping = false;
  const onSigint = async () => {
    if (stopping) { process.exit(130); }
    stopping = true;
    out.write(chalk.yellow('\nGracefully stopping… (press Ctrl-C again to force)\n'));
    await Promise.all(started.map(s => api.json('POST', `/containers/${s.id}/stop${qs({ t: o.timeout })}`).catch(() => {})));
  };
  process.on('SIGINT', onSigint);
  const width = Math.max(...started.map(s => s.name.length));
  let exitCode = 0;
  try {
    await Promise.all(started.map((s, i) => followLogs(api, s, { prefix: COLORS[i % COLORS.length](`${s.name.padEnd(width)} |`), tail: s.fresh ? 'all' : '0', follow: true, out })
      .then(async () => {
        const info = await api.json('GET', `/containers/${s.id}/json`).catch(() => null);
        if (info && !stopping) out.write(`${s.name} exited with code ${info.State.ExitCode}\n`);
        if (o['abort-on-container-exit'] && !stopping) { exitCode = info?.State.ExitCode || 0; await onSigint(); }
      })));
  } finally {
    process.removeListener('SIGINT', onSigint);
  }
  return exitCode;
}

// Streams one container's log with a prefix per line; resolves when the stream ends.
async function followLogs(api, c, { prefix, tail = 'all', follow = false, timestamps = false, out }) {
  const res = await api.stream('GET', `/containers/${c.id}/logs${qs({ stdout: 1, stderr: 1, follow, tail, timestamps })}`);
  const raw = (res.headers['content-type'] || '').includes('raw-stream');
  let partial = { out: '', err: '' };
  const write = (kind, d) => {
    partial[kind] += d.toString('utf8');
    const lines = partial[kind].split('\n');
    partial[kind] = lines.pop();
    for (const l of lines) (kind === 'err' ? process.stderr : out).write(`${prefix} ${l.replace(/\r$/, '')}\n`);
  };
  const feed = raw ? d => write('out', d) : demuxer(d => write('out', d), d => write('err', d));
  for await (const chunk of res) feed(chunk);
  for (const k of ['out', 'err']) if (partial[k]) (k === 'err' ? process.stderr : out).write(`${prefix} ${partial[k]}\n`);
}

async function down(p, argv, { api, out }) {
  const { opts: o } = parseArgs(argv, {
    volumes: { short: 'v', type: 'bool' }, rmi: { type: 'string' }, timeout: { short: 't', type: 'string' }, 'remove-orphans': { type: 'bool' },
  });
  const report = reporter(out);
  const list = await projectContainers(api, p.name);
  const images = new Set();
  await Promise.all(list.filter(c => c.State === 'running').map(c => api.json('POST', `/containers/${c.Id}/stop${qs({ t: o.timeout })}`).catch(() => {})));
  for (const c of list) {
    images.add(c.Image);
    await api.json('DELETE', `/containers/${c.Id}${qs({ force: true, v: o.volumes })}`);
    report('Container', cname(c), 'Removed');
  }
  const nets = await api.json('GET', `/networks${qs({ filters: { label: [`${L.project}=${p.name}`] } })}`);
  for (const n of nets) { await api.json('DELETE', `/networks/${n.Id}`).catch(() => {}); report('Network', n.Name, 'Removed'); }
  if (o.volumes) {
    const r = await api.json('GET', `/volumes${qs({ filters: { label: [`${L.project}=${p.name}`] } })}`);
    for (const v of r.Volumes || []) { await api.json('DELETE', `/volumes/${enc(v.Name)}`).catch(() => {}); report('Volume', v.Name, 'Removed'); }
  }
  if (o.rmi) {
    if (!['local', 'all'].includes(o.rmi)) throw new UsageError('--rmi takes local or all');
    for (const [svc, s] of Object.entries(p.services)) {
      if (o.rmi === 'local' && s.image) continue;
      const ref = imageOf(p, svc, s);
      try { await api.json('DELETE', `/images/${ref}`); report('Image', ref, 'Removed'); } catch (_) {}
    }
  }
  return 0;
}

async function psCmd(p, argv, { api, out }) {
  const { opts: o, args } = parseArgs(argv, { all: { short: 'a', type: 'bool' }, quiet: { short: 'q', type: 'bool' }, json: { type: 'bool' } });
  let list = await projectContainers(api, p.name, { all: o.all });
  if (args.length) list = list.filter(c => args.includes(c.Labels[L.service]));
  if (o.json) { out.write(JSON.stringify(list, null, 2) + '\n'); return 0; }
  if (o.quiet) { list.forEach(c => out.write(`${c.Id}\n`)); return 0; }
  fmt.table(['NAME', 'IMAGE', 'SERVICE', 'CREATED', 'STATUS', 'PORTS'],
    list.sort((a, b) => cname(a).localeCompare(cname(b))).map(c => [cname(c), c.Image, c.Labels[L.service], fmt.ago(c.Created), c.Status, fmt.ports(c.Ports)]), { out });
  return 0;
}

async function logsCmd(p, argv, { api, out }) {
  const { opts: o, args } = parseArgs(argv, {
    follow: { short: 'f', type: 'bool' }, tail: { short: 'n', type: 'string' }, timestamps: { short: 't', type: 'bool' }, 'no-prefix': { type: 'bool' },
  });
  let list = await projectContainers(api, p.name);
  if (args.length) list = list.filter(c => args.includes(c.Labels[L.service]));
  list.sort((a, b) => cname(a).localeCompare(cname(b)));
  const width = Math.max(0, ...list.map(c => cname(c).length));
  await Promise.all(list.map((c, i) => followLogs(api, { id: c.Id }, {
    prefix: o['no-prefix'] ? '' : COLORS[i % COLORS.length](`${cname(c).padEnd(width)} |`), tail: o.tail || 'all', follow: o.follow, timestamps: o.timestamps, out,
  })));
  return 0;
}

async function forEachContainer(p, argv, { api, out }, verb, fn) {
  const { opts: o, args } = parseArgs(argv, { timeout: { short: 't', type: 'string' }, force: { short: 'f', type: 'bool' }, stop: { short: 's', type: 'bool' }, volumes: { short: 'v', type: 'bool' } });
  let list = await projectContainers(api, p.name);
  if (args.length) list = list.filter(c => args.includes(c.Labels[L.service]));
  const report = reporter(out);
  for (const c of list) { await fn(c, o); report('Container', cname(c), verb); }
  return 0;
}

async function execCmd(p, argv, { api }) {
  const { opts: o, args } = parseArgs(argv, {
    'no-tty': { short: 'T', type: 'bool' }, index: { type: 'string', default: '1' }, env: { short: 'e', type: 'list' },
    workdir: { short: 'w', type: 'string' }, user: { short: 'u', type: 'string' }, detach: { short: 'd', type: 'bool' }, privileged: { type: 'bool' },
  }, { stopAtPositional: true });
  if (args.length < 2) throw new UsageError('compose exec takes SERVICE COMMAND…, e.g. synz compose exec db psql -U postgres');
  const [svc, ...cmd] = args;
  const c = (await projectContainers(api, p.name, { all: false, service: svc })).find(x => x.Labels[L.number] === String(o.index));
  if (!c) throw new UsageError(`service ${svc} is not running`);
  const tty = !o['no-tty'] && process.stdin.isTTY && process.stdout.isTTY;
  const { Id } = await api.json('POST', `/containers/${c.Id}/exec`, {
    Cmd: cmd, AttachStdin: !o.detach, AttachStdout: !o.detach, AttachStderr: !o.detach, Tty: tty, Env: o.env,
    ...(o.workdir ? { WorkingDir: o.workdir } : {}), ...(o.user ? { User: o.user } : {}), Privileged: o.privileged,
  });
  if (o.detach) { await api.json('POST', `/exec/${Id}/start`, { Detach: true }); return 0; }
  const conn = await api.hijack(`/exec/${Id}/start`, { Detach: false, Tty: tty });
  await pipeSession(conn, { stdin: true, resize: tty ? (h, w) => api.json('POST', `/exec/${Id}/resize${qs({ h, w })}`).catch(() => {}) : null });
  return (await api.json('GET', `/exec/${Id}/json`)).ExitCode ?? 0;
}

// The containers of the named services (all of the project's without names).
async function serviceContainers(api, p, services, { all = true } = {}) {
  for (const s of services) if (!p.services[s]) throw new UsageError(`no such service: ${s}`);
  let list = await projectContainers(api, p.name, { all });
  if (services.length) list = list.filter(c => services.includes(c.Labels[L.service]));
  return list.filter(c => c.Labels['tnc.compose.oneoff'] !== 'True').sort((a, b) => cname(a).localeCompare(cname(b)));
}

// compose run: a one-off container of a service, with its dependencies started first.
async function runCmd(p, argv, ctx) {
  const { api, out, err } = ctx;
  const { opts: o, args } = parseArgs(argv, {
    detach: { short: 'd', type: 'bool' }, rm: { type: 'bool' }, 'no-deps': { type: 'bool' }, 'no-TTY': { short: 'T', type: 'bool' },
    env: { short: 'e', type: 'list' }, entrypoint: { type: 'string' }, user: { short: 'u', type: 'string' }, workdir: { short: 'w', type: 'string' },
    publish: { short: 'p', type: 'list' }, 'service-ports': { type: 'bool' }, name: { type: 'string' }, build: { type: 'bool' },
    label: { short: 'l', type: 'list' }, volume: { short: 'v', type: 'list' },
  }, { stopAtPositional: true });
  if (!args.length) throw new UsageError('compose run takes SERVICE [COMMAND…], e.g. synz compose run --rm web npm test');
  const [svc, ...cmd] = args;
  const s = p.services[svc];
  if (!s) throw new UsageError(`no such service: ${svc}`);
  const deps = Object.keys(depsOf(s));
  if (deps.length && !o['no-deps']) await up(p, ['-d', ...deps], { ...ctx, out: { write: () => {}, isTTY: false } });
  const report = reporter(err);
  const one = { [svc]: s };
  await ensureNetworks(api, p, one, report);
  await ensureVolumes(api, p, one, report);
  const image = await ensureImage(api, p, svc, s, { build: o.build, out: err, err });
  const body = containerBody(p, svc, s, 1, image);
  const { parsePublish, resolveBind } = require('./commands');
  if (cmd.length) body.Cmd = cmd;
  if (o.entrypoint !== undefined) body.Entrypoint = o.entrypoint ? toList(o.entrypoint) : [''];
  if (o.user) body.User = o.user;
  if (o.workdir) body.WorkingDir = o.workdir;
  body.Env = [...(body.Env || []), ...o.env];
  const tty = !o['no-TTY'] && !o.detach && process.stdin.isTTY && process.stdout.isTTY;
  Object.assign(body, { Tty: tty, OpenStdin: !o.detach, AttachStdin: !o.detach, StdinOnce: !o.detach });
  body.HostConfig.PortBindings = o['service-ports'] ? body.HostConfig.PortBindings : parsePublish(o.publish);
  body.HostConfig.Binds = [...(body.HostConfig.Binds || []), ...o.volume.map(resolveBind)];
  body.HostConfig.AutoRemove = !!o.rm;
  body.HostConfig.RestartPolicy = { Name: 'no' };
  body.Labels = { ...body.Labels, 'tnc.compose.oneoff': 'True', ...Object.fromEntries(o.label.map(kv => [kv.split('=')[0], kv.split('=').slice(1).join('=')])) };
  delete body.Labels[L.number];
  delete body.Healthcheck;
  const name = o.name || `${p.name}-${svc}-run-${crypto.randomBytes(6).toString('hex')}`;
  const { Id } = await api.json('POST', `/containers/create${qs({ name, platform: s.platform })}`, body);
  if (o.detach) {
    await api.json('POST', `/containers/${Id}/start`);
    out.write(`${name}\n`);
    return 0;
  }
  const { attachAndWait } = require('./commands');
  const r = await attachAndWait(api, Id, { stdin: true, tty, startIt: true, err });
  return r.code;
}

async function killCmd(p, argv, { api, out }) {
  const { opts: o, args } = parseArgs(argv, { signal: { short: 's', type: 'string', default: 'SIGKILL' } });
  const report = reporter(out);
  for (const c of (await serviceContainers(api, p, args)).filter(c => c.State === 'running')) {
    await api.json('POST', `/containers/${c.Id}/kill${qs({ signal: o.signal })}`);
    report('Container', cname(c), 'Killed');
  }
  return 0;
}

async function pauseCmd(p, argv, { api, out }, pause) {
  const { args } = parseArgs(argv, {});
  const report = reporter(out);
  for (const c of await serviceContainers(api, p, args)) {
    if (pause ? c.State !== 'running' : c.State !== 'paused') continue;
    await api.json('POST', `/containers/${c.Id}/${pause ? 'pause' : 'unpause'}`);
    report('Container', cname(c), pause ? 'Paused' : 'Unpaused');
  }
  return 0;
}

async function topCmd(p, argv, { api, out }) {
  const { args } = parseArgs(argv, {});
  for (const c of (await serviceContainers(api, p, args)).filter(c => c.State === 'running')) {
    const t = await api.json('GET', `/containers/${c.Id}/top`);
    out.write(`${chalk.bold(cname(c))}\n`);
    fmt.table(t.Titles, t.Processes, { out });
    out.write('\n');
  }
  return 0;
}

async function portCmd(p, argv, { api, out }) {
  const { opts: o, args } = parseArgs(argv, { protocol: { type: 'string', default: 'tcp' }, index: { type: 'string', default: '1' } });
  if (args.length !== 2) throw new UsageError('compose port SERVICE PRIVATE_PORT, e.g. synz compose port web 80');
  const c = (await serviceContainers(api, p, [args[0]], { all: false })).find(x => x.Labels[L.number] === String(o.index));
  if (!c) throw new UsageError(`service ${args[0]} is not running`);
  const m = (c.Ports || []).find(x => String(x.PrivatePort) === String(args[1]) && (x.Type || 'tcp') === o.protocol && x.PublicPort);
  if (!m) throw new UsageError(`no port ${args[1]}/${o.protocol} published for ${cname(c)}`);
  out.write(`${m.IP && m.IP !== '::' ? m.IP : '0.0.0.0'}:${m.PublicPort}\n`);
  return 0;
}

async function imagesCmd(p, argv, { api, out }) {
  const { opts: o, args } = parseArgs(argv, { quiet: { short: 'q', type: 'bool' } });
  const rows = [];
  for (const c of await serviceContainers(api, p, args)) {
    const i = await api.json('GET', `/images/${enc(c.ImageID || c.Image)}/json`).catch(() => null);
    if (o.quiet) { if (i) out.write(`${i.Id}\n`); continue; }
    const [repo, tag] = c.Image.includes(':') && !c.Image.startsWith('sha256:') ? [c.Image.slice(0, c.Image.lastIndexOf(':')), c.Image.slice(c.Image.lastIndexOf(':') + 1)] : [c.Image, ''];
    rows.push([cname(c), repo, tag, i ? i.Id.replace(/^sha256:/, '').slice(0, 12) : '', i ? fmt.size(i.Size) : '']);
  }
  if (!o.quiet) fmt.table(['CONTAINER', 'REPOSITORY', 'TAG', 'IMAGE ID', 'SIZE'], rows, { out });
  return 0;
}

// compose ls: every project on this engine, from the labels of its containers.
async function lsCmd(argv, { api, out }) {
  const { opts: o } = parseArgs(argv, { all: { short: 'a', type: 'bool' }, quiet: { short: 'q', type: 'bool' }, json: { type: 'bool' } });
  const list = await api.json('GET', `/containers/json${qs({ all: true, filters: { label: [L.project] } })}`);
  const projects = new Map();
  for (const c of list) {
    const name = c.Labels[L.project];
    if (!projects.has(name)) projects.set(name, { Name: name, states: {}, files: new Set() });
    const e = projects.get(name);
    e.states[c.State] = (e.states[c.State] || 0) + 1;
    if (c.Labels[L.file]) e.files.add(c.Labels[L.file]);
  }
  let rows = [...projects.values()].map(e => ({
    Name: e.Name, Status: Object.entries(e.states).map(([k, v]) => `${k}(${v})`).join(', '), ConfigFiles: [...e.files].join(','),
    running: !!e.states.running,
  }));
  if (!o.all) rows = rows.filter(r => r.running);
  rows.sort((a, b) => a.Name.localeCompare(b.Name));
  if (o.quiet) { rows.forEach(r => out.write(`${r.Name}\n`)); return 0; }
  if (o.json) { out.write(JSON.stringify(rows.map(({ running, ...r }) => r), null, 2) + '\n'); return 0; }
  fmt.table(['NAME', 'STATUS', 'CONFIG FILES'], rows.map(r => [r.Name, r.Status, r.ConfigFiles]), { out });
  return 0;
}

async function waitCmd(p, argv, { api, out }) {
  const { args } = parseArgs(argv, { 'down-project': { type: 'bool' } });
  if (!args.length) throw new UsageError('compose wait SERVICE…');
  let worst = 0;
  for (const c of await serviceContainers(api, p, args)) {
    const res = await api.stream('POST', `/containers/${c.Id}/wait`);
    let text = '';
    for await (const chunk of res) text += chunk.toString('utf8');
    const code = JSON.parse(text.trim().split('\n').pop() || '{}').StatusCode ?? 0;
    out.write(`${code}\n`);
    worst = worst || code;
  }
  return worst;
}

async function pushCmd(p, argv, ctx) {
  const { opts: o, args } = parseArgs(argv, { 'ignore-push-failures': { type: 'bool' }, quiet: { short: 'q', type: 'bool' } });
  const { COMMANDS } = require('./commands');
  for (const n of order(p.services, args)) {
    const s = p.services[n];
    if (!s.image) continue;      // only services with a name of their own can be pushed
    ctx.out.write(`${chalk.cyan(`[${n}]`)} pushing ${s.image}\n`);
    try {
      await COMMANDS.push([s.image, ...(o.quiet ? ['-q'] : [])], ctx);
    } catch (e) {
      if (!o['ignore-push-failures']) throw e;
      ctx.err.write(chalk.yellow(`[${n}] ${e.message}\n`));
    }
  }
  return 0;
}

async function eventsCmd(p, argv, { api, out }) {
  const { opts: o, args } = parseArgs(argv, { json: { type: 'bool' } });
  const label = [`${L.project}=${p.name}`];
  const res = await api.stream('GET', `/events${qs({ filters: { type: ['container'], label } })}`);
  let buf = '';
  const show = line => {
    if (!line.trim()) return;
    let ev;
    try { ev = JSON.parse(line); } catch (_) { return; }
    const a = ev.Actor?.Attributes || {};
    if (args.length && !args.includes(a[L.service])) return;
    if (o.json) { out.write(JSON.stringify({ time: new Date(ev.time * 1000).toISOString(), type: ev.Type, action: ev.Action, id: ev.Actor?.ID, service: a[L.service], attributes: { name: a.name, image: a.image } }) + '\n'); return; }
    out.write(`${new Date((ev.timeNano ? ev.timeNano / 1e6 : ev.time * 1000)).toISOString()} container ${ev.Action} ${ev.Actor?.ID || ''} (image=${a.image || ''}, name=${a.name || ''}, service=${a[L.service] || ''})\n`);
  };
  for await (const c of res) {
    buf += c.toString('utf8');
    let i;
    while ((i = buf.indexOf('\n')) !== -1) { show(buf.slice(0, i)); buf = buf.slice(i + 1); }
  }
  return 0;
}

// compose cp SERVICE:PATH DEST | SRC SERVICE:PATH → cp with the service's container.
async function cpCmd(p, argv, ctx) {
  const { opts: o, args } = parseArgs(argv, { index: { type: 'string', default: '1' }, archive: { short: 'a', type: 'bool' }, 'follow-link': { short: 'L', type: 'bool' } });
  if (args.length !== 2) throw new UsageError('compose cp SERVICE:PATH DEST, or SRC SERVICE:PATH');
  const resolved = [];
  for (const a of args) {
    const m = /^[A-Za-z]:[\\/]/.test(a) ? null : /^([A-Za-z0-9][A-Za-z0-9_.-]*):(.*)$/.exec(a);   // C:\… is a Windows path
    if (m && p.services[m[1]]) {
      const c = (await serviceContainers(ctx.api, p, [m[1]])).find(x => x.Labels[L.number] === String(o.index));
      if (!c) throw new UsageError(`service ${m[1]} has no container ${o.index}`);
      resolved.push(`${cname(c)}:${m[2]}`);
    } else resolved.push(a);
  }
  const { COMMANDS } = require('./commands');
  return COMMANDS.cp([...(o.archive ? ['-a'] : []), ...(o['follow-link'] ? ['-L'] : []), ...resolved], ctx);
}

// compose scale web=3 worker=2: up -d for those services with the new replica counts.
async function scaleCmd(p, argv, ctx) {
  const { opts: o, args } = parseArgs(argv, { 'no-deps': { type: 'bool' } });
  if (!args.length) throw new UsageError('compose scale SERVICE=N…');
  const names = [];
  for (const a of args) {
    const m = /^([^=]+)=(\d+)$/.exec(a);
    if (!m || !p.services[m[1]]) throw new UsageError(`expected SERVICE=N for a service of this app: ${a}`);
    p.services[m[1]] = { ...p.services[m[1]], scale: Number(m[2]), deploy: { ...(p.services[m[1]].deploy || {}), replicas: Number(m[2]) } };
    names.push(m[1]);
  }
  return up(p, ['-d', '--no-recreate', ...names], ctx);
}

/*
  compose watch: the services' develop.watch rules, applied while it runs.
    action: sync          changed files are copied into the container (target)
    action: sync+restart  copied, then the container restarts
    action: rebuild       the image is rebuilt and the service recreated
  path is relative to the compose file; ignore takes path prefixes / globs.
*/
async function watchCmd(p, argv, ctx) {
  const { api: a, out, err } = ctx;
  const { opts: o, args } = parseArgs(argv, { 'no-up': { type: 'bool' } });
  const rules = [];
  for (const n of order(p.services, args)) {
    for (const r of p.services[n].develop?.watch || []) {
      if (!['sync', 'rebuild', 'sync+restart', 'restart'].includes(r.action)) throw new UsageError(`service ${n}: watch action must be sync, sync+restart, restart or rebuild`);
      if (r.action.startsWith('sync') && !r.target) throw new UsageError(`service ${n}: watch action ${r.action} needs a target`);
      rules.push({ service: n, action: r.action, path: path.resolve(p.dir, r.path || '.'), target: r.target, ignore: [].concat(r.ignore || []) });
    }
  }
  if (!rules.length) throw new UsageError('no service has develop.watch rules (see: develop: { watch: [{ action: sync, path: ./src, target: /app/src }] })');
  if (!o['no-up']) await up(p, ['-d', ...new Set(rules.map(r => r.service))], ctx);

  const { COMMANDS } = require('./commands');
  const containerOf = async svc => (await serviceContainers(a, p, [svc], { all: false }))[0];
  const ignored = (rule, rel) => rel.split(path.sep).includes('.git') || rule.ignore.some(g => {
    const re = new RegExp('^' + g.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*\*/g, '\u0000').replace(/\*/g, '[^/]*').replace(/\u0000/g, '.*').replace(/\?/g, '.') + '(/|$)');
    return re.test(rel.split(path.sep).join('/'));
  });
  const pending = new Map();      // rule index → Set of relative paths
  let timer = null;
  let busy = Promise.resolve();
  const flush = () => {
    const batch = [...pending.entries()];
    pending.clear();
    busy = busy.then(async () => {
      for (const [i, files] of batch) {
        const rule = rules[i];
        const tag = chalk.cyan(`[${rule.service}]`);
        try {
          if (rule.action === 'rebuild') {
            out.write(`${tag} rebuilding (${files.size} change${files.size === 1 ? '' : 's'})\n`);
            await buildService(a, p, rule.service, p.services[rule.service], { out });
            await up(p, ['-d', '--no-deps', rule.service], { ...ctx, out: { write: () => {}, isTTY: false } });
            out.write(`${tag} recreated\n`);
            continue;
          }
          const c = await containerOf(rule.service);
          if (!c) { err.write(`${tag} not running; skipped ${files.size} change(s)\n`); continue; }
          if (rule.action.startsWith('sync')) {
            for (const rel of files) {
              const src = path.join(rule.path, rel);
              const dest = path.posix.join(rule.target, rel.split(path.sep).join('/'));
              if (fs.existsSync(src)) {
                if (fs.statSync(src).isDirectory()) continue;
                await a.json('POST', `/containers/${c.Id}/exec`, { Cmd: ['mkdir', '-p', path.posix.dirname(dest)] })
                  .then(e => a.json('POST', `/exec/${e.Id}/start`, { Detach: true }));
                await COMMANDS.cp([src, `${cname(c)}:${dest}`], { ...ctx, out: { write: () => {} } });
              } else {
                const e = await a.json('POST', `/containers/${c.Id}/exec`, { Cmd: ['rm', '-rf', dest] });
                await a.json('POST', `/exec/${e.Id}/start`, { Detach: true });
              }
            }
            out.write(`${tag} synced ${files.size} file${files.size === 1 ? '' : 's'} to ${rule.target}\n`);
          }
          if (rule.action.endsWith('restart')) {
            await a.json('POST', `/containers/${c.Id}/restart`);
            out.write(`${tag} restarted\n`);
          }
        } catch (e) {
          err.write(`${tag} ${chalk.red(e.message)}\n`);
        }
      }
    });
  };
  const watchers = rules.map((rule, i) => {
    if (!fs.existsSync(rule.path)) throw new UsageError(`service ${rule.service}: watch path ${rule.path} does not exist`);
    const isDir = fs.statSync(rule.path).isDirectory();
    const base = isDir ? rule.path : path.dirname(rule.path);
    return fs.watch(base, { recursive: isDir }, (_type, name) => {
      if (!name) return;
      const rel = isDir ? String(name) : path.basename(rule.path);
      if (!isDir && String(name) !== path.basename(rule.path)) return;
      if (ignored(rule, rel)) return;
      if (!pending.has(i)) pending.set(i, new Set());
      pending.get(i).add(rel);
      clearTimeout(timer);
      timer = setTimeout(flush, 300);
    });
  });
  out.write(chalk.dim(`watching ${rules.length} path${rules.length === 1 ? '' : 's'} (${[...new Set(rules.map(r => r.service))].join(', ')})   Ctrl-C stops\n`));
  await new Promise(resolve => process.once('SIGINT', resolve));
  watchers.forEach(w => w.close());
  await busy;
  return 0;
}

const HELP = `Usage: synz compose [-f FILE] [-p NAME] [--profile P] COMMAND

Commands:
  up [-d] [--build] [--wait] [services…]   Create and start the app (foreground unless -d)
  down [-v] [--rmi local|all]              Stop and remove containers and networks (-v: volumes too)
  ps [-a] [-q]                             List the app's containers
  logs [-f] [--tail N] [services…]         Show output, one color per container
  exec [-T] SERVICE CMD…                   Run a command in a running service
  build [--no-cache] [services…]           Build the services that have "build:"
  pull [services…]                         Pull service images
  start | stop | restart [services…]
  rm [-f] [-s] [-v] [services…]            Remove stopped containers
  config                                   Print the resolved file
  run [--rm] [-d] [-e K=V] [--no-deps] [--service-ports] SERVICE [CMD…]
                                           A one-off container of a service (dependencies start first)
  create [services…]                       Create the containers without starting them
  kill [-s SIGNAL] | pause | unpause [services…]
  top [services…]                          Processes of the running services
  port SERVICE PRIVATE_PORT                The published address of a port
  images [services…]                       Images the app's containers use
  ls [-a]                                  Every compose app on this engine
  wait SERVICE…                            Block until those services stop; print exit codes
  push [services…]                         Push the services' images
  events [services…]                       Stream container events of the app
  cp SERVICE:PATH DEST | SRC SERVICE:PATH  Copy files to or from a service
  scale SERVICE=N…                         Change the number of containers of services
  watch [services…]                        Apply develop.watch rules (sync, sync+restart, rebuild) while it runs
`;

async function compose(argv, ctx) {
  const { opts: g, args } = parseArgs(argv, GLOBAL, { stopAtPositional: true });
  const [sub, ...rest] = args;
  if (!sub || sub === 'help' || rest.includes('--help')) { ctx.out.write(HELP); return sub ? 0 : 2; }
  if (sub === 'ls') return lsCmd(rest, ctx);      // every project: no compose file needed
  const p = loadProject({ files: g.file, projectName: g['project-name'], profiles: g.profile, envFile: g['env-file'] });
  const { api } = ctx;
  switch (sub) {
    case 'run': return runCmd(p, rest, ctx);
    case 'create': return up(p, ['--no-start', ...rest], ctx);
    case 'kill': return killCmd(p, rest, ctx);
    case 'pause': return pauseCmd(p, rest, ctx, true);
    case 'unpause': return pauseCmd(p, rest, ctx, false);
    case 'top': return topCmd(p, rest, ctx);
    case 'port': return portCmd(p, rest, ctx);
    case 'images': return imagesCmd(p, rest, ctx);
    case 'wait': return waitCmd(p, rest, ctx);
    case 'push': return pushCmd(p, rest, ctx);
    case 'events': return eventsCmd(p, rest, ctx);
    case 'cp': return cpCmd(p, rest, ctx);
    case 'scale': return scaleCmd(p, rest, ctx);
    case 'watch': return watchCmd(p, rest, ctx);
    case 'up': return up(p, rest, ctx);
    case 'down': return down(p, rest, ctx);
    case 'ps': return psCmd(p, rest, ctx);
    case 'logs': return logsCmd(p, rest, ctx);
    case 'exec': return execCmd(p, rest, ctx);
    case 'config': ctx.out.write(yaml.dump({ name: p.name, ...p.doc, services: p.services }, { lineWidth: -1 })); return 0;
    case 'build': {
      const { opts: o, args: only } = parseArgs(rest, { 'no-cache': { type: 'bool' }, pull: { type: 'bool' } });
      for (const n of order(p.services, only)) if (p.services[n].build) await buildService(api, p, n, p.services[n], { out: ctx.out, noCache: o['no-cache'], pull: o.pull });
      return 0;
    }
    case 'pull': {
      const { args: only } = parseArgs(rest, { quiet: { short: 'q', type: 'bool' } });
      for (const n of order(p.services, only)) {
        const s = p.services[n];
        if (!s.image) continue;
        ctx.out.write(`${chalk.cyan(`[${n}]`)} pulling ${s.image}\n`);
        await pullImage(api, s.image, { err: ctx.err });
      }
      return 0;
    }
    case 'start': return forEachContainer(p, rest, ctx, 'Started', c => api.json('POST', `/containers/${c.Id}/start`));
    case 'stop': return forEachContainer(p, rest, ctx, 'Stopped', (c, o) => api.json('POST', `/containers/${c.Id}/stop${qs({ t: o.timeout })}`));
    case 'restart': return forEachContainer(p, rest, ctx, 'Restarted', (c, o) => api.json('POST', `/containers/${c.Id}/restart${qs({ t: o.timeout })}`));
    case 'rm': return forEachContainer(p, rest, ctx, 'Removed', async (c, o) => {
      if (c.State === 'running' && !o.stop) throw new UsageError(`${cname(c)} is running; stop it first or pass -s`);
      await api.json('DELETE', `/containers/${c.Id}${qs({ force: true, v: o.volumes })}`);
    });
    default: throw new UsageError(`unknown compose command "${sub}"`);
  }
}

module.exports = { compose, loadProject, containerBody, order, L, FILES, projectNetworks, ensureNetworks, mergeService, mergeDocs };
