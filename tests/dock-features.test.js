'use strict';

// Offline tests for the dock features that close the gaps with other engines:
// tar + image archives, import, build file heredocs and RUN --mount, commit
// changes, compose merging/include/extends/secrets, UDP ports, stats math,
// OCI spec extras and platform parsing. Nothing here needs the daemon or a VM.

const { describe, it } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const zlib = require('zlib');
const crypto = require('crypto');
const dgram = require('dgram');
const { Readable } = require('stream');

const { entry, END, TarReader } = require('../src/dock/image/tar');
const archive = require('../src/dock/image/archive');
const { parseBuildFile } = require('../src/dock/build/buildfile');
const { parseMount } = require('../src/dock/build/builder');
const { applyChanges } = require('../src/dock/build/changes');
const { mergeService, loadProject, containerBody } = require('../src/dock/cli/compose');
const { extractLocal, packLocal, splitSpec } = require('../src/dock/cli/files');
const { statsRow } = require('../src/dock/cli/manage');
const { parseMountFlag, parseUlimit } = require('../src/dock/cli/commands');
const { PortProxies, parseBindings } = require('../src/dock/runtime/ports');
const { parsePlatform } = require('../src/dock/runtime/emulation');
const { goFileMode, cleanPath } = require('../src/dock/runtime/fsops');
const { parseSample, Stats } = require('../src/dock/runtime/stats');
const { buildSpec, additionalGids } = require('../src/dock/runtime/spec');

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'dock-feat-'));
const sha = b => crypto.createHash('sha256').update(b).digest('hex');

function readTar(buf) {
  const out = [];
  let cur = null;
  const r = new TarReader(e => {
    cur = { ...e, data: [] };
    out.push(cur);
    return { write: b => cur.data.push(Buffer.from(b)), end: () => { cur.data = Buffer.concat(cur.data); } };
  });
  r.push(buf);
  r.end();
  return out;
}

describe('tar', () => {
  it('round-trips files, folders, symlinks and long names (pax)', () => {
    const chunks = [];
    const long = `${'a'.repeat(120)}/file.txt`;
    entry(chunks, { name: 'dir/', mode: 0o755, size: 0, mtime: 1, type: '5' });
    entry(chunks, { name: 'dir/x', mode: 0o644, size: 5, mtime: 1, type: '0' }, Buffer.from('hello'));
    entry(chunks, { name: 'ln', mode: 0o777, size: 0, mtime: 1, type: '2', linkname: 'dir/x' });
    entry(chunks, { name: long, mode: 0o600, size: 3, mtime: 1, type: '0' }, Buffer.from('abc'));
    chunks.push(END);
    const entries = readTar(Buffer.concat(chunks));
    assert.deepStrictEqual(entries.map(e => [e.name, e.type]), [['dir/', '5'], ['dir/x', '0'], ['ln', '2'], [long, '0']]);
    assert.strictEqual(entries[1].data.toString(), 'hello');
    assert.strictEqual(entries[2].linkname, 'dir/x');
    assert.strictEqual(entries[3].data.toString(), 'abc');
  });

  it('reads input split at any byte boundary', () => {
    const chunks = [];
    entry(chunks, { name: 'f', mode: 0o644, size: 700, mtime: 1, type: '0' }, Buffer.alloc(700, 7));
    chunks.push(END);
    const all = Buffer.concat(chunks);
    const got = [];
    const r = new TarReader(() => ({ write: b => got.push(Buffer.from(b)), end() {} }));
    for (let i = 0; i < all.length; i += 37) r.push(all.subarray(i, i + 37));
    assert.strictEqual(Buffer.concat(got).length, 700);
  });
});

function fakeImage(blobsDir, tag) {
  const layerTar = [];
  entry(layerTar, { name: 'hello.txt', mode: 0o644, size: 2, mtime: 1, type: '0' }, Buffer.from('hi'));
  layerTar.push(END);
  const raw = Buffer.concat(layerTar);
  const gz = zlib.gzipSync(raw);
  const layerDigest = `sha256:${sha(gz)}`;
  fs.writeFileSync(path.join(blobsDir, sha(gz)), gz);
  const config = Buffer.from(JSON.stringify({ architecture: 'arm64', os: 'linux', config: { Cmd: ['sh'] },
    rootfs: { type: 'layers', diff_ids: [`sha256:${sha(raw)}`] }, history: [{ created: '2026-01-01T00:00:00Z', created_by: 'ADD hello.txt' }] }));
  const id = `sha256:${sha(config)}`;
  fs.writeFileSync(path.join(blobsDir, sha(config)), config);
  return { id, repoTags: [tag], layers: [{ digest: layerDigest, size: gz.length, mediaType: 'application/vnd.oci.image.layer.v1.tar+gzip' }],
           config: JSON.parse(config), architecture: 'arm64' };
}

