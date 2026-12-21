/*
  src/dock/tray/agent.js — the brain of the menu-bar / tray app.

  The native shells (native/tnc-tray: a Swift menu-bar app on macOS, a
  PowerShell notification-area icon on Windows) only draw what this process
  tells them and report clicks. `synz dock tray` runs it; it speaks one
  JSON object per line:

    agent → shell  {"menu": {"status": "running|stopped|starting", "title": "…", "items": [ITEM…]}}
                   {"exit": true}                   the shell quits
                   {"notify": "text"}               a short notification
    shell → agent  {"click": "ITEM-ID"}             after the shell's own confirm dialog, if the item has one
                   {"refresh": true}                the menu is about to open

  ITEM: { id, label, enabled?, checked?, confirm?, items? } or { separator: true }.

  Everything the menu does goes through the engine API or the synz CLI,
  so the tray needs no rights of its own.
*/

'use strict';

const fs = require('fs');
const path = require('path');
const readline = require('readline');
const { spawn } = require('child_process');
const { dockPaths } = require('../paths');
const { request, ping } = require('../client');

const CLI = path.join(__dirname, '..', '..', '..', 'bin', 'synz.js');
const PROJECT_LABEL = 'tnc.compose.project';
const POLL_MS = 3000;

/*
  Opens a URL, file or folder with the system's default app. Windows: no
  `cmd /c start` (an & in a URL would split the command there): URLs go to
  url.dll's protocol handler, files and folders to Explorer.
*/
function openCommand(target, platform = process.platform) {
  return platform === 'darwin' ? ['open', [target]]
    : platform === 'win32' ? (/^[a-z]+:\/\//i.test(target) ? ['rundll32', ['url.dll,FileProtocolHandler', target]] : ['explorer.exe', [target]])
    : ['xdg-open', [target]];
}

function openTarget(target, platform = process.platform) {
  const [cmd, args] = openCommand(target, platform);
  try { spawn(cmd, args, { stdio: 'ignore', detached: true, windowsHide: true }).on('error', () => {}).unref(); } catch (_) {}
  return [cmd, args];
}

// One line of a batch file: each argument in quotes, inner quotes doubled, % doubled.
function windowsBatchLine(args) {
  return args.map(a => `"${String(a).replace(/%/g, '%%').replace(/"/g, '""')}"`).join(' ');
}

const shortName = c => (c.Names?.[0] || c.Id.slice(0, 12)).replace(/^\//, '');
const quoteSh = s => `'${String(s).replace(/'/g, `'\\''`)}'`;

function publishedPorts(c) {
  const ports = (c.Ports || []).filter(p => p.PublicPort && (p.Type || 'tcp') === 'tcp');
  return [...new Set(ports.map(p => p.PublicPort))].sort((a, b) => a - b);
}

/*
  The menu for a state snapshot. Pure, so it is unit-tested.
  state: { running, containers: [summary…], autostart: {enabled}, dashboard: bool, version }
*/
function buildMenu(state) {
  const items = [];
  const containers = state.containers || [];
  const up = containers.filter(c => c.State === 'running');
  const status = state.starting ? 'starting' : state.running ? 'running' : 'stopped';

  items.push({ id: 'status', enabled: false, label: status === 'running'
    ? `dock ${state.version || ''} is running · ${up.length} container${up.length === 1 ? '' : 's'} up`.replace('  ', ' ')
    : status === 'starting' ? 'dock is starting…' : 'dock is stopped' });
  items.push({ separator: true });

  if (state.running) {
    items.push({ id: 'dashboard', label: 'Open Dashboard' });
    // Compose apps grouped by project, then single containers.
    const groups = new Map();
    for (const c of containers) {
      const project = c.Labels?.[PROJECT_LABEL];
      const key = project ? `app:${project}` : 'single';
      if (!groups.has(key)) groups.set(key, { project, list: [] });
      groups.get(key).list.push(c);
    }
    const containerItem = c => {
      const name = shortName(c);
      const running = c.State === 'running';
      const sub = [];
      if (running) {
        for (const p of publishedPorts(c).slice(0, 5)) sub.push({ id: `open:${p}`, label: `Open localhost:${p}` });
        sub.push({ id: `logs:${name}`, label: 'Logs in Terminal' });
        sub.push({ id: `shell:${name}`, label: 'Shell in Terminal' });
        sub.push({ separator: true });
        sub.push({ id: `restart:${c.Id}`, label: 'Restart' });
        sub.push({ id: `stop:${c.Id}`, label: 'Stop' });
      } else {
        sub.push({ id: `start:${c.Id}`, label: 'Start' });
        sub.push({ id: `rm:${c.Id}`, label: 'Remove', confirm: `Remove container ${name}?` });
      }
      return { id: `c:${c.Id}`, label: `${running ? '●' : '○'} ${name}  ${c.Image}`, items: sub };
    };
    const apps = [...groups.values()].filter(g => g.project).sort((a, b) => a.project.localeCompare(b.project));
    const singles = groups.get('single')?.list || [];
    if (apps.length || singles.length) {
      const list = [];
      for (const g of apps) {
        const n = g.list.filter(c => c.State === 'running').length;
        list.push({ id: `app:${g.project}`, label: `${n ? '●' : '○'} ${g.project}  (${n}/${g.list.length})`, items: [
          ...g.list.map(containerItem),
          { separator: true },
          { id: `appstop:${g.project}`, label: 'Stop all', enabled: n > 0 },
        ] });
      }
      if (apps.length && singles.length) list.push({ separator: true });
      list.push(...singles.slice(0, 30).map(containerItem));
      items.push({ id: 'containers', label: `Containers (${up.length} running)`, items: list });
    } else {
      items.push({ id: 'containers', label: 'No containers yet', enabled: false });
    }
    items.push({ separator: true });
    items.push({ id: 'settings', label: 'Settings…' });
    items.push({ id: 'restart-vm', label: 'Restart Linux VM', confirm: up.length ? `Restart the Linux VM? ${up.length} running container${up.length === 1 ? '' : 's'} will stop.` : undefined });
    items.push({ id: 'stop', label: 'Stop dock', confirm: up.length ? `Stop dock? ${up.length} running container${up.length === 1 ? '' : 's'} will stop.` : undefined });
  } else if (!state.starting) {
    items.push({ id: 'start', label: 'Start dock' });
  }

  items.push({ separator: true });
  items.push({ id: 'autostart', label: 'Start at Login', checked: !!state.autostart?.enabled });
  items.push({ id: 'troubleshoot', label: 'Troubleshoot', items: [
    { id: 'selftest', label: 'Run Self-test in Terminal' },
    { id: 'diagnose', label: 'Create Diagnostics Bundle' },
    { id: 'logfile', label: 'Show Engine Log' },
    { separator: true },
    { id: 'clean', label: 'Clean Up (stopped containers, unused images, build cache)…', enabled: !!state.running,
      confirm: 'Remove stopped containers, unused networks, unused images and the build cache? Volumes are kept.' },
    { id: 'reset', label: 'Reset to Factory Defaults…',
      confirm: 'Delete ALL containers, images, volumes and the Linux VM disk? Settings and registry logins are kept. This cannot be undone.' },
  ] });
  items.push({ separator: true });
  items.push({ id: 'quit', label: 'Quit Tray' });
  items.push({ id: 'quit-stop', label: 'Quit and Stop dock', enabled: !!state.running,
    confirm: up.length ? `Stop dock? ${up.length} running container${up.length === 1 ? '' : 's'} will stop.` : undefined });

  const title = state.running ? `${up.length}` : '';
  return { status, title, items };
}

class TrayAgent {
  constructor({ out = process.stdout, paths = dockPaths(), cli = CLI, node = process.execPath, platform = process.platform } = {}) {
    this.out = out;
    this.paths = paths;
    this.cli = cli;
    this.node = node;
    this.platform = platform;
    this.ui = null;
    this.starting = false;
    this.lastMenu = '';
  }

  send(msg) { this.out.write(JSON.stringify(msg) + '\n'); }

  async snapshot() {
    const autostart = require('../setup/autostart').status();
    const running = await ping(this.paths.socket, 800);
    if (!running) return { running: false, starting: this.starting, containers: [], autostart };
    this.starting = false;
    const [list, ver] = await Promise.all([
      request(this.paths.socket, 'GET', '/containers/json?all=1').catch(() => ({ body: [] })),
      request(this.paths.socket, 'GET', '/version').catch(() => ({ body: {} })),
    ]);
    return { running: true, containers: Array.isArray(list.body) ? list.body : [], autostart, version: ver.body?.Version };
  }

  async refresh(force = false) {
    const menu = buildMenu(await this.snapshot());
    const text = JSON.stringify(menu);
    if (force || text !== this.lastMenu) { this.lastMenu = text; this.send({ menu }); }
  }

  // synz <args…> in the background; resolves with its exit code.
  runCli(args) {
    return new Promise(resolve => {
      const child = spawn(this.node, [this.cli, ...args], { stdio: 'ignore', windowsHide: true, env: { ...process.env, FORCE_COLOR: '0' } });
      child.on('exit', code => resolve(code ?? 1));
      child.on('error', () => resolve(1));
    });
  }

  open(target) {
    openTarget(target, this.platform);
  }

  // Opens a terminal window running `synz <args…>`.
  terminal(args) {
    if (this.platform === 'darwin') {
      const line = [this.node, this.cli, ...args].map(quoteSh).join(' ');
      const script = `tell application "Terminal"\n activate\n do script ${JSON.stringify(line)}\nend tell`;
      spawn('osascript', ['-e', script], { stdio: 'ignore', detached: true }).on('error', () => {}).unref();
    } else if (this.platform === 'win32') {
      // A batch file with every argument quoted (& | > stay literal inside quotes, % is doubled),
      // opened by `start` in a new console window.
      const file = path.join(require('os').tmpdir(), `synz-${process.pid}-${Date.now()}.cmd`);
      fs.writeFileSync(file, `@echo off\r\n${windowsBatchLine([this.node, this.cli, ...args])}\r\n`);
      spawn('cmd.exe', [`/d /c start "synz" "${file}"`], { stdio: 'ignore', detached: true, windowsHide: true, windowsVerbatimArguments: true }).on('error', () => {}).unref();
      setTimeout(() => fs.rm(file, { force: true }, () => {}), 60000).unref();
    } else {
      spawn('x-terminal-emulator', ['-e', this.node, this.cli, ...args], { stdio: 'ignore', detached: true }).on('error', () => {}).unref();
    }
  }

  async dashboard(tab) {
    if (!this.ui) {
      const { startUi } = require('../ui/server');
      this.ui = await startUi({ socketPath: this.paths.socket });
    }
    this.open(tab ? `${this.ui.url}&tab=${tab}` : this.ui.url);
  }

  async click(id) {
    const [kind, ...rest] = String(id).split(':');
    const arg = rest.join(':');
    const api = (method, p) => request(this.paths.socket, method, p, { timeout: 60000 });
    switch (kind) {
      case 'start':
        if (arg) { await api('POST', `/containers/${arg}/start`); break; }
        this.starting = true;
        await this.refresh();
        await this.runCli(['dock', 'start']);
        this.starting = false;
        break;
      case 'stop':
        if (arg) await api('POST', `/containers/${arg}/stop`);
        else await this.runCli(['dock', 'stop']);
        break;
      case 'restart': await api('POST', `/containers/${arg}/restart`); break;
      case 'rm': await api('DELETE', `/containers/${arg}?force=1`); break;
      case 'appstop': {
        const r = await api('GET', `/containers/json${'?filters=' + encodeURIComponent(JSON.stringify({ label: [`${PROJECT_LABEL}=${arg}`] }))}`);
        await Promise.all((r.body || []).map(c => api('POST', `/containers/${c.Id}/stop`)));
        break;
      }
      case 'open': this.open(`http://localhost:${arg}`); break;
      case 'logs': this.terminal(['logs', '-f', '-n', '200', arg]); break;
      case 'shell': this.terminal(['exec', '-it', arg, 'sh', '-c', 'command -v bash >/dev/null && exec bash || exec sh']); break;
      case 'dashboard': await this.dashboard(); break;
      case 'settings': await this.dashboard('settings'); break;
      case 'restart-vm': await this.runCli(['dock', 'vm-restart', '--force']); break;
      case 'autostart': {
        const a = require('../setup/autostart');
        try { if (a.status().enabled) a.disable(); else a.enable(); } catch (err) { this.send({ notify: err.message }); }
        break;
      }
      case 'selftest': this.terminal(['dock', 'selftest']); break;
      case 'diagnose': {
        const { diagnose } = require('../setup/diagnose');
        const file = await diagnose({ paths: this.paths });
        this.send({ notify: `Diagnostics saved: ${file}` });
        this.open(path.dirname(file));
        break;
      }
      case 'logfile': if (fs.existsSync(this.paths.logFile)) this.open(this.paths.logFile); break;
      case 'clean': await this.runCli(['system', 'prune', '-f']); break;
      case 'reset': await this.runCli(['dock', 'reset', '--yes']); break;
      case 'quit-stop': await this.runCli(['dock', 'stop']); // falls through: quit after stopping
      case 'quit':
        if (this.ui) await this.ui.close();
        this.send({ exit: true });
        this.stopped = true;
        return;
      default: break;
    }
    await this.refresh();
  }

  async run(input = process.stdin) {
    await this.refresh(true);
    const timer = setInterval(() => this.refresh().catch(() => {}), POLL_MS);
    const rl = readline.createInterface({ input });
    rl.on('line', line => {
      let msg;
      try { msg = JSON.parse(line); } catch (_) { return; }
      const job = msg.click ? this.click(msg.click) : msg.refresh ? this.refresh(true) : null;
      if (job) job.catch(err => this.send({ notify: err.message })).then(() => { if (this.stopped) { clearInterval(timer); rl.close(); } });
    });
    await new Promise(resolve => rl.on('close', resolve));
    clearInterval(timer);
    if (this.ui) await this.ui.close();
  }
}

module.exports = { TrayAgent, buildMenu, publishedPorts, openTarget, openCommand, windowsBatchLine };
