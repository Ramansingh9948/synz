/**
 * tests/dock-registry.test.js
 * dock registry auth + push: WWW-Authenticate parsing, the credential store,
 * and the OCI upload sequence against a fake token-auth registry on loopback.
 * No Linux runtime or network needed.
 */

'use strict';

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert');
const fs     = require('fs');
const os     = require('os');
const path   = require('path');
const http   = require('http');
const crypto = require('crypto');

const Store = require('../src/dock/state/store');
const { DockDaemon } = require('../src/dock/daemon');
const { request } = require('../src/dock/client');
const { parseReference } = require('../src/dock/image/reference');
const { AuthStore, normalizeRegistry } = require('../src/dock/image/auth');
const { parseAuthenticate, parseChallenge, registryScheme, pushImage, pushIndex, pullImage, verifyLogin, ociLayerType, mirrorsFor, MEDIA } = require('../src/dock/image/registry');
const { DEFAULT_REGISTRY, DEFAULT_REGISTRY_HOST, DEFAULT_REGISTRY_API, REGISTRY_AUTH_HEADER, LAYER_V2_GZIP } = require('../src/dock/api/wire');

const skip = Store.isSupported() ? false : `dock requires node:sqlite (Node >= 22.5), running ${process.version}`;
const sha = buf => 'sha256:' + crypto.createHash('sha256').update(buf).digest('hex');
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'tnc-dock-reg-'));