describe('image archives', () => {
  it('save writes an OCI layout plus manifest.json that load reads back', async () => {
    const blobs = tmp();
    const img = fakeImage(blobs, 'demo/app:1');
    const parts = [];
    await archive.saveImages([{ image: img, tags: ['demo/app:1'] }], { blobsDir: blobs, sink: { write: b => { parts.push(Buffer.from(b)); return true; }, drained: async () => {} } });
    const tarBuf = Buffer.concat(parts);
    const names = readTar(tarBuf).map(e => e.name);
    for (const n of ['oci-layout', 'index.json', 'manifest.json', `blobs/sha256/${img.id.slice(7)}`]) assert.ok(names.includes(n), n);

    for (const body of [tarBuf, zlib.gzipSync(tarBuf)]) {        // plain and gzip archives
      const dir = tmp();
      const store = tmp();
      await archive.extractTo(Readable.from([body]), dir);
      const loaded = archive.readArchive(dir, { blobsDir: store, arch: 'arm64' });
      assert.strictEqual(loaded.length, 1);
      assert.strictEqual(loaded[0].id, img.id);
      assert.deepStrictEqual(loaded[0].repoTags, ['demo/app:1']);
      assert.ok(fs.existsSync(path.join(store, img.layers[0].digest.slice(7))));
    }
  });

  it('load reads an OCI layout without manifest.json', async () => {
    const blobs = tmp();
    const img = fakeImage(blobs, 'oci/only:2');
    const parts = [];
    await archive.saveImages([{ image: img, tags: ['oci/only:2'] }], { blobsDir: blobs, sink: { write: b => { parts.push(Buffer.from(b)); return true; }, drained: async () => {} } });
    const dir = tmp();
    await archive.extractTo(Readable.from([Buffer.concat(parts)]), dir);
    fs.rmSync(path.join(dir, 'manifest.json'));
    const loaded = archive.readArchive(dir, { blobsDir: tmp(), arch: 'arm64' });
    assert.deepStrictEqual(loaded.map(i => i.repoTags), [['oci/only:2']]);
  });

  it('refuses archive paths that leave the folder', () => {
    assert.strictEqual(archive.safeRel('../etc/passwd'), null);
    assert.strictEqual(archive.safeRel('/abs'), null);
    assert.strictEqual(archive.safeRel('./blobs/sha256/x'), 'blobs/sha256/x');
  });

  it('import makes a one-layer image whose diff_id is the uncompressed tar', async () => {
    const chunks = [];
    entry(chunks, { name: 'etc/os-release', mode: 0o644, size: 4, mtime: 1, type: '0' }, Buffer.from('demo'));
    chunks.push(END);
    const raw = Buffer.concat(chunks);
    const blobs = tmp();
    const img = await archive.importRootfs(Readable.from([zlib.gzipSync(raw)]), { blobsDir: blobs, arch: 'amd64', config: { Cmd: ['sh'] } });
    assert.strictEqual(img.config.rootfs.diff_ids[0], `sha256:${sha(raw)}`);
    assert.strictEqual(img.architecture, 'amd64');
    assert.deepStrictEqual(img.config.config.Cmd, ['sh']);
    assert.ok(fs.existsSync(path.join(blobs, img.layers[0].digest.slice(7))));
  });

  it('history lists layers newest first with their sizes', () => {
    const img = { id: 'sha256:abc', repoTags: ['x:1'], layers: [{ size: 10 }],
      config: { history: [{ created: '2026-01-01T00:00:00Z', created_by: 'ADD a' }, { created: '2026-01-02T00:00:00Z', created_by: 'CMD sh', empty_layer: true }] } };
    const h = archive.imageHistory(img, i => i.repoTags);
    assert.deepStrictEqual(h.map(r => [r.Id, r.CreatedBy, r.Size]), [['sha256:abc', 'CMD sh', 0], ['<missing>', 'ADD a', 10]]);
  });
});

describe('build file heredocs and RUN --mount', () => {
  it('parses heredoc bodies, <<- tab stripping, quoted names and several heredocs', () => {
    const { instructions: ins } = parseBuildFile('FROM alpine\nRUN <<EOF\necho a\nEOF\nCOPY <<-"X" /f\n\thi $HOME\n\tX\nRUN cat <<A <<B\na\nA\nb\nB\nCMD ["sh"]');
    assert.deepStrictEqual(ins.map(i => i.cmd), ['FROM', 'RUN', 'COPY', 'RUN', 'CMD']);
    assert.deepStrictEqual(ins[1].heredocs, [{ name: 'EOF', content: 'echo a\n', expand: true, chomp: false }]);
    assert.deepStrictEqual(ins[2].heredocs, [{ name: 'X', content: 'hi $HOME\n', expand: false, chomp: true }]);
    assert.strictEqual(ins[3].heredocText, 'cat <<A <<B\na\nA\nb\nB');
  });

  it('fails clearly on an unterminated heredoc', () => {
    assert.throws(() => parseBuildFile('FROM a\nRUN <<EOF\necho'), /no terminating "EOF"/);
  });

  it('collects every --mount and parses the mount types', () => {
    const { instructions: ins } = parseBuildFile('FROM a\nRUN --mount=type=cache,target=/c,id=npm --mount=type=secret,id=tok echo');
    assert.deepStrictEqual(ins[1].mounts, ['type=cache,target=/c,id=npm', 'type=secret,id=tok']);
    assert.deepStrictEqual(parseMount('type=cache,target=/c,id=npm', 2), { type: 'cache', target: '/c', id: 'npm' });
    assert.strictEqual(parseMount('type=secret,id=tok', 2).target, '/run/secrets/tok');
    assert.deepStrictEqual(parseMount('target=/src,ro', 2), { type: 'bind', target: '/src', readonly: 'true' });
    assert.deepStrictEqual(parseMount('type=ssh', 2), { type: 'ssh', id: 'default' });
    assert.throws(() => parseMount('type=cache', 2), /needs target/);
  });
});

