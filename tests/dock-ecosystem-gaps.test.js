/**
 * tests/dock-ecosystem-gaps.test.js
 * GPUs through CDI, registry logins from credential helpers, zstd layers and
 * GET /metrics, rootless, IPv6 and LAN networks, systemd containers and
 * cgroup v1 stats. No Linux runtime, GPU or network needed.
 */

'use strict';

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const zlib = require('zlib');

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'tnc-dock-gaps-'));
const HOME = tmp();
process.env.TNC_DOCK_HOME = HOME;

const cdi = require('../src/dock/runtime/cdi');
const helpers = require('../src/dock/image/credhelpers');
const { gpuRequest } = require('../src/dock/cli/commands');
const { CREDENTIAL_HELPER_PREFIX, DEFAULT_REGISTRY, DEFAULT_REGISTRY_HOST } = require('../src/dock/api/wire');
const Store = require('../src/dock/state/store');

after(() => fs.rmSync(HOME, { recursive: true, force: true }));

const NVIDIA_SPEC = `=== /etc/cdi/nvidia.yaml
cdiVersion: 0.6.0
kind: nvidia.com/gpu
devices:
  - name: "0"
    containerEdits:
      deviceNodes: [{ path: /dev/nvidia0 }]
  - name: "1"
    containerEdits:
      deviceNodes: [{ path: /dev/nvidia1 }]
  - name: all
    containerEdits:
      deviceNodes: [{ path: /dev/nvidia0 }, { path: /dev/nvidia1 }]
containerEdits:
  env: [NVIDIA_VISIBLE_DEVICES=void]
  deviceNodes: [{ path: /dev/nvidiactl }]
  mounts:
    - { hostPath: /usr/lib/libcuda.so.1, containerPath: /usr/lib/libcuda.so.1, options: [ro, nosuid, nodev, bind] }
  hooks:
    - { hookName: createContainer, path: /usr/bin/nvidia-cdi-hook, args: [nvidia-cdi-hook, update-ldcache] }
=== /etc/cdi/broken.yaml
: not yaml [
`;

describe('GPUs through CDI', () => {
  it('reads --gpus the way the engine CLI writes it', () => {
    assert.deepStrictEqual(gpuRequest('all'), { Driver: 'nvidia', Count: -1, DeviceIDs: [], Capabilities: [['gpu']] });
    assert.strictEqual(gpuRequest('2').Count, 2);
    assert.deepStrictEqual(gpuRequest('"device=0,1",capabilities=compute,utility').DeviceIDs, ['0', '1']);
    assert.deepStrictEqual(gpuRequest('"device=0,1",capabilities=compute,utility').Capabilities, [['gpu', 'compute', 'utility']]);
    assert.throws(() => gpuRequest('lots'), /invalid --gpus/);
  });

  it('finds requests in DeviceRequests and CDI names in Devices', () => {
    const { requests, devices } = cdi.requested({
      DeviceRequests: [{ Driver: 'nvidia', Count: -1, Capabilities: [['gpu']] }, { Driver: 'cdi', DeviceIDs: ['vendor.com/fpga=a'] }],
      Devices: [{ PathOnHost: 'nvidia.com/gpu=1' }, { PathOnHost: '/dev/fuse', PathInContainer: '/dev/fuse' }],
    });
    assert.deepStrictEqual(requests, [{ kind: 'nvidia.com/gpu', count: -1 }, { kind: 'vendor.com/fpga', ids: ['a'] }, { kind: 'nvidia.com/gpu', ids: ['1'] }]);
    assert.deepStrictEqual(devices.map(d => d.PathOnHost), ['/dev/fuse']);
    assert.throws(() => cdi.requested({ DeviceRequests: [{ Driver: 'cdi', DeviceIDs: ['bad name'] }] }), /invalid CDI device name/);
  });

  it('resolves all, a count and ids into nodes, mounts, env and hooks', () => {
    const specs = cdi.parseSpecs(NVIDIA_SPEC);
    assert.strictEqual(specs.length, 1, 'the broken spec is skipped');
    const all = cdi.resolve([{ kind: 'nvidia.com/gpu', count: -1 }], specs);
    assert.deepStrictEqual(all.deviceNodes.map(n => n.path).sort(), ['/dev/nvidia0', '/dev/nvidia1', '/dev/nvidiactl']);
    assert.deepStrictEqual(all.env, ['NVIDIA_VISIBLE_DEVICES=void']);
    assert.strictEqual(all.hooks.createContainer[0].path, '/usr/bin/nvidia-cdi-hook');
    assert.deepStrictEqual(cdi.ociMounts(all), [{ destination: '/usr/lib/libcuda.so.1', type: 'bind', source: '/usr/lib/libcuda.so.1', options: ['ro', 'nosuid', 'nodev', 'bind'] }]);
    const one = cdi.resolve([{ kind: 'nvidia.com/gpu', count: 1 }], specs);
    assert.deepStrictEqual(one.deviceNodes.map(n => n.path), ['/dev/nvidiactl', '/dev/nvidia0']);
    assert.deepStrictEqual(cdi.resolve([{ kind: 'nvidia.com/gpu', ids: ['1'] }], specs).deviceNodes.map(n => n.path), ['/dev/nvidiactl', '/dev/nvidia1']);
    assert.throws(() => cdi.resolve([{ kind: 'nvidia.com/gpu', count: 3 }], specs), /3 GPUs requested, 2 available/);
    assert.throws(() => cdi.resolve([{ kind: 'nvidia.com/gpu', ids: ['7'] }], specs), /unknown CDI device/);
    assert.throws(() => cdi.resolve([{ kind: 'nvidia.com/gpu', count: -1 }], []), /nvidia-ctk cdi generate/);
  });
});