/*
  A registry with token auth: every /v2 call needs a Bearer token from /token,
  which needs Basic USER:PASS. Tokens carry the scopes they grant. Records every
  request as "METHOD path" (query stripped except mount/digest markers).
*/
function fakeRegistry({ user = 'tnc', pass = 's3cret', bearer = true } = {}) {
  const blobs = new Map();        // digest → Buffer (global; repos share storage)
  const repoBlobs = new Map();    // repo → Set(digest)
  const manifests = new Map();    // "repo:ref" → { raw, type }
  const uploads = new Map();
  const tokens = new Map();
  const log = [];
  let origin = '';
  const okBasic = h => h === 'Basic ' + Buffer.from(`${user}:${pass}`).toString('base64');
  const inRepo = (repo, d) => repoBlobs.get(repo)?.has(d);
  const addToRepo = (repo, d) => { if (!repoBlobs.has(repo)) repoBlobs.set(repo, new Set()); repoBlobs.get(repo).add(d); };

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, origin);
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const body = Buffer.concat(chunks);
    const mark = url.searchParams.has('mount') ? '?mount' : url.searchParams.has('digest') ? '?digest' : '';
    log.push({ line: `${req.method} ${url.pathname}${mark}`, auth: (req.headers.authorization || '').split(' ')[0], headers: req.headers, url });

    if (url.pathname === '/token') {
      if (!okBasic(req.headers.authorization)) { res.writeHead(401); return res.end('{}'); }
      const t = crypto.randomBytes(8).toString('hex');
      tokens.set(t, url.searchParams.getAll('scope'));
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ token: t }));
    }

    const m = /^\/v2\/(.*?)\/(blobs|manifests)\/(.*)$/.exec(url.pathname);
    const repo = m?.[1];
    const need = req.method === 'GET' || req.method === 'HEAD' ? 'pull' : 'push';
    const authz = req.headers.authorization || '';
    let allowed;
    if (bearer) {
      const scopes = tokens.get(authz.replace(/^Bearer /, '')) || [];
      allowed = url.pathname === '/v2/' ? authz.startsWith('Bearer ') && tokens.has(authz.slice(7))
        : scopes.some(s => s.startsWith(`repository:${repo}:`) && s.split(':')[2].split(',').includes(need));
    } else {
      allowed = okBasic(authz);
    }
    if (!allowed) {
      const challenge = bearer
        ? `Bearer realm="${origin}/token",service="fake-registry",scope="repository:${repo || ''}:pull"`
        : 'Basic realm="fake"';
      res.writeHead(401, { 'WWW-Authenticate': challenge, 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ errors: [{ code: 'UNAUTHORIZED', message: 'authentication required' }] }));
    }
    if (url.pathname === '/v2/') { res.writeHead(200); return res.end('{}'); }

    const [, , kind, rest] = m;
    if (kind === 'blobs' && rest === 'uploads/' && req.method === 'POST') {
      const mount = url.searchParams.get('mount');
      const from = url.searchParams.get('from');
      if (mount && from && inRepo(from, mount)) {
        addToRepo(repo, mount);
        res.writeHead(201, { Location: `/v2/${repo}/blobs/${mount}` });
        return res.end();
      }
      const id = crypto.randomBytes(6).toString('hex');
      uploads.set(id, repo);
      res.writeHead(202, { Location: `/v2/${repo}/blobs/uploads/${id}?_state=abc` });
      return res.end();
    }
    if (kind === 'blobs' && rest.startsWith('uploads/') && req.method === 'PUT') {
      const digest = url.searchParams.get('digest');
      if (url.searchParams.get('_state') !== 'abc' || sha(body) !== digest) { res.writeHead(400); return res.end('{"errors":[{"message":"digest invalid"}]}'); }
      blobs.set(digest, body);
      addToRepo(repo, digest);
      res.writeHead(201, { Location: `/v2/${repo}/blobs/${digest}` });
      return res.end();
    }
    if (kind === 'blobs' && (req.method === 'HEAD' || req.method === 'GET')) {
      if (!inRepo(repo, rest)) { res.writeHead(404); return res.end(); }
      const b = blobs.get(rest);
      res.writeHead(200, { 'Content-Length': b.length });
      return res.end(req.method === 'HEAD' ? undefined : b);
    }
    if (kind === 'manifests' && req.method === 'PUT') {
      const doc = JSON.parse(body.toString('utf8'));
      if (doc.manifests) {
        // an index: every entry must already be in this repository
        for (const d of doc.manifests) if (!manifests.has(`${repo}:${d.digest}`)) { res.writeHead(400); return res.end('{"errors":[{"message":"manifest unknown"}]}'); }
      } else {
        for (const d of [doc.config, ...doc.layers]) {
          if (!inRepo(repo, d.digest)) { res.writeHead(400); return res.end('{"errors":[{"message":"blob unknown"}]}'); }
        }
      }
      manifests.set(`${repo}:${rest}`, { raw: body, type: req.headers['content-type'] });
      manifests.set(`${repo}:${sha(body)}`, { raw: body, type: req.headers['content-type'] });
      res.writeHead(201);
      return res.end();
    }
    if (kind === 'manifests' && req.method === 'GET') {
      const mf = manifests.get(`${repo}:${rest}`);
      if (!mf) { res.writeHead(404); return res.end(); }
      res.writeHead(200, { 'Content-Type': mf.type });
      return res.end(mf.raw);
    }
    res.writeHead(404);
    res.end();
  });

  return {
    blobs, repoBlobs, manifests, log, addToRepo,
    start: () => new Promise(r => server.listen(0, '127.0.0.1', () => { origin = `http://127.0.0.1:${server.address().port}`; r(); })),
    stop: () => new Promise(r => { server.closeAllConnections?.(); server.close(r); }),
    get host() { return `127.0.0.1:${server.address().port}`; },
    reset() { log.length = 0; },
  };
}

// A local image: config + two gzip layers on disk, recorded the way pulls and builds record them.
function makeImage(blobsDir) {
  fs.mkdirSync(blobsDir, { recursive: true });
  const write = buf => { const d = sha(buf); fs.writeFileSync(path.join(blobsDir, d.slice(7)), buf); return d; };
  const l1 = crypto.randomBytes(3000);
  const l2 = crypto.randomBytes(5000);
  const config = Buffer.from(JSON.stringify({ architecture: 'arm64', os: 'linux', config: { Cmd: ['sh'] }, rootfs: { type: 'layers', diff_ids: [] } }));
  return {
    id: write(config),
    repoTags: [], repoDigests: [], digest: null, size: l1.length + l2.length,
    layers: [
      { digest: write(l1), size: l1.length, mediaType: LAYER_V2_GZIP },
      { digest: write(l2), size: l2.length, mediaType: MEDIA.OCI_LAYER_GZIP },
    ],
    config: JSON.parse(config), architecture: 'arm64', os: 'linux', createdAt: Date.now(),
  };
}

