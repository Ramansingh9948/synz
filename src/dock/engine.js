/*
  src/dock/engine.js — dock's container engine: images, containers, exec, events.

  The API layer translates HTTP to calls on this class; nothing here knows
  about HTTP except error.statusCode. State lives in the SQLite store, Linux
  work goes through a LinuxHost (see linux/host.js).

  Container lifecycle:
    create  → record + host dir (config, logs, exit code live on the user's disk)
    start   → layers + overlayfs → network → ports → tnc-shim runs crun
    exit    → tnc-shim writes the exit code; the reconciler notices, cleans up,
              applies AutoRemove / restart policy and emits "die"
*/

'use strict';

const fs     = require('fs');
const path   = require('path');
const crypto = require('crypto');
const { EventEmitter } = require('events');

const { parseReference } = require('./image/reference');
const { pullImage, pushImage, pushIndex, describe: describeRemote, verifyLogin } = require('./image/registry');
const { AuthStore, normalizeRegistry } = require('./image/auth');
const { createLinuxHost } = require('./linux/host');
const { Rootfs }         = require('./runtime/rootfs');
const { Network } = require('./runtime/network');
const { PortProxies }    = require('./runtime/ports');
const { Volumes }        = require('./runtime/volumes');
const { buildSpec, mergeEnv, processArgs, resolveUser, additionalGids } = require('./runtime/spec');
const { ContainerFs }    = require('./runtime/fsops');
const { Stats }          = require('./runtime/stats');
const { Emulation, parsePlatform } = require('./runtime/emulation');
const { HostForward, HOST_IP, ENGINE_SOCK } = require('./runtime/hostfwd');
const { validateLogConfig, logDriverType, logRotationArgs, LogForwarder } = require('./runtime/log-drivers');
const { FsEventRelay }   = require('./runtime/fsevents');
const archive            = require('./image/archive');
const { BUILD_FILE, HOST_ALIAS } = require('./api/wire');

const NAME_RE = /^\/?[a-zA-Z0-9][a-zA-Z0-9_.-]+$/;
// What crun prints when it cannot start the entrypoint (the container never ran).
const CRUN_CREATE_ERROR = [
  /^crun: /,
  /^executable file `.*` not found/,
  /^open executable: /,
  /^exec(ve)? `.*`: /,
  /^chdir to `.*`: /,
];
const GO_ARCH = { x64: 'amd64', arm64: 'arm64' };
const ADJECTIVES = ['brave', 'calm', 'eager', 'fancy', 'gentle', 'happy', 'jolly', 'keen', 'lucid', 'merry', 'nifty', 'proud', 'quick', 'sharp', 'sunny', 'witty'];
const NOUNS = ['aryabhata', 'bose', 'raman', 'kalam', 'sarabhai', 'ramanujan', 'bhabha', 'saha', 'chandra', 'khorana', 'visvesvaraya', 'dhawan', 'swaminathan', 'mahalanobis'];

function httpError(status, message) {
  const err = new Error(message);
  err.statusCode = status;
  return err;
}

const shortId = id => id.replace(/^sha256:/, '').slice(0, 12);
const iso = ms => (ms ? new Date(ms).toISOString() : '0001-01-01T00:00:00Z');
const sleep = ms => new Promise(r => setTimeout(r, ms));

// Env values may be secrets (`exec -e TOKEN=...`): log the keys only.
function redactEnv(env) {
  return Array.isArray(env) ? env.map(e => String(e).replace(/=.*$/s, '=***')) : env;
}

function redactExecBody(body) {
  return body && body.Env ? { ...body, Env: redactEnv(body.Env) } : body;
}

// $1 root, then layer hexes: removed from layers/ and every userns-remap copy (layers-<range>/).
const LAYER_REMOVE = `root="$1"; shift; for d in "$root"/layers "$root"/layers-*; do [ -d "$d" ] || continue; for h; do rm -rf "$d/$h" "$d/$h.done"; done; done; true`;

// $1 root; stdin: the layer hexes to keep. Removes every other unpacked layer, prints how many.
const LAYER_GC = `
root="$1"; keep=$(cat); n=0
for d in "$root"/layers "$root"/layers-*; do
  [ -d "$d" ] || continue
  for e in "$d"/*; do
    h=\${e##*/}; h=\${h%.done}
    case "$h" in empty|*.tmp.*|*.lock|*'*') continue;; esac
    printf '%s\\n' "$keep" | grep -qx "$h" && continue
    if [ -e "$d/$h" ] || [ -e "$d/$h.done" ]; then rm -rf "$d/$h" "$d/$h.done"; n=$((n+1)); fi
  done
done
echo "$n"
`;

class Engine extends EventEmitter {
  constructor({ store, paths, log = () => {}, hostFactory = createLinuxHost }) {
    super();
    this.store = store;
    this.paths = paths;
    this.log = log;
    this.hostFactory = hostFactory;
    this._host = null;
    this.execs = new Map();
    this.waiters = new Map();
    this.exiting = new Set();
    this.timer = null;
    this.lastLiveness = 0;
    this.healthTimers = new Map();
    this.starting = new Map();
    this.auth = new AuthStore(paths.auth || path.join(paths.home, 'auth.json'));
    this.fs = new ContainerFs(this);
    this.stats = new Stats(this);
    this.emulation = new Emulation(this);
    this.hostfwd = new HostForward({ engine: this, socketPath: paths.socket, log });
    this.fsevents = new FsEventRelay({ engine: this, log });
    this.logForwarder = new LogForwarder({ log });
    for (const dir of [paths.blobs, paths.containers, paths.volumes]) fs.mkdirSync(dir, { recursive: true });
  }

  /* ── wiring ────────────────────────────────────────────────────────────── */

  get host() {
    if (!this._host) {
      try {
        this._host = this.hostFactory({ log: this.log });
      } catch (err) {
        throw httpError(501, err.message);
      }
      this.rootfs  = new Rootfs({ host: this._host, blobsDir: this.paths.blobs });
      this.network = new Network({ host: this._host, store: this.store });
      this.ports   = new PortProxies({ host: this._host, log: this.log });
    }
    return this._host;
  }

  get buildkit() {
    if (!this._buildkit) {
      const { BuildKit } = require('./build/buildkit');
      this._buildkit = new BuildKit(this);
    }
    return this._buildkit;
  }

  get volumes() {
    if (!this._volumes) {
      this._volumes = new Volumes({ store: this.store, host: this.host, dir: this.paths.volumes,
                                    emit: (t, a, id, attrs) => this.emitEvent(t, a, id, attrs),
                                    engineSocket: this.paths.socket, guestEngineSocket: ENGINE_SOCK });
    }
    return this._volumes;
  }

  async ready() {
    try {
      await this.host.ready();
    } catch (err) {
      throw err.statusCode ? err : httpError(500, err.message);
    }
    if (!this.kernelVersion) {
      const r = await this.host.run(['uname', '-r']);
      if (r.code === 0) this.kernelVersion = r.stdout.trim();
    }
    if (!this._layersChecked) {
      this._layersChecked = true;
      setImmediate(() => this.gcLayers().catch(() => {}));    // once per daemon, in the background
    }
    if (this.host.kind === 'vm') {
      await this.hostfwd.listen();
      await this.hostfwd.ensureGuest();
    } else if (this.host.kind === 'wsl' && !this._wslGateway) {
      const r = await this.host.run(['/bin/sh', '-c', "ip route show default | awk '{print $3; exit}'"]);
      this._wslGateway = r.stdout.trim() || null;
    }
  }

  /*
    The address a container reaches this machine at (HOST_ALIAS, host.tnc.internal):
    the relayed one in the MicroVM, the WSL gateway on Windows, the network's
    gateway on Linux (as other engines do with host-gateway).
  */
  _hostGateway(endpoints = {}) {
    if (this._host?.kind === 'vm') return HOST_IP;
    if (this._host?.kind === 'wsl') return this._wslGateway;
    if (this._host?.kind === 'rootless') return this._host.gateway;   // pasta / slirp4netns reach this machine through the namespace's gateway
    return Object.values(endpoints).find(e => e.gateway)?.gateway || null;
  }

  // Label tnc.host-access=none: the container must not reach this machine (runtime/network.js ISOLATE_HOST).
  _hostIsolated(c) {
    return c.config?.Config?.Labels?.['tnc.host-access'] === 'none';
  }

  emitEvent(type, action, actorId, attributes = {}) {
    const ev = this.store.recordEvent(type, action, actorId, attributes);
    this.emit('event', ev);
  }

  // Event attributes for a container: its labels (clients filter events by them) plus image and name.
  _attrs(c, extra = {}) {
    const imgLabels = this.store.getImage(c.image)?.config?.config?.Labels || {};
    return { ...imgLabels, ...(c.config.Config.Labels || {}), image: c.config.imageRef, name: c.name, ...extra };
  }

  containerDir(id) { return path.join(this.paths.containers, id); }
  logFile(id)      { return path.join(this.containerDir(id), 'json.log'); }
  exitFile(id)     { return path.join(this.containerDir(id), 'exit'); }

  /* ── images ────────────────────────────────────────────────────────────── */

  linuxArch() {
    return GO_ARCH[process.arch] || process.arch;
  }

  findImage(refStr) {
    let familiar = null;
    try { familiar = parseReference(refStr).familiar; } catch (_) {}
    return this.store.findImage(refStr, familiar);
  }

  requireImage(refStr) {
    const img = this.findImage(refStr);
    if (!img) throw httpError(404, `No such image: ${refStr}`);
    return img;
  }

  /*
    Credentials for a registry: ones passed with the request, then the login
    saved by `synz login`, then a credential helper (image/credhelpers.js).
  */
  _credentials(domain, override) {
    if (override && override.username && typeof override.password === 'string') return { username: override.username, password: override.password };
    const saved = this.auth.get(domain);
    if (saved) return saved;
    let host;
    try { host = normalizeRegistry(domain); } catch (_) { return null; }
    const h = require('./image/credhelpers').lookup(host);
    return h ? { username: h.username, password: h.password } : null;
  }

  // platform: { arch, variant } or "linux/amd64"; default the Linux host's.
  async pull(refStr, progress = () => {}, { credentials, platform } = {}) {
    const ref = parseReference(refStr);
    const plat = typeof platform === 'string' ? parsePlatform(platform) : platform;
    const { image, fresh } = await pullImage(ref, {
      blobsDir: this.paths.blobs, arch: plat?.arch || this.linuxArch(), variant: plat?.variant,
      progress, credentials: this._credentials(ref.domain, credentials),
    });
    // dock config --trust-key: images in a covered repository must be signed (image/sign.js)
    const sign = require('./image/sign');
    if (sign.policyFor(ref).length) {
      const pulled = (image.repoDigests || []).find(d => d.startsWith(`${ref.familiarName}@`));
      await sign.enforcePolicy(this, ref, ref.digest || pulled?.split('@')[1] || null);
      progress({ status: `Signature verified for ${ref.familiar}` });
    }
    const saved = this.store.saveImage(image);
    progress({ status: fresh ? `Status: Downloaded newer image for ${ref.familiar}` : `Status: Image is up to date for ${ref.familiar}` });
    this.emitEvent('image', 'pull', ref.familiar, { name: ref.familiar });
    return saved;
  }

  /*
    Pushes name[:tag]. Without a tag (and none in name) every local tag of the
    repository is pushed. progress(msg) gets engine-API style messages.
  */
  async push(name, tag, progress = () => {}, { credentials } = {}) {
    const base = parseReference(name);
    if (base.digest) throw httpError(400, `cannot push a digest reference: ${name}`);
    const explicit = !!tag || name.lastIndexOf(':') > name.lastIndexOf('/');
    let refs;
    if (explicit) {
      refs = [parseReference(tag ? `${base.familiarName}:${tag}` : name)];
    } else {
      const prefix = `${base.familiarName}:`;
      refs = this.store.listImages().flatMap(i => i.repoTags).filter(t => t.startsWith(prefix)).map(t => parseReference(t));
      if (!refs.length) throw httpError(404, `An image does not exist locally with the tag: ${base.familiarName}`);
    }
    const creds = this._credentials(base.domain, credentials);
    const results = [];
    for (const ref of refs) {
      const img = this.findImage(ref.familiar);
      if (!img) throw httpError(404, `An image does not exist locally with the tag: ${ref.familiar}`);
      const sources = (img.repoDigests || []).map(d => { try { return parseReference(d); } catch (_) { return null; } })
        .filter(r => r && r.domain === ref.domain).map(r => r.path);
      const r = await pushImage(ref, img, { blobsDir: this.paths.blobs, credentials: creds, sources, progress });
      const repoDigest = `${ref.familiarName}@${r.digest}`;
      const others = (img.repoDigests || []).filter(d => !d.startsWith(`${ref.familiarName}@`));
      this.store.saveImage({ ...img, repoTags: [], repoDigests: [...others, repoDigest] });
      this.emitEvent('image', 'push', ref.familiar, { name: ref.familiar });
      results.push({ ref: ref.familiar, ...r });
    }
    return results;
  }

