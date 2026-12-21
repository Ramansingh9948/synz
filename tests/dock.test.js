/**
 * tests/dock.test.js
 * dock P0: state store, daemon lifecycle, SYNZ Engine API surface, compat scoreboard, bench parsers.
 */

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert');
const fs     = require('fs');
const os     = require('os');
const path   = require('path');

const Store = require('../src/dock/state/store');
const { DockDaemon } = require('../src/dock/daemon');
const { request, ping } = require('../src/dock/client');
const { runCompat } = require('../src/dock/compat/runner');
const { API_VERSION } = require('../src/dock/version');
const { parseFootprint, parseKbField, parsePsLine } = require('../src/dock/bench/memory');
const { stats } = require('../src/dock/bench/runner');
const { follow } = require('../src/dock/runtime/logs');
const net    = require('net');

const LATEST_SCHEMA = 3;
const skip = Store.isSupported() ? false : `dock requires node:sqlite (Node >= 22.5), running ${process.version}`;

function tmpHome() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'tnc-dock-test-'));
}

describe('dock state store', { skip }, () => {
  it('applies migrations once and reopens idempotently', () => {
    const home = tmpHome();
    const file = path.join(home, 'state.db');
    const a = new Store(file);
    assert.strictEqual(a.schemaVersion(), LATEST_SCHEMA);
    assert.strictEqual(a.journalMode(), 'wal');
    assert.deepStrictEqual(a.counts(), { containers: 0, running: 0, paused: 0, stopped: 0, images: 0 });
    a.recordEvent('test', 'ping');
    a.close();

    const b = new Store(file);
    assert.strictEqual(b.schemaVersion(), LATEST_SCHEMA);
    assert.strictEqual(b.db.prepare('SELECT COUNT(*) AS n FROM events').get().n, 1);
    b.close();
    fs.rmSync(home, { recursive: true, force: true });
  });

  it('counts containers by state', () => {
    const home = tmpHome();
    const s = new Store(path.join(home, 'state.db'));
    const ins = s.db.prepare('INSERT INTO containers (id, name, image, state, config, created_at, updated_at) VALUES (?, ?, ?, ?, ?, 0, 0)');
    ins.run('a', 'a', 'alpine', 'running', '{}');
    ins.run('b', 'b', 'alpine', 'exited', '{}');
    ins.run('c', 'c', 'alpine', 'paused', '{}');
    assert.deepStrictEqual(s.counts(), { containers: 3, running: 1, paused: 1, stopped: 1, images: 0 });
    s.close();
    fs.rmSync(home, { recursive: true, force: true });
  });
});

describe('dock daemon + SYNZ Engine API', { skip }, () => {
  let home, daemon, sock;

  before(async () => {
    home = tmpHome();
    daemon = new DockDaemon({ home });
    await daemon.start();
    sock = daemon.paths.socket;
  });

  after(async () => {
    await daemon.stop();
    fs.rmSync(home, { recursive: true, force: true });
  });

  it('answers /_ping with standard engine headers', async () => {
    const res = await request(sock, 'GET', '/_ping');
    assert.strictEqual(res.status, 200);
    assert.strictEqual(res.body, 'OK');
    assert.strictEqual(res.headers['api-version'], API_VERSION);
    assert.strictEqual(res.headers['ostype'], 'linux');
  });

  it('serves /version with and without a version prefix', async () => {
    for (const p of ['/version', `/v${API_VERSION}/version`, '/v1.24/version']) {
      const res = await request(sock, 'GET', p);
      assert.strictEqual(res.status, 200, p);
      assert.strictEqual(res.body.ApiVersion, API_VERSION);
    }
  });

  it('rejects too-new and too-old client versions', async () => {
    const newer = await request(sock, 'GET', '/v9.99/version');
    assert.strictEqual(newer.status, 400);
    assert.match(newer.body.message, /too new/);
    const older = await request(sock, 'GET', '/v1.12/version');
    assert.strictEqual(older.status, 400);
    assert.match(older.body.message, /too old/);
  });

  it('reports real counts in /info', async () => {
    const res = await request(sock, 'GET', '/info');
    assert.strictEqual(res.status, 200);
    assert.strictEqual(res.body.Containers, 0);
    assert.strictEqual(res.body.Swarm.LocalNodeState, 'inactive');
  });

  it('returns 501 with a JSON message for unimplemented endpoints', async () => {
    const res = await request(sock, 'GET', '/swarm');
    assert.strictEqual(res.status, 501);
    assert.match(res.body.message, /does not implement GET \/swarm/);
  });

  it('refuses a second daemon on the same home', async () => {
    const second = new DockDaemon({ home });
    await assert.rejects(second.start(), /already running/);
    assert.ok(await ping(sock), 'first daemon must keep serving');
  });

  // P1+ cases need a Linux runtime and network; tests/dock-e2e.js covers those.
  it('passes every P0 API check', async () => {
    const report = await runCompat({ socketPath: sock, cli: false, throughPhase: 'P0' });
    const failed = report.results.filter(r => r.result === 'fail');
    assert.deepStrictEqual(failed, []);
    assert.ok(report.tally.pass >= 7);
  });
});

