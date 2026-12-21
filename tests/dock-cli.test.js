/*
 * synz container commands: flag parsing, build context packing, compose
 * resolution. No daemon needed; tests/dock-e2e.js and `synz dock check` run them for real.
 */
'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const { parseArgs, parseBytes, parseDuration, UsageError } = require('../src/dock/cli/args');
const { parsePublish, resolveBind, splitRepoTag, createBody, CREATE_FLAGS } = require('../src/dock/cli/commands');
const { packContext, makeFilter } = require('../src/dock/cli/context');
const { BUILD_FILE } = require('../src/dock/api/wire');
const { loadProject, containerBody, order, L } = require('../src/dock/cli/compose');

const tmpdir = () => fs.mkdtempSync(path.join(os.tmpdir(), 'dock-cli-'));

describe('flag parser', () => {
  const spec = { detach: { short: 'd', type: 'bool' }, interactive: { short: 'i', type: 'bool' }, tty: { short: 't', type: 'bool' },
                 env: { short: 'e', type: 'list' }, name: { type: 'string' }, publish: { short: 'p', type: 'list' } };

  it('handles grouped shorts, inline values, repeats and stops at the image', () => {
    const { opts, args } = parseArgs(['-dit', '--name=web', '-e', 'A=1', '-eB=2', '-p', '80:80', 'nginx', '-x', '--y'], spec, { stopAtPositional: true });
    assert.deepStrictEqual([opts.detach, opts.interactive, opts.tty, opts.name], [true, true, true, 'web']);
    assert.deepStrictEqual(opts.env, ['A=1', 'B=2']);
    assert.deepStrictEqual(args, ['nginx', '-x', '--y']);
  });

  it('rejects unknown flags and missing values with a usage error', () => {
    assert.throws(() => parseArgs(['--nope'], spec), UsageError);
    assert.throws(() => parseArgs(['--name'], spec), /needs a value/);
  });

  it('parses sizes and durations', () => {
    assert.strictEqual(parseBytes('512m'), 512 * 1024 ** 2);
    assert.strictEqual(parseBytes('1.5g'), 1.5 * 1024 ** 3);
    assert.strictEqual(parseDuration('1m30s'), 90e9);
    assert.strictEqual(parseDuration('500ms'), 500e6);
    assert.throws(() => parseDuration('soon'), UsageError);
  });
});

