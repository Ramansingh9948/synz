#!/usr/bin/env node
/**
 * tests/dock-e2e.js — End-to-end checks against a running dock daemon.
 *
 * Needs a real Linux runtime (Linux as root, or macOS with the MicroVM) and
 * network access to pull alpine:3.20, nginx:alpine and registry:2. Not part of `npm test`.
 *
 *   synz dock start && node tests/dock-e2e.js
 *
 * Each check uses the raw SYNZ Engine API exactly as existing clients do,
 * including the hijacked attach/exec streams.
 */

'use strict';

const fs   = require('fs');
const os   = require('os');
const net  = require('net');
const http = require('http');
const path = require('path');
const { dockPaths } = require('../src/dock/paths');
const { request } = require('../src/dock/client');
const { BUILD_FILE, HOST_ALIAS } = require('../src/dock/api/wire');
process.env.TNC_REQUIRE_LOGIN = process.env.TNC_REQUIRE_LOGIN || 'off';   // engine checks run without a SYNZ account

const SOCK = process.env.DOCK_SOCKET || dockPaths().socket;
const sleep = ms => new Promise(r => setTimeout(r, ms));
const results = [];

async function api(method, p, body, timeout = 120000) {
  const res = await request(SOCK, method, p, { body, timeout });
  if (res.status >= 400) throw new Error(`${method} ${p} → ${res.status} ${JSON.stringify(res.body)}`);
  return res;
}

// Splits an 8-byte-header multiplexed stream into { stdout, stderr }.
function demux(buf) {
  const out = { stdout: '', stderr: '' };
  while (buf.length >= 8) {
    const len = buf.readUInt32BE(4);
    const kind = buf[0] === 2 ? 'stderr' : 'stdout';
    out[kind] += buf.subarray(8, 8 + len).toString('utf8');
    buf = buf.subarray(8 + len);
  }
  return out;
}

// Raw hijack: sends an Upgrade request, resolves with the socket after "101".
function hijack(p, body) {
  return new Promise((resolve, reject) => {
    const payload = body ? JSON.stringify(body) : '';
    const s = net.createConnection(SOCK, () => {
      s.write(`POST ${p} HTTP/1.1\r\nHost: dock\r\nConnection: Upgrade\r\nUpgrade: tcp\r\n` +
              `Content-Type: application/json\r\nContent-Length: ${Buffer.byteLength(payload)}\r\n\r\n${payload}`);
    });
    let head = Buffer.alloc(0);
    const onData = chunk => {
      head = Buffer.concat([head, chunk]);
      const end = head.indexOf('\r\n\r\n');
      if (end === -1) return;
      s.removeListener('data', onData);
      const status = head.subarray(0, end).toString().split(' ')[1];
      if (status !== '101') return reject(new Error(`hijack ${p} → ${head.subarray(0, end)}`));
      resolve({ socket: s, rest: head.subarray(end + 4) });
    };
    s.on('data', onData);
    s.on('error', reject);
  });
}

function readAll(socket, rest) {
  return new Promise(resolve => {
    const chunks = [rest];
    socket.on('data', c => chunks.push(c));
    socket.on('end', () => resolve(Buffer.concat(chunks)));
    socket.on('close', () => resolve(Buffer.concat(chunks)));
  });
}

async function run(name, body, { start = true } = {}) {
  await request(SOCK, 'DELETE', `/containers/${name}?force=1&v=1`, { timeout: 30000 }).catch(() => {});
  const { body: c } = await api('POST', `/containers/create?name=${name}`, body);
  if (start) await api('POST', `/containers/${c.Id}/start`);
  return c.Id;
}

async function logs(id) {
  const res = await new Promise((resolve, reject) => {
    http.get({ socketPath: SOCK, path: `/containers/${id}/logs?stdout=1&stderr=1` }, r => {
      const chunks = [];
      r.on('data', c => chunks.push(c));
      r.on('end', () => resolve(Buffer.concat(chunks)));
    }).on('error', reject);
  });
  return demux(res);
}

