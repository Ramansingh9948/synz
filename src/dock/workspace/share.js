/*
  src/dock/workspace/share.js — let a teammate open your workspace in their own
  VS Code (or Cursor, Antigravity): `synz workspace share` / `join`.

  Host:   synz workspace share [NAME] [--room ROOM] [--yes] [--no-lan]
          starts a guest container, prints a join code, asks before letting
          each person in; Ctrl-C removes the guest container and its home.
  Guest:  synz workspace join CODE [--app vscode|cursor|antigravity] [--no-open]
          adds the host "tnc-join-<share>" to ~/.ssh/config and opens the editor.

  The guest container (tnc-ws-<name>-guest) is the workspace's image with the
  same folders and compose networks, but its own home volume, its own sshd and
  host key, and only guest keys. So a guest edits the same files and reaches the
  same services, but never sees your home: no Claude / Codex logins, no shell
  history, no editor state. It cannot reach this machine (tnc.host-access=none:
  not host.tnc.internal, not the Mac behind the VM) nor your other containers on
  the default network (it gets a network of its own). It runs with the
  workspace's limits and is removed with the share.

  What travels:
    The editor speaks SSH to the guest container's sshd, end to end. The bytes
    go straight over the local network when both machines are on a private one
    (the host listens only on its private addresses, only while sharing),
    otherwise through the SYNZ platform, which relays them on the
    signed-in /synz socket (workspace:open / data / close).

  The code is <share>-<secret>-<fingerprint>, passed person to person:
    share        routes the join on the platform
    secret       never sent anywhere: the guest proves it with
                 HMAC-SHA256(secret, its public key), which the platform cannot
                 forge for a key of its own nor reuse without the guest's private key
    fingerprint  of the guest container's host key: the guest checks the key in
                 the reply against it, so nobody in between can pose as the workspace
  The platform also checks that both are signed in (and in the room, with --room).
*/

'use strict';

const fs = require('fs');
const os = require('os');
const net = require('net');
const path = require('path');
const crypto = require('crypto');
const { spawnSync } = require('child_process');

const ws = require('./workspace');
const { execIn } = require('../runtime/exec');

function requireRelay() {
  throw ws.workspaceError('remote relay workspace sharing is not configured in standalone synz (direct LAN sharing works standalone)');
}

const MAX_FRAME = 256 * 1024;
const SHARE_ID = /^[a-z0-9]{10}$/;
const PUBKEY = /^ssh-ed25519 [A-Za-z0-9+/]+={0,2}( [^\n]{0,100})?$/;
const HOSTKEY = /^ssh-ed25519 [A-Za-z0-9+/]+={0,2}$/;
const MAX_BAD_PROOFS = 5;
const MAX_STREAMS = 32;

// Text from the other side shown in a terminal: no control characters (escape
// sequences could rewrite the screen, e.g. fake the Allow? question).
const clean = (v, max = 64) => String(v ?? '').replace(/[\u0000-\u001f\u007f-\u009f]/g, '').slice(0, max);

// Where the editor opens on the guest: /work or the workspace's .code-workspace file, nothing else.
const safeFolder = f => (/^\/work(\/[\w.-]+)*$/.test(f) || /^\/run\/tnc-workspace\/[\w.-]+\.code-workspace$/.test(f)) && !f.includes('..') ? f : '/work';

const isBytes = d => Buffer.isBuffer(d) || d instanceof ArrayBuffer || ArrayBuffer.isView(d);

const joinHost = id => `tnc-join-${id}`;
const guestContainer = name => `${ws.containerName(name)}-guest`;
const guestHome = name => `${ws.containerName(name)}-guest-home`;
const guestNet = name => `${ws.containerName(name)}-guest-net`;
const GUEST_LABEL = `${ws.LABEL}.guest`;

function newCode() {
  const id = Array.from(crypto.randomBytes(10), b => 'abcdefghijkmnpqrstuvwxyz23456789'[b % 32]).join('');
  return { shareId: id, secret: crypto.randomBytes(12).toString('base64url') };
}

