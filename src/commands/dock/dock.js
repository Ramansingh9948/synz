/*
  src/commands/dock/dock.js — Control the dock daemon.

  Usage:
    synz dock setup      Install the Linux runtime for this machine (macOS, Windows, Linux)
    synz dock start      Start the daemon in the background
    synz dock stop       Stop it
    synz dock status     Health, socket, API version, state
    synz dock check      Run the engine API + CLI check suite (--md FILE for a report)
    synz dock selftest   End-to-end check on this machine; writes a shareable report
    synz dock daemon     Run the daemon in the foreground (systemd/launchd/debug)
    synz dock config     Show or change CPUs, memory, disk size and shared folders of the Linux VM
    synz dock use [--system] [--off]  Make the engine CLI, compose, Dev Containers and testcontainers use dock
    synz dock env        Print the engine-host variable for tools that read only that (eval "$(synz dock env)")
    synz dock vm-restart Restart the Linux VM (applies dock config changes)
    synz dock migrate    Copy images and volumes from another engine (--from ADDR, --images, --volumes, --dry-run)
    synz dock ui         Dashboard in the browser while it runs (--port N, --no-open)
    synz dock autostart  on | off | status: start dock (and the menu-bar app) at login
    synz dock app        install | uninstall | open: the menu-bar / tray app
    synz dock tray       The tray app's engine (spoken to by the native app over stdio)
    synz dock diagnose   Write a diagnostics bundle for a bug report
    synz dock reset      Delete all containers, images, volumes and the VM disk (--yes, --all)
*/

'use strict';

const fs    = require('fs');
const path  = require('path');
const chalk = require('chalk');
const { spawn } = require('child_process');

const { dockPaths } = require('../../dock/paths');
const { request, ping }            = require('../../dock/client');
const { readPid, pidAlive }        = require('../../dock/daemon');
const { PHASE }                    = require('../../dock/version');

const sleep = ms => new Promise(r => setTimeout(r, ms));

async function setupCmd(args) {
  const { setup } = require('../../dock/setup');
  const flag = name => { const i = args.indexOf(name); return i === -1 ? undefined : args[i + 1]; };
  try {
    const version = await setup({
      from: flag('--from'), baseUrl: flag('--url'), force: args.includes('--force'),
      log: msg => console.log(chalk.dim(`  ${msg}`)),
    });
    console.log(chalk.green(`✓ dock runtime ${version} installed for ${process.platform}/${process.arch}`));
    console.log(chalk.dim('  next: synz dock start'));
    return true;
  } catch (err) {
    console.log(chalk.red(`✗ setup failed: ${err.message}`));
    return false;
  }
}

async function start(paths) {
  if (await ping(paths.socket)) {
    console.log(chalk.green(`dock is already running (pid ${readPid(paths.pidFile) || '?'})`));
    return true;
  }
  fs.mkdirSync(paths.home, { recursive: true, mode: 0o700 });
  // With auto-start on, the login item's copy is the one to run (it is restarted after a crash).
  let child = { pid: null, exitCode: null };
  if (!require('../../dock/setup/autostart').kickstart()) {
    const out = fs.openSync(paths.logFile, 'a');
    const nodeArgs = [];
    try {
      require('node:sqlite');
    } catch (_) {
      nodeArgs.push('--experimental-sqlite');
    }
    child = spawn(process.execPath, [...nodeArgs, path.join(__dirname, '..', '..', 'dock', 'daemon-main.js')], {
      detached: true,
      stdio: ['ignore', out, out],
      env: process.env,
      windowsHide: true,
    });
    child.unref();
    fs.closeSync(out);
  }

  for (let i = 0; i < 50; i++) {
    if (await ping(paths.socket)) {
      console.log(chalk.green(`✓ dock started (pid ${readPid(paths.pidFile) || child.pid})`));
      console.log(chalk.dim(`  socket: ${paths.socket}`));
      console.log(chalk.dim('  try: synz run --rm alpine echo hello'));
      return true;
    }
    if (child.exitCode !== null) break;
    await sleep(100);
  }
  console.log(chalk.red(`✗ dock failed to start. Last log lines (${paths.logFile}):`));
  try {
    console.log(chalk.dim(fs.readFileSync(paths.logFile, 'utf8').trim().split('\n').slice(-5).join('\n')));
  } catch (_) {}
  return false;
}