describe('commit/import changes', () => {
  it('applies CMD, ENV, EXPOSE, WORKDIR, LABEL and refuses RUN', () => {
    const cfg = applyChanges({ Env: ['A=1'], WorkingDir: '/app' }, ['ENV A=2 B=3', 'CMD ["node", "x.js"]', 'EXPOSE 8080/udp', 'WORKDIR sub', 'LABEL k=v']);
    assert.deepStrictEqual(cfg.Env, ['A=2', 'B=3']);
    assert.deepStrictEqual(cfg.Cmd, ['node', 'x.js']);
    assert.deepStrictEqual(cfg.ExposedPorts, { '8080/udp': {} });
    assert.strictEqual(cfg.WorkingDir, '/app/sub');
    assert.deepStrictEqual(cfg.Labels, { k: 'v' });
    assert.throws(() => applyChanges({}, ['RUN echo']), /not a valid change/);
  });
});

describe('compose merge, include, extends, secrets', () => {
  it('merges services like compose: maps merge, lists append, volumes by target, command replaced', () => {
    const m = mergeService(
      { image: 'a', environment: ['A=1', 'B=2'], ports: ['80:80'], volumes: ['./x:/data', 'v:/keep'], command: 'one', build: '.' },
      { environment: { B: '3' }, ports: ['443:443'], volumes: ['./y:/data'], command: ['two'], build: { target: 'dev' } });
    assert.deepStrictEqual(m.environment, { A: '1', B: '3' });
    assert.deepStrictEqual(m.ports, ['80:80', '443:443']);
    assert.deepStrictEqual(m.volumes, ['./y:/data', 'v:/keep']);
    assert.deepStrictEqual(m.command, ['two']);
    assert.deepStrictEqual(m.build, { context: '.', target: 'dev' });
  });

  it('loads several files, include and extends, with paths relative to each file', () => {
    const dir = tmp();
    fs.mkdirSync(path.join(dir, 'lib'));
    fs.writeFileSync(path.join(dir, 'compose.yaml'), 'include: [lib/db.yaml]\nservices:\n  base: { image: alpine, environment: { X: "1" } }\n  web:\n    extends: { file: lib/tpl.yaml, service: tpl }\n    environment: { Y: "2" }\n');
    fs.writeFileSync(path.join(dir, 'override.yaml'), 'services:\n  web: { command: ["serve"] }\n');
    fs.writeFileSync(path.join(dir, 'lib', 'db.yaml'), 'services:\n  db: { image: postgres, volumes: ["./pg:/var/lib/postgresql/data"] }\n');
    fs.writeFileSync(path.join(dir, 'lib', 'tpl.yaml'), 'services:\n  tpl: { image: node, env_file: ./tpl.env, environment: { Z: "3" } }\n');
    fs.writeFileSync(path.join(dir, 'lib', 'tpl.env'), 'FROM_FILE=1\n');
    const p = loadProject({ files: [path.join(dir, 'compose.yaml'), path.join(dir, 'override.yaml')] });
    assert.deepStrictEqual(Object.keys(p.services).sort(), ['base', 'db', 'web']);
    assert.strictEqual(p.services.db.volumes[0], `${path.join(dir, 'lib', 'pg')}:/var/lib/postgresql/data`);
    assert.strictEqual(p.services.web.image, 'node');
    assert.deepStrictEqual(p.services.web.command, ['serve']);
    assert.deepStrictEqual(p.services.web.environment, { Z: '3', Y: '2' });
    const body = containerBody(p, 'web', p.services.web, 1, 'sha256:x');
    assert.ok(body.Env.includes('FROM_FILE=1'));
  });

  it('turns secrets and configs into read-only files, and publishes udp and ranges', () => {
    const dir = tmp();
    fs.writeFileSync(path.join(dir, 'tok.txt'), 't');
    fs.writeFileSync(path.join(dir, 'compose.yaml'), 'name: featsecrets\nservices:\n  app:\n    image: alpine\n    ports: ["5353:53/udp", "8000-8001:80-81"]\n'
      + '    secrets: [tok]\n    configs: [{ source: cfg, target: /etc/app.conf }]\nsecrets: { tok: { file: ./tok.txt } }\nconfigs: { cfg: { content: "c" } }\n');
    const p = loadProject({ files: [path.join(dir, 'compose.yaml')] });
    const body = containerBody(p, 'app', p.services.app, 1, 'sha256:x');
    // a file outside $HOME is copied for the macOS VM; elsewhere it is mounted where it is
    const tokBind = body.HostConfig.Binds.find(b => b.endsWith(':/run/secrets/tok:ro'));
    assert.strictEqual(fs.readFileSync(tokBind.split(':')[0], 'utf8'), 't');
    const cfgBind = body.HostConfig.Binds.find(b => b.endsWith(':/etc/app.conf:ro'));
    assert.strictEqual(fs.readFileSync(cfgBind.split(':')[0], 'utf8'), 'c');
    assert.deepStrictEqual(Object.keys(body.HostConfig.PortBindings).sort(), ['53/udp', '80/tcp', '81/tcp']);
  });

  it('refuses extends cycles and undefined secrets', () => {
    const dir = tmp();
    fs.writeFileSync(path.join(dir, 'compose.yaml'), 'services:\n  a: { extends: b }\n  b: { extends: a }\n');
    assert.throws(() => loadProject({ files: [path.join(dir, 'compose.yaml')] }), /extends cycle/);
    fs.writeFileSync(path.join(dir, 'compose.yaml'), 'services:\n  a: { image: x, secrets: [nope] }\n');
    assert.throws(() => loadProject({ files: [path.join(dir, 'compose.yaml')] }), /undefined secret nope/);
  });
});

