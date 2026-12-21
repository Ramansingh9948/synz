/*
  src/dock/api/server.js — SYNZ Engine API over a Unix socket / named pipe.

  The synz CLI commands (src/dock/cli) talk to the engine through this API.

  Rules:
   - Every response carries the standard engine headers (Api-Version, Ostype).
   - Paths may be version-prefixed (/v1.43/...); too-new versions get a 400 so
     clients negotiate down.
   - Attach/exec use connection hijacking: clients send "Upgrade: tcp" and get
     101 + a raw stream; plain clients get a 200 streaming response instead.
   - Anything not implemented returns 501 with a JSON {message} that clients
     print verbatim. No fake success, no made-up numbers.
*/

'use strict';

const http = require('http');
const { DOCK_VERSION, API_VERSION, MIN_API_VERSION } = require('../version');
const { buildRoutes } = require('./routes');
const { MUX_STREAM } = require('./wire');

const VERSION_PREFIX = /^\/v(\d+\.\d+)(\/.*)$/;
const MAX_BODY = 16 * 1024 * 1024;

// Query params that can carry secrets (`build --build-arg TOKEN=...`): log the names only.
const SECRET_PARAMS = new Set(['buildargs']);

function redactSearch(params) {
  if (![...params.keys()].length) return '';
  const out = new URLSearchParams();
  for (const [k, v] of params) out.append(k, SECRET_PARAMS.has(k) ? '***' : v);
  return `?${out}`;
}

function compareVersions(a, b) {
  const [aMaj, aMin] = a.split('.').map(Number);
  const [bMaj, bMin] = b.split('.').map(Number);
  return aMaj !== bMaj ? aMaj - bMaj : aMin - bMin;
}

function baseHeaders(extra = {}) {
  return {
    'Api-Version': API_VERSION,
    'Ostype':      'linux',
    'Server':      `synz-dock/${DOCK_VERSION} (${process.platform})`,
    ...extra,
  };
}

