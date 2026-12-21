/*
  src/dock/state/store.js — dock's single state database (SQLite, WAL mode).

  Replaces the scattered JSON files of src/core/sandbox. Uses Node's built-in
  node:sqlite, so there is no native addon to compile (better-sqlite3 breaks on
  every Node major). Requires Node.js >= 22.5.

  Schema changes are append-only migrations: never edit a shipped migration,
  add a new one.
*/

'use strict';

let DatabaseSync = null;
try {
  ({ DatabaseSync } = require('node:sqlite'));
} catch (_) {}

const MIGRATIONS = [
  {
    version: 1,
    sql: `
      CREATE TABLE containers (
        id          TEXT PRIMARY KEY,
        name        TEXT NOT NULL UNIQUE,
        image       TEXT NOT NULL,
        state       TEXT NOT NULL,            -- created | running | paused | exited | dead
        config      TEXT NOT NULL,            -- JSON: container create request
        created_at  INTEGER NOT NULL,
        updated_at  INTEGER NOT NULL
      );
      CREATE TABLE images (
        id          TEXT PRIMARY KEY,         -- sha256 of image config
        repo_tags   TEXT NOT NULL DEFAULT '[]',
        digest      TEXT,
        size        INTEGER NOT NULL DEFAULT 0,
        config      TEXT NOT NULL,
        created_at  INTEGER NOT NULL
      );
      CREATE TABLE networks (
        id          TEXT PRIMARY KEY,
        name        TEXT NOT NULL UNIQUE,
        driver      TEXT NOT NULL,
        subnet      TEXT,
        config      TEXT NOT NULL,
        created_at  INTEGER NOT NULL
      );
      CREATE TABLE volumes (
        name        TEXT PRIMARY KEY,
        driver      TEXT NOT NULL DEFAULT 'local',
        mountpoint  TEXT NOT NULL,
        labels      TEXT NOT NULL DEFAULT '{}',
        created_at  INTEGER NOT NULL
      );
      CREATE TABLE events (
        seq         INTEGER PRIMARY KEY AUTOINCREMENT,
        time        INTEGER NOT NULL,
        type        TEXT NOT NULL,
        action      TEXT NOT NULL,
        actor_id    TEXT NOT NULL DEFAULT '',
        attributes  TEXT NOT NULL DEFAULT '{}'
      );
    `,
  },
  {
    version: 2,
    sql: `
      ALTER TABLE containers ADD COLUMN runtime TEXT NOT NULL DEFAULT '{}';  -- JSON: pid, ip, exit code, timestamps
      ALTER TABLE volumes    ADD COLUMN anonymous INTEGER NOT NULL DEFAULT 0;
      CREATE INDEX events_time ON events (time);
    `,
  },
  {
    version: 3,
    sql: `
      CREATE TABLE build_cache (
        key         TEXT PRIMARY KEY,   -- sha256 of parent chain + instruction + inputs
        digest      TEXT NOT NULL,      -- layer blob digest ('' for steps without a layer)
        diff_id     TEXT NOT NULL,
        size        INTEGER NOT NULL,
        created_at  INTEGER NOT NULL
      );
    `,
  },
];

const parse = (s, fallback) => { try { return JSON.parse(s); } catch (_) { return fallback; } };
const IMAGE_ID = /^(sha256:)?[0-9a-f]{4,64}$/;

