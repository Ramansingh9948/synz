/*
  src/dock/tray/install.js — `synz app install | uninstall | open`.

    macOS    ~/Applications/SYNZ.app, a menu-bar app (native/tnc-tray/main.swift).
             Taken from the runtime (~/.synz/bin/SYNZ.app or SYNZ.app, installed by
             `synz setup`), or built from source when swiftc is here.
    Windows  %LOCALAPPDATA%\SYNZ\: tray.ps1 plus a hidden launcher, with a
             Start menu entry; an icon in the notification area.
    Linux    no tray: a launcher in the applications menu that opens the
             dashboard, `synz ui`.

  The app runs `synz tray` (agent.js) with this node and this copy
  of synz, written to agent.json next to it. Installers that bundle their
  own node (native/installer) ship the app with node and the CLI inside.
*/

'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync, spawn } = require('child_process');

const ROOT = path.join(__dirname, '..', '..', '..');
const CLI = path.join(ROOT, 'bin', 'synz.js');
const SOURCE = path.join(ROOT, 'native', 'tnc-tray');

const macTarget = () => process.env.SYNZ_APP_DIR || process.env.TNC_APP_DIR || path.join(os.homedir(), 'Applications', 'SYNZ.app');
const winDir = () => process.env.SYNZ_APP_DIR || process.env.TNC_APP_DIR || path.join(process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local'), 'SYNZ');
const linuxData = () => process.env.XDG_DATA_HOME || path.join(os.homedir(), '.local', 'share');
const linuxDesktop = () => path.join(linuxData(), 'applications', 'synz.desktop');
const linuxIcon = () => path.join(linuxData(), 'icons', 'hicolor', '256x256', 'apps', 'synz.png');
const winMenuEntry = () => path.join(process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming'), 'Microsoft', 'Windows', 'Start Menu', 'Programs', 'SYNZ.vbs');

// The applications-menu entry on Linux: opens the dashboard.
function linuxLauncher(node = process.execPath, cli = CLI) {
  const q = s => `"${String(s).replace(/(["\\`$])/g, '\\$1')}"`;
  return ['[Desktop Entry]', 'Type=Application', 'Name=SYNZ', 'GenericName=Container dashboard',
    'Comment=SYNZ container engine: containers, images, logs and settings', `Exec=${q(node)} ${q(cli)} dock ui`,
    'Icon=synz', 'Terminal=false', 'Categories=Development;', 'Keywords=SYNZ;dock;containers;', ''].join('\n');
}

function agentConfig() {
  return JSON.stringify({ node: process.execPath, cli: CLI }, null, 2) + '\n';
}

// A prebuilt app from the runtime bundle, else a fresh build from native/tnc-tray.
function findMacApp(log) {
  const synzDir = process.env.SYNZ_HOME || path.join(os.homedir(), '.synz');
  for (const name of ['SYNZ.app', 'SYNZ.app']) {
    const prebuilt = path.join(synzDir, 'bin', name);
    if (fs.existsSync(path.join(prebuilt, 'Contents', 'MacOS', 'thinknsh-tray'))) return prebuilt;
  }
  const script = path.join(SOURCE, 'build-macos.sh');
  if (fs.existsSync(script) && spawnSync('xcrun', ['--find', 'swiftc'], { stdio: 'ignore' }).status === 0) {
    const out = fs.mkdtempSync(path.join(os.tmpdir(), 'synz-tray-'));
    log?.('building the menu-bar app from source (swiftc)');
    const r = spawnSync('bash', [script, out], { encoding: 'utf8' });
    if (r.status !== 0) throw new Error(`building the app failed: ${(r.stderr || r.stdout).trim().split('\n').slice(-3).join(' ')}`);
    return path.join(out, 'SYNZ.app');
  }
  throw new Error('the menu-bar app is not in this runtime: run synz setup again, or install Xcode command line tools to build it');
}