describe('registry auth header parsing', () => {
  it('parses Bearer challenges with realm, service and scope', () => {
    const c = parseAuthenticate('Bearer realm="https://auth.example.com/token",service="registry.example.com",scope="repository:org/app:pull,push"');
    assert.deepStrictEqual(c, { scheme: 'bearer', realm: 'https://auth.example.com/token', service: 'registry.example.com', scope: 'repository:org/app:pull,push' });
  });

  it('handles spacing, unquoted values, case and escapes', () => {
    const c = parseAuthenticate('bearer  Realm = "https://a/t" , service=svc, error="insufficient_scope", scope="repository:a:pull repository:b:pull"');
    assert.strictEqual(c.scheme, 'bearer');
    assert.strictEqual(c.realm, 'https://a/t');
    assert.strictEqual(c.service, 'svc');
    assert.strictEqual(c.error, 'insufficient_scope');
    assert.strictEqual(c.scope, 'repository:a:pull repository:b:pull');
    assert.strictEqual(parseAuthenticate('Bearer realm="a\\"b"').realm, 'a"b');
  });

  it('recognises Basic and rejects junk', () => {
    assert.deepStrictEqual(parseAuthenticate('Basic realm="Registry Realm"'), { scheme: 'basic', realm: 'Registry Realm' });
    assert.strictEqual(parseAuthenticate(''), null);
    assert.strictEqual(parseAuthenticate(null), null);
    assert.strictEqual(parseAuthenticate('Negotiate abc'), null);
    assert.strictEqual(parseAuthenticate('Bearer service="x"'), null, 'a Bearer challenge needs a realm');
    assert.strictEqual(parseChallenge('Basic realm="x"'), null);
  });

  it('uses plain HTTP only for loopback or listed registries', () => {
    assert.strictEqual(registryScheme('localhost:5000'), 'http');
    assert.strictEqual(registryScheme('127.0.0.1:15000'), 'http');
    assert.strictEqual(registryScheme('[::1]:5000'), 'http');
    assert.strictEqual(registryScheme('ghcr.io'), 'https');
    assert.strictEqual(registryScheme('10.0.0.5:5000', {}), 'https');
    assert.strictEqual(registryScheme('10.0.0.5:5000', { TNC_DOCK_INSECURE_REGISTRIES: 'reg.lan, 10.0.0.5:5000' }), 'http');
  });

  it('names pushed layers in OCI terms', () => {
    assert.strictEqual(ociLayerType(LAYER_V2_GZIP), MEDIA.OCI_LAYER_GZIP);
    assert.strictEqual(ociLayerType(MEDIA.OCI_LAYER_GZIP), MEDIA.OCI_LAYER_GZIP);
    assert.strictEqual(ociLayerType(MEDIA.OCI_LAYER), MEDIA.OCI_LAYER);
  });
});

describe('registry settings: insecure hosts and mirrors', () => {
  it('reads plain-HTTP hosts from the environment, the settings and http:// mirrors', () => {
    assert.strictEqual(registryScheme('localhost:5000', {}, {}), 'http');
    assert.strictEqual(registryScheme('reg.lan:5000', {}, {}), 'https');
    assert.strictEqual(registryScheme('reg.lan:5000', { TNC_DOCK_INSECURE_REGISTRIES: 'reg.lan:5000' }, {}), 'http');
    assert.strictEqual(registryScheme('reg.lan:5000', {}, { insecureRegistries: ['REG.lan:5000'] }), 'http');
    assert.strictEqual(registryScheme('mirror.lan', {}, { registryMirrors: ['http://mirror.lan'] }), 'http');
  });

  it('uses mirrors only for the public default registry', () => {
    const cfg = { registryMirrors: ['https://mirror.gcr.io/', 'mirror.lan:5000', 'not a url'] };
    assert.deepStrictEqual(mirrorsFor(parseReference('alpine:3.20'), cfg), ['mirror.gcr.io', 'mirror.lan:5000']);
    assert.deepStrictEqual(mirrorsFor(parseReference('ghcr.io/me/app:1'), cfg), []);
  });
});

