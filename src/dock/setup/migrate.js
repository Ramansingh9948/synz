/*
  src/dock/setup/migrate.js — Bring images and volumes over from another engine.

    synz dock migrate [--from unix:///path.sock | tcp://host:port]
                          [--images] [--volumes] [--dry-run] [--overwrite]

  The other engine speaks the same API, so nothing here depends on it beyond
  its socket:
    images   GET /images/get?names=… there → POST /images/load here, streamed
             (tags and layers come across; images dock already has are skipped)
    volumes  a container is created (never started) on each side with the
             volume mounted; GET …/archive there is piped into PUT …/archive
             here, so file owners and modes survive. Labels are kept.
  Containers are not moved: recreate them (compose up, run) once the images
  and volumes are here.

  Without --from, the engine CLI's active context (when it is not dock's own)
  or the standard engine socket path is used.
*/

'use strict';

const fs = require('fs');
const http = require('http');
const { spawnSync } = require('child_process');
const { ENGINE_CLI, ENGINE_SOCKET } = require('../api/wire');
const { CONTEXT } = require('./integrate');

const HELPER_IMAGE = 'alpine:3.20';

// "unix:///x.sock" | "/x.sock" | "tcp://h:p" → http.request options
function endpoint(spec) {
  if (!spec) return null;
  if (spec.startsWith('unix://')) return { socketPath: spec.slice('unix://'.length) };
  if (spec.startsWith('/')) return { socketPath: spec };
  const m = /^(?:tcp|http):\/\/([^:/]+):(\d+)\/?$/.exec(spec);
  if (m) return { host: m[1], port: Number(m[2]) };
  throw new Error(`unsupported engine address ${spec} (use unix:///path.sock or tcp://host:port)`);
}

// The engine the user had before: the CLI's current context, unless that is dock's own.
function detectSource() {
  const show = spawnSync(ENGINE_CLI, ['context', 'show'], { encoding: 'utf8' });
  if (show.status === 0) {
    const name = show.stdout.trim();
    const candidates = name === CONTEXT ? ['default'] : [name, 'default'];
    for (const ctx of candidates) {
      const r = spawnSync(ENGINE_CLI, ['context', 'inspect', ctx], { encoding: 'utf8' });
      if (r.status !== 0) continue;
      try {
        const eps = JSON.parse(r.stdout)[0]?.Endpoints || {};
        const host = Object.values(eps).map(e => e?.Host).find(Boolean);
        if (host && !host.includes('/.synz/engine/') && !host.includes('/.synz/dock/')) return host;
      } catch (_) {}
    }
  }
  return fs.existsSync(ENGINE_SOCKET) ? `unix://${ENGINE_SOCKET}` : null;
}

function call(ep, method, path, { body, json = true, stream = false } = {}) {
  return new Promise((resolve, reject) => {
    const isStream = body && typeof body.pipe === 'function';
    const payload = body && !isStream ? JSON.stringify(body) : null;
    const headers = isStream ? { 'Content-Type': 'application/x-tar' }
      : payload ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) } : {};
    const req = http.request({ ...ep, method, path, headers }, res => {
      if (stream && res.statusCode < 300) return resolve(res);
      const chunks = [];
      res.on('data', c => chunks.push(c));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let parsed = text;
        if (json) { try { parsed = JSON.parse(text); } catch (_) {} }
        if (res.statusCode >= 300) {
          const msg = parsed && parsed.message ? parsed.message : text.trim().slice(0, 300);
          return reject(Object.assign(new Error(`${method} ${path}: HTTP ${res.statusCode} ${msg}`), { status: res.statusCode }));
        }
        resolve(parsed);
      });
      res.on('error', reject);
    });
    req.on('error', reject);
    if (isStream) { body.on('error', err => req.destroy(err)); body.pipe(req); }
    else { if (payload) req.write(payload); req.end(); }
  });
}

// Reads a JSON-lines progress stream; rejects on an error message.
function drainProgress(res) {
  return new Promise((resolve, reject) => {
    let buf = '', error = null;
    res.on('data', c => {
      buf += c;
      let i;
      while ((i = buf.indexOf('\n')) !== -1) {
        const line = buf.slice(0, i).trim();
        buf = buf.slice(i + 1);
        if (!line) continue;
        try { const m = JSON.parse(line); if (m.error) error = m.error; } catch (_) {}
      }
    });
    res.on('end', () => (error ? reject(new Error(error)) : resolve()));
    res.on('error', reject);
  });
}