async function stop(paths) {
  const pid = readPid(paths.pidFile);
  if (!pid || !pidAlive(pid)) {
    console.log(chalk.dim('synz is not running'));
    return true;
  }
  process.kill(pid, 'SIGTERM');
  for (let i = 0; i < 50; i++) {
    if (!pidAlive(pid)) {
      console.log(chalk.green(`✓ synz stopped (pid ${pid})`));
      return true;
    }
    await sleep(100);
  }
  console.log(chalk.red(`✗ synz (pid ${pid}) did not stop within 5s`));
  return false;
}

async function status(paths) {
  if (!(await ping(paths.socket))) {
    console.log(`${chalk.red('●')} synz is not running   ${chalk.dim('start it with: synz start')}`);
    return false;
  }
  const [ver, info] = await Promise.all([
    request(paths.socket, 'GET', '/version'),
    request(paths.socket, 'GET', '/info'),
  ]);
  console.log(`${chalk.green('●')} synz ${ver.body.Version} running (pid ${readPid(paths.pidFile) || '?'})`);
  console.log(`  socket       ${paths.socket}`);
  console.log(`  API version  ${ver.body.ApiVersion} (min ${ver.body.MinAPIVersion})`);
  console.log(`  phase        ${PHASE}`);
  if (info.body.SecurityOptions?.includes('name=rootless')) console.log(`  mode         rootless (no root)`);
  console.log(`  containers   ${info.body.Containers} (${info.body.ContainersRunning} running)`);
  console.log(`  images       ${info.body.Images}`);
  const on = require('../../dock/setup/autostart').status().enabled;
  console.log(`  autostart    ${on ? 'on (starts when you log in)' : chalk.dim('off (turn on: synz autostart)')}`);
  for (const w of info.body.Warnings || []) console.log(chalk.yellow(`  ${w}`));
  return true;
}

async function compat(paths, args) {
  const { runCompat, toMarkdown } = require('../../dock/compat/runner');
  let socketPath = paths.socket;
  let tmp = null;

  // No daemon running: spin up a throwaway one so the scoreboard always runs.
  if (!(await ping(socketPath))) {
    const os = require('os');
    const { DockDaemon } = require('../../dock/daemon');
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'tnc-dock-check-'));
    tmp = { daemon: new DockDaemon({ home }), home };
    await tmp.daemon.start();
    socketPath = tmp.daemon.paths.socket;
  }

  try {
    const report = await runCompat({ socketPath, home: tmp ? tmp.home : paths.home });
    const color = { pass: chalk.green, fail: chalk.red, pending: chalk.dim, early: chalk.cyan };
    console.log(chalk.bold(`\ndock check — phase ${report.phase}${tmp ? chalk.dim(' (temporary daemon)') : ''}\n`));
    for (const r of report.results) {
      const label = color[r.result](r.result.padEnd(8));
      console.log(`  ${label} ${r.phase}  ${r.id.padEnd(20)} ${chalk.dim(r.detail)}`);
    }
    const t = report.tally;
    console.log(`\n  ${chalk.green(`${t.pass || 0} pass`)}  ${chalk.red(`${t.fail || 0} fail`)}  ${t.pending || 0} pending  ${t.early || 0} early`);

    const mdIdx = args.indexOf('--md');
    if (mdIdx !== -1 && args[mdIdx + 1]) {
      fs.writeFileSync(args[mdIdx + 1], toMarkdown(report));
      console.log(chalk.dim(`  report written to ${args[mdIdx + 1]}`));
    }
    return report.ok;
  } finally {
    if (tmp) {
      await tmp.daemon.stop();
      fs.rmSync(tmp.home, { recursive: true, force: true });
    }
  }
}

