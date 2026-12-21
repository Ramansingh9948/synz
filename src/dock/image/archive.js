/*
  src/dock/image/archive.js — Images as tar files: save, load, import.

  save writes the layout other engines read and write today: an OCI image
  layout (oci-layout, index.json, blobs/sha256/…) plus the classic
  manifest.json, so the file loads anywhere. Layers are written as stored
  (gzip), nothing is recompressed.

  load reads either form (manifest.json first, then index.json), optionally
  gzip-compressed as a whole. import turns a root filesystem tar into a
  one-layer image. All of it runs on the user's machine; the Linux side is
  not involved.
*/

'use strict';

const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const crypto = require('crypto');
const { Transform } = require('stream');

const { entryHeader, pad, END, TarReader } = require('./tar');
const { parseReference } = require('./reference');

const MEDIA = {
  INDEX: 'application/vnd.oci.image.index.v1+json',
  MANIFEST: 'application/vnd.oci.image.manifest.v1+json',
  CONFIG: 'application/vnd.oci.image.config.v1+json',
  LAYER_GZIP: 'application/vnd.oci.image.layer.v1.tar+gzip',
  LAYER_ZSTD: 'application/vnd.oci.image.layer.v1.tar+zstd',
  LAYER: 'application/vnd.oci.image.layer.v1.tar',
};

function httpError(status, message) {
  const err = new Error(message);
  err.statusCode = status;
  return err;
}

const hex = d => d.replace(/^sha256:/, '');
const sha256 = data => crypto.createHash('sha256').update(data).digest('hex');

function magicOf(file, len = 4) {
  const fd = fs.openSync(file, 'r');
  try {
    const b = Buffer.alloc(len);
    fs.readSync(fd, b, 0, len, 0);
    return b;
  } finally {
    fs.closeSync(fd);
  }
}

function isGzip(file) {
  const b = magicOf(file, 2);
  return b[0] === 0x1f && b[1] === 0x8b;
}

function isZstd(file) {
  const b = magicOf(file, 4);
  return b[0] === 0x28 && b[1] === 0xb5 && b[2] === 0x2f && b[3] === 0xfd;
}

function createDecompressor(chunk) {
  if (chunk.length >= 2 && chunk[0] === 0x1f && chunk[1] === 0x8b) {
    return { stream: zlib.createGunzip(), kind: 'gzip' };
  }
  if (chunk.length >= 4 && chunk[0] === 0x28 && chunk[1] === 0xb5 && chunk[2] === 0x2f && chunk[3] === 0xfd) {
    if (typeof zlib.createZstdDecompress !== 'function') {
      throw httpError(501, `zstd-compressed archives need Node 22.15+ or 23.8+ (this is ${process.version})`);
    }
    return { stream: zlib.createZstdDecompress(), kind: 'zstd' };
  }
  return null;
}

function sha256File(file) {
  const h = crypto.createHash('sha256');
  const fd = fs.openSync(file, 'r');
  const buf = Buffer.alloc(1 << 20);
  let n;
  while ((n = fs.readSync(fd, buf, 0, buf.length, null)) > 0) h.update(buf.subarray(0, n));
  fs.closeSync(fd);
  return h.digest('hex');
}

/* ── save ───────────────────────────────────────────────────────────────── */

