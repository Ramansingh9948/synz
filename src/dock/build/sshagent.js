/*
  src/dock/build/sshagent.js — The SSH agent of `synz build --ssh` inside
  RUN --mount=type=ssh steps of the built-in builder.

    build step ── unix socket ──► tnc-shim muxlisten (Linux side)
      ── frames over its stdio ──► daemon ── frames over POST /tnc/ssh-agent ──►
      CLI ── the agent on the user's machine (SSH_AUTH_SOCK, or the OpenSSH
      pipe on Windows)

  The CLI holds the agent: the daemon never opens a socket path a client
  names, so a user of a shared (root) engine cannot borrow another user's
  agent, and it works the same with the engine in a MicroVM, WSL or rootless.
  Keys never leave the agent; the step only gets signatures.

  Frames, both legs: [type u8][channel u32 BE][length u32 BE][payload]
    OPEN  a connection was accepted (payload: the agent id, daemon → CLI)
    DATA  bytes for the channel
    CLOSE the channel is done
*/

'use strict';

const net = require('net');
const crypto = require('crypto');

const OPEN = 1;
const DATA = 2;
const CLOSE = 3;
const HEADER = 9;
const DEFAULT_TARGET = n => `/run/buildkit/ssh_agent.${n}`;

function frame(type, channel, payload = Buffer.alloc(0)) {
  const b = Buffer.alloc(HEADER + payload.length);
  b[0] = type;
  b.writeUInt32BE(channel >>> 0, 1);
  b.writeUInt32BE(payload.length, 5);
  payload.copy(b, HEADER);
  return b;
}

// Feeds bytes in, calls onFrame(type, channel, payload) for every whole frame.
function decoder(onFrame) {
  let buf = Buffer.alloc(0);
  return chunk => {
    buf = buf.length ? Buffer.concat([buf, chunk]) : chunk;
    while (buf.length >= HEADER) {
      const len = buf.readUInt32BE(5);
      if (buf.length < HEADER + len) break;
      onFrame(buf[0], buf.readUInt32BE(1), buf.subarray(HEADER, HEADER + len));
      buf = buf.subarray(HEADER + len);
    }
  };
}

/* ── CLI side ────────────────────────────────────────────────────────── */

const WINDOWS_AGENT = '\\\\.\\pipe\\openssh-ssh-agent';

/*
  "--ssh default" / "--ssh id=/path/agent.sock" / "--ssh id" → { id, socket }.
  A key file instead of an agent socket is refused with how to load it.
*/
function parseSshSpec(spec, env = process.env, fs = require('fs')) {
  const s = String(spec).trim();
  const i = s.indexOf('=');
  const id = (i === -1 ? s : s.slice(0, i)).trim() || 'default';
  let socket = i === -1 ? '' : s.slice(i + 1).trim();
  if (socket.includes(',')) throw new Error(`--ssh ${s}: give one agent socket per id`);
  if (!socket) socket = env.SSH_AUTH_SOCK || (process.platform === 'win32' ? WINDOWS_AGENT : '');
  if (!socket) throw new Error(`--ssh ${id}: no SSH agent (SSH_AUTH_SOCK is not set); start one with: eval "$(ssh-agent)" && ssh-add`);
  if (!socket.startsWith('\\\\.\\pipe\\')) {
    let st;
    try { st = fs.statSync(socket); } catch (_) { throw new Error(`--ssh ${id}: ${socket} does not exist`); }
    if (!st.isSocket()) throw new Error(`--ssh ${id}: ${socket} is not an agent socket; load the key into an agent instead: ssh-add ${socket}`);
  }
  return { id, socket };
}