async function selftest(paths) {
  if (!(await ping(paths.socket)) && !(await start(paths))) return false;
  console.log(chalk.bold(`\ndock selftest — ${process.platform}/${process.arch}\n`));
  const { runSelftest } = require('../../dock/selftest');
  const { report, file } = await runSelftest({ log: msg => console.log(`  ${msg.startsWith('✓') ? chalk.green(msg) : chalk.red(msg)}`) });
  const color = report.passed === report.total ? chalk.green : chalk.red;
  console.log(color(`\n  ${report.passed}/${report.total} checks passed`));
  console.log(chalk.dim(`  report: ${file}  (share this file)\n`));
  return report.passed === report.total;
}

function parseSize(v) {
  const m = /^(\d+(?:\.\d+)?)\s*([mg]?)b?$/i.exec(String(v || '').trim());
  if (!m) throw new Error(`invalid size "${v}" (examples: 4g, 6144m)`);
  return Math.round(parseFloat(m[1]) * (m[2].toLowerCase() === 'm' ? 1 : 1024));
}

async function configCmd(args) {
  const { readConfig, writeConfig, effective, configFile } = require('../../dock/config');
  const cfg = readConfig();
  let changed = false;
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    const val = () => { if (i + 1 >= args.length) throw new Error(`${a} needs a value`); return args[++i]; };
    if (a === '--cpus') { cfg.cpus = Math.max(1, parseInt(val(), 10)); changed = true; }
    else if (a === '--memory' || a === '-m') { cfg.memoryMB = parseSize(val()); changed = true; }
    else if (a === '--disk-size') { cfg.diskGB = parseInt(val(), 10); changed = true; }
    else if (a === '--share') {
      const p = path.resolve(val().replace(/^~(?=\/|$)/, require('os').homedir()));
      if (!fs.existsSync(p) || !fs.statSync(p).isDirectory()) throw new Error(`${p} is not a folder`);
      cfg.shares = [...new Set([...(cfg.shares || []), p])];
      changed = true;
    } else if (a === '--unshare') {
      const p = path.resolve(val());
      cfg.shares = (cfg.shares || []).filter(s => s !== p);
      changed = true;
    } else if (a === '--http-proxy' || a === '--https-proxy' || a === '--no-proxy') {
      const key = { '--http-proxy': 'http', '--https-proxy': 'https', '--no-proxy': 'noProxy' }[a];
      const v = val();
      cfg.proxy = { ...(cfg.proxy || {}) };
      if (v) {
        if (key !== 'noProxy' && !/^https?:\/\/\S+$/.test(v)) throw new Error(`${a} takes a URL like http://proxy.corp:3128`);
        cfg.proxy[key] = v;
      } else delete cfg.proxy[key];
      changed = true;
    } else if (a === '--proxy-containers') {
      const v = val();
      if (!['on', 'off'].includes(v)) throw new Error('--proxy-containers takes on or off');
      cfg.proxy = { ...(cfg.proxy || {}), containers: v === 'on' };
      changed = true;
    } else if (a === '--ca-cert') {
      const f = path.resolve(val().replace(/^~(?=\/|$)/, require('os').homedir()));
      if (!fs.existsSync(f) || !/-----BEGIN CERTIFICATE-----/.test(fs.readFileSync(f, 'utf8'))) throw new Error(`${f} is not a PEM certificate file`);
      cfg.caCerts = [...new Set([...(cfg.caCerts || []), f])];
      changed = true;
    } else if (a === '--no-ca-cert') {
      const f = path.resolve(val());
      cfg.caCerts = (cfg.caCerts || []).filter(x => x !== f);
      changed = true;
    } else if (a === '--mirror') {
      const v = val();
      if (!/^https?:\/\/[^\s/]+/.test(v)) throw new Error('--mirror takes a URL like https://mirror.gcr.io');
      cfg.registryMirrors = [...new Set([...(cfg.registryMirrors || []), v.replace(/\/+$/, '')])];
      changed = true;
    } else if (a === '--no-mirror') {
      const v = val().replace(/\/+$/, '');
      cfg.registryMirrors = (cfg.registryMirrors || []).filter(x => x !== v);
      changed = true;
    } else if (a === '--insecure-registry') {
      const v = val().toLowerCase();
      if (!/^[a-z0-9.-]+(:\d+)?$|^\[[0-9a-f:]+\](:\d+)?$/.test(v)) throw new Error('--insecure-registry takes host or host:port');
      cfg.insecureRegistries = [...new Set([...(cfg.insecureRegistries || []), v])];
      changed = true;
    } else if (a === '--no-insecure-registry') {
      const v = val().toLowerCase();
      cfg.insecureRegistries = (cfg.insecureRegistries || []).filter(x => x !== v);
      changed = true;
    } else if (a === '--credential-store') {
      const v = val();
      if (!['auto', 'file'].includes(v)) throw new Error('--credential-store takes auto (system keychain) or file');
      cfg.credentialStore = v;
      changed = true;
    } else if (a === '--credential-helper') {
      const v = val();
      const m = /^([a-z0-9.-]+(?::\d+)?)=([A-Za-z0-9._-]*)$/i.exec(v);
      if (!m) throw new Error('--credential-helper takes HOST=HELPER, e.g. 123456789.dkr.ecr.eu-west-1.amazonaws.com=ecr-login (empty HELPER removes it)');
      cfg.credentialHelpers = { ...(cfg.credentialHelpers || {}) };
      if (m[2]) cfg.credentialHelpers[m[1].toLowerCase()] = m[2]; else delete cfg.credentialHelpers[m[1].toLowerCase()];
      changed = true;
    } else if (a === '--publish-address') {
      const v = val();
      if (!require('net').isIP(v)) throw new Error(`--publish-address needs an IP address (127.0.0.1, 0.0.0.0 …), not "${v}"`);
      cfg.publishAddress = v;
      changed = true;
    } else if (a === '--trust-key') {
      const v = val();
      const m = /^([^=]+)=(.+)$/.exec(v);
      if (!m) throw new Error('--trust-key takes SCOPE=PUBLIC_KEY, e.g. ghcr.io/me/*=~/keys/tnc-sign.pub');
      const key = path.resolve(m[2].replace(/^~(?=\/|$)/, require('os').homedir()));
      if (!fs.existsSync(key) || !/PUBLIC KEY/.test(fs.readFileSync(key, 'utf8'))) throw new Error(`${key} is not a PEM public key`);
      cfg.trustPolicy = [...(cfg.trustPolicy || []).filter(r => r.scope !== m[1]), { scope: m[1], key }];
      changed = true;
    } else if (a === '--no-trust-key') {
      const v = val();
      cfg.trustPolicy = (cfg.trustPolicy || []).filter(r => r.scope !== v);
      changed = true;
    } else if (a === '--userns-remap') {
      const v = val();
      if (v !== 'off' && v !== 'default' && !/^[a-z_][a-z0-9_-]*(:[a-z_][a-z0-9_-]*)?$/i.test(v)) throw new Error('--userns-remap takes default, a user name, user:group, or off');
      if (v === 'off') delete cfg.usernsRemap; else cfg.usernsRemap = v;
      changed = true;
    } else if (a === '--reset') { for (const k of Object.keys(cfg)) delete cfg[k]; changed = true; }
    else throw new Error(`unknown option ${a} (--cpus N, --memory 8g, --disk-size GB, --share PATH, --unshare PATH, --http-proxy URL, --https-proxy URL, --no-proxy LIST, --proxy-containers on|off, --ca-cert FILE, --mirror URL, --insecure-registry HOST, --credential-store auto|file, --credential-helper HOST=NAME, --publish-address IP, --userns-remap default|USER|off, --trust-key SCOPE=KEY.pub, --no-trust-key SCOPE, --reset)`);
  }
  if (changed) writeConfig(cfg);
  const e = effective();

  const mark = (k, v) => (readConfig()[k] !== undefined ? v : `${v} ${chalk.dim('(default)')}`);
  console.log(`  cpus        ${mark('cpus', e.cpus)}`);
  console.log(`  memory      ${mark('memoryMB', `${e.memoryMB} MB`)}   ${chalk.dim('a ceiling: macOS backs only what containers use')}`);
  console.log(`  disk size   ${mark('diskGB', `${e.diskGB} GB`)}   ${chalk.dim('used when the data disk is created')}`);
  console.log(`  shared      ${[require('os').homedir(), '/private/tmp', '/private/var/folders', '/Volumes', ...e.shares].join(', ')}`);
  console.log(`  ports       ${mark('publishAddress', e.publishAddress)}   ${chalk.dim(e.publishAddress === '127.0.0.1' ? '-p without an address: this machine only' : '-p without an address: open to the network')}`);
  const p = e.proxy || {};
  const { redact } = require('../../dock/setup/diagnose');
  const orNone = v => v || chalk.dim('none');
  console.log(`  http proxy  ${orNone(p.http && redact(p.http))}`);
  console.log(`  https proxy ${orNone(p.https && redact(p.https))}${p.noProxy ? `   no proxy: ${p.noProxy}` : ''}${(p.http || p.https) && p.containers === false ? chalk.dim('   (not handed to containers)') : ''}`);
  console.log(`  CA certs    ${orNone(e.caCerts.join(', '))}`);
  console.log(`  mirrors     ${orNone(e.registryMirrors.join(', '))}`);
  console.log(`  insecure    ${orNone(e.insecureRegistries.join(', '))}`);
  if (process.platform === 'linux') console.log(`  userns remap ${orNone(e.usernsRemap)}${e.usernsRemap ? chalk.dim('   containers created from now: root is an unprivileged id range') : ''}`);
  const trust = e.trustPolicy || [];
  console.log(`  signed only ${orNone(trust.map(r => `${r.scope} (${path.basename(r.key)})`).join(', '))}`);
  console.log(`  logins in   ${e.credentialStore === 'file' ? 'auth.json' : require('../../dock/image/keychain').describe()}`);
  const helpers = Object.entries(e.credentialHelpers || {});
  if (helpers.length) console.log(`  helpers     ${helpers.map(([h, n]) => `${h} → ${n}`).join(', ')}`);
  console.log(chalk.dim(`  file: ${configFile()}`));
  if (changed) {
    const flags = args.filter(a => a.startsWith('-'));
    if (flags.some(a => ['--cpus', '--memory', '-m', '--disk-size', '--share', '--unshare', '--reset'].includes(a))) console.log(chalk.yellow('  VM settings apply when the Linux VM next boots: synz dock vm-restart (stops running containers)'));
    if (flags.some(a => /proxy|ca-cert|--reset/.test(a))) console.log(chalk.yellow('  proxy and CA settings apply when dock next starts: synz dock stop && synz dock start'));
    if (flags.includes('--userns-remap')) console.log(chalk.yellow('  userns-remap applies to containers created after dock next starts: synz dock stop && synz dock start'));
    if (flags.includes('--publish-address')) console.log(chalk.dim('  ports: applies to containers started from now on'));
    if ((p.http || p.https) && !require('../../dock/config').nodeHasEnvProxy()) {
      console.log(chalk.red(`  node ${process.version} ignores proxy settings: install Node 22.21+ or 24.5+`));
    }
  }
  return true;
}