describe('run options → create body', () => {
  it('maps ports, volumes, env, limits and restart policy', () => {
    const { opts, args } = parseArgs(['-p', '127.0.0.1:8080:80', '-p', '9000', '-v', './data:/data:ro', '-e', 'X=1', '-m', '256m',
      '--cpus', '0.5', '--restart', 'on-failure:3', '--rm', 'nginx', 'nginx', '-g', 'daemon off;'], CREATE_FLAGS, { stopAtPositional: true });
    const b = createBody(opts, args[0], args.slice(1));
    assert.deepStrictEqual(b.HostConfig.PortBindings, { '80/tcp': [{ HostIp: '127.0.0.1', HostPort: '8080' }], '9000/tcp': [{ HostIp: '', HostPort: '' }] });
    assert.strictEqual(b.HostConfig.Binds[0], `${path.resolve('data')}:/data:ro`);
    assert.deepStrictEqual(b.Env, ['X=1']);
    assert.strictEqual(b.HostConfig.Memory, 256 * 1024 ** 2);
    assert.strictEqual(b.HostConfig.NanoCpus, 5e8);
    assert.deepStrictEqual(b.HostConfig.RestartPolicy, { Name: 'on-failure', MaximumRetryCount: 3 });
    assert.strictEqual(b.HostConfig.AutoRemove, true);
    assert.deepStrictEqual(b.Cmd, ['nginx', '-g', 'daemon off;']);
  });

  it('publishes udp and port ranges; refuses malformed ports; keeps named volumes and drive paths', () => {
    assert.deepStrictEqual(parsePublish(['5353:53/udp']), { '53/udp': [{ HostIp: '', HostPort: '5353' }] });
    assert.deepStrictEqual(parsePublish(['8000-8001:80-81']), {
      '80/tcp': [{ HostIp: '', HostPort: '8000' }], '81/tcp': [{ HostIp: '', HostPort: '8001' }],
    });
    assert.deepStrictEqual(parsePublish(['9000-9010:80']), { '80/tcp': [{ HostIp: '', HostPort: '9000-9010' }] });
    assert.deepStrictEqual(parsePublish(['[::1]:8080:80']), { '80/tcp': [{ HostIp: '::1', HostPort: '8080' }] });
    assert.throws(() => parsePublish(['8000-8002:80-81']), /same length/);
    assert.throws(() => parsePublish(['53:53/sctp']), /invalid protocol/);
    assert.throws(() => parsePublish(['abc']), /invalid port/);
    assert.strictEqual(resolveBind('pgdata:/var/lib/postgresql/data'), 'pgdata:/var/lib/postgresql/data');
    assert.strictEqual(resolveBind('C:\\proj:/app'), 'C:\\proj:/app');
  });

  it('maps --pids-limit and --cgroupns; rejects an unknown cgroupns mode', () => {
    const parse = argv => parseArgs(argv, CREATE_FLAGS, { stopAtPositional: true });
    const { opts, args } = parse(['--pids-limit', '50', '--cgroupns', 'host', 'alpine']);
    const b = createBody(opts, args[0], []);
    assert.strictEqual(b.HostConfig.PidsLimit, 50);
    assert.strictEqual(b.HostConfig.CgroupnsMode, 'host');
    assert.strictEqual(createBody(parse(['alpine']).opts, 'alpine', []).HostConfig.CgroupnsMode, undefined);
    assert.throws(() => createBody(parse(['--cgroupns', 'shared', 'alpine']).opts, 'alpine', []), /invalid --cgroupns/);
  });

  it('gives containers a private cgroup namespace and real limits unless asked otherwise', () => {
    const { buildSpec } = require('../src/dock/runtime/spec');
    const spec = hostConfig => buildSpec({ id: 'x', rootfs: '/r', args: ['sh'], env: [], cwd: '/', user: { uid: 0, gid: 0 }, hostname: 'h', mounts: [], hostConfig });
    const s = spec({ Memory: 64 * 1024 ** 2, NanoCpus: 5e8, PidsLimit: 50 });
    assert.ok(s.linux.namespaces.some(n => n.type === 'cgroup'));
    const { devices, ...limits } = s.linux.resources;
    assert.deepStrictEqual(limits, { memory: { limit: 64 * 1024 ** 2 }, cpu: { quota: 50000, period: 100000 }, pids: { limit: 50 } });
    assert.ok(devices.length > 1);
    assert.ok(!spec({ CgroupnsMode: 'host' }).linux.namespaces.some(n => n.type === 'cgroup'));
  });

  it('denies every device but the standard ones, so a container cannot open the VM disk it mknods', () => {
    const { buildSpec } = require('../src/dock/runtime/spec');
    const spec = (hostConfig, devices = []) => buildSpec({ id: 'x', rootfs: '/r', args: ['sh'], env: [], cwd: '/', user: { uid: 0, gid: 0 }, hostname: 'h', mounts: [], hostConfig, devices });
    const rules = spec({}).linux.resources.devices;
    assert.deepStrictEqual(rules[0], { allow: false, access: 'rwm' });
    const opens = (type, major, minor) => rules.slice(1).some(r => r.allow && /[rw]/.test(r.access) && r.type === type
      && (r.major === undefined || r.major === major) && (r.minor === undefined || r.minor === minor));
    assert.ok(!opens('b', 253, 0), 'block devices stay closed');
    assert.ok(!opens('c', 1, 1), '/dev/mem stays closed');
    assert.ok(opens('c', 1, 3) && opens('c', 136, 4) && opens('c', 10, 200), 'null, pts and tun are usable');
    const withDevice = spec({ Devices: [{ PathOnHost: '/dev/fuse' }] }, [{ path: '/dev/fuse', type: 'c', major: 10, minor: 229 }]).linux.resources.devices;
    assert.ok(withDevice.some(r => r.allow && r.major === 10 && r.minor === 229));
    assert.deepStrictEqual(spec({ Privileged: true }).linux.resources.devices, [{ allow: true, access: 'rwm' }]);
  });

  it('splits image names without mistaking a registry port for a tag', () => {
    assert.deepStrictEqual(splitRepoTag('localhost:5000/app'), { repo: 'localhost:5000/app', tag: 'latest' });
    assert.deepStrictEqual(splitRepoTag('localhost:5000/app:v2'), { repo: 'localhost:5000/app', tag: 'v2' });
  });
});