describe('registry credentials in a keychain', () => {
  const fakeKeychain = () => {
    const items = new Map();
    return { items, name: 'fake', set: (h, pw) => items.set(h, pw), get: h => items.get(h) ?? null, remove: h => items.delete(h) };
  };

  it('keeps only the user name in auth.json and the password in the keychain', () => {
    const dir = tmp();
    const file = path.join(dir, 'auth.json');
    const kc = fakeKeychain();
    const s = new AuthStore(file, { keychain: kc });
    s.set('ghcr.io', { username: 'me', password: 'pw' });
    assert.deepStrictEqual(JSON.parse(fs.readFileSync(file, 'utf8')), { 'ghcr.io': { username: 'me', store: 'keychain' } });
    assert.strictEqual(kc.items.get('ghcr.io'), 'pw');
    assert.deepStrictEqual(s.get('ghcr.io'), { username: 'me', password: 'pw' });
    assert.strictEqual(s.remove('ghcr.io'), true);
    assert.strictEqual(kc.items.has('ghcr.io'), false);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('moves a login saved in the file into the keychain when it is used', () => {
    const dir = tmp();
    const file = path.join(dir, 'auth.json');
    fs.writeFileSync(file, JSON.stringify({ 'localhost:5000': { username: 'a', password: 'b' } }));
    const kc = fakeKeychain();
    const s = new AuthStore(file, { keychain: kc });
    assert.deepStrictEqual(s.get('localhost:5000'), { username: 'a', password: 'b' });
    assert.strictEqual(kc.items.get('localhost:5000'), 'b');
    assert.strictEqual(JSON.parse(fs.readFileSync(file, 'utf8'))['localhost:5000'].password, undefined);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('falls back to the file when the keychain refuses', () => {
    const dir = tmp();
    const file = path.join(dir, 'auth.json');
    const s = new AuthStore(file, { keychain: { set: () => { throw new Error('locked'); }, get: () => null, remove: () => {} } });
    s.set('ghcr.io', { username: 'me', password: 'pw' });
    assert.deepStrictEqual(JSON.parse(fs.readFileSync(file, 'utf8'))['ghcr.io'], { username: 'me', password: 'pw' });
    fs.rmSync(dir, { recursive: true, force: true });
  });
});

describe('registry credential store', () => {
  it('normalizes registry addresses to one key per host', () => {
    for (const a of ['', DEFAULT_REGISTRY, DEFAULT_REGISTRY_HOST, DEFAULT_REGISTRY_API, `https://${DEFAULT_REGISTRY_API}/v2/`]) {
      assert.strictEqual(normalizeRegistry(a), DEFAULT_REGISTRY_HOST, a);
    }
    assert.strictEqual(normalizeRegistry('https://GHCR.io/'), 'ghcr.io');
    assert.strictEqual(normalizeRegistry('localhost:5000/v2/'), 'localhost:5000');
    assert.throws(() => normalizeRegistry('me@ghcr.io'), /invalid registry/);
  });

  it('writes auth.json with mode 0600 and removes entries', { skip: process.platform === 'win32' && 'POSIX modes' }, () => {
    const dir = tmp();
    const file = path.join(dir, 'auth.json');
    const s = new AuthStore(file, { keychain: null });
    assert.strictEqual(s.get('ghcr.io'), null);
    s.set('https://ghcr.io', { username: 'me', password: 'pw' });
    s.set('localhost:5000', { username: 'a', password: 'b' });
    assert.strictEqual(fs.statSync(file).mode & 0o777, 0o600);
    assert.deepStrictEqual(s.get('ghcr.io'), { username: 'me', password: 'pw' });
    assert.deepStrictEqual(Object.keys(JSON.parse(fs.readFileSync(file, 'utf8'))).sort(), ['ghcr.io', 'localhost:5000']);
    assert.strictEqual(s.remove('ghcr.io'), true);
    assert.strictEqual(s.remove('ghcr.io'), false);
    assert.deepStrictEqual(s.registries(), ['localhost:5000']);
    assert.strictEqual(fs.statSync(file).mode & 0o777, 0o600);
    fs.rmSync(dir, { recursive: true, force: true });
  });
});

describe('registry push sequence (fake token registry)', () => {
  const reg = fakeRegistry();
  const creds = { username: 'tnc', password: 's3cret' };
  let dir, blobsDir, image;

  before(async () => {
    await reg.start();
    dir = tmp();
    blobsDir = path.join(dir, 'blobs');
    image = makeImage(blobsDir);
  });
  after(async () => {
    await reg.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('verifies logins through the token realm', async () => {
    await verifyLogin(reg.host, creds);
    await assert.rejects(verifyLogin(reg.host, { username: 'tnc', password: 'wrong' }), e => e.statusCode === 401 && /incorrect username or password/.test(e.message));
    const tokenReq = reg.log.find(l => l.line === 'GET /token');
    assert.strictEqual(tokenReq.auth, 'Basic');
    assert.strictEqual(tokenReq.url.searchParams.get('service'), 'fake-registry');
  });

  it('pushes a multi-platform index: each manifest by digest, then the index under the tag', async () => {
    reg.reset();
    const ref = parseReference(`${reg.host}/team/multi:2`);
    const r = await pushIndex(ref, [
      { image, platform: { os: 'linux', architecture: 'amd64' } },
      { image: { ...image }, platform: { os: 'linux', architecture: 'arm64', variant: 'v8' } },
    ], { blobsDir, credentials: creds });
    const idx = reg.manifests.get('team/multi:2');
    assert.strictEqual(idx.type, MEDIA.OCI_INDEX);
    const doc = JSON.parse(idx.raw);
    assert.strictEqual(doc.mediaType, MEDIA.OCI_INDEX);
    assert.deepStrictEqual(doc.manifests.map(m => [m.platform.architecture, m.platform.variant]), [['amd64', undefined], ['arm64', 'v8']]);
    assert.ok(reg.manifests.has(`team/multi:${doc.manifests[0].digest}`), 'entries are put by digest');
    assert.ok(![...reg.manifests.keys()].some(k => k === 'team/multi:latest'));
    assert.strictEqual(r.digest, sha(Buffer.from(idx.raw)));
    await assert.rejects(pushIndex(ref, [{ image, platform: { architecture: 'amd64' } }, { image, platform: { architecture: 'amd64' } }], { blobsDir, credentials: creds }), /two images for/);
  });

  it('skips existing blobs, uploads the rest, then PUTs an OCI manifest', async () => {
    // the registry already has the bottom layer in this repo
    reg.blobs.set(image.layers[0].digest, fs.readFileSync(path.join(blobsDir, image.layers[0].digest.slice(7))));
    reg.addToRepo('team/app', image.layers[0].digest);
    reg.reset();

    const ref = parseReference(`${reg.host}/team/app:1.0`);
    const msgs = [];
    const r = await pushImage(ref, image, { blobsDir, credentials: creds, progress: m => msgs.push(m) });

    const seq = reg.log.map(l => l.line).filter(l => l !== 'GET /token');
    const top = image.layers[1].digest, bottom = image.layers[0].digest, cfg = image.id;
    assert.deepStrictEqual(seq, [
      `HEAD /v2/team/app/blobs/${top}`,            // 401 → token
      `HEAD /v2/team/app/blobs/${top}`,            // 404
      'POST /v2/team/app/blobs/uploads/',
      'PUT /v2/team/app/blobs/uploads/' + seq[3].split('/uploads/')[1],
      `HEAD /v2/team/app/blobs/${bottom}`,         // 200: already there
      `HEAD /v2/team/app/blobs/${cfg}`,
      'POST /v2/team/app/blobs/uploads/',
      'PUT /v2/team/app/blobs/uploads/' + seq[7].split('/uploads/')[1],
      'PUT /v2/team/app/manifests/1.0',
    ]);
    assert.match(seq[3], /\?digest$/);
    const tokenReq = reg.log.find(l => l.line === 'GET /token');
    assert.strictEqual(tokenReq.auth, 'Basic');
    assert.ok(tokenReq.url.searchParams.getAll('scope').includes('repository:team/app:pull,push'));
    for (const l of reg.log.filter(l => l.line.startsWith('PUT') || l.line.startsWith('POST'))) assert.strictEqual(l.auth, 'Bearer');

    const put = reg.log.find(l => l.line.startsWith('PUT /v2/team/app/blobs/uploads/') && l.url.searchParams.get('digest') === top);
    assert.strictEqual(put.headers['content-type'], 'application/octet-stream');
    assert.strictEqual(Number(put.headers['content-length']), image.layers[1].size);

    const mf = reg.manifests.get('team/app:1.0');
    assert.strictEqual(mf.type, MEDIA.OCI_MANIFEST);
    const doc = JSON.parse(mf.raw);
    assert.strictEqual(doc.mediaType, MEDIA.OCI_MANIFEST);
    assert.deepStrictEqual(doc.config, { mediaType: MEDIA.OCI_CONFIG, digest: cfg, size: fs.statSync(path.join(blobsDir, cfg.slice(7))).size });
    assert.deepStrictEqual(doc.layers.map(l => [l.digest, l.mediaType]), [[bottom, MEDIA.OCI_LAYER_GZIP], [top, MEDIA.OCI_LAYER_GZIP]]);
    assert.strictEqual(r.digest, sha(mf.raw));

    const statuses = msgs.map(m => `${m.id ? m.id + ' ' : ''}${m.status || ''}`.trim());
    assert.ok(statuses.includes(`${top.slice(7, 19)} Pushed`), statuses.join('\n'));
    assert.ok(statuses.includes(`${bottom.slice(7, 19)} Layer already exists`));
    assert.ok(statuses.some(s => s === `1.0: digest: ${r.digest} size: ${mf.raw.length}`));
    assert.deepStrictEqual(msgs.find(m => m.aux).aux, { Tag: '1.0', Digest: r.digest, Size: mf.raw.length });
  });

  it('mounts blobs from another repository on the same registry', async () => {
    reg.reset();
    const ref = parseReference(`${reg.host}/team/other:2`);
    const msgs = [];
    await pushImage(ref, image, { blobsDir, credentials: creds, sources: ['team/app'], progress: m => msgs.push(m) });
    const seq = reg.log.map(l => l.line);
    assert.ok(!seq.some(l => l.startsWith('PUT /v2/team/other/blobs/')), `no uploads expected:\n${seq.join('\n')}`);
    assert.strictEqual(seq.filter(l => l === 'POST /v2/team/other/blobs/uploads/?mount').length, 3);
    const tokenReq = reg.log.find(l => l.line === 'GET /token');
    assert.deepStrictEqual(tokenReq.url.searchParams.getAll('scope').sort(), ['repository:team/app:pull', 'repository:team/other:pull', 'repository:team/other:pull,push'].sort());
    assert.ok(msgs.some(m => m.status === 'Mounted from team/app'));
    assert.ok(reg.manifests.has('team/other:2'));
  });

  it('pulls a private repository back with the credentials', async () => {
    const back = path.join(dir, 'pulled');
    const ref = parseReference(`${reg.host}/team/app:1.0`);
    await assert.rejects(pullImage(ref, { blobsDir: back, arch: 'arm64' }), /pull access denied/);
    const { image: got } = await pullImage(ref, { blobsDir: back, arch: 'arm64', credentials: creds });
    assert.strictEqual(got.id, image.id);
    assert.deepStrictEqual(got.layers.map(l => l.digest), image.layers.map(l => l.digest));
    for (const l of got.layers) assert.ok(fs.existsSync(path.join(back, l.digest.slice(7))));
  });

  it('reports a denied push with a login hint', async () => {
    const ref = parseReference(`${reg.host}/team/app:nope`);
    await assert.rejects(pushImage(ref, image, { blobsDir }), e => /synz login/.test(e.message));
  });

  it('refuses to push when a layer is missing locally', async () => {
    const broken = { ...image, layers: [...image.layers, { digest: sha(Buffer.from('gone')), size: 4, mediaType: MEDIA.OCI_LAYER_GZIP }] };
    await assert.rejects(pushImage(parseReference(`${reg.host}/team/app:x`), broken, { blobsDir, credentials: creds }), /missing from the local store/);
  });
});

describe('registry with plain Basic auth', () => {
  const reg = fakeRegistry({ bearer: false });
  before(() => reg.start());
  after(() => reg.stop());

  it('answers a Basic challenge with the stored credentials', async () => {
    const dir = tmp();
    const image = makeImage(path.join(dir, 'blobs'));
    await verifyLogin(reg.host, { username: 'tnc', password: 's3cret' });
    await assert.rejects(verifyLogin(reg.host, { username: 'x', password: 'y' }), /incorrect username or password/);
    await pushImage(parseReference(`${reg.host}/app:1`), image, { blobsDir: path.join(dir, 'blobs'), credentials: { username: 'tnc', password: 's3cret' } });
    assert.ok(reg.manifests.has('app:1'));
    assert.ok(!reg.log.some(l => l.line === 'GET /token'));
    fs.rmSync(dir, { recursive: true, force: true });
  });
});

describe('dock API: /auth and /images/{name}/push', { skip }, () => {
  const reg = fakeRegistry();
  let home, daemon, sock, image;

  before(async () => {
    await reg.start();
    home = tmp();
    daemon = new DockDaemon({ home });
    await daemon.start();
    sock = daemon.paths.socket;
    image = makeImage(daemon.paths.blobs);
    daemon.store.saveImage({ ...image, repoTags: [`${reg.host}/team/api:1.0`] });
  });
  after(async () => {
    await daemon.stop();
    await reg.stop();
    fs.rmSync(home, { recursive: true, force: true });
  });

  const progress = async (p, headers) => {
    const res = await request(sock, 'POST', p, { timeout: 20000, headers });
    const lines = typeof res.body === 'string' ? res.body.split(/\r?\n/).filter(Boolean).map(l => JSON.parse(l)) : [res.body];
    return { status: res.status, lines };
  };

  it('push without a login is denied in the stream', async () => {
    const { status, lines } = await progress(`/images/${reg.host}/team/api/push?tag=1.0`);
    assert.strictEqual(status, 200);
    assert.ok(lines.some(l => l.error), JSON.stringify(lines));
  });

  it('rejects bad credentials and stores good ones without ever returning them', async () => {
    const bad = await request(sock, 'POST', '/auth', { body: { username: 'tnc', password: 'nope', serveraddress: reg.host } });
    assert.strictEqual(bad.status, 401);
    assert.ok(!fs.existsSync(path.join(home, 'auth.json')));

    const ok = await request(sock, 'POST', '/auth', { body: { username: 'tnc', password: 's3cret', serveraddress: `http://${reg.host}/` } });
    assert.strictEqual(ok.status, 200);
    assert.strictEqual(ok.body.Status, 'Login Succeeded');
    assert.ok(!JSON.stringify(ok.body).includes('s3cret'));
    const file = path.join(home, 'auth.json');
    if (process.platform !== 'win32') assert.strictEqual(fs.statSync(file).mode & 0o777, 0o600);
    assert.deepStrictEqual(JSON.parse(fs.readFileSync(file, 'utf8'))[reg.host], { username: 'tnc', password: 's3cret' });

    for (const p of ['/info', '/events?until=0', '/auth', '/system/df']) {
      const r = await request(sock, 'GET', p);
      assert.ok(!JSON.stringify(r.body).includes('s3cret'), p);
    }
    const log = fs.existsSync(daemon.paths.logFile) ? fs.readFileSync(daemon.paths.logFile, 'utf8') : '';
    assert.ok(!log.includes('s3cret'));
  });

  it('pushes with the stored login and records the repo digest', async () => {
    const { status, lines } = await progress(`/images/${reg.host}/team/api/push?tag=1.0`);
    assert.strictEqual(status, 200);
    assert.ok(!lines.some(l => l.error), JSON.stringify(lines));
    const aux = lines.find(l => l.aux).aux;
    assert.strictEqual(aux.Tag, '1.0');
    const { body } = await request(sock, 'GET', `/images/${reg.host}/team/api:1.0/json`);
    assert.ok(body.RepoDigests.includes(`${reg.host}/team/api@${aux.Digest}`), JSON.stringify(body.RepoDigests));
  });

  it('pushes all tags of a repository when no tag is given', async () => {
    daemon.store.saveImage({ ...daemon.store.getImage(image.id), repoTags: [`${reg.host}/team/api:latest`] });
    const { lines } = await progress(`/images/${reg.host}/team/api/push`);
    assert.deepStrictEqual(lines.filter(l => l.aux).map(l => l.aux.Tag).sort(), ['1.0', 'latest']);
  });

  it('uses credentials passed in the request header over the stored login', async () => {
    const header = Buffer.from(JSON.stringify({ username: 'tnc', password: 'wrong', serveraddress: reg.host })).toString('base64');
    const { lines } = await progress(`/images/${reg.host}/team/api/push?tag=1.0`, { [REGISTRY_AUTH_HEADER]: header });
    assert.ok(lines.some(l => /incorrect username or password/.test(l.error || '')), JSON.stringify(lines));
  });

  it('404s for an image that is not here', async () => {
    const res = await request(sock, 'POST', `/images/${reg.host}/team/none/push?tag=1`);
    assert.strictEqual(res.status, 404);
  });

  it('pulls the pushed image back with the stored login', async () => {
    const { status, lines } = await progress(`/images/create?fromImage=${encodeURIComponent(`${reg.host}/team/api`)}&tag=1.0`);
    assert.strictEqual(status, 200);
    assert.ok(!lines.some(l => l.error), JSON.stringify(lines));
  });

  it('logout removes the stored login', async () => {
    const r = await request(sock, 'DELETE', `/auth?serveraddress=${encodeURIComponent(reg.host)}`);
    assert.deepStrictEqual(r.body, { Registry: reg.host, Removed: true });
    const again = await request(sock, 'DELETE', `/auth?serveraddress=${encodeURIComponent(reg.host)}`);
    assert.strictEqual(again.body.Removed, false);
    assert.ok(!(reg.host in JSON.parse(fs.readFileSync(path.join(home, 'auth.json'), 'utf8'))));
  });
});

describe('cli routing for push', () => {
  const { REGISTRY_FORM } = require('../src/commands/dock/containers');
  it('routes cloud scheme and export pushes to sandbox/push', () => {
    assert.strictEqual(REGISTRY_FORM.push(['ecr://app:1']), false);
    assert.strictEqual(REGISTRY_FORM.push(['--export', 'app:1']), false);
  });
  it('routes standard registry targets to dock', () => {
    assert.strictEqual(REGISTRY_FORM.push(['localhost:5000/app:1']), true);
    assert.strictEqual(REGISTRY_FORM.push(['myapp']), true);
  });
});

