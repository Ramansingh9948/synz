/**
 * tests/platform/linux-secret.js — Secret Service round trip through secret-tool (CI: dock-linux-system).
 * Run inside a D-Bus session with an unlocked keyring: dbus-run-session -- node tests/platform/linux-secret.js
 */

'use strict';

const assert = require('node:assert');

if (process.platform !== 'linux') { console.log('skipped: not Linux'); process.exit(0); }
const k = require('../../src/dock/image/keychain')._backends.linux;
assert.ok(k.available(), 'secret-tool / a session bus is not available');
const host = `ci-${Date.now()}.example:5000`;
const secret = `päss "x" $y ${Date.now()}`;
k.set(host, secret);
assert.strictEqual(k.get(host), secret);
k.remove(host);
assert.strictEqual(k.get(host), null);
console.log('secret service ok');