// "ssh-ed25519 AAAA…" → 16 base64url characters (96 bits) of the key's SHA-256
function fingerprint(hostKey) {
  const blob = Buffer.from(String(hostKey).split(' ')[1] || '', 'base64');
  return crypto.createHash('sha256').update(blob).digest('base64url').slice(0, 16);
}

const keyOnly = publicKey => String(publicKey).trim().split(' ').slice(0, 2).join(' ');
const proofFor = (secret, publicKey) => crypto.createHmac('sha256', secret).update(keyOnly(publicKey)).digest('hex');

function parseCode(code) {
  const m = /^([a-z0-9]{10})-([A-Za-z0-9_-]{16})-([A-Za-z0-9_-]{16})$/.exec(String(code || '').trim());
  if (!m) throw ws.workspaceError('that is not a join code (it looks like abcd2345ef-XXXXXXXXXXXXXXXX-XXXXXXXXXXXXXXXX)');
  return { shareId: m[1], secret: m[2], fp: m[3] };
}

// 10/8, 172.16/12, 192.168/16, and 100.64/10 (carrier-grade NAT and mesh VPNs)
function isPrivate(ip) {
  const v4 = String(ip).replace(/^::ffff:/, '');
  const [a, b] = v4.split('.').map(Number);
  return a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127);
}

function lanAddresses() {
  return Object.values(os.networkInterfaces()).flat()
    .filter(a => a && a.family === 'IPv4' && !a.internal && isPrivate(a.address))
    .map(a => a.address);
}

function guestDir(dockHome, name) { return path.join(ws.stateDir(dockHome, name), 'guest'); }

// The guest container's host key (made once per workspace) and an empty authorized_keys.
function guestKeys(dockHome, name) {
  const dir = guestDir(dockHome, name);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const key = path.join(dir, 'ssh_host_ed25519_key');
  if (!fs.existsSync(key)) { ws.keygen(key, `tnc-workspace-guest-${name}`); fs.rmSync(`${key}.pub`, { force: true }); }
  fs.writeFileSync(path.join(dir, 'authorized_keys'), '', { mode: 0o600 });
  const r = spawnSync('ssh-keygen', ['-y', '-f', key], { encoding: 'utf8' });
  if (r.status !== 0) throw ws.workspaceError(`cannot read the guest host key (${(r.stderr || '').trim()})`);
  return { dir, hostKey: keyOnly(r.stdout) };
}

// The authorized_keys line for a guest (publicKey checked against PUBKEY first).
function guestKeyLine(shareId, publicKey, who) {
  const label = String(who || 'guest').replace(/[^\w.@-]/g, '_').slice(0, 40);
  return `no-agent-forwarding,no-X11-forwarding ${keyOnly(publicKey)} tnc-share:${shareId}:${label}`;
}

// Records the line in the share's own file too (what was let in, for the owner to see).
function addGuestKey(dir, shareId, publicKey, who) {
  fs.appendFileSync(path.join(dir, 'authorized_keys'), guestKeyLine(shareId, publicKey, who) + '\n', { mode: 0o600 });
}

async function execRoot(api, name, cmd) {
  return execIn(api, name, cmd, { user: 'root' });
}

const sleep = ms => new Promise(r => setTimeout(r, ms));

async function waitPort(port, timeoutMs = 30000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const ok = await new Promise(resolve => {
      const c = net.connect({ host: '127.0.0.1', port }, () => {
        // sshd answers with its banner; a published port alone accepts and closes
        c.once('data', d => { c.destroy(); resolve(d.toString().startsWith('SSH-')); });
      });
      c.on('error', () => resolve(false));
      c.setTimeout(1500, () => { c.destroy(); resolve(false); });
    });
    if (ok) return;
    await sleep(500);
  }
  throw ws.workspaceError('the guest container did not start its SSH server');
}

