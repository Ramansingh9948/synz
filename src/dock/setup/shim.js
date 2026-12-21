/*
  src/dock/setup/shim.js — Drop-in Docker CLI & Socket Shims.

  Provides seamless drop-in compatibility for external scripts, tools and CI runners
  that expect `docker` and `docker-compose` binaries or standard sockets:
    1. Executable wrapper scripts for `docker` and `docker-compose` in ~/.synz/bin
       and /usr/local/bin (when writable or with sudo).
    2. User-level Docker socket symlink (~/.docker/run/docker.sock → dock.sock)
       which requires NO sudo.
    3. Shell PATH integration (~/.zshrc, ~/.bashrc).
*/

'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const { dockPaths } = require('../paths');

const SYNZ_BIN = path.join(os.homedir(), '.synz', 'bin');
const USER_DOCKER_DIR = path.join(os.homedir(), '.docker', 'run');
const USER_DOCKER_SOCK = path.join(USER_DOCKER_DIR, 'docker.sock');
const SYSTEM_BIN = '/usr/local/bin';
const SHELL_RC_FILES = ['.zshrc', '.bashrc', '.profile'].map(f => path.join(os.homedir(), f));

function isExecutable(filePath) {
  try {
    const s = fs.statSync(filePath);
    return s.isFile() && (s.mode & 0o111) !== 0;
  } catch (_) {
    return false;
  }
}

function resolveCliPath() {
  // If synz is in /usr/local/bin or on PATH, use "synz". Otherwise resolve absolute path.
  const r = spawnSync('which', ['synz'], { encoding: 'utf8' });
  if (r.status === 0 && r.stdout.trim()) {
    return 'synz';
  }
  const mainEntry = path.resolve(__dirname, '../../../bin/synz.js');
  return `"${process.execPath}" "${mainEntry}"`;
}

function generatePosixShim(cmd = 'synz') {
  return `#!/bin/sh
# SYNZ drop-in Docker replacement shim
export SYNZ_DOCKER_SHIM=1
${cmd === 'docker-compose' ? 'export SYNZ_DOCKER_COMPOSE=1\n' : ''}if [ -n "$SYNZ_BIN" ]; then
  exec "$SYNZ_BIN" ${cmd === 'docker-compose' ? 'compose ' : ''}"$@"
elif command -v synz >/dev/null 2>&1; then
  exec synz ${cmd === 'docker-compose' ? 'compose ' : ''}"$@"
else
  exec "${process.execPath}" "${path.resolve(__dirname, '../../../bin/synz.js')}" ${cmd === 'docker-compose' ? 'compose ' : ''}"$@"
fi
`;
}

function generateWindowsShim(cmd = 'synz') {
  return `@echo off
rem SYNZ drop-in Docker replacement shim for Windows
set SYNZ_DOCKER_SHIM=1
synz ${cmd === 'docker-compose' ? 'compose ' : ''}%*
`;
}

function linkUserSocket(socketPath) {
  try {
    fs.mkdirSync(USER_DOCKER_DIR, { recursive: true });
    let current = null;
    try { current = fs.readlinkSync(USER_DOCKER_SOCK); } catch (_) {}
    if (current === socketPath) return { ok: true, msg: `${USER_DOCKER_SOCK} → synz.sock (already linked)` };

    if (fs.existsSync(USER_DOCKER_SOCK) || current) {
      fs.unlinkSync(USER_DOCKER_SOCK);
    }
    fs.symlinkSync(socketPath, USER_DOCKER_SOCK);
    return { ok: true, msg: `${USER_DOCKER_SOCK} → synz.sock` };
  } catch (err) {
    return { ok: false, msg: `could not link ${USER_DOCKER_SOCK}: ${err.message}` };
  }
}

function unlinkUserSocket() {
  try {
    if (fs.existsSync(USER_DOCKER_SOCK)) {
      fs.unlinkSync(USER_DOCKER_SOCK);
      return { ok: true, msg: `${USER_DOCKER_SOCK} removed` };
    }
  } catch (_) {}
  return { ok: true, msg: 'user socket already clean' };
}

function ensurePathInShellRc() {
  const exportLine = `export PATH="${SYNZ_BIN}:$PATH"`;
  const results = [];
  for (const rc of SHELL_RC_FILES) {
    if (!fs.existsSync(rc)) continue;
    try {
      const content = fs.readFileSync(rc, 'utf8');
      if (!content.includes(SYNZ_BIN)) {
        fs.appendFileSync(rc, `\n# SYNZ shims\n${exportLine}\n`);
        results.push(`added ~/.synz/bin to PATH in ${path.basename(rc)}`);
      }
    } catch (_) {}
  }
  return results;
}

