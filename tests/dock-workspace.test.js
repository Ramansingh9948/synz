/**
 * tests/dock-workspace.test.js
 * synz workspace: names, agent lists, keys and pinned host key, ssh config
 * Include, the hardened container body and image recipe, and the capability
 * rule it relies on (--cap-drop ALL --cap-add X keeps only X).
 * No daemon or Linux runtime needed; tests/dock-e2e.js runs a real workspace.
 */

'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const ws = require('../src/dock/workspace/workspace');
const { buildSpec } = require('../src/dock/runtime/spec');

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'tnc-ws-test-'));
const noKeygen = spawnSync('ssh-keygen', ['-?']).error ? 'ssh-keygen not installed' : false;
const posix = process.platform === 'win32' ? 'POSIX modes' : false;

describe('workspace names and agents', () => {
  it('derives safe names', () => {
    assert.strictEqual(ws.workspaceName('My Project!'), 'my-project');
    assert.strictEqual(ws.workspaceName('api_v2.service'), 'api_v2.service');
    assert.throws(() => ws.workspaceName('!!!'), /--name/);
    assert.strictEqual(ws.containerName('app'), 'tnc-ws-app');
    assert.strictEqual(ws.sshHost('app'), 'tnc-app');
    assert.strictEqual(ws.homeVolume('app'), 'tnc-ws-app-home');
  });

  it('maps agent names to packages and rejects odd input', () => {
    assert.deepStrictEqual(ws.agentPackages(undefined), ws.DEFAULT_AGENTS);
    assert.deepStrictEqual(ws.agentPackages('none'), []);
    assert.deepStrictEqual(ws.agentPackages('claude, codex gemini'), ['@anthropic-ai/claude-code', '@openai/codex', '@google/gemini-cli']);
    assert.deepStrictEqual(ws.agentPackages('@scope/tool@1.2.3'), ['@scope/tool@1.2.3']);
    assert.throws(() => ws.agentPackages('x; rm -rf /'), /invalid agent package/);
  });

  it('changes the image tag when the agents change', () => {
    assert.notStrictEqual(ws.imageTag(['@openai/codex']), ws.imageTag(ws.DEFAULT_AGENTS));
    assert.match(ws.imageTag([]), /^tnc-workspace:[0-9a-f]{12}$/);
  });
});

describe('workspace container hardening', () => {
  const body = ws.containerBody({ name: 'app', image: 'tnc-workspace:x', mounts: ws.folderMounts(['/Users/me/app']), serverDir: '/Users/me/.synz/dock/workspaces/app/server', port: 22220, memory: 2 ** 31, nanoCpus: 2e9 });

  it('publishes ssh on loopback only and limits resources', () => {
    assert.deepStrictEqual(body.HostConfig.PortBindings, { '2222/tcp': [{ HostIp: '127.0.0.1', HostPort: '22220' }] });
    assert.strictEqual(body.HostConfig.Memory, 2 ** 31);
    assert.strictEqual(body.HostConfig.NanoCpus, 2e9);
    assert.ok(body.HostConfig.PidsLimit > 0);
    assert.deepStrictEqual(body.HostConfig.SecurityOpt, ['no-new-privileges']);
    assert.deepStrictEqual(body.HostConfig.CapDrop, ['ALL']);
    assert.ok(!body.HostConfig.Privileged);
  });

  it('mounts the project, the keys read-only and a home volume', () => {
    assert.deepStrictEqual(body.HostConfig.Binds, ['/Users/me/app:/work', '/Users/me/.synz/dock/workspaces/app/server:/run/tnc-workspace:ro', 'tnc-ws-app-home:/home/tnc']);
    assert.strictEqual(body.Labels['tnc.workspace'], 'app');
  });

  it('cap-drop ALL + cap-add keeps exactly the added capabilities', () => {
    const spec = buildSpec({ id: 'x', rootfs: '/r', args: ['sh'], env: [], cwd: '/', user: { uid: 0, gid: 0 }, hostname: 'h', mounts: [], hostConfig: body.HostConfig });
    const want = body.HostConfig.CapAdd.map(c => `CAP_${c}`).sort();
    assert.deepStrictEqual([...spec.process.capabilities.bounding].sort(), want);
    assert.strictEqual(spec.process.noNewPrivileges, true);
    const plain = buildSpec({ id: 'x', rootfs: '/r', args: ['sh'], env: [], cwd: '/', user: { uid: 0, gid: 0 }, hostname: 'h', mounts: [], hostConfig: { CapDrop: ['NET_RAW'] } });
    assert.ok(!plain.process.capabilities.bounding.includes('CAP_NET_RAW'));
    assert.ok(plain.process.capabilities.bounding.includes('CAP_CHOWN'));
  });

  it('drops to tnc with no capabilities and serves key-only ssh', () => {
    assert.match(ws.ENTRYPOINT, /exec setpriv --reuid=tnc --regid=tnc --init-groups --inh-caps=-all --bounding-set=-all .*sshd -D/);
    assert.ok(!/chown -R|\/work/.test(ws.ENTRYPOINT), 'the entrypoint must never touch the project folder');
    for (const line of ['PasswordAuthentication no', 'KbdInteractiveAuthentication no', 'PermitRootLogin no', 'AllowUsers tnc', 'AllowAgentForwarding no', 'GatewayPorts no', 'X11Forwarding no', 'AuthorizedKeysFile /etc/tnc-workspace/authorized_keys']) {
      assert.ok(ws.SSHD_CONFIG.split('\n').includes(line), line);
    }
    assert.match(ws.IMAGE_RECIPE, /chmod a-s/, 'setuid bits are stripped from the image');
  });
});

