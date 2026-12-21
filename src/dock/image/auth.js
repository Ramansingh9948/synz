/*
  src/dock/image/auth.js — registry credentials, one entry per registry host.

  <dock home>/auth.json (mode 0600) lists every login. With a system keychain
  (macOS Keychain, Windows Credential Manager, Secret Service; see keychain.js)
  the password lives there and the file keeps only the user name:
    { "ghcr.io": { "username": "me", "store": "keychain" } }
  Without one, or with the credentialStore setting "file", the file holds both:
    { "localhost:5000": { "username": "me", "password": "…" } }
  A login saved to the file earlier moves to the keychain the next time it is used.

  Only the daemon reads these. Secrets are never logged and no API returns
  them; the engine hands them straight to the registry client.
*/

'use strict';

const fs   = require('fs');
const path = require('path');
const crypto = require('crypto');
const { DEFAULT_REGISTRY, DEFAULT_REGISTRY_HOST, DEFAULT_REGISTRY_API } = require('../api/wire');
const keychain = require('./keychain');

// The public registry answers to several names; all of them mean one login.
const DEFAULT_ALIASES = new Set([DEFAULT_REGISTRY_HOST, DEFAULT_REGISTRY_API, new URL(DEFAULT_REGISTRY).host]);

// "https://ghcr.io/", "GHCR.IO", "localhost:5000/v2/" → "ghcr.io", "localhost:5000"; empty → default registry.
function normalizeRegistry(input) {
  let s = String(input || '').trim().toLowerCase();
  if (!s) return DEFAULT_REGISTRY_HOST;
  s = s.replace(/^[a-z][a-z0-9+.-]*:\/\//, '').split('/')[0];
  if (!s || /[\s@]/.test(s)) {
    const err = new Error(`invalid registry address "${input}"`);
    err.statusCode = 400;
    throw err;
  }
  return DEFAULT_ALIASES.has(s) ? DEFAULT_REGISTRY_HOST : s;
}

class AuthStore {
  /*
    keychain: the credential backend to use, null for the file only; by
    default the system's, unless the credentialStore setting is "file".
  */
  constructor(file, { keychain: kc } = {}) {
    this.file = file;
    this._kc = kc;
  }

  get keychain() {
    if (this._kc !== undefined) return this._kc;
    // Keychain entries are per user, not per dock home: only the default home's
    // logins go there (test and side-by-side daemons keep theirs in their file).
    const defaultFile = path.join(require('os').homedir(), '.synz', 'engine', 'auth.json');
    if (path.resolve(this.file) !== defaultFile && (process.env.SYNZ_KEYCHAIN || process.env.SYNZ_DOCK_KEYCHAIN || process.env.TNC_DOCK_KEYCHAIN) !== 'on') return null;
    const mode = require('../config').readConfig().credentialStore || 'auto';
    return mode === 'file' ? null : keychain.backend();
  }

  _read() {
    try {
      const data = JSON.parse(fs.readFileSync(this.file, 'utf8'));
      return data && typeof data === 'object' ? data : {};
    } catch (err) {
      if (err.code === 'ENOENT') return {};
      throw new Error(`cannot read ${this.file}: ${err.code || 'invalid JSON'}`);
    }
  }

  _write(data) {
    fs.mkdirSync(path.dirname(this.file), { recursive: true, mode: 0o700 });
    const tmp = `${this.file}.${crypto.randomBytes(6).toString('hex')}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(data, null, 2) + '\n', { mode: 0o600 });
    fs.chmodSync(tmp, 0o600);
    fs.renameSync(tmp, this.file);
  }

  // { username, password } or null
  get(registry) {
    const key = normalizeRegistry(registry);
    const e = this._read()[key];
    if (!e || !e.username) return null;
    if (e.store === 'keychain') {
      const kc = this.keychain || keychain.backend();
      const password = kc ? kc.get(key) : null;
      return typeof password === 'string' ? { username: e.username, password } : null;
    }
    if (typeof e.password !== 'string') return null;
    // A login from before the keychain was used: move it there now.
    if (this.keychain) { try { this.set(key, { username: e.username, password: e.password }); } catch (_) {} }
    return { username: e.username, password: e.password };
  }

  set(registry, { username, password }) {
    const key = normalizeRegistry(registry);
    const data = this._read();
    const kc = this.keychain;
    if (kc) {
      try {
        kc.set(key, password, username);
        data[key] = { username, store: 'keychain' };
        this._write(data);
        return;
      } catch (_) { /* keychain refused (locked, no session): keep it in the file */ }
    }
    data[key] = { username, password };
    this._write(data);
  }

  // true when an entry was removed
  remove(registry) {
    const data = this._read();
    const key = normalizeRegistry(registry);
    if (!(key in data)) return false;
    if (data[key].store === 'keychain') { try { (this.keychain || keychain.backend())?.remove(key); } catch (_) {} }
    delete data[key];
    this._write(data);
    return true;
  }

  // Registry hosts with a stored login (no secrets).
  registries() {
    return Object.keys(this._read());
  }
}

module.exports = { AuthStore, normalizeRegistry };
