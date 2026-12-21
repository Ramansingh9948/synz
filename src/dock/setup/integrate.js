/*
  src/dock/setup/integrate.js — Make tools built for other engines use dock.

    synz dock use        engine CLI context "synz" (the CLI, its compose
                             plugin and VS Code Dev Containers follow it) + the
                             testcontainers host property in ~/.testcontainers.properties
    synz dock use --off  back to the CLI's previous context; the
                             testcontainers line is removed again
    synz dock use --system  also links the standard socket path to dock (macOS,
                             asks for your password once): for SDKs and tools that
                             ignore contexts and open that path directly
    synz dock env        the engine-host variable, for SDKs that read only that

  `dock use` also repairs CLI plugin links (compose, buildx) left pointing into an
  engine that was removed, when the same plugin is installed elsewhere.

  Containers get the engine at the standard socket path when they bind-mount
  it, so testcontainers' Ryuk, Traefik, Portainer and CI runners work unchanged.
  Third-party names (CLI binary, flags, variable, property) come from api/wire.js.
*/

'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const { ENGINE_CLI, ENGINE_SOCKET, CONTEXT_ENDPOINT_FLAG, ENGINE_HOST_VAR, TESTCONTAINERS_HOST_KEY, LEGACY_PREVIOUS_CONTEXT_FILE } = require('../api/wire');

const CONTEXT = 'synz';
const TC_FILE = path.join(os.homedir(), '.testcontainers.properties');
const TC_MARK = '# added by synz dock use';
const TC_KEY = new RegExp(`^\\s*${TESTCONTAINERS_HOST_KEY.replace(/\./g, '\\.')}\\s*=`);

function engineHost(socket) {
  return process.platform === 'win32' ? `npipe:${socket.replace(/\\/g, '/')}` : `unix://${socket}`;
}

function hasEngineCli() {
  const r = spawnSync(ENGINE_CLI, ['--version'], { encoding: 'utf8' });
  return r.status === 0;
}

function engineCli(args) {
  const r = spawnSync(ENGINE_CLI, args, { encoding: 'utf8' });
  return { ok: r.status === 0, out: `${r.stdout || ''}${r.stderr || ''}`.trim() };
}

function setTestcontainers(host, on) {
  let lines = fs.existsSync(TC_FILE) ? fs.readFileSync(TC_FILE, 'utf8').split('\n') : [];
  const i = lines.indexOf(TC_MARK);
  if (i !== -1) lines.splice(i, 2);                         // our marker + the host line after it
  if (on) {
    if (lines.some(l => TC_KEY.test(l))) return `kept (it already sets ${TESTCONTAINERS_HOST_KEY})`;
    while (lines.length && !lines[lines.length - 1].trim()) lines.pop();
    lines.push(TC_MARK, `${TESTCONTAINERS_HOST_KEY}=${host}`, '');
  }
  const text = lines.join('\n').replace(/\n{3,}/g, '\n\n');
  if (!text.trim()) { if (fs.existsSync(TC_FILE)) fs.rmSync(TC_FILE); return 'removed'; }
  fs.writeFileSync(TC_FILE, text);
  return on ? 'set' : 'restored';
}

// False when a context's unix socket file is gone (its engine was removed). Other endpoints count as alive.
function contextAlive(name) {
  const r = engineCli(['context', 'inspect', name]);
  if (!r.ok) return false;
  try {
    const [ctx] = JSON.parse(r.out);
    const host = Object.values(ctx.Endpoints || {}).map(e => e && e.Host).find(Boolean) || '';
    return !host.startsWith('unix://') || fs.existsSync(host.slice('unix://'.length));
  } catch (_) {
    return true;
  }
}

// The context that was active before `dock use`, restored by `dock use --off`.
const HOME = process.env.SYNZ_ENGINE_HOME || process.env.SYNZ_DOCK_HOME || process.env.TNC_DOCK_HOME || path.join(os.homedir(), '.synz', 'engine');
const PREVIOUS = path.join(HOME, 'previous-engine-context');
const LEGACY_PREVIOUS = path.join(HOME, LEGACY_PREVIOUS_CONTEXT_FILE);

function readPrevious() {
  for (const f of [PREVIOUS, LEGACY_PREVIOUS]) {
    try { const v = fs.readFileSync(f, 'utf8').trim(); if (v) return v; } catch (_) {}
  }
  return 'default';
}

// Where the CLI looks for plugins, and where package managers put them.
const PLUGIN_DIR = path.join(os.homedir(), `.${ENGINE_CLI}`, 'cli-plugins');
const PLUGIN_HOMES = ['/opt/homebrew', '/usr/local'].flatMap(pre => [
  path.join(pre, 'lib', ENGINE_CLI, 'cli-plugins'),
  ...['compose', 'buildx'].map(p => path.join(pre, 'opt', `${ENGINE_CLI}-${p}`, 'bin')),
]);