describe('workspace keys and ssh config', { skip: noKeygen || posix }, () => {
  it('creates private keys 0600 in 0700 dirs and pins the host key', () => {
    const home = tmp();
    const k = ws.ensureKeys(home, 'app', 22231);
    assert.strictEqual(fs.statSync(k.dir).mode & 0o777, 0o700);
    assert.strictEqual(fs.statSync(k.id).mode & 0o777, 0o600);
    const hostKey = path.join(k.server, 'ssh_host_ed25519_key');
    assert.strictEqual(fs.statSync(hostKey).mode & 0o777, 0o600);
    const auth = fs.readFileSync(path.join(k.server, 'authorized_keys'), 'utf8');
    assert.match(auth, /^no-agent-forwarding,no-X11-forwarding ssh-ed25519 \S+ synz-workspace-app\n$/);
    assert.ok(!fs.existsSync(path.join(k.server, 'id_ed25519')), 'the client private key is never in the mounted folder');
    const pinned = fs.readFileSync(k.knownHosts, 'utf8');
    const hostPub = spawnSync('ssh-keygen', ['-y', '-f', hostKey], { encoding: 'utf8' }).stdout.trim();
    assert.strictEqual(pinned, `[127.0.0.1]:22231 ${hostPub}\n`);

    // second call keeps the same keys
    const before = fs.readFileSync(k.id, 'utf8');
    ws.ensureKeys(home, 'app', 22231);
    assert.strictEqual(fs.readFileSync(k.id, 'utf8'), before);
    fs.rmSync(home, { recursive: true, force: true });
  });

  it('writes host entries into a managed block at the end of ~/.ssh/config', () => {
    const home = tmp();
    ws.ensureKeys(home, 'app', 22232);
    ws.saveMeta(home, { name: 'app', path: '/p', port: 22232 });
    const file = ws.writeSshConfig(home);
    const text = fs.readFileSync(file, 'utf8');
    assert.match(text, /Host tnc-app\n  HostName 127\.0\.0\.1\n  Port 22232\n  User tnc\n/);
    assert.match(text, /StrictHostKeyChecking yes/);
    assert.match(text, /IdentitiesOnly yes/);
    assert.strictEqual(fs.statSync(file).mode & 0o777, 0o600);

    const cfg = path.join(home, 'dot-ssh', 'config');
    fs.mkdirSync(path.dirname(cfg));
    // an Include line from older versions, plus the user's own entries
    fs.writeFileSync(cfg, `${ws.INCLUDE_MARK}\nInclude ${file}\n\nServerAliveInterval 30\nHost other\n  User x\n`);
    assert.strictEqual(ws.syncUserSshConfig(home, cfg), true);
    assert.strictEqual(ws.syncUserSshConfig(home, cfg), false, 'idempotent');
    const out = fs.readFileSync(cfg, 'utf8');
    assert.ok(!out.includes('Include '), 'old Include line removed');
    assert.ok(out.startsWith('ServerAliveInterval 30\nHost other\n  User x\n'), 'user content kept first, untouched');
    assert.match(out, new RegExp(`${ws.BLOCK_START.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\nHost tnc-app\n`));
    assert.ok(out.trimEnd().endsWith(ws.BLOCK_END));
    assert.strictEqual(fs.statSync(cfg).mode & 0o777, 0o600);

    // ssh itself accepts the result, and the user's global option still applies
    const r = spawnSync('ssh', ['-G', '-F', cfg, 'tnc-app'], { encoding: 'utf8' });
    assert.strictEqual(r.status, 0, r.stderr);
    assert.match(r.stdout, /^port 22232$/m);
    assert.match(r.stdout, /^user tnc$/m);
    assert.match(r.stdout, /^serveraliveinterval 30$/m);

    ws.removeState(home, 'app');
    ws.syncUserSshConfig(home, cfg);
    assert.strictEqual(fs.readFileSync(cfg, 'utf8'), 'ServerAliveInterval 30\nHost other\n  User x\n', 'removing the last workspace removes the block');
    assert.ok(!/tnc-app/.test(fs.readFileSync(ws.writeSshConfig(home), 'utf8')));
    fs.rmSync(home, { recursive: true, force: true });
  });
});