describe('cp on this machine', () => {
  it('copies a folder and its contents through tar and never writes through a symlink', async () => {
    const dir = tmp();
    fs.mkdirSync(path.join(dir, 'src', 'sub'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'src', 'a'), 'A');
    fs.writeFileSync(path.join(dir, 'src', 'sub', 'b'), 'B');
    await extractLocal(packLocal(path.join(dir, 'src'), 'src'), path.join(dir, 'copy'));
    await extractLocal(packLocal(path.join(dir, 'src'), ''), path.join(dir, 'contents'));
    assert.strictEqual(fs.readFileSync(path.join(dir, 'copy', 'sub', 'b'), 'utf8'), 'B');
    assert.strictEqual(fs.readFileSync(path.join(dir, 'contents', 'a'), 'utf8'), 'A');

    // a tar whose symlink "evil" points outside, then a file under evil/
    const outside = tmp();
    const chunks = [];
    entry(chunks, { name: 'x/', mode: 0o755, size: 0, mtime: 1, type: '5' });
    entry(chunks, { name: 'x/evil', mode: 0o777, size: 0, mtime: 1, type: '2', linkname: outside });
    entry(chunks, { name: 'x/evil/pwned', mode: 0o644, size: 1, mtime: 1, type: '0' }, Buffer.from('!'));
    chunks.push(END);
    await assert.rejects(extractLocal(Readable.from([Buffer.concat(chunks)]), path.join(dir, 'bad')), /symlink/);
    assert.ok(!fs.existsSync(path.join(outside, 'pwned')));
  });

  it('tells container paths from local ones (Windows drives included)', () => {
    assert.deepStrictEqual(splitSpec('web:/etc'), { container: 'web', path: '/etc' });
    assert.deepStrictEqual(splitSpec('C:\\x'), { local: 'C:\\x' });
    assert.deepStrictEqual(splitSpec('./a:b'), { local: './a:b' });
  });

  it('maps path-stat modes and keeps a trailing /.', () => {
    assert.deepStrictEqual(goFileMode('41ed'), { mode: 2 ** 31 + 0o755, isDir: true, isLink: false });
    assert.strictEqual(goFileMode('a1ff').isLink, true);
    assert.deepStrictEqual(cleanPath('/a/b/../c/.'), { abs: '/a/c', contents: true });
  });
});

describe('ports', () => {
  it('expands host port ranges', () => {
    assert.deepStrictEqual(parseBindings({ '80/tcp': [{ HostPort: '9000-9002' }] })[0].hostPorts, [9000, 9001, 9002]);
  });

  it('relays UDP datagrams both ways and takes the next free port of a range', async () => {
    const echo = dgram.createSocket('udp4');
    echo.on('message', (m, r) => echo.send(Buffer.concat([Buffer.from('echo:'), m]), r.port, r.address));
    await new Promise(r => echo.bind(0, '127.0.0.1', r));
    const blocker = dgram.createSocket('udp4');
    await new Promise(r => blocker.bind(0, '127.0.0.1', r));
    const busy = blocker.address().port;

    const proxies = new PortProxies({ host: { kind: 'local' } });
    const ports = await proxies.start('c1', { [`${echo.address().port}/udp`]: [{ HostIp: '127.0.0.1', HostPort: `${busy}-${busy + 5}` }] }, '127.0.0.1');
    const hostPort = Number(Object.values(ports)[0][0].HostPort);
    assert.notStrictEqual(hostPort, busy);
    const client = dgram.createSocket('udp4');
    const reply = new Promise(r => client.once('message', m => r(m.toString())));
    client.send('ping', hostPort, '127.0.0.1');
    assert.strictEqual(await reply, 'echo:ping');
    proxies.stopAll();
    for (const s of [echo, blocker, client]) s.close();
  });
});

