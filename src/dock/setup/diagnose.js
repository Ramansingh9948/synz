/*
  src/dock/setup/diagnose.js — troubleshooting: a diagnostics bundle and a factory reset.

    diagnose()  ~/.synz/dock/diagnostics/dock-diag-<time>.tar.gz with what a bug
                report needs: versions, OS, settings, engine info, the container
                list, the last engine and VM log lines, auto-start state and the
                newest selftest report. Registry logins, environment values and
                proxy passwords are never included.
    reset()     deletes every container, image, volume, network, the build
                cache and the Linux VM disk. Settings and registry logins stay
                unless all is set.
*/

'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const { dockPaths } = require('../paths');
const { request, ping } = require('../client');

const TAIL_LINES = 2000;

function tail(file, lines = TAIL_LINES) {
  try {
    const text = fs.readFileSync(file, 'utf8');
    return text.split('\n').slice(-lines).join('\n');
  } catch (_) {
    return '';
  }
}

// user:pass@ in URLs, Bearer/Basic tokens, KEY=value pairs that look secret.
function redact(text) {
  return String(text)
    .replace(/(\/\/)[^/\s:@]+:[^/\s@]+@/g, '$1***:***@')
    .replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{8,}/gi, '$1 ***')
    .replace(/\b([A-Z0-9_]*(?:PASSWORD|PASSWD|SECRET|TOKEN|API_?KEY|PRIVATE_?KEY)[A-Z0-9_]*)=([^\s"',]+)/gi, '$1=***');
}

function settingsForReport() {
  const { effective } = require('../config');
  const cfg = effective();
  const p = cfg.proxy || {};
  return redact(JSON.stringify({ ...cfg, proxy: { ...p } }, null, 2));
}

async function engineFacts(socket) {
  if (!(await ping(socket))) return { running: false };
  const get = async p => (await request(socket, 'GET', p, { timeout: 10000 }).catch(e => ({ body: { error: e.message } }))).body;
  const [version, info, containers, df] = await Promise.all([get('/version'), get('/info'), get('/containers/json?all=1'), get('/system/df')]);
  return {
    running: true,
    version,
    info,
    containers: Array.isArray(containers) ? containers.map(c => ({ id: c.Id.slice(0, 12), name: c.Names?.[0], image: c.Image, state: c.State, status: c.Status, ports: c.Ports })) : containers,
    disk: df && !df.error ? { images: (df.Images || []).length, containers: (df.Containers || []).length, volumes: (df.Volumes || []).length } : df,
  };
}

async function diagnose({ paths = dockPaths(), out } = {}) {
  const dir = path.join(paths.home, 'diagnostics');
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'synz-diag-'));
  try {
    const name = `dock-diag-${stamp}`;
    const root = path.join(work, name);
    fs.mkdirSync(root);
    const write = (f, data) => fs.writeFileSync(path.join(root, f), typeof data === 'string' ? data : JSON.stringify(data, null, 2));

    const { DOCK_VERSION, API_VERSION } = require('../version');
    write('system.json', {
      dock: DOCK_VERSION, api: API_VERSION, node: process.version, platform: process.platform, arch: process.arch,
      os: `${os.type()} ${os.release()}`, cpus: os.cpus().length, memory: os.totalmem(), home: paths.home, time: new Date().toISOString(),
    });
    write('settings.json', settingsForReport());
    write('autostart.json', require('./autostart').status());
    write('engine.json', redact(JSON.stringify(await engineFacts(paths.socket), null, 2)));
    write('dock.log', redact(tail(paths.logFile)));
    const vzLog = path.join(os.homedir(), '.tnc', 'tnc-vz.log');
    if (fs.existsSync(vzLog)) write('tnc-vz.log', redact(tail(vzLog)));
    const reports = fs.existsSync(paths.home) ? fs.readdirSync(paths.home).filter(f => /^selftest-.*\.json$/.test(f)).sort() : [];
    if (reports.length) write(reports[reports.length - 1], redact(fs.readFileSync(path.join(paths.home, reports[reports.length - 1]), 'utf8')));

    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const file = path.join(dir, `${name}.tar.gz`);
    const r = spawnSync('tar', ['-czf', file, '-C', work, name], { encoding: 'utf8' });
    if (r.status !== 0) throw new Error(`tar: ${(r.stderr || '').trim()}`);
    out?.(`diagnostics: ${file}`);
    return file;
  } finally {
    fs.rmSync(work, { recursive: true, force: true });
  }
}

// What reset deletes under the dock home (settings and logins only with all).
const RESET_ENTRIES = ['state.db', 'state.db-wal', 'state.db-shm', 'blobs', 'containers', 'volumes', 'build', 'vm-disk.img', 'buildkit'];
const KEPT_ENTRIES = ['config.json', 'auth.json'];

function resetTargets(home, { all = false } = {}) {
  if (!fs.existsSync(home)) return [];
  if (all) return fs.readdirSync(home).map(f => path.join(home, f));
  return RESET_ENTRIES.map(f => path.join(home, f)).filter(f => fs.existsSync(f));
}

/*
  The daemon and the VM must be stopped first (the caller does that).
  Returns the paths removed.
*/
function reset({ paths = dockPaths(), all = false } = {}) {
  const targets = resetTargets(paths.home, { all });
  for (const t of targets) fs.rmSync(t, { recursive: true, force: true });
  return targets;
}

module.exports = { diagnose, reset, resetTargets, redact, RESET_ENTRIES, KEPT_ENTRIES };
