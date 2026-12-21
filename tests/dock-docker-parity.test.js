/*
 * tests/dock-docker-parity.test.js — Tests for zstd save/load/import,
 * container-to-container cp, URL import & remote build, context & buildx CLI,
 * extra log drivers (none, syslog, fluentd), and WSL engine socket relay.
 */

'use strict';

const { describe, it, after } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const net = require('net');
const dgram = require('dgram');
const zlib = require('zlib');
const crypto = require('crypto');
const { PassThrough, Readable } = require('stream');

const { PATH_STAT_HEADER } = require('../src/dock/api/wire');
const archive = require('../src/dock/image/archive');
const { entryHeader, pad, END, TarReader } = require('../src/dock/image/tar');
const { fetchRemoteContext, parseGitRemote } = require('../src/dock/build/remote');
const { runCommand } = require('../src/dock/cli/commands');
const { dockPaths } = require('../src/dock/paths');
const { validateLogConfig, logRotationArgs, formatSyslog, formatFluentdPacket, LogForwarder } = require('../src/dock/runtime/log-drivers');
const { HostForward } = require('../src/dock/runtime/hostfwd');
const { Volumes } = require('../src/dock/runtime/volumes');
const { frame: muxFrame, decoder: muxDecoder, OPEN: MUX_OPEN, DATA: MUX_DATA, CLOSE: MUX_CLOSE } = require('../src/dock/build/sshagent');

function makeTarBuffer(entries) {
  const chunks = [];
  for (const e of entries) {
    const body = Buffer.from(e.body || '');
    chunks.push(...entryHeader({ name: e.name, mode: e.mode || 0o644, size: e.type === '5' ? 0 : body.length, mtime: 1700000000, type: e.type || '0' }));
    if (e.type !== '5' && body.length) chunks.push(body, pad(body.length));
  }
  chunks.push(END);
  return Buffer.concat(chunks);
}

describe('zstd archive save, load and import', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tnc-zstd-'));
  after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  it('imports a zstd-compressed rootfs tar and saves/loads an OCI image with zstd layers', async () => {
    const blobsDir = path.join(tmp, 'blobs');
    fs.mkdirSync(blobsDir, { recursive: true });
    const rawTar = makeTarBuffer([{ name: 'hello.txt', body: 'hello-zstd\n' }]);
    const zstTar = zlib.zstdCompressSync(rawTar);

    const imported = await archive.importRootfs(Readable.from([zstTar]), { blobsDir, arch: 'arm64', comment: 'zstd-import' });
    assert.ok(imported.id.startsWith('sha256:'));
    assert.strictEqual(imported.layers.length, 1);

    // Create a zstd-layered image record and round-trip via saveImages -> extractTo -> readArchive.
    const zstLayerDigest = `sha256:${crypto.createHash('sha256').update(zstTar).digest('hex')}`;
    fs.writeFileSync(path.join(blobsDir, zstLayerDigest.slice(7)), zstTar);
    const diffId = `sha256:${crypto.createHash('sha256').update(rawTar).digest('hex')}`;
    const cfgBuf = Buffer.from(JSON.stringify({ architecture: 'arm64', os: 'linux', rootfs: { type: 'layers', diff_ids: [diffId] } }));
    const cfgId = `sha256:${crypto.createHash('sha256').update(cfgBuf).digest('hex')}`;
    fs.writeFileSync(path.join(blobsDir, cfgId.slice(7)), cfgBuf);
    const img = {
      id: cfgId,
      repoTags: ['zstd-app:1'],
      layers: [{ digest: zstLayerDigest, size: zstTar.length, mediaType: archive.MEDIA.LAYER_ZSTD }],
    };

    const chunks = [];
    await archive.saveImages([{ image: img, tags: ['zstd-app:1'] }], {
      blobsDir,
      sink: { write: b => { chunks.push(b); return true; }, drained: async () => {} },
    });
    const savedZstArchive = zlib.zstdCompressSync(Buffer.concat(chunks));

    const extractDir = path.join(tmp, 'extract');
    const blobsOut = path.join(tmp, 'blobs-out');
    fs.mkdirSync(extractDir, { recursive: true });
    fs.mkdirSync(blobsOut, { recursive: true });
    await archive.extractTo(Readable.from([savedZstArchive]), extractDir);
    const loaded = archive.readArchive(extractDir, { blobsDir: blobsOut, arch: 'arm64' });
    assert.strictEqual(loaded.length, 1);
    assert.strictEqual(loaded[0].layers[0].mediaType, archive.MEDIA.LAYER_ZSTD);
  });
});