describe('dock streaming survives client hang-ups', { skip }, () => {
  let home, daemon, sock;

  before(async () => {
    home = tmpHome();
    daemon = new DockDaemon({ home });
    await daemon.start();
    sock = daemon.paths.socket;
  });

  after(async () => {
    await daemon.stop();
    fs.rmSync(home, { recursive: true, force: true });
  });

  // A "running" container whose log file the test appends to; no Linux runtime needed.
  function fakeContainer(name) {
    const id = require('crypto').randomBytes(32).toString('hex');
    daemon.store.insertContainer({ id, name, image: 'sha256:none', state: 'running', config: { Config: { Tty: false }, HostConfig: {} } });
    const file = daemon.engine.logFile(id);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const append = n => {
      let text = '';
      for (let i = 0; i < n; i++) text += JSON.stringify({ log: `line ${i} ${'x'.repeat(200)}\n`, stream: 'stdout', time: new Date().toISOString() }) + '\n';
      fs.appendFileSync(file, text);
    };
    append(1);
    return { id, append };
  }

  // Sends a raw request, resolves once the response head and some body have arrived.
  function openStream(head) {
    return new Promise((resolve, reject) => {
      const s = net.connect(sock);
      let got = Buffer.alloc(0);
      s.on('error', () => {});
      s.on('data', d => {
        got = Buffer.concat([got, d]);
        const end = got.indexOf('\r\n\r\n');
        if (end >= 0 && got.length > end + 4) { s.removeAllListeners('data'); resolve(s); }
      });
      s.once('close', () => reject(new Error(`stream closed early: ${got}`)));
      s.write(head);
    });
  }

  async function hangUpMidStream(c, head) {
    // in the real daemon an unhandled stream 'error' is fatal; here it surfaces as uncaughtException
    const crashes = [];
    const onCrash = err => crashes.push(err);
    process.on('uncaughtException', onCrash);
    try {
      const s = await openStream(head);
      s.removeAllListeners('close');
      s.destroy();
      for (let i = 0; i < 20; i++) { c.append(200); await new Promise(r => setTimeout(r, 20)); }
      await new Promise(r => setTimeout(r, 300));  // let follow() poll and write to the closed client
    } finally {
      process.off('uncaughtException', onCrash);
    }
    assert.deepStrictEqual(crashes.map(e => e.message), []);
    const res = await request(sock, 'GET', '/_ping');
    assert.strictEqual(res.status, 200);
    assert.strictEqual(res.body, 'OK');
    daemon.store.updateContainer(c.id, { state: 'exited' });
  }

  it('keeps serving after a client drops a followed logs stream', async () => {
    const c = fakeContainer('hangup-logs');
    await hangUpMidStream(c, `GET /containers/${c.id}/logs?follow=1&stdout=1 HTTP/1.1\r\nHost: dock\r\n\r\n`);
  });

  it('keeps serving after a client drops a hijacked attach stream', async () => {
    const c = fakeContainer('hangup-attach');
    await hangUpMidStream(c, `POST /containers/${c.id}/attach?stream=1&logs=1&stdout=1 HTTP/1.1\r\nHost: dock\r\n` +
      'Connection: Upgrade\r\nUpgrade: tcp\r\nContent-Length: 0\r\n\r\n');
  });
});