describe('credential helpers', () => {
  it('picks the dock setting, then credHelpers, then credsStore', () => {
    const engineConfig = { credHelpers: { 'https://123.dkr.ecr.eu-west-1.amazonaws.com': 'ecr-login', 'gcr.io': 'gcr' }, credsStore: 'osxkeychain' };
    const dockConfig = { credentialHelpers: { 'gcr.io': 'gcloud' } };
    assert.strictEqual(helpers.helperFor('123.dkr.ecr.eu-west-1.amazonaws.com', { dockConfig, engineConfig }), 'ecr-login');
    assert.strictEqual(helpers.helperFor('gcr.io', { dockConfig, engineConfig }), 'gcloud');
    assert.strictEqual(helpers.helperFor('ghcr.io', { dockConfig, engineConfig }), 'osxkeychain');
    assert.strictEqual(helpers.helperFor('ghcr.io', { dockConfig: {}, engineConfig: {} }), null);
    assert.strictEqual(helpers.serverUrl(DEFAULT_REGISTRY_HOST), DEFAULT_REGISTRY);
  });

  it('runs the helper program with the get protocol and caches its answer', { skip: process.platform === 'win32' && 'helper scripts need .exe on Windows' }, () => {
    const bin = tmp();
    const log = path.join(bin, 'calls');
    const exe = path.join(bin, `${CREDENTIAL_HELPER_PREFIX}tnctest`);
    fs.writeFileSync(exe, `#!/bin/sh\n[ "$1" = get ] || exit 1\nread url\necho "$url" >> "${log}"\necho '{"ServerURL":"'$url'","Username":"AWS","Secret":"tok-123"}'\n`, { mode: 0o755 });
    const oldPath = process.env.PATH;
    process.env.PATH = `${bin}${path.delimiter}${oldPath}`;
    try {
      helpers._clear();
      const a = helpers.lookup('reg.example:5000', { helperFor: () => 'tnctest' });
      const b = helpers.lookup('reg.example:5000', { helperFor: () => 'tnctest' });
      assert.deepStrictEqual(a, { username: 'AWS', password: 'tok-123', helper: 'tnctest' });
      assert.deepStrictEqual(b, a);
      assert.strictEqual(fs.readFileSync(log, 'utf8').trim(), 'reg.example:5000', 'called once, with the host on stdin');
      helpers._clear();
      assert.strictEqual(helpers.lookup('reg.example:5000', { helperFor: () => 'not-installed-xyz' }), null);
      assert.strictEqual(helpers.lookup('other.example', { helperFor: () => '../../bin/sh' }), null, 'never a path');
    } finally {
      process.env.PATH = oldPath;
      helpers._clear();
      fs.rmSync(bin, { recursive: true, force: true });
    }
  });
});

