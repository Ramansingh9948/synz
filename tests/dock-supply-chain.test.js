/**
 * tests/dock-supply-chain.test.js
 * Build cache export/import, resumable registry transfers, the SSH agent
 * relay of RUN --mount=type=ssh, userns-remap, image signatures, image scans
 * and overlay networks. A loopback registry and OSV stand in for the real
 * ones; no Linux runtime or network needed.
 */

'use strict';

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const net = require('net');
const path = require('path');
const http = require('http');
const zlib = require('zlib');
const crypto = require('crypto');

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'tnc-dock-sc-'));
const HOME = tmp();
process.env.TNC_DOCK_HOME = HOME;
after(() => fs.rmSync(HOME, { recursive: true, force: true }));

const sha = b => 'sha256:' + crypto.createHash('sha256').update(b).digest('hex');
const { parseReference } = require('../src/dock/image/reference');

/*
  A registry in memory: blobs (Range), chunked and monolithic uploads,
  manifests by tag and digest. faults: { dropPatchOnce, dropBlobOnce, noChunks }.
*/
function memRegistry(faults = {}) {
  const blobs = new Map();
  const manifests = new Map();   // repo:ref → { body, type }
  const uploads = new Map();     // id → Buffer
  const log = [];
  let next = 1;
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://x');
    const chunks = [];
    let aborted = false;
    req.on('aborted', () => { aborted = true; });
    log.push(`${req.method} ${url.pathname}`);
    const m = /^\/v2\/(.+?)\/(blobs|manifests)\/(.*)$/.exec(url.pathname);
    if (url.pathname === '/v2/') { res.end('{}'); return; }
    if (!m) { res.writeHead(404); res.end(); return; }
    const [, repo, kind, rest] = m;
    if (kind === 'blobs' && rest === 'uploads/' && req.method === 'POST') {
      req.resume();
      const id = String(next++);
      uploads.set(id, Buffer.alloc(0));
      res.writeHead(202, { Location: `/v2/${repo}/blobs/uploads/${id}`, Range: '0-0' });
      res.end();
      return;
    }
    if (kind === 'blobs' && rest.startsWith('uploads/')) {
      const id = rest.slice(8);
      if (!uploads.has(id)) { req.resume(); res.writeHead(404); res.end(); return; }
      if (req.method === 'GET') {
        const have = uploads.get(id).length;
        res.writeHead(204, { Location: `/v2/${repo}/blobs/uploads/${id}`, Range: `0-${have - 1}` });
        res.end();
        return;
      }
      if (req.method === 'PATCH') {
        if (faults.noChunks) { req.resume(); res.writeHead(416); res.end(); return; }
        let got = 0;
        for await (const c of req) {
          got += c.length;
          chunks.push(c);
          if (faults.dropPatchOnce && got > 1000) { faults.dropPatchOnce = false; req.socket.destroy(); return; }
        }
        if (aborted) return;
        const [start] = (req.headers['content-range'] || '0-0').split('-').map(Number);
        const cur = uploads.get(id);
        if (start !== cur.length) { res.writeHead(416); res.end(); return; }
        uploads.set(id, Buffer.concat([cur, ...chunks]));
        res.writeHead(202, { Location: `/v2/${repo}/blobs/uploads/${id}`, Range: `0-${uploads.get(id).length - 1}` });
        res.end();
        return;
      }
      if (req.method === 'PUT') {
        for await (const c of req) chunks.push(c);
        const data = Buffer.concat([uploads.get(id), ...chunks]);
        const digest = url.searchParams.get('digest');
        if (sha(data) !== digest) { res.writeHead(400); res.end('{"errors":[{"message":"digest mismatch"}]}'); return; }
        blobs.set(digest, data);
        uploads.delete(id);
        res.writeHead(201, { Location: `/v2/${repo}/blobs/${digest}` });
        res.end();
        return;
      }
    }
    if (kind === 'blobs') {
      req.resume();
      const b = blobs.get(rest);
      if (!b) { res.writeHead(404); res.end(); return; }
      if (req.method === 'HEAD') { res.writeHead(200, { 'Content-Length': b.length }); res.end(); return; }
      const range = /^bytes=(\d+)-$/.exec(req.headers.range || '');
      const from = range ? Number(range[1]) : 0;
      res.writeHead(range ? 206 : 200, { 'Content-Length': b.length - from });
      if (faults.dropBlobOnce && !range && b.length > 2000) {
        faults.dropBlobOnce = false;
        res.write(b.subarray(0, 1500), () => res.socket.destroy());
        return;
      }
      res.end(b.subarray(from));
      return;
    }
    if (kind === 'manifests') {
      if (req.method === 'PUT') {
        for await (const c of req) chunks.push(c);
        const body = Buffer.concat(chunks);
        manifests.set(`${repo}:${rest}`, { body, type: req.headers['content-type'] });
        manifests.set(`${repo}:${sha(body)}`, { body, type: req.headers['content-type'] });
        res.writeHead(201);
        res.end();
        return;
      }
      req.resume();
      const mf = manifests.get(`${repo}:${rest}`);
      if (!mf) { res.writeHead(404); res.end(); return; }
      res.writeHead(200, { 'Content-Type': mf.type });
      res.end(req.method === 'HEAD' ? undefined : mf.body);
    }
  });
  return {
    blobs, manifests, log,
    start: () => new Promise(r => server.listen(0, '127.0.0.1', () => r(`localhost:${server.address().port}`))),
    stop: () => new Promise(r => { server.closeAllConnections?.(); server.close(r); }),
  };
}

/* ── build cache ─────────────────────────────────────────────────────── */

