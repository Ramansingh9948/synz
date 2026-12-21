'use strict';

// Sandboxes on dock (src/dock/sandbox.js), room data dumps, cloud push targets,
// and the workspace share keys. No engine needed: the dock API is a fake.

const { describe, it, beforeEach } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { DockSandbox, detectRuntime, parseMemory } = require('../src/dock/sandbox');

function tmpdir() { return fs.mkdtempSync(path.join(os.tmpdir(), 'tnc-sb-')); }

// A dock API that keeps containers in memory and records every call.
function fakeApi() {
  const containers = new Map();
  const calls = [];
  const api = {
    calls, containers,
    ensureRunning: async () => {},
    async json(method, p, body) {
      calls.push([method, p, body]);
      let m;
      if (method === 'GET' && (m = /^\/images\/([^/]+)\/json$/.exec(p))) return { Id: 'sha256:img' };
      if (method === 'POST' && (m = /^\/containers\/create\?name=(.+)$/.exec(p))) {
        const name = decodeURIComponent(m[1]);
        const binding = Object.entries(body.HostConfig.PortBindings || {});
        containers.set(name, {
          Id: `id-${name}`, Name: `/${name}`, Created: 'now',
          Config: { Image: body.Image, Labels: body.Labels, Env: body.Env, Cmd: body.Cmd },
          HostConfig: { ...body.HostConfig, PortBindings: Object.fromEntries(binding) },
          State: { Running: false, Pid: 0, StartedAt: '0001-01-01T00:00:00Z', FinishedAt: '0001-01-01T00:00:00Z', ExitCode: 0 },
        });
        return { Id: `id-${name}` };
      }
      const byId = id => [...containers.values()].find(c => c.Id === id || c.Name === `/${decodeURIComponent(id)}`);
      if (method === 'GET' && (m = /^\/containers\/([^/?]+)\/json$/.exec(p))) {
        const c = byId(m[1]);
        if (!c) { const e = new Error('No such container'); e.status = 404; throw e; }
        return JSON.parse(JSON.stringify(c));
      }
      if (method === 'POST' && (m = /^\/containers\/([^/?]+)\/start$/.exec(p))) {
        Object.assign(byId(m[1]).State, { Running: true, Pid: 42, StartedAt: '2026-10-31T10:00:00Z' });
        return null;
      }
      if (method === 'POST' && (m = /^\/containers\/([^/?]+)\/stop/.exec(p))) {
        Object.assign(byId(m[1]).State, { Running: false, Pid: 0, FinishedAt: '2026-10-31T11:00:00Z' });
        return null;
      }
      if (method === 'DELETE' && (m = /^\/containers\/([^/?]+)/.exec(p))) {
        const c = byId(m[1]);
        containers.delete(c.Name.slice(1));
        return null;
      }
      if (method === 'DELETE' && p.startsWith('/volumes/')) return null;
      if (method === 'GET' && p.startsWith('/containers/json')) {
        return [...containers.values()].filter(c => c.Config.Labels['tnc.sandbox']).map(c => ({ Id: c.Id }));
      }
      throw new Error(`unexpected ${method} ${p}`);
    },
  };
  return api;
}

describe('detectRuntime', () => {
  it('picks the image and dependency volume from the project files', () => {
    const d = tmpdir();
    fs.writeFileSync(path.join(d, 'package.json'), '{}');
    const node = detectRuntime(d, { nodeVersion: 'v20.11.1' });
    assert.strictEqual(node.image, 'node:20-alpine');
    assert.strictEqual(node.deps.target, '/work/node_modules');
    assert.match(node.install, /npm ci/);
    assert.match(node.install, /md5sum/, 'reinstalls only when the dependency files change');

    const py = tmpdir();
    fs.writeFileSync(path.join(py, 'requirements.txt'), 'flask\n');
    const p = detectRuntime(py);
    assert.strictEqual(p.runtime, 'python');
    assert.match(p.install, /pip install -q -r requirements.txt/);
    assert.ok(p.deps.env.some(e => e.startsWith('VIRTUAL_ENV=')));

    const cpp = tmpdir();
    fs.writeFileSync(path.join(cpp, 'CMakeLists.txt'), '');
    assert.strictEqual(detectRuntime(cpp).image, 'gcc:14');
  });

  it('follows runtime.primary in thinkncollab.yml', () => {
    const d = tmpdir();
    fs.writeFileSync(path.join(d, 'package.json'), '{}');
    fs.writeFileSync(path.join(d, 'thinkncollab.yml'), 'runtime:\n  primary: go\n');
    assert.strictEqual(detectRuntime(d).image, 'golang:1.23-alpine');
  });

  it('parses memory sizes', () => {
    assert.strictEqual(parseMemory('512m'), 512 * 1024 ** 2);
    assert.strictEqual(parseMemory('2g'), 2 * 1024 ** 3);
    assert.strictEqual(parseMemory('nope'), 0);
  });
});

