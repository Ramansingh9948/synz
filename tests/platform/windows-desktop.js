/**
 * tests/platform/windows-desktop.js — Windows-only checks of the desktop layer (CI: desktop-windows).
 * Credential Manager round trip, the Startup launcher, and batch-file quoting through cmd.exe.
 */

'use strict';

const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

if (process.platform !== 'win32') { console.log('skipped: not Windows'); process.exit(0); }

// Credential Manager: a secret with quotes, shell characters and non-ASCII survives the round trip.
const k = require('../../src/dock/image/keychain')._backends.windows;
assert.ok(k.available(), 'Credential Manager not available');
const host = `ci-${Date.now()}.example:5000`;
const secret = `pä$"w&rd|%PATH% ${Date.now()}`;
k.set(host, secret, 'ci');
assert.strictEqual(k.get(host), secret);
k.remove(host);
assert.strictEqual(k.get(host), null);
console.log('credential manager ok');

// Startup launcher
process.env.TNC_STARTUP_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'startup-'));
process.env.TNC_APP_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'app-'));
const a = require('../../src/dock/setup/autostart');
a.enable({ app: false });
const st = a.status();
assert.ok(st.enabled);
assert.match(fs.readFileSync(st.file, 'utf8'), /WScript\.Shell/);
a.disable();
assert.ok(!a.status().enabled);
console.log('autostart ok');

// What the tray writes for "Logs/Shell in Terminal": arguments arrive unchanged through cmd.exe.
const { windowsBatchLine } = require('../../src/dock/tray/agent');
const args = ['sh', '-c', 'command -v bash >/dev/null && exec bash || exec sh', '100%', 'say "hi"', 'x&y'];
const file = path.join(os.tmpdir(), `quote-${Date.now()}.cmd`);
fs.writeFileSync(file, `@echo off\r\n${windowsBatchLine([process.execPath, '-e', 'console.log(JSON.stringify(process.argv.slice(1)))', ...args])}\r\n`);
const r = spawnSync('cmd.exe', ['/d', '/c', file], { encoding: 'utf8' });
assert.deepStrictEqual(JSON.parse(r.stdout.trim()), args, r.stdout + r.stderr);
fs.rmSync(file);
console.log('batch quoting ok');