describe('build cache export and import', () => {
  const cache = require('../src/dock/build/cache');

  it('reads --cache-from/--cache-to specs', () => {
    assert.deepStrictEqual(cache.parseCacheSpec('ghcr.io/me/app:cache', 'from'), { type: 'registry', ref: 'ghcr.io/me/app:cache', mode: 'min' });
    assert.deepStrictEqual(cache.parseCacheSpec('type=registry,ref=r/x:c,mode=max', 'to'), { type: 'registry', ref: 'r/x:c', mode: 'max' });
    assert.deepStrictEqual(cache.parseCacheSpec('type=local,src=/tmp/c', 'from'), { type: 'local', dir: '/tmp/c', mode: 'min' });
    assert.deepStrictEqual(cache.parseCacheSpec('type=inline', 'to'), { type: 'inline', mode: 'min' });
    assert.throws(() => cache.parseCacheSpec('type=gha', 'to'), /not supported/);
    assert.throws(() => cache.parseCacheSpec('type=local', 'to'), /dest=/);
    assert.throws(() => cache.parseCacheSpec('type=inline', 'from'), /name the image/);
    assert.throws(() => cache.parseCacheSpec('type=registry,ref=x,mode=all', 'to'), /min or max/);
  });

  it('keeps the final stages in mode=min and every stage in mode=max', () => {
    const k = n => n.toString(16).padStart(64, '0');
    const layer = { digest: sha('a'), diffId: sha('b'), size: 3 };
    const records = [{ key: k(1), layer, stage: 0 }, { key: k(2), layer, stage: 1 }, { key: k(2), layer, stage: 1 }];
    assert.deepStrictEqual(cache.selectEntries(records, 'min', new Set([1])).map(e => e.key), [k(2)]);
    assert.deepStrictEqual(cache.selectEntries(records, 'max', new Set([1])).map(e => e.key), [k(1), k(2)]);
  });

  it('drops malformed entries from a foreign table', () => {
    const good = { key: 'a'.repeat(64), digest: sha('x'), diffId: sha('y'), size: 1 };
    const empty = { key: 'b'.repeat(64), digest: '', diffId: '', size: 0 };
    assert.deepStrictEqual(cache.cleanEntries([good, empty, { key: 'zz', digest: sha('x') }, { key: 'c'.repeat(64), digest: '../../etc', diffId: '', size: 1 }, null]), [good, empty]);
  });

  it('round-trips through a local folder and fetches only the layers that hit', async () => {
    const blobs = tmp();
    const dest = tmp();
    const data = zlib.gzipSync(Buffer.from('layer data'));
    fs.writeFileSync(path.join(blobs, sha(data).slice(7)), data);
    const engine = { paths: { blobs } };
    const entry = { key: 'd'.repeat(64), digest: sha(data), diffId: sha('raw'), size: data.length };
    cache.writeLocal(engine, dest, [entry, { key: 'e'.repeat(64), digest: '', diffId: '', size: 0 }]);
    assert.ok(fs.existsSync(path.join(dest, 'index.json')) && fs.existsSync(path.join(dest, 'oci-layout')));

    const other = { paths: { blobs: tmp() } };
    const found = await cache.importCaches(other, [{ type: 'local', dir: dest }]);
    assert.strictEqual(found.size, 2);
    assert.ok(!fs.existsSync(path.join(other.paths.blobs, sha(data).slice(7))), 'nothing copied before a hit');
    await found.get('d'.repeat(64)).fetch();
    assert.deepStrictEqual(fs.readFileSync(path.join(other.paths.blobs, sha(data).slice(7))), data);
  });

  it('round-trips through a registry as a cache manifest', async () => {
    const reg = memRegistry();
    const host = await reg.start();
    try {
      const blobs = tmp();
      const data = crypto.randomBytes(5000);
      fs.writeFileSync(path.join(blobs, sha(data).slice(7)), data);
      const engine = { paths: { blobs }, _credentials: () => null, linuxArch: () => 'arm64' };
      const records = [{ key: 'f'.repeat(64), layer: { digest: sha(data), diffId: sha('r'), size: data.length }, stage: 0 }];
      await cache.exportCaches(engine, [{ type: 'registry', ref: `${host}/team/app:buildcache`, mode: 'min' }], records, new Set([0]));
      const mf = JSON.parse(reg.manifests.get('team/app:buildcache').body);
      assert.strictEqual(mf.config.mediaType, cache.CACHE_CONFIG);

      const fresh = { paths: { blobs: tmp() }, _credentials: () => null, linuxArch: () => 'arm64' };
      const found = await cache.importCaches(fresh, [{ type: 'registry', ref: `${host}/team/app:buildcache` }]);
      await found.get('f'.repeat(64)).fetch();
      assert.deepStrictEqual(fs.readFileSync(path.join(fresh.paths.blobs, sha(data).slice(7))), data);
      const said = [];
      const none = await cache.importCaches(fresh, [{ type: 'registry', ref: `${host}/team/missing:x` }], t => said.push(t));
      assert.strictEqual(none.size, 0);
      assert.match(said[0], /not used/);
    } finally { await reg.stop(); }
  });
});

/* ── resumable transfers ─────────────────────────────────────────────── */