describe('DockSandbox', () => {
  let api, sb, dir;
  beforeEach(() => { api = fakeApi(); sb = new DockSandbox({ api }); dir = tmpdir(); fs.writeFileSync(path.join(dir, 'package.json'), '{}'); });

  it('creates a container with the folder at /work, deps in a volume and the port on 127.0.0.1', async () => {
    const r = await sb.start('web', { cwd: dir, cmd: 'npm run dev', hostPort: 4001, containerPort: 3000, memoryLimit: '512m', roomId: 'r1', userId: 'u1' });
    assert.ok(r.success, r.message);
    const c = api.containers.get('tnc-sb-web');
    assert.deepStrictEqual(c.HostConfig.Binds, [`${dir}:/work`]);
    assert.deepStrictEqual(c.HostConfig.Mounts, [{ Type: 'volume', Source: 'tnc-sb-web-deps', Target: '/work/node_modules' }]);
    assert.deepStrictEqual(c.HostConfig.PortBindings['3000/tcp'], [{ HostIp: '127.0.0.1', HostPort: '4001' }]);
    assert.ok(c.Config.Env.includes('HOSTNAME=0.0.0.0'), 'servers that bind $HOSTNAME listen on every address');
    assert.ok(c.Config.Env.includes('PORT=3000'));
    assert.match(c.Config.Cmd[2], /&& npm run dev$/);
    assert.strictEqual(r.meta.state, 'RUNNING');
    assert.strictEqual(r.meta.hostPort, 4001);
    assert.strictEqual(r.meta.containerPort, 3000);
    assert.strictEqual(r.meta.memoryLimitMB, 512);
    assert.strictEqual(r.meta.roomId, 'r1');
    assert.strictEqual(r.meta.isolationLevel, 'dock-container');
  });

  it('freezes (stop), resumes and destroys with its dependency volume', async () => {
    await sb.start('api', { cwd: dir, hostPort: 4002 });
    const f = await sb.freeze('api');
    assert.ok(f.success);
    assert.strictEqual(f.meta.state, 'FROZEN');
    assert.ok(f.meta.frozenAt);
    const r = await sb.resume('api');
    assert.strictEqual(r.meta.state, 'RUNNING');
    const again = await sb.start('api', { cwd: dir });
    assert.strictEqual(again.success, false);
    assert.match(again.message, /already running/);
    const d = await sb.destroy('api');
    assert.ok(d.success);
    assert.ok(api.calls.some(([m, p]) => m === 'DELETE' && p.startsWith('/volumes/tnc-sb-api-deps')));
    assert.strictEqual(await sb.loadMeta('api'), null);
  });

  it('lists only sandboxes and rejects bad names', async () => {
    await sb.start('b', { cwd: dir });
    await sb.start('a', { cwd: dir });
    assert.deepStrictEqual((await sb.list()).map(m => m.id), ['a', 'b']);
    assert.strictEqual((await sb.start('../x', { cwd: dir })).success, false);
  });

  it('sets a restart policy for production', async () => {
    await sb.start('prod-x', { cwd: dir, restart: 'unless-stopped', production: true });
    const c = api.containers.get('tnc-sb-prod-x');
    assert.deepStrictEqual(c.HostConfig.RestartPolicy, { Name: 'unless-stopped' });
    assert.ok(c.Config.Env.includes('NODE_ENV=production'));
  });
});

describe('sandbox push targets', () => {
  const { resolveTarget } = require('../src/commands/sandbox/push');
  it('maps ghcr:// to ghcr.io with the token from the environment', () => {
    const before = process.env.GITHUB_TOKEN;
    process.env.GITHUB_TOKEN = 'tok';
    try {
      const t = resolveTarget('ghcr://me/app:1.2', {});
      assert.deepStrictEqual([t.host, t.path, t.tag, t.password], ['ghcr.io', 'me/app', '1.2', 'tok']);
    } finally {
      if (before === undefined) delete process.env.GITHUB_TOKEN; else process.env.GITHUB_TOKEN = before;
    }
  });
  it('rejects unknown schemes', () => {
    assert.throws(() => resolveTarget('ftp://x', {}), /unknown registry scheme/);
    assert.throws(() => resolveTarget('plain/name', {}), /scheme/);
  });
});