class Store {
  constructor(file) {
    if (!DatabaseSync) {
      const hint = (process.version.startsWith('v22.') || process.version.startsWith('v23.'))
        ? ` (run with NODE_OPTIONS="--experimental-sqlite" or update Node to >= 22.13 / >= 23.4)`
        : '';
      throw new Error(`dock needs Node.js >= 22.5 (built-in node:sqlite). Current: ${process.version}${hint}`);
    }
    this.db = new DatabaseSync(file);
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous  = NORMAL;
      PRAGMA foreign_keys = ON;
      PRAGMA busy_timeout = 5000;
    `);
    this._migrate();
  }

  _migrate() {
    this.db.exec(`CREATE TABLE IF NOT EXISTS schema_migrations (
      version    INTEGER PRIMARY KEY,
      applied_at INTEGER NOT NULL
    )`);
    const applied = new Set(
      this.db.prepare('SELECT version FROM schema_migrations').all().map(r => r.version)
    );
    for (const m of MIGRATIONS) {
      if (applied.has(m.version)) continue;
      this.db.exec('BEGIN IMMEDIATE');
      try {
        this.db.exec(m.sql);
        this.db.prepare('INSERT INTO schema_migrations (version, applied_at) VALUES (?, ?)')
          .run(m.version, Date.now());
        this.db.exec('COMMIT');
      } catch (err) {
        this.db.exec('ROLLBACK');
        throw new Error(`dock state migration ${m.version} failed: ${err.message}`);
      }
    }
  }

  schemaVersion() {
    return this.db.prepare('SELECT COALESCE(MAX(version), 0) AS v FROM schema_migrations').get().v;
  }

  journalMode() {
    return this.db.prepare('PRAGMA journal_mode').get().journal_mode;
  }

  counts() {
    const byState = {};
    for (const r of this.db.prepare('SELECT state, COUNT(*) AS n FROM containers GROUP BY state').all()) {
      byState[r.state] = r.n;
    }
    const total = Object.values(byState).reduce((a, b) => a + b, 0);
    // a paused container stays "running" in the table, with runtime.paused set
    const frozen = this.db.prepare("SELECT COUNT(*) AS n FROM containers WHERE state = 'running' AND json_extract(runtime, '$.paused') = 1").get().n;
    return {
      containers: total,
      running:    (byState.running || 0) - frozen,
      paused:     (byState.paused || 0) + frozen,
      stopped:    total - (byState.running || 0) - (byState.paused || 0),
      images:     this.db.prepare('SELECT COUNT(*) AS n FROM images').get().n,
    };
  }

  recordEvent(type, action, actorId = '', attributes = {}, time = Date.now()) {
    const r = this.db.prepare('INSERT INTO events (time, type, action, actor_id, attributes) VALUES (?, ?, ?, ?, ?)')
      .run(time, type, action, actorId, JSON.stringify(attributes));
    return { seq: Number(r.lastInsertRowid), time, type, action, actorId, attributes };
  }

  eventsBetween(sinceMs, untilMs) {
    return this.db.prepare('SELECT * FROM events WHERE time >= ? AND time <= ? ORDER BY seq').all(sinceMs, untilMs)
      .map(r => ({ seq: r.seq, time: r.time, type: r.type, action: r.action, actorId: r.actor_id, attributes: parse(r.attributes, {}) }));
  }

  /* ── containers ─────────────────────────────────────────────────────────── */

  _container(row) {
    if (!row) return null;
    return { id: row.id, name: row.name, image: row.image, state: row.state, config: parse(row.config, {}),
             runtime: parse(row.runtime, {}), createdAt: row.created_at, updatedAt: row.updated_at };
  }

  insertContainer(c) {
    const now = Date.now();
    this.db.prepare(`INSERT INTO containers (id, name, image, state, config, runtime, created_at, updated_at)
                     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(c.id, c.name, c.image, c.state, JSON.stringify(c.config), JSON.stringify(c.runtime || {}), now, now);
    return this.getContainer(c.id);
  }

  updateContainer(id, { state, runtime, name }) {
    const cur = this.getContainer(id);
    if (!cur) return null;
    this.db.prepare('UPDATE containers SET state = ?, runtime = ?, name = ?, updated_at = ? WHERE id = ?')
      .run(state ?? cur.state, JSON.stringify(runtime ?? cur.runtime), name ?? cur.name, Date.now(), id);
    return this.getContainer(id);
  }

  getContainer(id) {
    return this._container(this.db.prepare('SELECT * FROM containers WHERE id = ?').get(id));
  }