// Plugin links that point at a file that is gone are pointed at the same plugin installed elsewhere.
function repairPlugins() {
  const out = [];
  for (const plugin of ['compose', 'buildx']) {
    const name = `${ENGINE_CLI}-${plugin}`;
    const link = path.join(PLUGIN_DIR, name);
    let dangling = false;
    try { dangling = fs.lstatSync(link).isSymbolicLink() && !fs.existsSync(link); } catch (_) {}
    if (!dangling) continue;
    const found = PLUGIN_HOMES.map(d => path.join(d, name)).find(f => fs.existsSync(f));
    if (found) {
      fs.rmSync(link, { force: true });
      fs.symlinkSync(found, link);
      out.push(`${plugin} plugin: relinked to ${found} (the old one was removed)`);
    } else {
      out.push(`${plugin} plugin: its link points at a removed install; reinstall the plugin (for example with your package manager)`);
    }
  }
  return out;
}

function socketLinkTarget() {
  try { return fs.readlinkSync(ENGINE_SOCKET); } catch (_) { return null; }
}

// The standard socket path, for tools that never read contexts. Needs root, so only with --system.
function systemSocket(socket, { off, system }) {
  if (process.platform !== 'darwin') return [];
  const target = socketLinkTarget();
  const ours = target === socket;
  const sudo = args => spawnSync('sudo', args, { stdio: 'inherit' }).status === 0;
  if (off) {
    if (!ours) return [];
    if (!system) return [`standard socket ${ENGINE_SOCKET} still points at dock; remove it with: synz dock use --off --system`];
    return [sudo(['rm', '-f', ENGINE_SOCKET]) ? `standard socket: ${ENGINE_SOCKET} removed` : `standard socket: not removed (sudo failed)`];
  }
  if (ours) return [`standard socket: ${ENGINE_SOCKET} → dock`];
  let live = false;
  try { live = fs.statSync(ENGINE_SOCKET).isSocket(); } catch (_) {}
  if (!system) {
    return [live
      ? `standard socket: ${ENGINE_SOCKET} belongs to another running engine (left as it is)`
      : `standard socket: not linked; for tools that ignore contexts run: synz dock use --system`];
  }
  if (live && !target) return [`standard socket: ${ENGINE_SOCKET} is another engine's live socket; stop that engine first`];
  console.log(`  linking ${ENGINE_SOCKET} → ${socket} (sudo may ask for your password)`);
  return [sudo(['ln', '-sfn', socket, ENGINE_SOCKET])
    ? `standard socket: ${ENGINE_SOCKET} → dock`
    : `standard socket: not linked (sudo failed)`];
}

// Returns lines describing what changed.
function use(socket, { off = false, system = false } = {}) {
  const host = engineHost(socket);
  const out = [];
  if (hasEngineCli()) {
    if (off) {
      let prev = readPrevious();
      let note = '';
      if (prev === CONTEXT) prev = 'default';
      else if (prev !== 'default' && !contextAlive(prev)) {
        note = ` ("${prev}" points at an engine that is no longer installed)`;
        prev = 'default';
      }
      const r = engineCli(['context', 'use', prev]);
      out.push(r.ok ? `engine CLI: back on the "${prev}" context${note}` : `engine CLI: ${r.out}`);
      if (r.ok) for (const f of [PREVIOUS, LEGACY_PREVIOUS]) fs.rmSync(f, { force: true });
    } else {
      const current = engineCli(['context', 'show']);
      if (current.ok && current.out && current.out !== CONTEXT) {
        fs.mkdirSync(path.dirname(PREVIOUS), { recursive: true });
        fs.writeFileSync(PREVIOUS, current.out + '\n');
      }
      const exists = engineCli(['context', 'inspect', CONTEXT]).ok;
      const r = exists
        ? engineCli(['context', 'update', CONTEXT, CONTEXT_ENDPOINT_FLAG, `host=${host}`])
        : engineCli(['context', 'create', CONTEXT, '--description', 'SYNZ dock', CONTEXT_ENDPOINT_FLAG, `host=${host}`]);
      if (!r.ok) throw new Error(`engine CLI context: ${r.out}`);
      const u = engineCli(['context', 'use', CONTEXT]);
      if (!u.ok) throw new Error(`engine CLI context use: ${u.out}`);
      out.push(`engine CLI: context "${CONTEXT}" → ${host} (the CLI, its compose plugin and VS Code Dev Containers follow it)`);
    }
  } else if (!off) {
    out.push(`engine CLI: not installed; tools that read ${ENGINE_HOST_VAR} need: eval "$(synz dock env)"`);
  }
  out.push(`testcontainers: ${setTestcontainers(host, !off)} (${TC_FILE})`);
  if (!off && hasEngineCli()) out.push(...repairPlugins());
  try {
    const { linkUserSocket, unlinkUserSocket } = require('./shim');
    const u = off ? unlinkUserSocket() : linkUserSocket(socket);
    if (u && u.msg) out.push(`user socket: ${u.msg}`);
  } catch (_) {}
  out.push(...systemSocket(socket, { off, system }));
  return out;
}

function env(socket) {
  return process.platform === 'win32'
    ? `$env:${ENGINE_HOST_VAR} = "${engineHost(socket)}"`
    : `export ${ENGINE_HOST_VAR}=${engineHost(socket)}`;
}

module.exports = { use, env, engineHost, CONTEXT };