async function autostartCmd(args) {
  const a = require('../../dock/setup/autostart');
  // `dock autostart` and `dock autostart --off` (the older form) mean on and off
  const sub = args.includes('--off') ? 'off' : args.find(x => !x.startsWith('-')) || 'on';
  try {
    if (sub === 'on') {
      for (const line of a.enable({ app: !args.includes('--no-app') })) console.log(`  ${line}`);
      console.log(chalk.green('✓ dock starts at login') + chalk.dim('   (undo: synz dock autostart off)'));
    } else if (sub === 'off') {
      for (const line of a.disable()) console.log(`  ${line}`);
      console.log(chalk.green('✓ dock no longer starts at login') + chalk.dim('   (it keeps running now; synz dock stop stops it)'));
    } else if (sub === 'status') {
      const s = a.status();
      console.log(s.enabled
        ? `${chalk.green('●')} starts at login  ${chalk.dim(s.file)}${s.app ? chalk.dim('  (with the menu-bar app)') : ''}`
        : `${chalk.dim('○')} does not start at login   ${chalk.dim('turn on: synz dock autostart on')}`);
    } else throw new Error('usage: synz dock autostart [on] [--no-app] | off | status');
    return true;
  } catch (err) {
    console.log(chalk.red(`✗ ${err.message}`));
    return false;
  }
}