describe('stats', () => {
  it('parses a cgroup sample and computes CPU and memory like the stats command', () => {
    const s = parseSample('cpu_usage_usec 2000000\nsystem_jiffies 1000\nonline_cpus 2\nmem_total_kb 1048576\nmemory_current 104857600\nmemory_max max\n'
      + 'memstat_inactive_file 4857600\npids_current 3\npids_max max\nio 254:0 100 200\nnet eth0 10 1 0 0 20 2 0 0');
    const prev = { ...s, cpu_usage_usec: 1000000, system_jiffies: 800, read: 'x' };
    const st = new Stats({}).toApi({ id: 'abc', name: 'web' }, { ...s, read: 'y' }, prev);
    assert.strictEqual(st.memory_stats.limit, 1048576 * 1024);
    assert.strictEqual(st.networks.eth0.tx_bytes, 20);
    const row = statsRow(st);
    // 1 s of CPU over 2 s of all-CPU time on 2 CPUs = 100%
    assert.strictEqual(row.cpu, '100.00%');
    assert.strictEqual(row.pids, '3');
    assert.strictEqual(row.mem, '100MB / 1.07GB');   // usage minus inactive file pages, like other engines
  });
});

describe('run flags', () => {
  it('parses --mount, --ulimit and builds the OCI extras', () => {
    assert.deepStrictEqual(parseMountFlag('type=tmpfs,target=/t,tmpfs-size=64m'), { Type: 'tmpfs', Target: '/t', TmpfsOptions: { SizeBytes: 64 * 1024 ** 2 } });
    assert.deepStrictEqual(parseMountFlag('type=volume,source=data,target=/d,readonly'), { Type: 'volume', Source: 'data', Target: '/d', ReadOnly: true });
    assert.throws(() => parseMountFlag('type=bind,target=/x'), /needs source/);
    assert.deepStrictEqual(parseUlimit('nofile=1024:2048'), { Name: 'nofile', Soft: 1024, Hard: 2048 });
    const spec = buildSpec({ id: 'x', rootfs: '/r', args: ['sh'], env: [], cwd: '/', user: { uid: 0, gid: 0 }, hostname: 'h', mounts: [],
      hostConfig: { Ulimits: [{ Name: 'nproc', Soft: 5, Hard: 6 }], Sysctls: { 'net.core.somaxconn': '1024' }, CpusetCpus: '0-1', MemoryReservation: 1 } });
    assert.ok(spec.process.rlimits.some(r => r.type === 'RLIMIT_NPROC' && r.soft === 5));
    assert.deepStrictEqual(spec.linux.sysctl, { 'net.core.somaxconn': '1024' });
    assert.strictEqual(spec.linux.resources.cpu.cpus, '0-1');
    assert.throws(() => buildSpec({ id: 'x', rootfs: '/r', args: ['sh'], env: [], cwd: '/', user: { uid: 0, gid: 0 }, hostname: 'h', mounts: [],
      hostConfig: { Sysctls: { 'kernel.panic': '1' } } }), /not allowed/);
    assert.deepStrictEqual(additionalGids(['10', 'audio'], 'audio:x:63:\n'), [10, 63]);
  });

  it('parses platforms', () => {
    assert.deepStrictEqual(parsePlatform('linux/amd64'), { os: 'linux', arch: 'amd64', variant: undefined });
    assert.deepStrictEqual(parsePlatform('arm64'), { os: 'linux', arch: 'arm64', variant: undefined });
    assert.strictEqual(parsePlatform('x86_64').arch, 'amd64');
    assert.throws(() => parsePlatform('windows/amd64'), /only linux/);
  });
});