/*
  Creates and starts the guest container next to the running workspace
  container owner (its inspect): same image, folders, limits and networks; its
  own home volume and keys. Returns { port }.
*/
async function startGuestContainer(api, dockHome, meta, owner, dir) {
  const name = guestContainer(meta.name);
  await removeGuestContainer(api, meta.name);
  await api.json('POST', '/networks/create', { Name: guestNet(meta.name), Labels: { [GUEST_LABEL]: meta.name } });
  const ownerServer = path.join(ws.stateDir(dockHome, meta.name), 'server');
  for (const f of fs.readdirSync(ownerServer).filter(f => f.endsWith('.code-workspace'))) {
    fs.copyFileSync(path.join(ownerServer, f), path.join(dir, f));
  }
  const folders = (owner.HostConfig.Binds || []).filter(b => !/:\/run\/tnc-workspace(:|$)/.test(b) && !b.startsWith(`${ws.homeVolume(meta.name)}:`));
  const taken = ws.listMeta(dockHome).map(m => m.port);
  const port = await ws.pickPort(taken);
  const body = ws.containerBody({
    name: meta.name, image: owner.Config.Image, mounts: [], serverDir: dir, port,
    memory: owner.HostConfig.Memory, nanoCpus: owner.HostConfig.NanoCpus, pidsLimit: owner.HostConfig.PidsLimit || 4096,
  });
  body.Hostname = `tnc-${meta.name}-guest`.slice(0, 63);
  body.Labels = { [GUEST_LABEL]: meta.name, 'tnc.host-access': 'none' };
  body.HostConfig.NetworkMode = guestNet(meta.name);
  body.HostConfig.Binds = [...folders, `${dir}:/run/tnc-workspace:ro`, `${guestHome(meta.name)}:/home/${ws.USER}`];
  body.HostConfig.RestartPolicy = { Name: 'no' };
  await api.json('POST', `/containers/create?name=${encodeURIComponent(name)}`, body);
  // the workspace's compose networks (services by name); not the default network
  for (const net of Object.keys(owner.NetworkSettings?.Networks || {})) {
    if (['bridge', 'default', 'host', 'none'].includes(net)) continue;
    await api.json('POST', `/networks/${encodeURIComponent(net)}/connect`, { Container: name }).catch(() => {});
  }
  await api.json('POST', `/containers/${encodeURIComponent(name)}/start`);
  try { await waitPort(port); } catch (err) {
    throw ws.workspaceError(`${err.message}; see: synz logs ${name}`);
  }
  try {
    await verifyHostIsolation(api, name);
  } catch (err) {
    await removeGuestContainer(api, meta.name);
    throw err;
  }
  return { port, container: name };
}

/*
  Proves the guest container cannot reach this machine before anyone is let in:
  a listener on a free port here, and a connection attempt to it from inside
  through host.tnc.internal. A dock without host isolation (older than this
  synz, or not restarted since the update) fails this, and the share does not start.
*/
async function verifyHostIsolation(api, container) {
  let reached = false;
  const server = net.createServer(c => { reached = true; c.destroy(); });
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '0.0.0.0', resolve); });
  try {
    const port = server.address().port;
    await execIn(api, container, ['sh', '-c', `timeout 4 bash -c 'exec 3<>/dev/tcp/host.tnc.internal/${port}' 2>/dev/null; true`]);
  } finally {
    server.close();
  }
  if (reached) {
    throw ws.workspaceError('the guest container can still reach this machine: this dock does not isolate it yet. '
      + 'Restart dock with this version (synz dock stop && synz dock start), then share again');
  }
}

async function removeGuestContainer(api, workspaceName) {
  await api.json('DELETE', `/containers/${encodeURIComponent(guestContainer(workspaceName))}?force=1`).catch(() => {});
  await api.json('DELETE', `/volumes/${encodeURIComponent(guestHome(workspaceName))}?force=1`).catch(() => {});
  await api.json('DELETE', `/networks/${encodeURIComponent(guestNet(workspaceName))}`).catch(() => {});
}

