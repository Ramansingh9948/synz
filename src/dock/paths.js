/*
  src/dock/paths.js — Single source of truth for every file SYNZ owns.

  Default home: ~/.synz/engine   (override with SYNZ_ENGINE_HOME, used by tests)

  Linux: SYNZ runs as root, so with the default home its socket is
  /run/synz/synz.sock (folder 0755, socket shared with the synz group)
  rather than root's home: every user's CLI and tools find the same engine.
  /run/tnc-dock is reserved inside containers for the relayed engine socket.
*/

'use strict';

const path   = require('path');
const os     = require('os');
const crypto = require('crypto');

function dockHome() {
  return process.env.SYNZ_ENGINE_HOME || process.env.SYNZ_DOCK_HOME || process.env.TNC_DOCK_HOME || path.join(os.homedir(), '.synz', 'engine');
}

const SYSTEM_SOCKET = '/run/synz/synz.sock';

function isDefaultHome(home) {
  return path.resolve(home) === path.join(os.homedir(), '.synz', 'engine');
}

/*
  Linux as a normal user: rootless mode (linux/host.js, RootlessLinuxHost),
  with the socket and settings in this user's engine home, unless the system
  engine is installed (its socket exists): then this user talks to that one.
  SYNZ_ROOTLESS=1 forces rootless, =0 the system engine.
*/
function rootlessMode() {
  if (process.platform !== 'linux' || !process.getuid || process.getuid() === 0) return false;
  const flag = process.env.SYNZ_ROOTLESS ?? process.env.SYNZ_DOCK_ROOTLESS ?? process.env.TNC_DOCK_ROOTLESS;
  if (flag === '1') return true;
  if (flag === '0') return false;
  return !require('fs').existsSync(process.env.SYNZ_SOCKET || process.env.SYNZ_DOCK_SOCKET || process.env.TNC_DOCK_SOCKET || SYSTEM_SOCKET);
}

function resolveContextSocket(home) {
  const fs = require('fs');
  const ctxName = process.env.SYNZ_CONTEXT || process.env.SYNZ_DOCK_CONTEXT || process.env.TNC_DOCK_CONTEXT;
  const file = path.join(home, 'contexts.json');
  if (!ctxName && !fs.existsSync(file)) return null;
  try {
    const store = JSON.parse(fs.readFileSync(file, 'utf8'));
    const active = ctxName || store.current;
    const host = active && store.contexts?.[active]?.host;
    if (!host) return null;
    if (host.startsWith('unix://')) return host.slice(7);
    if (host.startsWith('npipe://')) return host.slice(8).replace(/\//g, '\\');
    return host;
  } catch (_) {
    return null;
  }
}

function dockPaths(home = dockHome()) {
  let socket;
  const envSock = process.env.SYNZ_SOCKET || process.env.DOCK_SOCKET;
  const ctxSock = envSock ? null : resolveContextSocket(home);
  if (envSock) {
    socket = envSock;
  } else if (ctxSock) {
    socket = ctxSock;
  } else if (process.platform === 'linux' && isDefaultHome(home) && !rootlessMode()) {
    socket = process.env.SYNZ_SOCKET || process.env.SYNZ_DOCK_SOCKET || process.env.TNC_DOCK_SOCKET || SYSTEM_SOCKET;
  } else if (process.platform === 'win32') {
    // Named pipe; unique per home so parallel test daemons never collide.
    const isDefault = home === path.join(os.homedir(), '.synz', 'engine');
    const suffix = isDefault ? '' : '-' + crypto.createHash('sha1').update(home).digest('hex').slice(0, 8);
    socket = `\\\\.\\pipe\\synz${suffix}`;
  } else {
    socket = path.join(home, 'synz.sock');
  }

  return {
    home,
    socket,
    db:      path.join(home, 'state.db'),
    pidFile: path.join(home, 'synz.pid'),
    logFile: path.join(home, 'synz.log'),
    auth:    path.join(home, 'auth.json'),        // registry logins, mode 0600, read by the daemon only
    blobs:      path.join(home, 'blobs', 'sha256'),   // content-addressed image blobs
    containers: path.join(home, 'containers'),        // per-container config, logs, exit codes
    volumes:    path.join(home, 'volumes'),           // named + anonymous volume data
  };
}

module.exports = { dockHome, dockPaths, isDefaultHome, rootlessMode, SYSTEM_SOCKET };
