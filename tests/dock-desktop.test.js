/**
 * tests/dock-desktop.test.js
 * The desktop layer of dock: settings (config.json), auto-start files, the
 * tray menu, WebSocket framing, diagnostics redaction and the dashboard's
 * own endpoints. Nothing here touches the real login items, keychain or daemon.
 */

'use strict';

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const net = require('net');
const crypto = require('crypto');

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'tnc-dock-desk-'));
const HOME = tmp();
process.env.TNC_DOCK_HOME = HOME;          // config.json, logs and diagnostics go here
process.env.TNC_AUTOSTART_DRY_RUN = '1';   // no launchctl / systemctl

const config = require('../src/dock/config');
const autostart = require('../src/dock/setup/autostart');
const { buildMenu, publishedPorts, openCommand, windowsBatchLine } = require('../src/dock/tray/agent');
const { dockPaths, SYSTEM_SOCKET } = require('../src/dock/paths');
const ws = require('../src/dock/api/websocket');
const { redact, resetTargets } = require('../src/dock/setup/diagnose');

after(() => fs.rmSync(HOME, { recursive: true, force: true }));

describe('settings', () => {
  it('validates and merges dashboard changes', () => {
    const cert = path.join(HOME, 'ca.pem');
    fs.writeFileSync(cert, '-----BEGIN CERTIFICATE-----\nMIIB\n-----END CERTIFICATE-----\n');
    const out = config.applyPatch({ cpus: 2 }, {
      memoryMB: 2048, proxy: { https: 'http://proxy.corp:3128', noProxy: '.corp, 10.0.0.0/8', containers: false },
      registryMirrors: ['https://mirror.gcr.io/'], insecureRegistries: ['Reg.LAN:5000'], caCerts: [cert], credentialStore: 'file',
    });
    assert.deepStrictEqual(out, {
      cpus: 2, memoryMB: 2048, proxy: { https: 'http://proxy.corp:3128', noProxy: '.corp,10.0.0.0/8', containers: false },
      registryMirrors: ['https://mirror.gcr.io'], insecureRegistries: ['reg.lan:5000'], caCerts: [cert], credentialStore: 'file',
    });
    assert.deepStrictEqual(config.applyPatch(out, { cpus: null }).cpus, undefined, 'null goes back to the default');
    assert.throws(() => config.applyPatch({}, { proxy: { https: 'proxy.corp' } }), /proxy.https/);
    assert.throws(() => config.applyPatch({}, { caCerts: ['/etc/hostname-not-a-cert'] }), /PEM/);
    assert.throws(() => config.applyPatch({}, { memoryMB: 1 }), /memoryMB/);
    assert.throws(() => config.applyPatch({}, { nope: 1 }), /unknown setting/);
  });

  it('gives the daemon proxy and CA variables, and joins several CA files', () => {
    const a = path.join(HOME, 'a.pem'), b = path.join(HOME, 'b.pem');
    fs.writeFileSync(a, '-----BEGIN CERTIFICATE-----\nAAA\n-----END CERTIFICATE-----\n');
    fs.writeFileSync(b, '-----BEGIN CERTIFICATE-----\nBBB\n-----END CERTIFICATE-----\n');
    const env = config.daemonEnv({ proxy: { https: 'http://p:1', noProxy: '.corp' }, caCerts: [a, b] });
    assert.strictEqual(env.HTTPS_PROXY, 'http://p:1');
    assert.strictEqual(env.NODE_USE_ENV_PROXY, '1');
    assert.strictEqual(env.NO_PROXY, '.corp,localhost,127.0.0.1,::1');
    assert.match(fs.readFileSync(env.NODE_EXTRA_CA_CERTS, 'utf8'), /AAA[\s\S]*BBB/);
    assert.deepStrictEqual(config.daemonEnv({ proxy: {}, caCerts: [] }), {});
  });

  it('rewrites a loopback proxy for containers and can leave containers out', () => {
    const env = config.containerProxyEnv({ proxy: { http: 'http://127.0.0.1:3128', https: 'http://localhost:3128/' } }, 'host.tnc.internal');
    assert.strictEqual(env.HTTP_PROXY, 'http://host.tnc.internal:3128');
    assert.strictEqual(env.https_proxy, 'http://host.tnc.internal:3128/');
    assert.deepStrictEqual(config.containerProxyEnv({ proxy: { http: 'http://p:1', containers: false } }), {});
  });

  it('knows which Node versions honour proxy variables', () => {
    assert.strictEqual(config.nodeHasEnvProxy('22.5.0'), false);
    assert.strictEqual(config.nodeHasEnvProxy('22.21.0'), true);
    assert.strictEqual(config.nodeHasEnvProxy('24.4.0'), false);
    assert.strictEqual(config.nodeHasEnvProxy('24.21.0'), true);
    assert.strictEqual(config.nodeHasEnvProxy('25.0.0'), true);
  });
});

