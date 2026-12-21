/*
  src/dock/build/cache.js — Build cache import and export (build --cache-from / --cache-to).

  The builder's cache is a table: step key → layer (digest, diff id, size).
  The key hashes the parent layers, the instruction and its inputs (file
  contents for COPY), never paths or times of this machine, so it holds on
  another machine too: a CI runner with an empty disk can reuse what the last
  run (or a laptop) built.

  Where it goes:
    type=registry,ref=REF[,mode=max]   an OCI manifest in a registry: the layers
                                       as its blobs, the table as its config
                                       (media type CACHE_CONFIG)
    type=local,dest=DIR[,mode=max]     the same as an OCI layout in a folder
    type=inline                        the table inside the built image's config
                                       (key INLINE_KEY), pushed with the image

  Where it comes from: --cache-from REF (or type=registry,ref=REF) reads a
  cache manifest or an image with an inline table; type=local,src=DIR a
  folder. Layers are fetched only for the steps that hit.

  mode=min (default) keeps the steps of the final image's stages; mode=max
  every stage's, so a multi-stage build's builder stages hit as well.
*/

'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');

const CACHE_CONFIG = 'application/vnd.tnc.dock.buildcache.config.v1+json';
const INLINE_KEY = 'tnc.buildcache';
const LAYER_MEDIA = 'application/vnd.oci.image.layer.v1.tar+gzip';
const OCI_MANIFEST = 'application/vnd.oci.image.manifest.v1+json';

function cacheError(message) {
  const err = new Error(message);
  err.statusCode = 400;
  return err;
}

/* "type=registry,ref=x,mode=max" or a bare reference → { type, ref|dir, mode } */
function parseCacheSpec(spec, direction) {
  const s = String(spec).trim();
  if (!s) throw cacheError(`empty --cache-${direction}`);
  if (!s.includes('=')) return { type: 'registry', ref: s, mode: 'min' };
  const kv = {};
  for (const part of s.split(',')) {
    const i = part.indexOf('=');
    if (i === -1) throw cacheError(`invalid --cache-${direction} "${s}": ${part} is not key=value`);
    kv[part.slice(0, i).trim().toLowerCase()] = part.slice(i + 1).trim();
  }
  const type = kv.type || (kv.ref ? 'registry' : kv.src || kv.dest ? 'local' : '');
  const mode = kv.mode || 'min';
  if (!['min', 'max'].includes(mode)) throw cacheError(`--cache-${direction} mode must be min or max`);
  if (type === 'registry') {
    if (!kv.ref) throw cacheError(`--cache-${direction} type=registry needs ref=…`);
    return { type, ref: kv.ref, mode };
  }
  if (type === 'local') {
    const dir = direction === 'from' ? kv.src : kv.dest;
    if (!dir) throw cacheError(`--cache-${direction} type=local needs ${direction === 'from' ? 'src' : 'dest'}=…`);
    return { type, dir, mode };
  }
  if (type === 'inline') {
    if (direction === 'from') throw cacheError('--cache-from has no inline type: name the image instead (--cache-from IMAGE)');
    return { type, mode: 'min' };
  }
  if (type === 'gha' || type === 's3' || type === 'azblob') throw cacheError(`cache type ${type} is not supported; use registry or local`);
  throw cacheError(`unknown cache type "${type}" (registry, local, inline)`);
}

// Entries that are well formed, so a hand-made or foreign table cannot poison the cache.
function cleanEntries(list) {
  const hex = /^sha256:[0-9a-f]{64}$/;
  return (Array.isArray(list) ? list : []).filter(e => e && /^[0-9a-f]{64}$/.test(e.key) &&
    ((e.digest === '' && e.diffId === '') || (hex.test(e.digest) && hex.test(e.diffId) && Number.isFinite(e.size))));
}