describe('workspace share keys', () => {
  const share = require('../src/dock/workspace/share');
  const ws = require('../src/dock/workspace/workspace');

  it('puts the host key fingerprint in the code and proves the secret without sending it', () => {
    const { shareId, secret } = share.newCode();
    const hostKey = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIFhJ0mOq7T5jXfKFfakekeykeykeykeykeykeykeyk1';
    const fp = share.fingerprint(hostKey);
    assert.strictEqual(fp.length, 16);
    assert.deepStrictEqual(share.parseCode(`${shareId}-${secret}-${fp}`), { shareId, secret, fp });
    assert.throws(() => share.parseCode(`${shareId}-${secret}`), /not a join code/);
    const p1 = share.proofFor(secret, 'ssh-ed25519 AAAAguest me@laptop');
    assert.strictEqual(p1, share.proofFor(secret, 'ssh-ed25519 AAAAguest other-comment'), 'the comment does not count');
    assert.notStrictEqual(p1, share.proofFor(secret, 'ssh-ed25519 AAAAattacker'), 'bound to the key');
    assert.ok(!p1.includes(secret));
  });

  it('offers direct connections on private addresses only', () => {
    for (const ip of ['10.1.2.3', '172.16.0.1', '172.31.255.1', '192.168.1.10', '100.64.0.5', '::ffff:192.168.0.2']) assert.ok(share.isPrivate(ip), ip);
    for (const ip of ['8.8.8.8', '172.32.0.1', '100.128.0.1', '169.254.1.1', '127.0.0.1']) assert.ok(!share.isPrivate(ip), ip);
    assert.ok(share.lanAddresses().every(share.isPrivate));
  });

  it('keeps guest keys in the guest container files, tagged with the share', () => {
    const home = tmpdir();
    fs.mkdirSync(ws.stateDir(home, 'main'), { recursive: true });
    const { dir, hostKey } = share.guestKeys(home, 'main');
    assert.match(hostKey, /^ssh-ed25519 \S+$/);
    assert.strictEqual(fs.readFileSync(path.join(dir, 'authorized_keys'), 'utf8'), '', 'starts with nobody');
    share.addGuestKey(dir, 'abcdefghjk', 'ssh-ed25519 AAAAguest me@laptop', 'Asha K');
    const text = fs.readFileSync(path.join(dir, 'authorized_keys'), 'utf8');
    assert.match(text, /^no-agent-forwarding,no-X11-forwarding ssh-ed25519 AAAAguest tnc-share:abcdefghjk:Asha_K$/m);
    assert.ok(!fs.existsSync(path.join(ws.stateDir(home, 'main'), 'server', 'authorized_keys')), "the owner's keys are not touched");
    assert.strictEqual(share.guestKeys(home, 'main').hostKey, hostKey, 'same host key next time; keys reset');
    assert.strictEqual(fs.readFileSync(path.join(dir, 'authorized_keys'), 'utf8'), '');
  });

  it('writes joined workspaces into the ssh config with a ProxyCommand and a pinned key', () => {
    const home = tmpdir();
    const dir = path.join(ws.joinedDir(home), 'abcdefghjk');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'join.json'), JSON.stringify({ shareId: 'abcdefghjk', host: 'tnc-join-abcdefghjk', workspace: 'main', folder: '/work', lan: [], cli: '/x/synz.js', joinedAt: 'now' }));
    const conf = fs.readFileSync(ws.writeSshConfig(home), 'utf8');
    assert.match(conf, /Host tnc-join-abcdefghjk/);
    assert.match(conf, /ProxyCommand .* \/x\/synz\.js workspace proxy abcdefghjk/);
    assert.match(conf, /HostKeyAlias tnc-join-abcdefghjk/);
    assert.match(conf, /StrictHostKeyChecking yes/);
  });
});

describe('sandbox edge cases', () => {
  let api, sb;
  beforeEach(() => { api = fakeApi(); sb = new DockSandbox({ api }); });

  it('does not run another folder under a name that is taken', async () => {
    const a = tmpdir(); const b = tmpdir();
    assert.ok((await sb.start('app', { cwd: a })).success);
    await sb.freeze('app');
    const r = await sb.start('app', { cwd: b });
    assert.strictEqual(r.success, false);
    assert.match(r.message, /already runs another folder/);
    assert.strictEqual(api.containers.get('tnc-sb-app').State.Running, false, 'the other one was not started');
    assert.ok((await sb.start('app', { cwd: a })).success, 'its own folder resumes it');
  });

  it('refuses the home folder and the disk root', async () => {
    for (const cwd of [os.homedir(), path.parse(process.cwd()).root]) {
      const r = await sb.start('x', { cwd });
      assert.strictEqual(r.success, false);
      assert.match(r.message, /refusing to run/);
    }
    assert.strictEqual(api.containers.size, 0);
  });

  it('removes a container that failed to start and reports instead of throwing', async () => {
    const dir = tmpdir();
    const json = api.json;
    api.json = async (m, p, b) => {
      if (m === 'POST' && /\/start$/.test(p)) { const e = new Error('port 4001 is already in use'); e.status = 500; throw e; }
      return json(m, p, b);
    };
    const r = await sb.start('busy', { cwd: dir, hostPort: 4001 });
    assert.deepStrictEqual([r.success, r.message], [false, 'port 4001 is already in use']);
    assert.strictEqual(api.containers.size, 0, 'no half-made container left behind');
  });
});