// Pipes a socket.io stream (workspace:data/close for streamId) to a duplex.
function bridge(socket, streamId, duplex, onEnd = () => {}) {
  let open = true;
  // only bytes: anything else from the relay is dropped, never turned into a crash
  const onData = m => { if (m?.streamId === streamId && isBytes(m.data)) duplex.write(Buffer.from(m.data.buffer ? new Uint8Array(m.data.buffer, m.data.byteOffset, m.data.byteLength) : m.data)); };
  const onClose = m => { if (m?.streamId === streamId) finish(false); };
  const finish = tell => {
    if (!open) return;
    open = false;
    socket.off('workspace:data', onData);
    socket.off('workspace:close', onClose);
    if (tell) socket.emit('workspace:close', { streamId });
    try { duplex.end(); } catch (_) {}
    onEnd();
  };
  socket.on('workspace:data', onData);
  socket.on('workspace:close', onClose);
  duplex.on('data', chunk => {
    for (let i = 0; i < chunk.length; i += MAX_FRAME) socket.emit('workspace:data', { streamId, data: chunk.subarray(i, i + MAX_FRAME) });
  });
  duplex.on('end', () => finish(true));
  duplex.on('error', () => finish(true));
  socket.on('disconnect', () => finish(false));
  return finish;
}

// TCP forwarders on each private address (same port), for peers on private networks only.
async function listenLan(target) {
  const addrs = lanAddresses();
  const servers = [];
  let port = 0;
  for (const address of addrs) {
    const server = net.createServer(c => {
      if (!isPrivate(c.remoteAddress)) return c.destroy();
      const up = net.connect(target, () => { c.pipe(up); up.pipe(c); });
      up.on('error', () => c.destroy());
      c.on('error', () => up.destroy());
    });
    const ok = await new Promise(resolve => {
      server.once('error', () => resolve(false));
      server.listen(port, address, () => resolve(true));
    });
    if (!ok) continue;
    port = server.address().port;
    servers.push(server);
  }
  return { port: servers.length ? port : null, addrs: servers.map(s => s.address().address), close: () => servers.forEach(s => s.close()) };
}

/* ── host ─────────────────────────────────────────────────────────────── */

