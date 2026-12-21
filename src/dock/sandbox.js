/*
  src/dock/sandbox.js — synz sandboxes on the dock engine.

  A sandbox is a project folder run as a dock container: the folder is bound
  at /work, the language's dependencies live in a volume of their own (so the
  host folder stays clean and a frozen sandbox keeps them), the app's port is
  published on 127.0.0.1. It is the same engine as `synz run` and compose:
  one Linux VM on macOS, one WSL distro on Windows.

    start    create (first time) or start the container; dependencies are
             installed inside it the first time (npm ci, pip install, …)
    freeze   stop it: no CPU, no RAM; files and dependencies stay
    resume   start it again, with nothing to reinstall
    destroy  remove the container and its dependency volume

  The API is the one the sandbox commands and the dashboard sync have always
  used (start/freeze/resume/destroy/list/loadMeta, results { success, message,
  meta }), so `synz dev`, `sandbox …`, `freeze`, `resume` and the
  SYNZ dashboard's sandbox panel work unchanged.
*/

'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');

const LABEL = 'tnc.sandbox';
const NAME_PREFIX = 'tnc-sb-';
const VALID_ID = /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,62}$/;

/*
  A shell step that runs install when the files' checksum differs from the one
  recorded in marker after the last install: the first start, and every start
  or resume after the dependency files changed (a teammate's pull, synz dep add).
*/
function reinstallWhenChanged(files, marker, install) {
  const first = files.split(' ')[0];
  // the sum is taken again after installing: the install may write a lock file
  const sum = `$(cat ${files} 2>/dev/null | md5sum | cut -d' ' -f1)`;
  return `if [ -f ${first} ] && [ "$(cat ${marker} 2>/dev/null)" != "${sum}" ]; then `
    + `${install} && echo "${sum}" > ${marker}; fi`;
}