  // Lookup rules: full id, exact name (with or without "/"), unique id prefix.
  findContainer(ref) {
    if (!ref) return null;
    const name = ref.replace(/^\//, '');
    const byId = this.getContainer(ref);
    if (byId) return byId;
    const byName = this._container(this.db.prepare('SELECT * FROM containers WHERE name = ?').get(name));
    if (byName) return byName;
    if (!/^[0-9a-f]+$/.test(ref)) return null;
    const rows = this.db.prepare('SELECT * FROM containers WHERE id LIKE ? LIMIT 2').all(ref + '%');
    if (rows.length > 1) {
      const err = new Error(`multiple containers found with provided prefix: ${ref}`);
      err.statusCode = 400;
      throw err;
    }
    return this._container(rows[0]);
  }

  listContainers() {
    return this.db.prepare('SELECT * FROM containers ORDER BY created_at DESC').all().map(r => this._container(r));
  }

  deleteContainer(id) {
    this.db.prepare('DELETE FROM containers WHERE id = ?').run(id);
  }

  /* ── images ─────────────────────────────────────────────────────────────── */

  _image(row) {
    if (!row) return null;
    return { id: row.id, repoTags: parse(row.repo_tags, []), digest: row.digest, size: row.size,
             ...parse(row.config, {}), createdAt: row.created_at };
  }

  // Upserts an image and moves its tags off any other image (tags are unique).
  saveImage(img) {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      for (const tag of img.repoTags) {
        for (const other of this.listImages()) {
          if (other.id !== img.id && other.repoTags.includes(tag)) {
            this.db.prepare('UPDATE images SET repo_tags = ? WHERE id = ?')
              .run(JSON.stringify(other.repoTags.filter(t => t !== tag)), other.id);
          }
        }
      }
      const existing = this.getImage(img.id);
      const tags = [...new Set([...(existing ? existing.repoTags : []), ...img.repoTags])];
      const { id, repoTags, digest, size, createdAt, ...rest } = img;
      this.db.prepare(`INSERT INTO images (id, repo_tags, digest, size, config, created_at) VALUES (?, ?, ?, ?, ?, ?)
                       ON CONFLICT(id) DO UPDATE SET repo_tags = excluded.repo_tags, digest = excluded.digest,
                         size = excluded.size, config = excluded.config`)
        .run(id, JSON.stringify(tags), digest || null, size || 0, JSON.stringify(rest), createdAt || Date.now());
      this.db.exec('COMMIT');
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
    return this.getImage(img.id);
  }

  setImageTags(id, tags) {
    this.db.prepare('UPDATE images SET repo_tags = ? WHERE id = ?').run(JSON.stringify(tags), id);
  }

  getImage(id) {
    return this._image(this.db.prepare('SELECT * FROM images WHERE id = ?').get(id));
  }

  // ref is a normalized "name:tag", "name@sha256:..", a full id or a unique id prefix.
  findImage(ref, familiar) {
    for (const img of this.listImages()) {
      if (img.repoTags.includes(familiar || ref)) return img;
      if ((img.repoDigests || []).some(d => d === familiar || d === ref)) return img;
    }
    if (IMAGE_ID.test(ref)) {
      const hex = ref.replace(/^sha256:/, '');
      const rows = this.db.prepare('SELECT * FROM images WHERE id LIKE ? LIMIT 2').all('sha256:' + hex + '%');
      if (rows.length === 1) return this._image(rows[0]);
    }
    return null;
  }

  listImages() {
    return this.db.prepare('SELECT * FROM images ORDER BY created_at DESC').all().map(r => this._image(r));
  }

  deleteImage(id) {
    this.db.prepare('DELETE FROM images WHERE id = ?').run(id);
  }

  /* ── build cache ────────────────────────────────────────────────────────── */

  getBuildCache(key) {
    const r = this.db.prepare('SELECT * FROM build_cache WHERE key = ?').get(key);
    return r ? { digest: r.digest, diffId: r.diff_id, size: r.size } : null;
  }

  putBuildCache(key, { digest, diffId, size }) {
    this.db.prepare('INSERT OR REPLACE INTO build_cache (key, digest, diff_id, size, created_at) VALUES (?, ?, ?, ?, ?)')
      .run(key, digest, diffId, size, Date.now());
  }

  /* ── networks ───────────────────────────────────────────────────────────── */

  _network(row) {
    if (!row) return null;
    return { id: row.id, name: row.name, driver: row.driver, subnet: row.subnet, ...parse(row.config, {}), createdAt: row.created_at };
  }

  insertNetwork(n) {
    const { id, name, driver, subnet, createdAt, ...rest } = n;
    this.db.prepare('INSERT INTO networks (id, name, driver, subnet, config, created_at) VALUES (?, ?, ?, ?, ?, ?)')
      .run(id, name, driver, subnet, JSON.stringify(rest), Date.now());
    return this.getNetwork(id);
  }

  getNetwork(id) {
    return this._network(this.db.prepare('SELECT * FROM networks WHERE id = ?').get(id));
  }

  findNetwork(ref) {
    if (!ref) return null;
    const exact = this.db.prepare('SELECT * FROM networks WHERE id = ? OR name = ?').get(ref, ref);
    if (exact) return this._network(exact);
    if (!/^[0-9a-f]+$/.test(ref)) return null;
    const rows = this.db.prepare('SELECT * FROM networks WHERE id LIKE ? LIMIT 2').all(ref + '%');
    return rows.length === 1 ? this._network(rows[0]) : null;
  }

  listNetworks() {
    return this.db.prepare('SELECT * FROM networks ORDER BY created_at').all().map(r => this._network(r));
  }

  deleteNetwork(id) {
    this.db.prepare('DELETE FROM networks WHERE id = ?').run(id);
  }

  /* ── volumes ────────────────────────────────────────────────────────────── */

  _volume(row) {
    if (!row) return null;
    return { name: row.name, driver: row.driver, mountpoint: row.mountpoint, labels: parse(row.labels, {}),
             anonymous: !!row.anonymous, createdAt: row.created_at };
  }

  insertVolume(v) {
    this.db.prepare('INSERT INTO volumes (name, driver, mountpoint, labels, anonymous, created_at) VALUES (?, ?, ?, ?, ?, ?)')
      .run(v.name, v.driver || 'local', v.mountpoint, JSON.stringify(v.labels || {}), v.anonymous ? 1 : 0, Date.now());
    return this.getVolume(v.name);
  }

  getVolume(name) {
    return this._volume(this.db.prepare('SELECT * FROM volumes WHERE name = ?').get(name));
  }

  listVolumes() {
    return this.db.prepare('SELECT * FROM volumes ORDER BY created_at DESC').all().map(r => this._volume(r));
  }

  deleteVolume(name) {
    this.db.prepare('DELETE FROM volumes WHERE name = ?').run(name);
  }

  close() {
    try { this.db.close(); } catch (_) {}
  }
}

Store.isSupported = () => DatabaseSync !== null;

module.exports = Store;
