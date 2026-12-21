/*
  src/dock/ui/server.js — `synz ui`: a dashboard in the browser.

  Browsers cannot reach the daemon's unix socket, so this serves the page and
  a narrow proxy to the SYNZ Engine API on 127.0.0.1 while the command runs.
  An engine on a localhost port is something any web page could try to call,
  so every API request must:
    - carry the session token (x-synz-ui header). The token travels in the URL
      fragment (#t=…), which browsers never send to a server and other sites
      cannot read;
    - name this server in Host (127.0.0.1:<port> or localhost:<port>), which
      stops DNS rebinding;
    - be on the allowlist below: reading anything, and starting, stopping,
      pausing and removing what exists. Creating containers, build and file
      copies are not reachable from the page.

  The dashboard's own endpoints, under /ui/ (same token and Host checks):
    GET/PUT /ui/settings     dock settings (config.json) and auto-start
    POST    /ui/engine/restart, /ui/vm/restart, /ui/diagnose, /ui/reset
    GET     /ui/log          the last engine log lines (redacted)
    WS      /ui/terminal?id=CONTAINER   a shell in a running container. The
            token travels as the subprotocol "synz-ui.<token>" (browsers cannot
            set headers on WebSockets); Origin must be this server.
*/

'use strict';

const fs = require('fs');
const path = require('path');
const http = require('http');
const crypto = require('crypto');
const { spawn } = require('child_process');
const { PAGE } = require('./page');
const ws = require('../api/websocket');

const CLI = path.join(__dirname, '..', '..', '..', 'bin', 'synz.js');

const ID = '[^/]+';
const ALLOWED = [
  ['GET', /^\/.*$/],
  ['POST', new RegExp(`^/containers/${ID}/(start|stop|restart|kill|pause|unpause)$`)],
  ['POST', /^\/(containers|images|volumes|networks)\/prune$/],
  ['DELETE', new RegExp(`^/(containers|volumes|networks)/${ID}$`)],
  ['DELETE', /^\/images\/.+$/],
];

// Never from the page, whatever the method: file contents, exports, attach/exec streams, BuildKit.
const BLOCKED = /\/(archive|export|attach|exec)$|^\/exec\/|^\/images\/(.+\/)?get$|^\/(session|grpc)$/;

function allowed(method, pathname) {
  if (BLOCKED.test(pathname)) return false;
  return ALLOWED.some(([m, re]) => m === method && re.test(pathname));
}

function sameToken(a, b) {
  const x = Buffer.from(String(a || '')), y = Buffer.from(String(b || ''));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}

function readJson(req, limit = 1 << 20) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', c => { size += c.length; if (size > limit) { reject(new Error('body too large')); req.destroy(); } else chunks.push(c); });
    req.on('end', () => { try { resolve(chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {}); } catch (_) { reject(new Error('invalid JSON')); } });
    req.on('error', reject);
  });
}

// One engine API call over the socket → { status, body }.
function engine(socketPath, method, p, body) {
  return new Promise((resolve, reject) => {
    const data = body === undefined ? null : Buffer.from(JSON.stringify(body));
    const r = http.request({ socketPath, method, path: p, headers: data ? { 'Content-Type': 'application/json', 'Content-Length': data.length } : {} }, res => {
      const chunks = [];
      res.on('data', c => chunks.push(c));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let parsed = text;
        try { parsed = text ? JSON.parse(text) : null; } catch (_) {}
        resolve({ status: res.statusCode, body: parsed });
      });
    });
    r.on('error', reject);
    if (data) r.write(data);
    r.end();
  });
}

function settingsView() {
  const config = require('../config');
  return {
    settings: config.effective(),
    saved: config.readConfig(),
    defaults: config.defaults(),
    autostart: require('../setup/autostart').status(),
    credentials: require('../image/keychain').describe(),
    nodeProxy: config.nodeHasEnvProxy(),
    platform: process.platform,
  };
}

function cli(args) {
  const child = spawn(process.execPath, [CLI, ...args], { stdio: 'ignore', detached: true, windowsHide: true, env: { ...process.env, FORCE_COLOR: '0' } });
  child.on('error', () => {});
  child.unref();
}

