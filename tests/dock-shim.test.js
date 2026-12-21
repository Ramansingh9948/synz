/**
 * tests/dock-shim.test.js — Tests for Docker CLI and Socket drop-in shims.
 */

'use strict';

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const prevHome = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE };
const fakeHome = fs.mkdtempSync(path.join(os.tmpdir(), 'tnc-shim-home-'));
process.env.HOME = fakeHome;
process.env.USERPROFILE = fakeHome;
// Write an empty .zshrc so ensurePathInShellRc can test appending cleanly inside fakeHome.
fs.writeFileSync(path.join(fakeHome, '.zshrc'), '# test\n');

const shim = require('../src/dock/setup/shim');

describe('Docker drop-in shims & user socket', () => {
  const tmpSocketDir = fs.mkdtempSync(path.join(os.tmpdir(), 'shim-sock-'));
  const fakeSocket = path.join(tmpSocketDir, 'dock.sock');
  fs.writeFileSync(fakeSocket, 'mock socket');

  after(() => {
    fs.rmSync(tmpSocketDir, { recursive: true, force: true });
    if (prevHome.HOME === undefined) delete process.env.HOME; else process.env.HOME = prevHome.HOME;
    if (prevHome.USERPROFILE === undefined) delete process.env.USERPROFILE; else process.env.USERPROFILE = prevHome.USERPROFILE;
    fs.rmSync(fakeHome, { recursive: true, force: true });
  });

  it('links user socket and reports status cleanly', () => {
    const res = shim.linkUserSocket(fakeSocket);
    assert.strictEqual(res.ok, true);
    assert.ok(fs.existsSync(shim.USER_DOCKER_SOCK) || fs.lstatSync(shim.USER_DOCKER_SOCK).isSymbolicLink());
    assert.strictEqual(fs.readlinkSync(shim.USER_DOCKER_SOCK), fakeSocket);

    // Idempotent
    const second = shim.linkUserSocket(fakeSocket);
    assert.strictEqual(second.ok, true);
    assert.match(second.msg, /already linked/);
  });

  it('unlinks user socket cleanly', () => {
    const un = shim.unlinkUserSocket();
    assert.strictEqual(un.ok, true);
    assert.strictEqual(fs.existsSync(shim.USER_DOCKER_SOCK), false);
  });

  it('installs shims and verifies docker executable wrapper exists', () => {
    const lines = [];
    shim.install({ log: m => lines.push(m) });

    const isWin = process.platform === 'win32';
    const dockerFile = path.join(shim.SYNZ_BIN, isWin ? 'docker.cmd' : 'docker');
    const composeFile = path.join(shim.SYNZ_BIN, isWin ? 'docker-compose.cmd' : 'docker-compose');

    assert.ok(fs.existsSync(dockerFile), 'docker shim must exist');
    assert.ok(fs.existsSync(composeFile), 'docker-compose shim must exist');

    if (!isWin) {
      const dockerContent = fs.readFileSync(dockerFile, 'utf8');
      assert.match(dockerContent, /SYNZ_DOCKER_SHIM=1/);
      assert.match(dockerContent, /exec synz/);

      const composeContent = fs.readFileSync(composeFile, 'utf8');
      assert.match(composeContent, /SYNZ_DOCKER_COMPOSE=1/);
      assert.match(composeContent, /compose/);
    }
  });

  it('shim status prints cleanly without throwing', () => {
    const logs = [];
    shim.status({ log: m => logs.push(m) });
    assert.ok(logs.some(l => /User Socket:/.test(l)));
    assert.ok(logs.some(l => /docker CLI:/.test(l)));
    assert.ok(logs.some(l => /docker-compose:/.test(l)));
  });

  it('docker wrapper responds to --version with docker compatible format', () => {
    const isWin = process.platform === 'win32';
    const dockerFile = path.join(shim.SYNZ_BIN, isWin ? 'docker.cmd' : 'docker');
    if (!isWin) {
      const r = spawnSync(dockerFile, ['--version'], { encoding: 'utf8' });
      assert.strictEqual(r.status, 0);
      assert.match(r.stdout, /Docker version 29\.9\.1/);
    }
  });

  it('docker wrapper extracts -H / --host flags without failing command dispatch', () => {
    const isWin = process.platform === 'win32';
    const dockerFile = path.join(shim.SYNZ_BIN, isWin ? 'docker.cmd' : 'docker');
    if (!isWin) {
      const r = spawnSync(dockerFile, ['-H', 'unix:///tmp/fake.sock', '--version'], { encoding: 'utf8' });
      assert.strictEqual(r.status, 0);
      assert.match(r.stdout, /Docker version 29\.9\.1/);
    }
  });
});