describe('container-to-container cp', () => {
  it('streams archive between two containers with rewritten root entry names', async () => {
    const srcTar = makeTarBuffer([
      { name: 'dir/', type: '5', mode: 0o755 },
      { name: 'dir/app.js', body: 'console.log(1);\n' },
    ]);
    let uploadedTar = Buffer.alloc(0);
    let putUrl = '';
    const stat = obj => Buffer.from(JSON.stringify(obj)).toString('base64');

    const fakeApi = {
      async stream(method, url, body) {
        if (method === 'HEAD' && url.includes('/c1/archive')) {
          return Object.assign(Readable.from([]), {
            headers: { [PATH_STAT_HEADER.toLowerCase()]: stat({ name: 'dir', size: 0, mode: (2 ** 31 | 0o755) >>> 0 }) },
          });
        }
        if (method === 'HEAD' && url.includes('/c2/archive')) {
          return Object.assign(Readable.from([]), {
            headers: { [PATH_STAT_HEADER.toLowerCase()]: stat({ name: 'opt', size: 0, mode: (2 ** 31 | 0o755) >>> 0 }) },
          });
        }
        if (method === 'GET' && url.includes('/c1/archive')) {
          return Readable.from([srcTar]);
        }
        if (method === 'PUT' && url.includes('/c2/archive')) {
          putUrl = url;
          const bufs = [];
          for await (const c of body) bufs.push(c);
          uploadedTar = Buffer.concat(bufs);
          return Readable.from([]);
        }
        throw new Error(`unexpected ${method} ${url}`);
      },
    };

    const code = await runCommand('cp', ['c1:/src/dir', 'c2:/opt'], { api: fakeApi, autoStart: false });
    assert.strictEqual(code, 0);
    assert.match(putUrl, /path=%2Fopt/);
    const entries = [];
    const reader = new TarReader(e => {
      entries.push(e.name);
      return null;
    });
    reader.push(uploadedTar);
    reader.end();
    assert.deepStrictEqual(entries, ['dir/', 'dir/app.js']);
  });
});

describe('remote build context & URL import', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tnc-remote-'));
  after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  it('parses git URLs with branch and subdirectory', () => {
    const p = parseGitRemote('https://github.com/org/repo.git#main:services/api');
    assert.strictEqual(p.isGit, true);
    assert.strictEqual(p.url, 'https://github.com/org/repo.git');
    assert.strictEqual(p.ref, 'main');
    assert.strictEqual(p.subdir, 'services/api');
  });

  it('fetches HTTP Dockerfile and HTTP tar contexts', async () => {
    const tarBuf = makeTarBuffer([{ name: 'Containerfile', body: 'FROM alpine:3.20\n' }]);
    const srv = http.createServer((req, res) => {
      if (req.url === '/Dockerfile') {
        res.writeHead(200, { 'Content-Type': 'text/plain' });
        res.end('FROM alpine:3.20\nRUN echo ok\n');
      } else {
        res.writeHead(200, { 'Content-Type': 'application/x-tar' });
        res.end(tarBuf);
      }
    });
    await new Promise(r => srv.listen(0, '127.0.0.1', r));
    try {
      const port = srv.address().port;
      const dfOut = path.join(tmp, 'df.tar');
      await fetchRemoteContext(`http://127.0.0.1:${port}/Dockerfile`, dfOut);
      const seen = [];
      const r1 = new TarReader(e => { seen.push(e.name); return null; });
      r1.push(fs.readFileSync(dfOut));
      r1.end();
      assert.strictEqual(seen.length, 1);

      const tarOut = path.join(tmp, 'ctx.tar');
      await fetchRemoteContext(`http://127.0.0.1:${port}/ctx.tar`, tarOut);
      assert.deepStrictEqual(fs.readFileSync(tarOut), tarBuf);
    } finally {
      srv.close();
    }
  });
});