/*
  Reads the caches named by specs. Returns a Map key → { entry, fetch } where
  fetch() makes sure the layer blob is in the local store. Unreadable sources
  are reported through say() and skipped, like a cold cache.
*/
async function importCaches(engine, specs, say = () => {}) {
  const found = new Map();
  for (const spec of specs) {
    try {
      const { entries, fetchBlob } = spec.type === 'local' ? readLocal(spec.dir) : await readRegistry(engine, spec.ref);
      let n = 0;
      for (const e of cleanEntries(entries)) {
        if (found.has(e.key)) continue;
        found.set(e.key, { entry: e, fetch: () => ensureBlob(engine, e, fetchBlob) });
        n++;
      }
      say(`importing cache from ${spec.ref || spec.dir}: ${n} step${n === 1 ? '' : 's'}`);
    } catch (err) {
      say(`[Warning] cache ${spec.ref || spec.dir} not used: ${err.message}`);
    }
  }
  return found;
}

async function ensureBlob(engine, e, fetchBlob) {
  if (!e.digest) return;
  const dest = path.join(engine.paths.blobs, e.digest.replace(/^sha256:/, ''));
  if (fs.existsSync(dest) && fs.statSync(dest).size === e.size) return;
  await fetchBlob(e.digest, dest, e.size);
}

function readLocal(dir) {
  const blob = d => path.join(dir, 'blobs', 'sha256', d.replace(/^sha256:/, ''));
  let index;
  try { index = JSON.parse(fs.readFileSync(path.join(dir, 'index.json'), 'utf8')); }
  catch (_) { throw new Error(`no cache in ${dir} (index.json missing)`); }
  const desc = (index.manifests || []).find(m => m.annotations?.['org.opencontainers.image.ref.name'] === 'cache') || index.manifests?.[0];
  if (!desc) throw new Error(`no cache in ${dir}`);
  const manifest = JSON.parse(fs.readFileSync(blob(desc.digest), 'utf8'));
  const config = JSON.parse(fs.readFileSync(blob(manifest.config.digest), 'utf8'));
  return {
    entries: config.entries,
    fetchBlob: async (digest, dest) => {
      const src = blob(digest);
      const got = 'sha256:' + crypto.createHash('sha256').update(fs.readFileSync(src)).digest('hex');
      if (got !== digest) throw new Error(`cache blob ${digest} in ${dir} is damaged`);
      copyFile(src, dest);
    },
  };
}

async function readRegistry(engine, refStr) {
  const { parseReference } = require('../image/reference');
  const { RegistryClient } = require('../image/registry');
  const ref = parseReference(refStr);
  const client = new RegistryClient(ref, { credentials: engine._credentials(ref.domain) });
  let top = await client.manifest(ref.digest || ref.tag);
  if (top.body.manifests) {
    // an image index: the entry for this machine carries the inline cache
    const arch = engine.linuxArch?.() || ({ x64: 'amd64', arm64: 'arm64' }[process.arch]);
    const m = top.body.manifests.find(x => x.platform?.architecture === arch) || top.body.manifests[0];
    top = await client.manifest(m.digest);
  }
  const cfgDesc = top.body.config;
  const tmp = path.join(os.tmpdir(), `tnc-cache-${process.pid}-${crypto.randomBytes(4).toString('hex')}`);
  let config;
  try {
    await client.blob(cfgDesc.digest, tmp, cfgDesc.size);
    config = JSON.parse(fs.readFileSync(tmp, 'utf8'));
  } finally { fs.rmSync(tmp, { force: true }); }
  const entries = cfgDesc.mediaType === CACHE_CONFIG ? config.entries : config[INLINE_KEY];
  if (!entries) throw new Error(`${refStr} holds no build cache (push one with --cache-to type=registry,ref=${refStr}, or build the image with --cache-to type=inline)`);
  return { entries, fetchBlob: (digest, dest, size) => client.blob(digest, dest, size) };
}