function readBody(req, initial = Buffer.alloc(0)) {
  return new Promise((resolve, reject) => {
    const chunks = [initial];
    let size = initial.length;
    req.on('data', c => {
      size += c.length;
      if (size > MAX_BODY) { reject(Object.assign(new Error('request body too large'), { statusCode: 413 })); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

function parseJson(buf) {
  if (!buf || buf.length === 0) return {};
  try {
    return JSON.parse(buf.toString('utf8'));
  } catch (_) {
    throw Object.assign(new Error('invalid JSON in request body'), { statusCode: 400 });
  }
}

/*
  Request context handed to route handlers. Works for normal requests (res)
  and for upgrade requests (raw socket).
*/
class Context {
  constructor({ req, res, socket, url, params, body, stdinPrefix }) {
    this.req = req;
    this.res = res;
    this.socket = socket;
    this.url = url;
    this.query = url.searchParams;
    this.params = params;
    this.body = body;
    this.stdinPrefix = stdinPrefix || Buffer.alloc(0);
    this.done = false;
  }

  flag(name, def = false) {
    const v = this.query.get(name);
    if (v === null) return def;
    return v === '1' || v === 'true' || v === 'True';
  }

  _rawHead(status, headers) {
    const lines = [`HTTP/1.1 ${status} ${status === 101 ? 'UPGRADED' : http.STATUS_CODES[status]}`];
    for (const [k, v] of Object.entries(baseHeaders(headers))) lines.push(`${k}: ${v}`);
    this.socket.write(lines.join('\r\n') + '\r\n\r\n');
  }

  json(status, obj) {
    if (this.done) return;
    this.done = true;
    const payload = Buffer.from(JSON.stringify(obj));
    if (this.socket) {
      this._rawHead(status, { 'Content-Type': 'application/json', 'Content-Length': payload.length, Connection: 'close' });
      this.socket.end(payload);
      return;
    }
    this.res.writeHead(status, baseHeaders({ 'Content-Type': 'application/json', 'Content-Length': payload.length }));
    this.res.end(payload);
  }

  empty(status = 204) {
    if (this.done) return;
    this.done = true;
    if (this.socket) {
      this._rawHead(status, { 'Content-Length': 0, Connection: 'close' });
      this.socket.end();
      return;
    }
    this.res.writeHead(status, baseHeaders({ 'Content-Length': 0 }));
    this.res.end();
  }

  text(status, body, contentType = 'text/plain; charset=utf-8', extra = {}) {
    this.done = true;
    this.res.writeHead(status, baseHeaders({ 'Content-Type': contentType, ...extra }));
    this.res.end(this.req.method === 'HEAD' ? undefined : body);
  }

  /*
    Writer over a response or hijacked socket that a client hang-up cannot
    crash: 'error' is handled (EPIPE / ECONNRESET end only this stream) and
    writes or ends after close are no-ops.
  */
  _guard(w) {
    let closed = false;
    w.on('error', () => { closed = true; });
    w.on('close', () => { closed = true; });
    const usable = () => !closed && !w.destroyed && !w.writableEnded;
    return {
      // false: the client is behind; await drained() before writing more (large tars)
      write: d => (usable() ? w.write(d) : false),
      drained: () => new Promise(resolve => {
        if (!usable() || !w.writableNeedDrain) return resolve();
        const done = () => { w.off('drain', done); w.off('close', done); resolve(); };
        w.once('drain', done);
        w.once('close', done);
      }),
      closed: () => !usable(),
      end: () => { if (usable()) w.end(); },
      onClose: fn => { if (closed || w.destroyed) setImmediate(fn); else w.on('close', fn); },
    };
  }

  // Starts a chunked streaming response (pull progress, logs, events, wait, tar files).
  stream(contentType, headers = {}) {
    this.done = true;
    if (this.socket) {
      this._rawHead(200, { 'Content-Type': contentType, Connection: 'close', ...headers });
      return this._guard(this.socket);
    }
    this.res.writeHead(200, baseHeaders({ 'Content-Type': contentType, ...headers }));
    this.res.flushHeaders();
    return this._guard(this.res);
  }

  // Headers only (HEAD requests).
  head(status, headers = {}) {
    this.done = true;
    this.res.writeHead(status, baseHeaders(headers));
    this.res.end();
  }

  /*
    Switches protocols (BuildKit's /grpc and /session use "h2c"). Returns the
    raw socket, with any bytes already read pushed back, or null for a client
    that did not ask to upgrade (those get a 400).
  */
  upgrade(protocol) {
    if (!this.socket) {
      this.json(400, { message: `this endpoint needs a connection upgrade to ${protocol}` });
      return null;
    }
    this.done = true;
    this._rawHead(101, { Connection: 'Upgrade', Upgrade: protocol });
    if (this.stdinPrefix.length) this.socket.unshift(this.stdinPrefix);
    return this.socket;
  }

  // upgrade() wrapped like hijack(): { write, end, onData, onEnd, onClose }.
  upgradeStream(protocol) {
    const s = this.upgrade(protocol);
    if (!s) return null;
    return { ...this._guard(s), onData: fn => { s.on('data', fn); s.resume(); }, onEnd: fn => s.on('end', fn) };
  }

  /*
    Hijacks the connection for a bidirectional raw stream. Returns
    { write, end, onData, onEnd, onClose }.
  */
  hijack(contentType = MUX_STREAM) {
    this.done = true;
    if (this.socket) {
      this._rawHead(101, { 'Content-Type': contentType, Connection: 'Upgrade', Upgrade: 'tcp' });
      const s = this.socket;
      const prefix = this.stdinPrefix;
      return {
        ...this._guard(s),
        onData: fn => { if (prefix.length) fn(prefix); s.on('data', fn); s.resume(); },
        onEnd: fn => s.on('end', fn),
      };
    }
    this.res.writeHead(200, baseHeaders({ 'Content-Type': contentType }));
    this.res.flushHeaders();
    return {
      ...this._guard(this.res),
      onData: () => {},
      onEnd: fn => fn(),
    };
  }
}

class ApiServer {
  constructor({ store, engine, socketPath, home, log = () => {} }) {
    this.store = store;
    this.engine = engine;
    this.socketPath = socketPath;
    this.home = home;
    this.log = log;
    this.server = null;
    this.upgraded = new Set();  // hijacked sockets: closeAllConnections() does not reach them
    this.routes = buildRoutes({ store, engine, home });
  }

  start() {
    return new Promise((resolve, reject) => {
      this.server = http.createServer((req, res) => this._handle(req, res, null, null));
      this.server.on('upgrade', (req, socket, head) => this._handle(req, null, socket, head));
      this.server.once('error', reject);
      this.server.listen(this.socketPath, () => {
        this.server.removeListener('error', reject);
        resolve();
      });
    });
  }

  stop() {
    return new Promise(resolve => {
      if (!this.server) return resolve();
      this.server.close(() => resolve());
      this.server.closeAllConnections?.();
      for (const s of this.upgraded) s.destroy();
    });
  }

  _match(method, pathname) {
    for (const r of this.routes) {
      if (r.method !== method && !(r.method === 'GET' && method === 'HEAD' && r.allowHead)) continue;
      const m = r.re.exec(pathname);
      if (m) return { route: r, params: m.slice(1).map(decodeURIComponent) };
    }
    return null;
  }

  async _handle(req, res, socket, head) {
    // Upgraded sockets have no 'error' listener of their own: a client hang-up (EPIPE) must not kill the daemon.
    if (socket) {
      socket.on('error', err => this.log(`client socket ${req.method} ${req.url}: ${err.code || err.message}`));
      this.upgraded.add(socket);
      socket.on('close', () => this.upgraded.delete(socket));
    }
    const url = new URL(req.url, 'http://dock');
    let pathname = url.pathname;
    const fail = (status, message) => new Context({ req, res, socket, url, params: [] }).json(status, { message });

    const m = VERSION_PREFIX.exec(pathname);
    if (m) {
      if (compareVersions(m[1], API_VERSION) > 0) {
        return fail(400, `client version ${m[1]} is too new. Maximum supported API version is ${API_VERSION}`);
      }
      if (compareVersions(m[1], MIN_API_VERSION) < 0) {
        return fail(400, `client version ${m[1]} is too old. Minimum supported API version is ${MIN_API_VERSION}, please upgrade your client to a newer version`);
      }
      pathname = m[2];
    }

    if (pathname !== '/_ping') this.engine?.touch?.();
    const match = this._match(req.method, pathname);
    // per-endpoint request counts for GET /metrics
    if (this.engine) {
      const key = match ? match.route.name : 'unimplemented';
      (this.engine.apiRequests ||= new Map()).set(key, (this.engine.apiRequests.get(key) || 0) + 1);
    }
    this.log(`${req.method} ${url.pathname}${redactSearch(url.searchParams)} -> ${match ? match.route.name : '501'}`);
    if (!match) {
      req.resume();
      return fail(501, `dock does not implement ${req.method} ${pathname} yet`);
    }

    let ctx;
    try {
      let body = {};
      let stdinPrefix = Buffer.alloc(0);
      if (socket) {
        // Upgrade requests: the JSON body (if any) arrives in the raw stream.
        const len = parseInt(req.headers['content-length'] || '0', 10);
        let buf = head || Buffer.alloc(0);
        while (buf.length < len) {
          const chunk = await new Promise(r => socket.once('data', r));
          buf = Buffer.concat([buf, chunk]);
        }
        socket.pause(); // nothing may be lost before the handler attaches its reader
        body = parseJson(buf.subarray(0, len));
        stdinPrefix = buf.subarray(len);
      } else if (!match.route.rawBody) {
        body = parseJson(await readBody(req));
      }
      ctx = new Context({ req, res, socket, url, params: match.params, body, stdinPrefix });
      await match.route.handler(ctx);
    } catch (err) {
      const status = err.statusCode || 500;
      if (status >= 500) this.log(`error ${req.method} ${url.pathname}: ${err.stack || err.message}`);
      ctx = ctx || new Context({ req, res, socket, url, params: [] });
      if (!ctx.done) ctx.json(status, { message: err.message });
    }
  }
}

module.exports = ApiServer;
