/*
  src/dock/build/buildkit.js — BuildKit for buildx and BuildKit-mode CLI builds.

  buildx's default engine driver talks to the engine over two hijacked
  HTTP/2 connections:
    POST /grpc     the BuildKit control API (Solve, Status, ListWorkers, …)
    POST /session  the client's session (build context, secrets, ssh, auth),
                   which BuildKit calls back into
  dock answers both with a stock buildkitd running on the Linux side:

    buildx ──/grpc (h2c)──► dock: HTTP/2 proxy ──► buildctl dial-stdio ──► buildkitd
    buildx ──/session────► dock: bytes ⇄ Control/Session stream ─────────► buildkitd

  buildkitd and its runc stay on the user's disk (~/.synz/dock/buildkit,
  sha256-pinned, downloaded on first use) and run from the shared folder, so
  the MicroVM image does not grow and nothing uses memory until a build runs.
  State lives on the data disk (/var/lib/tnc-dock/buildkit).

  The "image" exporter leaves results in buildkitd's own store. The proxy
  watches Solve: before the client hears that the build finished, the image
  is copied into dock's store, so running <tag> works right after.
*/

'use strict';

const fs     = require('fs');
const path   = require('path');
const http2  = require('http2');
const crypto = require('crypto');
const { Duplex } = require('stream');
const { spawnSync } = require('child_process');

const { parseReference } = require('../image/reference');
const { SESSION_HEADER_PREFIX, BUILDKIT_GRPC_PACKAGE, ENGINE_EXPORTER, BUILDKIT_RELEASES } = require('../api/wire');

const VERSION = 'v0.33.1';
// sha256 of the GitHub release assets buildkit-<VERSION>.linux-<arch>.tar.gz
const RELEASES = {
  arm64: '4e1ba91f139761f249a1fa6c71e632dfdbdafeda416176ecadefbb95225e56c4',
  amd64: '4e044bcd62a0c0bbe6a8c94d73989de2bfe4c04dbc0f9d6021cf96b72cd1d965',
};
const releaseUrl = arch => `${BUILDKIT_RELEASES}/${VERSION}/buildkit-${VERSION}.linux-${arch}.tar.gz`;

const ROOT    = '/var/lib/tnc-dock/buildkit';
const RUN_DIR = '/run/tnc-buildkit';
const ADDR    = `unix://${RUN_DIR}/buildkitd.sock`;
const CONTENT = `${ROOT}/runc-overlayfs/content/blobs/sha256`;

// busybox pgrep -x compares the whole argv[0]; this matches only processes whose argv[0] is a buildkitd
const BUILDKITD_ARGV0 = '^[^ ]*/buildkitd( |$)';
const SOLVE = `/${BUILDKIT_GRPC_PACKAGE}.Control/Solve`;
const SESSION = `/${BUILDKIT_GRPC_PACKAGE}.Control/Session`;

function httpError(status, message) {
  const err = new Error(message);
  err.statusCode = status;
  return err;
}

/* ── gRPC framing and the two protobuf messages the proxy reads ─────────── */

function varint(n) {
  const out = [];
  while (n > 127) { out.push((n & 127) | 128); n = Math.floor(n / 128); }
  out.push(n);
  return Buffer.from(out);
}

function readVarint(buf, pos) {
  let n = 0, mul = 1, b;
  do {
    if (pos >= buf.length) throw new Error('truncated protobuf');
    b = buf[pos++];
    n += (b & 127) * mul;
    mul *= 128;
  } while (b & 128);
  return [n, pos];
}

// Calls fn(field, wireType, value) for each field; value is a Buffer for length-delimited fields.
function eachField(buf, fn) {
  let pos = 0;
  while (pos < buf.length) {
    let key;
    [key, pos] = readVarint(buf, pos);
    const field = Math.floor(key / 8), wire = key & 7;
    if (wire === 0) { let v; [v, pos] = readVarint(buf, pos); fn(field, wire, v); }
    else if (wire === 2) { let len; [len, pos] = readVarint(buf, pos); fn(field, wire, buf.subarray(pos, pos + len)); pos += len; }
    else if (wire === 1) pos += 8;
    else if (wire === 5) pos += 4;
    else throw new Error(`unsupported protobuf wire type ${wire}`);
  }
}

// One gRPC message frame: flag 0 (uncompressed), 4-byte length, payload.
function grpcFrame(payload) {
  const head = Buffer.alloc(5);
  head.writeUInt32BE(payload.length, 1);
  return Buffer.concat([head, payload]);
}