describe('workspace share hardening', () => {
  const share = require('../src/dock/workspace/share');
  const { EventEmitter } = require('events');
  const { Duplex } = require('stream');

  it('strips control characters from names shown in the terminal', () => {
    assert.strictEqual(share.clean('Ravi\x1b[2J\x1b[1;1HAllow? y\n'), 'Ravi[2J[1;1HAllow? y');
    assert.strictEqual(share.clean('x'.repeat(100)).length, 64);
  });

  it('opens the editor only on /work or the workspace file', () => {
    assert.strictEqual(share.safeFolder('/work/api'), '/work/api');
    assert.strictEqual(share.safeFolder('/run/tnc-workspace/main.code-workspace'), '/run/tnc-workspace/main.code-workspace');
    for (const f of ['/etc', '/work/../etc', '/home/tnc', 'work', '/work/a b']) assert.strictEqual(share.safeFolder(f), '/work', f);
  });

  it('drops relay messages that are not bytes instead of crashing', () => {
    const socket = new EventEmitter();
    socket.emit = EventEmitter.prototype.emit;
    const got = [];
    // a sink: records what the bridge writes, sends nothing back
    const duplex = new Duplex({ read() {}, write(c, _e, cb) { got.push(c.toString()); cb(); } });
    share.bridge(socket, 's1', duplex);
    socket.emit('workspace:data', { streamId: 's1', data: { evil: true } });
    socket.emit('workspace:data', { streamId: 's1', data: 'text' });
    socket.emit('workspace:data', { streamId: 's1', data: Buffer.from('ok') });
    socket.emit('workspace:data', { streamId: 's2', data: Buffer.from('other stream') });
    return new Promise(r => setImmediate(() => { assert.deepStrictEqual(got, ['ok']); r(); }));
  });
});

describe('host isolation for guest containers', () => {
  const { Network } = require('../src/dock/runtime/network');
  it('drops traffic to this machine inside the container namespace, UDP (DNS) kept', async () => {
    const calls = [];
    const net = new Network({ host: { sh: async (script, args) => { calls.push({ script, args }); } }, store: { db: { prepare: () => ({ all: () => [], run() {}, get() {} }) } } });
    await net.isolateHost('0123456789abcdef', ['192.168.65.254', '172.28.0.1', null, '172.28.0.1', 'not-an-ip']);
    assert.strictEqual(calls.length, 1);
    assert.deepStrictEqual(calls[0].args, ['tnc-0123456789ab', '192.168.65.254', '172.28.0.1']);
    assert.match(calls[0].script, /ip netns exec "\$ns" iptables/);
    assert.match(calls[0].script, /-p udp -j ACCEPT/);
    assert.match(calls[0].script, /-j DROP/);
    assert.match(calls[0].script, /ip route show default/, 'also the host behind the VM');
  });
  it('is asked for by the tnc.host-access=none label', () => {
    const { Engine } = require('../src/dock/engine');
    const e = Object.create(Engine.prototype);
    assert.strictEqual(e._hostIsolated({ config: { Config: { Labels: { 'tnc.host-access': 'none' } } } }), true);
    assert.strictEqual(e._hostIsolated({ config: { Config: { Labels: {} } } }), false);
  });
});

describe('the shell and interactive sessions', () => {
  const foreground = require('../src/core/foreground');
  it('holds background output while a session owns the terminal, then prints it in order', () => {
    const out = [];
    foreground.whenFree(() => out.push('now'));
    foreground.enter();
    foreground.whenFree(() => out.push('chat 1'));
    foreground.enter();                       // a nested session (exec inside run)
    foreground.whenFree(() => out.push('chat 2'));
    foreground.leave();
    assert.deepStrictEqual(out, ['now'], 'still held: the outer session is open');
    const write = process.stdout.write;
    process.stdout.write = () => true;
    try { foreground.leave(); } finally { process.stdout.write = write; }
    assert.deepStrictEqual(out, ['now', 'chat 1', 'chat 2']);
    assert.strictEqual(foreground.busy(), false);
    foreground.leave();                       // an extra leave does not go negative
    foreground.whenFree(() => out.push('after'));
    assert.strictEqual(out.at(-1), 'after');
  });
});