  /*
    Pushes several local images (one per platform) as one multi-platform
    image under name:tag. images: local references or IDs.
  */
  async pushIndex(name, images, progress = () => {}, { credentials } = {}) {
    const ref = parseReference(name);
    if (!ref.tag || ref.digest) throw httpError(400, `a multi-platform push needs a tag: ${name}`);
    if (!Array.isArray(images) || images.length === 0) throw httpError(400, 'no images to push');
    const entries = images.map(r => {
      const img = this.requireImage(r);
      const cfg = img.config || {};
      return { image: img, platform: { os: img.os || cfg.os || 'linux', architecture: img.architecture || cfg.architecture, variant: cfg.variant } };
    });
    const sources = entries.flatMap(e => (e.image.repoDigests || []).map(d => { try { return parseReference(d); } catch (_) { return null; } }))
      .filter(r => r && r.domain === ref.domain).map(r => r.path);
    const r = await pushIndex(ref, entries, { blobsDir: this.paths.blobs, credentials: this._credentials(ref.domain, credentials), sources, progress });
    this.emitEvent('image', 'push', ref.familiar, { name: ref.familiar });
    return r;
  }

  // GET /distribution/{name}/json: the registry's descriptor and platforms for a reference.
  async distribution(refStr, { credentials } = {}) {
    const ref = parseReference(refStr);
    const r = await describeRemote(ref, { blobsDir: this.paths.blobs, credentials: this._credentials(ref.domain, credentials) });
    return r;
  }

  // Image search on the public default registry: [{ name, description, star_count, is_official, is_automated }].
  async search(term, { limit = 25, filters = {} } = {}) {
    if (!term) throw httpError(400, 'a search term is required');
    const { DEFAULT_REGISTRY_SEARCH } = require('./api/wire');
    const url = new URL(DEFAULT_REGISTRY_SEARCH);
    url.searchParams.set('q', term);
    url.searchParams.set('n', String(Math.min(100, Math.max(1, limit))));
    let res;
    try { res = await fetch(url, { headers: { 'User-Agent': 'tnc-dock' }, signal: AbortSignal.timeout(20000) }); }
    catch (err) { throw httpError(502, `image search failed: ${err.cause?.code || err.message}`); }
    if (!res.ok) { await res.body?.cancel(); throw httpError(502, `image search failed: HTTP ${res.status}`); }
    const body = await res.json().catch(() => ({}));
    let results = (body.results || []).map(r => ({
      name: r.name || r.repo_name, description: r.description || r.short_description || '',
      star_count: r.star_count || 0, is_official: !!r.is_official, is_automated: !!r.is_automated,
    }));
    const one = k => (filters[k] || [])[0];
    if (one('is-official') !== undefined) results = results.filter(r => String(r.is_official) === String(one('is-official')));
    if (one('is-automated') !== undefined) results = results.filter(r => String(r.is_automated) === String(one('is-automated')));
    if (one('stars') !== undefined) results = results.filter(r => r.star_count >= Number(one('stars')));
    return results.slice(0, limit);
  }

  // Verifies a registry login and stores it. The password never leaves this process again except to that registry.
  async login({ username, password, serveraddress } = {}) {
    const host = normalizeRegistry(serveraddress);
    if (!username || typeof password !== 'string' || !password) throw httpError(400, 'username and password are required');
    await verifyLogin(host, { username, password });
    this.auth.set(host, { username, password });
    this.emitEvent('registry', 'login', host, { name: host });
    return host;
  }

  logout(serveraddress) {
    const host = normalizeRegistry(serveraddress);
    const removed = this.auth.remove(host);
    if (removed) this.emitEvent('registry', 'logout', host, { name: host });
    return { host, removed };
  }

  tagImage(refStr, repo, tag = 'latest') {
    const img = this.requireImage(refStr);
    const target = parseReference(tag ? `${repo}:${tag}` : repo);
    this.store.saveImage({ ...img, repoTags: [target.familiar] });
    this.emitEvent('image', 'tag', img.id, { name: target.familiar });
  }

  async removeImage(refStr, { force = false } = {}) {
    const img = this.requireImage(refStr);
    let familiar = null;
    try { familiar = parseReference(refStr).familiar; } catch (_) {}
    const users = this.store.listContainers().filter(c => c.image === img.id);
    const byTag = familiar && img.repoTags.includes(familiar);

    if (byTag && img.repoTags.length > 1) {
      this.store.setImageTags(img.id, img.repoTags.filter(t => t !== familiar));
      this.emitEvent('image', 'untag', img.id, { name: familiar });
      return [{ Untagged: familiar }];
    }
    if (users.length && !force) {
      throw httpError(409, `conflict: unable to remove repository reference "${refStr}" (must force) - container ${shortId(users[0].id)} is using its referenced image ${shortId(img.id)}`);
    }
    if (users.length && force) {
      // A forced removal of an image in use only untags it.
      this.store.setImageTags(img.id, []);
      return img.repoTags.map(t => ({ Untagged: t }));
    }

    this.store.deleteImage(img.id);
    const stillUsed = new Set();
    for (const other of this.store.listImages()) {
      stillUsed.add(other.id);
      for (const l of other.layers || []) stillUsed.add(l.digest);
    }
    const unused = [img.id, ...(img.layers || []).map(l => l.digest)].filter(d => !stillUsed.has(d));
    for (const d of unused) {
      const blob = path.join(this.paths.blobs, d.replace(/^sha256:/, ''));
      fs.rmSync(blob, { force: true });
      fs.rmSync(`${blob}.tar`, { force: true });     // plain-tar copy of a zstd layer (runtime/rootfs.js)
    }
    if (this._host && await this.host.isUp().catch(() => false)) {
      const hexes = (img.layers || []).map(l => l.digest).filter(d => !stillUsed.has(d)).map(d => d.replace(/^sha256:/, ''));
      if (hexes.length) await this.host.sh(LAYER_REMOVE, [this.rootfs.root, ...hexes]).catch(() => {});
    }
    this.emitEvent('image', 'delete', img.id, {});
    return [...img.repoTags.map(t => ({ Untagged: t })), ...(img.repoDigests || []).map(d => ({ Untagged: d })), { Deleted: img.id }];
  }

  /*
    Unpacked layers no image and no build-cache step needs any more: what an
    interrupted removal, a pruned build cache or userns-remap copies
    (layers-<range>/) leave on the Linux side. Not while a build runs: its
    steps' layers are in neither list yet.
  */
  async gcLayers() {
    if (this.building > 0 || !(await this.host.isUp().catch(() => false))) return 0;
    const keep = new Set();
    for (const img of this.store.listImages()) for (const l of img.layers || []) keep.add(l.digest.replace(/^sha256:/, ''));
    for (const r of this.store.db.prepare("SELECT digest FROM build_cache WHERE digest != ''").all()) keep.add(r.digest.replace(/^sha256:/, ''));
    const r = await this.host.sh(LAYER_GC, [this.rootfs.root], { input: [...keep].join('\n') + '\n' }).catch(() => ({ stdout: '' }));
    const n = Number(r.stdout.trim().split('\n').pop()) || 0;
    if (n) this.log(`removed ${n} unpacked layer${n === 1 ? '' : 's'} nothing uses`);
    return n;
  }

  /*
    build prune: the cache table, the layer blobs only it pointed at, and their
    unpacked copies. Returns { count, bytes }.
  */
  async pruneBuildCache() {
    const rows = this.store.db.prepare("SELECT digest FROM build_cache").all();
    this.store.db.exec('DELETE FROM build_cache');
    if (this.building > 0) return { count: rows.length, bytes: 0 };
    const used = new Set(this.store.listImages().flatMap(i => [i.id, ...(i.layers || []).map(l => l.digest)]));
    let bytes = 0;
    for (const d of new Set(rows.map(r => r.digest).filter(Boolean))) {
      if (used.has(d)) continue;
      const blob = path.join(this.paths.blobs, d.replace(/^sha256:/, ''));
      try { bytes += fs.statSync(blob).size; } catch (_) {}
      fs.rmSync(blob, { force: true });
      fs.rmSync(`${blob}.tar`, { force: true });
    }
    await this.gcLayers().catch(() => {});
    return { count: rows.length, bytes };
  }

  imageSummary(img) {
    return {
      Id: img.id,
      ParentId: '',
      RepoTags: img.repoTags,
      RepoDigests: img.repoDigests || [],
      Created: Math.floor(img.createdAt / 1000),
      Size: img.size,
      SharedSize: -1,
      VirtualSize: img.size,
      Labels: img.config?.config?.Labels || {},
      Containers: this.store.listContainers().filter(c => c.image === img.id).length,
    };
  }

  imageInspect(img) {
    const cfg = img.config || {};
    return {
      Id: img.id,
      RepoTags: img.repoTags,
      RepoDigests: img.repoDigests || [],
      Parent: '',
      Comment: cfg.comment || '',
      Created: cfg.created || iso(img.createdAt),
      Author: cfg.author || '',
      Config: cfg.config || {},
      Architecture: img.architecture || cfg.architecture,
      Variant: cfg.variant,
      Os: img.os || cfg.os,
      Size: img.size,
      VirtualSize: img.size,
      GraphDriver: { Name: 'overlayfs', Data: null },
      RootFS: { Type: 'layers', Layers: cfg.rootfs?.diff_ids || [] },
      Metadata: { LastTagTime: '0001-01-01T00:00:00Z' },
    };
  }

  /* ── build ─────────────────────────────────────────────────────────────── */

  /*
    Builds from a tar build context at contextTar. opts: { buildFile, tags,
    buildArgs, noCache, pull, quiet, target, labels, networkMode, platform,
    cacheFrom, cacheTo, ssh (an agent session id) }.
    out(msg) receives engine-API build stream messages.
  */
  async build(contextTar, opts, out) {
    const { Builder, normalizeTag } = require('./build/builder');
    await this.ready();
    const buildDir = path.join(this.paths.home, 'build', crypto.randomBytes(8).toString('hex'));
    const contextDir = path.join(buildDir, 'context');
    fs.mkdirSync(contextDir, { recursive: true });
    try {
      const { spawnSync } = require('child_process');
      completeTar(contextTar);
      const x = spawnSync('tar', ['-xf', contextTar, '-C', contextDir], { encoding: 'utf8' });
      if (x.status !== 0) throw httpError(400, `invalid build context: ${(x.stderr || '').trim()}`);

      const dfRel = opts.buildFile || BUILD_FILE;
      const dfPath = path.resolve(contextDir, dfRel);
      if (!dfPath.startsWith(contextDir + path.sep) || !fs.existsSync(dfPath)) {
        throw httpError(400, `Cannot locate the build file: ${dfRel}`);
      }
      const tags = (opts.tags || []).map(normalizeTag);
      // build --secret values travel in the context under .tnc-build-secrets/: move them out
      // of it before any COPY can see them; they live only as long as this build
      let secretsDir = null;
      const sent = path.join(contextDir, '.tnc-build-secrets');
      if (fs.existsSync(sent)) {
        secretsDir = path.join(buildDir, 'secrets');
        fs.renameSync(sent, secretsDir);
      }
      let extraContextsDir = null;
      const sentCtx = path.join(contextDir, '.tnc-build-contexts');
      if (fs.existsSync(sentCtx)) {
        extraContextsDir = path.join(buildDir, 'contexts');
        fs.renameSync(sentCtx, extraContextsDir);
      }
      const builder = new Builder(this, { ...opts, contextDir, buildDir, out, secretsDir, extraContextsDir, platform: parsePlatform(opts.platform) });
      this.building = (this.building || 0) + 1;
      let image;
      try { image = await builder.run(dfPath); } finally { this.building--; }
      const saved = this.store.saveImage({ ...image, repoTags: tags });
      out({ aux: { ID: saved.id } });
      if (opts.quiet) out({ stream: `${saved.id}\n` });
      else {
        out({ stream: `Successfully built ${shortId(saved.id)}\n` });
        for (const t of tags) out({ stream: `Successfully tagged ${t}\n` });
      }
      for (const t of tags) this.emitEvent('image', 'tag', saved.id, { name: t });
      return saved;
    } finally {
      fs.rmSync(buildDir, { recursive: true, force: true });
    }
  }

  /* ── containers: create ────────────────────────────────────────────────── */

  findContainer(ref) {
    const c = this.store.findContainer(ref);
    if (!c) throw httpError(404, `No such container: ${ref}`);
    return c;
  }

  _generateName() {
    for (let i = 0; i < 50; i++) {
      const name = `${ADJECTIVES[crypto.randomInt(ADJECTIVES.length)]}_${NOUNS[crypto.randomInt(NOUNS.length)]}`;
      if (!this.store.findContainer(name)) return name;
    }
    return `dock_${crypto.randomBytes(4).toString('hex')}`;
  }