/*
  Opens the agent session for one build: returns { session, ids, close }.
  The daemon opens a channel per connection a build step makes.
*/
async function openSession(api, specs) {
  const agents = new Map(specs.map(s => [s.id, s.socket]));
  const session = crypto.randomBytes(16).toString('hex');
  const { socket } = await api.hijack(`/tnc/ssh-agent?session=${session}&ids=${encodeURIComponent([...agents.keys()].join(','))}`);
  const channels = new Map();
  socket.on('data', decoder((type, ch, payload) => {
    if (type === OPEN) {
      const path = agents.get(payload.toString('utf8'));
      if (!path) { socket.write(frame(CLOSE, ch)); return; }
      const conn = net.connect(path);
      channels.set(ch, conn);
      conn.on('data', d => socket.write(frame(DATA, ch, d)));
      const done = () => { if (channels.delete(ch)) socket.write(frame(CLOSE, ch)); };
      conn.on('end', done);
      conn.on('close', done);
      conn.on('error', () => conn.destroy());
    } else if (type === DATA) {
      channels.get(ch)?.write(payload);
    } else if (type === CLOSE) {
      const conn = channels.get(ch);
      channels.delete(ch);
      conn?.end();
    }
  }));
  socket.on('error', () => {});
  return {
    session, ids: [...agents.keys()],
    close() { for (const c of channels.values()) c.destroy(); socket.destroy(); },
  };
}

/* ── daemon side ─────────────────────────────────────────────────────── */

const sessions = new Map();   // session → { ids, send, channels: Map(ch → handler), next }

// POST /tnc/ssh-agent: the CLI's end of a session, as a raw stream.
function acceptSession(session, ids, stream) {
  if (!/^[0-9a-f]{32}$/.test(session || '')) throw Object.assign(new Error('invalid ssh agent session'), { statusCode: 400 });
  const s = { ids: new Set(ids.filter(Boolean)), send: d => stream.write(d), channels: new Map(), next: 1 };
  sessions.set(session, s);
  stream.onData(decoder((type, ch, payload) => {
    const h = s.channels.get(ch);
    if (!h) return;
    if (type === DATA) h.data(payload);
    else if (type === CLOSE) { s.channels.delete(ch); h.close(); }
  }));
  return new Promise(resolve => {
    const end = () => {
      if (sessions.get(session) !== s) return resolve();
      sessions.delete(session);
      for (const h of s.channels.values()) h.close();
      resolve();
    };
    stream.onEnd(end);
    stream.onClose?.(end);
  });
}

function session(id) {
  return id ? sessions.get(id) || null : null;
}

/*
  Starts tnc-shim muxlisten on the Linux side for one agent id of a build and
  ties its connections to the CLI's agent. Returns { stop }.
*/
function startListener(host, sess, agentId, sockPath) {
  const { shim } = host.binaries();
  const proc = host.spawn([shim, 'muxlisten', sockPath]);
  const local = new Map();   // shim channel → session channel
  proc.stdout.on('data', decoder((type, ch, payload) => {
    if (type === OPEN) {
      const sc = sess.next++;
      local.set(ch, sc);
      sess.channels.set(sc, {
        data: d => proc.write(frame(DATA, ch, d)),
        close: () => { if (local.delete(ch)) proc.write(frame(CLOSE, ch)); },
      });
      sess.send(frame(OPEN, sc, Buffer.from(agentId)));
    } else if (type === DATA) {
      const sc = local.get(ch);
      if (sc) sess.send(frame(DATA, sc, payload));
    } else if (type === CLOSE) {
      const sc = local.get(ch);
      local.delete(ch);
      if (sc && sess.channels.delete(sc)) sess.send(frame(CLOSE, sc));
    }
  }));
  let stderr = '';
  proc.stderr.on('data', d => { stderr += d; });
  const ready = new Promise((resolve, reject) => {
    // muxlisten says "listening" on stderr once the socket is there
    let settled = false;
    const t = setInterval(() => {
      if (/listening/.test(stderr)) { settled = true; clearInterval(t); resolve(); }
    }, 20);
    proc.exited.then(code => {
      clearInterval(t);
      if (!settled) reject(new Error(/unknown mode|usage/.test(stderr) || code === 2
        ? 'RUN --mount=type=ssh needs a newer dock runtime: run synz dock setup'
        : `ssh agent socket: ${stderr.trim() || `exit ${code}`}`));
    });
  });
  return {
    ready,
    stop() {
      for (const sc of local.values()) if (sess.channels.delete(sc)) sess.send(frame(CLOSE, sc));
      local.clear();
      proc.end();
      proc.kill?.();
    },
  };
}

module.exports = { frame, decoder, parseSshSpec, openSession, acceptSession, session, startListener, DEFAULT_TARGET, OPEN, DATA, CLOSE, WINDOWS_AGENT };