describe('drop-in for other engines', () => {
  const { HostForward } = require('../src/dock/runtime/hostfwd');
  const { FsEventRelay } = require('../src/dock/runtime/fsevents');
  const { Volumes } = require('../src/dock/runtime/volumes');
  const { VmLinuxHost } = require('../src/dock/linux/host');
  const net = require('net');

  const sockPath = name => path.join(tmp(), name);

  it('host forward accepts only streams with the token and reaches the engine socket', async () => {
    const engineSock = sockPath('engine.sock');
    const engine = net.createServer(s => s.on('data', d => s.end(`engine:${d}`)));
    await new Promise(r => engine.listen(engineSock, r));
    const hf = new HostForward({ engine: { host: { kind: 'vm' } }, socketPath: engineSock });
    const front = sockPath('fwd.sock');
    const server = net.createServer(s => hf._accept(s));
    await new Promise(r => server.listen(front, r));
    const talk = header => new Promise(resolve => {
      const c = net.connect(front, () => c.write(`${header}\nping`));
      let got = '';
      c.on('data', d => { got += d; });
      c.on('close', () => resolve(got));
      c.on('error', () => resolve(got));
    });
    assert.strictEqual(await talk(`TNC1 ${hf.token} engine`), 'engine:ping');
    assert.strictEqual(await talk('TNC1 wrong-token engine'), '');
    assert.strictEqual(await talk(`TNC1 ${hf.token} tcp 0`), '');
    server.close();
    engine.close();
  });

  it('leaves the host relay to the daemon of the default home', () => {
    const def = path.join(os.homedir(), '.synz', 'engine');
    const mk = home => new HostForward({ engine: { host: { kind: 'vm' }, paths: { home } }, socketPath: 'x' });
    assert.strictEqual(mk(def).enabled, true);
    assert.strictEqual(mk(path.join(os.homedir(), '.synz', 'dock-test')).enabled, false);
  });

  it('relays host file changes once and ignores the echo of its own touch', async () => {
    const dir = tmp();
    const runs = [];
    const host = { kind: 'vm', guestPath: p => `/g${p}`, isUp: async () => true, run: async argv => { runs.push(argv.slice(4)); return { code: 0 }; } };
    const relay = new FsEventRelay({ engine: { _host: host, host } });
    relay.track('c1', [{ Type: 'bind', Source: dir }]);
    await new Promise(r => setTimeout(r, 300));
    fs.writeFileSync(path.join(dir, 'app.js'), 'v1');
    const relayed = () => runs.flat().some(p => p.endsWith('/app.js'));
    for (let i = 0; i < 60 && !relayed(); i++) await new Promise(r => setTimeout(r, 50));
    assert.ok(relayed(), JSON.stringify(runs));
    const before = runs.length;
    relay._queue(path.join(dir, 'app.js'));               // the echo: same mtime as already relayed
    await new Promise(r => setTimeout(r, 200));
    assert.ok(!runs.slice(before).flat().some(p => p.endsWith('/app.js')), 'own touch relayed again');
    relay.untrack('c1');
    assert.strictEqual(relay.watches.size, 0);
  });

  it('never watches a socket bind, dock\'s home, or the folder around a file bind', async () => {
    const home = tmp();
    const vols = path.join(home, 'volumes', 'v1', '_data');
    fs.mkdirSync(vols, { recursive: true });
    const sock = path.join(home, 'dock.sock');
    const srv = net.createServer();
    await new Promise(r => srv.listen(sock, r));
    const proj = tmp();
    const file = path.join(proj, 'config.yml');
    fs.writeFileSync(file, 'a: 1');
    const host = { kind: 'vm', guestPath: p => p, isUp: async () => true, run: async () => ({ code: 0 }) };
    const relay = new FsEventRelay({ engine: { _host: host, host, paths: { home } } });
    // a testcontainers-style reaper binds the engine socket by its real path; a database uses a volume under home
    relay.track('c1', [{ Type: 'bind', Source: sock }, { Type: 'bind', Source: vols }, { Type: 'bind', Source: file }]);
    assert.deepStrictEqual([...relay.watches.keys()], [path.resolve(file)]);
    relay.untrack('c1');
    srv.close();
  });

  it('maps engine socket binds to the relayed socket in the VM', () => {
    const vols = new Volumes({ store: {}, host: { kind: 'vm', guestPath: p => p }, dir: tmp(), engineSocket: '/Users/x/.synz/engine/synz.sock', guestEngineSocket: '/run/tnc-dock/engine.sock' });
    const { ENGINE_SOCKET: S } = require('../src/dock/api/wire');
    const m = vols.resolve({ Binds: [`${S}:${S}`, '/Users/x/.synz/engine/synz.sock:/sock:ro'] }, {});
    assert.deepStrictEqual(m.ociMounts.map(o => [o.source, o.destination, o.options[1]]),
      [['/run/tnc-dock/engine.sock', S, 'rw'], ['/run/tnc-dock/engine.sock', '/sock', 'ro']]);
    const wsl = new Volumes({ store: {}, host: { kind: 'wsl', guestPath: p => p }, dir: tmp(), engineSocket: '\\\\.\\pipe\\tnc-dock', guestEngineSocket: '/run/tnc-dock/engine.sock' });
    const wm = wsl.resolve({ Binds: [`${S}:${S}`] }, {});
    assert.deepStrictEqual(wm.ociMounts.map(o => [o.source, o.destination, o.options[1]]),
      [['/run/tnc-dock/engine.sock', S, 'rw']]);
  });

  it('shares /tmp, /var/folders, /Volumes and configured folders with the VM', () => {
    const h = new VmLinuxHost();
    assert.strictEqual(h.guestPath('/tmp/a b'), '/tmp_host/a b');
    assert.strictEqual(h.guestPath('/private/var/folders/x'), '/mnt/tnc/varfolders/x');
    assert.strictEqual(h.guestPath('/Volumes/Disk/p'), '/mnt/tnc/volumes/Disk/p');
    h.unmounted.add('tnc_volumes');                        // an older tnc-vz without that share
    assert.throws(() => h.guestPath('/Volumes/Disk/p'), /synz config --share/);
    assert.throws(() => h.guestPath('/opt/x'), /not in a folder shared/);
  });
});

