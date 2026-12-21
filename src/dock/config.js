/*
  src/dock/config.js — synz dock settings, kept in ~/.synz/dock/config.json.

  Linux VM (applies when the VM next boots):
    cpus       CPUs the MicroVM may use      (default: half of this machine's, at least 2)
    memoryMB   memory ceiling of the MicroVM (default: half of this machine's, at most 4096)
    diskGB     maximum size of the data disk (used when the disk is created)
    shares     extra Mac folders containers may bind-mount, besides $HOME, /tmp,
               /private/var/folders and /Volumes
    publishAddress  where -p HOST:CONTAINER listens when it names no address
               (default 127.0.0.1: this machine only; 0.0.0.0 opens it to the network)

  Network (applies when the daemon next starts; registries at once):
    proxy                { http, https, noProxy } for pulls, pushes and logins,
                         also handed to builds and containers (proxy.containers: false stops that)
    caCerts              extra PEM files trusted for registry TLS (company CAs)
    registryMirrors      mirrors tried first for images from the public default registry
    insecureRegistries   host[:port] entries spoken to over plain HTTP

  Security (Linux as root; applies to containers created after the daemon next starts):
    usernsRemap          "" (off), "default" (ids of the user tnc-remap, added to /etc/subuid
                         when missing) or "user[:group]": each container's root is that
                         unprivileged range on the host (runtime/userns.js)

    trustPolicy          [{ scope: "ghcr.io/me/*", key: "/path/key.pub" }]: pulls from a
                         matching repository need a signature by that key (image/sign.js)

  Desktop:
    credentialStore      "auto" (system keychain when there is one) or "file" (auth.json only)

  macOS backs only the guest pages that are touched, so a higher memory
  ceiling costs nothing until containers use it. Environment variables
  (TNC_DOCK_VM_CPUS, TNC_DOCK_VM_MEMORY_MB, TNC_DOCK_PUBLISH_ADDRESS, TNC_DOCK_INSECURE_REGISTRIES)
  win over the file.
*/

'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');

/*
  Linux (default home): /etc/synz/config.json. The engine runs as root, while
  `synz config` and the dashboard may run as any user in the synz-dock group;
  one system file means they all see what the engine uses (writing needs sudo).
*/
const LINUX_SYSTEM_CONFIG = '/etc/synz/config.json';

function configFile() {
  const customHome = process.env.SYNZ_ENGINE_HOME || process.env.SYNZ_DOCK_HOME || process.env.TNC_DOCK_HOME;
  if (process.platform === 'linux' && !customHome && !require('./paths').rootlessMode()) return LINUX_SYSTEM_CONFIG;
  return path.join(customHome || path.join(os.homedir(), '.synz', 'engine'), 'config.json');
}

// Where settings were kept before (root's engine home), read until the system file exists.
function legacyConfigFile() {
  const customHome = process.env.SYNZ_ENGINE_HOME || process.env.SYNZ_DOCK_HOME || process.env.TNC_DOCK_HOME;
  return process.platform === 'linux' && !customHome && !require('./paths').rootlessMode() ? path.join(os.homedir(), '.synz', 'engine', 'config.json') : null;
}

// The file is read on every registry request: keep the parsed copy until it changes.
let cache = { file: null, mtimeMs: -1, value: {} };

function readConfig() {
  let file = configFile();
  const legacy = legacyConfigFile();
  if (legacy && !fs.existsSync(file) && fs.existsSync(legacy)) file = legacy;
  try {
    const st = fs.statSync(file);
    if (cache.file === file && cache.mtimeMs === st.mtimeMs) return structuredClone(cache.value);
    const value = JSON.parse(fs.readFileSync(file, 'utf8')) || {};
    cache = { file, mtimeMs: st.mtimeMs, value };
    return structuredClone(value);
  } catch (_) {
    return {};
  }
}

function writeConfig(cfg) {
  const file = configFile();
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: file === LINUX_SYSTEM_CONFIG ? 0o755 : 0o700 });
    const tmp = `${file}.${process.pid}.tmp`;
    // proxy URLs may carry a password: readable by its owner only; the Linux system file
    // also by the tnc-dock group (the users of the engine), 0640 root:tnc-dock
    fs.writeFileSync(tmp, JSON.stringify(cfg, null, 2) + '\n', { mode: 0o600 });
    if (file === LINUX_SYSTEM_CONFIG) {
      const grp = process.env.SYNZ_SOCKET_GROUP || process.env.SYNZ_DOCK_SOCKET_GROUP || process.env.TNC_DOCK_SOCKET_GROUP || 'synz';
      const line = fs.readFileSync('/etc/group', 'utf8').split('\n').find(l => l.split(':')[0] === grp);
      if (line) { fs.chownSync(tmp, 0, Number(line.split(':')[2])); fs.chmodSync(tmp, 0o640); }
    }
    fs.renameSync(tmp, file);
  } catch (err) {
    if (err.code === 'EACCES' || err.code === 'EPERM') {
      const e = new Error(`cannot write ${file}: synz settings on Linux are system-wide, change them with sudo (sudo synz config …)`);
      e.statusCode = 403;
      throw e;
    }
    throw err;
  }
  cache = { file: null, mtimeMs: -1, value: {} };
}

