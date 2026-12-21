/*
  src/dock/setup/autostart.js — start synz when you log in, and keep it running.

    macOS    LaunchAgent ~/Library/LaunchAgents/com.synz.dock.plist
             (RunAtLoad, restarted after a crash; a clean `synz stop` stays stopped)
             plus com.synz.dock.app for the menu-bar app when it is installed
    Linux    systemd system unit /etc/systemd/system/synz-dock.service (dock runs as root)
    Windows  a hidden launcher in the Startup folder of this user

  Tools that talk to the engine socket directly (editors, testcontainers,
  the engine CLI) then find it running without a synz command first.
  The files name this machine's node binary and this copy of synz: run
  `synz autostart on` again after moving either.
*/

'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const { dockPaths } = require('../paths');

const LABEL = 'com.synz.engine';
const APP_LABEL = 'com.synz.engine.app';
const UNIT = 'synz.service';
const DAEMON_MAIN = path.join(__dirname, '..', 'daemon-main.js');

// Overridable so tests never touch the real login items.
const launchAgentsDir = () => process.env.SYNZ_LAUNCH_AGENTS_DIR || process.env.TNC_LAUNCH_AGENTS_DIR || path.join(os.homedir(), 'Library', 'LaunchAgents');
// Rootless (a normal user on Linux): a systemd user service instead of a system one.
const userService = () => process.platform === 'linux' && require('../paths').rootlessMode();
const systemdDir = () => process.env.SYNZ_SYSTEMD_DIR || process.env.TNC_SYSTEMD_DIR || (userService() ? path.join(process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config'), 'systemd', 'user') : '/etc/systemd/system');
const systemctl = args => (userService() ? ['--user', ...args] : args);
const startupDir = () => process.env.SYNZ_STARTUP_DIR || process.env.TNC_STARTUP_DIR
  || path.join(process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming'), 'Microsoft', 'Windows', 'Start Menu', 'Programs', 'Startup');
const dryRun = () => (process.env.SYNZ_AUTOSTART_DRY_RUN || process.env.TNC_AUTOSTART_DRY_RUN) === '1';

const xml = s => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

// Variables the daemon needs from the login shell: PATH (tnc-vz, tar, …) and a non-default home.
function daemonEnvironment(env = process.env) {
  const out = { PATH: env.PATH || '/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin' };
  for (const k of [
    'SYNZ_ENGINE_HOME', 'SYNZ_BUILDKIT', 'SYNZ_INSECURE_REGISTRIES', 'SYNZ_SHIM', 'SYNZ_BUSYBOX', 'SYNZ_SOCKET',
    'SYNZ_DOCK_HOME', 'SYNZ_DOCK_BUILDKIT', 'SYNZ_DOCK_INSECURE_REGISTRIES', 'SYNZ_DOCK_SOCKET',
    'TNC_DOCK_HOME', 'TNC_DOCK_BUILDKIT', 'TNC_DOCK_INSECURE_REGISTRIES', 'TNC_SHIM', 'TNC_BUSYBOX', 'TNC_DOCK_SOCKET',
  ]) if (env[k]) out[k] = env[k];
  return out;
}

function plist({ label, program, logFile, env, keepAlive = true }) {
  const args = program.map(a => `    <string>${xml(a)}</string>`).join('\n');
  const envXml = Object.entries(env || {}).map(([k, v]) => `    <key>${xml(k)}</key><string>${xml(v)}</string>`).join('\n');
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>${xml(label)}</string>
  <key>ProgramArguments</key>
  <array>
${args}
  </array>
  <key>RunAtLoad</key><true/>
${keepAlive ? '  <key>KeepAlive</key>\n  <dict><key>SuccessfulExit</key><false/></dict>\n  <key>ThrottleInterval</key><integer>10</integer>\n' : ''}  <key>ProcessType</key><string>${keepAlive ? 'Background' : 'Interactive'}</string>
${logFile ? `  <key>StandardOutPath</key><string>${xml(logFile)}</string>\n  <key>StandardErrorPath</key><string>${xml(logFile)}</string>\n` : ''}${envXml ? `  <key>EnvironmentVariables</key>\n  <dict>\n${envXml}\n  </dict>\n` : ''}</dict>
</plist>
`;
}

function systemdUnit({ node, main, env, user = false }) {
  const envLines = Object.entries(env).map(([k, v]) => `Environment="${k}=${String(v).replace(/"/g, '\\"')}"`).join('\n');
  return `[Unit]
Description=SYNZ container engine
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
ExecStart="${node}" "${main}"
Restart=on-failure
RestartSec=5
KillMode=process
TimeoutStopSec=30
${user ? 'Delegate=yes\n' : ''}${envLines}

[Install]
WantedBy=${user ? 'default.target' : 'multi-user.target'}
`;
}

// Windows: the Startup folder runs this hidden (no console window), output to the daemon log.
function windowsLauncher({ node, main, logFile }) {
  const q = s => s.replace(/"/g, '""');
  return `' SYNZ dock: starts the engine at login (written by synz autostart on)\r
Set sh = CreateObject("WScript.Shell")\r
sh.Run "cmd /c """"${q(node)}"" ""${q(main)}"" >> ""${q(logFile)}"" 2>&1""", 0, False\r
`;
}

function run(cmd, args) {
  if (dryRun()) return { status: 0, stdout: '', stderr: '' };
  return spawnSync(cmd, args, { encoding: 'utf8' });
}

// The menu-bar app, when installed: ~/Applications or /Applications.
function appBundle() {
  for (const dir of [path.join(os.homedir(), 'Applications'), '/Applications']) {
    for (const name of ['SYNZ.app', 'SYNZ.app']) {
      const p = path.join(dir, name);
      if (fs.existsSync(path.join(p, 'Contents', 'MacOS'))) return p;
    }
  }
  return null;
}

function files(platform = process.platform) {
  if (platform === 'darwin') return { daemon: path.join(launchAgentsDir(), `${LABEL}.plist`), app: path.join(launchAgentsDir(), `${APP_LABEL}.plist`) };
  if (platform === 'linux') return { daemon: path.join(systemdDir(), UNIT) };
  if (platform === 'win32') return { daemon: path.join(startupDir(), 'synz-dock.vbs'), app: path.join(startupDir(), 'SYNZ-tray.vbs') };
  return {};
}

/*
  (Re)loads the daemon's LaunchAgent. bootout returns before launchd has let
  go of the job, and a bootstrap right after it fails with "5: Input/output
  error", leaving dock not running: wait until the job is gone, and retry.
*/
function reloadLaunchAgent(uid, plistFile) {
  const target = `gui/${uid}/${LABEL}`;
  run('launchctl', ['bootout', target]);
  for (let i = 0; i < 50 && run('launchctl', ['print', target]).status === 0; i++) sleepMs(100);
  let r;
  for (let attempt = 0; attempt < 5; attempt++) {
    r = run('launchctl', ['bootstrap', `gui/${uid}`, plistFile]);
    if (r.status === 0 || /already/i.test(r.stderr || '')) return;
    sleepMs(500);
  }
  throw new Error(`launchctl bootstrap: ${(r.stderr || '').trim()}`);
}

function sleepMs(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/*
  Only the tray app's login item (dock app install): the daemon's own entry
  is left alone, so installing the app never restarts the engine.
*/
function enableApp({ platform = process.platform } = {}) {
  const f = files(platform);
  if (platform === 'darwin') {
    const bundle = appBundle();
    if (!bundle) return [];
    fs.mkdirSync(path.dirname(f.app), { recursive: true });
    fs.writeFileSync(f.app, plist({ label: APP_LABEL, program: ['/usr/bin/open', '-a', bundle], keepAlive: false }));
    return [`menu-bar app: opens at login (${bundle})`];
  }
  if (platform === 'win32') {
    const appBase = process.env.SYNZ_APP_DIR || process.env.TNC_APP_DIR || path.join(process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local'), 'SYNZ');
    const tray = path.join(appBase, 'SYNZ.vbs');
    if (!fs.existsSync(tray)) return [];
    fs.mkdirSync(path.dirname(f.app), { recursive: true });
    fs.copyFileSync(tray, f.app);
    return [`tray app: opens at login (${f.app})`];
  }
  return [];
}

/*
  Turns auto-start on. Returns lines describing what was set up.
  opts.app: also start the menu-bar app at login (macOS, when installed; default true).
*/
function enable({ platform = process.platform, node = process.execPath, app = true } = {}) {
  const paths = dockPaths();
  const env = daemonEnvironment();
  const f = files(platform);
  const out = [];
  if (platform === 'darwin') {
    fs.mkdirSync(path.dirname(f.daemon), { recursive: true });
    fs.writeFileSync(f.daemon, plist({ label: LABEL, program: [node, DAEMON_MAIN], logFile: paths.logFile, env }));
    reloadLaunchAgent(process.getuid(), f.daemon);
    out.push(`daemon: starts at login (${f.daemon})`);
    const bundle = appBundle();
    if (app && bundle) {
      fs.writeFileSync(f.app, plist({ label: APP_LABEL, program: ['/usr/bin/open', '-a', bundle], keepAlive: false }));
      out.push(`menu-bar app: opens at login (${bundle})`);
    } else if (fs.existsSync(f.app)) fs.rmSync(f.app);
  } else if (platform === 'linux') {
    const user = userService();
    if (process.getuid && process.getuid() !== 0 && !user && !(process.env.SYNZ_SYSTEMD_DIR || process.env.TNC_SYSTEMD_DIR)) throw new Error('the system engine runs as root: sudo synz autostart on');
    fs.mkdirSync(path.dirname(f.daemon), { recursive: true });
    fs.writeFileSync(f.daemon, systemdUnit({ node, main: DAEMON_MAIN, env, user }));
    const reload = run('systemctl', systemctl(['daemon-reload']));
    if (reload.status !== 0) throw new Error(`systemctl daemon-reload: ${(reload.stderr || '').trim()}`);
    const r = run('systemctl', systemctl(['enable', UNIT]));
    if (r.status !== 0) throw new Error(`systemctl enable: ${(r.stderr || '').trim()}`);
    out.push(user
      ? `daemon: systemd user service ${UNIT}, starts when you log in (${f.daemon}); to start at boot without a login: loginctl enable-linger ${os.userInfo().username}`
      : `daemon: systemd unit ${UNIT}, starts at boot (${f.daemon})`);
  } else if (platform === 'win32') {
    fs.mkdirSync(path.dirname(f.daemon), { recursive: true });
    fs.writeFileSync(f.daemon, windowsLauncher({ node, main: DAEMON_MAIN, logFile: paths.logFile }));
    out.push(`daemon: starts at login (${f.daemon})`);
    const appBase = process.env.SYNZ_APP_DIR || process.env.TNC_APP_DIR || path.join(process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local'), 'SYNZ');
    const tray = path.join(appBase, 'SYNZ.vbs');
    if (app && fs.existsSync(tray)) {
      fs.copyFileSync(tray, f.app);
      out.push(`tray app: opens at login (${f.app})`);
    } else if (fs.existsSync(f.app)) fs.rmSync(f.app);
  } else {
    throw new Error(`auto-start is not available on ${platform}`);
  }
  return out;
}

function disable({ platform = process.platform } = {}) {
  const f = files(platform);
  const out = [];
  if (platform === 'darwin') {
    // bootout would stop the running daemon too: only remove the files, so the
    // engine keeps running now and simply is not started at the next login.
    for (const file of [f.daemon, f.app]) if (fs.existsSync(file)) { fs.rmSync(file); out.push(`removed ${file}`); }
  } else if (platform === 'linux') {
    if (fs.existsSync(f.daemon)) {
      run('systemctl', systemctl(['disable', UNIT]));
      fs.rmSync(f.daemon);
      run('systemctl', systemctl(['daemon-reload']));
      out.push(`removed ${f.daemon}`);
    }
  } else if (platform === 'win32') {
    for (const file of [f.daemon, f.app]) if (fs.existsSync(file)) { fs.rmSync(file); out.push(`removed ${file}`); }
  }
  if (!out.length) out.push('auto-start was not on');
  return out;
}

function status({ platform = process.platform } = {}) {
  const f = files(platform);
  return { enabled: !!(f.daemon && fs.existsSync(f.daemon)), app: !!(f.app && fs.existsSync(f.app)), file: f.daemon || null };
}

/*
  Starts the daemon through its login item when that exists, so the copy
  that runs is the managed one (restarted after a crash). Returns true when
  the service manager took the request.
*/
function kickstart({ platform = process.platform } = {}) {
  const st = status({ platform });
  if (!st.enabled || dryRun()) return false;
  // Only a login item that runs the daemon itself (an older one ran `dock start`, which
  // would hand the start back here), and never from inside that login item.
  try { if (!fs.readFileSync(st.file, 'utf8').includes('daemon-main.js')) return false; } catch (_) { return false; }
  if (process.env.XPC_SERVICE_NAME === LABEL || process.env.INVOCATION_ID) return false;
  if (platform === 'darwin') return run('launchctl', ['kickstart', `gui/${process.getuid()}/${LABEL}`]).status === 0;
  if (platform === 'linux') return run('systemctl', systemctl(['start', UNIT])).status === 0;
  return false;
}

module.exports = { enable, enableApp, disable, status, kickstart, plist, systemdUnit, windowsLauncher, daemonEnvironment, appBundle, LABEL, APP_LABEL, UNIT };