describe('build context', () => {
  it('honors ignore rules with exceptions and always sends the build file', () => {
    const dir = tmpdir();
    fs.mkdirSync(path.join(dir, 'node_modules', 'x'), { recursive: true });
    fs.mkdirSync(path.join(dir, 'src'));
    fs.writeFileSync(path.join(dir, 'node_modules', 'x', 'i.js'), '');
    fs.writeFileSync(path.join(dir, 'src', 'a.js'), 'a');
    fs.writeFileSync(path.join(dir, 'src', 'a.test.js'), 't');
    fs.writeFileSync(path.join(dir, '.env'), 'secret');
    fs.writeFileSync(path.join(dir, '.env.example'), 'ok');
    fs.writeFileSync(path.join(dir, BUILD_FILE), 'FROM alpine\n');
    fs.writeFileSync(path.join(dir, '.tncignore'), `node_modules\n**/*.test.js\n.env*\n!.env.example\n${BUILD_FILE}\n`);
    const { tar, buildFile } = packContext(dir);
    assert.strictEqual(buildFile, BUILD_FILE);
    const tarFile = path.join(dir, '..', `${path.basename(dir)}.tar`);
    fs.writeFileSync(tarFile, tar);
    const list = spawnSync('tar', ['-tf', tarFile], { encoding: 'utf8' }).stdout.split('\n').filter(Boolean).sort();
    fs.rmSync(tarFile);
    fs.rmSync(dir, { recursive: true, force: true });
    assert.deepStrictEqual(list, ['.env.example', '.tncignore', BUILD_FILE, 'src/', 'src/a.js'].sort());
  });

  it('writes long paths that tar can read back', () => {
    const dir = tmpdir();
    const deep = path.join(dir, 'a'.repeat(60), 'b'.repeat(60));
    fs.mkdirSync(deep, { recursive: true });
    fs.writeFileSync(path.join(deep, 'file.txt'), 'deep');
    fs.writeFileSync(path.join(dir, 'Containerfile'), 'FROM alpine\n');
    const { tar, buildFile } = packContext(dir);
    assert.strictEqual(buildFile, 'Containerfile');
    const out = spawnSync('tar', ['-xOf', '-', `${'a'.repeat(60)}/${'b'.repeat(60)}/file.txt`], { input: tar, encoding: 'utf8' });
    fs.rmSync(dir, { recursive: true, force: true });
    assert.strictEqual(out.stdout, 'deep');
  });

  it('filters parent folders and dir-only patterns', () => {
    assert.strictEqual(makeFilter([])('anything', false), false);
    const g = makeFilter([{ negate: false, re: /^build$/, dirOnly: true }]);
    assert.strictEqual(g('build', true), true);
    assert.strictEqual(g('build', false), false);
    assert.strictEqual(g('build/out.js', false), true);
  });
});