/*
  The image and the install step for a project folder: from
  thinkncollab.yml (runtime.primary, written by the dependency tracker) when
  there is one, else from the files in it.
*/
function detectRuntime(cwd, { nodeVersion } = {}) {
  const has = f => fs.existsSync(path.join(cwd, f));
  let primary = null;
  try {
    const cfgFile = ['synz.yml', 'synz.yaml', 'thinkncollab.yml'].map(f => path.join(cwd, f)).find(f => fs.existsSync(f));
    const yml = cfgFile ? fs.readFileSync(cfgFile, 'utf8') : '';
    primary = (/^\s*primary:\s*["']?([a-z+]+)/m.exec(yml) || [])[1] || null;
  } catch (_) {}
  if (!primary) {
    if (has('package.json')) primary = 'node';
    else if (has('requirements.txt') || has('pyproject.toml') || has('Pipfile')) primary = 'python';
    else if (has('go.mod')) primary = 'go';
    else if (has('Cargo.toml')) primary = 'rust';
    else if (has('CMakeLists.txt') || has('Makefile') || has('main.cpp') || has('main.c')) primary = 'cpp';
    else primary = 'node';
  }
  switch (primary) {
    case 'python':
      return {
        runtime: 'python', image: 'python:3.12-slim',
        deps: { target: '/opt/tnc-venv', env: ['VIRTUAL_ENV=/opt/tnc-venv', 'PATH=/opt/tnc-venv/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin'] },
        install: '[ -x /opt/tnc-venv/bin/python ] || python -m venv /opt/tnc-venv; '
          + reinstallWhenChanged('requirements.txt', '/opt/tnc-venv/.tnc-installed', 'pip install -q -r requirements.txt'),
      };
    case 'go':
      return { runtime: 'go', image: 'golang:1.23-alpine', deps: { target: '/go/pkg/mod', env: [] }, install: '' };
    case 'cpp': case 'c++': case 'c':
      return {
        runtime: 'cpp', image: 'gcc:14', deps: { target: '/work/build', env: [] },
        install: has('CMakeLists.txt') ? 'command -v cmake >/dev/null || (apt-get update -qq && apt-get install -y -qq cmake >/dev/null)' : '',
      };
    case 'rust':
      return { runtime: 'rust', image: 'rust:1-slim', deps: { target: '/usr/local/cargo/registry', env: [] }, install: '' };
    default: {
      const v = String(nodeVersion || '22').replace(/^v/, '').split('.')[0];
      return {
        runtime: 'node', image: `node:${/^\d+$/.test(v) ? v : '22'}-alpine`,
        // node_modules in a volume: fast in the VM, and the host folder keeps its own (or none)
        deps: { target: '/work/node_modules', env: [] },
        install: reinstallWhenChanged('package.json package-lock.json', 'node_modules/.tnc-installed',
          '(if [ -f package-lock.json ]; then npm ci; else npm install; fi)'),
      };
    }
  }
}

function httpError(status, message) {
  const err = new Error(message);
  err.statusCode = status;
  return err;
}

class DockSandbox {
  constructor({ api = null } = {}) {
    this._api = api;
    // where the old engine kept per-sandbox files; logs now come from dock
    this.baseDir = path.join(process.env.SYNZ_HOME || path.join(os.homedir(), '.synz'), 'sandboxes');
  }

  async api() {
    if (!this._api) {
      const { DockApi } = require('./cli/api');
      this._api = new DockApi();
    }
    await this._api.ensureRunning({ quiet: true });
    return this._api;
  }

  // Whether the dock engine is up, without starting it.
  async running() {
    const { dockPaths } = require('./paths');
    return require('./client').ping(this._api?.socket || dockPaths().socket);
  }

  name(id) { return `${NAME_PREFIX}${id}`; }

  async _inspect(id) {
    const api = await this.api();
    try { return await api.json('GET', `/containers/${encodeURIComponent(this.name(id))}/json`); }
    catch (err) { if (err.status === 404) return null; throw err; }
  }

  // The meta the commands and the dashboard read, from a container's inspect.
  _meta(c) {
    const l = c.Config.Labels || {};
    const binding = Object.entries(c.HostConfig.PortBindings || {})[0];
    const running = c.State.Running && !c.State.Paused;
    const frozen = !running && l['tnc.sandbox.frozen'] !== 'no' && c.State.StartedAt && !c.State.StartedAt.startsWith('0001');
    const mem = c.HostConfig.Memory || 0;
    return {
      id: l[LABEL],
      name: l[LABEL],
      container: c.Name.replace(/^\//, ''),
      containerId: c.Id,
      image: c.Config.Image,
      runtime: l['tnc.sandbox.runtime'] || null,
      state: running ? 'RUNNING' : frozen ? 'FROZEN' : 'CREATED',
      pid: c.State.Pid || null,
      cmd: l['tnc.sandbox.cmd'] || '',
      cwd: l['tnc.sandbox.cwd'] || '',
      hostPort: binding ? Number(binding[1]?.[0]?.HostPort) || null : null,
      containerPort: binding ? Number(binding[0].split('/')[0]) : null,
      isolationLevel: 'dock-container',
      memoryLimitMB: mem ? Math.round(mem / 1048576) : null,
      roomId: l['tnc.room'] || null,
      roomName: l['tnc.room.name'] || null,
      userId: l['tnc.user'] || null,
      userName: l['tnc.user.name'] || null,
      health: running ? 'HEALTHY' : 'STOPPED',
      createdAt: c.Created,
      startedAt: running ? c.State.StartedAt : null,
      frozenAt: !running && c.State.FinishedAt && !c.State.FinishedAt.startsWith('0001') ? c.State.FinishedAt : null,
      exitCode: running ? null : c.State.ExitCode,
    };
  }

  /*
    Creates (first time) and starts sandbox id. options: { cmd, cwd, hostPort,
    containerPort, image, env, nodeVersion, memoryLimit, restart, roomId,
    roomName, userId, userName, production }.
  */
  async start(id, options = {}) {
    try {
      return await this._start(id, options);
    } catch (err) {
      return { success: false, message: err.message };
    }
  }

  async _start(id, options) {
    if (!VALID_ID.test(String(id))) return { success: false, message: `invalid sandbox name "${id}" (letters, digits, _ . -)` };
    const api = await this.api();
    const existing = await this._inspect(id);
    const wantCwd = options.cwd ? path.resolve(options.cwd) : null;
    if (existing && wantCwd && existing.Config.Labels?.['tnc.sandbox.cwd'] && existing.Config.Labels['tnc.sandbox.cwd'] !== wantCwd) {
      return {
        success: false,
        message: `a sandbox "${id}" already runs another folder (${existing.Config.Labels['tnc.sandbox.cwd']}); pick another name with --name, or remove it: synz sandbox destroy ${id}`,
      };
    }
    if (existing) {
      if (existing.State.Running) return { success: false, message: `Sandbox "${id}" is already running.`, meta: this._meta(existing) };
      await api.json('POST', `/containers/${existing.Id}/start`);
      return { success: true, message: `Sandbox "${id}" resumed.`, meta: this._meta(await this._inspect(id)) };
    }

    const cwd = path.resolve(options.cwd || process.cwd());
    // the folder is mounted read-write and dependencies are installed into it: never a whole home or disk
    if (cwd === path.parse(cwd).root || cwd === os.homedir()) {
      return { success: false, message: `refusing to run ${cwd} as a sandbox (the whole folder is shared with the container); cd into a project folder` };
    }
    const rt = detectRuntime(cwd, options);
    const image = options.image || rt.image;
    const cmd = options.cmd || 'npm start';
    const containerPort = Number(options.containerPort || options.hostPort) || null;
    const hostPort = Number(options.hostPort || containerPort) || null;
    const depsVolume = `${this.name(id)}-deps`;
    await this._ensureImage(image);

    const env = [
      ...Object.entries(options.env || {}).map(([k, v]) => `${k}=${v}`),
      ...rt.deps.env,
      // servers that bind to $HOSTNAME (Next.js and others) must listen on every address
      'HOSTNAME=0.0.0.0',
      ...(containerPort ? [`PORT=${containerPort}`] : []),
      ...(options.production ? ['NODE_ENV=production'] : []),
    ];
    const script = [rt.install, cmd].filter(Boolean).join(' && ');
    const labels = {
      [LABEL]: String(id), 'tnc.sandbox.cmd': cmd, 'tnc.sandbox.cwd': cwd, 'tnc.sandbox.runtime': rt.runtime,
      ...(options.roomId ? { 'tnc.room': String(options.roomId) } : {}),
      ...(options.roomName ? { 'tnc.room.name': String(options.roomName) } : {}),
      ...(options.userId ? { 'tnc.user': String(options.userId) } : {}),
      ...(options.userName ? { 'tnc.user.name': String(options.userName) } : {}),
    };
    const body = {
      Image: image,
      Cmd: ['sh', '-c', script],
      WorkingDir: '/work',
      Env: env,
      Labels: labels,
      ...(containerPort ? { ExposedPorts: { [`${containerPort}/tcp`]: {} } } : {}),
      HostConfig: {
        Binds: [`${cwd}:/work`],
        Mounts: [{ Type: 'volume', Source: depsVolume, Target: rt.deps.target }],
        ...(containerPort ? { PortBindings: { [`${containerPort}/tcp`]: [{ HostIp: '127.0.0.1', HostPort: String(hostPort) }] } } : {}),
        ...(options.memoryLimit ? { Memory: parseMemory(options.memoryLimit) } : {}),
        ...(options.restart ? { RestartPolicy: { Name: options.restart } } : {}),
        Init: true,
      },
    };
    const created = await api.json('POST', `/containers/create?name=${encodeURIComponent(this.name(id))}`, body);
    try {
      await api.json('POST', `/containers/${created.Id}/start`);
    } catch (err) {
      // a container that never ran (port taken, bad image) would be "resumed" next time with the same fault
      await api.json('DELETE', `/containers/${created.Id}?force=1`).catch(() => {});
      throw err;
    }
    return { success: true, message: `Sandbox "${id}" started in dock (${image}).`, meta: this._meta(await this._inspect(id)) };
  }

  async _ensureImage(image) {
    const api = await this.api();
    try { await api.json('GET', `/images/${encodeURIComponent(image)}/json`); return; } catch (_) {}
    const [repo, tag] = image.split(/:(?=[^/:]+$)/);
    await api.progress('POST', `/images/create?fromImage=${encodeURIComponent(repo)}&tag=${encodeURIComponent(tag || 'latest')}`, null, () => {});
  }

  // Freeze: stop the container. 0 CPU and 0 RAM; the folder, the dependency volume and the container stay.
  async freeze(id) {
    const c = await this._inspect(id);
    if (!c) return { success: false, message: `Sandbox "${id}" not found.` };
    if (!c.State.Running) return { success: true, message: `Sandbox "${id}" is already frozen.`, meta: this._meta(c) };
    const api = await this.api();
    await api.json('POST', `/containers/${c.Id}/stop?t=10`);
    return { success: true, message: `Sandbox "${id}" frozen (0 RAM; files and dependencies kept).`, meta: this._meta(await this._inspect(id)) };
  }

  async stop(id) { return this.freeze(id); }

  async resume(id) {
    const c = await this._inspect(id);
    if (!c) return { success: false, message: `Sandbox "${id}" not found.` };
    if (c.State.Running) return { success: true, message: `Sandbox "${id}" is already running.`, meta: this._meta(c) };
    const api = await this.api();
    await api.json('POST', `/containers/${c.Id}/start`);
    return { success: true, message: `Sandbox "${id}" resumed.`, meta: this._meta(await this._inspect(id)) };
  }

  async destroy(id) {
    const c = await this._inspect(id);
    const api = await this.api();
    if (c) await api.json('DELETE', `/containers/${c.Id}?force=1`);
    await api.json('DELETE', `/volumes/${encodeURIComponent(`${this.name(id)}-deps`)}?force=1`).catch(() => {});
    return { success: !!c, message: c ? `Sandbox "${id}" destroyed.` : `Sandbox "${id}" not found.` };
  }

  async kill(id, signal = 'SIGKILL') {
    const c = await this._inspect(id);
    if (!c) return { success: false, message: `Sandbox "${id}" not found.` };
    const api = await this.api();
    await api.json('POST', `/containers/${c.Id}/kill?signal=${encodeURIComponent(signal)}`);
    return { success: true, message: `Sandbox "${id}" sent ${signal}.` };
  }

  // { start: false } lists nothing when dock is not running instead of starting it.
  async list({ start = true } = {}) {
    if (!start && !(await this.running())) return [];
    const api = await this.api();
    const rows = await api.json('GET', `/containers/json?all=1&filters=${encodeURIComponent(JSON.stringify({ label: [LABEL] }))}`);
    const out = [];
    for (const r of rows) {
      const c = await api.json('GET', `/containers/${r.Id}/json`).catch(() => null);
      if (c) out.push(this._meta(c));
    }
    return out.sort((a, b) => String(a.id).localeCompare(String(b.id)));
  }

  async loadMeta(id) {
    const c = await this._inspect(id);
    return c ? this._meta(c) : null;
  }

  async inspect(id) { return this.loadMeta(id); }

  // The last lines of the sandbox's output (`tail`), as text.
  async logs(id, { tail = 200 } = {}) {
    const c = await this._inspect(id);
    if (!c) throw httpError(404, `Sandbox "${id}" not found.`);
    const api = await this.api();
    const res = await api.stream('GET', `/containers/${c.Id}/logs?stdout=1&stderr=1&tail=${tail}`);
    const { demuxer } = require('./cli/api');
    let text = '';
    const feed = c.Config.Tty ? d => { text += d; } : demuxer(d => { text += d; }, d => { text += d; });
    for await (const chunk of res) feed(chunk);
    return text;
  }

  // Runs argv in the sandbox through `synz exec` (interactive when this is a terminal).
  async exec(id, argv = ['/bin/sh'], { tty = process.stdin.isTTY } = {}) {
    const { runCommand } = require('./cli/commands');
    const code = await runCommand('exec', [...(tty ? ['-it'] : ['-i']), this.name(id), ...argv]);
    return { success: code === 0, code };
  }

  async prune() {
    const gone = [];
    for (const m of await this.list()) {
      if (m.state !== 'RUNNING') { await this.destroy(m.id); gone.push(m.id); }
    }
    return { success: true, removed: gone };
  }

  // Remote preview tunnel was platform-hosted; standalone synz publishes ports locally via -p.
  startTunnelDaemon() {
    throw new Error('remote preview tunnel is not included in standalone synz; expose ports locally with -p HOST:CONTAINER');
  }

  stopTunnelDaemon() {
    return { stopped: false, reason: 'remote preview tunnel is not included in standalone synz' };
  }
}

function parseMemory(v) {
  const m = /^(\d+(?:\.\d+)?)\s*([kmg]?)b?$/i.exec(String(v).trim());
  if (!m) return 0;
  const mult = { '': 1, k: 1024, m: 1024 ** 2, g: 1024 ** 3 }[m[2].toLowerCase()];
  return Math.round(Number(m[1]) * mult);
}

module.exports = { DockSandbox, detectRuntime, parseMemory, LABEL, NAME_PREFIX };
