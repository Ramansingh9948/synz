/*
  src/dock/workspace/apps.js — the desktop apps a workspace serves, how to
  find them on this machine, and how each one connects to tnc-<name> over SSH.

    editor apps (VS Code family): opened straight onto the workspace with
      <cli> --folder-uri / --file-uri vscode-remote://ssh-remote+<host>/<path>
    agent apps (Claude desktop, Codex): they read the host from ~/.ssh/config;
      the user picks it once in the app (no CLI to do it for them)
*/

'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn, spawnSync } = require('child_process');

const APP_DIRS = () => ['/Applications', path.join(os.homedir(), 'Applications')];

/*
  kind: 'editor' opens with a remote URI; 'agent' is set up inside the app.
  apps: candidate .app bundle names, first found wins.
  cli: path inside the bundle of the command-line launcher (editors).
  extDir: where the app keeps extensions (to check for an SSH extension).
*/
const APPS = {
  cursor:      { label: 'Cursor', kind: 'editor', apps: ['Cursor.app'], cli: 'Contents/Resources/app/bin/cursor', extDir: '.cursor/extensions', builtinSsh: true },
  antigravity: { label: 'Antigravity IDE', kind: 'editor', apps: ['Antigravity IDE.app'], cli: 'Contents/Resources/app/bin/antigravity-ide', extDir: '.antigravity-ide/extensions', builtinSsh: true },
  vscode:      { label: 'VS Code', kind: 'editor', apps: ['Visual Studio Code.app'], cli: 'Contents/Resources/app/bin/code', extDir: '.vscode/extensions', builtinSsh: false },
  claude:      { label: 'Claude desktop', kind: 'agent', apps: ['Claude.app'] },
  codex:       { label: 'Codex app', kind: 'agent', apps: ['Codex.app'] },
};

function findBundle(names, dirs = APP_DIRS()) {
  for (const d of dirs) for (const n of names) {
    const p = path.join(d, n);
    if (fs.existsSync(p)) return p;
  }
  return null;
}

function cliIn(bundle, rel) {
  if (!bundle || !rel) return null;
  const direct = path.join(bundle, rel);
  if (fs.existsSync(direct)) return direct;
  // forks rename their launcher; take the one executable in bin/
  const bin = path.dirname(direct);
  try {
    const exe = fs.readdirSync(bin).filter(f => !f.includes('.') && fs.statSync(path.join(bin, f)).isFile());
    if (exe.length === 1) return path.join(bin, exe[0]);
  } catch (_) {}
  return null;
}

function hasSshExtension(extDir) {
  try {
    return fs.readdirSync(path.join(os.homedir(), extDir)).some(e => /remote-ssh|open-remote-ssh/i.test(e));
  } catch (_) {
    return false;
  }
}

// Status of every known app: { id, label, kind, bundle, cli, ready, note }
function detectApps({ dirs } = {}) {
  const out = [];
  for (const [id, a] of Object.entries(APPS)) {
    const bundle = findBundle(a.apps, dirs);
    const app = { id, label: a.label, kind: a.kind, bundle, cli: null, ready: false, note: '' };
    if (!bundle) {
      app.note = id === 'antigravity' && findBundle(['Antigravity.app'], dirs)
        ? 'only the Antigravity agent manager is installed; it has no SSH. Install Antigravity IDE into /Applications'
        : 'not installed';
    } else if (a.kind === 'editor') {
      app.cli = cliIn(bundle, a.cli);
      const ext = a.builtinSsh || hasSshExtension(a.extDir);
      app.ready = !!app.cli && ext;
      app.note = !app.cli ? 'command-line launcher not found in the app'
        : ext ? 'opens straight onto the workspace' : 'install the "Remote - SSH" extension first';
    } else {
      app.ready = true;
      app.note = id === 'claude' ? 'Code tab → environment picker → SSH → pick the host'
        : 'Settings → Connections → enable the host → pick a folder';
    }
    out.push(app);
  }
  return out;
}

// vscode-remote URI for a folder (or .code-workspace file) inside the workspace
function remoteUri(host, p) {
  return `vscode-remote://ssh-remote+${host}${p.startsWith('/') ? p : `/${p}`}`;
}

// Launches an editor app onto the workspace. Returns the argv used.
function openEditor(app, host, target) {
  const isFile = target.endsWith('.code-workspace');
  const argv = [isFile ? '--file-uri' : '--folder-uri', remoteUri(host, target), '--new-window'];
  const child = spawn(app.cli, argv, { detached: true, stdio: 'ignore' });
  child.unref();
  return [app.cli, ...argv];
}

// Opens a desktop app (agent apps have no remote CLI; this just brings them up).
function launchApp(bundle) {
  if (process.platform === 'darwin') spawnSync('open', [bundle]);
}

module.exports = { APPS, detectApps, remoteUri, openEditor, launchApp, findBundle, cliIn };