function defaults() {
  const cores = os.cpus().length || 2;
  return {
    cpus: Math.max(2, Math.floor(cores / 2)),
    memoryMB: Math.min(4096, Math.floor(os.totalmem() / 1024 / 1024 / 2)),
    diskGB: 64,
    shares: [],
    publishAddress: '127.0.0.1',
    proxy: {},
    caCerts: [],
    registryMirrors: [],
    insecureRegistries: [],
    credentialStore: 'auto',
    credentialHelpers: {},
  };
}

// What dock runs with: environment, then config.json, then defaults.
function effective() {
  const cfg = { ...defaults(), ...readConfig() };
  const cpus = process.env.SYNZ_VM_CPUS || process.env.SYNZ_DOCK_VM_CPUS || process.env.TNC_DOCK_VM_CPUS;
  const mem = process.env.SYNZ_VM_MEMORY_MB || process.env.SYNZ_DOCK_VM_MEMORY_MB || process.env.TNC_DOCK_VM_MEMORY_MB;
  const pub = process.env.SYNZ_PUBLISH_ADDRESS || process.env.SYNZ_DOCK_PUBLISH_ADDRESS || process.env.TNC_DOCK_PUBLISH_ADDRESS;
  const insec = process.env.SYNZ_INSECURE_REGISTRIES || process.env.SYNZ_DOCK_INSECURE_REGISTRIES || process.env.TNC_DOCK_INSECURE_REGISTRIES;
  if (Number(cpus)) cfg.cpus = Number(cpus);
  if (Number(mem)) cfg.memoryMB = Number(mem);
  cfg.shares = (cfg.shares || []).map(s => path.resolve(s));
  if (pub) cfg.publishAddress = pub;
  cfg.proxy = cfg.proxy && typeof cfg.proxy === 'object' ? cfg.proxy : {};
  cfg.caCerts = (cfg.caCerts || []).map(s => path.resolve(s));
  const envInsecure = (insec || '').split(',').map(s => s.trim()).filter(Boolean);
  cfg.insecureRegistries = [...new Set([...(cfg.insecureRegistries || []), ...envInsecure].map(s => s.toLowerCase()))];
  cfg.registryMirrors = (cfg.registryMirrors || []).filter(Boolean);
  return cfg;
}

/*
  Settings the daemon process itself must start with: Node reads proxy and
  CA variables only at startup. Returns the variables to set (possibly {}).
*/
function daemonEnv(cfg = effective()) {
  const env = {};
  const p = cfg.proxy || {};
  if (p.http) env.HTTP_PROXY = env.http_proxy = p.http;
  if (p.https) env.HTTPS_PROXY = env.https_proxy = p.https;
  if (p.http || p.https) {
    env.NODE_USE_ENV_PROXY = '1';
    env.NO_PROXY = env.no_proxy = [p.noProxy, 'localhost', '127.0.0.1', '::1'].filter(Boolean).join(',');
  }
  const certs = (cfg.caCerts || []).filter(f => fs.existsSync(f));
  if (certs.length === 1) env.NODE_EXTRA_CA_CERTS = certs[0];
  else if (certs.length > 1) {
    // Node takes one file: join them into one under the dock home.
    const joined = path.join(path.dirname(configFile()), 'ca-certs.pem');
    fs.writeFileSync(joined, certs.map(f => fs.readFileSync(f, 'utf8').trim()).join('\n') + '\n');
    env.NODE_EXTRA_CA_CERTS = joined;
  }
  return env;
}

// Node honours NODE_USE_ENV_PROXY from 22.21 (22.x) and 24.5 on.
function nodeHasEnvProxy(version = process.versions.node) {
  const [maj, min] = version.split('.').map(Number);
  return maj > 24 || (maj === 24 && min >= 5) || (maj === 22 && min >= 21);
}

/*
  Proxy variables for builds and containers. A proxy on this machine's
  loopback is unreachable from containers: it is rewritten to the host alias.
*/
function containerProxyEnv(cfg = effective(), hostAlias) {
  const p = cfg.proxy || {};
  if (p.containers === false || !(p.http || p.https)) return {};
  const fix = u => (u && hostAlias ? u.replace(/\/\/(localhost|127\.0\.0\.1|\[::1\])(?=[:/]|$)/, `//${hostAlias}`) : u);
  const env = {};
  if (p.http) env.HTTP_PROXY = env.http_proxy = fix(p.http);
  if (p.https) env.HTTPS_PROXY = env.https_proxy = fix(p.https);
  if (p.noProxy) env.NO_PROXY = env.no_proxy = p.noProxy;
  return env;
}