/*
  Writes a tar of the images to sink ({ write(buf) → bool, drained() }).
  refs: what the client asked for, each resolved to { image, tags }.
*/
async function saveImages(selections, { blobsDir, sink }) {
  const now = Date.now() / 1000;
  const written = new Set();
  const send = async buf => { if (!sink.write(buf)) await sink.drained(); };
  const file = async (name, data) => {
    for (const h of entryHeader({ name, mode: 0o644, size: data.length, mtime: now, type: '0' })) await send(h);
    await send(data);
    await send(pad(data.length));
  };
  const blobFile = async digest => {
    const name = `blobs/sha256/${hex(digest)}`;
    if (written.has(name)) return name;
    written.add(name);
    const src = path.join(blobsDir, hex(digest));
    if (!fs.existsSync(src)) throw httpError(404, `blob ${hex(digest).slice(0, 12)} is missing from the local store; pull the image again`);
    const size = fs.statSync(src).size;
    for (const h of entryHeader({ name, mode: 0o644, size, mtime: now, type: '0' })) await send(h);
    const fd = fs.openSync(src, 'r');
    try {
      const buf = Buffer.alloc(1 << 20);
      let n;
      while ((n = fs.readSync(fd, buf, 0, buf.length, null)) > 0) await send(Buffer.from(buf.subarray(0, n)));
    } finally {
      fs.closeSync(fd);
    }
    await send(pad(size));
    return name;
  };

  for (const dir of ['blobs/', 'blobs/sha256/']) {
    for (const h of entryHeader({ name: dir, mode: 0o755, size: 0, mtime: now, type: '5' })) await send(h);
  }
  const index = { schemaVersion: 2, mediaType: MEDIA.INDEX, manifests: [] };
  const classic = [];
  for (const { image, tags } of selections) {
    const configName = await blobFile(image.id);
    const layerNames = [];
    for (const l of image.layers || []) {
      layerNames.push(await blobFile(l.digest));
    }
    const manifest = Buffer.from(JSON.stringify({
      schemaVersion: 2,
      mediaType: MEDIA.MANIFEST,
      config: { mediaType: MEDIA.CONFIG, digest: image.id, size: fs.statSync(path.join(blobsDir, hex(image.id))).size },
      layers: (image.layers || []).map(l => ({
        mediaType: /zstd/.test(l.mediaType || '') ? MEDIA.LAYER_ZSTD : /gzip/.test(l.mediaType || '') ? MEDIA.LAYER_GZIP : MEDIA.LAYER,
        digest: l.digest,
        size: fs.statSync(path.join(blobsDir, hex(l.digest))).size,
      })),
    }));
    const mDigest = `sha256:${sha256(manifest)}`;
    const mName = `blobs/sha256/${hex(mDigest)}`;
    if (!written.has(mName)) { written.add(mName); await file(mName, manifest); }
    const entries = tags.length ? tags : [null];
    for (const tag of entries) {
      const ann = {};
      if (tag) {
        const ref = parseReference(tag);
        ann['io.containerd.image.name'] = `${ref.domain}/${ref.path}:${ref.tag}`;
        ann['org.opencontainers.image.ref.name'] = ref.tag;
      }
      index.manifests.push({ mediaType: MEDIA.MANIFEST, digest: mDigest, size: manifest.length,
                             ...(tag ? { annotations: ann } : {}) });
    }
    classic.push({ Config: configName, RepoTags: tags.length ? tags : null, Layers: layerNames });
  }
  await file('oci-layout', Buffer.from(JSON.stringify({ imageLayoutVersion: '1.0.0' })));
  await file('index.json', Buffer.from(JSON.stringify(index)));
  await file('manifest.json', Buffer.from(JSON.stringify(classic)));
  await send(END);
}

/* ── load ───────────────────────────────────────────────────────────────── */

// A relative tar path that stays inside the extraction folder, or null.
function safeRel(name) {
  const n = path.posix.normalize(name.replace(/^\.\/+/, '').replace(/\/+$/, ''));
  if (!n || n === '.' || n.startsWith('../') || n === '..' || path.posix.isAbsolute(n)) return null;
  return n;
}

// Extracts a tar stream (optionally gzip) into dir. Symlinks are resolved to copies inside dir.
async function extractTo(source, dir) {
  const links = [];
  const reader = new TarReader(e => {
    const rel = safeRel(e.name);
    if (!rel) return null;
    const dest = path.join(dir, rel);
    if (e.type === '5') { fs.mkdirSync(dest, { recursive: true }); return null; }
    if (e.type === '2' || e.type === '1') { links.push({ rel, target: e.linkname, hard: e.type === '1' }); return null; }
    if (e.type !== '0' && e.type !== '7') return null;
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    const fd = fs.openSync(dest, 'w');
    return { write: b => fs.writeSync(fd, b), end: () => fs.closeSync(fd) };
  });

  let first = true;
  let decomp = null;
  const done = new Promise((resolve, reject) => { reader.resolve = resolve; reader.reject = reject; });
  const feed = chunk => reader.push(chunk);
  for await (const chunk of source) {
    if (first && chunk.length > 0) {
      first = false;
      const d = createDecompressor(chunk);
      if (d) {
        decomp = d.stream;
        decomp.on('data', feed);
        decomp.on('error', err => reader.reject(httpError(400, `invalid ${d.kind} data: ${err.message}`)));
        decomp.on('end', () => reader.resolve());
      }
    }
    if (decomp) { if (!decomp.write(chunk)) await new Promise(r => decomp.once('drain', r)); } else feed(chunk);
  }
  if (decomp) { decomp.end(); await done; }
  reader.end();

  for (const l of links) {
    const target = safeRel(l.hard ? l.target : path.posix.join(path.posix.dirname(l.rel), l.target));
    if (!target) continue;
    const src = path.join(dir, target);
    if (fs.existsSync(src) && fs.statSync(src).isFile()) {
      fs.mkdirSync(path.dirname(path.join(dir, l.rel)), { recursive: true });
      fs.copyFileSync(src, path.join(dir, l.rel));
    }
  }
}