// BytesMessage { bytes data = 1; }
const bytesMessage = data => Buffer.concat([Buffer.from([0x0a]), varint(data.length), data]);
function bytesMessageData(payload) {
  let data = Buffer.alloc(0);
  eachField(payload, (f, w, v) => { if (f === 1 && w === 2) data = v; });
  return data;
}

// Splits a gRPC byte stream into message payloads; keeps a partial frame for the next call.
class FrameReader {
  constructor() { this.buf = Buffer.alloc(0); }
  push(chunk) {
    this.buf = Buffer.concat([this.buf, chunk]);
    const out = [];
    while (this.buf.length >= 5) {
      const len = this.buf.readUInt32BE(1);
      if (this.buf.length < 5 + len) break;
      if (this.buf[0] !== 0) throw new Error('compressed gRPC messages are not supported');
      out.push(this.buf.subarray(5, 5 + len));
      this.buf = this.buf.subarray(5 + len);
    }
    return out;
  }
}

// SolveResponse { map<string,string> ExporterResponse = 1; }
function solveExporterResponse(payload) {
  const out = {};
  eachField(payload, (f, w, entry) => {
    if (f !== 1 || w !== 2) return;
    let k = '', v = '';
    eachField(entry, (ef, ew, ev) => {
      if (ew !== 2) return;
      if (ef === 1) k = ev.toString('utf8');
      if (ef === 2) v = ev.toString('utf8');
    });
    out[k] = v;
  });
  return out;
}

// Re-emits a message field by field; fn(field, wire, value) returns a replacement Buffer value or undefined.
function rewriteFields(buf, fn) {
  const out = [];
  let pos = 0;
  while (pos < buf.length) {
    const start = pos;
    let key;
    [key, pos] = readVarint(buf, pos);
    const field = Math.floor(key / 8), wire = key & 7;
    if (wire === 2) {
      let len;
      [len, pos] = readVarint(buf, pos);
      const value = buf.subarray(pos, pos + len);
      pos += len;
      const next = fn(field, wire, value);
      out.push(next === undefined ? buf.subarray(start, pos) : Buffer.concat([varint(key), varint(next.length), next]));
      continue;
    }
    if (wire === 0) [, pos] = readVarint(buf, pos);
    else if (wire === 1) pos += 8;
    else if (wire === 5) pos += 4;
    else throw new Error(`unsupported protobuf wire type ${wire}`);
    out.push(buf.subarray(start, pos));
  }
  return Buffer.concat(out);
}

/*
  Engine-API build clients ask for the engine's own exporter (ENGINE_EXPORTER),
  which a stock buildkitd does not have. It gets "image" instead (same attrs),
  and the proxy imports the result afterwards.
  A push (--push, push=true, or the "registry" exporter) is taken over too:
  buildkitd only stores the result, and dock pushes it with its own logins
  (every platform of a multi-platform build as one OCI index). plan, when
  given, receives { push, names }.
  SolveRequest: ExporterDeprecated = 3, ExporterAttrsDeprecated = 4,
  Exporters = 13 (Exporter.Type = 1, Exporter.Attrs = 2); map entries key = 1, value = 2.
*/
const ENGINE = Buffer.from(ENGINE_EXPORTER);
const IMAGE = Buffer.from('image');
const REGISTRY = Buffer.from('registry');
function rewriteSolveRequest(payload, plan = {}) {
  const enc = (field, s) => { const b = Buffer.from(s); return Buffer.concat([varint(field << 3 | 2), varint(b.length), b]); };
  const attr = entry => {
    let k = null, v = '';
    eachField(entry, (f, w, x) => { if (w === 2 && f === 1) k = x.toString('utf8'); if (w === 2 && f === 2) v = x.toString('utf8'); });
    if (k === 'name') plan.names = v;
    if (k === 'push' && /^(1|true)$/i.test(v)) { plan.push = true; return Buffer.concat([enc(1, 'push'), enc(2, 'false')]); }
    return undefined;
  };
  return rewriteFields(payload, (field, wire, value) => {
    if (field === 3 && value.equals(ENGINE)) return IMAGE;
    if (field === 3 && value.equals(REGISTRY)) { plan.push = true; return IMAGE; }
    if (field === 4) return attr(value);
    if (field === 13) {
      return rewriteFields(value, (f, w, v) => {
        if (f === 1 && v.equals(ENGINE)) return IMAGE;
        if (f === 1 && v.equals(REGISTRY)) { plan.push = true; return IMAGE; }
        if (f === 2) return attr(v);
        return undefined;
      });
    }
    return undefined;
  });
}