describe('build context from the engine CLI', () => {
  const { spawnSync } = require('child_process');
  const { completeTar } = require('../src/dock/engine');

  it('extracts a context whose last entry has no padding or end blocks (build file outside the context)', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dock-ctx-'));
    const file = path.join(dir, 'ctx.tar');
    const chunks = [];
    entry(chunks, { name: 'a.txt', mode: 0o644, size: 3, mtime: 1, type: '0' }, Buffer.from('hi\n'));
    const df = Buffer.from('FROM alpine:3.20\nCOPY a.txt /a\n');
    entry(chunks, { name: '.tnc-build.0123', mode: 0o600, size: df.length, mtime: 1, type: '0' }, df);
    const full = Buffer.concat(chunks);
    fs.writeFileSync(file, full.subarray(0, full.length - ((512 - (df.length % 512)) % 512)));  // as the CLI sends it
    completeTar(file);
    const out = path.join(dir, 'out');
    fs.mkdirSync(out);
    const x = spawnSync('tar', ['-xf', file, '-C', out], { encoding: 'utf8' });
    assert.strictEqual(x.status, 0, x.stderr);
    assert.strictEqual(fs.readFileSync(path.join(out, '.tnc-build.0123'), 'utf8'), df.toString());
    completeTar(file);  // a complete archive stays valid
    assert.strictEqual(spawnSync('tar', ['-tf', file]).status, 0);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('leaves a gzip context untouched', () => {
    const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'dock-ctx-')), 'ctx.tar.gz');
    const gz = zlib.gzipSync(Buffer.concat([...(() => { const c = []; entry(c, { name: 'f', mode: 0o644, size: 1, mtime: 1, type: '0' }, Buffer.from('x')); return c; })(), END]));
    fs.writeFileSync(file, gz);
    completeTar(file);
    assert.deepStrictEqual(fs.readFileSync(file), gz);
  });
});

describe('BuildKit proxy codecs', () => {
  const bk = require('../src/dock/build/buildkit');

  it('round-trips session bytes through gRPC frames and BytesMessage', () => {
    const data = crypto.randomBytes(300);  // > 127 bytes: two-byte length varint
    const wire = Buffer.concat([bk.grpcFrame(bk.bytesMessage(data)), bk.grpcFrame(bk.bytesMessage(Buffer.from('x')))]);
    const r = new bk.FrameReader();
    const got = [...r.push(wire.subarray(0, 7)), ...r.push(wire.subarray(7))].map(bk.bytesMessageData);
    assert.deepStrictEqual(got, [data, Buffer.from('x')]);
  });

  it('reads the exporter response map from a SolveResponse', () => {
    const str = (field, s) => { const b = Buffer.from(s); return Buffer.concat([Buffer.from([field << 3 | 2]), bk.varint(b.length), b]); };
    const entry = (k, v) => { const e = Buffer.concat([str(1, k), str(2, v)]); return Buffer.concat([Buffer.from([0x0a]), bk.varint(e.length), e]); };
    const msg = Buffer.concat([entry('containerimage.digest', 'sha256:' + 'a'.repeat(64)), entry('image.name', 'registry.example/x:1,registry.example/x:latest')]);
    assert.deepStrictEqual(bk.solveExporterResponse(msg), {
      'containerimage.digest': 'sha256:' + 'a'.repeat(64),
      'image.name': 'registry.example/x:1,registry.example/x:latest',
    });
  });

  it('forwards only session headers, keeping repeated ones apart', () => {
    const P = require('../src/dock/api/wire').SESSION_HEADER_PREFIX;
    const raw = ['Host', 'dock', `${P}Uuid`, 'u1', `${P}Grpc-Method`, '/a', `${P.toUpperCase()}GRPC-METHOD`, '/b', 'Upgrade', 'h2c'];
    assert.deepStrictEqual(bk.sessionHeaders(raw), { [`${P}uuid`]: ['u1'], [`${P}grpc-method`]: ['/a', '/b'] });
  });

  it('pins a release for both CPU types', () => {
    assert.match(bk.VERSION, /^v\d+\.\d+\.\d+$/);
    for (const a of ['arm64', 'amd64']) assert.match(bk.RELEASES[a], /^[0-9a-f]{64}$/);
  });
});

describe('BuildKit Solve rewrite', () => {
  const bk = require('../src/dock/build/buildkit');
  const str = (field, s) => { const b = Buffer.isBuffer(s) ? s : Buffer.from(s); return Buffer.concat([Buffer.from([field << 3 | 2]), bk.varint(b.length), b]); };

  it('turns the engine exporter into image and keeps everything else byte for byte', () => {
    const E = require('../src/dock/api/wire').ENGINE_EXPORTER;
    const attrs = str(2, Buffer.concat([str(1, 'name'), str(2, 'registry.example/x:1')]));
    const req = Buffer.concat([str(1, 'ref1'), str(3, E), str(5, 'sess'), str(13, Buffer.concat([str(1, E), attrs])),
                               str(13, Buffer.concat([str(1, 'local'), attrs])), Buffer.from([0x58, 0x01])]);  // Internal = true
    const want = Buffer.concat([str(1, 'ref1'), str(3, 'image'), str(5, 'sess'), str(13, Buffer.concat([str(1, 'image'), attrs])),
                                str(13, Buffer.concat([str(1, 'local'), attrs])), Buffer.from([0x58, 0x01])]);
    assert.deepStrictEqual(bk.rewriteSolveRequest(req), want);
  });
});