  create(nameIn, body = {}, { platform } = {}) {
    if (nameIn && !NAME_RE.test(nameIn)) {
      throw httpError(400, `Invalid container name (${nameIn}), only [a-zA-Z0-9][a-zA-Z0-9_.-] are allowed`);
    }
    const name = nameIn ? nameIn.replace(/^\//, '') : this._generateName();
    const existing = this.store.findContainer(name);
    if (existing && existing.name === name) {
      throw httpError(409, `Conflict. The container name "/${name}" is already in use by container "${existing.id}". You have to remove (or rename) that container to be able to reuse that name.`);
    }
    if (!body.Image) throw httpError(400, 'Config cannot be empty in order to create a container');
    const image = this.requireImage(body.Image);
    const plat = parsePlatform(platform);
    if (plat && image.architecture && image.architecture !== plat.arch) {
      // the client pulls the right one and retries, like with a missing image
      throw httpError(404, `No such image: ${body.Image} for linux/${plat.arch} (the local one is linux/${image.architecture})`);
    }
    // GPUs and other CDI devices (runtime/cdi.js): checked here, resolved at start on the Linux side
    const cdiReq = require('./runtime/cdi').requested(body.HostConfig || {}).requests;
    if (cdiReq.length && process.platform === 'darwin') {
      throw httpError(400, 'GPUs and CDI devices cannot reach containers on macOS: Apple\'s Virtualization framework has no device passthrough');
    }

    const { HostConfig = {}, NetworkingConfig, ...config } = body;
    // Proxy settings (dock config --https-proxy …) for names neither the client nor the image sets.
    const proxy = require('./config').containerProxyEnv(undefined, 'host.tnc.internal');
    const setNames = new Set([...(config.Env || []), ...(image.config?.config?.Env || [])].map(e => String(e).split('=')[0]));
    const proxyEnv = Object.entries(proxy).filter(([k]) => !setNames.has(k)).map(([k, v]) => `${k}=${v}`);
    if (proxyEnv.length) config.Env = [...(config.Env || []), ...proxyEnv];
    const joined = joinedContainer(HostConfig.NetworkMode);
    if (joined) {
      this.findContainer(joined);
      if (Object.keys(HostConfig.PortBindings || {}).length) throw httpError(400, 'conflicting options: port publishing and the container network mode');
    }
    const networks = joined ? [] : this._wantedNetworks(HostConfig.NetworkMode, NetworkingConfig?.EndpointsConfig);
    const args = processArgs(config, image.config?.config || {});
    if (args.length === 0) throw httpError(400, 'No command specified');

    validateLogConfig(HostConfig.LogConfig);
    const userns = this._containerUserns(HostConfig);
    const id = crypto.randomBytes(32).toString('hex');
    const mounts = this.volumes.resolve(HostConfig, image.config?.config || {});
    this._volumesFrom(HostConfig.VolumesFrom, mounts);
    const dir = this.containerDir(id);
    fs.mkdirSync(dir, { recursive: true });

    const c = this.store.insertContainer({
      id, name, image: image.id, state: 'created',
      config: { Config: config, HostConfig, imageRef: body.Image, networks },
      runtime: {
        restartCount: 0,
        volumes: mounts.volumes,
        anonymousVolumes: mounts.anonymous,
        ociMounts: mounts.ociMounts,
        apiMounts: mounts.apiMounts,
        ...(userns ? { userns } : {}),
      },
    });
    this.emitEvent('container', 'create', id, { ...(image.config?.config?.Labels || {}), ...(config.Labels || {}), image: body.Image, name });
    return { Id: c.id, Warnings: [] };
  }

  /*
    userns-remap (runtime/userns.js): the id range containers' root maps to,
    resolved once per daemon; null when it is off or dock is not on Linux as root.
  */
  usernsRange() {
    if (this._userns !== undefined) return this._userns;
    const { remapSetting, resolveRemap } = require('./runtime/userns');
    const setting = remapSetting();
    this._userns = null;
    if (!setting || setting === 'off') return null;
    if (this.host.kind !== 'local') {
      this.log(`userns-remap is for dock on Linux as root; not used here (${this.host.kind})`);
      return null;
    }
    this._userns = resolveRemap(setting);
    return this._userns;
  }

  // Whether this runtime's tnc-shim knows a mode (an older one prints its usage and exits 2). argv: a harmless call.
  async _shimSupports(mode, argv) {
    this._shimModes = this._shimModes || new Map();
    if (!this._shimModes.has(mode)) {
      const { shim } = this.host.binaries();
      const r = await this.host.run([shim, mode, ...argv]).catch(() => ({ code: 2, stderr: 'usage: tnc-shim --log' }));
      this._shimModes.set(mode, !(r.code === 2 && /usage: tnc-shim --log/.test(r.stderr || '')));
    }
    return this._shimModes.get(mode);
  }

  // The range a new container runs in, or null (--userns=host, or remap off).
  _containerUserns(hc = {}) {
    const mode = hc.UsernsMode || '';
    if (mode && mode !== 'host') throw httpError(400, `--userns=${mode} is not supported (use host, or set dock config --userns-remap)`);
    const range = this.usernsRange();
    if (!range || mode === 'host') return null;
    if (hc.Privileged) throw httpError(400, 'privileged mode is incompatible with user namespaces; run it in the host user namespace: --privileged --userns=host');
    for (const [key, flag] of [['NetworkMode', '--network'], ['PidMode', '--pid'], ['IpcMode', '--ipc'], ['UTSMode', '--uts']]) {
      if (hc[key] === 'host') throw httpError(400, `${flag}=host is incompatible with user namespaces; add --userns=host`);
    }
    return { uid: range.uid, gid: range.gid, size: range.size };
  }

  // Gives what a remapped container must write to (its /etc files, new volumes) to the range's root.
  _chownForUserns(c, dir) {
    const r = c.runtime.userns;
    if (!r) return;
    for (const f of ['hostname', 'hosts', 'resolv.conf']) { try { fs.chownSync(path.join(dir, f), r.uid, r.gid); } catch (_) {} }
    for (const name of c.runtime.volumes || []) {
      const v = this.store.getVolume(name);
      if (!v) continue;
      try {
        const st = fs.statSync(v.mountpoint);
        // only a volume nobody has written to yet: data a user put there keeps its owners
        if (st.uid === 0 && fs.readdirSync(v.mountpoint).length === 0) fs.chownSync(v.mountpoint, r.uid, r.gid);
      } catch (_) {}
    }
  }

  // --volumes-from NAME[:ro|rw]: the other container's volumes and binds, at the same paths.
  _volumesFrom(list = [], mounts) {
    const taken = new Set(mounts.ociMounts.map(m => m.destination));
    for (const spec of list || []) {
      const [ref, mode] = String(spec).split(':');
      const src = this.findContainer(ref);
      const ro = mode === 'ro';
      for (const m of src.runtime.ociMounts || []) {
        if (m.type !== 'bind' || taken.has(m.destination)) continue;
        const opts = m.options.filter(o => o !== 'ro' && o !== 'rw');
        mounts.ociMounts.push({ ...m, options: [...opts, ro ? 'ro' : (m.options.includes('ro') && mode !== 'rw' ? 'ro' : 'rw')] });
        const api = (src.runtime.apiMounts || []).find(a => a.Destination === m.destination);
        if (api) mounts.apiMounts.push({ ...api, RW: !ro && api.RW, Mode: ro ? 'ro' : api.Mode });
        taken.add(m.destination);
      }
      for (const v of src.runtime.volumes || []) if (!mounts.volumes.includes(v)) mounts.volumes.push(v);
    }
  }

  // [{ name, aliases }] with the primary network first.
  _wantedNetworks(mode, endpointsConfig = {}) {
    this.host; // initialise runtime helpers
    const primary = this.network.resolve(mode);
    const aliasesFor = net => endpointsConfig?.[net.name]?.Aliases || endpointsConfig?.[mode]?.Aliases || [];
    const wanted = [{ name: primary.name, aliases: aliasesFor(primary) }];
    for (const ref of Object.keys(endpointsConfig || {})) {
      const net = this.network.resolve(ref);
      if (wanted.some(w => w.name === net.name)) continue;
      if (['host', 'null'].includes(primary.driver) || ['host', 'null'].includes(net.driver)) {
        throw httpError(400, 'container cannot be connected to multiple networks with one of the networks in host or none mode');
      }
      wanted.push({ name: net.name, aliases: endpointsConfig[ref].Aliases || [] });
    }
    return wanted;
  }

  /* ── name resolution (/etc/hosts) ──────────────────────────────────────── */

  _hostname(c) {
    return c.config.Config.Hostname || c.id.slice(0, 12);
  }

  _hostsContent(c) {
    const lines = ['127.0.0.1\tlocalhost', '::1\tlocalhost ip6-localhost ip6-loopback'];
    const eps = c.runtime.networks || {};
    const own = Object.values(eps).find(e => e.ip);
    if (own) lines.push(`${own.ip}\t${this._hostname(c)}`);
    if (own?.ip6) lines.push(`${own.ip6}\t${this._hostname(c)}`);
    const seen = new Set();
    for (const [netName, ep] of Object.entries(eps)) {
      let net;
      try { net = this.network.resolve(netName); } catch (_) { continue; }
      if (!net.dns || !ep.ip) continue;
      for (const peer of this.store.listContainers()) {
        if (peer.id === c.id || peer.state !== 'running') continue;
        const pe = peer.runtime.networks?.[netName];
        if (!pe?.ip || seen.has(`${netName}:${peer.id}`)) continue;
        seen.add(`${netName}:${peer.id}`);
        const names = [...new Set([peer.name, ...(pe.aliases || []), this._hostname(peer), peer.id.slice(0, 12)])];
        lines.push(`${pe.ip}\t${names.join(' ')}`);
        if (pe.ip6) lines.push(`${pe.ip6}\t${names.join(' ')}`);
      }
    }
    const gw = this._hostGateway(eps);
    const extra = (c.config.HostConfig.ExtraHosts || []).map(h => { const i = h.search(/[:=]/); return [h.slice(0, i), h.slice(i + 1)]; });
    if (gw && !extra.some(([name]) => name === HOST_ALIAS)) lines.push(`${gw}\t${HOST_ALIAS} host.tnc.internal`);
    for (const [name, ip] of extra) {
      const addr = ip === 'host-gateway' ? gw : ip;
      if (addr) lines.push(`${addr}\t${name}`);
    }
    return lines.join('\n') + '\n';
  }

  // Rewrites /etc/hosts in place (same inode, so the bind mount sees it) for
  // every running container that shares a network with `names`.
  _refreshHosts(netNames) {
    const wanted = new Set(netNames);
    for (const c of this.store.listContainers()) {
      if (c.state !== 'running') continue;
      if (!Object.keys(c.runtime.networks || {}).some(n => wanted.has(n))) continue;
      try { fs.writeFileSync(path.join(this.containerDir(c.id), 'hosts'), this._hostsContent(c)); } catch (_) {}
    }
    this._refreshDns().catch(err => this.log(`dns: ${err.message}`));
  }

  /* ── embedded DNS (tnc-shim dns, 127.0.0.11 in containers) ─────────────── */

  /*
    Who is on which user-defined network, for the resolver (the dns mode of
    native/tnc-shim/shim.c): each such container's network namespace (the
    resolver listens on 127.0.0.11 inside it), its networks, and the names on
    them. starting: { c, endpoints } of a container about to start, so its
    first lookup already finds the resolver.
  */
  _dnsRecords(starting = null) {
    const lines = [];
    const list = this.store.listContainers().filter(c => c.state === 'running' && c.id !== starting?.c.id);
    const entries = list.map(c => [c, c.runtime.networks || {}]);
    if (starting) entries.push([starting.c, starting.endpoints]);
    for (const [c, endpoints] of entries) {
      const key = c.id.slice(0, 12);
      let listed = false;
      for (const [netName, ep] of Object.entries(endpoints)) {
        let net;
        try { net = this.network.resolve(netName); } catch (_) { continue; }
        if (!net.dns || !ep.ip) continue;
        const nk = net.id.slice(0, 12);
        if (!listed) { lines.push(`s /var/run/netns/${this.network.names(c.id, 0).ns} ${key}`); listed = true; }
        lines.push(`n ${key} ${nk}`);
        for (const name of new Set([c.name, ...(ep.aliases || []), this._hostname(c), key])) {
          if (!/^[A-Za-z0-9_][A-Za-z0-9_.-]*$/.test(name)) continue;
          lines.push(`a ${nk} ${name} ${ep.ip}`);
          if (ep.ip6) lines.push(`a ${nk} ${name} ${ep.ip6}`);      // AAAA
        }
      }
    }
    if (this._overlayNames) lines.push(...this._overlayNames.dnsLines());   // containers on other machines of an overlay
    return lines.join('\n') + '\n';
  }

  // Writes the records; one resolver serves every container and reloads them on SIGHUP.
  async _refreshDns(starting = null) {
    if ((process.env.SYNZ_DOCK_DNS || process.env.TNC_DOCK_DNS) === '0' || !this._host || this._dnsSupported === false) return;
    if (this.host.kind === 'local') {
      if (!this._overlayNames) this._overlayNames = new (require('./runtime/overlaydns').OverlayNames)(this);
      this._overlayNames.sync();
    }
    const text = this._dnsRecords(starting);
    const file = path.join(this.paths.home, 'dns', 'records');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, text);
    fs.renameSync(tmp, file);
    if (this._dns && !this._dns.dead) { this._dns.proc.kill('SIGHUP'); return; }
    if (!/^s /m.test(text)) return;                      // no container on a user network yet
    const upstream = ((await this._resolvConf()).match(/^nameserver\s+\S+/gm) || []).map(l => l.split(/\s+/)[1]).join(',') || '1.1.1.1';
    const proc = this.host.spawn([this.host.binaries().shim, 'dns', this.host.guestPath(file), upstream]);
    const entry = { proc, dead: false };
    proc.stdout.resume();
    proc.stderr.on('data', d => this.log(`dns: ${String(d).trim()}`));
    proc.exited.then(code => { entry.dead = true; if (this._dns === entry) { this._dns = null; this.log(`dns resolver exited (${code})`); } });
    this._dns = entry;
  }

  /*
    A container uses the embedded resolver when its first network is a
    user-defined one, it sets no --dns, and the runtime's tnc-shim has the dns
    mode (an older runtime bundle does not: those containers keep the
    upstream servers, as before, until `synz dock setup`).
  */
  async _usesEmbeddedDns(hostConfig, endpoints) {
    if ((process.env.SYNZ_DOCK_DNS || process.env.TNC_DOCK_DNS) === '0' || hostConfig.Dns?.length) return false;
    const [first, ep] = Object.entries(endpoints || {})[0] || [];
    if (!first || !ep?.ip) return false;
    try { if (!this.network.resolve(first).dns) return false; } catch (_) { return false; }
    if (this._dnsSupported === undefined) {
      const r = await this.host.run([this.host.binaries().shim, 'dns']).catch(() => ({ stderr: '' }));
      this._dnsSupported = /tnc-shim dns/.test(r.stderr || '');
      if (!this._dnsSupported) this.log('dns: this runtime\'s tnc-shim has no resolver; user networks use /etc/hosts only (update: synz dock setup)');
    }
    return this._dnsSupported;
  }