describe('resumable registry transfers', () => {
  const { RegistryClient } = require('../src/dock/image/registry');

  const upload = async (reg, host, data, chunk) => {
    const file = path.join(tmp(), 'blob');
    fs.writeFileSync(file, data);
    process.env.TNC_DOCK_UPLOAD_CHUNK = String(chunk);
    try {
      const client = new RegistryClient(parseReference(`${host}/team/app:1`), { actions: ['pull', 'push'] });
      await client.uploadBlob(await client.startUpload(), sha(data), file, data.length);
    } finally { delete process.env.TNC_DOCK_UPLOAD_CHUNK; }
  };

  it('sends large blobs in chunks', async () => {
    const reg = memRegistry();
    const host = await reg.start();
    try {
      const data = crypto.randomBytes(300 * 1024);
      await upload(reg, host, data, 64 * 1024);
      assert.deepStrictEqual(reg.blobs.get(sha(data)), data);
      assert.strictEqual(reg.log.filter(l => l.startsWith('PATCH')).length, 5);
    } finally { await reg.stop(); }
  });

  it('picks a dropped chunk up from the offset the registry reports', async () => {
    const reg = memRegistry({ dropPatchOnce: true });
    const host = await reg.start();
    try {
      const data = crypto.randomBytes(200 * 1024);
      await upload(reg, host, data, 64 * 1024);
      assert.deepStrictEqual(reg.blobs.get(sha(data)), data);
      assert.ok(reg.log.some(l => l.startsWith('GET') && l.includes('/uploads/')), 'asked where the upload stood');
    } finally { await reg.stop(); }
  });

  it('falls back to one PUT when chunks are refused', async () => {
    const reg = memRegistry({ noChunks: true });
    const host = await reg.start();
    try {
      const data = crypto.randomBytes(150 * 1024);
      await upload(reg, host, data, 64 * 1024);
      assert.deepStrictEqual(reg.blobs.get(sha(data)), data);
    } finally { await reg.stop(); }
  });

  it('resumes a broken download with Range', async () => {
    const reg = memRegistry({ dropBlobOnce: true });
    const host = await reg.start();
    try {
      const data = crypto.randomBytes(50 * 1024);
      reg.blobs.set(sha(data), data);
      const dest = path.join(tmp(), 'out');
      const client = new RegistryClient(parseReference(`${host}/team/app:1`));
      await client.blob(sha(data), dest, data.length);
      assert.deepStrictEqual(fs.readFileSync(dest), data);
    } finally { await reg.stop(); }
  });
});

/* ── SSH agent relay ─────────────────────────────────────────────────── */

describe('RUN --mount=type=ssh agent relay', () => {
  const agents = require('../src/dock/build/sshagent');

  it('frames and unframes across chunk boundaries', () => {
    const got = [];
    const feed = agents.decoder((t, ch, p) => got.push([t, ch, p.toString()]));
    const all = Buffer.concat([agents.frame(1, 7, Buffer.from('default')), agents.frame(2, 7, Buffer.from('hello')), agents.frame(3, 7)]);
    for (let i = 0; i < all.length; i += 3) feed(all.subarray(i, i + 3));
    assert.deepStrictEqual(got, [[1, 7, 'default'], [2, 7, 'hello'], [3, 7, '']]);
  });

  it('wants an agent socket, not a key file', () => {
    const dir = tmp();
    const key = path.join(dir, 'id_ed25519');
    fs.writeFileSync(key, 'x');
    assert.throws(() => agents.parseSshSpec(`default=${key}`), /ssh-add/);
    assert.throws(() => agents.parseSshSpec('default', {}), process.platform === 'win32' ? /does not exist/ : /SSH_AUTH_SOCK/);
    assert.throws(() => agents.parseSshSpec(`x=${dir}/nope`), /does not exist/);
  });

  it('carries a build step\'s connection to the client\'s agent and back', { skip: process.platform === 'win32' }, async () => {
    const dir = tmp();
    const agentPath = path.join(dir, 'agent.sock');
    const agent = net.createServer(s => s.on('data', d => s.write(Buffer.concat([Buffer.from('agent:'), d]))));
    await new Promise(r => agent.listen(agentPath, r));

    // the daemon's end of the session, fed by a hijacked connection
    const sessionId = crypto.randomBytes(16).toString('hex');
    const apiServer = net.createServer(sock => {
      agents.acceptSession(sessionId, ['default'], { write: d => sock.write(d), onData: fn => sock.on('data', fn), onEnd: fn => sock.on('end', fn), onClose: fn => sock.on('close', fn) });
    });
    const apiPath = path.join(dir, 'api.sock');
    await new Promise(r => apiServer.listen(apiPath, r));
    const fakeApi = { hijack: async () => ({ socket: net.connect(apiPath) }) };
    const spec = agents.parseSshSpec(`default=${agentPath}`);
    const session = await agents.openSession(fakeApi, [spec]);
    await new Promise(r => setTimeout(r, 50));
    const daemonSide = agents.session(sessionId);
    assert.ok(daemonSide);

    // the Linux side: a fake tnc-shim muxlisten that opens one connection and sends a request
    const toShim = [];
    let shimOut;
    const fakeHost = {
      binaries: () => ({ shim: 'tnc-shim' }),
      spawn: () => {
        const { PassThrough } = require('stream');
        shimOut = new PassThrough();
        const stderr = new PassThrough();
        setImmediate(() => stderr.write('listening\n'));
        return { stdout: shimOut, stderr, write: d => toShim.push(d), end: () => {}, kill: () => {}, exited: new Promise(() => {}) };
      },
    };
    const listener = agents.startListener(fakeHost, daemonSide, 'default', '/run/x.sock');
    await listener.ready;
    shimOut.write(agents.frame(agents.OPEN, 1));
    shimOut.write(agents.frame(agents.DATA, 1, Buffer.from('list keys')));
    const deadline = Date.now() + 3000;
    let reply = '';
    while (Date.now() < deadline && !reply.includes('agent:list keys')) {
      await new Promise(r => setTimeout(r, 20));
      const frames = [];
      agents.decoder((t, ch, p) => { if (t === agents.DATA) frames.push(p.toString()); })(Buffer.concat(toShim));
      reply = frames.join('');
    }
    assert.strictEqual(reply, 'agent:list keys');
    listener.stop();
    session.close();
    apiServer.close();
    agent.close();
  });
});

/* ── userns-remap ────────────────────────────────────────────────────── */