describe('context, buildx and builder CLI compatibility', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tnc-ctx-'));
  const prevHome = process.env.TNC_DOCK_HOME;
  after(() => {
    if (prevHome === undefined) delete process.env.TNC_DOCK_HOME; else process.env.TNC_DOCK_HOME = prevHome;
    delete process.env.TNC_DOCK_CONTEXT;
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  it('creates, switches, inspects and removes contexts and resolves socket paths', async () => {
    process.env.TNC_DOCK_HOME = tmp;
    const out = new PassThrough();
    const chunks = [];
    out.on('data', d => chunks.push(d.toString()));

    assert.strictEqual(await runCommand('context', ['create', 'prod', '--description', 'remote', '--docker', 'host=unix:///tmp/prod-dock.sock'], { out, autoStart: false }), 0);
    assert.strictEqual(await runCommand('context', ['use', 'prod'], { out, autoStart: false }), 0);
    assert.strictEqual(dockPaths(tmp).socket, '/tmp/prod-dock.sock');

    process.env.SYNZ_DOCK_CONTEXT = 'synz';
    assert.notStrictEqual(dockPaths(tmp).socket, '/tmp/prod-dock.sock');
    delete process.env.SYNZ_DOCK_CONTEXT;

    assert.strictEqual(await runCommand('context', ['rm', 'prod'], { out, autoStart: false }), 0);
    assert.match(chunks.join(''), /prod/);
  });

  it('handles buildx version, ls and builder prune', async () => {
    const out = new PassThrough();
    const text = [];
    out.on('data', d => text.push(d.toString()));

    assert.strictEqual(await runCommand('buildx', ['version'], { out, autoStart: false }), 0);
    assert.match(text.join(''), /buildx v/);

    const fakeApi = {
      async json(method, url) {
        if (url === '/_ping') return 'OK';
        if (method === 'POST' && url === '/build/prune') return { SpaceReclaimed: 4096 };
        throw new Error(url);
      },
    };
    assert.strictEqual(await runCommand('buildx', ['ls'], { api: fakeApi, out, autoStart: false }), 0);
    assert.strictEqual(await runCommand('builder', ['prune', '-f'], { api: fakeApi, out, autoStart: false }), 0);
    assert.match(text.join(''), /synz \*/);
    assert.match(text.join(''), /Total reclaimed space:/);
  });
});

describe('extra log drivers (none, syslog, fluentd)', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tnc-logdrv-'));
  after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  it('validates drivers, drops rotation for none, and formats syslog/fluentd', () => {
    assert.strictEqual(validateLogConfig({ Type: 'none' }), 'none');
    assert.strictEqual(validateLogConfig({ Type: 'syslog' }), 'syslog');
    assert.strictEqual(validateLogConfig({ Type: 'fluentd' }), 'fluentd');
    assert.deepStrictEqual(logRotationArgs({ Type: 'none' }), []);
    assert.throws(() => validateLogConfig({ Type: 'unknown-driver' }), /not supported/);

    const sys = formatSyslog({ log: 'hello\n', stream: 'stderr', time: '2026-01-02T03:04:05Z' }, { facility: 3, tag: 'api', hostname: 'h1', pid: 42 });
    assert.strictEqual(sys, '<27>Jan  2 03:04:05 h1 api[42]: hello');

    const fl = JSON.parse(formatFluentdPacket({ log: 'hi\n', stream: 'stdout', time: '2026-01-02T03:04:05Z' }, { tag: 'app', containerId: 'abc', containerName: 'web' }));
    assert.strictEqual(fl[0], 'app');
    assert.strictEqual(fl[1][0][1].log, 'hi');
    assert.strictEqual(fl[1][0][1].container_name, '/web');
  });

  it('forwards live container logs to UDP syslog and TCP fluentd', async () => {
    const udp = dgram.createSocket('udp4');
    await new Promise(r => udp.bind(0, '127.0.0.1', r));
    const udpGot = new Promise(r => udp.once('message', msg => r(msg.toString())));

    const tcpGot = [];
    const tcp = net.createServer(s => s.on('data', d => tcpGot.push(d.toString())));
    await new Promise(r => tcp.listen(0, '127.0.0.1', r));

    const fwd = new LogForwarder();
    try {
      const logA = path.join(tmp, 'a.log');
      const logB = path.join(tmp, 'b.log');
      fs.writeFileSync(logA, '');
      fs.writeFileSync(logB, '');

      fwd.start({
        id: '1111222233334444', name: 'sys-c', runtime: { pid: 10 },
        config: { HostConfig: { LogConfig: { Type: 'syslog', Config: { 'syslog-address': `udp://127.0.0.1:${udp.address().port}`, tag: 'mytag' } } } },
      }, logA);

      fwd.start({
        id: '5555666677778888', name: 'flu-c', runtime: { pid: 11 },
        config: { HostConfig: { LogConfig: { Type: 'fluentd', Config: { 'fluentd-address': `127.0.0.1:${tcp.address().port}`, tag: 'flu' } } } },
      }, logB);

      fs.appendFileSync(logA, JSON.stringify({ log: 'sys-line\n', stream: 'stdout', time: new Date().toISOString() }) + '\n');
      fs.appendFileSync(logB, JSON.stringify({ log: 'flu-line\n', stream: 'stdout', time: new Date().toISOString() }) + '\n');

      const sysMsg = await udpGot;
      assert.match(sysMsg, /mytag\[10\]: sys-line/);

      for (let i = 0; i < 30 && !tcpGot.join('').includes('flu-line'); i++) {
        await new Promise(r => setTimeout(r, 50));
      }
      assert.match(tcpGot.join(''), /flu-line/);
    } finally {
      fwd.stopAll();
      udp.close();
      tcp.close();
    }
  });
});