describe('BuildKit Solve response', () => {
  const bk = require('../src/dock/build/buildkit');
  const str = (field, s) => { const b = Buffer.isBuffer(s) ? s : Buffer.from(s); return Buffer.concat([Buffer.from([field << 3 | 2]), bk.varint(b.length), b]); };
  const entry = (k, v) => str(1, Buffer.concat([str(1, k), str(2, v)]));

  it('reports the image ID as containerimage.digest, like the engine exporter', () => {
    const msg = Buffer.concat([entry('containerimage.digest', 'sha256:index'), entry('image.name', 'x:1')]);
    const out = bk.solveExporterResponse(bk.setExporterResponse(msg, { 'containerimage.digest': 'sha256:config' }));
    assert.deepStrictEqual(out, { 'containerimage.digest': 'sha256:config', 'image.name': 'x:1' });
  });
});

describe('dock migrate', () => {
  const { endpoint } = require('../src/dock/setup/migrate');

  it('reads unix and tcp engine addresses and refuses others', () => {
    assert.deepStrictEqual(endpoint('unix:///var/run/x.sock'), { socketPath: '/var/run/x.sock' });
    assert.deepStrictEqual(endpoint('/tmp/e.sock'), { socketPath: '/tmp/e.sock' });
    assert.deepStrictEqual(endpoint('tcp://10.0.0.5:2375'), { host: '10.0.0.5', port: 2375 });
    assert.throws(() => endpoint('ssh://me@box'), /unsupported engine address/);
  });
});

describe('cp on a container that is not running', () => {
  const { ContainerFs } = require('../src/dock/runtime/fsops');
  const fsops = new ContainerFs({ host: { binaries: () => ({ shim: '/s', busybox: '/b' }) } });

  it('adds the volume and bind mounts in a private mount namespace', () => {
    fsops.mountsFor.set('/root', [
      { source: '/vols/a', destination: '/data', options: ['rbind', 'rw'] },
      { source: '/cfg.yml', destination: '/etc/app.yml', options: ['rbind', 'ro'] },
    ]);
    const argv = fsops._inroot('/root', 'tar', ['-c', '.']);
    assert.deepStrictEqual(argv.slice(0, 4), ['unshare', '-m', '--propagation', 'private']);
    assert.deepStrictEqual(argv.slice(8), ['/root', '2', '/vols/a', '/data', 'rw', '/cfg.yml', '/etc/app.yml', 'ro', '/s', 'inroot', '/root', '/b', 'tar', '-c', '.']);
    fsops.mountsFor.delete('/root');
    assert.deepStrictEqual(fsops._inroot('/root', 'tar', ['-c', '.']), ['/s', 'inroot', '/root', '/b', 'tar', '-c', '.']);
  });
});

describe('dock ui', () => {
  const http = require('http');
  const { startUi, allowed } = require('../src/dock/ui/server');

  it('allows reading and lifecycle actions only', () => {
    assert.ok(allowed('GET', '/containers/json'));
    assert.ok(allowed('POST', '/containers/abc/stop'));
    assert.ok(allowed('DELETE', '/images/nginx:alpine'));
    assert.ok(allowed('POST', '/volumes/prune'));
    for (const [m, p] of [['POST', '/containers/create'], ['POST', '/containers/abc/exec'], ['POST', '/build'], ['GET', '/containers/abc/archive'],
                          ['GET', '/containers/abc/export'], ['GET', '/images/get'], ['POST', '/grpc'], ['PUT', '/containers/abc/archive']]) {
      assert.ok(!allowed(m, p), `${m} ${p} must be refused`);
    }
  });

  it('serves the page, checks Host and token, and proxies allowed calls', async () => {
    const sock = path.join(tmp(), 'engine.sock');
    const seen = [];
    const engine = http.createServer((req, res) => { seen.push(`${req.method} ${req.url}`); res.writeHead(200, { 'Content-Type': 'application/json' }); res.end('{"Version":"t"}'); });
    await new Promise(r => engine.listen(sock, r));
    const ui = await startUi({ socketPath: sock, token: 'a'.repeat(48) });
    const get = (p, { host = `127.0.0.1:${ui.port}`, token, method = 'GET' } = {}) => new Promise((resolve, reject) => {
      const req = http.request({ host: '127.0.0.1', port: ui.port, path: p, method, headers: { host, ...(token ? { 'x-tnc-ui': token } : {}) } }, res => {
        let body = ''; res.on('data', c => { body += c; }); res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body }));
      });
      req.on('error', reject); req.end();
    });
    try {
      const page = await get('/');
      assert.strictEqual(page.status, 200);
      assert.match(page.headers['content-security-policy'], /default-src 'none'/);
      assert.match(page.body, /dock dashboard/);
      assert.strictEqual((await get('/', { host: 'evil.example:80' })).status, 421);
      assert.strictEqual((await get('/api/version')).status, 403);
      assert.strictEqual((await get('/api/version', { token: 'b'.repeat(48) })).status, 403);
      const ok = await get('/api/version', { token: ui.token });
      assert.strictEqual(ok.status, 200);
      assert.strictEqual(JSON.parse(ok.body).Version, 't');
      assert.strictEqual((await get('/api/containers/create', { token: ui.token, method: 'POST' })).status, 403);
      assert.deepStrictEqual(seen, ['GET /version']);
      assert.match(ui.url, new RegExp(`^http://127\\.0\\.0\\.1:${ui.port}/#t=a{48}$`));
    } finally {
      await ui.close();
      engine.close();
    }
  });
});