function readJson(file, what) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch (_) { throw httpError(400, `invalid ${what} in the image archive`); }
}

// Moves a layer file into the blob store; returns its descriptor.
function storeLayer(file, blobsDir, mediaTypeHint = '') {
  const digest = `sha256:${sha256File(file)}`;
  const size = fs.statSync(file).size;
  const mediaType = isGzip(file) ? MEDIA.LAYER_GZIP
    : isZstd(file) ? MEDIA.LAYER_ZSTD
    : /zstd/.test(mediaTypeHint) ? MEDIA.LAYER_ZSTD
    : /gzip/.test(mediaTypeHint) ? MEDIA.LAYER_GZIP
    : MEDIA.LAYER;
  const dest = path.join(blobsDir, hex(digest));
  if (!fs.existsSync(dest)) fs.copyFileSync(file, dest);
  return { digest, size, mediaType };
}

function imageRecord(configBuf, layers, tags, blobsDir) {
  const config = JSON.parse(configBuf.toString('utf8'));
  const id = `sha256:${sha256(configBuf)}`;
  fs.writeFileSync(path.join(blobsDir, hex(id)), configBuf);
  const diffIds = config.rootfs?.diff_ids || [];
  if (diffIds.length !== layers.length) throw httpError(400, `image ${id.slice(7, 19)}: config lists ${diffIds.length} layers, archive has ${layers.length}`);
  return {
    id, repoTags: tags, repoDigests: [], digest: null,
    size: layers.reduce((a, l) => a + l.size, 0), layers, config,
    architecture: config.architecture, os: config.os, createdAt: Date.parse(config.created) || Date.now(),
  };
}

const familiar = tag => { try { return parseReference(tag).familiar; } catch (_) { return null; } };

/*
  Loads images from an extracted archive folder. Returns image records
  (blobs already in blobsDir). arch picks one image from a multi-platform index.
*/
function readArchive(dir, { blobsDir, arch }) {
  const out = [];
  if (fs.existsSync(path.join(dir, 'manifest.json'))) {
    for (const m of readJson(path.join(dir, 'manifest.json'), 'manifest.json')) {
      const cfgRel = safeRel(m.Config || '');
      if (!cfgRel || !fs.existsSync(path.join(dir, cfgRel))) throw httpError(400, `image archive is missing ${m.Config}`);
      const layers = (m.Layers || []).map(l => {
        const rel = safeRel(l);
        if (!rel || !fs.existsSync(path.join(dir, rel))) throw httpError(400, `image archive is missing layer ${l}`);
        return storeLayer(path.join(dir, rel), blobsDir);
      });
      out.push(imageRecord(fs.readFileSync(path.join(dir, cfgRel)), layers, (m.RepoTags || []).map(familiar).filter(Boolean), blobsDir));
    }
    return out;
  }
  if (!fs.existsSync(path.join(dir, 'index.json'))) throw httpError(400, 'not an image archive: it has neither manifest.json nor index.json');
  const blob = d => {
    const f = path.join(dir, 'blobs', 'sha256', hex(d));
    if (!/^[0-9a-f]{64}$/.test(hex(d)) || !fs.existsSync(f)) throw httpError(400, `image archive is missing blob ${d}`);
    return f;
  };
  const visit = (desc, tags) => {
    const body = readJson(blob(desc.digest), 'manifest');
    if (body.manifests) {
      const own = body.manifests.filter(m => !m.platform || (m.platform.os === 'linux' && m.platform.architecture === arch));
      const pick = own.length ? own : body.manifests.filter(m => m.platform?.architecture !== 'unknown').slice(0, 1);
      for (const m of pick.slice(0, 1)) visit(m, tags);
      return;
    }
    const layers = (body.layers || []).map(l => storeLayer(blob(l.digest), blobsDir, l.mediaType));
    out.push(imageRecord(fs.readFileSync(blob(body.config.digest)), layers, tags, blobsDir));
  };
  const index = readJson(path.join(dir, 'index.json'), 'index.json');
  const byDigest = new Map();
  for (const m of index.manifests || []) {
    const name = m.annotations?.['io.containerd.image.name'] || m.annotations?.['org.opencontainers.image.ref.name'];
    const tag = name && name.includes(':') || name?.includes('/') ? familiar(name) : null;
    if (!byDigest.has(m.digest)) byDigest.set(m.digest, { desc: m, tags: [] });
    if (tag) byDigest.get(m.digest).tags.push(tag);
  }
  for (const { desc, tags } of byDigest.values()) visit(desc, tags);
  return out;
}