/* Which recorded steps a cache keeps: mode=max all, mode=min those of the target's stages. */
function selectEntries(records, mode, targetStages) {
  const seen = new Set();
  const out = [];
  for (const r of records) {
    if (mode !== 'max' && !targetStages.has(r.stage)) continue;
    if (seen.has(r.key)) continue;
    seen.add(r.key);
    out.push({ key: r.key, digest: r.layer.digest || '', diffId: r.layer.diffId || '', size: r.layer.size || 0 });
  }
  return out;
}

function cacheConfig(entries) {
  return JSON.stringify({ schemaVersion: 1, created: new Date().toISOString(), entries });
}

function layerList(entries) {
  const byDigest = new Map();
  for (const e of entries) if (e.digest && !byDigest.has(e.digest)) byDigest.set(e.digest, { mediaType: LAYER_MEDIA, digest: e.digest, size: e.size });
  return [...byDigest.values()];
}

function copyFile(src, dest) {
  if (fs.existsSync(dest)) return;
  const tmp = `${dest}.${process.pid}.tmp`;
  try { fs.linkSync(src, tmp); } catch (_) { fs.copyFileSync(src, tmp); }
  fs.renameSync(tmp, dest);
}

// Writes an OCI layout with one manifest, tagged "cache"; blobs already there stay.
function writeLocal(engine, dir, entries) {
  const blobs = path.join(dir, 'blobs', 'sha256');
  fs.mkdirSync(blobs, { recursive: true });
  const put = raw => {
    const d = crypto.createHash('sha256').update(raw).digest('hex');
    fs.writeFileSync(path.join(blobs, d), raw);
    return { digest: `sha256:${d}`, size: raw.length };
  };
  const layers = layerList(entries);
  for (const l of layers) copyFile(path.join(engine.paths.blobs, l.digest.replace(/^sha256:/, '')), path.join(blobs, l.digest.replace(/^sha256:/, '')));
  const cfg = put(Buffer.from(cacheConfig(entries)));
  const manifest = { schemaVersion: 2, mediaType: OCI_MANIFEST, config: { mediaType: CACHE_CONFIG, ...cfg }, layers };
  const m = put(Buffer.from(JSON.stringify(manifest)));
  fs.writeFileSync(path.join(dir, 'oci-layout'), JSON.stringify({ imageLayoutVersion: '1.0.0' }));
  fs.writeFileSync(path.join(dir, 'index.json'), JSON.stringify({
    schemaVersion: 2, mediaType: 'application/vnd.oci.image.index.v1+json',
    manifests: [{ mediaType: OCI_MANIFEST, ...m, annotations: { 'org.opencontainers.image.ref.name': 'cache' } }],
  }, null, 2));
}

async function writeRegistry(engine, refStr, entries, progress) {
  const { parseReference } = require('../image/reference');
  const { pushArtifact } = require('../image/registry');
  const ref = parseReference(refStr);
  const layers = layerList(entries).map(l => ({ ...l, file: path.join(engine.paths.blobs, l.digest.replace(/^sha256:/, '')) }));
  return pushArtifact(ref, {
    config: { mediaType: CACHE_CONFIG, raw: cacheConfig(entries) },
    layers, credentials: engine._credentials(ref.domain), tag: ref.tag || 'latest', progress,
  });
}

/*
  Exports the build's steps to every non-inline spec. records: [{ key, layer, stage }]
  in build order; targetStages: the stage indexes of the final image.
*/
async function exportCaches(engine, specs, records, targetStages, say = () => {}) {
  for (const spec of specs) {
    if (spec.type === 'inline') continue;
    const entries = selectEntries(records, spec.mode, targetStages);
    if (spec.type === 'local') {
      writeLocal(engine, spec.dir, entries);
      say(`exported cache to ${spec.dir} (${entries.length} steps)`);
    } else {
      const r = await writeRegistry(engine, spec.ref, entries, () => {});
      say(`exported cache to ${spec.ref}@${r.digest} (${entries.length} steps)`);
    }
  }
}

module.exports = { parseCacheSpec, importCaches, exportCaches, selectEntries, readLocal, writeLocal, cleanEntries, CACHE_CONFIG, INLINE_KEY };