describe('userns-remap', () => {
  const userns = require('../src/dock/runtime/userns');
  const { buildSpec } = require('../src/dock/runtime/spec');

  it('takes a range from /etc/subuid, adding one for the default user', () => {
    const dir = tmp();
    const subuid = path.join(dir, 'subuid');
    const subgid = path.join(dir, 'subgid');
    fs.writeFileSync(subuid, 'alice:100000:65536\n');
    fs.writeFileSync(subgid, 'alice:100000:65536\nbob:300000:65536');
    const r = userns.resolveRemap('default', { subuid, subgid });
    assert.deepStrictEqual(r, { uid: 165536, gid: 365536, size: 65536, user: 'tnc-remap' });
    assert.match(fs.readFileSync(subgid, 'utf8'), /bob:300000:65536\ntnc-remap:365536:65536\n$/);
    assert.deepStrictEqual(userns.resolveRemap('default', { subuid, subgid }), r, 'the second time it is found');
    assert.deepStrictEqual(userns.resolveRemap('alice', { subuid, subgid }), { uid: 100000, gid: 100000, size: 65536, user: 'alice' });
    assert.throws(() => userns.resolveRemap('carol', { subuid, subgid }), /no range/);
    assert.strictEqual(userns.resolveRemap('', { subuid, subgid }), null);
  });

  it('moves ids into and out of the range', () => {
    assert.strictEqual(userns.shiftId(0, 100000, 65536, true), 100000);
    assert.strictEqual(userns.shiftId(70000, 100000, 65536, true), 165534);
    assert.strictEqual(userns.shiftId(100033, 100000, 65536, false), 33);
    assert.strictEqual(userns.shiftId(0, 100000, 65536, false), 65534);
  });

  it('rewrites tar owners (ustar and PAX) and drops the names', () => {
    const tar = require('../src/dock/image/tar');
    const chunks = [];
    tar.entry(chunks, { name: 'a.txt', mode: 0o644, size: 2, mtime: 0, type: '0', uid: 33, gid: 44 }, Buffer.from('hi'));
    tar.entry(chunks, { name: `${'d'.repeat(120)}/f`, mode: 0o644, size: 1, mtime: 0, type: '0', uid: 0, gid: 0 }, Buffer.from('x'));
    chunks.push(tar.END);
    const input = Buffer.concat(chunks);
    const r = { uid: 100000, gid: 200000, size: 65536 };
    const t = userns.tarShifter(r, true);
    const out = Buffer.concat([t.push(input.subarray(0, 700)), t.push(input.subarray(700)), t.end()]);
    const seen = [];
    const reader = new tar.TarReader(e => { seen.push(e.name); return null; });
    reader.push(out);
    assert.deepStrictEqual(seen, ['a.txt', `${'d'.repeat(120)}/f`]);
    const owner = off => parseInt(out.subarray(off, off + 8).toString().replace(/\0.*/, ''), 8);
    assert.deepStrictEqual([owner(108), owner(116)], [100033, 200044]);
    const back = userns.tarShifter(r, false);
    const again = Buffer.concat([back.push(out), back.end()]);
    assert.deepStrictEqual([parseInt(again.subarray(108, 116).toString(), 8), parseInt(again.subarray(116, 124).toString(), 8)], [33, 44]);
    const asRoot = userns.tarShifter(r, true, { asRoot: true });
    const rooted = Buffer.concat([asRoot.push(input), asRoot.end()]);
    assert.strictEqual(parseInt(rooted.subarray(108, 116).toString(), 8), 100000);
  });

  it('gives a remapped container a user namespace with the mappings', () => {
    const spec = buildSpec({ id: 'c', rootfs: '/r', args: ['sh'], env: [], cwd: '/', mounts: [], hostConfig: {}, userns: { uid: 100000, gid: 200000, size: 65536 } });
    assert.ok(spec.linux.namespaces.some(n => n.type === 'user'));
    assert.deepStrictEqual(spec.linux.uidMappings, [{ containerID: 0, hostID: 100000, size: 65536 }]);
    assert.deepStrictEqual(spec.linux.gidMappings, [{ containerID: 0, hostID: 200000, size: 65536 }]);
    const plain = buildSpec({ id: 'c', rootfs: '/r', args: ['sh'], env: [], cwd: '/', mounts: [], hostConfig: {} });
    assert.ok(!plain.linux.namespaces.some(n => n.type === 'user') && !plain.linux.uidMappings);
  });

  it('refuses host namespaces and --privileged unless --userns=host', () => {
    const { Engine } = require('../src/dock/engine');
    const e = Object.create(Engine.prototype);
    e._userns = { uid: 100000, gid: 100000, size: 65536 };
    assert.deepStrictEqual(e._containerUserns({}), { uid: 100000, gid: 100000, size: 65536 });
    assert.strictEqual(e._containerUserns({ UsernsMode: 'host', Privileged: true }), null);
    assert.throws(() => e._containerUserns({ Privileged: true }), /--userns=host/);
    assert.throws(() => e._containerUserns({ NetworkMode: 'host' }), /--network=host/);
    assert.throws(() => e._containerUserns({ PidMode: 'host' }), /--pid=host/);
    assert.throws(() => e._containerUserns({ UsernsMode: 'keep-id' }), /not supported/);
    e._userns = null;
    assert.strictEqual(e._containerUserns({ Privileged: true }), null);
  });
});

/* ── signatures ──────────────────────────────────────────────────────── */

