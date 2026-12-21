/*
  src/dock/cli/api.js — client side of the dock daemon protocol, used by the
  synz container commands (run, ps, logs, exec, build, compose, …).

  Talks HTTP over the dock socket (Unix socket, or the named pipe on Windows):
    json()    request/response with a JSON body
    stream()  long responses (pull/build progress, logs, wait)
    hijack()  bidirectional raw stream for attach and exec
  and starts the daemon on first use, so commands just work.
*/

'use strict';

const http = require('http');
const { spawn } = require('child_process');
const path = require('path');
const fs = require('fs');
const { dockPaths } = require('../paths');
const { ping } = require('../client');

class EngineError extends Error {
  constructor(message, status) {
    super(message);
    this.status = status;
  }
}

const enc = encodeURIComponent;

// Builds a query string; arrays repeat the key, objects are JSON, false/undefined are dropped.
function qs(params = {}) {
  const parts = [];
  for (const [k, v] of Object.entries(params)) {
    if (v === undefined || v === null || v === false) continue;
    if (Array.isArray(v)) v.forEach(x => parts.push(`${k}=${enc(x)}`));
    else if (typeof v === 'object') parts.push(`${k}=${enc(JSON.stringify(v))}`);
    else parts.push(`${k}=${enc(v === true ? '1' : v)}`);
  }
  return parts.length ? `?${parts.join('&')}` : '';
}

class DockApi {
  constructor(socket = dockPaths().socket) {
    this.socket = socket;
  }

  _request(method, p, headers = {}) {
    return http.request({ socketPath: this.socket, method, path: p, headers });
  }

  _send(method, p, body, extraHeaders = {}) {
    return new Promise((resolve, reject) => {
      const streaming = body != null && typeof body.pipe === 'function';   // tar uploads: sent chunked
      const raw = body == null || streaming ? null : Buffer.isBuffer(body) ? body : Buffer.from(JSON.stringify(body));
      const headers = { ...extraHeaders };
      if (raw) {
        headers['Content-Length'] = raw.length;
        headers['Content-Type'] ||= 'application/json';
      }
      const req = this._request(method, p, headers);
      req.on('response', resolve);
      req.on('error', err => reject(this._connError(err)));
      if (streaming) {
        body.on('error', err => req.destroy(err));
        body.pipe(req);
      } else req.end(raw);
    });
  }

  _connError(err) {
    if (['ENOENT', 'ECONNREFUSED'].includes(err.code)) {
      return new EngineError('dock is not running. Start it with: synz dock start', 0);
    }
    return err;
  }

  static async _read(res) {
    const chunks = [];
    for await (const c of res) chunks.push(c);
    const text = Buffer.concat(chunks).toString('utf8');
    if (!(res.headers['content-type'] || '').includes('json') || !text) return text;
    try { return JSON.parse(text); } catch (_) { return text; }
  }

  static async _check(res) {
    if (res.statusCode < 400) return res;
    const body = await DockApi._read(res);
    throw new EngineError(typeof body === 'object' && body ? body.message : String(body || `HTTP ${res.statusCode}`), res.statusCode);
  }

  async json(method, p, body) {
    const res = await DockApi._check(await this._send(method, p, body));
    return DockApi._read(res);
  }

  // Response stream (already checked for an HTTP error).
  async stream(method, p, body, headers) {
    return DockApi._check(await this._send(method, p, body, headers));
  }

  // Newline-delimited JSON progress (pull, build). Calls onMessage per object; throws on an error message.
  async progress(method, p, body, onMessage, headers) {
    const res = await this.stream(method, p, body, headers);
    let buf = '';
    let failure = null;
    const handle = line => {
      if (!line.trim()) return;
      let msg;
      try { msg = JSON.parse(line); } catch (_) { return; }
      if (msg.error) failure = failure || msg.error;
      else onMessage(msg);
    };
    for await (const c of res) {
      buf += c.toString('utf8');
      let i;
      while ((i = buf.indexOf('\n')) !== -1) { handle(buf.slice(0, i)); buf = buf.slice(i + 1); }
    }
    handle(buf);
    if (failure) throw new EngineError(failure, 500);
  }

  // Upgrades the connection to a raw bidirectional socket (attach / exec start).
  hijack(p, body) {
    return new Promise((resolve, reject) => {
      const raw = body == null ? null : Buffer.from(JSON.stringify(body));
      const headers = { Connection: 'Upgrade', Upgrade: 'tcp' };
      if (raw) { headers['Content-Type'] = 'application/json'; headers['Content-Length'] = raw.length; }
      const req = this._request('POST', p, headers);
      req.on('upgrade', (res, socket, head) => {
        if (head?.length) socket.unshift(head);
        resolve({ socket, tty: (res.headers['content-type'] || '').includes('raw-stream') });
      });
      req.on('response', async res => {
        try { await DockApi._check(res); resolve({ socket: res, tty: false, readOnly: true }); } catch (err) { reject(err); }
      });
      req.on('error', err => reject(this._connError(err)));
      req.end(raw);
    });
  }

  async ensureRunning({ quiet = false } = {}) {
    if (await ping(this.socket)) return;
    const paths = dockPaths();
    // Linux: only root can run the engine; a user in the synz group just needs it started
    if (process.platform === 'linux' && process.getuid?.() !== 0 && !(process.env.SYNZ_ENGINE_HOME || process.env.SYNZ_DOCK_HOME || process.env.TNC_DOCK_HOME) && !require('../paths').rootlessMode()) {
      throw new EngineError('synz is not running. Start it with: sudo systemctl start synz (installer) or sudo synz start', 0);
    }
    if (!quiet) process.stderr.write('starting synz…\n');
    fs.mkdirSync(paths.home, { recursive: true, mode: 0o700 });
    const out = fs.openSync(paths.logFile, 'a');
    const child = spawn(process.execPath, [path.join(__dirname, '..', 'daemon-main.js')], {
      detached: true, stdio: ['ignore', out, out], env: process.env, windowsHide: true,
    });
    child.unref();
    fs.closeSync(out);
    for (let i = 0; i < 100; i++) {
      if (await ping(this.socket)) return;
      if (child.exitCode !== null) break;
      await new Promise(r => setTimeout(r, 100));
    }
    throw new EngineError(`dock did not start; see ${paths.logFile}`, 0);
  }
}

/*
  Splits the multiplexed attach/logs stream (8-byte frame headers) into
  stdout/stderr writes. Returns a function to feed chunks into.
*/
function demuxer(onStdout, onStderr) {
  let buf = Buffer.alloc(0);
  return chunk => {
    buf = buf.length ? Buffer.concat([buf, chunk]) : chunk;
    while (buf.length >= 8) {
      const len = buf.readUInt32BE(4);
      if (buf.length < 8 + len) break;
      const payload = buf.subarray(8, 8 + len);
      (buf[0] === 2 ? onStderr : onStdout)(payload);
      buf = buf.subarray(8 + len);
    }
  };
}

module.exports = { DockApi, EngineError, demuxer, qs, enc };