// The dashboard's own endpoints. Returns true when it handled the request.
async function uiRoute(req, res, url, { socketPath, send }) {
  const p = url.pathname.slice('/ui'.length);
  const m = req.method;
  if (m === 'GET' && p === '/settings') return send(200, settingsView());
  if (m === 'PUT' && p === '/settings') {
    const config = require('../config');
    const body = await readJson(req);
    if (body.autostart !== undefined) {
      const a = require('../setup/autostart');
      if (body.autostart) a.enable(); else a.disable();
    }
    const { autostart, ...patch } = body;
    if (Object.keys(patch).length) config.writeConfig(config.applyPatch(config.readConfig(), patch));
    return send(200, settingsView());
  }
  if (m === 'POST' && p === '/engine/restart') { cli(['dock', 'stop']); setTimeout(() => cli(['dock', 'start']), 1500); return send(202, { message: 'restarting dock' }); }
  if (m === 'POST' && p === '/vm/restart') { cli(['dock', 'vm-restart', '--force']); return send(202, { message: 'restarting the Linux VM' }); }
  if (m === 'POST' && p === '/diagnose') {
    const file = await require('../setup/diagnose').diagnose();
    return send(200, { file });
  }
  if (m === 'POST' && p === '/reset') {
    const body = await readJson(req);
    if (body.confirm !== 'reset') return send(400, { message: 'type reset to confirm' });
    cli(['dock', 'reset', '--yes']);
    return send(202, { message: 'resetting dock' });
  }
  if (m === 'GET' && p === '/log') {
    const { dockPaths } = require('../paths');
    const { redact } = require('../setup/diagnose');
    let text = '';
    try { text = fs.readFileSync(dockPaths().logFile, 'utf8').split('\n').slice(-400).join('\n'); } catch (_) {}
    return send(200, { log: redact(text) });
  }
  return send(404, { message: 'not found' });
}

/*
  The terminal: exec a shell with a TTY, hijack it, and pipe it to the
  WebSocket. Text frames from the page are keystrokes; a JSON text frame
  {"resize":[rows,cols]} resizes.
*/
async function terminal(req, socket, head, { socketPath, id }) {
  const created = await engine(socketPath, 'POST', `/containers/${encodeURIComponent(id)}/exec`, {
    AttachStdin: true, AttachStdout: true, AttachStderr: true, Tty: true, Env: ['TERM=xterm-256color'],
    Cmd: ['sh', '-c', 'command -v bash >/dev/null 2>&1 && exec bash -l || exec sh -l'],
  });
  if (created.status !== 201 || !created.body?.Id) throw new Error(created.body?.message || `exec failed: HTTP ${created.status}`);
  const execId = created.body.Id;
  const client = ws.accept(req, socket, head, { protocol: req.headers['sec-websocket-protocol'].split(',')[0].trim() });
  const body = Buffer.from(JSON.stringify({ Detach: false, Tty: true }));
  const up = http.request({ socketPath, method: 'POST', path: `/exec/${execId}/start`,
    headers: { 'Content-Type': 'application/json', 'Content-Length': body.length, Connection: 'Upgrade', Upgrade: 'tcp' } });
  up.on('upgrade', (_res, stream, rest) => {
    if (rest?.length) client.send(rest, true);
    stream.on('data', d => client.send(d, true));
    stream.on('close', () => client.close());
    stream.on('error', () => client.close());
    client.on('message', (msg, binary) => {
      if (!binary && msg[0] === 0x7b) {
        try {
          const r = JSON.parse(msg.toString('utf8')).resize;
          if (Array.isArray(r)) engine(socketPath, 'POST', `/exec/${execId}/resize?h=${Number(r[0]) | 0}&w=${Number(r[1]) | 0}`).catch(() => {});
          return;
        } catch (_) { /* not a control message: keystrokes */ }
      }
      stream.write(msg);
    });
    client.on('close', () => stream.destroy());
  });
  up.on('error', err => { client.send(`\r\n[dock: ${err.message}]\r\n`); client.close(); });
  up.end(body);
}