async function appCmd(args) {
  const app = require('../../dock/tray/install');
  // `dock app` installs the app (or opens it when it is there); `dock app --off` removes it
  const sub = args.includes('--off') ? 'uninstall' : args.find(x => !x.startsWith('-')) || (app.installedPath() ? 'open' : 'install');
  try {
    if (sub === 'install') {
      for (const line of app.install({ log: m => console.log(chalk.dim(`  ${m}`)) })) console.log(`  ${line}`);
      console.log(chalk.green('✓ tray app installed') + chalk.dim('   (it opens at login when dock autostart is on)'));
    } else if (sub === 'uninstall') {
      for (const line of app.uninstall()) console.log(`  ${line}`);
    } else if (sub === 'open') {
      app.open();
    } else throw new Error('usage: synz dock app install | uninstall | open');
    return true;
  } catch (err) {
    console.log(chalk.red(`✗ ${err.message}`));
    return false;
  }
}

async function trayCmd() {
  const { TrayAgent } = require('../../dock/tray/agent');
  await new TrayAgent().run();
  return true;
}

async function diagnoseCmd(paths) {
  const { diagnose } = require('../../dock/setup/diagnose');
  const file = await diagnose({ paths });
  console.log(chalk.green(`✓ diagnostics bundle: ${file}`));
  console.log(chalk.dim('  attach it to a bug report; it has no registry logins, env values or proxy passwords'));
  return true;
}