/* ── import ─────────────────────────────────────────────────────────────── */

// Hashes what passes through.
function hasher() {
  const h = crypto.createHash('sha256');
  const t = new Transform({ transform(chunk, _, cb) { h.update(chunk); cb(null, chunk); } });
  t.digest = () => h.digest('hex');
  return t;
}

/*
  Turns a root filesystem tar (plain or gzip) from source into a one-layer
  image record. arch/os describe it; config holds Cmd/Env/… from --change.
*/
async function importRootfs(source, { blobsDir, arch, config = {}, comment = '' }) {
  const tmp = path.join(blobsDir, `import-${crypto.randomBytes(6).toString('hex')}.tmp`);
  const out = fs.createWriteStream(tmp);
  const raw = hasher();          // uncompressed tar → diff_id
  const packed = hasher();       // gzip → layer digest
  const gz = zlib.createGzip();
  raw.pipe(gz).pipe(packed).pipe(out);
  const finished = new Promise((resolve, reject) => { out.on('finish', resolve); out.on('error', reject); gz.on('error', reject); });

  let first = true;
  let decomp = null;
  for await (const chunk of source) {
    if (first && chunk.length > 0) {
      first = false;
      const d = createDecompressor(chunk);
      if (d) { decomp = d.stream; decomp.on('error', err => out.destroy(httpError(400, `invalid ${d.kind} data: ${err.message}`))); decomp.pipe(raw); }
    }
    const target = decomp || raw;
    if (!target.write(chunk)) await new Promise(r => target.once('drain', r));
  }
  (decomp || raw).end();
  await finished;
  const digest = `sha256:${packed.digest()}`;
  const size = fs.statSync(tmp).size;
  fs.renameSync(tmp, path.join(blobsDir, hex(digest)));
  const cfg = {
    architecture: arch, os: 'linux', created: new Date().toISOString(),
    config: { Env: ['PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin'], ...config },
    rootfs: { type: 'layers', diff_ids: [`sha256:${raw.digest()}`] },
    history: [{ created: new Date().toISOString(), created_by: 'synz import', ...(comment ? { comment } : {}) }],
  };
  return imageRecord(Buffer.from(JSON.stringify(cfg)), [{ digest, size, mediaType: MEDIA.LAYER_GZIP }], [], blobsDir);
}

/* ── history ────────────────────────────────────────────────────────────── */

function imageHistory(image, tagsOf) {
  const hist = image.config?.history || [];
  const layers = [...(image.layers || [])];
  let li = 0;
  const rows = hist.map(h => {
    const layer = h.empty_layer ? null : layers[li++];
    return { Created: Math.floor((Date.parse(h.created) || 0) / 1000), CreatedBy: h.created_by || '',
             Size: layer ? layer.size : 0, Comment: h.comment || '' };
  });
  rows.reverse();
  return rows.map((r, i) => ({ Id: i === 0 ? image.id : '<missing>', ...r, Tags: i === 0 ? tagsOf(image) : null }));
}

module.exports = { saveImages, extractTo, readArchive, importRootfs, imageHistory, MEDIA, safeRel };