describe('image signatures', () => {
  const sign = require('../src/dock/image/sign');

  it('writes the simple-signing payload cosign expects', () => {
    const ref = parseReference('ghcr.io/me/app:1');
    const p = JSON.parse(sign.payload(sign.identity(ref), 'sha256:' + 'a'.repeat(64)));
    assert.strictEqual(p.critical.type, 'cosign container image signature');
    assert.deepStrictEqual(Object.values(p.critical.identity), ['ghcr.io/me/app']);
    assert.deepStrictEqual(Object.values(p.critical.image), ['sha256:' + 'a'.repeat(64)]);
    assert.strictEqual(p.optional, null);
    assert.strictEqual(sign.sigTag('sha256:abc'), 'sha256-abc.sig');
    assert.match(sign.identity(parseReference('alpine')), /\/library\/alpine$/);
  });

  it('encrypts keys with a password and refuses a wrong one', () => {
    const { privatePem, publicPem } = sign.generateKeyPair('pw');
    assert.match(privatePem, /ENCRYPTED PRIVATE KEY/);
    assert.match(publicPem, /PUBLIC KEY/);
    assert.ok(sign.privateKey(privatePem, 'pw'));
    assert.throws(() => sign.privateKey(privatePem, 'nope'), /encrypted|private key/);
    assert.throws(() => sign.privateKey('-----BEGIN ENCRYPTED SIGSTORE PRIVATE KEY-----\nx\n-----END ENCRYPTED SIGSTORE PRIVATE KEY-----'), /cosign/);
  });

  it('signs in the registry, verifies with the public key only, and adds a second signature', async () => {
    const reg = memRegistry();
    const host = await reg.start();
    try {
      const image = Buffer.from(JSON.stringify({ schemaVersion: 2, mediaType: 'application/vnd.oci.image.manifest.v1+json', config: {}, layers: [] }));
      reg.manifests.set('me/app:1', { body: image, type: 'application/vnd.oci.image.manifest.v1+json' });
      reg.manifests.set(`me/app:${sha(image)}`, { body: image, type: 'application/vnd.oci.image.manifest.v1+json' });
      const engine = { _credentials: () => null };
      const a = sign.generateKeyPair();
      const b = sign.generateKeyPair();
      const r = await sign.signImage(engine, `${host}/me/app:1`, { key: a.privatePem });
      assert.strictEqual(r.digest, sha(image));
      assert.strictEqual(r.signatures, 1);
      const ok = await sign.verifyImage(engine, `${host}/me/app:1`, { key: a.publicPem });
      assert.strictEqual(ok.verified.length, 1);
      assert.strictEqual(ok.verified[0].identity, `${host}/me/app`);
      assert.strictEqual((await sign.verifyImage(engine, `${host}/me/app:1`, { key: b.publicPem })).verified.length, 0, 'another key does not verify');
      const two = await sign.signImage(engine, `${host}/me/app:1`, { key: b.privatePem, annotations: { by: 'ci' } });
      assert.strictEqual(two.signatures, 2);
      assert.strictEqual((await sign.verifyImage(engine, `${host}/me/app:1`, { key: a.publicPem })).verified.length, 1, 'the first one is kept');
      const vb = await sign.verifyImage(engine, `${host}/me/app:1`, { key: b.publicPem });
      assert.deepStrictEqual(vb.verified[0].annotations, { by: 'ci' });
    } finally { await reg.stop(); }
  });

  it('matches trust policy scopes', () => {
    assert.ok(sign.scopeMatches('ghcr.io/me/*', 'ghcr.io/me/app'));
    assert.ok(!sign.scopeMatches('ghcr.io/me/*', 'ghcr.io/other/app'));
    assert.ok(sign.scopeMatches('*', 'anything/at/all'));
    const rules = sign.policyFor(parseReference('ghcr.io/me/app:1'), [{ scope: 'ghcr.io/me/*', key: '/k.pub' }, { scope: 'quay.io/*', key: '/q.pub' }]);
    assert.deepStrictEqual(rules.map(r => r.key), ['/k.pub']);
  });
});

/* ── scans ───────────────────────────────────────────────────────────── */