describe('WSL engine socket relay', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tnc-wsl-fwd-'));
  after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  it('allows engine socket mounts on WSL and relays muxlisten streams to daemon socket', async () => {
    const sockPath = path.join(tmp, 'fake-daemon.sock');
    const srv = net.createServer(s => s.on('data', d => s.write(Buffer.from(`echo:${d.toString()}`))));
    await new Promise(r => srv.listen(sockPath, r));

    const stdin = new PassThrough();
    const stdout = new PassThrough();
    const stderr = new PassThrough();
    const fakeHost = {
      kind: 'wsl',
      binaries: () => ({ shim: '/usr/bin/tnc-shim' }),
      run: async () => ({ code: 0, stdout: '', stderr: '' }),
      spawn: () => ({
        stdin, stdout, stderr,
        write: d => stdin.write(d),
        end: () => stdin.end(),
        kill: () => {},
        exited: new Promise(() => {}),
      }),
    };

    const vols = new Volumes({ host: fakeHost, store: {}, dir: tmp, engineSocket: sockPath, guestEngineSocket: '/run/tnc-dock/engine.sock' });
    assert.strictEqual(vols._engineSocketSource('/var/run/docker.sock'), '/run/tnc-dock/engine.sock');

    const fwd = new HostForward({ engine: { host: fakeHost, paths: { home: tmp } }, socketPath: sockPath });
    try {
      await fwd.ensureGuest();
      const reply = new Promise(resolve => {
        stdin.on('data', muxDecoder((type, ch, payload) => {
          if (type === MUX_DATA && ch === 7) resolve(payload.toString());
        }));
      });
      stdout.write(muxFrame(MUX_OPEN, 7));
      stdout.write(muxFrame(MUX_DATA, 7, Buffer.from('ping')));
      assert.strictEqual(await reply, 'echo:ping');
      stdout.write(muxFrame(MUX_CLOSE, 7));
    } finally {
      fwd.stop();
      srv.close();
    }
  });
});