function install({ log = console.log } = {}) {
  const isWin = process.platform === 'win32';
  fs.mkdirSync(SYNZ_BIN, { recursive: true });

  const paths = dockPaths();
  const sockResult = linkUserSocket(paths.socket);
  if (sockResult.ok) log(`  ✓ ${sockResult.msg}`);
  else log(`  ! ${sockResult.msg}`);

  // 1. Install user-level shims in ~/.synz/bin
  if (isWin) {
    fs.writeFileSync(path.join(SYNZ_BIN, 'docker.cmd'), generateWindowsShim('synz'));
    fs.writeFileSync(path.join(SYNZ_BIN, 'docker-compose.cmd'), generateWindowsShim('docker-compose'));
    log(`  ✓ installed Windows shims: ${path.join(SYNZ_BIN, 'docker.cmd')} & docker-compose.cmd`);
  } else {
    const dockerShim = path.join(SYNZ_BIN, 'docker');
    const composeShim = path.join(SYNZ_BIN, 'docker-compose');
    fs.writeFileSync(dockerShim, generatePosixShim('synz'), { mode: 0o755 });
    fs.writeFileSync(composeShim, generatePosixShim('docker-compose'), { mode: 0o755 });
    log(`  ✓ installed CLI shims: ${dockerShim} & ${composeShim}`);
  }

  // 2. Try to link to /usr/local/bin if writable or accessible
  if (!isWin) {
    try {
      const sysDocker = path.join(SYSTEM_BIN, 'docker');
      const sysCompose = path.join(SYSTEM_BIN, 'docker-compose');
      const canWriteSystem = (() => {
        try {
          fs.accessSync(SYSTEM_BIN, fs.constants.W_OK);
          return true;
        } catch (_) {
          return false;
        }
      })();

      if (canWriteSystem) {
        try { fs.unlinkSync(sysDocker); } catch (_) {}
        fs.symlinkSync(path.join(SYNZ_BIN, 'docker'), sysDocker);
        try { fs.unlinkSync(sysCompose); } catch (_) {}
        fs.symlinkSync(path.join(SYNZ_BIN, 'docker-compose'), sysCompose);
        log(`  ✓ linked to system PATH: ${sysDocker} & ${sysCompose}`);
      } else {
        log(`  ℹ ${SYSTEM_BIN} requires sudo; ~/.synz/bin shims will be used instead`);
      }
    } catch (_) {}
  }

  // 3. Shell RC integration
  const rcUpdates = ensurePathInShellRc();
  for (const r of rcUpdates) log(`  ✓ ${r}`);

  return true;
}

function uninstall({ log = console.log } = {}) {
  const isWin = process.platform === 'win32';
  unlinkUserSocket();

  const toRemove = isWin
    ? [path.join(SYNZ_BIN, 'docker.cmd'), path.join(SYNZ_BIN, 'docker-compose.cmd')]
    : [path.join(SYNZ_BIN, 'docker'), path.join(SYNZ_BIN, 'docker-compose'), path.join(SYSTEM_BIN, 'docker'), path.join(SYSTEM_BIN, 'docker-compose')];

  for (const p of toRemove) {
    try {
      if (fs.existsSync(p)) {
        fs.unlinkSync(p);
        log(`  ✓ removed ${p}`);
      }
    } catch (_) {}
  }
  return true;
}

function status({ log = console.log } = {}) {
  const isWin = process.platform === 'win32';
  const paths = dockPaths();

  log('Docker Drop-in Compatibility Status:');

  // Check socket
  let userSockTarget = null;
  try { userSockTarget = fs.readlinkSync(USER_DOCKER_SOCK); } catch (_) {}
  const sockOk = userSockTarget === paths.socket;
  log(`  User Socket:   ${USER_DOCKER_SOCK} ${sockOk ? '✓ (points to dock)' : userSockTarget ? `(points to ${userSockTarget})` : '○ (not linked)'}`);

  // Check which docker
  const rDocker = spawnSync(isWin ? 'where' : 'which', ['docker'], { encoding: 'utf8' });
  const dockerPath = rDocker.status === 0 ? rDocker.stdout.trim().split('\n')[0] : null;
  log(`  docker CLI:    ${dockerPath ? `✓ found at ${dockerPath}` : '○ not found on PATH'}`);

  // Check which docker-compose
  const rCompose = spawnSync(isWin ? 'where' : 'which', ['docker-compose'], { encoding: 'utf8' });
  const composePath = rCompose.status === 0 ? rCompose.stdout.trim().split('\n')[0] : null;
  log(`  docker-compose:${composePath ? `✓ found at ${composePath}` : '○ not found on PATH'}`);

  const inPath = (process.env.PATH || '').split(path.delimiter).includes(SYNZ_BIN);
  log(`  ~/.synz/bin:   ${inPath ? '✓ present in $PATH' : '○ not yet in current $PATH (restart terminal or source ~/.zshrc)'}`);
}

module.exports = {
  install,
  uninstall,
  status,
  linkUserSocket,
  unlinkUserSocket,
  USER_DOCKER_SOCK,
  SYNZ_BIN,
  TNC_BIN: SYNZ_BIN,
};