describe('image scan', () => {
  const scan = require('../src/dock/image/scan');
  const tar = require('../src/dock/image/tar');

  const layer = files => {
    const chunks = [];
    for (const [name, text] of Object.entries(files)) {
      const data = Buffer.from(text);
      tar.entry(chunks, { name, mode: 0o644, size: data.length, mtime: 0, type: '0' }, data);
    }
    chunks.push(tar.END);
    return zlib.gzipSync(Buffer.concat(chunks));
  };

  const image = () => {
    const blobs = tmp();
    const l1 = layer({
      'etc/os-release': 'ID=alpine\nVERSION_ID=3.20.3\nPRETTY_NAME="Alpine Linux v3.20"\n',
      'lib/apk/db/installed': 'P:musl\nV:1.2.5-r0\no:musl\n\nP:libcrypto3\nV:3.3.1-r0\no:openssl\n\n',
      'app/node_modules/lodash/package.json': '{"name":"lodash","version":"4.17.20"}',
      'app/node_modules/gone/package.json': '{"name":"gone","version":"1.0.0"}',
      'usr/lib/python3.12/site-packages/requests-2.31.0.dist-info/METADATA': 'Metadata-Version: 2.1\nName: requests\nVersion: 2.31.0\n\nbody',
    });
    const l2 = layer({ 'app/node_modules/.wh.gone': '' });
    const layers = [l1, l2].map(b => { fs.writeFileSync(path.join(blobs, sha(b).slice(7)), b); return { digest: sha(b), size: b.length, mediaType: 'application/vnd.oci.image.layer.v1.tar+gzip' }; });
    return { paths: { blobs }, requireImage: () => ({ id: 'sha256:img', layers }) };
  };

  it('scores CVSS v3 vectors', () => {
    assert.strictEqual(scan.cvss3('CVSS:3.1/AV:N/AC:L/PR:N/UI:N/S:U/C:H/I:H/A:H'), 9.8);
    assert.strictEqual(scan.cvss3('CVSS:3.1/AV:N/AC:L/PR:N/UI:R/S:C/C:L/I:L/A:N'), 6.1);
    assert.strictEqual(scan.cvss3('CVSS:3.1/AV:L/AC:L/PR:L/UI:N/S:U/C:N/I:N/A:N'), 0);
  });

  it('reads apk, npm and Python packages, after whiteouts', async () => {
    const r = await scan.scanImage(image(), 'app:1', { offline: true });
    assert.strictEqual(r.os.ID, 'alpine');
    const names = r.packages.map(p => `${p.type}:${p.name}@${p.version}`).sort();
    assert.deepStrictEqual(names, ['apk:libcrypto3@3.3.1-r0', 'apk:musl@1.2.5-r0', 'npm:lodash@4.17.20', 'pypi:requests@2.31.0']);
    assert.strictEqual(scan.osEcosystem(r.os), 'Alpine:v3.20');
  });

  it('reads dpkg status (installed only, source names for advisories)', () => {
    const p = scan.dpkgPackages('Package: libssl3\nStatus: install ok installed\nVersion: 3.0.11-1\nSource: openssl (3.0.11-1~deb12u2)\n\nPackage: old\nStatus: deinstall ok config-files\nVersion: 1\n');
    assert.deepStrictEqual(p, [{ type: 'deb', name: 'libssl3', version: '3.0.11-1', source: 'openssl', sourceVersion: '3.0.11-1~deb12u2' }]);
    assert.strictEqual(scan.osEcosystem({ ID: 'ubuntu', VERSION_ID: '22.04', VERSION: '22.04.4 LTS (Jammy)' }), 'Ubuntu:22.04:LTS');
  });

  it('asks OSV once in a batch and reports severity and fixes', async () => {
    const seen = [];
    const osv = http.createServer(async (req, res) => {
      const body = [];
      for await (const c of req) body.push(c);
      seen.push(`${req.method} ${req.url}`);
      if (req.url === '/v1/querybatch') {
        const q = JSON.parse(Buffer.concat(body)).queries;
        res.end(JSON.stringify({ results: q.map(x => ({ vulns: x.package.name === 'openssl' ? [{ id: 'ALPINE-CVE-1' }] : x.package.name === 'lodash' ? [{ id: 'GHSA-xxxx' }] : [] })) }));
      } else if (req.url === '/v1/vulns/ALPINE-CVE-1') {
        res.end(JSON.stringify({ id: 'ALPINE-CVE-1', aliases: ['CVE-2024-1'], summary: 'openssl bug', severity: [{ type: 'CVSS_V3', score: 'CVSS:3.1/AV:N/AC:L/PR:N/UI:N/S:U/C:H/I:H/A:H' }],
          affected: [{ package: { name: 'openssl', ecosystem: 'Alpine:v3.20' }, ranges: [{ events: [{ introduced: '0' }, { fixed: '3.3.2-r0' }] }] }] }));
      } else if (req.url === '/v1/vulns/GHSA-xxxx') {
        res.end(JSON.stringify({ id: 'GHSA-xxxx', aliases: ['CVE-2021-23337'], summary: 'Command injection', database_specific: { severity: 'HIGH' },
          affected: [{ package: { name: 'lodash', ecosystem: 'npm' }, ranges: [{ events: [{ introduced: '0' }, { fixed: '4.17.21' }] }] }] }));
      } else { res.writeHead(404); res.end(); }
    });
    await new Promise(r => osv.listen(0, '127.0.0.1', r));
    process.env.TNC_OSV_URL = `http://127.0.0.1:${osv.address().port}`;
    try {
      const r = await scan.scanImage(image(), 'app:1');
      assert.strictEqual(seen.filter(s => s.includes('querybatch')).length, 1);
      assert.deepStrictEqual(r.vulnerabilities.map(v => [v.severity, v.aliases[0], v.package, v.fixed]), [
        ['CRITICAL', 'CVE-2024-1', 'libcrypto3', '3.3.2-r0'],
        ['HIGH', 'CVE-2021-23337', 'lodash', '4.17.21'],
      ]);
      assert.strictEqual(r.counts.CRITICAL, 1);
    } finally {
      delete process.env.TNC_OSV_URL;
      osv.close();
    }
  });

  it('writes CycloneDX and SPDX SBOMs with package URLs', async () => {
    const r = await scan.scanImage(image(), 'app:1', { offline: true });
    const cdx = scan.sbom('cyclonedx', 'app:1', r);
    assert.strictEqual(cdx.bomFormat, 'CycloneDX');
    assert.ok(cdx.components.some(c => c.purl === 'pkg:apk/alpine/musl@1.2.5-r0?distro=alpine-3.20.3'));
    assert.ok(cdx.components.some(c => c.purl === 'pkg:npm/lodash@4.17.20'));
    const spdx = scan.sbom('spdx', 'app:1', r);
    assert.strictEqual(spdx.spdxVersion, 'SPDX-2.3');
    assert.strictEqual(spdx.packages.length, 4);
    assert.strictEqual(scan.purl({ type: 'npm', name: '@types/node', version: '20.1.0' }, {}), 'pkg:npm/%40types/node@20.1.0');
  });
});

/* ── overlay networks ────────────────────────────────────────────────── */

describe('overlay networks', () => {
  const { Network } = require('../src/dock/runtime/network');
  const Store = require('../src/dock/state/store');
  let store;
  before(() => { store = new Store(path.join(tmp(), 'state.db')); });

  it('spans machines: same subnet and VNI everywhere, own range and gateway on each', () => {
    const netA = new Network({ host: { kind: 'local' }, store });
    const a = netA.create({ Name: 'mesh', Driver: 'overlay', Options: { peers: '192.168.1.11,192.168.1.12' },
      IPAM: { Config: [{ Subnet: '10.20.0.0/16', IPRange: '10.20.1.0/24' }] } });
    assert.deepStrictEqual([a.driver, a.subnet, a.gateway, a.poolStart, a.poolEnd, a.prefixLen, a.mtu, a.port], ['overlay', '10.20.0.0/16', '10.20.1.1', '10.20.1.2', '10.20.1.255', 16, 1450, 4789]);
    assert.deepStrictEqual(a.peers, ['192.168.1.11', '192.168.1.12']);
    assert.match(a.bridgeIf, /^tnco-[0-9a-f]{8}$/);
    const other = new Network({ host: { kind: 'local' }, store: new Store(path.join(tmp(), 'state.db')) });
    const b = other.create({ Name: 'mesh', Driver: 'overlay', Options: { peers: '192.168.1.10' }, IPAM: { Config: [{ Subnet: '10.20.0.0/16', IPRange: '10.20.2.0/24' }] } });
    assert.strictEqual(a.vni, b.vni, 'the name gives the same VNI on each machine');
    assert.strictEqual(b.gateway, '10.20.2.1');
  });

  it('checks what it is given', () => {
    const n = new Network({ host: { kind: 'local' }, store });
    assert.throws(() => n.create({ Name: 'o1', Driver: 'overlay', Options: {} }), /needs its subnet/);
    assert.throws(() => n.create({ Name: 'o2', Driver: 'overlay', Options: { peers: '10.0.0.5' }, IPAM: { Config: [{ Subnet: '10.30.0.0/16' }] } }), /--ip-range/);
    assert.throws(() => n.create({ Name: 'o3', Driver: 'overlay', Options: { peers: 'host.example' }, IPAM: { Config: [{ Subnet: '10.30.0.0/16', IPRange: '10.30.1.0/24' }] } }), /not an IPv4/);
    assert.throws(() => n.create({ Name: 'o4', Driver: 'overlay', Options: { vni: '0' }, IPAM: { Config: [{ Subnet: '10.31.0.0/16' }] } }), /vni/);
    assert.throws(() => n.create({ Name: 'o5', Driver: 'overlay', Options: {}, IPAM: { Config: [{ Subnet: '10.20.5.0/24' }] } }), /overlaps network mesh/);
    assert.throws(() => n.create({ Name: 'o6', Driver: 'overlay', Options: {}, IPAM: { Config: [{ Subnet: '172.28.4.0/24' }] } }), /overlaps network bridge/);
    for (const kind of ['vm', 'wsl', 'rootless']) {
      assert.throws(() => new Network({ host: { kind }, store }).create({ Name: 'x', Driver: 'overlay', Options: {} }), /need dock on Linux as root/);
    }
  });
});