async function ensureImage(ep, ref) {
  try { await call(ep, 'GET', `/images/${encodeURIComponent(ref)}/json`); return; } catch (e) { if (e.status !== 404) throw e; }
  const [repo, tag] = ref.split(':');
  await drainProgress(await call(ep, 'POST', `/images/create?fromImage=${encodeURIComponent(repo)}&tag=${encodeURIComponent(tag)}`, { stream: true }));
}

async function migrateImages(src, dst, { dryRun, log }) {
  const theirs = (await call(src, 'GET', '/images/json')).filter(i => (i.RepoTags || []).some(t => t && t !== '<none>:<none>'));
  const ours = await call(dst, 'GET', '/images/json');
  const haveTag = new Set(ours.flatMap(i => i.RepoTags || []));
  let moved = 0, skipped = 0;
  for (const img of theirs) {
    const tags = img.RepoTags.filter(t => t && t !== '<none>:<none>');
    const missing = tags.filter(t => !haveTag.has(t));
    if (!missing.length) { skipped++; continue; }
    log(`image ${missing.join(', ')}${dryRun ? ' (dry run)' : ''}`);
    if (dryRun) { moved++; continue; }
    const tarStream = await call(src, 'GET', `/images/get?${missing.map(t => `names=${encodeURIComponent(t)}`).join('&')}`, { stream: true });
    await drainProgress(await call(dst, 'POST', '/images/load?quiet=1', { body: tarStream, stream: true }));
    moved++;
  }
  return { moved, skipped };
}

async function helper(ep, name, volume, target) {
  await call(ep, 'DELETE', `/containers/${name}?force=1`).catch(() => {});
  const c = await call(ep, 'POST', `/containers/create?name=${name}`, {
    body: { Image: HELPER_IMAGE, Cmd: ['true'], Labels: { 'tnc.migrate': '1' }, HostConfig: { Binds: [`${volume}:${target}`] } },
  });
  return c.Id;
}

async function migrateVolumes(src, dst, { dryRun, overwrite, log }) {
  const theirs = (await call(src, 'GET', '/volumes')).Volumes || [];
  const ours = new Set(((await call(dst, 'GET', '/volumes')).Volumes || []).map(v => v.Name));
  let moved = 0, skipped = 0;
  if (!dryRun && theirs.length) { await ensureImage(src, HELPER_IMAGE); await ensureImage(dst, HELPER_IMAGE); }
  for (const v of theirs) {
    if (ours.has(v.Name) && !overwrite) { skipped++; continue; }
    log(`volume ${v.Name}${dryRun ? ' (dry run)' : ''}`);
    if (dryRun) { moved++; continue; }
    if (!ours.has(v.Name)) await call(dst, 'POST', '/volumes/create', { body: { Name: v.Name, Labels: v.Labels || {} } });
    const from = await helper(src, 'tnc-migrate-from', v.Name, '/from');
    const to = await helper(dst, 'tnc-migrate-to', v.Name, '/to');
    try {
      const tarStream = await call(src, 'GET', `/containers/${from}/archive?path=${encodeURIComponent('/from/.')}`, { stream: true });
      await call(dst, 'PUT', `/containers/${to}/archive?path=${encodeURIComponent('/to')}&copyUIDGID=1`, { body: tarStream, json: false });
    } finally {
      await call(src, 'DELETE', `/containers/${from}?force=1`).catch(() => {});
      await call(dst, 'DELETE', `/containers/${to}?force=1`).catch(() => {});
    }
    moved++;
  }
  return { moved, skipped };
}

/*
  opts: { from, to (dock's socket), images, volumes, dryRun, overwrite, log }.
  With neither images nor volumes asked for, both are moved.
*/
async function migrate({ from, to, images, volumes, dryRun = false, overwrite = false, log = () => {} }) {
  const source = from || detectSource();
  if (!source) throw new Error('no other engine found; pass --from unix:///path/to/engine.sock');
  const src = endpoint(source);
  const dst = endpoint(to);
  if (src.socketPath && dst.socketPath && fs.realpathSync(src.socketPath) === fs.realpathSync(dst.socketPath)) {
    throw new Error(`${source} is dock itself; pass the other engine with --from`);
  }
  await call(src, 'GET', '/_ping', { json: false }).catch(err => { throw new Error(`cannot reach ${source}: ${err.message}`); });
  const both = !images && !volumes;
  log(`from ${source}`);
  const out = { source };
  if (both || images) out.images = await migrateImages(src, dst, { dryRun, log });
  if (both || volumes) out.volumes = await migrateVolumes(src, dst, { dryRun, overwrite, log });
  return out;
}

module.exports = { migrate, endpoint, detectSource };
