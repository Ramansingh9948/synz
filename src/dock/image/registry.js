/*
  src/dock/image/registry.js — OCI Distribution (registry v2) client: pull, push, login.

  - Auth follows the WWW-Authenticate challenge: Bearer tokens from the realm
    (anonymous, or with the stored login sent as Basic credentials), or plain
    Basic auth, so it works with any spec-compliant registry (the public
    default registry, ghcr.io, quay.io, a registry:2 container, ...).
  - Push: HEAD each blob to skip what the registry has, mount across
    repositories when the image came from the same registry, otherwise
    POST an upload, then send it: small blobs in one PUT, large ones in
    chunks (PATCH with Content-Range) that resume after a dropped connection
    from the offset the registry reports; then PUT the manifest.
  - Downloads that break off resume with a Range request.
  - Loopback registries (localhost:5000) speak plain HTTP; other hosts only
    when listed in TNC_DOCK_INSECURE_REGISTRIES.
  - Multi-arch: picks linux/<arch> from an image index (default: the Linux host's; --platform picks another).
  - Every blob is verified against its sha256 digest before it is kept.
  - Blobs are content-addressed on disk, so a layer shared by two images is
    downloaded once.
*/

'use strict';

const { tlsFetch, caFor } = require('./certs');

const fs     = require('fs');
const path   = require('path');
const crypto = require('crypto');
const { Readable } = require('stream');
const { MANIFEST_LIST_V2, MANIFEST_V2, DEFAULT_REGISTRY_HOST, DEFAULT_REGISTRY_API } = require('../api/wire');

const MEDIA = {
  OCI_INDEX:     'application/vnd.oci.image.index.v1+json',
  OCI_MANIFEST:  'application/vnd.oci.image.manifest.v1+json',
  OCI_CONFIG:    'application/vnd.oci.image.config.v1+json',
  OCI_LAYER:     'application/vnd.oci.image.layer.v1.tar',
  OCI_LAYER_GZIP: 'application/vnd.oci.image.layer.v1.tar+gzip',
  OCI_LAYER_ZSTD: 'application/vnd.oci.image.layer.v1.tar+zstd',
  V2_LIST:       MANIFEST_LIST_V2,
  V2_MANIFEST:   MANIFEST_V2,
};
const UPLOAD_RETRIES = 5;
const DOWNLOAD_RETRIES = 5;
const sleep = ms => new Promise(r => setTimeout(r, ms));
// TNC_DOCK_UPLOAD_CHUNK (bytes) changes the chunk size, default 16 MiB
const uploadChunkSize = () => Math.max(1 << 16, Number(process.env.SYNZ_UPLOAD_CHUNK || process.env.SYNZ_DOCK_UPLOAD_CHUNK || process.env.TNC_DOCK_UPLOAD_CHUNK) || 16 << 20);
const ACCEPT = [MEDIA.OCI_INDEX, MEDIA.V2_LIST, MEDIA.OCI_MANIFEST, MEDIA.V2_MANIFEST].join(', ');

function httpError(status, message) {
  const err = new Error(message);
  err.statusCode = status;
  return err;
}

/*
  Parses a WWW-Authenticate header:
    Bearer realm="https://auth.example/token",service="reg",scope="repository:a/b:pull"
    Basic realm="Registry"
  → { scheme: 'bearer' | 'basic', realm, service, scope, … } or null.
*/
function parseAuthenticate(header) {
  const m = /^\s*(Bearer|Basic)\b\s*(.*)$/i.exec(header || '');
  if (!m) return null;
  const out = { scheme: m[1].toLowerCase() };
  for (const [, k, quoted, bare] of m[2].matchAll(/([\w-]+)\s*=\s*(?:"((?:[^"\\]|\\.)*)"|([^\s,]+))/g)) {
    out[k.toLowerCase()] = quoted !== undefined ? quoted.replace(/\\(.)/g, '$1') : bare;
  }
  if (out.scheme === 'bearer' && !out.realm) return null;
  return out;
}

// Bearer-only view kept for callers that only care about token auth.
function parseChallenge(header) {
  const c = parseAuthenticate(header);
  return c && c.scheme === 'bearer' ? c : null;
}