/*
  Shares workspace meta (its container: owner inspect) until cleanup() is
  called. approve(info) decides each join (info: { name, userId }); log(line)
  reports what happens; onStop() runs when the share stops itself (too many wrong codes). Returns { code, shareId, lanPort, cleanup }.
  The guest container step is skipped with guest: { port, dir } (tests).
*/
async function share(meta, dockHome, { api, owner, roomId = null, lan = true, approve, log, onStop = () => {}, guest = null }) {
  const { shareId, secret } = newCode();
  const keys = guest ? { dir: guest.dir, hostKey: guest.hostKey } : guestKeys(dockHome, meta.name);
  log('starting the guest container (your folders, its own home)…');
  const g = guest || await startGuestContainer(api, dockHome, meta, owner, keys.dir);
  const target = { host: '127.0.0.1', port: g.port };
  const lanFwd = lan ? await listenLan(target) : { port: null, addrs: [], close() {} };

  let socket, user;
  const streams = new Map();
  let ended = false;
  const cleanup = async () => {
    if (ended) return;
    ended = true;
    for (const end of streams.values()) end(true);
    lanFwd.close();
    try { socket?.emit('workspace:share-end', { shareId }); socket?.close(); } catch (_) {}
    if (!guest) await removeGuestContainer(api, meta.name);
    try { fs.writeFileSync(path.join(keys.dir, 'authorized_keys'), '', { mode: 0o600 }); } catch (_) {}
  };

  try {
    ({ socket, user } = await requireRelay());
    const register = () => request(socket, 'workspace:share-register', { shareId, roomId, workspace: meta.name });
    await register();
    socket.io.on('reconnect', () => { register().catch(e => log(`re-register failed: ${e.message}`)); });
  } catch (err) {
    await cleanup();
    throw err;
  }

  let badProofs = 0;
  socket.on('workspace:join-request', async (req = {}) => {
    const reply = body => socket.emit('workspace:join-reply', { requestId: req.requestId, ...body });
    const fromName = clean(req.fromName) || 'someone';
    const fromUserId = clean(req.fromUserId, 40);
    const who = `${fromName}${fromUserId ? ` (${fromUserId})` : ''}`;
    if (ended || badProofs >= MAX_BAD_PROOFS) return reply({ ok: false, error: 'this share has stopped' });
    if (!PUBKEY.test(String(req.publicKey || ''))) return reply({ ok: false, error: 'the join did not send an ed25519 key' });
    const want = Buffer.from(proofFor(secret, req.publicKey));
    const got = Buffer.from(String(req.proof || ''));
    if (got.length !== want.length || !crypto.timingSafeEqual(got, want)) {
      log(`refused a join with a wrong code from ${who}`);
      if (++badProofs >= MAX_BAD_PROOFS) {
        log(`${MAX_BAD_PROOFS} wrong codes: sharing stopped (start again for a new code)`);
        reply({ ok: false, error: 'wrong join code' });
        await sleep(300);   // let the reply leave before the socket closes
        return cleanup().then(onStop, e => { log(`stopping failed: ${e.message}`); onStop(); });
      }
      return reply({ ok: false, error: 'wrong join code' });
    }
    if (!(await approve({ name: fromName, userId: fromUserId }))) {
      log(`declined ${who}`);
      return reply({ ok: false, error: 'the workspace owner declined' });
    }
    addGuestKey(keys.dir, shareId, req.publicKey, fromName);
    // straight into the file sshd reads: a change to the mounted copy may not reach a running
    // container (file sharing on macOS caches it). The line is an argument, never shell text.
    if (!guest) {
      const line = guestKeyLine(shareId, req.publicKey, fromName);
      const r = await execRoot(api, g.container, ['sh', '-c', 'printf "%s\\n" "$1" >> /etc/tnc-workspace/authorized_keys', 'sh', line]);
      if (r.code !== 0) { log(`could not add ${who}'s key: ${r.stderr}`); return reply({ ok: false, error: 'the workspace could not add your key' }); }
    }
    log(`let in ${who}`);
    reply({
      ok: true, user: ws.USER, hostKey: keys.hostKey, workspace: meta.name,
      folder: (meta.paths || []).length > 1 ? `/run/tnc-workspace/${meta.name}.code-workspace` : '/work',
      lan: lanFwd.port ? lanFwd.addrs.map(address => ({ address, port: lanFwd.port })) : [],
      owner: user.name,
    });
  });

  socket.on('workspace:open', (m = {}) => {
    const { streamId } = m;
    if (!/^[a-f0-9]{24}$/.test(String(streamId || '')) || streams.has(streamId)) return;
    if (streams.size >= MAX_STREAMS) return socket.emit('workspace:close', { streamId });
    const conn = net.connect(target);
    streams.set(streamId, bridge(socket, streamId, conn, () => streams.delete(streamId)));
  });

  return { code: `${shareId}-${secret}-${fingerprint(keys.hostKey)}`, shareId, lanPort: lanFwd.port, lanAddrs: lanFwd.addrs, cleanup };
}

/* ── guest ────────────────────────────────────────────────────────────── */