async function resetCmd(paths, args) {
  const { reset } = require('../../dock/setup/diagnose');
  const all = args.includes('--all');
  const rootless = require('../../dock/paths').rootlessMode();
  if (process.platform === 'linux' && process.getuid?.() !== 0 && !rootless) throw new Error('dock runs as root on Linux: sudo synz dock reset');
  console.log(chalk.yellow(`  this deletes every container, image, volume and network, the build cache and the Linux VM disk${all ? ', plus settings and registry logins' : ''}`));
  if (!args.includes('--yes')) {
    if (!process.stdin.isTTY) throw new Error('refusing to reset without confirmation; pass --yes');
    const rl = require('readline').createInterface({ input: process.stdin, output: process.stderr });
    const answer = await new Promise(r => rl.question('Reset dock to factory defaults? [y/N] ', r));
    rl.close();
    if (!/^y(es)?$/i.test(answer.trim())) return true;
  }
  await stop(paths);
  const { spawnSync } = require('child_process');
  if (process.platform === 'darwin') {
    spawnSync(path.join(require('os').homedir(), '.tnc', 'bin', 'tnc-vz'), ['stop'], { stdio: 'ignore' });
  } else if (process.platform === 'win32') {
    const distro = require('../../dock/setup').WSL_DISTRO;
    spawnSync('wsl.exe', ['-d', distro, '-u', 'root', '--', 'sh', '-c', 'rm -rf /var/lib/tnc-dock/*'], { stdio: 'ignore' });
    spawnSync('wsl.exe', ['--terminate', distro], { stdio: 'ignore' });
  } else if (rootless) {
    // the namespace's files belong to this user's subordinate ids: remove them from inside one
    new (require('../../dock/linux/host').RootlessLinuxHost)().stop();
    spawnSync('unshare', ['--user', '--map-root-user', '--map-auto', '--', 'rm', '-rf', path.join(paths.home, 'rootless')], { stdio: 'ignore' });
  } else if (process.platform === 'linux') {
    spawnSync('sh', ['-c', 'for m in $(grep " /var/lib/tnc-dock" /proc/mounts | cut -d" " -f2 | sort -r); do umount -l "$m"; done; rm -rf /var/lib/tnc-dock'], { stdio: 'ignore' });
  }
  const removed = reset({ paths, all });
  console.log(chalk.green(`✓ synz reset (${removed.length} items removed)`));
  console.log(chalk.dim('  start again with: synz start'));
  return true;
}