function winLauncher(dir) {
  const q = s => s.replace(/"/g, '""');
  const ps1 = path.join(dir, 'tray.ps1');
  return `' synz dock tray (written by synz app install)\r
Set sh = CreateObject("WScript.Shell")\r
sh.Run "powershell.exe -NoProfile -WindowStyle Hidden -ExecutionPolicy Bypass -File ""${q(ps1)}"" -Node ""${q(process.execPath)}"" -Cli ""${q(CLI)}""", 0, False\r
`;
}

// TNC Dock, the earlier macOS menu-bar app: removed when this one is installed, so there is one icon.
function removeEarlierApp(out) {
  const old = path.join(os.homedir(), 'Applications', 'TNC Dock.app');
  const agent = path.join(os.homedir(), 'Library', 'LaunchAgents', 'com.thinkncollab.dock.menubar.plist');
  if (fs.existsSync(agent)) {
    spawnSync('launchctl', ['bootout', `gui/${process.getuid()}/com.thinkncollab.dock.menubar`], { stdio: 'ignore' });
    fs.rmSync(agent, { force: true });
  }
  if (fs.existsSync(old)) {
    spawnSync('pkill', ['-f', `${old}/Contents/MacOS/`], { stdio: 'ignore' });
    fs.rmSync(old, { recursive: true, force: true });
    out.push(`removed the earlier menu bar app (${old})`);
  }
}

function install({ log } = {}) {
  const out = [];
  if (process.platform === 'darwin') {
    removeEarlierApp(out);
    const src = findMacApp(log);
    const dest = macTarget();
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    spawnSync('pkill', ['-f', `${dest}/Contents/MacOS/thinknsh-tray`], { stdio: 'ignore' });
    fs.rmSync(dest, { recursive: true, force: true });
    const r = spawnSync('ditto', [src, dest], { encoding: 'utf8' });
    if (r.status !== 0) throw new Error(`copying the app: ${r.stderr.trim()}`);
    fs.writeFileSync(path.join(dest, 'Contents', 'Resources', 'agent.json'), agentConfig());
    out.push(`menu-bar app: ${dest}`);
  } else if (process.platform === 'win32') {
    const dir = winDir();
    fs.mkdirSync(dir, { recursive: true });
    fs.copyFileSync(path.join(SOURCE, 'tray.ps1'), path.join(dir, 'tray.ps1'));
    const ico = path.join(ROOT, 'native', 'brand', 'tnc.ico');
    if (fs.existsSync(ico)) fs.copyFileSync(ico, path.join(dir, 'tnc.ico'));
    fs.writeFileSync(path.join(dir, 'SYNZ.vbs'), winLauncher(dir));
    fs.mkdirSync(path.dirname(winMenuEntry()), { recursive: true });
    fs.copyFileSync(path.join(dir, 'SYNZ.vbs'), winMenuEntry());
    out.push(`tray app: ${dir} (Start menu: SYNZ)`);
  } else if (process.platform === 'linux') {
    fs.mkdirSync(path.dirname(linuxIcon()), { recursive: true });
    fs.copyFileSync(path.join(ROOT, 'native', 'brand', 'tnc-256.png'), linuxIcon());
    fs.mkdirSync(path.dirname(linuxDesktop()), { recursive: true });
    fs.writeFileSync(linuxDesktop(), linuxLauncher(), { mode: 0o755 });
    out.push(`applications menu: SYNZ opens the dashboard (${linuxDesktop()})`);
    return out;
  } else {
    throw new Error(`there is no desktop app for ${process.platform}; the dashboard is synz ui`);
  }
  const autostart = require('../setup/autostart');
  if (autostart.status().enabled) out.push(...autostart.enableApp());
  open();
  return out;
}

function installedPath() {
  if (process.platform === 'darwin') return fs.existsSync(macTarget()) ? macTarget() : require('../setup/autostart').appBundle();
  if (process.platform === 'win32') { const f = path.join(winDir(), 'SYNZ.vbs'); return fs.existsSync(f) ? f : null; }
  if (process.platform === 'linux') return fs.existsSync(linuxDesktop()) ? linuxDesktop() : null;
  return null;
}

function open() {
  const p = installedPath();
  if (!p) throw new Error('the tray app is not installed: synz app install');
  if (process.platform === 'darwin') spawn('open', [p], { stdio: 'ignore', detached: true }).unref();
  else if (process.platform === 'linux') spawn(process.execPath, [CLI, 'dock', 'ui'], { stdio: 'ignore', detached: true }).unref();
  else spawn('wscript.exe', [p], { stdio: 'ignore', detached: true }).unref();
}

function uninstall() {
  const out = [];
  if (process.platform === 'darwin') {
    const dest = macTarget();
    spawnSync('pkill', ['-f', `${dest}/Contents/MacOS/thinknsh-tray`], { stdio: 'ignore' });
    if (fs.existsSync(dest)) { fs.rmSync(dest, { recursive: true, force: true }); out.push(`removed ${dest}`); }
  } else if (process.platform === 'linux') {
    for (const p of [linuxDesktop(), linuxIcon()]) if (fs.existsSync(p)) { fs.rmSync(p, { force: true }); out.push(`removed ${p}`); }
  } else if (process.platform === 'win32') {
    for (const p of [winDir(), winMenuEntry()]) if (fs.existsSync(p)) { fs.rmSync(p, { recursive: true, force: true }); out.push(`removed ${p}`); }
  }
  const autostart = require('../setup/autostart');
  if (autostart.status().app) { fs.rmSync(path.join(path.dirname(autostart.status().file), `${autostart.APP_LABEL}.plist`), { force: true }); out.push('removed the login item of the app'); }
  if (!out.length) out.push('the tray app was not installed');
  return out;
}

module.exports = { install, uninstall, open, installedPath, winLauncher, linuxLauncher };
