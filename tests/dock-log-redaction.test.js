/**
 * tests/dock-log-redaction.test.js
 * The daemon log never records secrets passed as exec Env or build args.
 */

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert');
const fs     = require('fs');
const os     = require('os');
const path   = require('path');

const Store = require('../src/dock/state/store');
const { DockDaemon } = require('../src/dock/daemon');
const { request } = require('../src/dock/client');

const skip = Store.isSupported() ? false : `dock requires node:sqlite (Node >= 22.5), running ${process.version}`;
const SECRET = 'sk-test-6f1e9c2a-do-not-log';

describe('dock daemon log redaction', { skip }, () => {
  let home, daemon, sock, logFile;

  before(async () => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), 'tnc-dock-test-'));
    logFile = path.join(home, 'dock.log');
    // Mirrors daemon-main.js, whose stdout is dock.log.
    daemon = new DockDaemon({ home, log: msg => fs.appendFileSync(logFile, `${msg}\n`) });
    await daemon.start();
    sock = daemon.paths.socket;
    daemon.store.insertContainer({ id: 'c'.repeat(64), name: 'agent', image: 'alpine', state: 'running', config: { Config: { Labels: {} }, HostConfig: {} } });
  });

  after(async () => {
    await daemon.stop();
    fs.rmSync(home, { recursive: true, force: true });
  });

  it('logs exec Env keys but not their values', async () => {
    const res = await request(sock, 'POST', '/containers/agent/exec', { body: { Cmd: ['sh'], Env: [`TOKEN=${SECRET}`, 'TERM=xterm'] } });
    assert.strictEqual(res.status, 201);
    const log = fs.readFileSync(logFile, 'utf8');
    assert.match(log, /exec create agent: .*"TOKEN=\*\*\*"/);
    assert.match(log, /"TERM=\*\*\*"/);
    assert.ok(!log.includes(SECRET), 'exec Env secret leaked to dock.log');
  });

  it('logs build args by name only', async () => {
    const q = encodeURIComponent(JSON.stringify({ TOKEN: SECRET }));
    await request(sock, 'GET', `/swarm?t=app&buildargs=${q}`);
    const log = fs.readFileSync(logFile, 'utf8');
    assert.match(log, /GET \/swarm\?t=app&buildargs=\*\*\*/);
    assert.ok(!log.includes(SECRET), 'build arg secret leaked to dock.log');
  });
});