/*
  Sets values in a SolveResponse's ExporterResponse map (field 1, entries
  key = 1, value = 2). The engine's own exporter reports the image ID (config
  digest) as containerimage.digest, so `--iidfile` and running <id> agree.
*/
function setExporterResponse(payload, values) {
  const enc = (field, s) => { const b = Buffer.from(s); return Buffer.concat([varint(field << 3 | 2), varint(b.length), b]); };
  return rewriteFields(payload, (field, wire, entry) => {
    if (field !== 1) return undefined;
    let key = null;
    eachField(entry, (f, w, v) => { if (f === 1 && w === 2) key = v.toString('utf8'); });
    return key in values ? Buffer.concat([enc(1, key), enc(2, values[key])]) : undefined;
  });
}

// Session metadata exactly as the client sent it (repeated headers stay separate).
function sessionHeaders(rawHeaders) {
  const out = {};
  for (let i = 0; i + 1 < rawHeaders.length; i += 2) {
    const k = rawHeaders[i].toLowerCase();
    if (!k.startsWith(SESSION_HEADER_PREFIX)) continue;
    (out[k] ||= []).push(rawHeaders[i + 1]);
  }
  return out;
}

/* ── install (also used by `synz dock setup`) ───────────────────────── */

const buildKitDir = (home, arch) => path.join(home, 'buildkit', `${VERSION}-${arch}`);
const buildKitInstalled = dir => ['buildkitd', 'buildctl', 'runc'].every(b => fs.existsSync(path.join(dir, b)));