  /* ── containers: start ─────────────────────────────────────────────────── */

  async _resolvConf() {
    if (this._resolv) return this._resolv;
    if (this.host.resolvConf) return (this._resolv = this.host.resolvConf());
    // systemd-resolved hosts point /etc/resolv.conf at 127.0.0.53, which a
    // container cannot reach; its upstream list lives in /run/systemd/resolve.
    let r = await this.host.run(['cat', '/run/systemd/resolve/resolv.conf']);
    if (r.code !== 0) r = await this.host.run(['cat', '/etc/resolv.conf']);
    const servers = (r.stdout.match(/^nameserver\s+(\S+)/gm) || []).map(l => l.split(/\s+/)[1]).filter(ip => !ip.startsWith('127.'));
    this._resolv = (servers.length ? servers : ['1.1.1.1', '8.8.8.8']).map(s => `nameserver ${s}`).join('\n') + '\n';
    return this._resolv;
  }

  // /etc/resolv.conf for a container: --dns, --dns-search and --dns-option over the host's servers.
  async _containerResolv(hostConfig, hostNetwork, embedded = false) {
    if (embedded) {
      // the incumbent layout for user-defined networks: the embedded resolver, ndots:0
      const base = await this._resolvConf();
      const search = hostConfig.DnsSearch?.length ? [`search ${hostConfig.DnsSearch.join(' ')}`] : base.split('\n').filter(l => /^search\s/.test(l));
      const options = hostConfig.DnsOptions?.length ? hostConfig.DnsOptions : ['ndots:0'];
      return ['nameserver 127.0.0.11', ...search, `options ${options.join(' ')}`].join('\n') + '\n';
    }
    const base = hostNetwork && !this.host.resolvConf ? (await this.host.run(['cat', '/etc/resolv.conf'])).stdout : await this._resolvConf();
    const servers = hostConfig.Dns?.length ? hostConfig.Dns.map(s => `nameserver ${s}`) : base.split('\n').filter(l => /^nameserver\s/.test(l));
    const search = hostConfig.DnsSearch?.length ? [`search ${hostConfig.DnsSearch.join(' ')}`] : base.split('\n').filter(l => /^search\s/.test(l));
    const options = hostConfig.DnsOptions?.length ? [`options ${hostConfig.DnsOptions.join(' ')}`] : base.split('\n').filter(l => /^options\s/.test(l));
    return [...servers, ...search, ...options].join('\n') + '\n';
  }

  // --device /dev/x[:/dev/y[:rwm]] → device numbers looked up on the Linux side.
  async _devices(list = []) {
    const out = [];
    for (const d of list || []) {
      const r = await this.host.run(['stat', '-L', '-c', '%t %T %F %u %g %a', d.PathOnHost]);
      if (r.code !== 0) throw httpError(400, `error gathering device information while adding custom device "${d.PathOnHost}": no such file or directory`);
      const [maj, min, ...rest] = r.stdout.trim().split(' ');
      const kind = rest.slice(0, -3).join(' ');
      const [uid, gid, mode] = rest.slice(-3);
      if (!/character|block/.test(kind)) throw httpError(400, `${d.PathOnHost} is not a device`);
      out.push({ path: d.PathInContainer || d.PathOnHost, type: /block/.test(kind) ? 'b' : 'c',
                 major: parseInt(maj, 16), minor: parseInt(min, 16), fileMode: parseInt(mode, 8) | (/block/.test(kind) ? 0o60000 : 0o20000),
                 uid: Number(uid), gid: Number(gid), CgroupPermissions: d.CgroupPermissions || 'rwm' });
    }
    return out;
  }

  // One start per container at a time: the restart-policy timer, a client and
  // an orchestrator may all try at once; later callers wait for the first.
  async start(ref) {
    const id = this.findContainer(ref).id;
    const inflight = this.starting.get(id);
    if (inflight) {
      await inflight.catch(() => {});
      return this.store.getContainer(id)?.state === 'running' ? 'notModified' : this.start(id);
    }
    const run = this._start(id);
    this.starting.set(id, run);
    try {
      return await run;
    } finally {
      this.starting.delete(id);
    }
  }