async function join(code, dockHome, { cli = process.argv[1] } = {}) {
  const { shareId, secret, fp } = parseCode(code);
  const dir = path.join(ws.joinedDir(dockHome), shareId);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const key = path.join(dir, 'id_ed25519');
  if (!fs.existsSync(key)) ws.keygen(key, `synz-join-${shareId}`);
  const publicKey = keyOnly(fs.readFileSync(`${key}.pub`, 'utf8'));

  const { socket } = await requireRelay();
  try {
    const r = await (async () => { throw ws.workspaceError('remote relay workspace join is not configured in standalone synz'); })();
    if (!HOSTKEY.test(r.hostKey || '')) throw ws.workspaceError('the workspace sent no usable host key');
    if (fingerprint(r.hostKey) !== fp) {
      throw ws.workspaceError('the workspace key does not match the join code: someone between you and the owner may be posing as it. Not connecting.');
    }
    const host = joinHost(shareId);
    fs.writeFileSync(path.join(dir, 'known_hosts'), `${host} ${r.hostKey}\n`, { mode: 0o600 });
    const lan = (Array.isArray(r.lan) ? r.lan : [])
      .filter(a => a && net.isIPv4(String(a.address)) && isPrivate(a.address) && Number.isInteger(a.port) && a.port > 0 && a.port < 65536)
      .slice(0, 8).map(a => ({ address: a.address, port: a.port }));
    const info = {
      shareId, host, workspace: clean(r.workspace), owner: clean(r.owner), folder: safeFolder(String(r.folder || '/work')),
      lan, cli, joinedAt: new Date().toISOString(),
    };
    fs.writeFileSync(path.join(dir, 'join.json'), JSON.stringify(info, null, 2) + '\n', { mode: 0o600 });
    ws.writeSshConfig(dockHome);
    ws.syncUserSshConfig(dockHome);
    return info;
  } catch (err) {
    fs.rmSync(dir, { recursive: true, force: true });
    throw err;
  } finally {
    socket.close();
  }
}

function leave(shareId, dockHome) {
  fs.rmSync(path.join(ws.joinedDir(dockHome), shareId), { recursive: true, force: true });
  ws.writeSshConfig(dockHome);
  ws.syncUserSshConfig(dockHome);
}

function tryLan(addrs, timeoutMs = 800) {
  return new Promise(resolve => {
    let left = addrs.length;
    let won = false;
    if (!left) return resolve(null);
    for (const a of addrs) {
      const c = net.connect({ host: a.address, port: a.port });
      const t = setTimeout(() => c.destroy(), timeoutMs);
      c.once('connect', () => { clearTimeout(t); if (won) c.destroy(); else { won = true; resolve(c); } });
      c.once('close', () => { clearTimeout(t); if (--left === 0 && !won) resolve(null); });
      c.on('error', () => {});
    }
  });
}

/*
  The ssh ProxyCommand: joins stdin/stdout to the shared workspace's sshd, over
  the LAN when it answers, else through the platform relay. Nothing but SSH
  bytes may go to stdout.
*/
async function proxy(shareId, dockHome, { stdin = process.stdin, stdout = process.stdout, stderr = process.stderr } = {}) {
  if (!SHARE_ID.test(shareId)) throw ws.workspaceError(`bad share id "${shareId}"`);
  let info;
  try { info = JSON.parse(fs.readFileSync(path.join(ws.joinedDir(dockHome), shareId, 'join.json'), 'utf8')); } catch (_) {
    throw ws.workspaceError(`not joined to share ${shareId}; run: synz workspace join CODE`);
  }
  const direct = (process.env.SYNZ_SHARE_RELAY_ONLY || process.env.TNC_SHARE_RELAY_ONLY) ? null : await tryLan(info.lan.filter(a => isPrivate(a.address)));
  if (direct) {
    stdin.pipe(direct);
    direct.pipe(stdout);
    await new Promise(r => direct.on('close', r));
    return 0;
  }
  await requireRelay();
  return 1;
}

module.exports = {
  share, join, leave, proxy, parseCode, newCode, fingerprint, proofFor, isPrivate, lanAddresses, clean, safeFolder,
  addGuestKey, guestKeyLine, guestKeys, guestContainer, guestHome, joinHost, bridge, removeGuestContainer,
};