describe('compose', () => {
  const write = (yamlText, files = {}) => {
    const dir = tmpdir();
    fs.writeFileSync(path.join(dir, 'compose.yaml'), yamlText);
    for (const [n, b] of Object.entries(files)) fs.writeFileSync(path.join(dir, n), b);
    return dir;
  };

  it('resolves names, networks, volumes, env and dependency order', () => {
    const dir = write(`
services:
  web:
    build: .
    ports: ["8080:80"]
    environment: { MODE: "\${MODE:-dev}", FROM_FILE: }
    env_file: [web.env]
    volumes: ["./src:/app", "cache:/cache", "/tmp/anon"]
    depends_on: { db: { condition: service_healthy } }
  db:
    image: postgres:16
    healthcheck: { test: "pg_isready", interval: 2s }
volumes:
  cache: {}
`, { 'web.env': 'FILE_VAR=1\n', '.env': 'FROM_FILE=from-dotenv\n' });
    const p = loadProject({ file: path.join(dir, 'compose.yaml'), projectName: 'Demo App' });
    assert.strictEqual(p.name, 'demoapp');
    assert.deepStrictEqual(order(p.services), ['db', 'web']);
    const web = containerBody(p, 'web', p.services.web, 1, 'sha256:abc');
    assert.strictEqual(web.Image, 'demoapp-web');
    assert.strictEqual(web.HostConfig.NetworkMode, 'demoapp_default');
    assert.deepStrictEqual(web.NetworkingConfig.EndpointsConfig.demoapp_default.Aliases, ['web']);
    assert.ok(web.Env.includes('MODE=dev') && web.Env.includes('FILE_VAR=1') && web.Env.includes('FROM_FILE=from-dotenv'));
    assert.strictEqual(web.HostConfig.Binds[0], `${path.join(dir, 'src')}:/app`);
    assert.strictEqual(web.HostConfig.Binds[1], 'demoapp_cache:/cache');
    assert.match(web.HostConfig.Binds[2], /^demoapp-web-[0-9a-f]{8}:\/tmp\/anon$/);
    assert.strictEqual(web.Labels[L.project], 'demoapp');
    const db = containerBody(p, 'db', p.services.db, 1, 'sha256:def');
    assert.deepStrictEqual(db.Healthcheck, { Test: ['CMD-SHELL', 'pg_isready'], Interval: 2e9 });
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('changes the config hash only when the resolved config changes', () => {
    const dir = write('services:\n  a:\n    image: alpine\n    command: ["sleep", "1"]\n');
    const p = loadProject({ file: path.join(dir, 'compose.yaml') });
    const h1 = containerBody(p, 'a', p.services.a, 1, 'sha256:1').Labels[L.hash];
    assert.strictEqual(containerBody(p, 'a', p.services.a, 1, 'sha256:1').Labels[L.hash], h1);
    assert.notStrictEqual(containerBody(p, 'a', { ...p.services.a, command: ['sleep', '2'] }, 1, 'sha256:1').Labels[L.hash], h1);
    assert.notStrictEqual(containerBody(p, 'a', p.services.a, 1, 'sha256:2').Labels[L.hash], h1, 'a new image recreates');
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('reports cycles, undefined services and undefined volumes clearly', () => {
    let dir = write('services:\n  a: { image: x, depends_on: [b] }\n  b: { image: x, depends_on: [a] }\n');
    assert.throws(() => order(loadProject({ file: path.join(dir, 'compose.yaml') }).services), /dependency cycle/);
    dir = write('services:\n  a: { image: x, depends_on: [nope] }\n');
    assert.throws(() => loadProject({ file: path.join(dir, 'compose.yaml') }), /undefined service nope/);
    dir = write('services:\n  a: { image: x, volumes: ["data:/d"] }\n');
    const p = loadProject({ file: path.join(dir, 'compose.yaml') });
    assert.throws(() => containerBody(p, 'a', p.services.a, 1, 'x'), /undefined volume data/);
  });

  it('skips services whose profile is not enabled', () => {
    const dir = write('services:\n  app: { image: x }\n  debug: { image: y, profiles: [debug] }\n');
    assert.deepStrictEqual(Object.keys(loadProject({ file: path.join(dir, 'compose.yaml') }).services), ['app']);
    assert.deepStrictEqual(Object.keys(loadProject({ file: path.join(dir, 'compose.yaml'), profiles: ['debug'] }).services), ['app', 'debug']);
  });
});

describe('older command names run the dock commands', () => {
  const { COMMANDS } = require('../src/dock/cli/commands');
  const moved = require('../src/dock/cli/moved');
  const sink = () => ({ text: '', write(s) { this.text += s; } });
  const withStub = async (names, fn) => {
    const calls = [];
    const saved = Object.fromEntries(names.map(n => [n, COMMANDS[n]]));
    for (const n of names) COMMANDS[n] = async argv => { calls.push([n, argv]); return 0; };
    try { await fn(calls); } finally { Object.assign(COMMANDS, saved); }
  };

  it('stack, mesh and vault forward their arguments and say what they ran', async () => {
    await withStub(['compose', 'network', 'volume'], async calls => {
      const err = sink();
      const ctx = { out: sink(), err };
      await moved.stack(['up', '-d'], ctx);
      await moved.mesh(['connect', 'net1', 'web'], ctx);
      await moved.vault(['ls'], ctx);
      assert.deepStrictEqual(calls, [['compose', ['up', '-d']], ['network', ['connect', 'net1', 'web']], ['volume', ['ls']]]);
      assert.match(err.text, /"stack up -d" is now "synz compose up -d"/);
    });
  });

  it('vault backup runs a throwaway container that tars the volume into the target folder', async () => {
    await withStub(['run'], async calls => {
      const target = path.join(os.tmpdir(), 'dock-cli-backup', 'db.tar.gz');
      await moved.vault(['backup', 'pgdata', '-o', target], { out: sink(), err: sink() });
      assert.deepStrictEqual(calls[0][1], ['--rm', '-v', 'pgdata:/data:ro', '-v', `${path.dirname(target)}:/backup`, 'alpine:3.20',
        'tar', 'czf', '/backup/db.tar.gz', '-C', '/data', '.']);
      fs.rmSync(path.dirname(target), { recursive: true, force: true });
    });
  });

  it('capsule maps onto image commands and refuses what dock cannot do yet', async () => {
    await withStub(['images', 'rmi', 'build'], async calls => {
      const ctx = { out: sink(), err: sink() };
      await moved.capsule(['ls'], ctx);
      await moved.capsule(['rm', 'app:1'], ctx);
      await moved.capsule(['seal', 'app:2'], ctx);
      assert.deepStrictEqual(calls, [['images', []], ['rmi', ['app:1']], ['build', ['-t', 'app:2', '.']]]);
      await assert.rejects(moved.capsule(['export', 'app:1'], ctx), /registry/);
    });
  });

  it('services know their names and aliases', () => {
    const { serviceOf } = require('../src/dock/cli/services');
    assert.strictEqual(serviceOf('pg'), 'postgres');
    assert.strictEqual(serviceOf('redis'), 'redis');
    assert.throws(() => serviceOf('oracle'), UsageError);
  });

  it('short aliases reach dock commands', () => {
    const cmds = require('../src/commands/dock/containers.js');
    const byName = n => cmds.find(c => c.name === n || (c.aliases && c.aliases.includes(n)));
    for (const [alias, name] of [['vol', 'volume'], ['net', 'network'], ['svc', 'service'], ['db', 'service'], ['compose', 'compose'], ['vz', 'vm']]) {
      assert.strictEqual(byName(alias).name, name, alias);
    }
  });
});

describe('seccomp allow-list', () => {
  const { defaultSeccomp } = require('../src/dock/runtime/seccomp');
  const plain = p => new Set(p.syscalls.filter(r => r.action === 'SCMP_ACT_ALLOW' && !r.args).flatMap(r => r.names));

  it('denies by default and allows what programs use, for this CPU only', () => {
    for (const arch of ['arm64', 'x64']) {
      const p = defaultSeccomp(arch, ['CAP_CHOWN', 'CAP_NET_RAW']);
      assert.strictEqual(p.defaultAction, 'SCMP_ACT_ERRNO');
      const ok = plain(p);
      for (const n of ['read', 'write', 'openat', 'execve', 'futex', 'epoll_pwait', 'socket']) assert.ok(ok.has(n) || p.syscalls.some(r => r.names.includes(n)), `${arch}: ${n}`);
      for (const n of ['unshare', 'setns', 'mount', 'io_uring_setup', 'bpf', 'init_module', 'kexec_load', 'reboot', 'keyctl']) assert.ok(!ok.has(n), `${arch}: ${n} must not be allowed`);
    }
    assert.ok(plain(defaultSeccomp('x64', [])).has('arch_prctl'));
    assert.ok(!plain(defaultSeccomp('arm64', [])).has('arch_prctl'));
    assert.deepStrictEqual(defaultSeccomp('arm64', []).architectures, ['SCMP_ARCH_AARCH64', 'SCMP_ARCH_ARM']);
  });

  it('allows clone only without namespace flags, refuses clone3 with ENOSYS and vsock sockets', () => {
    const p = defaultSeccomp('arm64', []);
    const clone = p.syscalls.filter(r => r.names.includes('clone'));
    assert.ok(clone.length && clone.every(r => r.args && r.args[0].op === 'SCMP_CMP_MASKED_EQ' && (r.args[0].value & 0x10000000)));
    assert.ok(p.syscalls.some(r => r.names.includes('clone3') && r.action === 'SCMP_ACT_ERRNO' && r.errnoRet === 38));
    // socket() is allowed per address family: < 3 (unix, inet), then a list; 40 (AF_VSOCK) is not on it
    const sockets = p.syscalls.filter(r => r.names.length === 1 && r.names[0] === 'socket');
    const family = f => sockets.some(r => r.args.some(a => (a.op === 'SCMP_CMP_EQ' && a.value === f) || (a.op === 'SCMP_CMP_LT' && f < a.value)));
    assert.ok(family(1) && family(2) && family(10) && family(16), 'unix, inet, inet6, netlink');
    assert.ok(!family(40), 'AF_VSOCK');
    assert.ok(!plain(p).has('socket'), 'no family-blind socket rule');
  });

  it('opens capability-gated syscalls only to containers with the capability', () => {
    const allowed = (caps, name) => defaultSeccomp('arm64', caps).syscalls.some(r => r.action === 'SCMP_ACT_ALLOW' && r.names.includes(name) && !r.args);
    assert.ok(!allowed([], 'mount') && allowed(['CAP_SYS_ADMIN'], 'mount'));
    assert.ok(!allowed([], 'clone3') && allowed(['CAP_SYS_ADMIN'], 'clone3'));
    assert.ok(!allowed([], 'settimeofday') && allowed(['CAP_SYS_TIME'], 'settimeofday'));
  });
});