/*
  A host with a trusted certificate in certs.d is HTTPS, verified against it.
  Plain-HTTP registries: loopback hosts (a registry container on this machine),
  hosts listed in TNC_DOCK_INSECURE_REGISTRIES (comma separated) or in the
  insecureRegistries setting, and mirrors configured with an http:// URL.
  Everything else is HTTPS only.
*/
function registryScheme(host, env = process.env, cfg = null) {
  if (caFor(host)) return 'https';        // its own certificate is trusted (certs.js)
  const name = host.replace(/:\d+$/, '').replace(/^\[|\]$/g, '');
  if (name === 'localhost' || name.endsWith('.localhost') || name === '::1' || /^127\./.test(name)) return 'http';
  const extra = (env.SYNZ_INSECURE_REGISTRIES || env.SYNZ_DOCK_INSECURE_REGISTRIES || env.TNC_DOCK_INSECURE_REGISTRIES || '').split(',').map(s => s.trim().toLowerCase()).filter(Boolean);
  const c = cfg || require('../config').readConfig();
  extra.push(...(c.insecureRegistries || []).map(s => String(s).toLowerCase()));
  for (const m of c.registryMirrors || []) if (/^http:\/\//i.test(m)) extra.push(new URL(m).host.toLowerCase());
  return extra.includes(host.toLowerCase()) || extra.includes(name.toLowerCase()) ? 'http' : 'https';
}

/*
  Mirrors for the public default registry, from the registryMirrors setting:
  "https://mirror.gcr.io" → "mirror.gcr.io". Other registries have none.
*/
function mirrorsFor(ref, cfg = require('../config').readConfig()) {
  if (ref.domain !== DEFAULT_REGISTRY_HOST) return [];
  return (cfg.registryMirrors || []).map(m => {
    try { return new URL(/^[a-z]+:\/\//i.test(m) ? m : `https://${m}`).host; } catch (_) { return null; }
  }).filter(Boolean);
}

const basic = c => 'Basic ' + Buffer.from(`${c.username}:${c.password}`).toString('base64');

class RegistryClient {
  /*
    ref: a parsed reference (only apiHost and path are used).
    credentials: { username, password } or null for anonymous access.
    actions: what this client needs on ref.path (pull, push).
    mountFrom: other repositories on the same registry blobs may be mounted from.
  */
  constructor(ref, { userAgent = 'synz-dock', credentials = null, actions = ['pull'], mountFrom = [] } = {}) {
    this.ref = ref;
    this.origin = `${registryScheme(ref.apiHost)}://${ref.apiHost}`;
    this.base = `${this.origin}/v2/${ref.path}`;
    this.userAgent = userAgent;
    this.credentials = credentials;
    this.scopes = ref.path ? [`repository:${ref.path}:${actions.join(',')}`, ...mountFrom.map(p => `repository:${p}:pull`)] : [];
    this.authorization = null;
    this.token = null;
  }

  get name() { return this.ref.familiarName || this.ref.apiHost; }

  async _authenticate(challenge) {
    if (challenge.scheme === 'basic') {
      if (!this.credentials) throw httpError(401, `${this.ref.apiHost} requires a login: run synz login ${this.ref.domain || this.ref.apiHost}`);
      this.authorization = basic(this.credentials);
      return;
    }
    const url = new URL(challenge.realm);
    if (challenge.service) url.searchParams.set('service', challenge.service);
    const scopes = new Set(this.scopes);
    for (const s of (challenge.scope || '').split(' ').filter(Boolean)) scopes.add(s);
    for (const s of scopes) url.searchParams.append('scope', s);
    const headers = { 'User-Agent': this.userAgent };
    if (this.credentials) headers.Authorization = basic(this.credentials);
    const res = await tlsFetch(url, { headers });
    if (res.status === 401 || res.status === 403) {
      await res.body?.cancel();
      throw httpError(401, this.credentials
        ? `unauthorized: incorrect username or password for ${this.ref.apiHost}`
        : `${this.name} needs a login (HTTP ${res.status}): run synz login ${this.ref.domain || this.ref.apiHost}`);
    }
    if (!res.ok) {
      await res.body?.cancel();
      throw httpError(502, `registry auth failed for ${this.name}: HTTP ${res.status}`);
    }
    const body = await res.json().catch(() => ({}));
    this.token = body.token || body.access_token;
    if (!this.token) throw httpError(502, `registry auth for ${this.name} returned no token`);
    this.authorization = `Bearer ${this.token}`;
  }

  /*
    One request with auth: on a 401 it answers the challenge once and retries.
    body may be a function returning a fresh body (streams cannot be replayed).
    Returns the Response; callers judge the status.
  */
  async request(method, url, { headers = {}, body, retried = false } = {}) {
    const init = {
      method,
      headers: { 'User-Agent': this.userAgent, ...headers, ...(this.authorization ? { Authorization: this.authorization } : {}) },
      redirect: 'follow',
    };
    if (body !== undefined) {
      init.body = typeof body === 'function' ? body() : body;
      if (init.body && typeof init.body[Symbol.asyncIterator] === 'function') init.duplex = 'half';
    }
    const res = await tlsFetch(url, init);
    if (res.status === 401 && !retried) {
      const challenge = parseAuthenticate(res.headers.get('www-authenticate'));
      await res.body?.cancel();
      if (challenge) {
        await this._authenticate(challenge);
        return this.request(method, url, { headers, body, retried: true });
      }
      return res;
    }
    return res;
  }

  async _get(url, headers = {}) {
    const denied = () => httpError(404, `pull access denied for ${this.name}, repository does not exist or may require authentication` +
      (this.credentials ? '' : `: run synz login ${this.ref.domain}`));
    let res;
    try {
      res = await this.request('GET', url, { headers });
    } catch (err) {
      if (err.statusCode === 401 && !this.credentials) throw denied();   // anonymous token refused
      throw err;
    }
    if (res.status === 401 || res.status === 403 || res.status === 404) {
      await res.body?.cancel();
      throw denied();
    }
    if (!res.ok) {
      await res.body?.cancel();
      throw httpError(502, `registry error for ${this.name}: HTTP ${res.status}`);
    }
    return res;
  }

  async manifest(reference) {
    const res = await this._get(`${this.base}/manifests/${reference}`, { Accept: ACCEPT });
    const raw = Buffer.from(await res.arrayBuffer());
    const digest = 'sha256:' + crypto.createHash('sha256').update(raw).digest('hex');
    if (reference.startsWith('sha256:') && digest !== reference) {
      throw httpError(502, `manifest digest mismatch for ${this.ref.familiarName}: expected ${reference}, got ${digest}`);
    }
    const body = JSON.parse(raw.toString('utf8'));
    return { body, digest, size: raw.length, mediaType: body.mediaType || res.headers.get('content-type') };
  }

  // Downloads a blob to dest (verifying its digest); calls onProgress(bytes, total).
  // A connection that breaks off is picked up where it stopped (Range), a few times.
  async blob(digest, dest, size, onProgress) {
    if (fs.existsSync(dest) && fs.statSync(dest).size === size) return false;
    const tmp = `${dest}.${crypto.randomBytes(6).toString('hex')}.part`;  // unique: parallel pulls may share layers
    let hash = crypto.createHash('sha256');
    let out = fs.createWriteStream(tmp);
    let done = 0;
    let lastReport = 0;
    try {
      for (let attempt = 0; ; attempt++) {
        try {
          const res = await this._get(`${this.base}/blobs/${digest}`, done ? { Range: `bytes=${done}-` } : {});
          if (done && res.status !== 206) {
            // the registry sent the whole blob again: start over
            await new Promise(r => out.end(r));
            out = fs.createWriteStream(tmp);
            hash = crypto.createHash('sha256');
            done = 0;
          }
          for await (const chunk of Readable.fromWeb(res.body)) {
            hash.update(chunk);
            done += chunk.length;
            if (!out.write(chunk)) await new Promise(r => out.once('drain', r));
            if (onProgress && Date.now() - lastReport > 100) { lastReport = Date.now(); onProgress(done, size); }
          }
          break;
        } catch (err) {
          if (err.statusCode || attempt >= DOWNLOAD_RETRIES || (size && done >= size)) throw err;
          await sleep(500 * 2 ** attempt);
        }
      }
      await new Promise((resolve, reject) => out.end(err => err ? reject(err) : resolve()));
      const got = 'sha256:' + hash.digest('hex');
      if (got !== digest) throw httpError(502, `blob digest mismatch: expected ${digest}, got ${got}`);
      fs.renameSync(tmp, dest);
      onProgress?.(done, size);
      return true;
    } catch (err) {
      out.destroy();
      fs.rmSync(tmp, { force: true });
      throw err;
    }
  }

  /* ── push ────────────────────────────────────────────────────────────── */

  _pushDenied(res) {
    return httpError(res.status === 404 ? 404 : 403,
      `denied: requested access to ${this.name} is denied (HTTP ${res.status})` +
      (this.credentials ? '' : `; log in first: synz login ${this.ref.domain}`));
  }

  async _expect(res, ok, what) {
    if (ok.includes(res.status)) return res;
    let detail = '';
    try { const b = await res.json(); detail = b?.errors?.[0]?.message ? `: ${b.errors[0].message}` : ''; } catch (_) {}
    if (res.status === 401 || res.status === 403) throw this._pushDenied(res);
    throw httpError(502, `${what} failed for ${this.name}: HTTP ${res.status}${detail}`);
  }

  async hasBlob(digest) {
    const res = await this.request('HEAD', `${this.base}/blobs/${digest}`);
    await res.body?.cancel();
    if (res.status === 200) return true;
    if (res.status === 404) return false;
    await this._expect(res, [200, 404], 'blob check');
    return false;
  }

  // Cross-repository mount. Returns true when mounted, else the upload URL the registry opened instead (or null).
  async mountBlob(digest, from) {
    const res = await this.request('POST', `${this.base}/blobs/uploads/?mount=${encodeURIComponent(digest)}&from=${encodeURIComponent(from)}`);
    await res.body?.cancel();
    if (res.status === 201) return true;
    if (res.status === 202 && res.headers.get('location')) return new URL(res.headers.get('location'), this.origin);
    return null;
  }

  async startUpload() {
    const res = await this._expect(await this.request('POST', `${this.base}/blobs/uploads/`), [202], 'upload start');
    await res.body?.cancel();
    const loc = res.headers.get('location');
    if (!loc) throw httpError(502, `registry ${this.ref.apiHost} gave no upload location`);
    return new URL(loc, this.origin);
  }

  /*
    Sends file to an open upload session; onProgress(bytes, total). Blobs up to
    one chunk go in a single PUT. Larger ones go in chunks; when a chunk fails
    the session's offset is read back (GET → Range) and the upload goes on from
    there, so a dropped connection costs at most one chunk. A registry that
    refuses chunks gets the blob in one PUT. Returns the session URL used.
  */
  async uploadBlob(uploadUrl, digest, file, size, onProgress) {
    const chunk = uploadChunkSize();
    if (size > chunk) {
      try { return await this._uploadChunked(uploadUrl, digest, file, size, chunk, onProgress); }
      catch (err) {
        if (!err.chunksRefused) throw err;
        uploadUrl = await this.startUpload();
      }
    }
    for (let attempt = 0; ; attempt++) {
      try { await this._uploadWhole(uploadUrl, digest, file, size, onProgress); return uploadUrl; }
      catch (err) {
        if (err.statusCode || attempt >= UPLOAD_RETRIES) throw err;
        await sleep(500 * 2 ** attempt);
        uploadUrl = await this.startUpload();
      }
    }
  }

  async _uploadWhole(uploadUrl, digest, file, size, onProgress) {
    const url = new URL(uploadUrl);
    url.searchParams.set('digest', digest);
    const body = () => (async function* () {
      let done = 0;
      let last = 0;
      for await (const chunk of fs.createReadStream(file, { highWaterMark: 1 << 20 })) {
        done += chunk.length;
        if (onProgress && Date.now() - last > 100) { last = Date.now(); onProgress(done, size); }
        yield chunk;
      }
    })();
    const res = await this.request('PUT', url, {
      headers: { 'Content-Type': 'application/octet-stream', 'Content-Length': String(size) },
      body,
    });
    await this._expect(res, [201, 204], 'blob upload');
    await res.body?.cancel();
    onProgress?.(size, size);
  }

  async _uploadChunked(uploadUrl, digest, file, size, chunk, onProgress) {
    let url = new URL(uploadUrl);
    let offset = 0;
    let failures = 0;
    const fd = fs.openSync(file, 'r');
    try {
      while (offset < size) {
        const end = Math.min(offset + chunk, size);
        const buf = Buffer.alloc(end - offset);
        fs.readSync(fd, buf, 0, buf.length, offset);
        let res;
        try {
          res = await this.request('PATCH', url, {
            headers: { 'Content-Type': 'application/octet-stream', 'Content-Length': String(buf.length), 'Content-Range': `${offset}-${end - 1}` },
            body: buf,
          });
        } catch (err) {
          if (err.statusCode || ++failures > UPLOAD_RETRIES) throw err;
          await sleep(500 * 2 ** (failures - 1));
          ({ url, offset } = await this._resumePoint(url));
          continue;
        }
        if (res.status === 202) {
          await res.body?.cancel();
          if (res.headers.get('location')) url = new URL(res.headers.get('location'), this.origin);
          const range = /^(?:bytes=)?0-(\d+)$/.exec(res.headers.get('range') || '');
          offset = range ? Number(range[1]) + 1 : end;
          onProgress?.(offset, size);
          failures = 0;
          continue;
        }
        if (offset === 0 && [400, 405, 413, 416, 501].includes(res.status)) {
          await res.body?.cancel();
          const err = new Error('chunked uploads refused');
          err.chunksRefused = true;
          throw err;
        }
        if (res.status >= 500 && ++failures <= UPLOAD_RETRIES) {
          await res.body?.cancel();
          await sleep(500 * 2 ** (failures - 1));
          ({ url, offset } = await this._resumePoint(url));
          continue;
        }
        await this._expect(res, [202], 'blob upload');
      }
    } finally {
      fs.closeSync(fd);
    }
    const done = new URL(url);
    done.searchParams.set('digest', digest);
    const res = await this.request('PUT', done, { headers: { 'Content-Length': '0' }, body: Buffer.alloc(0) });
    await this._expect(res, [201, 204], 'blob upload');
    await res.body?.cancel();
    onProgress?.(size, size);
    return url;
  }

  // Where an interrupted upload session stands: GET on it answers 204 with Range: 0-<last byte>.
  async _resumePoint(url) {
    const res = await this.request('GET', url);
    await res.body?.cancel();
    if (res.status === 404) throw httpError(502, `the registry dropped the upload session for ${this.name}; push again`);
    await this._expect(res, [200, 204], 'upload status');
    const range = /^(?:bytes=)?0-(\d+)$/.exec(res.headers.get('range') || '');
    return { url: res.headers.get('location') ? new URL(res.headers.get('location'), this.origin) : url, offset: range ? Number(range[1]) + 1 : 0 };
  }

  async putManifest(reference, raw, mediaType) {
    const res = await this.request('PUT', `${this.base}/manifests/${reference}`, {
      headers: { 'Content-Type': mediaType }, body: raw,
    });
    await this._expect(res, [200, 201], 'manifest upload');
    await res.body?.cancel();
  }

  // Login check: GET /v2/ with the credentials. Throws 401 when they are rejected.
  async verify() {
    const res = await this.request('GET', `${this.origin}/v2/`);
    await res.body?.cancel();
    if (res.status === 401 || res.status === 403) throw httpError(401, `unauthorized: incorrect username or password for ${this.ref.apiHost}`);
    if (!res.ok) throw httpError(502, `login to ${this.ref.apiHost} failed: HTTP ${res.status}`);
  }
}

const shortId = digest => digest.replace(/^sha256:/, '').slice(0, 12);

function pickPlatform(index, arch, ref, variant) {
  const candidates = (index.manifests || []).filter(m =>
    m.platform && m.platform.os === 'linux' && m.platform.architecture === arch &&
    (variant ? (m.platform.variant || (arch === 'arm64' ? 'v8' : '')) === variant
             : (arch !== 'arm64' || !m.platform.variant || m.platform.variant === 'v8')));
  if (candidates.length === 0) {
    const want = ['linux', arch, variant].filter(Boolean).join('/');
    const have = (index.manifests || []).filter(m => m.platform && m.platform.architecture !== 'unknown')
      .map(m => [m.platform.os, m.platform.architecture, m.platform.variant].filter(Boolean).join('/')).join(', ');
    throw httpError(404, `no matching manifest for ${want} in the manifest list entries for ${ref.familiar} (available: ${have})`);
  }
  return candidates[0];
}

/*
  Pulls ref into blobsDir. Returns the image record to store.
  progress(msg) receives engine-API style progress objects.
*/
async function pullImage(ref, { blobsDir, arch, variant, credentials = null, progress = () => {} }) {
  fs.mkdirSync(blobsDir, { recursive: true });
  let client = new RegistryClient(ref, { credentials });
  progress({ status: `Pulling from ${ref.familiarName}`, id: ref.tag || ref.digest });

  // Mirrors first (anonymous, as mirrors serve public images); the registry itself when none has it.
  let top = null;
  for (const host of mirrorsFor(ref)) {
    const mirror = new RegistryClient({ ...ref, apiHost: host }, {});
    try {
      top = await mirror.manifest(ref.digest || ref.tag);
      client = mirror;
      break;
    } catch (_) { /* next mirror, then the registry */ }
  }
  if (!top) top = await client.manifest(ref.digest || ref.tag);
  const repoDigest = `${ref.familiarName}@${top.digest}`;
  let manifest = top;
  if (top.body.manifests) {
    const entry = pickPlatform(top.body, arch, ref, variant);
    manifest = await client.manifest(entry.digest);
  }
  if (!manifest.body.config || !Array.isArray(manifest.body.layers)) {
    throw httpError(502, `unsupported manifest type ${manifest.mediaType} for ${ref.familiar}`);
  }

  const blobPath = d => path.join(blobsDir, d.replace(/^sha256:/, ''));
  const configDesc = manifest.body.config;
  await client.blob(configDesc.digest, blobPath(configDesc.digest), configDesc.size);
  const config = JSON.parse(fs.readFileSync(blobPath(configDesc.digest), 'utf8'));
  if (!top.body.manifests && config.architecture && arch && config.architecture !== arch) {
    progress({ status: `Warning: ${ref.familiar} is a linux/${config.architecture} image (requested linux/${arch})` });
  }

  const layers = manifest.body.layers.map(l => ({ digest: l.digest, size: l.size, mediaType: l.mediaType }));
  // zstd layers are kept as pulled; runtime/rootfs.js unpacks them through a plain-tar copy

  let fresh = false;
  for (const l of layers) progress({ status: 'Pulling fs layer', progressDetail: {}, id: shortId(l.digest) });
  for (const l of layers) {
    const id = shortId(l.digest);
    const downloaded = await client.blob(l.digest, blobPath(l.digest), l.size, (current, total) =>
      progress({ status: 'Downloading', progressDetail: { current, total }, id }));
    if (downloaded) fresh = true;
    progress({ status: downloaded ? 'Download complete' : 'Already exists', progressDetail: {}, id });
    if (downloaded) progress({ status: 'Pull complete', progressDetail: {}, id });
  }

  progress({ status: `Digest: ${top.digest}` });
  return {
    fresh,
    image: {
      id: configDesc.digest,
      repoTags: ref.tagged ? [ref.tagged] : [],
      repoDigests: [repoDigest],
      digest: manifest.digest,
      size: layers.reduce((a, l) => a + l.size, 0),
      layers,
      config,
      architecture: config.architecture,
      os: config.os,
      createdAt: Date.parse(config.created) || Date.now(),
    },
  };
}

// Pushed manifests are OCI; layers keep their compression, named in OCI terms.
function ociLayerType(mediaType = '') {
  if (/zstd$/.test(mediaType)) return MEDIA.OCI_LAYER_ZSTD;
  if (/gzip$/.test(mediaType)) return MEDIA.OCI_LAYER_GZIP;
  if (/\.tar$|layer\.v1\.tar$/.test(mediaType)) return MEDIA.OCI_LAYER;
  return mediaType || MEDIA.OCI_LAYER_GZIP;
}

/*
  One blob to the registry unless it is there already: HEAD, a cross-repo
  mount from one of mountFrom, else an upload. id: the progress line to report on.
*/
async function sendBlob(client, digest, file, size, { mountFrom = [], progress = () => {}, id = null } = {}) {
  if (await client.hasBlob(digest)) {
    if (id) progress({ status: 'Layer already exists', progressDetail: {}, id });
    return;
  }
  let upload = null;
  for (const from of mountFrom) {
    const r = await client.mountBlob(digest, from);
    if (r === true) {
      if (id) progress({ status: `Mounted from ${from}`, progressDetail: {}, id });
      return;
    }
    if (r) { upload = r; break; }
  }
  upload = upload || await client.startUpload();
  await client.uploadBlob(upload, digest, file, size, id
    ? (current, total) => progress({ status: 'Pushing', progressDetail: { current, total }, id })
    : null);
  if (id) progress({ status: 'Pushed', progressDetail: {}, id });
}

/*
  Pushes an OCI manifest that is not a runnable image (a build cache, a
  signature): blobs [{ digest, size, mediaType, file, annotations? }], the config
  blob { mediaType, raw }, under ref's tag. Returns { digest, size }.
*/
async function pushArtifact(ref, { config, layers, annotations, credentials = null, tag = ref.tag, progress = () => {} }) {
  const client = new RegistryClient(ref, { credentials, actions: ['pull', 'push'] });
  for (const l of layers) await sendBlob(client, l.digest, l.file, l.size, { progress });
  const cfgRaw = Buffer.from(config.raw);
  const cfgDigest = 'sha256:' + crypto.createHash('sha256').update(cfgRaw).digest('hex');
  if (!(await client.hasBlob(cfgDigest))) {
    const tmp = path.join(require('os').tmpdir(), `tnc-artifact-${process.pid}-${crypto.randomBytes(4).toString('hex')}`);
    fs.writeFileSync(tmp, cfgRaw);
    try { await client.uploadBlob(await client.startUpload(), cfgDigest, tmp, cfgRaw.length); } finally { fs.rmSync(tmp, { force: true }); }
  }
  const manifest = {
    schemaVersion: 2,
    mediaType: MEDIA.OCI_MANIFEST,
    config: { mediaType: config.mediaType, digest: cfgDigest, size: cfgRaw.length },
    layers: layers.map(l => ({ mediaType: l.mediaType, digest: l.digest, size: l.size, ...(l.annotations ? { annotations: l.annotations } : {}) })),
    ...(annotations ? { annotations } : {}),
  };
  const raw = Buffer.from(JSON.stringify(manifest));
  const digest = 'sha256:' + crypto.createHash('sha256').update(raw).digest('hex');
  await client.putManifest(tag, raw, MEDIA.OCI_MANIFEST);
  progress({ status: `${tag}: digest: ${digest} size: ${raw.length}` });
  return { digest, size: raw.length };
}

/*
  Pushes a local image record to ref (which must carry a tag).
  sources: other repository paths on the same registry the blobs may already
  live in (cross-repo mount). byDigest: put the manifest under its digest only
  (an entry of a multi-platform index). Returns { digest, size } of the pushed manifest.
*/
async function pushImage(ref, image, { blobsDir, credentials = null, sources = [], progress = () => {}, byDigest = false }) {
  if (!ref.tag && !byDigest) throw httpError(400, `push needs a tag: ${ref.familiar}`);
  const mountFrom = [...new Set(sources)].filter(p => p && p !== ref.path);
  const client = new RegistryClient(ref, { credentials, actions: ['pull', 'push'], mountFrom });
  const blobPath = d => path.join(blobsDir, d.replace(/^sha256:/, ''));
  const sizeOf = d => {
    try { return fs.statSync(blobPath(d)).size; } catch (_) { return -1; }
  };

  progress({ status: `The push refers to repository [${ref.domain}/${ref.path}]` });
  const configSize = sizeOf(image.id);
  if (configSize < 0) throw httpError(404, `image config ${shortId(image.id)} is missing from the local store; rebuild or pull ${ref.familiarName}`);
  const layers = (image.layers || []).map(l => ({ mediaType: ociLayerType(l.mediaType), digest: l.digest, size: l.size }));
  for (const l of layers) {
    const have = sizeOf(l.digest);
    if (have < 0) throw httpError(404, `layer ${shortId(l.digest)} is missing from the local store; pull or rebuild the image`);
    l.size = have;
  }

  const pushBlob = (digest, size, id) => sendBlob(client, digest, blobPath(digest), size, { mountFrom, progress, id });

  // Top layer first in the output, every layer listed before any upload starts.
  const shown = [...layers].reverse();
  for (const l of shown) progress({ status: 'Preparing', progressDetail: {}, id: shortId(l.digest) });
  for (const l of shown) await pushBlob(l.digest, l.size, shortId(l.digest));
  await pushBlob(image.id, configSize, null);

  const manifest = {
    schemaVersion: 2,
    mediaType: MEDIA.OCI_MANIFEST,
    config: { mediaType: MEDIA.OCI_CONFIG, digest: image.id, size: configSize },
    layers,
  };
  const raw = Buffer.from(JSON.stringify(manifest));
  const digest = 'sha256:' + crypto.createHash('sha256').update(raw).digest('hex');
  await client.putManifest(byDigest ? digest : ref.tag, raw, MEDIA.OCI_MANIFEST);
  if (byDigest) return { digest, size: raw.length };
  progress({ status: `${ref.tag}: digest: ${digest} size: ${raw.length}` });
  progress({ aux: { Tag: ref.tag, Digest: digest, Size: raw.length } });
  return { digest, size: raw.length };
}

/*
  A multi-platform image: each local image is pushed by digest, then an OCI
  image index naming them all is put under ref's tag. images: [{ image, platform: { os, architecture, variant } }].
*/
async function pushIndex(ref, images, { blobsDir, credentials = null, sources = [], progress = () => {} }) {
  if (!ref.tag) throw httpError(400, `push needs a tag: ${ref.familiar}`);
  const seen = new Set();
  const manifests = [];
  for (const { image, platform } of images) {
    const key = [platform.os, platform.architecture, platform.variant].filter(Boolean).join('/');
    if (seen.has(key)) throw httpError(400, `two images for ${key} in one index`);
    seen.add(key);
    progress({ status: `Pushing ${key}` });
    const r = await pushImage(ref, image, { blobsDir, credentials, sources, progress, byDigest: true });
    manifests.push({ mediaType: MEDIA.OCI_MANIFEST, digest: r.digest, size: r.size,
      platform: { architecture: platform.architecture, os: platform.os || 'linux', ...(platform.variant ? { variant: platform.variant } : {}) } });
  }
  const index = { schemaVersion: 2, mediaType: MEDIA.OCI_INDEX, manifests };
  const raw = Buffer.from(JSON.stringify(index));
  const digest = 'sha256:' + crypto.createHash('sha256').update(raw).digest('hex');
  const client = new RegistryClient(ref, { credentials, actions: ['pull', 'push'] });
  await client.putManifest(ref.tag, raw, MEDIA.OCI_INDEX);
  progress({ status: `${ref.tag}: digest: ${digest} size: ${raw.length} (${manifests.length} platforms)` });
  progress({ aux: { Tag: ref.tag, Digest: digest, Size: raw.length } });
  return { digest, size: raw.length, manifests };
}

/*
  What a reference points at, without pulling it: the top manifest's
  descriptor, the platforms it has, and the raw manifest.
*/
async function describe(ref, { blobsDir, credentials = null } = {}) {
  const client = new RegistryClient(ref, { credentials });
  const top = await client.manifest(ref.digest || ref.tag);
  const size = top.size;
  let platforms;
  if (top.body.manifests) {
    platforms = top.body.manifests.filter(m => m.platform && m.platform.architecture !== 'unknown').map(m => m.platform);
  } else {
    const cfg = top.body.config;
    const dest = path.join(blobsDir, cfg.digest.replace(/^sha256:/, ''));
    fs.mkdirSync(blobsDir, { recursive: true });
    await client.blob(cfg.digest, dest, cfg.size);
    const c = JSON.parse(fs.readFileSync(dest, 'utf8'));
    platforms = [{ architecture: c.architecture, os: c.os, ...(c.variant ? { variant: c.variant } : {}) }];
  }
  return { descriptor: { mediaType: top.mediaType, digest: top.digest, size }, platforms, manifest: top.body };
}

// Checks credentials against a registry host (GET /v2/ through its auth challenge).
async function verifyLogin(host, credentials) {
  const apiHost = host === DEFAULT_REGISTRY_HOST ? DEFAULT_REGISTRY_API : host;
  await new RegistryClient({ apiHost, domain: host, path: '', familiarName: host }, { credentials }).verify();
}

module.exports = {
  pullImage, pushImage, pushIndex, pushArtifact, sendBlob, describe, verifyLogin, RegistryClient, MEDIA, shortId,
  parseAuthenticate, parseChallenge, registryScheme, mirrorsFor, ociLayerType,
};