async function check(name, fn) {
  const t = Date.now();
  try {
    await fn();
    results.push({ name, ok: true, ms: Date.now() - t });
    console.log(`  ✓ ${name} (${Date.now() - t} ms)`);
  } catch (err) {
    results.push({ name, ok: false, err: err.message });
    console.log(`  ✗ ${name}: ${err.message}`);
  }
}

function assert(cond, msg) { if (!cond) throw new Error(msg); }

(async () => {
  console.log(`dock e2e against ${SOCK}\n`);

  await check('pull alpine:3.20 and nginx:alpine', async () => {
    await api('POST', '/images/create?fromImage=alpine&tag=3.20');
    await api('POST', '/images/create?fromImage=nginx&tag=alpine');
    const { body } = await api('GET', '/images/json');
    assert(body.some(i => i.RepoTags.includes('nginx:alpine')), 'nginx:alpine not listed');
  });

  await check('logs keep stdout and stderr apart', async () => {
    const id = await run('e2e-logs', { Image: 'alpine:3.20', Cmd: ['sh', '-c', 'echo to-out; echo to-err >&2; exit 3'] });
    const { body: w } = await api('POST', `/containers/${id}/wait`);
    assert(w.StatusCode === 3, `exit code ${w.StatusCode}, expected 3`);
    const l = await logs(id);
    assert(l.stdout === 'to-out\n' && l.stderr === 'to-err\n', `logs ${JSON.stringify(l)}`);
    await api('DELETE', `/containers/${id}`);
  });

  await check('client "run --rm" flow: attach → start → wait(removed)', async () => {
    const { body: c } = await api('POST', '/containers/create', { Image: 'alpine:3.20', Cmd: ['echo', 'dock-ok'], AttachStdout: true, AttachStderr: true, HostConfig: { AutoRemove: true } });
    const { socket, rest } = await hijack(`/v1.43/containers/${c.Id}/attach?stream=1&stdout=1&stderr=1`);
    const output = readAll(socket, rest);
    const waited = api('POST', `/containers/${c.Id}/wait?condition=removed`);
    await api('POST', `/containers/${c.Id}/start`);
    const out = demux(await output);
    const { body: w } = await waited;
    assert(out.stdout === 'dock-ok\n', `attach got ${JSON.stringify(out)}`);
    assert(w.StatusCode === 0, `exit ${w.StatusCode}`);
    const gone = await request(SOCK, 'GET', `/containers/${c.Id}/json`);
    assert(gone.status === 404, 'container was not auto-removed');
  });

  await check('bridge network: own IP, DNS and internet via NAT', async () => {
    const id = await run('e2e-net', { Image: 'alpine:3.20', Cmd: ['sh', '-c', 'ip -4 addr show eth0 | grep inet; wget -q -O /dev/null http://dl-cdn.alpinelinux.org/alpine/ && echo NET_OK'] });
    await api('POST', `/containers/${id}/wait`);
    const l = await logs(id);
    assert(/inet 172\.28\.(1[2-9]\d|2[0-5]\d)\.\d+\/16/.test(l.stdout), `no bridge IP: ${l.stdout} ${l.stderr}`);
    assert(l.stdout.includes('NET_OK'), `no internet: ${l.stdout} ${l.stderr}`);
    await api('DELETE', `/containers/${id}`);
  });

  await check('published port: nginx on localhost:18080', async () => {
    const id = await run('e2e-web', { Image: 'nginx:alpine', HostConfig: { PortBindings: { '80/tcp': [{ HostPort: '18080' }] } } });
    let body = '';
    for (let i = 0; i < 40 && !body.includes('nginx'); i++) {
      body = await new Promise(resolve => {
        http.get('http://127.0.0.1:18080/', r => { let d = ''; r.on('data', c => d += c); r.on('end', () => resolve(d)); })
          .on('error', () => resolve(''));
      });
      if (!body.includes('nginx')) await sleep(250);
    }
    assert(body.includes('Welcome to nginx'), 'nginx page not served on :18080');
    const { body: info } = await api('GET', `/containers/${id}/json`);
    assert(info.NetworkSettings.Ports['80/tcp'][0].HostPort === '18080', 'Ports not reported');
  });

  await check('exec: output, exit code and user', async () => {
    const { body: e } = await api('POST', '/containers/e2e-web/exec', { Cmd: ['sh', '-c', 'id -un; exit 4'], User: 'nobody', AttachStdout: true, AttachStderr: true });
    const { socket, rest } = await hijack(`/exec/${e.Id}/start`, { Detach: false, Tty: false });
    const out = demux(await readAll(socket, rest));
    assert(out.stdout === 'nobody\n', `exec got ${JSON.stringify(out)}`);
    await sleep(100);
    const { body: info } = await api('GET', `/exec/${e.Id}/json`);
    assert(info.ExitCode === 4 && info.Running === false, `exec inspect ${JSON.stringify(info)}`);
  });

  await check('exec with stdin (-i)', async () => {
    const { body: e } = await api('POST', '/containers/e2e-web/exec', { Cmd: ['cat'], AttachStdin: true, AttachStdout: true });
    const { socket, rest } = await hijack(`/exec/${e.Id}/start`, { Detach: false, Tty: false });
    const output = readAll(socket, rest);
    socket.end('piped-through-stdin');
    const out = demux(await output);
    assert(out.stdout === 'piped-through-stdin', `got ${JSON.stringify(out)}`);
  });

  await check('named volume persists across containers', async () => {
    await request(SOCK, 'DELETE', '/volumes/e2e-data?force=1').catch(() => {});
    const a = await run('e2e-vol-a', { Image: 'alpine:3.20', Cmd: ['sh', '-c', 'echo persisted > /data/f'], HostConfig: { Binds: ['e2e-data:/data'] } });
    await api('POST', `/containers/${a}/wait`);
    const b = await run('e2e-vol-b', { Image: 'alpine:3.20', Cmd: ['cat', '/data/f'], HostConfig: { Binds: ['e2e-data:/data:ro'] } });
    await api('POST', `/containers/${b}/wait`);
    const l = await logs(b);
    assert(l.stdout === 'persisted\n', `read ${JSON.stringify(l)}`);
    const inUse = await request(SOCK, 'DELETE', '/volumes/e2e-data');
    assert(inUse.status === 409, `in-use volume delete gave ${inUse.status}`);
    await api('DELETE', `/containers/${a}`);
    await api('DELETE', `/containers/${b}`);
    await api('DELETE', '/volumes/e2e-data');
  });

  await check('bind mount writes land on the host', async () => {
    const dir = fs.mkdtempSync(path.join(os.homedir(), '.synz', 'dock', 'e2e-bind-'));
    const id = await run('e2e-bind', { Image: 'alpine:3.20', Cmd: ['sh', '-c', 'echo from-container > /mnt/out.txt'], HostConfig: { Binds: [`${dir}:/mnt`] } });
    await api('POST', `/containers/${id}/wait`);
    const got = fs.readFileSync(path.join(dir, 'out.txt'), 'utf8');
    fs.rmSync(dir, { recursive: true, force: true });
    assert(got === 'from-container\n', `host file: ${JSON.stringify(got)}`);
    await api('DELETE', `/containers/${id}`);
  });

  await check('stop: SIGTERM, then SIGKILL after timeout', async () => {
    const id = await run('e2e-stop', { Image: 'alpine:3.20', Cmd: ['sleep', '1000'] });
    const t = Date.now();
    await api('POST', `/containers/${id}/stop?t=1`);
    const { body: info } = await api('GET', `/containers/${id}/json`);
    assert(info.State.Status === 'exited', `state ${info.State.Status}`);
    assert(info.State.ExitCode === 137, `exit ${info.State.ExitCode} (sleep as PID 1 ignores SIGTERM, so 137 is expected)`);
    assert(Date.now() - t < 6000, 'stop took too long');
    await api('DELETE', `/containers/${id}`);
  });

  await check('bad command fails the start like an OCI create error', async () => {
    const id = await run('e2e-bad', { Image: 'alpine:3.20', Cmd: ['/no/such/binary'] }, { start: false });
    const res = await request(SOCK, 'POST', `/containers/${id}/start`);
    assert(res.status === 400 && /OCI runtime create failed/.test(res.body.message), `start gave ${res.status} ${JSON.stringify(res.body)}`);
    await api('DELETE', `/containers/${id}?force=1`);
  });

  await check('restart policy on-failure restarts a crashing container', async () => {
    const id = await run('e2e-restart', { Image: 'alpine:3.20', Cmd: ['sh', '-c', 'exit 1'], HostConfig: { RestartPolicy: { Name: 'on-failure', MaximumRetryCount: 2 } } });
    let info;
    for (let i = 0; i < 40; i++) {
      await sleep(250);
      ({ body: info } = await api('GET', `/containers/${id}/json`));
      if (info.RestartCount >= 2 && info.State.Status === 'exited') break;
    }
    assert(info.RestartCount === 2, `RestartCount ${info.RestartCount}`);
    await api('DELETE', `/containers/${id}?force=1`);
  });

  await check('registry round trip: registry:2 in dock, build → push → rmi → pull → run', async () => {
    const { spawnSync } = require('child_process');
    const cli = (args, input) => {
      const r = spawnSync(process.execPath, [path.join(__dirname, '..', 'bin', 'synz.js'), ...args],
        { encoding: 'utf8', input, timeout: 300000 });
      if (r.status !== 0) throw new Error(`synz ${args.join(' ')} → exit ${r.status}: ${(r.stderr || r.stdout).trim().split('\n').slice(-3).join(' | ')}`);
      return r.stdout + r.stderr;
    };
    const REG = 'localhost:15000';   // 5000 is taken by AirPlay on macOS
    const IMG = `${REG}/e2e/app:1`;
    await request(SOCK, 'DELETE', '/containers/e2e-registry?force=1&v=1', { timeout: 30000 }).catch(() => {});
    await api('POST', '/images/create?fromImage=registry&tag=2', null, 300000);
    await run('e2e-registry', { Image: 'registry:2', HostConfig: { PortBindings: { '5000/tcp': [{ HostPort: '15000' }] } } });
    let up = false;
    for (let i = 0; i < 80 && !up; i++) {
      up = await new Promise(resolve => http.get('http://127.0.0.1:15000/v2/', r => { r.resume(); resolve(r.statusCode === 200); }).on('error', () => resolve(false)));
      if (!up) await sleep(250);
    }
    assert(up, 'registry:2 did not answer on :15000');

    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dock-e2e-push-'));
    const stamp = `pushed-${Date.now()}`;
    fs.writeFileSync(path.join(dir, BUILD_FILE), `FROM alpine:3.20\nRUN echo ${stamp} > /stamp\nCMD ["cat", "/stamp"]\n`);
    cli(['build', '-q', '-t', IMG, dir]);
    fs.rmSync(dir, { recursive: true, force: true });

    // registry:2 has no auth: login is still accepted (as with any open registry), and stored
    cli(['login', '-u', 'e2e', '--password-stdin', REG], 'e2e-pass\n');
    const pushed = cli(['push', IMG]);
    assert(/Pushed/.test(pushed) && /1: digest: sha256:[0-9a-f]{64}/.test(pushed), `push output: ${pushed}`);
    const again = cli(['push', IMG]);
    assert(/Layer already exists/.test(again), `second push should skip layers: ${again}`);

    cli(['rmi', IMG]);
    const gone = await request(SOCK, 'GET', `/images/${IMG}/json`);
    assert(gone.status === 404, 'image still present after rmi');
    cli(['pull', IMG]);
    const out = cli(['run', '--rm', IMG]);
    assert(out.includes(stamp), `pulled image printed ${JSON.stringify(out)}`);

    cli(['logout', REG]);
    await api('DELETE', '/containers/e2e-registry?force=1&v=1');
    await request(SOCK, 'DELETE', `/images/${IMG}?force=1`).catch(() => {});
  });

  await check('workspace: key-only ssh as tnc with no capabilities, project shared, VM survives early hang-ups', async () => {
    const { spawnSync } = require('child_process');
    const CLI = [process.execPath, path.join(__dirname, '..', 'bin', 'synz.js')];
    const cli = args => {
      const r = spawnSync(CLI[0], [CLI[1], ...args], { encoding: 'utf8', timeout: 600000 });
      if (r.status !== 0) throw new Error(`synz ${args.join(' ')} → exit ${r.status}: ${(r.stderr || r.stdout).trim().split('\n').slice(-3).join(' | ')}`);
      return r.stdout + r.stderr;
    };
    const proj = fs.mkdtempSync(path.join(os.homedir(), '.synz', 'dock', 'e2e-ws-'));
    fs.writeFileSync(path.join(proj, 'hello.txt'), 'from-host\n');
    const name = 'e2e-ws';
    const sshCfg = path.join(require('../src/dock/paths').dockPaths().home, 'workspaces', 'ssh_config');
    const ssh = (cmd, extra = []) => spawnSync('ssh', ['-F', sshCfg, '-o', 'BatchMode=yes', '-o', 'ConnectTimeout=10', ...extra, `tnc-${name}`, cmd], { encoding: 'utf8', timeout: 60000 });
    try {
      cli(['workspace', 'rm', '-v', name]);
    } catch (_) {}
    try {
      cli(['workspace', 'up', '--name', name, '--agents', 'none', '--no-ssh-config', '-q', proj]);
      const r = ssh('id -un; grep -E "^Cap(Eff|Bnd|Prm)|NoNewPrivs" /proc/self/status; cat /work/hello.txt; echo from-ws > /work/back.txt');
      assert(r.status === 0, `ssh failed: ${r.stderr}`);
      assert(/^tnc$/m.test(r.stdout), `user: ${r.stdout}`);
      for (const k of ['CapEff', 'CapBnd', 'CapPrm']) assert(new RegExp(`^${k}:\\s+0+$`, 'm').test(r.stdout), `${k} not zero: ${r.stdout}`);
      assert(/^NoNewPrivs:\s+1$/m.test(r.stdout), 'no-new-privileges not set');
      assert(r.stdout.includes('from-host'), 'project folder not visible at /work');
      assert(fs.readFileSync(path.join(proj, 'back.txt'), 'utf8') === 'from-ws\n', 'write from the workspace did not reach the host');
      const root = ssh('true', ['-l', 'root']);
      assert(root.status !== 0, 'root login must be refused');
      const { body: info } = await api('GET', `/containers/tnc-ws-${name}/json`);
      assert(info.HostConfig.PortBindings['2222/tcp'][0].HostIp === '127.0.0.1', 'ssh must be published on loopback only');

      // clients that hang up before reading the ssh banner must not take the VM down
      const port = parseInt(info.HostConfig.PortBindings['2222/tcp'][0].HostPort, 10);
      cli(['restart', `tnc-ws-${name}`]);
      for (let i = 0; i < 15; i++) {
        await new Promise(resolve => { const s = net.connect(port, '127.0.0.1', () => s.destroy()); s.on('close', resolve); s.on('error', resolve); });
        await sleep(150);
      }
      await sleep(3000);
      const { body: after } = await api('GET', `/containers/tnc-ws-${name}/json`);
      assert(after.State.Running && after.RestartCount === info.RestartCount, `workspace restarted (${info.RestartCount} → ${after.RestartCount}): the VM went down`);
      const again = ssh('true');
      assert(again.status === 0, `ssh after early hang-ups: ${again.stderr.trim()}`);
    } finally {
      try { cli(['workspace', 'rm', '-v', name]); } catch (_) {}
      fs.rmSync(proj, { recursive: true, force: true });
    }
  });

  await check('workspace --compose: reaches compose services by name, keeps the choice, stays capability-free', async () => {
    const { spawnSync } = require('child_process');
    const CLI = [process.execPath, path.join(__dirname, '..', 'bin', 'synz.js')];
    const cli = (args, opts = {}) => {
      const r = spawnSync(CLI[0], [CLI[1], ...args], { encoding: 'utf8', timeout: 600000, ...opts });
      if (r.status !== 0) throw new Error(`synz ${args.join(' ')} → exit ${r.status}: ${(r.stderr || r.stdout).trim().split('\n').slice(-3).join(' | ')}`);
      return r.stdout + r.stderr;
    };
    const proj = fs.mkdtempSync(path.join(os.homedir(), '.synz', 'dock', 'e2e-wsnet-'));
    const file = path.join(proj, 'compose.yaml');
    fs.writeFileSync(file, 'name: e2ewsnet\nservices:\n  db:\n    image: nginx:alpine\n');
    const name = 'e2e-wsnet';
    const inside = cmd => cli(['workspace', 'exec', name, 'sh', '-c', cmd], { input: '' });
    const nets = async () => Object.keys((await api('GET', `/containers/tnc-ws-${name}/json`)).body.NetworkSettings.Networks);
    try { cli(['workspace', 'rm', '-v', name]); } catch (_) {}
    try {
      // workspace first (it creates e2ewsnet_default), compose second: order must not matter
      cli(['workspace', 'up', '--name', name, '--agents', 'none', '--no-ssh-config', '-q', '--compose', proj]);
      assert((await nets()).includes('e2ewsnet_default'), `not on e2ewsnet_default: ${await nets()}`);
      cli(['compose', '-f', file, 'up', '-d']);
      let page = '';
      for (let i = 0; i < 20 && !/nginx/i.test(page); i++) {
        try { page = inside('wget -qO- http://db/'); } catch (_) { await sleep(500); }
      }
      assert(/nginx/i.test(page), `http://db/ from the workspace: ${page.slice(0, 200)}`);
      const status = inside('id -un; grep -E "^Cap(Eff|Bnd|Prm)" /proc/self/status');
      assert(/^tnc$/m.test(status), `exec user: ${status}`);
      for (const k of ['CapEff', 'CapBnd', 'CapPrm']) assert(new RegExp(`^${k}:\\s+0+$`, 'm').test(status), `${k} not zero: ${status}`);
      const { body: info } = await api('GET', `/containers/tnc-ws-${name}/json`);
      assert(!info.HostConfig.Binds.some(b => /\.sock/.test(b)), 'no engine socket may be mounted in the workspace');
      assert(/e2ewsnet_default/.test(cli(['workspace', 'ls'])), 'workspace ls does not show the network');

      // up again with no flags keeps it; --no-compose leaves it
      cli(['workspace', 'up', '--name', name, '--agents', 'none', '--no-ssh-config', '-q', proj]);
      assert((await nets()).includes('e2ewsnet_default'), 'up again dropped the compose network');
      cli(['workspace', 'up', '--name', name, '--agents', 'none', '--no-ssh-config', '-q', '--no-compose', proj]);
      assert(!(await nets()).includes('e2ewsnet_default'), 'still on e2ewsnet_default after --no-compose');
      let resolved = true;
      try { inside('getent hosts db'); } catch (_) { resolved = false; }
      assert(!resolved, 'db still resolves in the workspace after --no-compose');
    } finally {
      try { cli(['workspace', 'rm', '-v', name]); } catch (_) {}
      try { cli(['compose', '-f', file, 'down', '-v']); } catch (_) {}
      fs.rmSync(proj, { recursive: true, force: true });
    }
  });

  await check('udp port: datagrams relayed both ways (-p 15353:5353/udp)', async () => {
    const dgram = require('dgram');
    const id = await run('e2e-udp', {
      Image: 'alpine:3.20', Cmd: ['nc', '-lu', '-p', '5353', '-e', 'cat'],
      ExposedPorts: { '5353/udp': {} }, HostConfig: { PortBindings: { '5353/udp': [{ HostIp: '127.0.0.1', HostPort: '15353' }] } },
    });
    try {
      let reply = null;
      for (let i = 0; i < 10 && !reply; i++) {
        const sock = dgram.createSocket('udp4');
        reply = await new Promise(resolve => {
          sock.once('message', m => resolve(m.toString()));
          sock.send('udp-e2e\n', 15353, '127.0.0.1');
          setTimeout(() => resolve(null), 700);
        });
        sock.close();
      }
      assert(reply === 'udp-e2e\n', `no echo over udp (got ${JSON.stringify(reply)})`);
    } finally {
      await api('DELETE', `/containers/${id}?force=1`);
    }
  });

  await check('cp: symlinks resolve inside the container, never on the Linux host', async () => {
    const { spawnSync } = require('child_process');
    const CLI = [process.execPath, path.join(__dirname, '..', 'bin', 'synz.js')];
    const cli = args => spawnSync(CLI[0], [CLI[1], ...args], { encoding: 'utf8', timeout: 120000 });
    const id = await run('e2e-cp', { Image: 'alpine:3.20', Cmd: ['sh', '-c', 'ln -s /etc /tmp/etc-link; ln -s /var/lib/tnc-dock /tmp/host-link; sleep 300'] });
    const dir = fs.mkdtempSync(path.join(os.homedir(), '.synz', 'dock', 'e2e-cp-'));
    try {
      await sleep(300);
      fs.writeFileSync(path.join(dir, 'marker'), 'inside');
      let r = cli(['cp', path.join(dir, 'marker'), 'e2e-cp:/tmp/etc-link/']);
      assert(r.status === 0, `cp into a symlinked folder: ${r.stderr}`);
      r = cli(['exec', 'e2e-cp', 'cat', '/etc/marker']);
      assert(r.stdout === 'inside', `marker not in the container's /etc: ${r.stdout}${r.stderr}`);
      // the Linux host's /var/lib/tnc-dock exists, the container's does not: the link must not reach it
      r = cli(['cp', 'e2e-cp:/tmp/host-link/layers', path.join(dir, 'out')]);
      assert(r.status !== 0 && !fs.existsSync(path.join(dir, 'out')), 'cp followed a symlink out of the container');
      r = cli(['cp', path.join(dir, 'marker'), 'e2e-cp:/tmp/host-link/']);
      const host = await api('GET', `/containers/${id}/archive?path=/tmp/host-link`, null).catch(() => null);
      assert(host !== null, 'the link itself must still be readable');
    } finally {
      await api('DELETE', `/containers/${id}?force=1`);
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  await check('the host alias reaches a server on this machine\'s 127.0.0.1', async () => {
    const server = http.createServer((req, res) => res.end('from-the-host'));
    await new Promise(r => server.listen(18997, '127.0.0.1', r));
    try {
      const id = await run('e2e-hostgw', { Image: 'alpine:3.20', Cmd: ['wget', '-qO-', '-T', '5', `http://${HOST_ALIAS}:18997/`] });
      const { body } = await api('POST', `/containers/${id}/wait`);
      const out = (await logs(id)).stdout;
      await api('DELETE', `/containers/${id}?force=1`);
      assert(/from-the-host/.test(out), `exit ${body.StatusCode}: ${out}`);
    } finally {
      server.close();
    }
  });

  await check('hot reload: an edit on this machine raises inotify in the container', async () => {
    // a project folder outside dock's home (dock never watches its own home)
    const dir = fs.mkdtempSync(path.join(os.homedir(), '.tnc', 'e2e-watch-'));
    fs.writeFileSync(path.join(dir, 'app.js'), 'v1');
    const id = await run('e2e-watch', { Image: 'alpine:3.20', Cmd: ['inotifyd', '-', '/w:cwmdye'], HostConfig: { Binds: [`${dir}:/w`] } });
    try {
      await sleep(800);
      fs.writeFileSync(path.join(dir, 'app.js'), 'v2');
      let out = '';
      for (let i = 0; i < 30 && !/app\.js/.test(out); i++) { await sleep(100); out = (await logs(id)).stdout; }
      assert(/app\.js/.test(out), `no inotify event in the container: ${JSON.stringify(out)}`);
    } finally {
      await api('DELETE', `/containers/${id}?force=1`);
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  await check('bind mounts from the temp folder (outside $HOME)', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'e2e-tmpbind-'));
    fs.writeFileSync(path.join(dir, 'f'), 'tmp-ok');
    try {
      const id = await run('e2e-tmpbind', { Image: 'alpine:3.20', Cmd: ['cat', '/d/f'], HostConfig: { Binds: [`${dir}:/d`] } });
      await api('POST', `/containers/${id}/wait`);
      const out = (await logs(id)).stdout;
      await api('DELETE', `/containers/${id}?force=1`);
      assert(out === 'tmp-ok', `read ${JSON.stringify(out)}`);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  const failed = results.filter(r => !r.ok);
  console.log(`\n${results.length - failed.length}/${results.length} checks passed`);
  console.log('note: container e2e-web (nginx on :18080) is left running for the daemon-restart check');
  process.exit(failed.length ? 1 : 0);
})();