/*
  Checks a settings change from the dashboard and merges it into cfg (the
  file's content). Fields set to null go back to their default. Throws with
  a message naming the bad field.
*/
function applyPatch(cfg, patch = {}) {
  const out = structuredClone(cfg || {});
  const bad = (k, why) => { const e = new Error(`${k}: ${why}`); e.statusCode = 400; throw e; };
  const list = (k, v, test, why) => {
    if (!Array.isArray(v)) bad(k, 'must be a list');
    const items = [...new Set(v.map(x => String(x).trim()).filter(Boolean))];
    for (const x of items) if (!test(x)) bad(k, `${x}: ${why}`);
    return items;
  };
  const num = (k, v, min, max) => {
    const n = Number(v);
    if (!Number.isInteger(n) || n < min || n > max) bad(k, `must be a whole number from ${min} to ${max}`);
    return n;
  };
  for (const [k, v] of Object.entries(patch)) {
    if (v === null) { delete out[k]; continue; }
    switch (k) {
      case 'cpus': out.cpus = num(k, v, 1, Math.max(1, os.cpus().length)); break;
      case 'memoryMB': out.memoryMB = num(k, v, 512, Math.floor(os.totalmem() / 1024 / 1024)); break;
      case 'diskGB': out.diskGB = num(k, v, 8, 4096); break;
      case 'shares':
        out.shares = list(k, v, x => path.isAbsolute(x) && fs.existsSync(x) && fs.statSync(x).isDirectory(), 'not an existing folder (absolute path)');
        break;
      case 'proxy': {
        if (typeof v !== 'object' || Array.isArray(v)) bad(k, 'must be an object');
        const p = {};
        for (const key of ['http', 'https']) {
          if (v[key]) { if (!/^https?:\/\/\S+$/.test(v[key])) bad(`proxy.${key}`, 'must be a URL like http://proxy.corp:3128'); p[key] = v[key]; }
        }
        if (v.noProxy) p.noProxy = String(v.noProxy).replace(/\s+/g, '');
        if (v.containers === false) p.containers = false;
        out.proxy = p;
        break;
      }
      case 'caCerts':
        out.caCerts = list(k, v, x => path.isAbsolute(x) && fs.existsSync(x) && /-----BEGIN CERTIFICATE-----/.test(fs.readFileSync(x, 'utf8')), 'not a PEM certificate file (absolute path)');
        break;
      case 'registryMirrors': out.registryMirrors = list(k, v, x => /^https?:\/\/[^\s/]+\/?$/.test(x), 'must be a URL like https://mirror.gcr.io').map(x => x.replace(/\/+$/, '')); break;
      case 'insecureRegistries': out.insecureRegistries = list(k, v, x => /^[a-z0-9.-]+(:\d+)?$|^\[[0-9a-f:]+\](:\d+)?$/i.test(x), 'must be host or host:port').map(x => x.toLowerCase()); break;
      case 'credentialStore': if (!['auto', 'file'].includes(v)) bad(k, 'must be auto or file'); out.credentialStore = v; break;
      case 'usernsRemap': {
        const r = String(v).trim();
        if (r && r !== 'default' && !/^[a-z_][a-z0-9_-]*(:[a-z_][a-z0-9_-]*)?$/i.test(r)) bad(k, 'must be default, a user name, or user:group');
        if (r) out.usernsRemap = r; else delete out.usernsRemap;
        break;
      }
      case 'trustPolicy': {
        if (!Array.isArray(v)) bad(k, 'must be a list of { scope, key }');
        out.trustPolicy = v.map(r => {
          if (!r || !/^[a-z0-9.*:/_-]+$/i.test(String(r.scope || ''))) bad(k, `${r?.scope}: scope must look like ghcr.io/me/* or *`);
          if (!path.isAbsolute(String(r.key || '')) || !fs.existsSync(r.key) || !/PUBLIC KEY/.test(fs.readFileSync(r.key, 'utf8'))) bad(k, `${r.key}: not a PEM public key file (absolute path)`);
          return { scope: String(r.scope), key: String(r.key) };
        });
        break;
      }
      case 'publishAddress': if (!require('net').isIP(String(v))) bad(k, 'must be an IP address (127.0.0.1, 0.0.0.0 …)'); out.publishAddress = String(v); break;
      case 'credentialHelpers': {
        if (typeof v !== 'object' || Array.isArray(v)) bad(k, 'must be an object of registry host → helper name');
        const h = {};
        for (const [host, name] of Object.entries(v)) {
          if (!/^[a-z0-9.-]+(:\d+)?$/i.test(host)) bad(k, `${host}: must be a registry host`);
          if (!/^[A-Za-z0-9._-]+$/.test(String(name))) bad(k, `${name}: must be a helper name like ecr-login`);
          h[host.toLowerCase()] = String(name);
        }
        out.credentialHelpers = h;
        break;
      }
      default: bad(k, 'unknown setting');
    }
  }
  return out;
}

module.exports = { readConfig, writeConfig, defaults, effective, configFile, LINUX_SYSTEM_CONFIG, daemonEnv, nodeHasEnvProxy, containerProxyEnv, applyPatch };