// Downloads the pinned release into dir (sha256-checked); keeps only buildkitd, buildctl and runc.
async function installBuildKit(dir, arch) {
  const sum = RELEASES[arch];
  if (!sum) throw httpError(501, `BuildKit is not available for linux/${arch}`);
  const parent = path.dirname(dir);
  fs.mkdirSync(parent, { recursive: true });
  const tmp = fs.mkdtempSync(path.join(parent, '.download-'));
  try {
    const tgz = path.join(tmp, 'buildkit.tar.gz');
    const res = await fetch(releaseUrl(arch));
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    fs.writeFileSync(tgz, Buffer.from(await res.arrayBuffer()));
    const got = crypto.createHash('sha256').update(fs.readFileSync(tgz)).digest('hex');
    if (got !== sum) throw new Error(`sha256 mismatch for ${path.basename(releaseUrl(arch))}: ${got}`);
    const out = path.join(tmp, 'bin');
    fs.mkdirSync(out);
    const x = spawnSync('tar', ['-xzf', tgz, '-C', out, '--strip-components=1', 'bin/buildkitd', 'bin/buildctl', 'bin/buildkit-runc'], { encoding: 'utf8' });
    if (x.status !== 0) throw new Error(`unpacking: ${(x.stderr || '').trim()}`);
    // buildkitd looks for "runc" on PATH
    fs.renameSync(path.join(out, 'buildkit-runc'), path.join(out, 'runc'));
    fs.rmSync(dir, { recursive: true, force: true });
    fs.renameSync(out, dir);
  } catch (err) {
    throw httpError(err.statusCode || 500, `could not install BuildKit ${VERSION}: ${err.message}`);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

/* ── buildkitd on the Linux side ────────────────────────────────────────── */

class BuildKit {
  constructor(engine) {
    this.engine = engine;
    this.arch = engine.linuxArch();
    this.binDir = buildKitDir(engine.paths.home, this.arch);
    this._starting = null;
    this._emulated = null;
  }

  get host() { return this.engine.host; }

  async _download() {
    await installBuildKit(this.binDir, this.arch);
  }

  _installed() {
    return buildKitInstalled(this.binDir);
  }

  _bin(name) { return `${this.host.guestPath(this.binDir)}/${name}`; }

  // Running, answering, and started from this install (an older or moved one is replaced).
  async _running() {
    const r = await this.host.run(['sh', '-c', 'test -S "$1/buildkitd.sock" && ! test -e "$1/exit" && test "$(cat "$1/bin" 2>/dev/null)" = "$2"',
      'dock', RUN_DIR, this.host.guestPath(this.binDir)]);
    if (r.code !== 0) return false;
    const probe = await this.host.run([this._bin('buildctl'), '--addr', ADDR, '--timeout', '5', 'debug', 'workers']);
    if (probe.code !== 0) return false;
    // buildkitd reads the CPUs it can run at start: one started before emulation was on must restart
    return !this._emulated || probe.stdout.includes(`linux/${this._emulated}`);
  }

  // Turns on running the other CPU's binaries (Rosetta 2 on Apple Silicon) so builds for
  // --platform linux/amd64 work. Best effort: without it builds for this CPU still work.
  async _emulate() {
    this._emulated = null;
    if (this.host.kind !== 'vm' || this.engine.emulation.hostArch() !== 'arm64') return;
    try {
      await this.engine.emulation.ensure('amd64');
      this._emulated = 'amd64';
    } catch (err) {
      this.engine.log(`buildkit: linux/amd64 builds unavailable: ${err.message}`);
    }
  }

  // Installs (first use) and starts buildkitd if it is not running. Safe to call concurrently.
  async ready() {
    await this.engine.ready();
    await this._emulate();
    if (this._installed() && await this._running()) return;
    if (!this._starting) this._starting = this._start().finally(() => { this._starting = null; });
    return this._starting;
  }

  async _start() {
    if (!this._installed()) {
      this.engine.log(`installing BuildKit ${VERSION} (linux/${this.arch})`);
      await this._download();
    }
    if (await this._running()) return;
    this.engine.log(`starting buildkitd ${VERSION}`);
    const { shim } = this.host.binaries();
    // A buildkitd that stopped answering still holds the state lock: end it first.
    await this.host.run(['sh', '-c', 'p="$3"; pkill -f "$p"; for i in 1 2 3 4 5 6 7 8 9 10; do pgrep -f "$p" >/dev/null || break; sleep 0.5; done; pkill -9 -f "$p"; rm -rf "$1"; mkdir -p "$1" "$2"',
      'dock', RUN_DIR, ROOT, BUILDKITD_ARGV0]);
    await this.host.run(['sh', '-c', 'printf "%s\n" "$2" > "$1/bin"', 'dock', RUN_DIR, this.host.guestPath(this.binDir)]);
    // tnc-shim backgrounds itself and supervises buildkitd like a container (log + exit file).
    // env from PATH: it is /usr/bin/env on Alpine and other hosts without a /bin → /usr/bin link
    await this.host.check([shim, '--log', `${ROOT}/buildkitd.log`, '--exit', `${RUN_DIR}/exit`, '--',
      'env', `PATH=${this.host.guestPath(this.binDir)}:/usr/sbin:/usr/bin:/sbin:/bin`,
      this._bin('buildkitd'), '--root', ROOT, '--addr', ADDR,
      '--oci-worker-binary', 'runc', '--oci-worker-net', 'host', '--containerd-worker', 'false',
      // its own CPU probe does not see Rosetta: name the CPUs, binfmt runs the other one
      ...(this._emulated ? ['--oci-worker-platform', `linux/${this.arch}`, '--oci-worker-platform', `linux/${this._emulated}`] : [])]);
    for (let i = 0; i < 100; i++) {
      if (await this._running()) {
        this.engine.log(`buildkitd ${VERSION} running`);
        return;
      }
      await new Promise(r => setTimeout(r, 200));
    }
    const log = await this.host.run(['tail', '-c', '20000', `${ROOT}/buildkitd.log`]);
    const lines = log.stdout.split('\n').map(l => { try { return JSON.parse(l).log.trim(); } catch (_) { return ''; } });
    const reason = lines.filter(l => /^(buildkitd:|time=.*level=(error|fatal))/.test(l)).pop() || lines.filter(Boolean).pop() || 'no log output';
    throw httpError(500, `buildkitd did not start: ${reason.slice(0, 500)}`);
  }

  // A byte stream to buildkitd's socket (one per HTTP/2 connection).
  connect() {
    const proc = this.host.spawn([this._bin('buildctl'), '--addr', ADDR, 'dial-stdio']);
    const duplex = new Duplex({
      read() {},
      write(chunk, enc, cb) { proc.write(chunk); cb(); },
      final(cb) { proc.end(); cb(); },
      destroy(err, cb) { proc.kill('SIGTERM'); cb(err); },
    });
    proc.stdout.on('data', d => duplex.push(d));
    proc.stdout.on('end', () => duplex.push(null));
    proc.stderr.on('data', d => this.engine.log(`buildctl dial-stdio: ${String(d).trim()}`));
    proc.exited.then(() => duplex.push(null));
    return duplex;
  }

  _client() {
    const sock = this.connect();
    const client = http2.connect('http://buildkitd', { createConnection: () => sock });
    client.on('error', err => this.engine.log(`buildkitd connection: ${err.message}`));
    client.on('close', () => sock.destroy());
    return client;
  }

  /* ── /session: raw bytes ⇄ Control/Session stream ─────────────────────── */

  async session(conn, rawHeaders) {
    await this.ready();
    const client = this._client();
    const up = client.request({
      ':method': 'POST', ':path': SESSION,
      'content-type': 'application/grpc', te: 'trailers',
      ...sessionHeaders(rawHeaders),
    });
    const frames = new FrameReader();
    up.on('data', chunk => {
      for (const payload of frames.push(chunk)) conn.write(bytesMessageData(payload));
    });
    conn.onData(d => up.write(grpcFrame(bytesMessage(Buffer.from(d)))));
    conn.onEnd(() => up.end());
    await new Promise(resolve => {
      const done = () => { client.close(); conn.end(); resolve(); };
      up.on('close', done);
      up.on('error', done);
      conn.onClose(() => { up.close(); done(); });
    });
  }

  /* ── /grpc: HTTP/2 proxy that imports images when a Solve finishes ────── */

  async grpc(socket) {
    await this.ready();
    const client = this._client();
    const server = http2.createServer();
    server.on('stream', (stream, headers) => this._proxyStream(client, stream, headers));
    server.on('sessionError', err => this.engine.log(`buildkit proxy: ${err.message}`));
    await new Promise(resolve => {
      socket.on('close', resolve);
      server.emit('connection', socket);
      socket.resume();
    });
    client.close();
  }

  _proxyStream(client, stream, headers) {
    const fwd = {};
    for (const [k, v] of Object.entries(headers)) {
      if (k === ':authority' || k === ':scheme' || k === 'connection') continue;
      fwd[k] = v;
    }
    const up = client.request(fwd);
    const isSolve = headers[':path'] === SOLVE;
    const plan = {};
    let trailers = {};
    if (isSolve) {
      const req = [];
      stream.on('data', c => req.push(c));
      stream.on('end', () => {
        try {
          const frames = new FrameReader().push(Buffer.concat(req));
          up.end(Buffer.concat(frames.map(f => grpcFrame(rewriteSolveRequest(f, plan)))));
        } catch (err) {
          this.engine.log(`buildkit solve request: ${err.message}`);
          up.close(http2.constants.NGHTTP2_INTERNAL_ERROR);
        }
      });
    } else {
      stream.pipe(up);
    }
    up.on('trailers', t => { trailers = t; });
    up.on('response', (h, flags) => {
      const out = { ...h };
      if (flags & http2.constants.NGHTTP2_FLAG_END_STREAM || h['grpc-status'] !== undefined) {
        stream.respond(out, { endStream: true });  // trailers-only reply (an error)
        return;
      }
      stream.respond(out, { waitForTrailers: true });
      stream.on('wantTrailers', () => stream.sendTrailers(trailers));
      if (!isSolve) { up.pipe(stream); return; }
      const chunks = [];
      up.on('data', c => chunks.push(c));
      up.on('end', async () => {
        let body = Buffer.concat(chunks);
        try {
          if (String(trailers['grpc-status']) === '0') {
            const [payload] = new FrameReader().push(body);
            const resp = payload ? solveExporterResponse(payload) : {};
            const imported = payload && await this.importResult(resp, { all: true });
            if (imported && plan.push) {
              const digest = await this.pushResult(imported, plan.names || resp['image.name'] || '');
              body = grpcFrame(setExporterResponse(payload, { 'containerimage.digest': digest }));
            } else if (imported) {
              body = grpcFrame(setExporterResponse(payload, { 'containerimage.digest': imported.id }));
            }
          }
        } catch (err) {
          this.engine.log(`buildkit import: ${err.stack || err.message}`);
          trailers = { 'grpc-status': '13', 'grpc-message': encodeURIComponent(`dock: ${err.message}`) };
          return stream.end();
        }
        stream.end(body);
      });
    });
    up.on('error', () => stream.close(http2.constants.NGHTTP2_INTERNAL_ERROR));
    stream.on('error', () => up.close());
    stream.on('close', () => { if (!up.closed) up.close(); });
  }

  /* ── results → dock's image store ─────────────────────────────────────── */

  async _blobText(digest) {
    const hex = digest.replace(/^sha256:/, '');
    if (!/^[0-9a-f]{64}$/.test(hex)) throw new Error(`bad digest ${digest}`);
    const r = await this.host.run(['cat', `${CONTENT}/${hex}`]);
    if (r.code !== 0) throw new Error(`BuildKit has no blob ${digest}`);
    return r.stdout;
  }

  /*
    Copies an image the "image" exporter produced into dock's store. resp is
    the Solve exporter response; without containerimage.digest (other
    exporters: local, tar) there is nothing to import. A multi-platform
    result is an index: the image for this machine gets the tags; with all,
    the other platforms are imported too (untagged) and listed in .platforms.
  */
  async importResult(resp, { all = false } = {}) {
    const top = resp['containerimage.digest'];
    if (!top) return null;
    const manifest = JSON.parse(await this._blobText(top));
    if (!manifest.manifests) return this._importManifest(resp, manifest, top, true);
    const images = manifest.manifests.filter(m => m.platform && m.platform.architecture !== 'unknown');   // not attestations
    const arch = this.arch;
    const mine = images.find(m => m.platform.os === 'linux' && m.platform.architecture === arch) || images[0];
    if (!mine) throw new Error('the built index has no image manifest');
    const saved = await this._importManifest(resp, JSON.parse(await this._blobText(mine.digest)), mine.digest, true);
    saved.platforms = [{ image: saved, platform: mine.platform }];
    if (all) {
      for (const m of images) {
        if (m === mine) continue;
        const other = await this._importManifest(resp, JSON.parse(await this._blobText(m.digest)), m.digest, false);
        saved.platforms.push({ image: other, platform: m.platform });
      }
    }
    return saved;
  }

  /*
    Pushes an imported result to each name: one platform as an image, several
    as an OCI index. Returns the digest of the last manifest pushed.
  */
  async pushResult(imported, names) {
    const list = String(names).split(',').map(s => s.trim()).filter(Boolean);
    if (!list.length) throw new Error('push needs a name: build with -t registry/repo:tag');
    const platforms = imported.platforms || [{ image: imported }];
    let digest = imported.id;
    for (const name of list) {
      this.engine.log(`buildkit: pushing ${name} (${platforms.length} platform${platforms.length === 1 ? '' : 's'})`);
      if (platforms.length > 1) digest = (await this.engine.pushIndex(name, platforms.map(p => p.image.id))).digest;
      else digest = (await this.engine.push(name, null))[0]?.digest || digest;
    }
    return digest;
  }

  async _importManifest(resp, manifest, manifestDigest, tagged) {
    const configText = await this._blobText(manifest.config.digest);
    const config = JSON.parse(configText);
    const layers = (manifest.layers || []).map(l => ({ digest: l.digest, size: l.size, mediaType: l.mediaType }));

    // Layer blobs go straight from BuildKit's content store into dock's blob folder.
    const blobs = this.engine.paths.blobs;
    const missing = [manifest.config.digest, ...layers.map(l => l.digest)]
      .map(d => d.replace(/^sha256:/, ''))
      .filter(hex => !fs.existsSync(path.join(blobs, hex)));
    if (missing.length) {
      await this.host.check(['sh', '-c', 'src="$1"; dst="$2"; shift 2; for h; do cp "$src/$h" "$dst/.$h.tmp" && mv "$dst/.$h.tmp" "$dst/$h"; done',
        'dock', CONTENT, this.host.guestPath(blobs), ...missing]);
    }

    const tags = [];
    for (const name of (tagged ? (resp['image.name'] || '') : '').split(',').map(s => s.trim()).filter(Boolean)) {
      try {
        const ref = parseReference(name);
        if (ref.tagged) tags.push(ref.tagged);
      } catch (_) {}
    }
    const id = manifest.config.digest;
    const saved = this.engine.store.saveImage({
      id, repoTags: tags, repoDigests: [], digest: null,
      size: layers.reduce((a, l) => a + (l.size || 0), 0),
      layers, config, architecture: config.architecture, os: config.os,
      createdAt: Date.parse(config.created) || Date.now(),
    });
    for (const t of tags) this.engine.emitEvent('image', 'tag', saved.id, { name: t });
    this.engine.log(`buildkit: imported ${id.slice(7, 19)} (${manifestDigest.slice(7, 19)}) ${tags.join(' ')}`);
    return saved;
  }
}

module.exports = {
  BuildKit, VERSION, RELEASES, installBuildKit, buildKitDir, buildKitInstalled,
  // exported for tests
  grpcFrame, bytesMessage, bytesMessageData, FrameReader, solveExporterResponse, sessionHeaders, varint, rewriteSolveRequest, setExporterResponse,
};