/*
  Starts the server. Returns { url, port, close }. socketPath is the daemon's
  socket; port 0 picks a free one.
*/
function startUi({ socketPath, port = 0, token = crypto.randomBytes(24).toString('hex') } = {}) {
  let bound = null;
  const hostOk = host => bound !== null && (host === `127.0.0.1:${bound}` || host === `localhost:${bound}`);
  const originOk = origin => bound !== null && (origin === `http://127.0.0.1:${bound}` || origin === `http://localhost:${bound}`);

  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://ui');
    const deny = (status, message) => {
      res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify({ message }));
    };
    if (!hostOk(req.headers.host)) return deny(421, 'wrong Host');
    const security = {
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      'X-Frame-Options': 'DENY',
      'Referrer-Policy': 'no-referrer',
    };

    if (req.method === 'GET' && (url.pathname === '/' || url.pathname === '/index.html')) {
      res.writeHead(200, {
        ...security,
        'Content-Type': 'text/html; charset=utf-8',
        'Content-Security-Policy': "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'; img-src data:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
      });
      return res.end(PAGE);
    }
    if (url.pathname.startsWith('/ui/')) {
      if (!sameToken(req.headers['x-synz-ui'] || req.headers['x-tnc-ui'], token)) return deny(403, 'missing or wrong session token');
      const send = (status, body) => {
        res.writeHead(status, { ...security, 'Content-Type': 'application/json' });
        res.end(JSON.stringify(body));
        return true;
      };
      uiRoute(req, res, url, { socketPath, send }).catch(err => { if (!res.headersSent) send(err.statusCode || 500, { message: err.message }); else res.end(); });
      return;
    }
    if (!url.pathname.startsWith('/api/')) return deny(404, 'not found');
    if (!sameToken(req.headers['x-synz-ui'] || req.headers['x-tnc-ui'], token)) return deny(403, 'missing or wrong session token');
    const apiPath = url.pathname.slice(4);
    if (!allowed(req.method, apiPath)) return deny(403, `${req.method} ${apiPath} is not available from the dashboard`);

    const up = http.request({
      socketPath, method: req.method, path: apiPath + url.search,
      headers: { 'Content-Type': req.headers['content-type'] || 'application/json', ...(req.headers['content-length'] ? { 'Content-Length': req.headers['content-length'] } : {}) },
    }, upRes => {
      res.writeHead(upRes.statusCode, { ...security, 'Content-Type': upRes.headers['content-type'] || 'application/octet-stream' });
      upRes.pipe(res);
      res.on('close', () => upRes.destroy());
    });
    up.on('error', err => { if (!res.headersSent) deny(502, `dock is not reachable: ${err.message}`); else res.end(); });
    req.pipe(up);
  });

  server.on('upgrade', (req, socket, head) => {
    socket.on('error', () => {});
    const refuse = (status, text) => { socket.end(`HTTP/1.1 ${status} ${text}\r\nContent-Length: 0\r\nConnection: close\r\n\r\n`); };
    const url = new URL(req.url, 'http://ui');
    if (!hostOk(req.headers.host) || !originOk(req.headers.origin)) return refuse(403, 'Forbidden');
    if (url.pathname !== '/ui/terminal' || !ws.isUpgrade(req)) return refuse(404, 'Not Found');
    const offered = String(req.headers['sec-websocket-protocol'] || '').split(',').map(x => x.trim());
    if (!offered.some(x => (x.startsWith('synz-ui.') && sameToken(x.slice(8), token)) || (x.startsWith('tnc-ui.') && sameToken(x.slice(7), token)))) return refuse(403, 'Forbidden');
    const id = url.searchParams.get('id') || '';
    if (!/^[A-Za-z0-9][A-Za-z0-9_.-]*$/.test(id)) return refuse(400, 'Bad Request');
    terminal(req, socket, head, { socketPath, id }).catch(err => refuse(502, String(err.message).replace(/[\r\n]/g, ' ').slice(0, 200)));
  });

  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', () => {
      bound = server.address().port;
      resolve({
        port: bound,
        token,
        url: `http://127.0.0.1:${bound}/#t=${token}`,
        close: () => new Promise(r => { server.closeAllConnections?.(); server.close(() => r()); }),
      });
    });
  });
}

module.exports = { startUi, allowed };