async function migrateCmd(paths, args) {
  const { migrate } = require('../../dock/setup/migrate');
  const flag = name => { const i = args.indexOf(name); return i === -1 ? undefined : args[i + 1]; };
  if (!(await ping(paths.socket))) {
    console.log(chalk.red('✗ synz is not running. Start it with: synz start'));
    return false;
  }
  try {
    const r = await migrate({
      from: flag('--from'), to: `unix://${paths.socket}`,
      images: args.includes('--images'), volumes: args.includes('--volumes'),
      dryRun: args.includes('--dry-run'), overwrite: args.includes('--overwrite'),
      log: msg => console.log(chalk.dim(`  ${msg}`)),
    });
    const part = (k, x) => (x ? `${k}: ${x.moved} copied, ${x.skipped} already here` : null);
    console.log(chalk.green(`✓ ${[part('images', r.images), part('volumes', r.volumes)].filter(Boolean).join('; ')}`));
    console.log(chalk.dim('  containers are not moved: recreate them here (synz compose up / synz run)'));
    return true;
  } catch (err) {
    console.log(chalk.red(`✗ migrate failed: ${err.message}`));
    return false;
  }
}

async function uiCmd(paths, args) {
  const { startUi } = require('../../dock/ui/server');
  const flag = name => { const i = args.indexOf(name); return i === -1 ? undefined : args[i + 1]; };
  if (!(await ping(paths.socket))) {
    console.log(chalk.red('✗ synz is not running. Start it with: synz start'));
    return false;
  }
  const ui = await startUi({ socketPath: paths.socket, port: Number(flag('--port')) || 0 });
  console.log(chalk.green('✓ synz dashboard'));
  console.log(`  ${ui.url}`);
  console.log(chalk.dim('  the link carries this session\'s token; Ctrl-C stops the dashboard'));
  if (!args.includes('--no-open')) require('../../dock/tray/agent').openTarget(ui.url);
  await new Promise(resolve => {
    const stop = () => { ui.close().then(resolve); };
    process.once('SIGINT', stop);
    process.once('SIGTERM', stop);
  });
  return true;
}

async function useCmd(paths, args) {
  const { use } = require('../../dock/setup/integrate');
  try {
    for (const line of use(paths.socket, { off: args.includes('--off'), system: args.includes('--system') })) console.log(`  ${line}`);
    if (!args.includes('--off')) console.log(chalk.green('✓ tools built for other engines now use dock') + chalk.dim('   (undo: synz dock use --off)'));
    return true;
  } catch (err) {
    console.log(chalk.red(`✗ ${err.message}`));
    return false;
  }
}

async function vmRestart(paths, args) {
  if (await ping(paths.socket)) {
    const r = await request(paths.socket, 'GET', '/containers/json');
    const running = (r.body || []).map(c => c.Names[0].slice(1));
    if (running.length && !args.includes('--force')) {
      console.log(chalk.yellow(`  running containers would stop: ${running.join(', ')}`));
      console.log(chalk.dim('  stop them first, or pass --force'));
      return false;
    }
  }
  await stop(paths);
  if (process.platform === 'darwin') {
    const { spawnSync } = require('child_process');
    spawnSync(path.join(require('os').homedir(), '.tnc', 'bin', 'tnc-vz'), ['stop'], { stdio: 'ignore' });
  } else if (process.platform === 'win32') {
    const { spawnSync } = require('child_process');
    spawnSync('wsl.exe', ['--terminate', require('../../dock/setup').WSL_DISTRO], { stdio: 'ignore' });
  } else if (require('../../dock/paths').rootlessMode()) {
    new (require('../../dock/linux/host').RootlessLinuxHost)().stop();   // the namespace is the "VM" here
  }
  const ok = await start(paths);
  if (ok) console.log(chalk.dim('  the Linux VM boots with the new settings on the next command that needs it'));
  return ok;
}