/* ── housekeeping and the follow-ups ─────────────────────────────────── */

describe('unpacked layers nothing uses are removed', { skip: process.platform === 'win32' }, () => {
  it('keeps the listed layers, temporary unpacks and the empty layer', () => {
    const src = fs.readFileSync(path.join(__dirname, '..', 'src', 'dock', 'engine.js'), 'utf8');
    const script = eval(src.match(/const LAYER_GC = (`[\s\S]*?`);/)[1]);
    const root = tmp();
    for (const d of ['layers/aaa', 'layers/bbb', 'layers/empty', 'layers/ccc.tmp.12', 'layers-100000/aaa', 'layers-100000/ddd']) fs.mkdirSync(path.join(root, d), { recursive: true });
    for (const f of ['layers/aaa.done', 'layers/bbb.done', 'layers-100000/aaa.done', 'layers-100000/ddd.done']) fs.writeFileSync(path.join(root, f), '');
    const out = require('child_process').execFileSync('sh', ['-c', script, 'sh', root], { input: 'aaa\n', encoding: 'utf8' });
    assert.strictEqual(out.trim(), '2');
    const left = d => fs.readdirSync(path.join(root, d)).sort();
    assert.deepStrictEqual(left('layers'), ['aaa', 'aaa.done', 'ccc.tmp.12', 'empty']);
    assert.deepStrictEqual(left('layers-100000'), ['aaa', 'aaa.done']);
  });
});

describe('overlay names across machines', () => {
  const { OverlayNames, broadcastOf, inSubnet } = require('../src/dock/runtime/overlaydns');
  const net = { id: 'f'.repeat(64), name: 'mesh', driver: 'overlay', subnet: '10.20.0.0/16', gateway: '10.20.1.1', vni: 77, peers: ['192.168.1.11'] };
  const engine = (containers = []) => {
    const e = { refreshed: 0, host: { kind: 'local' }, log: () => {},
      store: { listNetworks: () => [net], listContainers: () => containers },
      _refreshDns: async () => { e.refreshed++; } };
    return e;
  };

  it('works out broadcast addresses and subnets', () => {
    assert.strictEqual(broadcastOf('10.20.0.0/16'), '10.20.255.255');
    assert.ok(inSubnet('10.20.9.9', '10.20.0.0/16') && !inSubnet('10.21.0.1', '10.20.0.0/16'));
  });

  it('announces this machine\'s containers, and again only when they change or at the heartbeat', () => {
    const e = engine([{ state: 'running', name: 'api', runtime: { networks: { mesh: { ip: '10.20.1.2', aliases: ['backend'] } } } },
                      { state: 'exited', name: 'old', runtime: { networks: { mesh: { ip: '10.20.1.3' } } } }]);
    const o = new OverlayNames(e);
    const sent = [];
    o.sock = { send: (msg, port, addr) => sent.push({ m: JSON.parse(msg), port, addr }) };
    o.announce();
    o.announce();
    assert.strictEqual(sent.length, 1);
    assert.deepStrictEqual(sent[0], { m: { t: 'tnc-overlay', v: 1, vni: 77, from: '10.20.1.1', records: [['api', '10.20.1.2'], ['backend', '10.20.1.2']] }, port: 7946, addr: '10.20.255.255' });
  });

  it('takes records only from another machine\'s gateway, inside the subnet', () => {
    const e = engine();
    const o = new OverlayNames(e);
    const msg = (from, records, extra = {}) => Buffer.from(JSON.stringify({ t: 'tnc-overlay', v: 1, vni: 77, from, records, ...extra }));
    o._receive(msg('10.20.2.1', [['db', '10.20.2.5'], ['evil', '8.8.8.8'], ['bad name', '10.20.2.6']]), { address: '10.20.2.1' });
    o._receive(msg('10.20.3.1', [['spoof', '10.20.3.9']]), { address: '10.20.3.77' });     // not sent from that gateway
    o._receive(msg('10.20.1.1', [['me', '10.20.1.9']]), { address: '10.20.1.1' });         // our own broadcast
    o._receive(msg('10.20.4.1', [['x', '10.20.4.2']], { vni: 5 }), { address: '10.20.4.1' });
    assert.deepStrictEqual(o.dnsLines(), [`a ${'f'.repeat(12)} db 10.20.2.5`]);
    assert.strictEqual(e.refreshed, 1);
    o._receive(msg('10.20.2.1', [['db', '10.20.2.5']]), { address: '10.20.2.1' });
    assert.strictEqual(e.refreshed, 1, 'the same records again change nothing');
    o.remote.get(77).get('10.20.2.1').at -= 60000;
    o._expire();
    assert.deepStrictEqual(o.dnsLines(), []);
  });
});