describe('auto-start', () => {
  it('writes a LaunchAgent that restarts after a crash but not after a clean stop', () => {
    const p = autostart.plist({ label: 'x', program: ['/n/node', '/a & b/daemon-main.js'], logFile: '/l.log', env: { PATH: '/bin' } });
    assert.match(p, /<string>\/a &amp; b\/daemon-main\.js<\/string>/);
    assert.match(p, /<key>SuccessfulExit<\/key><false\/>/);
    assert.match(p, /<key>RunAtLoad<\/key><true\/>/);
    assert.match(p, /<key>PATH<\/key><string>\/bin<\/string>/);
  });

  it('turns on and off on each platform without touching real login items', () => {
    const dir = tmp();
    process.env.TNC_LAUNCH_AGENTS_DIR = path.join(dir, 'LaunchAgents');
    process.env.TNC_SYSTEMD_DIR = path.join(dir, 'systemd');
    process.env.TNC_STARTUP_DIR = path.join(dir, 'Startup');
    process.env.TNC_APP_DIR = path.join(dir, 'app');
    fs.mkdirSync(process.env.TNC_SYSTEMD_DIR, { recursive: true });
    try {
      for (const platform of ['darwin', 'linux', 'win32']) {
        if (platform === 'darwin' && !process.getuid) continue;
        assert.strictEqual(autostart.status({ platform }).enabled, false, platform);
        autostart.enable({ platform, node: '/opt/node', app: false });
        const st = autostart.status({ platform });
        assert.strictEqual(st.enabled, true, platform);
        const text = fs.readFileSync(st.file, 'utf8');
        assert.match(text, /daemon-main\.js/);
        if (platform === 'linux') assert.match(text, /Restart=on-failure/);
        if (platform === 'win32') assert.match(text, /WScript\.Shell/);
        autostart.disable({ platform });
        assert.strictEqual(autostart.status({ platform }).enabled, false, platform);
      }
    } finally {
      for (const k of ['TNC_LAUNCH_AGENTS_DIR', 'TNC_SYSTEMD_DIR', 'TNC_STARTUP_DIR', 'TNC_APP_DIR']) delete process.env[k];
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('tray menu', () => {
  const c = (name, state, extra = {}) => ({ Id: crypto.createHash('sha1').update(name).digest('hex'), Names: [`/${name}`], Image: 'img', State: state, Labels: {}, Ports: [], ...extra });

  it('offers to start dock when it is stopped', () => {
    const m = buildMenu({ running: false, containers: [], autostart: { enabled: true } });
    assert.strictEqual(m.status, 'stopped');
    assert.ok(m.items.some(i => i.id === 'start'));
    assert.ok(!m.items.some(i => i.id === 'dashboard'));
    assert.strictEqual(m.items.find(i => i.id === 'autostart').checked, true);
  });

  it('groups compose apps, links published ports and confirms stops that end containers', () => {
    const web = c('shop-web-1', 'running', { Labels: { 'tnc.compose.project': 'shop' }, Ports: [{ PrivatePort: 80, PublicPort: 8080, Type: 'tcp' }, { PrivatePort: 80, PublicPort: 8080, Type: 'tcp' }] });
    const db = c('shop-db-1', 'exited', { Labels: { 'tnc.compose.project': 'shop' } });
    const one = c('scratch', 'running');
    const m = buildMenu({ running: true, version: '0.9', containers: [web, db, one], autostart: { enabled: false } });
    assert.strictEqual(m.status, 'running');
    assert.strictEqual(m.title, '2');
    const list = m.items.find(i => i.id === 'containers').items;
    const app = list.find(i => i.id === 'app:shop');
    assert.match(app.label, /shop\s+\(1\/2\)/);
    const webItem = app.items.find(i => i.id === `c:${web.Id}`);
    assert.deepStrictEqual(webItem.items.filter(i => i.id?.startsWith('open:')).map(i => i.id), ['open:8080']);
    assert.ok(app.items.find(i => i.id === `c:${db.Id}`).items.some(i => i.id === `start:${db.Id}` ));
    assert.ok(list.some(i => i.id === `c:${one.Id}`));
    assert.match(m.items.find(i => i.id === 'stop').confirm, /2 running containers/);
    assert.deepStrictEqual(publishedPorts(web), [8080]);
  });
});

describe('windows and linux specifics', () => {
  it('opens URLs on Windows without cmd (an & in the URL must not split a command)', () => {
    assert.deepStrictEqual(openCommand('http://127.0.0.1:1/#t=ab&tab=settings', 'win32'), ['rundll32', ['url.dll,FileProtocolHandler', 'http://127.0.0.1:1/#t=ab&tab=settings']]);
    assert.deepStrictEqual(openCommand('C:\\Users\\me\\diag', 'win32'), ['explorer.exe', ['C:\\Users\\me\\diag']]);
    assert.strictEqual(openCommand('/tmp/x', 'linux')[0], 'xdg-open');
  });

  it('quotes batch-file arguments so shell characters stay literal', () => {
    assert.strictEqual(windowsBatchLine(['C:\\Program Files\\node.exe', 'sh', '-c', 'a && b || c > d', '100%', 'say "hi"']),
      '"C:\\Program Files\\node.exe" "sh" "-c" "a && b || c > d" "100%%" "say ""hi"""');
  });

  it('puts the Linux engine socket in /run/synz only for the default home', () => {
    if (process.platform !== 'linux') return;
    assert.strictEqual(dockPaths(path.join(os.homedir(), '.synz', 'engine')).socket, SYSTEM_SOCKET);
    assert.strictEqual(dockPaths(HOME).socket, path.join(HOME, 'synz.sock'));
  });

  it('quotes paths in the systemd unit', () => {
    assert.match(autostart.systemdUnit({ node: '/opt/my node/node', main: '/a b/daemon-main.js', env: { PATH: '/bin' } }), /^ExecStart="\/opt\/my node\/node" "\/a b\/daemon-main\.js"$/m);
  });
});

describe('websocket framing', () => {
  const mask = (opcode, payload) => {
    const key = crypto.randomBytes(4);
    const data = Buffer.from(payload);
    const masked = Buffer.from(data.map((b, i) => b ^ key[i & 3]));
    const len = data.length;
    const head = len < 126 ? Buffer.from([0x80 | opcode, 0x80 | len]) : Buffer.concat([Buffer.from([0x80 | opcode, 0x80 | 126]), Buffer.from([len >> 8, len & 255])]);
    return Buffer.concat([head, key, masked]);
  };

  it('parses masked frames, keeps partial ones and refuses unmasked client frames', () => {
    const two = Buffer.concat([mask(1, 'hello'), mask(2, 'x'.repeat(300))]);
    const part = parseInt(two.length / 2, 10);
    const a = ws.parseFrames(two.subarray(0, part));
    assert.strictEqual(a.frames.length, 1);
    assert.strictEqual(a.frames[0].payload.toString(), 'hello');
    const b = ws.parseFrames(Buffer.concat([a.rest, two.subarray(part)]));
    assert.strictEqual(b.frames[0].payload.length, 300);
    assert.throws(() => ws.parseFrames(ws.frame(1, 'server frames are unmasked')), /masked/);
    assert.strictEqual(ws.acceptKey('dGhlIHNhbXBsZSBub25jZQ=='), 's3pPLMBiTxaQ9kYGzzhZRbK+xOo=');
  });

  it('echoes messages over a real upgrade', async () => {
    const server = http.createServer();
    server.on('upgrade', (req, socket, head) => {
      const s = ws.accept(req, socket, head, { protocol: 'p1' });
      s.on('message', (m, binary) => s.send(Buffer.concat([Buffer.from('echo:'), m]), binary));
    });
    await new Promise(r => server.listen(0, '127.0.0.1', r));
    const sock = net.connect(server.address().port, '127.0.0.1');
    await new Promise(r => sock.once('connect', r));
    sock.write(`GET / HTTP/1.1\r\nHost: x\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: ${crypto.randomBytes(16).toString('base64')}\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Protocol: p1\r\n\r\n`);
    let buf = Buffer.alloc(0);
    let sent = false;
    const got = await new Promise(resolve => {
      sock.on('data', d => {
        buf = Buffer.concat([buf, d]);
        const end = buf.indexOf('\r\n\r\n');
        if (end === -1) return;
        const head = buf.subarray(0, end).toString();
        if (!sent) { sent = true; assert.match(head, /101 Switching Protocols/); assert.match(head, /Sec-WebSocket-Protocol: p1/); sock.write(mask(1, 'hi')); }
        const frames = ws.parseFrames(buf.subarray(end + 4), { requireMask: false }).frames;
        if (frames.length) resolve(frames[0]);
      });
    });
    assert.strictEqual(got.opcode, 1);
    assert.strictEqual(got.payload.toString(), 'echo:hi');
    sock.destroy();
    await new Promise(r => server.close(r));
  });
});

describe('diagnostics', () => {
  it('redacts passwords, tokens and secret-looking variables', () => {
    const out = redact('pull http://me:hunter2@proxy:3128 Authorization: Bearer abcdefghijklmnop DB_PASSWORD=s3cret GITHUB_TOKEN=ghp_x PATH=/bin');
    assert.doesNotMatch(out, /hunter2|abcdefghijklmnop|s3cret|ghp_x/);
    assert.match(out, /PATH=\/bin/);
  });

  it('resets data but keeps settings and logins unless asked', () => {
    const home = tmp();
    for (const f of ['state.db', 'config.json', 'auth.json', 'vm-disk.img']) fs.writeFileSync(path.join(home, f), '');
    fs.mkdirSync(path.join(home, 'blobs'));
    const names = resetTargets(home).map(f => path.basename(f)).sort();
    assert.deepStrictEqual(names, ['blobs', 'state.db', 'vm-disk.img']);
    assert.strictEqual(resetTargets(home, { all: true }).length, 5);
    fs.rmSync(home, { recursive: true, force: true });
  });
});

describe('dashboard endpoints', () => {
  let ui, daemon;
  const call = (method, p, { body, token = ui.token, host = `127.0.0.1:${ui.port}` } = {}) => new Promise((resolve, reject) => {
    const data = body === undefined ? null : Buffer.from(JSON.stringify(body));
    const r = http.request({ host: '127.0.0.1', port: ui.port, method, path: p, headers: { Host: host, 'x-synz-ui': token, ...(data ? { 'Content-Type': 'application/json', 'Content-Length': data.length } : {}) } }, res => {
      let t = '';
      res.on('data', c => { t += c; });
      res.on('end', () => resolve({ status: res.statusCode, body: t ? JSON.parse(t) : null }));
    });
    r.on('error', reject);
    r.end(data);
  });

  before(async () => {
    const { startUi } = require('../src/dock/ui/server');
    // a stub daemon is enough: these endpoints are the dashboard's own
    daemon = http.createServer((req, res) => { res.writeHead(200, { 'Content-Type': 'application/json' }); res.end('{}'); });
    const sock = process.platform === 'win32' ? `\\\\.\\pipe\\tnc-ui-test-${process.pid}` : path.join(HOME, 'stub.sock');
    await new Promise(r => daemon.listen(sock, r));
    ui = await startUi({ socketPath: sock });
  });
  after(async () => { await ui.close(); await new Promise(r => daemon.close(r)); });

  it('reads and saves settings with the session token only', async () => {
    assert.strictEqual((await call('GET', '/ui/settings', { token: 'wrong' })).status, 403);
    assert.strictEqual((await call('GET', '/ui/settings', { host: 'evil.example:80' })).status, 421);
    const r = await call('GET', '/ui/settings');
    assert.strictEqual(r.status, 200);
    assert.ok(r.body.settings.cpus >= 1);
    const saved = await call('PUT', '/ui/settings', { body: { registryMirrors: ['https://mirror.gcr.io'] } });
    assert.strictEqual(saved.status, 200);
    assert.deepStrictEqual(saved.body.saved.registryMirrors, ['https://mirror.gcr.io']);
    const bad = await call('PUT', '/ui/settings', { body: { insecureRegistries: ['not a host'] } });
    assert.strictEqual(bad.status, 400);
    assert.match(bad.body.message, /insecureRegistries/);
  });

  it('refuses a reset without the typed confirmation', async () => {
    const r = await call('POST', '/ui/reset', { body: { confirm: 'yes' } });
    assert.strictEqual(r.status, 400);
  });

  it('refuses terminal upgrades without the token or from another origin', async () => {
    const tryUpgrade = headers => new Promise(resolve => {
      const sock = net.connect(ui.port, '127.0.0.1', () => {
        sock.write(`GET /ui/terminal?id=abc HTTP/1.1\r\nHost: 127.0.0.1:${ui.port}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: ${crypto.randomBytes(16).toString('base64')}\r\nSec-WebSocket-Version: 13\r\n${headers}\r\n`);
      });
      let t = '';
      sock.on('data', d => { t += d; });
      sock.on('close', () => resolve(t.split('\r\n')[0]));
    });
    assert.match(await tryUpgrade(`Origin: http://127.0.0.1:${ui.port}\r\nSec-WebSocket-Protocol: synz-ui.wrong\r\n`), /403/);
    assert.match(await tryUpgrade(`Origin: http://evil.example\r\nSec-WebSocket-Protocol: synz-ui.${ui.token}\r\n`), /403/);
  });
});

describe('Linux applications-menu launcher', () => {
  const { linuxLauncher } = require('../src/dock/tray/install');
  it('opens the dashboard with this node and CLI, under the SYNZ icon', () => {
    const d = linuxLauncher('/usr/bin/node', '/opt/tnc/bin/synz.js');
    assert.match(d, /^\[Desktop Entry\]\n/);
    assert.match(d, /\nExec="\/usr\/bin\/node" "\/opt\/tnc\/bin\/synz.js" dock ui\n/);
    assert.match(d, /\nIcon=synz\n/);
    assert.match(d, /\nKeywords=SYNZ;dock;containers;\n/);
    assert.match(linuxLauncher('/n', '/a "b"/c.js'), /Exec="\/n" "\/a \\"b\\"\/c.js" dock ui/);
  });
});
