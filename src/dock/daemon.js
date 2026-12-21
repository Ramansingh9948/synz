/*
  src/dock/daemon.js — The single synz daemon process.

  One process owns: the state DB, the SYNZ Engine API socket, and
  the container runtime.
*/

'use strict';

const fs        = require('fs');
const Store     = require('./state/store');
const ApiServer = require('./api/server');
const { Engine } = require('./engine');
const { ping }  = require('./client');
const { dockPaths } = require('./paths');

function pidAlive(pid) {
  try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; }
}

function readPid(pidFile) {
  try {
    const pid = parseInt(fs.readFileSync(pidFile, 'utf8').trim(), 10);
    return Number.isInteger(pid) && pid > 0 ? pid : null;
  } catch (_) {
    return null;
  }
}

class DockDaemon {
  constructor({ home, log } = {}) {
    this.paths = dockPaths(home);
    this.log   = log || (() => {});
    this.store  = null;
    this.engine = null;
    this.api    = null;
  }

  async start() {
    const { home, socket, db, pidFile } = this.paths;
    fs.mkdirSync(home, { recursive: true, mode: 0o700 });
    if (process.platform !== 'win32' && !socket.startsWith(home + require('path').sep)) {
      // the shared Linux socket folder (paths.js): readable by everyone, writable by root
      try { fs.mkdirSync(require('path').dirname(socket), { recursive: true, mode: 0o755 }); }
      catch (err) { throw new Error(`cannot create ${require('path').dirname(socket)} (${err.code}): synz runs as root on Linux, start it with: sudo synz start`); }
    }

    if (await ping(socket)) {
      const pid = readPid(pidFile);
      const err = new Error(`dock daemon is already running${pid ? ` (pid ${pid})` : ''} on ${socket}`);
      err.alreadyRunning = true;
      throw err;
    }
    // Nothing answers: whatever is left over is from a crash. Clean it up.
    if (process.platform !== 'win32' && fs.existsSync(socket)) fs.rmSync(socket, { force: true });
    const stalePid = readPid(pidFile);
    if (stalePid && !pidAlive(stalePid)) fs.rmSync(pidFile, { force: true });

    this.store = new Store(db);
    this.engine = new Engine({ store: this.store, paths: this.paths, log: this.log });
    this.api = new ApiServer({ store: this.store, engine: this.engine, socketPath: socket, home, log: this.log });
    try {
      await this.api.start();
    } catch (err) {
      this.store.close();
      throw err;
    }
    if (process.platform !== 'win32') fs.chmodSync(socket, 0o600);
    this._shareSocketWithGroup(socket);
    fs.writeFileSync(pidFile, String(process.pid));
    this.store.recordEvent('daemon', 'start', String(process.pid));
    this.log(`synz daemon listening on ${socket} (pid ${process.pid}, schema v${this.store.schemaVersion()})`);
    // Re-adopt containers that were running before a daemon restart.
    this.engine.recover().catch(err => this.log(`recover: ${err.message}`));
    this.engine.startResourceManager();
  }

  // Linux: members of the "synz" group (or $SYNZ_SOCKET_GROUP) may use
  // the socket without sudo. Root-equivalent access.
  _shareSocketWithGroup(socket) {
    if (process.platform !== 'linux' || process.getuid?.() !== 0) return;   // rootless: the user's own socket
    const name = process.env.SYNZ_SOCKET_GROUP || process.env.SYNZ_DOCK_SOCKET_GROUP || process.env.TNC_DOCK_SOCKET_GROUP || 'synz';
    try {
      const line = fs.readFileSync('/etc/group', 'utf8').split('\n').find(l => l.split(':')[0] === name);
      if (!line) return;
      fs.chownSync(socket, 0, Number(line.split(':')[2]));
      fs.chmodSync(socket, 0o660);
      this.log(`socket shared with group ${name}`);
    } catch (err) {
      this.log(`could not share socket with group ${name}: ${err.message}`);
    }
  }

  async stop() {
    const { socket, pidFile } = this.paths;
    if (this.engine) this.engine.shutdown();
    if (this.api) await this.api.stop();
    if (this.store) {
      this.store.recordEvent('daemon', 'stop', String(process.pid));
      this.store.close();
    }
    if (readPid(pidFile) === process.pid) fs.rmSync(pidFile, { force: true });
    if (process.platform !== 'win32') fs.rmSync(socket, { force: true });
    this.api = this.engine = this.store = null;
  }
}

module.exports = { DockDaemon, readPid, pidAlive };