describe('dock log follow', () => {
  it('reads lines written just before the file is unlinked once pinned', { skip: process.platform === 'win32' && 'unlink of open files' }, async () => {
    const dir = tmpHome();
    const file = path.join(dir, 'json.log');
    fs.writeFileSync(file, '');
    const got = [];
    let stop = false;
    const f = follow(file, 0, e => got.push(e.log), () => stop, 1000);  // long interval: no poll between write and unlink
    await new Promise(r => setImmediate(r));
    fs.appendFileSync(file, JSON.stringify({ log: 'last words\n', stream: 'stdout', time: new Date().toISOString() }) + '\n');
    stop = true;
    f.pin();
    fs.rmSync(dir, { recursive: true, force: true });
    await f.done;
    assert.deepStrictEqual(got, ['last words\n']);
  });
});

describe('dock daemon crash recovery', { skip }, () => {
  it('starts over a stale socket file and pid file', { skip: process.platform === 'win32' && 'unix sockets only' }, async () => {
    const home = tmpHome();
    const d = new DockDaemon({ home });
    fs.writeFileSync(d.paths.socket, '');
    fs.writeFileSync(d.paths.pidFile, '999999');
    await d.start();
    assert.ok(await ping(d.paths.socket));
    assert.strictEqual(fs.readFileSync(d.paths.pidFile, 'utf8'), String(process.pid));
    await d.stop();
    assert.ok(!fs.existsSync(d.paths.socket));
    assert.ok(!fs.existsSync(d.paths.pidFile));
    fs.rmSync(home, { recursive: true, force: true });
  });
});

describe('bench parsers', () => {
  it('parses macOS footprint output in any unit', () => {
    assert.strictEqual(parseFootprint('    phys_footprint: 225 MB\n'), 225 * 1024 * 1024);
    assert.strictEqual(parseFootprint('tnc-vz [1]: 64-bit    Footprint: 2961 KB (16384 bytes per page)'), 2961 * 1024);
    assert.strictEqual(parseFootprint('    phys_footprint: 1.5 GB'), Math.round(1.5 * 1024 ** 3));
    assert.strictEqual(parseFootprint('nothing here'), null);
  });

  it('parses Linux smaps_rollup fields', () => {
    const text = 'Rss:              20480 kB\nPss:              12288 kB\n';
    assert.strictEqual(parseKbField(text, 'Pss'), 12288 * 1024);
    assert.strictEqual(parseKbField(text, 'Swap'), null);
  });

  it('parses ps lstart lines', () => {
    const p = parsePsLine(' 8236     1 Sat Oct 17 14:40:01 2026     /Users/x/.tnc/bin/tnc-vz start --mem 512');
    assert.strictEqual(p.pid, 8236);
    assert.strictEqual(p.ppid, 1);
    assert.strictEqual(p.args, '/Users/x/.tnc/bin/tnc-vz start --mem 512');
    assert.ok(!Number.isNaN(p.started));
  });

  it('computes summary stats', () => {
    assert.deepStrictEqual(stats([5, 1, 3, 2, 4]), { min: 1, median: 3, p95: 5, max: 5 });
    assert.deepStrictEqual(stats([]), { min: 0, median: 0, p95: 0, max: 0 });
  });
});
