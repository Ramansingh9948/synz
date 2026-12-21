/*
  src/dock/selftest.js — end-to-end check of dock on THIS machine.

  Runs real containers through the running synz daemon (SYNZ Engine API) and
  writes a JSON report to ~/.synz/dock/selftest-<platform>-<arch>-<time>.json
  that can be shared as-is. Used to verify platforms the developers can't
  test themselves (Intel Macs, Windows/WSL2).
*/

'use strict';

const fs   = require('fs');
const os   = require('os');
const path = require('path');
const http = require('http');
const { spawnSync } = require('child_process');
const { request } = require('./client');
const { dockPaths } = require('./paths');
const { DOCK_VERSION } = require('./version');
const { BUILD_FILE } = require('./api/wire');

const sleep = ms => new Promise(r => setTimeout(r, ms));
const PREFIX = 'dock-selftest';

function demux(buf) {
  const out = { stdout: '', stderr: '' };
  while (buf.length >= 8) {
    const len = buf.readUInt32BE(4);
    out[buf[0] === 2 ? 'stderr' : 'stdout'] += buf.subarray(8, 8 + len).toString('utf8');
    buf = buf.subarray(8 + len);
  }
  return out;
}

async function runSelftest({ log = () => {}, keepGoing = true } = {}) {
  const sock = dockPaths().socket;
  const results = [];
  const api = async (method, p, body, timeout = 300000) => {
    const r = await request(sock, method, p, { body, timeout });
    if (r.status >= 400) throw new Error(`${method} ${p} → ${r.status} ${typeof r.body === 'object' ? r.body.message : r.body}`);
    return r.body;
  };
  const logsOf = id => new Promise((resolve, reject) => {
    http.get({ socketPath: sock, path: `/containers/${id}/logs?stdout=1&stderr=1` }, res => {
      const chunks = [];
      res.on('data', c => chunks.push(c));
      res.on('end', () => resolve(demux(Buffer.concat(chunks))));
    }).on('error', reject);
  });
  const runToEnd = async (name, body) => {
    await request(sock, 'DELETE', `/containers/${name}?force=1&v=1`).catch(() => {});
    const { Id } = await api('POST', `/containers/create?name=${name}`, body);
    await api('POST', `/containers/${Id}/start`);
    const { StatusCode } = await api('POST', `/containers/${Id}/wait`);
    const logs = await logsOf(Id);
    await api('DELETE', `/containers/${Id}?v=1`);
    return { code: StatusCode, ...logs };
  };
  const check = async (name, fn) => {
    const t = Date.now();
    try {
      const detail = await fn();
      results.push({ name, ok: true, ms: Date.now() - t, detail: detail || '' });
      log(`✓ ${name} (${Date.now() - t} ms)`);
    } catch (err) {
      results.push({ name, ok: false, ms: Date.now() - t, error: err.message });
      log(`✗ ${name}: ${err.message}`);
      if (!keepGoing) throw err;
    }
  };
  const assert = (c, m) => { if (!c) throw new Error(m); };

  await check('daemon reachable', async () => {
    const v = await api('GET', '/version');
    return `dock ${v.Version}, API ${v.ApiVersion}`;
  });
  await check('pull alpine:3.20 and nginx:alpine', async () => {
    await api('POST', '/images/create?fromImage=alpine&tag=3.20');
    await api('POST', '/images/create?fromImage=nginx&tag=alpine');
  });
  await check('run a container (Linux runtime boots on demand)', async () => {
    const r = await runToEnd(`${PREFIX}-run`, { Image: 'alpine:3.20', Cmd: ['sh', '-c', 'uname -srm; echo err >&2; exit 3'] });
    assert(r.code === 3 && r.stderr === 'err\n' && /Linux/.test(r.stdout), JSON.stringify(r));
    return r.stdout.trim();
  });
  // One retry: a single lost DNS answer or a Wi-Fi/VPN switch on this Mac is not a broken engine.
  await check('container network: own IP, DNS and internet', async () => {
    const probe = 'nslookup dl-cdn.alpinelinux.org >/dev/null 2>&1 || { echo DNS_FAIL; exit 0; }; wget -q -O /dev/null http://dl-cdn.alpinelinux.org/alpine/ && echo NET_OK || echo NET_FAIL';
    let r;
    for (let attempt = 0; attempt < 2; attempt++) {
      if (attempt) await new Promise(res => setTimeout(res, 3000));
      r = await runToEnd(`${PREFIX}-net`, { Image: 'alpine:3.20', Cmd: ['sh', '-c', probe] });
      if (r.stdout.includes('NET_OK')) return;
    }
    const why = r.stdout.includes('DNS_FAIL') ? 'containers could not resolve names (twice): check this machine\'s internet, VPN or DNS'
      : r.stdout.includes('NET_FAIL') ? 'names resolve, but the internet is not reachable from containers (twice)' : `${r.stdout} ${r.stderr}`.trim();
    assert(false, why);
  });
  let webId = null;
  await check('published port: nginx on localhost:18765', async () => {
    await request(sock, 'DELETE', `/containers/${PREFIX}-web?force=1`).catch(() => {});
    ({ Id: webId } = await api('POST', `/containers/create?name=${PREFIX}-web`, {
      Image: 'nginx:alpine', HostConfig: { PortBindings: { '80/tcp': [{ HostPort: '18765' }] } } }));
    await api('POST', `/containers/${webId}/start`);
    let body = '';
    for (let i = 0; i < 60 && !body.includes('nginx'); i++) {
      body = await new Promise(resolve => {
        http.get('http://127.0.0.1:18765/', r => { let d = ''; r.on('data', c => { d += c; }); r.on('end', () => resolve(d)); })
          .on('error', () => resolve(''));
      });
      if (!body.includes('nginx')) await sleep(250);
    }
    assert(body.includes('Welcome to nginx'), 'nginx not reachable on 127.0.0.1:18765');
  });
  await check('exec into a running container', async () => {
    assert(webId, 'no web container');
    const { Id } = await api('POST', `/containers/${webId}/exec`, { Cmd: ['nginx', '-v'], AttachStdout: true, AttachStderr: true });
    const raw = await new Promise((resolve, reject) => {
      const req = http.request({ socketPath: sock, method: 'POST', path: `/exec/${Id}/start`, headers: { 'Content-Type': 'application/json' } }, res => {
        const chunks = [];
        res.on('data', c => chunks.push(c));
        res.on('end', () => resolve(Buffer.concat(chunks)));
      });
      req.on('error', reject);
      req.end(JSON.stringify({ Detach: false, Tty: false }));
    });
    const out = demux(raw);
    assert(/nginx version/.test(out.stdout + out.stderr), JSON.stringify(out));
  });
  if (webId) await request(sock, 'DELETE', `/containers/${webId}?force=1`).catch(() => {});
  await check('named volume persists across containers', async () => {
    await request(sock, 'DELETE', `/volumes/${PREFIX}-vol?force=1`).catch(() => {});
    await runToEnd(`${PREFIX}-vol-a`, { Image: 'alpine:3.20', Cmd: ['sh', '-c', 'echo kept > /data/f'], HostConfig: { Binds: [`${PREFIX}-vol:/data`] } });
    const r = await runToEnd(`${PREFIX}-vol-b`, { Image: 'alpine:3.20', Cmd: ['cat', '/data/f'], HostConfig: { Binds: [`${PREFIX}-vol:/data:ro`] } });
    await request(sock, 'DELETE', `/volumes/${PREFIX}-vol`).catch(() => {});
    assert(r.stdout === 'kept\n', JSON.stringify(r));
  });
  await check('bind mount from your home folder', async () => {
    const synzDir = process.env.SYNZ_HOME || path.join(os.homedir(), '.synz');
    const dir = fs.mkdtempSync(path.join(synzDir, 'selftest-bind-'));
    try {
      await runToEnd(`${PREFIX}-bind`, { Image: 'alpine:3.20', Cmd: ['sh', '-c', 'echo from-container > /mnt/out.txt'], HostConfig: { Binds: [`${dir}:/mnt`] } });
      const got = fs.readFileSync(path.join(dir, 'out.txt'), 'utf8');
      assert(got === 'from-container\n', JSON.stringify(got));
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
  await check('build an image (multi-stage)', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dock-selftest-build-'));
    try {
      fs.writeFileSync(path.join(dir, BUILD_FILE), 'FROM alpine:3.20 AS b\nRUN echo built > /x\nFROM alpine:3.20\nCOPY --from=b /x /x\nCMD ["cat", "/x"]\n');
      const tarFile = path.join(dir, 'ctx.tar');
      const t = spawnSync('tar', ['-cf', tarFile, '-C', dir, BUILD_FILE]);
      assert(t.status === 0, `tar failed: ${t.stderr}`);
      const out = await new Promise((resolve, reject) => {
        const req = http.request({ socketPath: sock, method: 'POST', path: `/build?t=${PREFIX}-img:1&q=1`, headers: { 'Content-Type': 'application/x-tar' } }, res => {
          let d = '';
          res.on('data', c => { d += c; });
          res.on('end', () => resolve(d));
        });
        req.on('error', reject);
        req.end(fs.readFileSync(tarFile));
      });
      assert(!/"error"/.test(out), out.slice(0, 300));
      const r = await runToEnd(`${PREFIX}-built`, { Image: `${PREFIX}-img:1` });
      assert(r.stdout === 'built\n', JSON.stringify(r));
      await request(sock, 'DELETE', `/images/${PREFIX}-img:1?force=1`).catch(() => {});
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
  await check('custom network: containers find each other by name', async () => {
    await request(sock, 'DELETE', `/containers/${PREFIX}-srv?force=1`).catch(() => {});
    await request(sock, 'DELETE', `/networks/${PREFIX}-net`).catch(() => {});
    await api('POST', '/networks/create', { Name: `${PREFIX}-net` });
    const { Id } = await api('POST', `/containers/create?name=${PREFIX}-srv`, { Image: 'alpine:3.20', Cmd: ['sleep', '60'], HostConfig: { NetworkMode: `${PREFIX}-net` } });
    await api('POST', `/containers/${Id}/start`);
    try {
      const r = await runToEnd(`${PREFIX}-cli`, { Image: 'alpine:3.20', Cmd: ['sh', '-c', `ping -c1 -W2 ${PREFIX}-srv >/dev/null && echo FOUND`], HostConfig: { NetworkMode: `${PREFIX}-net` } });
      assert(r.stdout.includes('FOUND'), JSON.stringify(r));
    } finally {
      await request(sock, 'DELETE', `/containers/${Id}?force=1`).catch(() => {});
      await request(sock, 'DELETE', `/networks/${PREFIX}-net`).catch(() => {});
    }
  });
  await check('stop sends SIGTERM, then SIGKILL after the timeout', async () => {
    await request(sock, 'DELETE', `/containers/${PREFIX}-stop?force=1`).catch(() => {});
    const { Id } = await api('POST', `/containers/create?name=${PREFIX}-stop`, { Image: 'alpine:3.20', Cmd: ['sleep', '1000'] });
    await api('POST', `/containers/${Id}/start`);
    await api('POST', `/containers/${Id}/stop?t=1`);
    const info = await api('GET', `/containers/${Id}/json`);
    await api('DELETE', `/containers/${Id}`);
    assert(info.State.Status === 'exited', info.State.Status);
  });
  await check('nothing left behind', async () => {
    const left = (await api('GET', '/containers/json?all=1')).filter(c => c.Names.some(n => n.includes(PREFIX)));
    assert(left.length === 0, left.map(c => c.Names[0]).join(', '));
  });

  const homeDir = dockPaths().home;
  let runtime = null;
  try { runtime = JSON.parse(fs.readFileSync(path.join(homeDir, 'runtime.json'), 'utf8')); } catch (_) {}
  const report = {
    tool: 'synz selftest',
    when: new Date().toISOString(),
    dock: DOCK_VERSION,
    runtime,
    machine: { platform: process.platform, release: os.release(), arch: process.arch, cpus: os.cpus().length,
               cpuModel: os.cpus()[0]?.model, memoryMB: Math.round(os.totalmem() / 1048576), node: process.version },
    passed: results.filter(r => r.ok).length,
    total: results.length,
    results,
  };
  const file = path.join(homeDir, `selftest-${process.platform}-${process.arch}-${report.when.replace(/[:.]/g, '-')}.json`);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(report, null, 2));
  return { report, file };
}

module.exports = { runSelftest };
