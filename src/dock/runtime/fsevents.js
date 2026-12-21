/*
  src/dock/runtime/fsevents.js — File change events for bind mounts (hot reload).

  VirtioFS (macOS) and the Windows drive mounts (WSL) do not carry change
  notifications from the host into Linux, so nodemon, vite, webpack, next dev
  and friends never see an edit made in the editor. While a container with a
  bind mount runs, this module watches the host folder (FSEvents / ReadDirectoryChangesW
  through fs.watch) and, for each changed path, sets its times on the Linux
  side to the values it already has (`touch -c -r p p`). That changes no
  data but raises an inotify event (IN_ATTRIB) for every watcher in every
  container that mounts the folder.

  Our own touch also shows up as a host event; it is told apart by the file's
  mtime, which the touch does not change. Turn off with TNC_DOCK_FS_EVENTS=0.
*/

'use strict';

const fs = require('fs');
const path = require('path');

const FLUSH_MS = 80;
const MAX_BATCH = 2000;         // above this (npm install, git checkout) folders are touched instead of files
const SKIP = /(^|[\\/])\.git([\\/]|$)/;

// $@ = guest paths. A path that is gone touches its folder (deletes and renames).
const RELAY = `for p; do if [ -e "$p" ] || [ -L "$p" ]; then touch -c -h -r "$p" "$p" 2>/dev/null; else d="\${p%/*}"; [ -d "$d" ] && touch -c -r "$d" "$d" 2>/dev/null; fi; done; true`;

class FsEventRelay {
  constructor({ engine, log = () => {} }) {
    this.engine = engine;
    this.log = log;
    this.watches = new Map();     // host dir → { watcher, users: Set<containerId> }
    this.byContainer = new Map(); // container id → [host dirs]
    this.pending = new Set();
    this.lastMtime = new Map();   // host path → mtimeMs we relayed (our own touch keeps it)
    this.timer = null;
    this.flushing = false;
  }

  get enabled() {
    const kind = this.engine._host?.kind;
    return (kind === 'vm' || kind === 'wsl') && (process.env.SYNZ_FS_EVENTS || process.env.SYNZ_DOCK_FS_EVENTS || process.env.TNC_DOCK_FS_EVENTS) !== '0';
  }

  /*
    What to watch for one bind source: a folder (recursively) or a single
    file. Sockets (the engine socket, relayed rather than shared) and dock's
    own home are never watched: a socket bind used to put the whole dock home
    under watch, and the relay then touched files of volumes (a database in
    the middle of initdb) from the Linux side.
  */
  _watchTarget(source) {
    let st;
    try { st = fs.statSync(source); } catch (_) { return null; }
    if (!st.isDirectory() && !st.isFile()) return null;
    const home = this.engine.paths?.home && path.resolve(this.engine.paths.home);
    const abs = path.resolve(source);
    if (home && (abs === home || abs.startsWith(home + path.sep) || home.startsWith(abs + path.sep))) return null;
    return { path: abs, recursive: st.isDirectory() };
  }

  // Starts watching the bind sources of a running container.
  track(id, mounts = []) {
    if (!this.enabled) return;
    const targets = new Map();
    for (const m of mounts) {
      if (m.Type !== 'bind' || !m.Source) continue;
      const t = this._watchTarget(m.Source);
      if (t) targets.set(t.path, t);
    }
    const dirs = [...targets.keys()];
    for (const dir of dirs) {
      let w = this.watches.get(dir);
      if (!w) {
        const { recursive } = targets.get(dir);
        try {
          const watcher = fs.watch(dir, { recursive, persistent: false }, (_event, name) => {
            if (!recursive || !name) return this._queue(dir);
            const rel = String(name);
            if (!SKIP.test(rel)) this._queue(path.join(dir, rel));
          });
          watcher.on('error', err => this.log(`fs events for ${dir}: ${err.message}`));
          w = { watcher, users: new Set() };
          this.watches.set(dir, w);
        } catch (err) {
          this.log(`fs events: cannot watch ${dir}: ${err.message}`);
          continue;
        }
      }
      w.users.add(id);
    }
    this.byContainer.set(id, dirs);
  }

  untrack(id) {
    for (const dir of this.byContainer.get(id) || []) {
      const w = this.watches.get(dir);
      if (!w) continue;
      w.users.delete(id);
      if (!w.users.size) { w.watcher.close(); this.watches.delete(dir); }
    }
    this.byContainer.delete(id);
  }

  _queue(p) {
    this.pending.add(p);
    if (!this.timer) this.timer = setTimeout(() => this._flush(), FLUSH_MS);
  }

  async _flush() {
    this.timer = null;
    if (this.flushing) { this.timer = setTimeout(() => this._flush(), FLUSH_MS); return; }
    const batch = [...this.pending];
    this.pending.clear();
    let paths = [];
    for (const p of batch) {
      let st = null;
      try { st = fs.lstatSync(p); } catch (_) {}
      if (st) {
        // our own touch comes back as an event with the mtime we already relayed
        if (this.lastMtime.get(p) === st.mtimeMs) continue;
        this.lastMtime.set(p, st.mtimeMs);
      } else this.lastMtime.delete(p);
      paths.push(p);
    }
    if (this.lastMtime.size > 50000) this.lastMtime.clear();
    if (!paths.length) return;
    if (paths.length > MAX_BATCH) paths = [...new Set(paths.map(p => path.dirname(p)))].slice(0, MAX_BATCH);
    const host = this.engine.host;
    const guest = [];
    for (const p of paths) { try { guest.push(host.guestPath(p)); } catch (_) {} }
    if (!guest.length) return;
    this.flushing = true;
    try {
      if (!(await host.isUp())) return;          // the VM sleeps: nothing runs that could watch
      for (let i = 0; i < guest.length; i += 200) await host.run(['/bin/sh', '-c', RELAY, 'dock', ...guest.slice(i, i + 200)]);
    } catch (err) {
      this.log(`fs events: ${err.message}`);
    } finally {
      this.flushing = false;
    }
  }

  stopAll() {
    for (const w of this.watches.values()) w.watcher.close();
    this.watches.clear();
    this.byContainer.clear();
    clearTimeout(this.timer);
    this.timer = null;
  }
}

module.exports = { FsEventRelay };