describe('zstd layers', () => {
  const { layerCompression, zstdToTar } = require('../src/dock/runtime/rootfs');
  it('are unpacked through a plain-tar copy next to the blob', { skip: typeof zlib.zstdCompressSync !== 'function' && 'Node without zstd' }, async () => {
    assert.strictEqual(layerCompression('application/vnd.oci.image.layer.v1.tar+zstd'), 'zstd');
    assert.strictEqual(layerCompression('application/vnd.oci.image.layer.v1.tar+gzip'), 'gzip');
    const dir = tmp();
    const data = Buffer.from('pretend this is a tar '.repeat(1000));
    const blob = path.join(dir, 'abc');
    fs.writeFileSync(blob, zlib.zstdCompressSync(data));
    const out = await zstdToTar(blob);
    assert.strictEqual(out, `${blob}.tar`);
    assert.ok(fs.readFileSync(out).equals(data));
    assert.strictEqual(await zstdToTar(blob), out, 'kept for the next start');
    fs.rmSync(dir, { recursive: true, force: true });
  });
});

describe('GET /metrics', { skip: !Store.isSupported() && 'needs node:sqlite' }, () => {
  let daemon;
  before(async () => {
    const { DockDaemon } = require('../src/dock/daemon');
    daemon = new DockDaemon({ home: path.join(HOME, 'd') });
    await daemon.start();
  });
  after(async () => { await daemon.stop(); });

  it('serves Prometheus text with container states and request counts', async () => {
    const { request } = require('../src/dock/client');
    await request(daemon.paths.socket, 'GET', '/version');
    const r = await request(daemon.paths.socket, 'GET', '/metrics');
    assert.strictEqual(r.status, 200);
    assert.match(r.headers['content-type'], /text\/plain; version=0\.0\.4/);
    assert.match(r.body, /^dock_containers\{state="running"\} 0$/m);
    assert.match(r.body, /^dock_images 0$/m);
    assert.match(r.body, /^dock_api_requests_total\{route="version"\} 1$/m);
    assert.match(r.body, /^# TYPE dock_process_resident_memory_bytes gauge$/m);
  });
});

describe('rootless Linux', () => {
  const host = require('../src/dock/linux/host');
  const { PREPARE } = require('../src/dock/runtime/rootfs');

  it('lists what a machine still needs, with the fix for each', () => {
    const files = { '/etc/subuid': 'other:100000:65536\n', '/etc/subgid': 'other:100000:65536\n', '/proc/sys/kernel/apparmor_restrict_unprivileged_userns': '1\n' };
    const read = f => { if (f in files) return files[f]; throw new Error('ENOENT'); };
    const none = host.rootlessProblems({ user: 'me', read, has: c => c !== 'pasta' && c !== 'slirp4netns' && c !== 'newuidmap' });
    assert.ok(none.some(p => /usermod --add-subuids .* me$/.test(p)), 'subordinate ids');
    assert.ok(none.some(p => /apparmor_restrict_unprivileged_userns=0/.test(p)), 'AppArmor');
    assert.ok(none.some(p => /passt/.test(p)), 'user-mode network');
    assert.ok(none.some(p => /newuidmap is missing/.test(p)), 'uidmap');
    files['/etc/subuid'] = files['/etc/subgid'] = 'me:100000:65536\n';
    delete files['/proc/sys/kernel/apparmor_restrict_unprivileged_userns'];
    const ok = host.rootlessProblems({ user: 'me', read, has: () => true });
    assert.deepStrictEqual(ok.filter(p => !/too old/.test(p)), []);
  });

  it('unpacks layers without mknod and mounts overlays with userxattr when rootless', () => {
    assert.match(PREPARE, /if \[ "\$TNC_ROOTLESS" = 1 \]; then/);
    assert.match(PREPARE, /mount -t overlay tnc-wh -o "lowerdir=\$wl,upperdir=\$x,workdir=\$x\.ww,userxattr"/);
    assert.match(PREPARE, /xns=trusted; \[ "\$TNC_ROOTLESS" = 1 \] && xns=user/);
    assert.match(PREPARE, /workdir=\$c\/work\$\{TNC_ROOTLESS:\+,userxattr\}/);
    // opaque folders are marked after the whiteouts, or the whiteouts would be made against nothing
    assert.ok(PREPARE.indexOf('rm -rf "$x.wm/$rel"') > 0 && PREPARE.indexOf('rm -rf "$x.wm/$rel"') < PREPARE.indexOf('"$xns.overlay.opaque"'));
  });

  it('keeps its namespace setup to private /run and /var/lib/tnc-dock', () => {
    assert.match(host.ROOTLESS_SETUP, /mount -t tmpfs -o mode=755 tnc-run \/run/);
    assert.match(host.ROOTLESS_SETUP, /mount --bind "\$data\/lib" \/var\/lib\/tnc-dock/);
    assert.match(host.ROOTLESS_SETUP, /exec sleep 2147483647/);
  });

  it('is chosen for a normal user on Linux unless the system engine is there', () => {
    const { rootlessMode } = require('../src/dock/paths');
    if (process.platform !== 'linux') { assert.strictEqual(rootlessMode(), false); return; }
    const old = process.env.TNC_DOCK_ROOTLESS;
    try {
      process.env.TNC_DOCK_ROOTLESS = '1';
      assert.strictEqual(rootlessMode(), process.getuid() !== 0);
      process.env.TNC_DOCK_ROOTLESS = '0';
      assert.strictEqual(rootlessMode(), false);
    } finally {
      if (old === undefined) delete process.env.TNC_DOCK_ROOTLESS; else process.env.TNC_DOCK_ROOTLESS = old;
    }
  });

  it('writes a systemd user service in rootless mode', () => {
    const { systemdUnit } = require('../src/dock/setup/autostart');
    assert.match(systemdUnit({ node: '/n', main: '/m', env: {}, user: true }), /^WantedBy=default\.target$/m);
    assert.match(systemdUnit({ node: '/n', main: '/m', env: {} }), /^WantedBy=multi-user\.target$/m);
  });
});

describe('IPv6 and LAN networks', () => {
  const { Network } = require('../src/dock/runtime/network');
  const store = () => ({ listNetworks: () => [], findNetwork: () => null, insertNetwork: n => n, listContainers: () => [] });

  it('gives --ipv6 networks a /64 (derived, or the one asked for) and keeps others IPv4-only', () => {
    const net = new Network({ host: { kind: 'local' }, store: store() });
    const a = net.create({ Name: 'a', EnableIPv6: true });
    assert.match(a.subnet6, /^fd[0-9a-f]{2}:[0-9a-f]{4}:[0-9a-f]{4}:0::\/64$/);
    assert.strictEqual(a.gateway6, a.subnet6.replace('::/64', '::1'));
    const b = net.create({ Name: 'b', IPAM: { Config: [{ Subnet: 'fd00:abcd:0001:0002::/64' }] } });
    assert.strictEqual(b.subnet6, 'fd00:abcd:1:2::/64');
    assert.throws(() => net.create({ Name: 'c', IPAM: { Config: [{ Subnet: 'fd00::/48' }] } }), /only \/64/);
    assert.strictEqual(net.create({ Name: 'd' }).subnet6, undefined);
    assert.strictEqual(net._allocate6({ ...a, name: 'a' }, 'x'), a.subnet6.replace('::/64', '::2'));
  });

  it('makes macvlan/ipvlan networks from the LAN subnet, gateway and range, on native Linux only', () => {
    const net = new Network({ host: { kind: 'local' }, store: store() });
    const m = net.create({ Name: 'm', Driver: 'macvlan', Options: { parent: 'eth0' },
      IPAM: { Config: [{ Subnet: '192.168.5.0/24', Gateway: '192.168.5.1', IPRange: '192.168.5.192/27' }] } });
    assert.deepStrictEqual([m.driver, m.mode, m.poolStart, m.poolEnd, m.prefixLen, m.parent], ['macvlan', 'bridge', '192.168.5.192', '192.168.5.223', 24, 'eth0']);
    const i = net.create({ Name: 'i', Driver: 'ipvlan', Options: { ipvlan_mode: 'l3' }, IPAM: { Config: [{ Subnet: '10.0.0.0/16' }] } });
    assert.deepStrictEqual([i.mode, i.gateway, i.poolStart], ['l3', '10.0.0.1', '10.0.0.1']);
    assert.strictEqual(net._allocate({ ...i }, 'x'), '10.0.0.2', 'the gateway is never handed out');
    assert.throws(() => net.create({ Name: 'n', Driver: 'macvlan', Options: {} }), /needs the LAN's subnet/);
    assert.throws(() => net.create({ Name: 'r', Driver: 'macvlan', Options: {}, IPAM: { Config: [{ Subnet: '10.0.0.0/24', IPRange: '10.1.0.0/28' }] } }), /not inside/);
    assert.throws(() => net.create({ Name: 'q', Driver: 'macvlan', Options: { macvlan_mode: 'weird' }, IPAM: { Config: [{ Subnet: '10.0.0.0/24' }] } }), /invalid macvlan mode/);
    for (const kind of ['vm', 'wsl', 'rootless']) {
      assert.throws(() => new Network({ host: { kind }, store: store() }).create({ Name: 'x', Driver: 'macvlan', Options: {} }), /need dock on Linux as root/);
    }
    assert.throws(() => net.create({ Name: 'o', Driver: 'weave' }), /not supported; use bridge, macvlan, ipvlan or overlay/);
  });
});

describe('systemd and kind containers', () => {
  const { signalArg } = require('../src/dock/engine');
  const { buildSpec } = require('../src/dock/runtime/spec');
  const { Volumes } = require('../src/dock/runtime/volumes');

  it('sends real-time signals by number (systemd stops on SIGRTMIN+3)', () => {
    assert.strictEqual(signalArg('SIGRTMIN+3'), '37');
    assert.strictEqual(signalArg('rtmin'), '34');
    assert.strictEqual(signalArg('SIGRTMAX-1'), '63');
    assert.strictEqual(signalArg('SIGTERM'), 'TERM');
    assert.strictEqual(signalArg(9), '9');
  });

  it('gives privileged containers a writable /sys/fs/cgroup and others a read-only one', () => {
    const cg = privileged => buildSpec({ id: 'c1', rootfs: '/r', args: ['init'], env: [], cwd: '/', mounts: [], hostConfig: { Privileged: privileged } })
      .mounts.find(m => m.destination === '/sys/fs/cgroup');
    assert.ok(cg(true).options.includes('rw') && !cg(true).options.includes('ro'));
    assert.ok(cg(false).options.includes('ro'));
  });

  it('puts containers under the cgroup parent it is given', () => {
    const spec = buildSpec({ id: 'c1', rootfs: '/r', args: ['sh'], env: [], cwd: '/', mounts: [], hostConfig: {}, cgroupParent: '/user.slice/d/containers' });
    assert.strictEqual(spec.linux.cgroupsPath, '/user.slice/d/containers/c1');
  });

  it('makes no volume over /sys, /proc or /dev from an image VOLUME', () => {
    const dir = tmp();
    const vols = new Volumes({ store: { getVolume: () => null, insertVolume: v => v }, host: { kind: 'local', guestPath: p => p }, dir });
    const r = vols.resolve({}, { Volumes: { '/sys/fs/cgroup': {}, '/proc/x': {}, '/dev/shm': {}, '/data': {} } });
    assert.deepStrictEqual(r.ociMounts.map(m => m.destination), ['/data']);
    fs.rmSync(dir, { recursive: true, force: true });
  });
});

describe('stats on cgroup v1 hosts', { skip: process.platform === 'win32' }, () => {
  const { SAMPLE, parseSample } = require('../src/dock/runtime/stats');
  const { execFileSync } = require('child_process');

  it('reads the per-controller trees with the same keys as v2', () => {
    const root = tmp();
    const p = 'tnc-dock/abc';
    const put = (f, text) => { fs.mkdirSync(path.dirname(path.join(root, f)), { recursive: true }); fs.writeFileSync(path.join(root, f), text); };
    put(`cpu,cpuacct/${p}/cpuacct.usage`, '2500000000\n');
    put(`cpu,cpuacct/${p}/cpuacct.stat`, 'user 120\nsystem 30\n');
    put(`cpu,cpuacct/${p}/cpu.stat`, 'nr_periods 10\nnr_throttled 2\nthrottled_time 5000000\n');
    put(`memory/${p}/memory.usage_in_bytes`, '1048576\n');
    put(`memory/${p}/memory.limit_in_bytes`, '9223372036854771712\n');
    put(`memory/${p}/memory.stat`, 'cache 1\nrss 2\ntotal_cache 4096\ntotal_rss 8192\n');
    put(`pids/${p}/pids.current`, '3\n');
    put(`pids/${p}/pids.max`, 'max\n');
    put(`blkio/${p}/blkio.throttle.io_service_bytes`, '8:0 Read 100\n8:0 Write 50\n8:0 Total 150\nTotal 150\n');
    const script = SAMPLE.split('/sys/fs/cgroup').join(root);
    const s = parseSample(execFileSync('sh', ['-c', script, 'sh', `${root}/${p}`, '0'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }));
    assert.strictEqual(s.cpu_usage_usec, 2500000);
    assert.strictEqual(s.cpu_user_usec, 1200000);
    assert.strictEqual(s.cpu_throttled, 2);
    assert.strictEqual(s.memory_current, 1048576);
    assert.strictEqual(s.memory_max, 'max');
    assert.deepStrictEqual(s.memstat, { file: 4096, anon: 8192 });
    assert.strictEqual(s.pids_current, 3);
    assert.deepStrictEqual(s.io, [{ dev: '8:0', read: 100, write: 50 }]);
    fs.rmSync(root, { recursive: true, force: true });
  });
});