async function shimCmd(paths, args) {
  const shim = require('../../dock/setup/shim');
  const action = (args[0] || 'install').toLowerCase();
  if (action === 'status') {
    shim.status();
    return true;
  }
  if (action === 'uninstall' || action === '--off') {
    console.log('Uninstalling Docker drop-in shims...');
    shim.uninstall();
    console.log(chalk.green('✓ Docker shims uninstalled'));
    return true;
  }
  if (action === 'install' || action === 'setup') {
    console.log('Installing Docker drop-in shims...');
    shim.install();
    console.log(chalk.green('✓ Docker drop-in shims installed successfully!'));
    console.log(chalk.dim('  You can now run "docker" and "docker-compose" directly in your terminal.'));
    return true;
  }
  console.log(chalk.red(`unknown shim action "${action}". Usage: synz dock shim [install|uninstall|status]`));
  return false;
}

async function foreground() {
  // Same code path as the detached daemon; blocks until SIGINT/SIGTERM.
  require('../../dock/daemon-main');
  await new Promise(() => {});
}

module.exports = {
  name:        'dock',
  description: 'dock: SYNZ container engine daemon (SYNZ Engine API)',
  usage:       'synz dock <setup|start|stop|status|check|selftest|config|use|env|vm-restart|migrate|ui|autostart|app|tray|diagnose|reset|daemon|shim>',
  requiresAuth: false,
  examples: [
    'synz dock setup',
    'synz dock start',
    'synz dock selftest',
    'synz dock check --md check.md',
    'synz dock config --memory 8g --cpus 6',
    'synz dock use',
    'synz dock shim',
    'synz dock autostart',
    'synz dock app',
  ],

  async execute(args = []) {
    const sub = (args[0] || 'status').toLowerCase();
    const paths = dockPaths();
    let ok = true;

    switch (sub) {
      case 'setup':  ok = await setupCmd(args.slice(1)); break;
      case 'start':  ok = await start(paths); break;
      case 'stop':   ok = await stop(paths); break;
      case 'status': ok = await status(paths); break;
      case 'check':  ok = await compat(paths, args.slice(1)); break;
      case 'selftest': ok = await selftest(paths); break;
      case 'daemon': await foreground(); break;
      case 'config':
        try { ok = await configCmd(args.slice(1)); } catch (err) { console.log(chalk.red(`✗ ${err.message}`)); ok = false; }
        break;
      case 'use': ok = await useCmd(paths, args.slice(1)); break;
      case 'shim': ok = await shimCmd(paths, args.slice(1)); break;
      case 'env': console.log(require('../../dock/setup/integrate').env(paths.socket)); break;
      case 'vm-restart': ok = await vmRestart(paths, args.slice(1)); break;
      case 'migrate': ok = await migrateCmd(paths, args.slice(1)); break;
      case 'ui': ok = await uiCmd(paths, args.slice(1)); break;
      case 'autostart': ok = await autostartCmd(args.slice(1)); break;
      case 'app': ok = await appCmd(args.slice(1)); break;
      case 'tray': ok = await trayCmd(); break;
      case 'diagnose': ok = await diagnoseCmd(paths); break;
      case 'reset':
        try { ok = await resetCmd(paths, args.slice(1)); } catch (err) { console.log(chalk.red(`✗ ${err.message}`)); ok = false; }
        break;
      default:
        console.log(chalk.yellow(`unknown subcommand "${sub}". Usage: ${module.exports.usage}`));
        ok = false;
    }
    if (!ok) process.exitCode = 1;
  },
};