describe('workspace folders and apps', () => {
  it('maps one folder to /work and several to /work/<name>', () => {
    assert.deepStrictEqual(ws.folderMounts(['/u/app']), [{ host: '/u/app', target: '/work' }]);
    assert.deepStrictEqual(ws.folderMounts(['/u/web', '/x/api']), [{ host: '/u/web', target: '/work/web' }, { host: '/x/api', target: '/work/api' }]);
    assert.throws(() => ws.folderMounts(['/a/app', '/b/app']), /both named "app"/);
    assert.throws(() => ws.folderMounts(['/a/my app', '/b/x']), /cannot be a path/);
    const body = ws.containerBody({ name: 'm', image: 'i', mounts: ws.folderMounts(['/u/web', '/x/api']), serverDir: '/s', port: 1, memory: 1, nanoCpus: 1 });
    assert.deepStrictEqual(body.HostConfig.Binds.slice(0, 2), ['/u/web:/work/web', '/x/api:/work/api']);
  });

  it('writes a multi-root workspace file for editors', () => {
    const dir = tmp();
    const inside = ws.writeCodeWorkspace(dir, 'm', ws.folderMounts(['/u/web', '/x/api']));
    assert.strictEqual(inside, '/run/tnc-workspace/m.code-workspace');
    assert.deepStrictEqual(JSON.parse(fs.readFileSync(path.join(dir, 'm.code-workspace'), 'utf8')).folders, [{ name: 'web', path: '/work/web' }, { name: 'api', path: '/work/api' }]);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('finds desktop apps and how each connects', () => {
    const { detectApps, remoteUri } = require('../src/dock/workspace/apps');
    const apps = tmp();
    const mk = (bundle, bin) => { const d = path.join(apps, bundle, 'Contents/Resources/app/bin'); fs.mkdirSync(d, { recursive: true }); if (bin) fs.writeFileSync(path.join(d, bin), '#!/bin/sh\n', { mode: 0o755 }); };
    mk('Cursor.app', 'cursor');
    mk('Claude.app');
    fs.mkdirSync(path.join(apps, 'Antigravity.app'));   // agent manager only, no IDE
    const by = Object.fromEntries(detectApps({ dirs: [apps] }).map(a => [a.id, a]));
    assert.strictEqual(by.cursor.ready, true);
    assert.match(by.cursor.cli, /bin\/cursor$/);
    assert.strictEqual(by.claude.ready, true);
    assert.strictEqual(by.claude.kind, 'agent');
    assert.strictEqual(by.antigravity.ready, false);
    assert.match(by.antigravity.note, /agent manager/);
    assert.strictEqual(by.codex.ready, false);
    assert.strictEqual(remoteUri('tnc-m', '/work'), 'vscode-remote://ssh-remote+tnc-m/work');
    fs.rmSync(apps, { recursive: true, force: true });
  });
});

describe('workspace ports', () => {
  it('skips ports in use and ports other workspaces hold', async () => {
    const net = require('net');
    const s = net.createServer();
    // hold the first port (if something else already holds it, that works too)
    await new Promise(r => { s.once('error', r); s.listen(ws.FIRST_HOST_PORT, '127.0.0.1', r); });
    const p = await ws.pickPort([ws.FIRST_HOST_PORT + 1]);
    assert.ok(p !== ws.FIRST_HOST_PORT && p !== ws.FIRST_HOST_PORT + 1, `picked ${p}`);
    s.close();
  });
});

describe('workspace networks (--network, --compose)', () => {
  const cli = require('../src/dock/cli/workspace');

  it('parses --network (repeatable, comma-separated) and bare or valued --compose', () => {
    let { opts: o, args } = cli.parseUpArgs(['--network', 'a', '--network=b,c', '--compose', '--name', 'x', 'dir']);
    assert.deepStrictEqual(o.network, ['a', 'b,c']);
    assert.strictEqual(o.compose, '');
    assert.deepStrictEqual(args, ['dir']);
    ({ opts: o } = cli.parseUpArgs(['--compose']));
    assert.strictEqual(o.compose, '');
    ({ opts: o, args } = cli.parseUpArgs(['--compose', 'stack/compose.yaml', 'dir']));
    assert.strictEqual(o.compose, 'stack/compose.yaml');
    assert.deepStrictEqual(args, ['dir']);
    ({ opts: o } = cli.parseUpArgs(['--no-compose']));
    assert.strictEqual(o['no-compose'], true);
    assert.strictEqual(o.compose, undefined);
  });

  it('keeps the saved choice unless flags replace it', () => {
    assert.deepStrictEqual(ws.networkChoice(null, {}), { networks: [], compose: 'auto' });
    const saved = { networks: ['shared'], compose: '/p/compose.yaml' };
    assert.deepStrictEqual(ws.networkChoice(saved, {}), saved);
    assert.deepStrictEqual(ws.networkChoice(saved, { network: ['a,b', 'a'] }), { networks: ['a', 'b'], compose: '/p/compose.yaml' });
    assert.deepStrictEqual(ws.networkChoice(saved, { network: ['none'] }).networks, []);
    assert.strictEqual(ws.networkChoice(saved, { noCompose: true }).compose, false);
    assert.strictEqual(ws.networkChoice({ compose: false }, {}).compose, false);
    assert.strictEqual(ws.networkChoice({ compose: false }, { compose: '' }).compose, 'auto');
    assert.throws(() => ws.networkChoice(null, { network: ['host'] }), /cannot join/);
    assert.throws(() => ws.networkChoice(null, { network: ['a b'] }), /invalid network/);
    assert.throws(() => ws.networkChoice(null, { compose: '', noCompose: true }), /together/);
    assert.deepStrictEqual(ws.wantedNetworks(['x', 'shop_default'], [{ name: 'shop_default' }, { name: 'shop_back' }]), ['x', 'shop_default', 'shop_back']);
  });

  it('resolves the compose project networks like synz compose does', () => {
    const dir = path.join(tmp(), 'Shop App');
    fs.mkdirSync(dir);
    fs.writeFileSync(path.join(dir, 'compose.yaml'), [
      'services:',
      '  web: { image: nginx, networks: [front, default] }',
      '  db: { image: postgres, networks: [back] }',
      '  cache: { image: redis }',
      'networks:',
      '  front: {}',
      '  back: { name: custom_back }',
      '  shared: { external: true }',
    ].join('\n'));
    const prev = process.env.TNC_COMPOSE_PROJECT;
    delete process.env.TNC_COMPOSE_PROJECT;
    try {
      const [pr] = cli.composeProjects('auto', [dir]);
      assert.strictEqual(pr.p.name, 'shopapp');
      assert.deepStrictEqual(pr.nets.map(n => n.name).sort(), ['custom_back', 'shopapp_default', 'shopapp_front']);
      assert.strictEqual(cli.composeFileArg(dir), path.join(dir, 'compose.yaml'));
      assert.strictEqual(cli.composeProjects(cli.composeFileArg(dir), []).length, 1);
      // auto finds nothing in a folder without a compose file; bare --compose insists
      const empty = tmp();
      assert.deepStrictEqual(cli.composeProjects('auto', [empty]), []);
      assert.throws(() => cli.composeProjects('auto', [empty], { required: true }), /no compose file/);
      assert.deepStrictEqual(cli.composeProjects(false, [dir]), []);
      assert.throws(() => cli.composeProjects(path.join(empty, 'gone.yaml'), []), /is gone/);
      // auto skips a broken file with a warning instead of failing workspace up
      fs.writeFileSync(path.join(empty, 'compose.yml'), 'name: broken\n');
      const warnings = [];
      assert.deepStrictEqual(cli.composeProjects('auto', [empty], { warn: m => warnings.push(m) }), []);
      assert.match(warnings[0], /no services/);
    } finally {
      if (prev !== undefined) process.env.TNC_COMPOSE_PROJECT = prev;
    }
  });
});