  async _start(ref) {
    let c = this.findContainer(ref);
    if (c.state === 'running') {
      if (await this._stillRunning(c)) return 'notModified';
      // recorded as running, but its Linux side is gone (the VM restarted before the reconciler noticed)
      await this._onExit(c, 255, 'container runtime lost (the Linux host or MicroVM restarted)');
      c = this.findContainer(c.id);
    }
    if (c.state === 'removing') throw httpError(409, `container ${c.id} is marked for removal and cannot be started`);
    await this.ready();
    // a cp or export into the stopped container holds its overlay: let it finish first
    for (let i = 0; i < 600 && !this.fs.idle(c.id); i++) await sleep(50);

    const image = this.store.getImage(c.image);
    if (!image) throw httpError(404, `No such image: ${c.config.imageRef}`);
    if (image.architecture && image.architecture !== this.linuxArch()) await this.emulation.ensure(image.architecture);
    const imgCfg = image.config?.config || {};
    const { Config: config, HostConfig: hostConfig } = c.config;
    const id = c.id;
    const dir = this.containerDir(id);
    const g = p => this.host.guestPath(p);
    const cwd = config.WorkingDir || imgCfg.WorkingDir || '/';
    const hostname = config.Hostname || id.slice(0, 12);

    let att = null;
    let ports = {};
    try {
      if (this.volumes.linuxSide && c.runtime.volumes?.length) {
        await this.host.sh('for d; do mkdir -p "$d"; done', c.runtime.volumes.map(v => this.volumes.linuxDir(v)));
      }
      if (c.runtime.userns && !(await this._shimSupports('idshift', ['/proc/self/no-such-dir', '0', '0', '1', 'to']))) {
        throw httpError(501, 'userns-remap needs dock runtime 0.2.3 or newer: run synz dock setup (or start this container with --userns host)');
      }
      const rootfs = await this.rootfs.prepare(id, image, cwd, { userns: c.runtime.userns });

      const userSpec = config.User || imgCfg.User || '';
      const needsLookup = userSpec && userSpec.split(':').some(p => !/^\d+$/.test(p));
      const user = needsLookup
        ? resolveUser(userSpec, await this.rootfs.readFile(id, '/etc/passwd'), await this.rootfs.readFile(id, '/etc/group'))
        : resolveUser(userSpec);
      if (hostConfig.GroupAdd?.length) {
        const names = hostConfig.GroupAdd.some(g => !/^\d+$/.test(String(g)));
        user.additionalGids = additionalGids(hostConfig.GroupAdd, names ? await this.rootfs.readFile(id, '/etc/group') : '');
      }
      const cdi = require('./runtime/cdi');
      const { requests: cdiRequests, devices: plainDevices } = cdi.requested(hostConfig);
      const devices = await this._devices(plainDevices);
      if (hostConfig.Privileged) {
        const have = new Set(devices.map(d => d.path));
        for (const d of await this._hostDevices()) if (!have.has(d.path)) devices.push(d);
      }
      let cdiEdits = null;
      if (cdiRequests.length) {
        const listing = await this.host.run(['/bin/sh', '-c', cdi.LIST_SCRIPT]);
        cdiEdits = cdi.resolve(cdiRequests, cdi.parseSpecs(listing.stdout));
        for (const n of cdiEdits.deviceNodes) {
          devices.push(...await this._devices([{ PathOnHost: n.hostPath || n.path, PathInContainer: n.path, CgroupPermissions: n.permissions || 'rwm' }]));
        }
      }

      // --network container:<other>: share that running container's network namespace (a pod)
      const joined = joinedContainer(hostConfig.NetworkMode);
      let peer = null;
      if (joined) {
        peer = this.findContainer(joined);
        if (peer.state !== 'running' || !peer.runtime.network) throw httpError(409, `cannot join the network of ${peer.name}: it is not running`);
        att = { nsPath: peer.runtime.network.nsPath, endpoints: {} };
      } else {
        att = await this.network.attachAll(id, c.config.networks || this._wantedNetworks(hostConfig.NetworkMode));
      }
      // no way back to this machine (a workspace's guest container); not started if that fails
      if (this._hostIsolated(c) && att.nsPath) {
        await this.network.isolateHost(id, [this._hostGateway(att.endpoints), ...Object.values(att.endpoints).map(e => e.gateway)]);
      }
      const primary = Object.values(att.endpoints)[0] || {};

      fs.writeFileSync(path.join(dir, 'hostname'), hostname + '\n');
      if (peer) {
        // a shared namespace: same hosts and resolver as the container it joins
        for (const f of ['hosts', 'resolv.conf']) fs.copyFileSync(path.join(this.containerDir(peer.id), f), path.join(dir, f));
      } else {
        fs.writeFileSync(path.join(dir, 'hosts'), this._hostsContent({ ...c, runtime: { ...c.runtime, networks: att.endpoints } }));
        const embeddedDns = await this._usesEmbeddedDns(hostConfig, att.endpoints);
        fs.writeFileSync(path.join(dir, 'resolv.conf'), await this._containerResolv(hostConfig, att.nsPath === null, embeddedDns));
        if (embeddedDns) await this._refreshDns({ c, endpoints: att.endpoints }).catch(err => this.log(`dns: ${err.message}`));
      }
      this._chownForUserns(c, dir);

      const env = mergeEnv(imgCfg.Env, [`HOSTNAME=${hostname}`, ...(cdiEdits?.env || []), ...(config.Env || [])]);
      const { shim: shimBin } = this.host.binaries();
      const args = processArgs(config, imgCfg);
      const spec = buildSpec({
        id, rootfs, cwd, user, hostname, nsPath: att.nsPath, hostConfig, terminal: !!config.Tty, devices,
        cgroupParent: this.host.cgroupParent?.(), userns: c.runtime.userns,
        // --init: tnc-shim runs as PID 1, forwards signals and reaps zombies
        args: hostConfig.Init ? ['/sbin/tnc-init', 'init', '--', ...args] : args,
        env,
        mounts: [
          ...(hostConfig.Init ? [{ destination: '/sbin/tnc-init', type: 'bind', source: shimBin, options: ['rbind', 'ro'] }] : []),
          { destination: '/etc/hostname',    type: 'bind', source: g(path.join(dir, 'hostname')),    options: ['rbind', 'rw'] },
          { destination: '/etc/hosts',       type: 'bind', source: g(path.join(dir, 'hosts')),       options: ['rbind', 'rw'] },
          { destination: '/etc/resolv.conf', type: 'bind', source: g(path.join(dir, 'resolv.conf')), options: ['rbind', 'rw'] },
          ...(c.runtime.ociMounts || []),
          ...(cdiEdits ? cdi.ociMounts(cdiEdits) : []),
        ],
      });
      if (cdiEdits && Object.keys(cdiEdits.hooks).length) spec.hooks = cdiEdits.hooks;   // e.g. the NVIDIA toolkit's ldconfig hook
      fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify(spec, null, 2));
      fs.rmSync(this.exitFile(id), { force: true });

      if (primary.ip) ports = await this.ports.start(id, hostConfig.PortBindings, primary.ip);

      const { shim, crun } = this.host.binaries();
      const logType = logDriverType(hostConfig.LogConfig);
      const logPathGuest = logType === 'none' ? '/dev/null' : g(this.logFile(id));
      const logOffset = logType !== 'none' && fs.existsSync(this.logFile(id)) ? fs.statSync(this.logFile(id)).size : 0;
      const shimArgs = ['--log', logPathGuest, '--exit', g(this.exitFile(id)), '--ctl', this.rootfs.ctlFifo(id),
                        ...logRotationArgs(hostConfig.LogConfig),
                        ...(c.runtime.userns ? ['--stdio-owner', `${c.runtime.userns.uid}:${c.runtime.userns.gid}`] : [])];
      const crunArgs = [crun, `--cgroup-manager=${this.host.cgroupManager?.() || 'cgroupfs'}`, 'run', '--bundle', g(dir)];
      if (config.OpenStdin) shimArgs.push('--stdin', this.rootfs.stdinFifo(id));
      if (config.Tty) {
        shimArgs.push('--console', this.rootfs.consoleSock(id));
        crunArgs.push('--console-socket', this.rootfs.consoleSock(id));
      }
      // leftover runtime state (a crash, a killed crun) would make "run" fail with "already exists"
      await this.host.run([crun, 'delete', '-f', id]);
      await this.host.check([shim, ...shimArgs, '--', ...crunArgs, id]);

      const pid = await this._waitForStart(id, logOffset);
      c = this.store.updateContainer(id, {
        state: 'running',
        runtime: { ...c.runtime, pid, health: null, networks: att.endpoints, network: { nsPath: att.nsPath }, ip: primary.ip || null,
                   ports, startedAt: Date.now(), finishedAt: null, exitCode: 0, error: '', manualStop: false, paused: false,
                   cgroupPath: spec.linux.cgroupsPath },
      });
      this._refreshHosts(Object.keys(att.endpoints));
      this.fsevents.track(id, c.runtime.apiMounts);
      this.logForwarder.start(c, this.logFile(id));
      this.emitEvent('container', 'start', id, this._attrs(c));
      this._ensureReconciler();
      this._startHealth(c);
      return 'started';
    } catch (err) {
      if (this.ports) this.ports.stop(id);
      if (att) await this.network.detachAll(id, att.endpoints);
      await this.rootfs.unmount(id).catch(() => {});
      // A container that never started stays "created" but records the error and code.
      const code = err.exitCode ?? 128;
      this.store.updateContainer(id, { state: c.state === 'created' ? 'created' : 'exited',
        runtime: { ...c.runtime, error: err.message, exitCode: code, finishedAt: Date.now() } });
      throw err.statusCode ? err : httpError(500, err.message);
    }
  }

  /*
    Waits until crun reports the container running (returns its pid), or the
    container already exited. If it died before running its entrypoint (crun
    error such as "executable file not found"), the start fails with an
    "OCI runtime create failed" error.
  */
  async _waitForStart(id, logOffset) {
    const { crun } = this.host.binaries();
    for (let i = 0; i < 40; i++) {
      if (fs.existsSync(this.exitFile(id))) {
        const code = parseInt(fs.readFileSync(this.exitFile(id), 'utf8'), 10);
        const crunError = this._crunErrorSince(id, logOffset);
        if (crunError) {
          fs.rmSync(this.exitFile(id), { force: true });
          const err = httpError(400, `failed to create task for container: OCI runtime create failed: ${crunError}`);
          err.exitCode = /not found|No such file/.test(crunError) ? 127 : /ermission denied/.test(crunError) ? 126 : (code || 127);
          throw err;
        }
        return 0;
      }
      const r = await this.host.run([crun, 'state', id]);
      if (r.code === 0) {
        try {
          const st = JSON.parse(r.stdout);
          if (st.status === 'running') return st.pid || 0;
        } catch (_) {}
      }
      await sleep(50);
    }
    return 0;
  }

  _crunErrorSince(id, offset) {
    try {
      const fd = fs.openSync(this.logFile(id), 'r');
      const size = fs.fstatSync(fd).size;
      const buf = Buffer.alloc(Math.max(0, size - offset));
      fs.readSync(fd, buf, 0, buf.length, offset);
      fs.closeSync(fd);
      for (const line of buf.toString('utf8').split('\n')) {
        if (!line) continue;
        const e = JSON.parse(line);
        if (e.stream === 'stderr' && CRUN_CREATE_ERROR.some(re => re.test(e.log))) return e.log.replace(/^crun: /, '').trim();
      }
    } catch (_) {}
    return null;
  }

  /* ── containers: stop / kill / wait / remove ───────────────────────────── */

  _waitFor(id, condition) {
    return new Promise(resolve => {
      if (!this.waiters.has(id)) this.waiters.set(id, []);
      this.waiters.get(id).push({ condition, resolve });
    });
  }

  _resolveWaiters(id, kind, code) {
    const list = this.waiters.get(id) || [];
    const keep = [];
    for (const w of list) {
      if (kind === 'removed' || w.condition !== 'removed') w.resolve({ StatusCode: code, Error: null });
      else keep.push(w);
    }
    if (keep.length) this.waiters.set(id, keep); else this.waiters.delete(id);
  }

  wait(ref, condition = 'not-running') {
    const c = this.findContainer(ref);
    if (!['not-running', 'next-exit', 'removed'].includes(condition)) throw httpError(400, `invalid condition: "${condition}"`);
    if (condition === 'not-running' && c.state !== 'running') {
      return Promise.resolve({ StatusCode: c.runtime.exitCode || 0, Error: null });
    }
    return this._waitFor(c.id, condition);
  }

  async _signal(c, signal) {
    const { crun } = this.host.binaries();
    const r = await this.host.run([crun, 'kill', c.id, signalArg(signal)]);
    return r.code === 0;
  }

  /*
    Every device node of the Linux side, for a privileged container (its device
    cgroup already allows all): kubelet in kind reads /dev/kmsg, image builds use
    loop devices, … In the MicroVM and WSL the disks are left out: a container
    should not stumble onto the disk every other container lives on.
  */
  async _hostDevices() {
    const skipDisks = this.host.kind === 'vm' || this.host.kind === 'wsl';
    const r = await this.host.run(['/bin/sh', '-c',
      "find /dev -xdev \\( -type c -o -type b \\) ! -path '/dev/pts/*' ! -path '/dev/shm/*' ! -path '/dev/mqueue/*' 2>/dev/null"]);
    const nodes = r.stdout.split('\n').filter(Boolean)
      .filter(p => !['/dev/console', '/dev/ptmx', '/dev/tty'].includes(p))
      .filter(p => !(skipDisks && /^\/dev\/(vd|sd|nvme|xvd|hd|dm-|mapper\/)/.test(p)));
    const out = [];
    for (const p of nodes) {
      try { out.push(...await this._devices([{ PathOnHost: p, PathInContainer: p, CgroupPermissions: 'rwm' }])); } catch (_) { /* gone meanwhile */ }
    }
    return out;
  }

  async stop(ref, timeoutSec) {
    const c = this.findContainer(ref);
    if (c.state !== 'running') return 'notModified';
    await this.ready();
    await this._thaw(c);
    this.store.updateContainer(c.id, { runtime: { ...c.runtime, manualStop: true } });
    const imgCfg = this.store.getImage(c.image)?.config?.config || {};
    const signal = c.config.Config.StopSignal || imgCfg.StopSignal || 'SIGTERM';
    const t = Number.isFinite(timeoutSec) ? timeoutSec : (c.config.Config.StopTimeout ?? 10);

    const exited = this._waitFor(c.id, 'next-exit');
    await this._signal(c, signal);
    const first = await Promise.race([exited, sleep(t * 1000).then(() => null)]);
    if (!first) {
      await this._signal(c, 'SIGKILL');
      await Promise.race([exited, sleep(10000)]);
    }
    return 'stopped';
  }

  async kill(ref, signal = 'SIGKILL') {
    const c = this.findContainer(ref);
    if (c.state !== 'running') throw httpError(409, `Cannot kill container: ${ref}: Container ${c.id} is not running`);
    await this.ready();
    if (String(signal).replace(/^SIG/, '') === 'KILL' || signal === 9 || signal === '9') await this._thaw(c);
    this.store.updateContainer(c.id, { runtime: { ...c.runtime, manualStop: true } });
    if (!(await this._signal(c, signal))) throw httpError(500, `Cannot kill container ${ref}: crun kill failed`);
  }

  async restart(ref, timeoutSec) {
    await this.stop(ref, timeoutSec);
    await this.start(ref);
  }

  async remove(ref, { force = false, volumes = false } = {}) {
    let c = this.findContainer(ref);
    if (c.state === 'running' && !force) {
      throw httpError(409, `You cannot remove a running container ${c.id}. Stop the container before attempting removal or force remove`);
    }
    if (c.state === 'removing') return;
    const wasRunning = c.state === 'running';
    c = this.store.updateContainer(c.id, { state: 'removing', runtime: { ...c.runtime, manualStop: true } });
    if (wasRunning) {
      await this.ready();
      await this._thaw(c);
      const exited = this._waitFor(c.id, 'next-exit');
      await this._signal(c, 'SIGKILL');
      await Promise.race([exited, sleep(10000)]);
      c = this.store.getContainer(c.id);
    }
    await this._destroy(c, volumes);
  }

  async _destroy(c, removeAnonymous) {
    if (this._host && await this.host.isUp().catch(() => false)) {
      await this.rootfs.remove(c.id).catch(err => this.log(`rootfs cleanup for ${c.id}: ${err.message}`));
    }
    fs.rmSync(this.containerDir(c.id), { recursive: true, force: true });
    this.store.deleteContainer(c.id);
    if (removeAnonymous) {
      for (const v of c.runtime.anonymousVolumes || []) {
        try { this.volumes.remove(v); } catch (_) {}
      }
    }
    this.emitEvent('container', 'destroy', c.id, this._attrs(c));
    this._resolveWaiters(c.id, 'removed', c.runtime.exitCode || 0);
  }

  /* ── pause / rename / update ───────────────────────────────────────────── */

  async pause(ref) {
    const c = this.findContainer(ref);
    if (c.state !== 'running') throw httpError(409, `Container ${c.id} is not running`);
    if (c.runtime.paused) throw httpError(409, `Container ${c.id} is already paused`);
    await this.ready();
    if (this.host.cgroupManager?.() === 'disabled') throw httpError(501, 'pause needs cgroups, which rootless mode does not have; stop the container instead');
    const { crun } = this.host.binaries();
    const r = await this.host.run([crun, 'pause', c.id]);
    if (r.code !== 0) throw httpError(500, `Cannot pause container ${c.id}: ${(r.stderr || r.stdout).trim()}`);
    const cur = this.store.getContainer(c.id);
    this.store.updateContainer(c.id, { runtime: { ...cur.runtime, paused: true } });
    this.emitEvent('container', 'pause', c.id, this._attrs(c));
  }

  async unpause(ref) {
    const c = this.findContainer(ref);
    if (!c.runtime.paused || c.state !== 'running') throw httpError(409, `Container ${c.id} is not paused`);
    await this.ready();
    await this._thaw(c, true);
    this.emitEvent('container', 'unpause', c.id, this._attrs(c));
  }

  // Resumes a paused container (stop, kill and rm need it running to deliver signals).
  async _thaw(c, strict = false) {
    const cur = this.store.getContainer(c.id);
    if (!cur?.runtime.paused) return;
    const { crun } = this.host.binaries();
    const r = await this.host.run([crun, 'resume', c.id]);
    if (r.code !== 0 && strict) throw httpError(500, `Cannot unpause container ${c.id}: ${(r.stderr || r.stdout).trim()}`);
    this.store.updateContainer(c.id, { runtime: { ...this.store.getContainer(c.id).runtime, paused: false } });
  }

  rename(ref, newName) {
    const c = this.findContainer(ref);
    if (!newName || !NAME_RE.test(newName)) throw httpError(400, `Invalid container name (${newName}), only [a-zA-Z0-9][a-zA-Z0-9_.-] are allowed`);
    const name = newName.replace(/^\//, '');
    if (name === c.name) throw httpError(409, `Renaming a container with the same name as its current name`);
    const other = this.store.findContainer(name);
    if (other && other.name === name) throw httpError(409, `Conflict. The container name "/${name}" is already in use by container "${other.id}". You have to remove (or rename) that container to be able to reuse that name.`);
    this.store.updateContainer(c.id, { name });
    this._refreshHosts(Object.keys(c.runtime.networks || {}));
    this.emitEvent('container', 'rename', c.id, this._attrs({ ...c, name }, { oldName: `/${c.name}` }));
  }

  _saveConfig(id, config) {
    this.store.db.prepare('UPDATE containers SET config = ? WHERE id = ?').run(JSON.stringify(config), id);
    return this.store.getContainer(id);
  }

  /*
    Changes resource limits and the restart policy. A running container gets
    the new limits at once (crun update); they are kept for the next start.
  */
  async update(ref, body = {}) {
    const c = this.findContainer(ref);
    const keys = ['Memory', 'MemorySwap', 'MemoryReservation', 'NanoCpus', 'CpuShares', 'CpuQuota', 'CpuPeriod', 'CpusetCpus', 'CpusetMems', 'PidsLimit', 'BlkioWeight'];
    const changes = Object.fromEntries(keys.filter(k => body[k] !== undefined && body[k] !== null && body[k] !== '' && body[k] !== 0).map(k => [k, body[k]]));
    const warnings = [];
    const hostConfig = { ...c.config.HostConfig, ...changes };
    if (body.RestartPolicy?.Name) {
      if (hostConfig.AutoRemove && body.RestartPolicy.Name !== 'no') throw httpError(400, 'Restart policy cannot be updated because AutoRemove is enabled for the container');
      hostConfig.RestartPolicy = { Name: body.RestartPolicy.Name, MaximumRetryCount: body.RestartPolicy.MaximumRetryCount || 0 };
    }
    if (hostConfig.Memory > 0 && hostConfig.MemoryReservation > hostConfig.Memory) throw httpError(400, 'Minimum memory limit can not be less than memory reservation limit, see usage');
    if (c.state === 'running' && Object.keys(changes).length) {
      await this.ready();
      // limits only: the device list stays the one the container started with (its --device nodes)
      const { devices: _devices, ...resources } = buildSpec({ id: c.id, rootfs: '/', args: ['x'], env: [], cwd: '/', user: { uid: 0, gid: 0 }, hostname: 'x',
                                        mounts: [], hostConfig: { ...hostConfig, Ulimits: [], Sysctls: {} } }).linux.resources;
      const file = path.join(this.containerDir(c.id), 'update.json');
      fs.writeFileSync(file, JSON.stringify(resources));
      const { crun } = this.host.binaries();
      const r = await this.host.run([crun, 'update', '--resources', this.host.guestPath(file), c.id]);
      fs.rmSync(file, { force: true });
      if (r.code !== 0) throw httpError(500, `Cannot update container ${c.id}: ${(r.stderr || r.stdout).trim()}`);
    }
    this._saveConfig(c.id, { ...c.config, HostConfig: hostConfig });
    this.emitEvent('container', 'update', c.id, this._attrs(c));
    return { Warnings: warnings };
  }

  /* ── commit / import / save / load / history ───────────────────────────── */

  /*
    Makes an image from a container: its image's layers plus one layer with
    what changed. config overrides the image config; changes are build file
    instructions (CMD, ENV, …) applied on top. The container is paused while
    its changes are copied unless pause is false.
  */
  async commit(ref, { repo, tag, comment = '', author = '', pause = true, changes = [], config = {} } = {}) {
    const { applyChanges } = require('./build/changes');
    const { COMMIT } = require('./build/builder');
    const c = this.findContainer(ref);
    await this.ready();
    const image = this.store.getImage(c.image);
    if (!image) throw httpError(404, `No such image: ${c.config.imageRef}`);
    const running = c.state === 'running';
    const freeze = running && pause && !c.runtime.paused;
    if (freeze) await this.pause(c.id);
    let layer;
    try {
      layer = await (async () => {
        const root = this.rootfs.root;
        const stage = `${root}/containers/${c.id}/commit`;
        const tmp = path.join(this.paths.blobs, `commit-${c.id.slice(0, 12)}-${Date.now()}.tmp`);
        const { shim } = this.host.binaries();
        // the overlay's upper dir is live: convert a copy, never the original
        const script = `set -e; rm -rf "$2"; mkdir -p "$1" "$2"; cp -a "$1/." "$2/"; for f in /etc/hosts /etc/hostname /etc/resolv.conf /sbin/tnc-init; do [ -f "$2$f" ] && [ ! -s "$2$f" ] && rm -f "$2$f"; done; true`;
        await this.host.sh(script, [`${root}/containers/${c.id}/upper`, stage]);
        // userns-remap: owners back to the ids the image means (0 = root)
        const r = c.runtime.userns;
        if (r) await this.host.sh('"$1" idshift "$2" "$3" "$4" "$5" from', [shim, stage, String(r.uid), String(r.gid), String(r.size)]);
        try {
          const r = await this.host.sh(COMMIT, [stage, this.host.guestPath(tmp), shim, this.host.kind === 'vm' ? 1 : 0]);
          const line = r.stdout.trim().split('\n').pop();
          if (line === 'EMPTY') return null;
          const [d, i, sz] = line.split(' ');
          fs.renameSync(tmp, path.join(this.paths.blobs, d));
          return { digest: `sha256:${d}`, diffId: `sha256:${i}`, size: Number(sz) };
        } finally {
          await this.host.sh('rm -rf "$1"', [stage]).catch(() => {});
        }
      })();
    } finally {
      if (freeze) await this.unpause(c.id).catch(() => {});
    }
    const base = image.config || {};
    const cfg = applyChanges({ ...(base.config || {}), ...stripEmpty(config) }, changes);
    const now = new Date().toISOString();
    const newConfig = {
      ...base, created: now, ...(author ? { author } : {}), ...(comment ? { comment } : {}),
      config: cfg,
      rootfs: { type: 'layers', diff_ids: [...(base.rootfs?.diff_ids || []), ...(layer ? [layer.diffId] : [])] },
      history: [...(base.history || []), { created: now, created_by: `synz commit ${c.name}`, ...(comment ? { comment } : {}), ...(layer ? {} : { empty_layer: true }) }],
    };
    const raw = JSON.stringify(newConfig);
    const id = `sha256:${crypto.createHash('sha256').update(raw).digest('hex')}`;
    fs.writeFileSync(path.join(this.paths.blobs, id.slice(7)), raw);
    const layers = [...(image.layers || []), ...(layer ? [{ digest: layer.digest, size: layer.size, mediaType: 'application/vnd.oci.image.layer.v1.tar+gzip' }] : [])];
    const tags = repo ? [parseReference(`${repo}:${tag || 'latest'}`).familiar] : [];
    this.store.saveImage({ id, repoTags: tags, repoDigests: [], digest: null, size: layers.reduce((a, l) => a + l.size, 0),
                           layers, config: newConfig, architecture: newConfig.architecture, os: 'linux', createdAt: Date.now() });
    this.emitEvent('container', 'commit', c.id, this._attrs(c, { comment }));
    for (const t of tags) this.emitEvent('image', 'tag', id, { name: t });
    return { Id: id };
  }

  // A one-layer image from a root filesystem tar (POST /images/create?fromSrc=-).
  async importImage(source, { repo, tag, changes = [], message = '', platform } = {}) {
    const { applyChanges } = require('./build/changes');
    const plat = parsePlatform(platform);
    const img = await archive.importRootfs(source, { blobsDir: this.paths.blobs, arch: plat?.arch || this.linuxArch(),
      config: applyChanges({ Env: ['PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin'] }, changes), comment: message });
    const tags = repo ? [parseReference(tag ? `${repo}:${tag}` : repo).familiar] : [];
    const saved = this.store.saveImage({ ...img, repoTags: tags });
    this.emitEvent('image', 'import', saved.id, tags.length ? { name: tags[0] } : {});
    return saved;
  }

  // Images by name or id → [{ image, tags }] for save.
  saveSelection(names) {
    if (!names.length) throw httpError(400, 'no images given to save');
    const byId = new Map();
    for (const n of names) {
      const img = this.requireImage(n);
      let tags = [];
      let familiar = null;
      try { familiar = parseReference(n).familiar; } catch (_) {}
      if (familiar && img.repoTags.includes(familiar)) tags = [familiar];
      else if (!/^(sha256:)?[0-9a-f]{12,64}$/.test(n)) tags = img.repoTags.filter(t => familiar && t.startsWith(familiar.replace(/:latest$/, '') + ':'));
      const cur = byId.get(img.id) || { image: img, tags: [] };
      cur.tags = [...new Set([...cur.tags, ...tags])];
      byId.set(img.id, cur);
    }
    return [...byId.values()];
  }

  async saveImages(names, sink) {
    const sel = this.saveSelection(names);
    await archive.saveImages(sel, { blobsDir: this.paths.blobs, sink });
    for (const { image } of sel) this.emitEvent('image', 'save', image.id, {});
  }

  // Loads every image in an archive stream; out(msg) gets progress messages.
  async loadImages(source, out) {
    const dir = path.join(this.paths.home, 'build', `load-${crypto.randomBytes(6).toString('hex')}`);
    fs.mkdirSync(dir, { recursive: true });
    try {
      await archive.extractTo(source, dir);
      const images = archive.readArchive(dir, { blobsDir: this.paths.blobs, arch: this.linuxArch() });
      if (!images.length) throw httpError(400, 'the archive holds no images');
      for (const img of images) {
        const saved = this.store.saveImage(img);
        this.emitEvent('image', 'load', saved.id, {});
        if (img.repoTags.length) for (const t of img.repoTags) out({ stream: `Loaded image: ${t}\n` });
        else out({ stream: `Loaded image ID: ${saved.id}\n` });
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }

  imageHistory(ref) {
    return archive.imageHistory(this.requireImage(ref), img => img.repoTags);
  }

  /* ── exit handling & reconciliation ────────────────────────────────────── */

  async _onExit(c, code, error = '') {
    if (this.exiting.has(c.id)) return;
    this.exiting.add(c.id);
    try {
      if (this.ports) this.ports.stop(c.id);
      this.fsevents.untrack(c.id);
      this.logForwarder.stop(c.id);
      this._stopHealth(c.id);
      if (this._host) {
        await this.network.detachAll(c.id, c.runtime.networks);
        if (await this.host.isUp().catch(() => false)) await this.rootfs.unmount(c.id).catch(() => {});
      }
      const removing = c.state === 'removing';
      c = this.store.updateContainer(c.id, {
        state: removing ? 'removing' : 'exited',
        runtime: { ...c.runtime, exitCode: code, error, finishedAt: Date.now(), pid: 0, ip: null, ports: {}, networks: {}, paused: false },
      });
      this._refreshHosts(Object.keys(c.config.networks ? Object.fromEntries(c.config.networks.map(n => [n.name, 1])) : {}));
      this.emitEvent('container', 'die', c.id, this._attrs(c, { exitCode: String(code) }));
      this._resolveWaiters(c.id, 'exit', code);
      if (removing) return;

      if (c.config.HostConfig.AutoRemove) {
        await this._destroy(c, true);
        return;
      }
      this._maybeRestart(c, code);
    } finally {
      this.exiting.delete(c.id);
    }
  }

  _maybeRestart(c, code) {
    const policy = c.config.HostConfig.RestartPolicy || {};
    const name = policy.Name || 'no';
    if (name === 'no' || c.runtime.manualStop) return;
    if (name === 'on-failure') {
      if (code === 0) return;
      if (policy.MaximumRetryCount > 0 && c.runtime.restartCount >= policy.MaximumRetryCount) return;
    }
    const delay = Math.min(100 * 2 ** (c.runtime.restartCount || 0), 60000);
    this.store.updateContainer(c.id, { runtime: { ...c.runtime, restartCount: (c.runtime.restartCount || 0) + 1 } });
    setTimeout(() => {
      const cur = this.store.getContainer(c.id);
      if (!cur || cur.state !== 'exited' || cur.runtime.manualStop) return;
      this.start(c.id).catch(err => this.log(`restart of ${c.name} failed: ${err.message}`));
    }, delay).unref();
  }

  _ensureReconciler() {
    if (this.timer) return;
    this.timer = setInterval(() => this.reconcile().catch(err => this.log(`reconcile: ${err.message}`)), 300);
    this.timer.unref();
  }

  async reconcile() {
    const running = this.store.listContainers().filter(c => c.state === 'running' || (c.state === 'removing' && c.runtime.pid));
    if (running.length === 0) {
      clearInterval(this.timer);
      this.timer = null;
      return;
    }
    for (const c of running) {
      if (fs.existsSync(this.exitFile(c.id))) {
        const code = parseInt(fs.readFileSync(this.exitFile(c.id), 'utf8'), 10);
        await this._onExit(c, Number.isInteger(code) ? code : 255);
      }
    }
    // Every few seconds, confirm the Linux side still has them (MicroVM may have restarted).
    if (Date.now() - this.lastLiveness < 3000) return;
    this.lastLiveness = Date.now();
    const up = await this.host.isUp().catch(() => false);
    let alive = null;
    if (up) {
      const r = await this.host.run([this.host.binaries().crun, 'list', '-q']);
      if (r.code === 0) alive = new Set(r.stdout.split('\n').map(s => s.trim()).filter(Boolean));
    }
    for (const c of running) {
      const cur = this.store.getContainer(c.id);
      if (!cur || cur.state !== 'running' || fs.existsSync(this.exitFile(c.id))) continue;
      if (!up || (alive && !alive.has(c.id) && Date.now() - (cur.runtime.startedAt || 0) > 2000)) {
        await this._onExit(cur, 255, 'container runtime lost (the Linux host or MicroVM restarted)');
      }
    }
  }

  // Whether the Linux side still runs container c (false when the MicroVM is down or crun lost it).
  async _stillRunning(c) {
    if (!(await this.host.isUp().catch(() => false))) return false;
    const r = await this.host.run([this.host.binaries().crun, 'list', '-q']).catch(() => null);
    if (!r || r.code !== 0) return true;     // cannot tell: trust the record
    return r.stdout.split('\n').map(x => x.trim()).includes(c.id) || Date.now() - (c.runtime.startedAt || 0) < 2000;
  }

  // Called on daemon start: re-adopt running containers and their ports.
  async recover() {
    const running = this.store.listContainers().filter(c => c.state === 'running');
    if (running.length === 0) return;
    this.host; // initialise runtime helpers
    for (const c of running) {
      if (c.runtime.ip && Object.keys(c.config.HostConfig.PortBindings || {}).length) {
        try {
          await this.ports.start(c.id, c.config.HostConfig.PortBindings, c.runtime.ip);
        } catch (err) {
          this.log(`could not restore ports for ${c.name}: ${err.message}`);
        }
      }
    }
    for (const c of running) this._startHealth(c);
    for (const c of running) this.fsevents.track(c.id, c.runtime.apiMounts);
    for (const c of running) this.logForwarder.start(c, this.logFile(c.id));
    this._refreshDns().catch(err => this.log(`dns: ${err.message}`));   // the resolver of a daemon before this one is gone
    this.lastLiveness = 0;
    this._ensureReconciler();
  }

  /* ── resources: memory balloon + idle sleep (MicroVM only) ─────────────── */

  touch() { this.lastActivity = Date.now(); }

  // Long-lived client connections (BuildKit /grpc and /session) keep the MicroVM awake.
  async track(fn) {
    this.streams = (this.streams || 0) + 1;
    try { return await fn(); } finally { this.streams -= 1; this.touch(); }
  }

  /*
    Idle sleep: every 10 s, if the MicroVM runs with no containers and no API
    activity for TNC_DOCK_IDLE_MINUTES (default 5), stop it (0 MB). It boots
    again automatically on the next request that needs Linux; layers and
    container filesystems are on the data disk, so nothing is re-extracted.

    No balloon: measured on macOS 27, inflating the virtio traditional balloon
    raised the VM's phys_footprint from 389 MB to 3954 MB (the guest touches
    every page it hands over, and they are not reclaimed). The VM's footprint
    instead stays at what the guest actually touched, under the memory cap.
  */
  startResourceManager() {
    if (!['darwin', 'win32'].includes(process.platform) || this.resourceTimer) return;
    const idleMs = Number((process.env.SYNZ_IDLE_MINUTES || process.env.SYNZ_DOCK_IDLE_MINUTES || process.env.TNC_DOCK_IDLE_MINUTES) ?? 5) * 60000;
    this.lastActivity = Date.now();
    this.resourceTimer = setInterval(() => this._manageResources(idleMs).catch(err => this.log(`resources: ${err.message}`)), 10000);
    this.resourceTimer.unref();
  }

  async _manageResources(idleMs) {
    if (!this._host || !['vm', 'wsl'].includes(this.host.kind) || this._managing) return;
    this._managing = true;
    try {
      if (!(await this.host.isUp())) return;
      const running = this.store.listContainers().some(c => c.state === 'running');
      const busy = running || this.streams > 0 || this.execs.size > 0 && [...this.execs.values()].some(e => e.Running);
      if (!busy && idleMs > 0 && Date.now() - this.lastActivity > idleMs) {
        this.log('idle: stopping the MicroVM (no containers, no activity)');
        this.emitEvent('daemon', 'vm-sleep', 'microvm', {});
        await this.host.stop();
        return;
      }
    } finally {
      this._managing = false;
    }
  }

  shutdown() {
    if (this._dns) { this._dns.proc.kill('SIGKILL'); this._dns = null; }
    if (this.resourceTimer) clearInterval(this.resourceTimer);
    this.resourceTimer = null;
    for (const id of [...this.healthTimers.keys()]) this._stopHealth(id);
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    if (this.ports) this.ports.stopAll();
    this.fsevents.stopAll();
    this.logForwarder.stopAll();
    this.hostfwd.stop();
    this._overlayNames?.stop();
  }

  /* ── healthchecks ──────────────────────────────────────────────────────── */

  _healthConfig(c) {
    const imgHc = this.store.getImage(c.image)?.config?.config?.Healthcheck || {};
    const hc = { ...imgHc, ...(c.config.Config.Healthcheck || {}) };
    if (!hc.Test || !hc.Test.length || hc.Test[0] === 'NONE') return null;
    const ns = (v, def) => (v > 0 ? v / 1e6 : def);  // nanoseconds → ms
    return {
      argv: hc.Test[0] === 'CMD-SHELL' ? ['/bin/sh', '-c', hc.Test.slice(1).join(' ')]
          : hc.Test[0] === 'CMD' ? hc.Test.slice(1) : hc.Test,
      interval: ns(hc.Interval, 30000),
      timeout: ns(hc.Timeout, 30000),
      startPeriod: ns(hc.StartPeriod, 0),
      startInterval: ns(hc.StartInterval, 5000),
      retries: hc.Retries > 0 ? hc.Retries : 3,
    };
  }

  _startHealth(c) {
    const hc = this._healthConfig(c);
    if (!hc) return;
    const startedAt = Date.now();
    const health = { Status: 'starting', FailingStreak: 0, Log: [] };
    this._saveHealth(c.id, health);

    const probe = async () => {
      const cur = this.store.getContainer(c.id);
      if (!cur || cur.state !== 'running') return;
      if (cur.runtime.paused) { this.healthTimers.set(c.id, setTimeout(probe, hc.interval)); return; }
      const begin = Date.now();
      const { crun } = this.host.binaries();
      const proc = this.host.spawn([crun, 'exec', c.id, ...hc.argv]);
      let output = '';
      proc.stdout.on('data', d => { if (output.length < 4096) output += d; });
      proc.stderr.on('data', d => { if (output.length < 4096) output += d; });
      proc.end();
      const timer = setTimeout(() => proc.kill('SIGKILL'), hc.timeout);
      let code = await proc.exited;
      clearTimeout(timer);
      if (Date.now() - begin >= hc.timeout) { code = -1; output = `Health check exceeded timeout (${hc.timeout}ms)`; }

      const h = this.store.getContainer(c.id)?.runtime.health || health;
      const inStartPeriod = Date.now() - startedAt < hc.startPeriod;
      const before = h.Status;
      if (code === 0) {
        h.Status = 'healthy';
        h.FailingStreak = 0;
      } else if (!inStartPeriod || h.Status === 'healthy') {
        h.FailingStreak += 1;
        if (h.FailingStreak >= hc.retries) h.Status = 'unhealthy';
      }
      h.Log = [...h.Log, { Start: iso(begin), End: iso(Date.now()), ExitCode: code, Output: output }].slice(-5);
      if (!this._saveHealth(c.id, h)) return;
      if (h.Status !== before) {
        this.emitEvent('container', `health_status: ${h.Status}`, c.id, this._attrs(c));
      }
      // StartInterval only applies inside the start period.
      const next = Date.now() - startedAt < hc.startPeriod ? hc.startInterval : hc.interval;
      this.healthTimers.set(c.id, setTimeout(probe, next));
    };
    this.healthTimers.set(c.id, setTimeout(probe, hc.startPeriod > 0 ? hc.startInterval : hc.interval));
  }

  _saveHealth(id, health) {
    const cur = this.store.getContainer(id);
    if (!cur || cur.state !== 'running') return false;
    this.store.updateContainer(id, { runtime: { ...cur.runtime, health } });
    return true;
  }

  _stopHealth(id) {
    clearTimeout(this.healthTimers.get(id));
    this.healthTimers.delete(id);
  }

  /* ── exec ──────────────────────────────────────────────────────────────── */

  createExec(ref, body = {}) {
    const c = this.findContainer(ref);
    if (c.state !== 'running') throw httpError(409, `Container ${c.id} is not running`);
    if (c.runtime.paused) throw httpError(409, `Container ${c.id} is paused, unpause the container before exec`);
    if (!Array.isArray(body.Cmd) || body.Cmd.length === 0) throw httpError(400, 'No exec command specified');
    const id = crypto.randomBytes(32).toString('hex');
    this.log(`exec create ${c.name}: ${JSON.stringify(redactExecBody(body))}`);
    this.execs.set(id, { ID: id, containerId: c.id, config: body, Running: false, ExitCode: null, Pid: 0 });
    this.emitEvent('container', `exec_create: ${body.Cmd.join(' ')}`, c.id, this._attrs(c, { execID: id }));
    return { Id: id };
  }

  getExec(id) {
    const e = this.execs.get(id);
    if (!e) throw httpError(404, `No such exec instance: ${id}`);
    return e;
  }

  async startExec(id) {
    const e = this.getExec(id);
    if (e.Running || e.ExitCode !== null) throw httpError(409, `exec ${id} has already run`);
    const c = this.findContainer(e.containerId);
    if (c.state !== 'running') throw httpError(409, `Container ${c.id} is not running`);
    await this.ready();
    const { crun, shim } = this.host.binaries();
    let argv = [crun, 'exec'];
    if (e.config.Tty) {
      // crun hands the pty master to tnc-shim relay, which streams it over our stdio.
      const sock = `${this.rootfs.root}/exec-${id.slice(0, 16)}.sock`;
      e.ctl = `${this.rootfs.root}/exec-${id.slice(0, 16)}.ctl`;
      argv = [shim, 'relay', '--console', sock, '--ctl', e.ctl, '--', crun, 'exec', '--tty', '--console-socket', sock];
    }
    if (e.config.WorkingDir) argv.push('--cwd', e.config.WorkingDir);
    // exec gets the container's environment, overridden by the exec's own.
    const imgEnv = this.store.getImage(c.image)?.config?.config?.Env || [];
    const hostname = this._hostname(c);
    for (const kv of mergeEnv(imgEnv, [`HOSTNAME=${hostname}`, ...(c.config.Config.Env || []), ...(e.config.Env || [])])) argv.push('--env', kv);
    if (e.config.User) {
      const needsLookup = e.config.User.split(':').some(p => !/^\d+$/.test(p));
      const u = needsLookup
        ? resolveUser(e.config.User, await this.rootfs.readFile(c.id, '/etc/passwd'), await this.rootfs.readFile(c.id, '/etc/group'))
        : resolveUser(e.config.User);
      argv.push('--user', `${u.uid}:${u.gid}`);
    }
    argv.push(c.id, ...e.config.Cmd);
    e.Running = true;
    this.emitEvent('container', `exec_start: ${e.config.Cmd.join(' ')}`, c.id, this._attrs(c, { execID: id }));
    const proc = this.host.spawn(argv);
    proc.exited.then(code => {
      e.Running = false;
      e.ExitCode = code;
      this.emitEvent('container', 'exec_die', c.id, this._attrs(c, { execID: id, exitCode: String(code) }));
    });
    return proc;
  }

  execInspect(id) {
    const e = this.getExec(id);
    return {
      ID: e.ID,
      Running: e.Running,
      ExitCode: e.ExitCode,
      ProcessConfig: { tty: !!e.config.Tty, entrypoint: e.config.Cmd[0], arguments: e.config.Cmd.slice(1), privileged: false, user: e.config.User || '' },
      OpenStdin: !!e.config.AttachStdin,
      OpenStderr: !!e.config.AttachStderr,
      OpenStdout: !!e.config.AttachStdout,
      CanRemove: false,
      ContainerID: e.containerId,
      DetachKeys: '',
      Pid: e.Pid,
    };
  }

  /* ── TCP probe (TNC extension) ──────────────────────────────────────────── */

  // true when something accepts TCP connections on the container's port.
  async probe(ref, port) {
    const c = this.findContainer(ref);
    if (c.state !== 'running') return false;
    const ep = Object.values(c.runtime.networks || {}).find(e => e.ip);
    const ip = ep?.ip || (c.runtime.networks?.host ? '127.0.0.1' : null);
    if (!ip || !(port > 0)) return false;
    if (typeof this.host.probe === 'function') return this.host.probe(ip, port);
    return new Promise(resolve => {
      const s = this.host.connect(ip, port);
      const done = ok => { clearTimeout(timer); s.destroy(); resolve(ok); };
      const timer = setTimeout(() => done(false), 1500);
      s.once('ready', () => done(true));
      s.once('connect', () => done(true));
      s.once('error', () => done(false));
    });
  }

  /* ── terminal & stdin ───────────────────────────────────────────────────── */

  // Writes one line to a control FIFO (resize/eof); never blocks if nobody reads it.
  async _ctl(fifo, line) {
    await this.host.run(['timeout', '2', 'sh', '-c', 'printf "%s\\n" "$1" > "$2"', 'dock', line, fifo]).catch(() => {});
  }

  async resize(ref, h, w) {
    const c = this.findContainer(ref);
    if (c.state !== 'running') throw httpError(409, `Container ${c.id} is not running`);
    if (!c.config.Config.Tty || !(h > 0 && w > 0)) return;
    await this._ctl(this.rootfs.ctlFifo(c.id), `resize ${h} ${w}`);
  }

  async resizeExec(id, h, w) {
    const e = this.getExec(id);
    if (e.ctl && e.Running && h > 0 && w > 0) await this._ctl(e.ctl, `resize ${h} ${w}`);
  }

  // Opens a writer to the container's stdin FIFO. Returns { write, end }.
  openStdin(c) {
    const proc = this.host.spawn(['sh', '-c', 'exec cat > "$1"', 'dock', this.rootfs.stdinFifo(c.id)]);
    proc.stdout.resume();
    proc.stderr.resume();
    return {
      write: d => proc.write(d),
      end: async () => {
        proc.end();
        await proc.exited;
        if (c.config.Config.StdinOnce) await this._ctl(this.rootfs.ctlFifo(c.id), 'eof');
      },
    };
  }

  /* ── container views ───────────────────────────────────────────────────── */

  _status(c) {
    const r = c.runtime;
    if (c.state === 'running') {
      if (r.paused) return `Up ${humanDuration(Date.now() - r.startedAt)} (Paused)`;
      const health = r.health ? ` (${r.health.Status === 'starting' ? 'health: starting' : r.health.Status})` : '';
      return `Up ${humanDuration(Date.now() - r.startedAt)}${health}`;
    }
    if (c.state === 'created') return 'Created';
    if (c.state === 'removing') return 'Removal In Progress';
    return `Exited (${r.exitCode}) ${humanDuration(Date.now() - (r.finishedAt || Date.now()))} ago`;
  }

  _portsList(c) {
    const out = [];
    const published = c.runtime.ports || {};
    const imgExposed = this.store.getImage(c.image)?.config?.config?.ExposedPorts || {};
    for (const key of Object.keys({ ...imgExposed, ...(c.config.Config.ExposedPorts || {}), ...published })) {
      const [p, proto = 'tcp'] = key.split('/');
      const binds = published[key];
      if (binds?.length) for (const b of binds) out.push({ IP: b.HostIp, PrivatePort: Number(p), PublicPort: Number(b.HostPort), Type: proto });
      else out.push({ PrivatePort: Number(p), Type: proto });
    }
    return out;
  }

  _networks(c) {
    const out = {};
    for (const w of c.config.networks || [{ name: 'bridge', aliases: [] }]) {
      const ep = c.runtime.networks?.[w.name] || {};
      let net = null;
      try { net = this.network.resolve(w.name); } catch (_) {}
      out[w.name] = {
        IPAMConfig: null, Links: null, Aliases: w.aliases?.length ? w.aliases : null,
        NetworkID: net?.id || w.name, EndpointID: ep.ip ? `${c.id.slice(0, 32)}${(net?.id || '').slice(0, 32)}` : '',
        Gateway: ep.gateway || '', IPAddress: ep.ip || '', IPPrefixLen: ep.ip ? ep.prefixLen : 0,
        IPv6Gateway: ep.gateway6 || '', GlobalIPv6Address: ep.ip6 || '', GlobalIPv6PrefixLen: ep.ip6 ? 64 : 0, MacAddress: ep.mac || '',
        DNSNames: ep.ip && net?.dns ? [...new Set([c.name, ...(w.aliases || []), c.id.slice(0, 12)])] : null,
      };
    }
    return out;
  }

  /* ── networks ──────────────────────────────────────────────────────────── */

  async connectNetwork(netRef, containerRef, endpointConfig = {}) {
    this.host;
    const net = this.network.resolve(netRef);
    let c = this.findContainer(containerRef);
    const wanted = c.config.networks || [];
    if (wanted.some(w => w.name === net.name)) {
      throw httpError(403, `endpoint with name ${c.name} already exists in network ${net.name}`);
    }
    if (['host', 'null'].includes(net.driver) || wanted.some(w => ['host', 'none'].includes(w.name))) {
      throw httpError(400, 'container cannot be connected to multiple networks with one of the networks in host or none mode');
    }
    const entry = { name: net.name, aliases: endpointConfig.Aliases || [] };
    const networks = [...wanted, entry];
    if (c.state === 'running') {
      await this.ready();
      const used = Object.values(c.runtime.networks || {}).map(e => e.idx ?? -1);
      const idx = Math.max(-1, ...used) + 1;
      const ep = await this.network.attachOne(c.id, net, idx, entry.aliases);
      if (this._hostIsolated(c)) await this.network.isolateHost(c.id, [ep.gateway]);
      c = this.store.updateContainer(c.id, { runtime: { ...c.runtime, networks: { ...c.runtime.networks, [net.name]: ep } } });
    }
    this.store.db.prepare('UPDATE containers SET config = ? WHERE id = ?').run(JSON.stringify({ ...c.config, networks }), c.id);
    this.emitEvent('network', 'connect', net.id, { container: c.id, name: net.name, type: net.driver });
    this._refreshHosts([net.name]);
  }

  async disconnectNetwork(netRef, containerRef) {
    this.host;
    const net = this.network.resolve(netRef);
    let c = this.findContainer(containerRef);
    const networks = (c.config.networks || []).filter(w => w.name !== net.name);
    if (networks.length === (c.config.networks || []).length) {
      throw httpError(404, `container ${c.id} is not connected to network ${net.name}`);
    }
    const ep = c.runtime.networks?.[net.name];
    if (c.state === 'running' && ep) {
      await this.network.detachOne(c.id, ep);
      const rest = { ...c.runtime.networks };
      delete rest[net.name];
      c = this.store.updateContainer(c.id, { runtime: { ...c.runtime, networks: rest } });
    }
    this.store.db.prepare('UPDATE containers SET config = ? WHERE id = ?').run(JSON.stringify({ ...c.config, networks }), c.id);
    this.emitEvent('network', 'disconnect', net.id, { container: c.id, name: net.name, type: net.driver });
    this._refreshHosts([net.name]);
    // and its own: the peers on that network are gone from it now
    if (c.state === 'running') try { fs.writeFileSync(path.join(this.containerDir(c.id), 'hosts'), this._hostsContent(c)); } catch (_) {}
  }

  async removeNetwork(ref) {
    this.host;
    const net = this.network.resolve(ref);
    const users = this.store.listContainers().filter(c => (c.config.networks || []).some(w => w.name === net.name));
    if (users.length) throw httpError(403, `error while removing network: network ${net.name} id ${net.id} has active endpoints`);
    await this.network.remove(net);
    this.emitEvent('network', 'destroy', net.id, { name: net.name, type: net.driver });
  }

  networkInspect(net) {
    const members = {};
    for (const c of this.store.listContainers()) {
      const ep = c.runtime.networks?.[net.name];
      if (c.state !== 'running' || !ep) continue;
      members[c.id] = { Name: c.name, EndpointID: c.id, MacAddress: ep.mac || '',
                        IPv4Address: ep.ip ? `${ep.ip}/${ep.prefixLen}` : '', IPv6Address: ep.ip6 ? `${ep.ip6}/64` : '' };
    }
    return {
      Name: net.name, Id: net.id, Created: net.createdAt ? iso(net.createdAt) : '0001-01-01T00:00:00Z',
      Scope: 'local', Driver: net.driver, EnableIPv6: !!net.subnet6,
      IPAM: { Driver: 'default', Options: null, Config: [
        ...(net.subnet ? [{ Subnet: net.subnet, Gateway: net.gateway }] : []),
        ...(net.subnet6 ? [{ Subnet: net.subnet6, Gateway: net.gateway6 }] : []),
      ] },
      Internal: !!net.internal, Attachable: net.driver === 'overlay', Ingress: false, ConfigFrom: { Network: '' }, ConfigOnly: false,
      Containers: members, Options: net.options || {}, Labels: net.labels || {},
    };
  }

  containerSummary(c) {
    const args = processArgs(c.config.Config, this.store.getImage(c.image)?.config?.config || {});
    return {
      Id: c.id,
      Names: [`/${c.name}`],
      Image: c.config.imageRef,
      ImageID: c.image,
      Command: args.join(' '),
      Created: Math.floor(c.createdAt / 1000),
      Ports: this._portsList(c),
      Labels: c.config.Config.Labels || {},
      State: c.state === 'removing' ? 'removing' : c.runtime.paused && c.state === 'running' ? 'paused' : c.state,
      Status: this._status(c),
      HostConfig: { NetworkMode: c.config.HostConfig.NetworkMode || 'bridge' },
      NetworkSettings: { Networks: this._networks(c) },
      Mounts: c.runtime.apiMounts || [],
    };
  }

  listContainers({ all = false, filters = {} } = {}) {
    let list = this.store.listContainers();
    if (!all && !filters.status) list = list.filter(c => c.state === 'running');
    const f = (key, pred) => { if (filters[key]?.length) list = list.filter(c => filters[key].some(v => pred(c, v))); };
    f('status', (c, v) => (v === 'paused' ? c.state === 'running' && !!c.runtime.paused : v === 'running' ? c.state === 'running' && !c.runtime.paused : c.state === v));
    f('name', (c, v) => c.name.includes(v.replace(/^\//, '')));
    f('id', (c, v) => c.id.startsWith(v));
    // label filters must ALL match (other keys match ANY value)
    if (filters.label?.length) list = list.filter(c => filters.label.every(v => labelMatch(c.config.Config.Labels, v)));
    f('ancestor', (c, v) => { const img = this.findImage(v); return img && img.id === c.image; });
    return list.map(c => this.containerSummary(c));
  }

  inspect(ref) {
    const c = this.findContainer(ref);
    const r = c.runtime;
    const imgCfg = this.store.getImage(c.image)?.config?.config || {};
    const args = processArgs(c.config.Config, imgCfg);
    const running = c.state === 'running';
    const pe = Object.values(r.networks || {})[0] || {};
    return {
      Id: c.id,
      Created: iso(c.createdAt),
      Path: args[0] || '',
      Args: args.slice(1),
      State: {
        Status: c.state === 'removing' ? 'removing' : running && r.paused ? 'paused' : c.state,
        Running: running, Paused: !!(running && r.paused), Restarting: false, OOMKilled: false, Dead: false,
        Pid: running ? r.pid || 0 : 0,
        ExitCode: r.exitCode || 0,
        Error: r.error || '',
        StartedAt: iso(r.startedAt),
        ...(running && r.health ? { Health: r.health } : {}),
        FinishedAt: iso(r.finishedAt),
      },
      Image: c.image,
      ResolvConfPath: path.join(this.containerDir(c.id), 'resolv.conf'),
      HostnamePath: path.join(this.containerDir(c.id), 'hostname'),
      HostsPath: path.join(this.containerDir(c.id), 'hosts'),
      LogPath: this.logFile(c.id),
      Name: `/${c.name}`,
      RestartCount: r.restartCount || 0,
      Driver: 'overlayfs',
      Platform: 'linux',
      MountLabel: '',
      ProcessLabel: '',
      AppArmorProfile: '',
      HostConfig: { NetworkMode: 'default', RestartPolicy: { Name: 'no', MaximumRetryCount: 0 }, ...c.config.HostConfig },
      GraphDriver: { Name: 'overlayfs', Data: null },
      Mounts: r.apiMounts || [],
      Config: {
        Hostname: c.config.Config.Hostname || c.id.slice(0, 12),
        Domainname: '', User: c.config.Config.User || imgCfg.User || '',
        AttachStdin: !!c.config.Config.AttachStdin, AttachStdout: !!c.config.Config.AttachStdout, AttachStderr: !!c.config.Config.AttachStderr,
        ExposedPorts: { ...(imgCfg.ExposedPorts || {}), ...(c.config.Config.ExposedPorts || {}) },
        Tty: !!c.config.Config.Tty, OpenStdin: !!c.config.Config.OpenStdin, StdinOnce: !!c.config.Config.StdinOnce,
        Env: mergeEnv(imgCfg.Env, c.config.Config.Env || []),
        Cmd: c.config.Config.Cmd || imgCfg.Cmd || null,
        Image: c.config.imageRef,
        Volumes: imgCfg.Volumes || null,
        WorkingDir: c.config.Config.WorkingDir || imgCfg.WorkingDir || '',
        Entrypoint: c.config.Config.Entrypoint || imgCfg.Entrypoint || null,
        Labels: { ...(imgCfg.Labels || {}), ...(c.config.Config.Labels || {}) },
        StopSignal: c.config.Config.StopSignal || imgCfg.StopSignal,
        ...(imgCfg.Healthcheck || c.config.Config.Healthcheck ? { Healthcheck: { ...(imgCfg.Healthcheck || {}), ...(c.config.Config.Healthcheck || {}) } } : {}),
      },
      NetworkSettings: {
        Bridge: '', SandboxID: '', HairpinMode: false, SandboxKey: r.network?.nsPath || '',
        Ports: r.ports || {},
        Gateway: pe.gateway || '', IPAddress: pe.ip || '', IPPrefixLen: pe.ip ? pe.prefixLen : 0,
        IPv6Gateway: pe.gateway6 || '', GlobalIPv6Address: pe.ip6 || '', GlobalIPv6PrefixLen: pe.ip6 ? 64 : 0,
        MacAddress: pe.mac || '',
        Networks: this._networks(c),
      },
    };
  }
}

// json-file log rotation: HostConfig.LogConfig.Config max-size / max-file, else
// daemon defaults (TNC_DOCK_LOG_MAX_SIZE=20m, TNC_DOCK_LOG_MAX_FILE=5) so a chatty

/*
  The engine CLI's classic builder sends a context whose last entry has no
  512-byte padding and no end-of-archive blocks when the build file lives
  outside the context (it appends it under a random name). The engine's
  own tar reader accepts that; bsdtar and GNU tar do not. Completing the
  archive in place is harmless for a well-formed one, which already ends in
  zero blocks. Compressed contexts are left alone.
*/
const COMPRESSED = [[0x1f, 0x8b], [0x42, 0x5a, 0x68], [0xfd, 0x37, 0x7a, 0x58, 0x5a], [0x28, 0xb5, 0x2f, 0xfd]];
function completeTar(file) {
  const fd = fs.openSync(file, 'r+');
  try {
    const head = Buffer.alloc(6);
    fs.readSync(fd, head, 0, head.length, 0);
    if (COMPRESSED.some(m => m.every((b, i) => head[i] === b))) return;
    const size = fs.fstatSync(fd).size;
    fs.writeSync(fd, Buffer.alloc((512 - (size % 512)) % 512 + 1024), 0, undefined, size);
  } finally {
    fs.closeSync(fd);
  }
}

// container can never fill a server's disk.
// "container:<name or id>" → the name or id; anything else → null.
function joinedContainer(mode) {
  return typeof mode === 'string' && mode.startsWith('container:') && mode.length > 10 ? mode.slice(10) : null;
}

// Drops null/empty values from a commit's config overrides.
function stripEmpty(obj = {}) {
  return Object.fromEntries(Object.entries(obj || {}).filter(([, v]) => v !== null && v !== undefined && v !== '' &&
    !(Array.isArray(v) && !v.length) && !(typeof v === 'object' && !Array.isArray(v) && !Object.keys(v).length)));
}

// "key" or "key=value" against a labels object.
function labelMatch(labels = {}, filter) {
  const i = filter.indexOf('=');
  if (i === -1) return Object.prototype.hasOwnProperty.call(labels || {}, filter);
  return (labels || {})[filter.slice(0, i)] === filter.slice(i + 1);
}

/*
  A signal for crun kill: "SIGTERM" → "TERM", numbers as they are, and the
  real-time ones by number with glibc's numbering (SIGRTMIN = 34), which is
  what systemd means by SIGRTMIN+3 (its stop signal: kind, k3d, systemd images).
*/
function signalArg(signal) {
  const s = String(signal).trim().toUpperCase().replace(/^SIG/, '');
  if (/^\d+$/.test(s)) return s;
  const rt = /^RTM(IN|AX)(?:([+-])(\d+))?$/.exec(s);
  if (rt) {
    const base = rt[1] === 'IN' ? 34 : 64;
    const n = rt[3] ? Number(rt[3]) * (rt[2] === '-' ? -1 : 1) : 0;
    return String(base + n);
  }
  return s;
}

function humanDuration(ms) {
  const s = Math.round(ms / 1000);
  if (s < 1) return 'Less than a second';
  if (s === 1) return '1 second';
  if (s < 60) return `${s} seconds`;
  const m = Math.round(s / 60);
  if (m === 1) return 'About a minute';
  if (m < 60) return `${m} minutes`;
  const h = Math.round(s / 3600);
  if (h === 1) return 'About an hour';
  if (h < 48) return `${h} hours`;
  const d = Math.round(h / 24);
  if (d < 14) return `${d} days`;
  if (d < 60) return `${Math.round(d / 7)} weeks`;
  if (d < 730) return `${Math.round(d / 30)} months`;
  return `${Math.round(d / 365)} years`;
}

module.exports = { Engine, humanDuration, labelMatch, redactExecBody, completeTar, signalArg };