describe('RPM databases', () => {
  const scan = require('../src/dock/image/scan');

  // an RPM header blob with string and int32 tags, as rpmdb.sqlite stores it
  const header = tags => {
    const entries = [];
    const data = [];
    let off = 0;
    for (const [tag, value] of tags) {
      const isInt = typeof value === 'number';
      if (isInt && off % 4) { const pad = 4 - (off % 4); data.push(Buffer.alloc(pad)); off += pad; }
      const buf = isInt ? (() => { const b = Buffer.alloc(4); b.writeUInt32BE(value); return b; })() : Buffer.from(value + '\0');
      const e = Buffer.alloc(16);
      e.writeUInt32BE(tag, 0); e.writeUInt32BE(isInt ? 4 : 6, 4); e.writeUInt32BE(off, 8); e.writeUInt32BE(1, 12);
      entries.push(e); data.push(buf); off += buf.length;
    }
    const head = Buffer.alloc(8);
    head.writeUInt32BE(entries.length, 0); head.writeUInt32BE(off, 4);
    return Buffer.concat([head, ...entries, ...data]);
  };

  it('reads name, epoch, version, release, arch and source from headers', () => {
    const h = scan.rpmHeader(header([[1000, 'openssl-libs'], [1001, '3.0.7'], [1002, '24.el9'], [1003, 1], [1022, 'aarch64'], [1044, 'openssl-3.0.7-24.el9.src.rpm']]));
    assert.deepStrictEqual(h, { NAME: 'openssl-libs', VERSION: '3.0.7', RELEASE: '24.el9', EPOCH: 1, ARCH: 'aarch64', SOURCERPM: 'openssl-3.0.7-24.el9.src.rpm' });
  });

  it('lists the packages of an rpmdb.sqlite, without gpg-pubkey', () => {
    const { DatabaseSync } = require('node:sqlite');
    const file = path.join(tmp(), 'rpmdb.sqlite');
    const db = new DatabaseSync(file);
    db.exec('CREATE TABLE Packages (hnum INTEGER PRIMARY KEY AUTOINCREMENT, blob BLOB NOT NULL)');
    const ins = db.prepare('INSERT INTO Packages (blob) VALUES (?)');
    ins.run(header([[1000, 'bash'], [1001, '5.1.8'], [1002, '6.el9'], [1022, 'aarch64'], [1044, 'bash-5.1.8-6.el9.src.rpm']]));
    ins.run(header([[1000, 'gpg-pubkey'], [1001, 'abc'], [1002, '1']]));
    db.close();
    const pkgs = scan.rpmPackages(fs.readFileSync(file));
    assert.deepStrictEqual(pkgs, [{ type: 'rpm', name: 'bash', version: '5.1.8-6.el9', arch: 'aarch64', source: 'bash' }]);
    assert.strictEqual(scan.osEcosystem({ ID: 'almalinux', VERSION_ID: '9.2' }), 'AlmaLinux:9');
    assert.strictEqual(scan.osEcosystem({ ID: 'rocky', VERSION_ID: '9.2' }), 'Rocky Linux:9');
    assert.strictEqual(scan.purl(pkgs[0], { ID: 'almalinux', VERSION_ID: '9.2' }), 'pkg:rpm/almalinux/bash@5.1.8-6.el9?distro=almalinux-9.2&arch=aarch64');
  });
});

describe('remapped builds', () => {
  const { Builder } = require('../src/dock/build/builder');

  it('gives step files to the range\'s ids, and plain ids without remap', () => {
    const b = Object.create(Builder.prototype);
    b.userns = { uid: 100000, gid: 200000, size: 65536 };
    assert.strictEqual(b._owner(), '100000:200000');
    assert.strictEqual(b._owner(33, '44'), '100033:200044');
    b.userns = null;
    assert.strictEqual(b._owner(33, 44), '33:44');
  });

  it('keyless signing says what it needs when cosign is missing', async () => {
    const { trust } = require('../src/dock/cli/trust');
    const save = process.env.PATH;
    process.env.PATH = tmp();
    try {
      await assert.rejects(trust(['sign', '--keyless', 'ghcr.io/me/app:1'], { api: {}, out: { write() {} }, err: { write() {} } }), /needs cosign/);
    } finally { process.env.PATH = save; }
  });
});

describe('buildx multi-platform push through dock', () => {
  const bk = require('../src/dock/build/buildkit');
  const { MULTI_PLATFORM_STORE_STATUS } = require('../src/dock/api/wire');
  const str = (field, s) => { const b = Buffer.from(s); return Buffer.concat([bk.varint(field << 3 | 2), bk.varint(b.length), b]); };
  const msg = (field, body) => Buffer.concat([bk.varint(field << 3 | 2), bk.varint(body.length), body]);
  const entry = (k, v) => Buffer.concat([str(1, k), str(2, v)]);

  it('turns a push into a stored result dock pushes itself', () => {
    const exporter = Buffer.concat([str(1, 'image'), msg(2, entry('name', 'ghcr.io/me/app:1')), msg(2, entry('push', 'true'))]);
    const plan = {};
    const out = bk.rewriteSolveRequest(msg(13, exporter), plan);
    assert.deepStrictEqual(plan, { names: 'ghcr.io/me/app:1', push: true });
    assert.ok(out.includes(Buffer.from('false')) && !out.includes(Buffer.from('true')));
    const reg = {};
    const viaRegistry = bk.rewriteSolveRequest(msg(13, Buffer.concat([str(1, 'registry'), msg(2, entry('name', 'r/x:1'))])), reg);
    assert.ok(reg.push && viaRegistry.includes(Buffer.from('image')) && !viaRegistry.includes(Buffer.from('registry')));
    const none = {};
    bk.rewriteSolveRequest(msg(13, Buffer.concat([str(1, 'image'), msg(2, entry('push', 'false'))])), none);
    assert.ok(!none.push);
  });

  it('says it keeps multi-platform images, which buildx needs for --platform a,b', () => {
    assert.deepStrictEqual(MULTI_PLATFORM_STORE_STATUS, ['driver-type', 'io.containerd.snapshotter.v1']);
  });
});
