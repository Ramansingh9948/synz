/*
  src/dock/api/routes.js — SYNZ Engine API endpoints.

  Handlers translate HTTP into Engine calls. Response shapes and status codes
  follow what existing clients expect; every endpoint here has a case in
  compat/cases.js.
*/

'use strict';

const os = require('os');
const { DOCK_VERSION, API_VERSION, MIN_API_VERSION } = require('../version');
const { MULTI_PLATFORM_STORE_STATUS, DEFAULT_REGISTRY, RAW_STREAM, MUX_STREAM, ROOT_DIR_FIELD, REGISTRY_AUTH_HEADER, PATH_STAT_HEADER, BUILD_FILE, BUILD_FILE_PARAM } = require('./wire');
const { muxFrame, readEntries, follow, formatEntry } = require('../runtime/logs');
const { labelMatch } = require('../engine');

const GO_ARCH    = { x64: 'amd64', arm64: 'arm64', arm: 'arm', ia32: '386' };
const UNAME_ARCH = { x64: 'x86_64', arm64: 'aarch64', arm: 'armv7l', ia32: 'i386' };

function httpError(status, message) {
  const err = new Error(message);
  err.statusCode = status;
  return err;
}

function parseFilters(ctx) {
  const raw = ctx.query.get('filters');
  if (!raw) return {};
  try {
    const f = JSON.parse(raw);
    // Older clients send {"key":{"value":true}}; newer send {"key":["value"]}.
    return Object.fromEntries(Object.entries(f).map(([k, v]) => [k, Array.isArray(v) ? v : Object.keys(v)]));
  } catch (_) {
    throw httpError(400, 'invalid filters');
  }
}

// Unix seconds (possibly fractional) or RFC3339 → milliseconds.
function parseTime(value, fallback) {
  if (value === null || value === undefined || value === '') return fallback;
  if (/^\d+(\.\d+)?$/.test(value)) return Math.floor(parseFloat(value) * 1000);
  const t = Date.parse(value);
  if (Number.isNaN(t)) throw httpError(400, `invalid timestamp: ${value}`);
  return t;
}

/*
  Credentials a client passed with a pull/push: base64(url) JSON
  { username, password, serveraddress }. Absent or empty ("e30=") → null, so the
  daemon's stored login is used.
*/
function requestCredentials(ctx) {
  const raw = ctx.req.headers[REGISTRY_AUTH_HEADER];
  if (!raw) return null;
  try {
    const v = JSON.parse(Buffer.from(String(raw).replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8'));
    return v && v.username && typeof v.password === 'string' ? { username: v.username, password: v.password } : null;
  } catch (_) {
    return null;
  }
}

// Streams engine progress as JSON lines; an error after streaming started becomes an error message.
async function progressStream(ctx, work) {
  let out = null;
  const write = msg => {
    if (!out) out = ctx.stream('application/json');
    out.write(JSON.stringify(msg) + '\r\n');
  };
  try {
    await work(write);
    if (!out) out = ctx.stream('application/json');
    out.end();
  } catch (err) {
    if (!out) throw err;  // failed before streaming started: plain HTTP error
    write({ errorDetail: { message: err.message }, error: err.message });
    out.end();
  }
}

function toApiEvent(ev, store) {
  const attrs = { ...ev.attributes };
  const out = {
    Type: ev.type,
    Action: ev.action,
    Actor: { ID: ev.actorId, Attributes: attrs },
    scope: 'local',
    time: Math.floor(ev.time / 1000),
    timeNano: ev.time * 1e6,
  };
  if (ev.type === 'container' || ev.type === 'image') {
    out.status = ev.action;
    out.id = ev.actorId;
    if (attrs.image) out.from = attrs.image;
  }
  return out;
}

function eventMatches(ev, filters) {
  const has = (k, pred) => !filters[k]?.length || filters[k].some(pred);
  return has('type', v => v === ev.type)
    && has('event', v => ev.action === v || ev.action.startsWith(v + ':'))
    && has('container', v => ev.type === 'container' && (ev.actorId.startsWith(v) || ev.attributes.name === v))
    && has('image', v => ev.attributes.image === v || ev.actorId === v)
    && has('volume', v => ev.type === 'volume' && ev.actorId === v)
    && (filters.label || []).every(v => labelMatch(ev.attributes, v));
}

function buildRoutes({ store, engine, home }) {
  const routes = [];
  const add = (method, pattern, name, handler, opts = {}) => {
    const re = pattern instanceof RegExp ? pattern : new RegExp('^' + pattern.replace(/:\w+/g, '([^/]+)') + '$');
    routes.push({ method, re, name, handler, ...opts });
  };

  /* ── system ──────────────────────────────────────────────────────────── */

  const ping = ctx => ctx.text(200, 'OK', 'text/plain; charset=utf-8', {
    'Cache-Control': 'no-cache, no-store, must-revalidate', Pragma: 'no-cache', 'Builder-Version': (process.env.SYNZ_DOCK_BUILDKIT || process.env.TNC_DOCK_BUILDKIT) === '0' ? '1' : '2',
  });
  add('GET',  '/_ping', 'ping', ping);
  add('HEAD', '/_ping', 'ping', ping);

  add('GET', '/version', 'version', ctx => {
    const details = { ApiVersion: API_VERSION, MinAPIVersion: MIN_API_VERSION, Os: 'linux', Arch: GO_ARCH[process.arch] || process.arch };
    ctx.json(200, {
      Platform: { Name: 'SYNZ dock' },
      Components: [{ Name: 'Engine', Version: DOCK_VERSION, Details: details }],
      Version: DOCK_VERSION, ApiVersion: API_VERSION, MinAPIVersion: MIN_API_VERSION,
      GitCommit: '', GoVersion: `node ${process.version}`, Os: 'linux', Arch: details.Arch,
      KernelVersion: engine.kernelVersion || '', BuildTime: '',
    });
  });

  const safe = fn => { try { return fn(); } catch (_) { return null; } };
  add('GET', '/info', 'info', ctx => {
    const c = store.counts();
    let linuxHost = null;   // created on first use, without starting anything
    try { linuxHost = engine.host; } catch (_) {}
    const rootless = linuxHost?.kind === 'rootless';
    // the MicroVM and WSL kernels are cgroup v2; a native Linux host may still be on v1
    const cgroupV1 = linuxHost?.kind === 'local' && !require('fs').existsSync('/sys/fs/cgroup/cgroup.controllers');
    ctx.json(200, {
      ID: '', Name: os.hostname(), ServerVersion: DOCK_VERSION,
      Containers: c.containers, ContainersRunning: c.running, ContainersPaused: c.paused, ContainersStopped: c.stopped,
      Images: c.images,
      // multi-platform builds through buildx: dock keeps each platform's image and pushes them as one index
      // (build/buildkit.js); TNC_DOCK_MULTI_PLATFORM=0 hides it again
      Driver: 'overlayfs', DriverStatus: (process.env.SYNZ_DOCK_MULTI_PLATFORM || process.env.TNC_DOCK_MULTI_PLATFORM) === '0' ? [] : [MULTI_PLATFORM_STORE_STATUS],
      OperatingSystem: 'SYNZ dock', OSType: 'linux', OSVersion: '',
      KernelVersion: engine.kernelVersion || '',
      Architecture: UNAME_ARCH[process.arch] || process.arch,
      NCPU: os.cpus().length, MemTotal: os.totalmem(),
      [ROOT_DIR_FIELD]: home,
      IndexServerAddress: DEFAULT_REGISTRY,
      RegistryConfig: { IndexConfigs: {}, InsecureRegistryCIDRs: [], Mirrors: [] },
      Plugins: { Volume: ['local'], Network: ['bridge', 'host', 'null'], Authorization: null, Log: ['json-file'] },
      LoggingDriver: 'json-file', CgroupDriver: rootless ? 'none' : 'cgroupfs', CgroupVersion: cgroupV1 ? '1' : '2',
      Runtimes: { crun: { path: 'crun' } }, DefaultRuntime: 'crun',
      Labels: [], ExperimentalBuild: false,
      Swarm: { LocalNodeState: 'inactive', ControlAvailable: false, NodeID: '', NodeAddr: '', RemoteManagers: null },
      SecurityOptions: [...(rootless ? ['name=rootless'] : []), ...(!rootless && linuxHost?.kind === 'local' && safe(() => engine.usernsRange()) ? ['name=userns'] : []), 'name=seccomp,profile=builtin'],
      Warnings: linuxHost?.warnings?.() || [],
    });
  });

  /*
    Prometheus metrics (text format 0.0.4) for monitoring dock itself:
    containers by state, images, volumes, networks, the daemon's memory and
    uptime, and API requests per endpoint. Reads only the state database.
  */
  const startedAt = Date.now();
  add('GET', '/metrics', 'metrics', ctx => {
    const c = store.counts();
    const esc = v => String(v).replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\n/g, '\\n');
    const lines = [];
    const metric = (name, help, type, samples) => {
      lines.push(`# HELP ${name} ${help}`, `# TYPE ${name} ${type}`);
      for (const [labels, value] of samples) {
        const l = Object.entries(labels).map(([k, v]) => `${k}="${esc(v)}"`).join(',');
        lines.push(`${name}${l ? `{${l}}` : ''} ${value}`);
      }
    };
    const mem = process.memoryUsage();
    metric('dock_info', 'dock version', 'gauge', [[{ version: DOCK_VERSION, api_version: API_VERSION, node: process.version }, 1]]);
    metric('dock_uptime_seconds', 'Seconds since the daemon started', 'gauge', [[{}, ((Date.now() - startedAt) / 1000).toFixed(0)]]);
    metric('dock_containers', 'Containers by state', 'gauge', [[{ state: 'running' }, c.running], [{ state: 'paused' }, c.paused], [{ state: 'stopped' }, c.stopped]]);
    metric('dock_images', 'Images in the store', 'gauge', [[{}, c.images]]);
    metric('dock_volumes', 'Volumes', 'gauge', [[{}, store.listVolumes().length]]);
    metric('dock_networks', 'Networks', 'gauge', [[{}, store.listNetworks().length]]);
    metric('dock_process_resident_memory_bytes', 'Resident memory of the daemon process', 'gauge', [[{}, mem.rss]]);
    metric('dock_process_heap_used_bytes', 'V8 heap in use by the daemon', 'gauge', [[{}, mem.heapUsed]]);
    metric('dock_api_requests_total', 'Engine API requests by endpoint', 'counter',
      [...(engine.apiRequests || new Map()).entries()].sort(([a], [b]) => a.localeCompare(b)).map(([route, n]) => [{ route }, n]));
    ctx.text(200, lines.join('\n') + '\n', 'text/plain; version=0.0.4; charset=utf-8');
  });

  add('GET', '/events', 'events', async ctx => {
    const filters = parseFilters(ctx);
    const now = Date.now();
    const since = parseTime(ctx.query.get('since'), null);
    const until = parseTime(ctx.query.get('until'), null);
    const out = ctx.stream('application/json');
    const send = ev => { if (eventMatches(ev, filters)) out.write(JSON.stringify(toApiEvent(ev, store)) + '\n'); };

    if (since !== null || until !== null) {
      for (const ev of store.eventsBetween(since ?? 0, Math.min(until ?? now, now))) send(ev);
    }
    if (until !== null && until <= now) return out.end();

    let timer = null;
    const listener = ev => {
      if (until !== null && ev.time > until) return;
      send(ev);
    };
    engine.on('event', listener);
    const stop = () => { engine.off('event', listener); if (timer) clearTimeout(timer); };
    out.onClose(stop);
    if (until !== null) timer = setTimeout(() => { stop(); out.end(); }, until - now);
  });

  /* ── registry logins ─────────────────────────────────────────────────── */

  // Verifies the credentials with the registry and keeps them for later pulls/pushes.
  add('POST', '/auth', 'auth', async ctx => {
    const { username, password, serveraddress } = ctx.body || {};
    const host = await engine.login({ username, password, serveraddress });
    ctx.json(200, { Status: 'Login Succeeded', IdentityToken: '', Registry: host });
  });

  // TNC extension: forget the stored login for ?serveraddress= (default registry when empty).
  add('DELETE', '/auth', 'auth.remove', ctx => {
    const { host, removed } = engine.logout(ctx.query.get('serveraddress') || '');
    ctx.json(200, { Registry: host, Removed: removed });
  });

  /* ── disk usage & prune ──────────────────────────────────────────────── */

  const dirSize = dir => {
    let total = 0;
    const walk = p => {
      let st;
      try { st = require('fs').lstatSync(p); } catch (_) { return; }
      if (!st.isDirectory()) { total += st.size; return; }
      // a folder this user cannot read (root-owned BuildKit state in a volume) is left out, not fatal
      let entries;
      try { entries = require('fs').readdirSync(p); } catch (_) { return; }
      for (const e of entries) walk(require('path').join(p, e));
    };
    walk(dir);
    return total;
  };

  add('GET', '/system/df', 'system.df', ctx => {
    const images = store.listImages().map(i => engine.imageSummary(i));
    const layers = new Map();
    for (const i of store.listImages()) for (const l of i.layers || []) layers.set(l.digest, l.size);
    ctx.json(200, {
      LayersSize: [...layers.values()].reduce((a, b) => a + b, 0),
      Images: images,
      Containers: store.listContainers().map(c => ({ ...engine.containerSummary(c), SizeRw: 0, SizeRootFs: 0 })),
      Volumes: store.listVolumes().map(v => ({ ...engine.volumes.toApi(v),
        UsageData: { Size: dirSize(v.mountpoint), RefCount: engine.volumes.usedBy(v.name).length } })),
      BuildCache: [],
    });
  });

  // prune filters: label=K / label=K=V (all must match), label!=… (none may), until=TIME
  const pruneMatch = (labels, createdAt, filters) => {
    if ((filters.label || []).some(l => !labelMatch(labels, l))) return false;
    if ((filters['label!'] || []).some(l => labelMatch(labels, l))) return false;
    if (filters.until?.length && !(createdAt < parseTime(filters.until[0], Infinity))) return false;
    return true;
  };

  add('POST', '/containers/prune', 'containers.prune', async ctx => {
    const filters = parseFilters(ctx);
    const deleted = [];
    for (const c of store.listContainers()) {
      if (c.state === 'running' || c.state === 'removing') continue;
      if (!pruneMatch(c.config.Config.Labels || {}, c.createdAt, filters)) continue;
      await engine.remove(c.id, {});
      deleted.push(c.id);
    }
    ctx.json(200, { ContainersDeleted: deleted, SpaceReclaimed: 0 });
  });

  add('POST', '/images/prune', 'images.prune', async ctx => {
    const filters = parseFilters(ctx);
    const all = filters.dangling?.[0] === 'false' || filters.dangling?.[0] === '0';
    const used = new Set(store.listContainers().map(c => c.image));
    const deleted = [];
    let reclaimed = 0;
    for (const img of store.listImages()) {
      if (used.has(img.id) || (!all && img.repoTags.length)) continue;
      deleted.push(...await engine.removeImage(img.id, { force: true }));
      reclaimed += img.size;
    }
    ctx.json(200, { ImagesDeleted: deleted, SpaceReclaimed: reclaimed });
  });

  add('POST', '/volumes/prune', 'volumes.prune', ctx => {
    const filters = parseFilters(ctx);
    const all = filters.all?.[0] === 'true' || filters.all?.[0] === '1';
    const deleted = [];
    let reclaimed = 0;
    for (const v of store.listVolumes()) {
      if ((!all && !v.anonymous) || engine.volumes.usedBy(v.name).length) continue;
      if (!pruneMatch(v.labels || {}, v.createdAt, filters)) continue;
      reclaimed += dirSize(v.mountpoint);
      engine.volumes.remove(v.name);
      deleted.push(v.name);
    }
    ctx.json(200, { VolumesDeleted: deleted, SpaceReclaimed: reclaimed });
  });

  add('POST', '/build/prune', 'build.prune', async ctx => {
    const r = await engine.pruneBuildCache();
    ctx.json(200, { CachesDeleted: Array.from({ length: r.count }, (_, i) => String(i)), SpaceReclaimed: r.bytes });
  });

  /* ── images ──────────────────────────────────────────────────────────── */

  add('GET', '/images/json', 'images.list', ctx => {
    const filters = parseFilters(ctx);
    let list = store.listImages();
    if (filters.reference?.length) list = list.filter(i => i.repoTags.some(t => filters.reference.some(r => t === r || t.startsWith(r + ':'))));
    if (filters.dangling?.length) list = list.filter(i => (i.repoTags.length === 0) === (filters.dangling[0] === 'true'));
    ctx.json(200, list.map(i => engine.imageSummary(i)));
  });

  add('POST', '/images/create', 'images.pull', async ctx => {
    const fromSrc = ctx.query.get('fromSrc');
    if (fromSrc) {
      let importSource = ctx.req;
      if (fromSrc !== '-') {
        if (!/^https?:\/\//i.test(fromSrc)) {
          ctx.req.resume();
          throw httpError(501, 'fromSrc must be "-" or an http(s):// URL');
        }
        ctx.req.resume();
        const res = await fetch(fromSrc, { redirect: 'follow' });
        if (!res.ok) throw httpError(res.status === 404 ? 404 : 502, `fetching import source failed: HTTP ${res.status}`);
        importSource = require('stream').Readable.fromWeb(res.body);
      }
      await progressStream(ctx, async write => {
        const img = await engine.importImage(importSource, {
          repo: ctx.query.get('repo') || '', tag: ctx.query.get('tag') || '', changes: ctx.query.getAll('changes'),
          message: ctx.query.get('message') || '', platform: ctx.query.get('platform') || '',
        });
        write({ status: img.id });
      });
      return;
    }
    ctx.req.resume();
    const from = ctx.query.get('fromImage');
    if (!from) throw httpError(400, 'fromImage is required');
    const tag = ctx.query.get('tag');
    const ref = !tag ? from : (tag.startsWith('sha256:') ? `${from}@${tag}` : `${from}:${tag}`);

    await progressStream(ctx, write => engine.pull(ref, write, { credentials: requestCredentials(ctx), platform: ctx.query.get('platform') || undefined }));
  }, { rawBody: true });

  // save: one tar with every named image (GET /images/get?names=a&names=b, or /images/NAME/get)
  const saveRoute = async (ctx, names) => {
    const list = names.flatMap(n => n.split(',')).map(n => n.trim()).filter(Boolean);
    engine.saveSelection(list);   // 404 before the stream starts
    const out = ctx.stream('application/x-tar');
    try {
      await engine.saveImages(list, out);
    } finally {
      out.end();
    }
  };
  add('GET', '/images/get', 'images.save', ctx => saveRoute(ctx, ctx.query.getAll('names')));
  add('GET', /^\/images\/(.+)\/get$/, 'images.save', ctx => saveRoute(ctx, [ctx.params[0]]));

  add('POST', '/images/load', 'images.load', async ctx => {
    const quiet = ctx.flag('quiet');
    await progressStream(ctx, write => engine.loadImages(ctx.req, msg => { if (!quiet || msg.stream?.startsWith('Loaded')) write(msg); }));
  }, { rawBody: true });

  // search on the public default registry (the only one with a search API)
  add('GET', '/images/search', 'images.search', async ctx => {
    ctx.json(200, await engine.search(ctx.query.get('term') || '', {
      limit: Number(ctx.query.get('limit')) || 25, filters: parseFilters(ctx),
    }));
  });

  // what a reference is in its registry, without pulling it
  add('GET', /^\/distribution\/(.+)\/json$/, 'distribution.inspect', async ctx => {
    const r = await engine.distribution(ctx.params[0], { credentials: requestCredentials(ctx) });
    ctx.json(200, { Descriptor: r.descriptor, Platforms: r.platforms });
  });

  // TNC extensions: the raw manifest (manifest inspect) and multi-platform pushes (build --platform a,b --push, manifest push).
  add('GET', /^\/tnc\/manifests\/(.+)$/, 'tnc.manifest.inspect', async ctx => {
    const r = await engine.distribution(ctx.params[0], { credentials: requestCredentials(ctx) });
    ctx.json(200, { Descriptor: r.descriptor, Platforms: r.platforms, Manifest: r.manifest });
  });

  add('POST', /^\/tnc\/manifests\/(.+)\/push$/, 'tnc.manifest.push', async ctx => {
    const images = (ctx.body && ctx.body.Images) || [];
    for (const i of images) engine.requireImage(i);      // 404 before the stream starts
    await progressStream(ctx, write => engine.pushIndex(ctx.params[0], images, write, { credentials: requestCredentials(ctx) }));
  });

  add('GET', /^\/images\/(.+)\/history$/, 'images.history', ctx => {
    ctx.json(200, engine.imageHistory(ctx.params[0]));
  });

  add('POST', '/commit', 'commit', async ctx => {
    const container = ctx.query.get('container');
    if (!container) throw httpError(400, 'container is required');
    ctx.json(201, await engine.commit(container, {
      repo: ctx.query.get('repo') || '', tag: ctx.query.get('tag') || '', comment: ctx.query.get('comment') || '',
      author: ctx.query.get('author') || '', pause: ctx.flag('pause', true), changes: ctx.query.getAll('changes'), config: ctx.body || {},
    }));
  });

  add('GET', /^\/images\/(.+)\/json$/, 'images.inspect', ctx => {
    ctx.json(200, engine.imageInspect(engine.requireImage(ctx.params[0])));
  });

  add('POST', /^\/images\/(.+)\/tag$/, 'images.tag', ctx => {
    const repo = ctx.query.get('repo');
    if (!repo) throw httpError(400, 'repo is required');
    engine.tagImage(ctx.params[0], repo, ctx.query.get('tag') || 'latest');
    ctx.empty(201);
  });

  add('POST', /^\/images\/(.+)\/push$/, 'images.push', async ctx => {
    const name = ctx.params[0];
    const tag = ctx.query.get('tag') || '';
    await progressStream(ctx, write => engine.push(name, tag, write, { credentials: requestCredentials(ctx) }));
  });

  add('DELETE', /^\/images\/(.+)$/, 'images.remove', async ctx => {
    ctx.json(200, await engine.removeImage(ctx.params[0], { force: ctx.flag('force') }));
  });

  /* ── build ───────────────────────────────────────────────────────────── */

  add('POST', '/build', 'build', async ctx => {
    const remote = ctx.query.get('remote');
    const json = (name, def) => { try { return JSON.parse(ctx.query.get(name) || 'null') ?? def; } catch (_) { throw httpError(400, `invalid ${name}`); } };
    const buildArgs = Object.fromEntries(Object.entries(json('buildargs', {})).filter(([, v]) => v !== null));
    const fs = require('fs');
    const pathMod = require('path');
    const buildFile = ctx.query.get(BUILD_FILE_PARAM) || BUILD_FILE;
    const tmp = pathMod.join(home, `build-context-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}.tar`);
    if (remote) {
      ctx.req.resume();
      await require('../build/remote').fetchRemoteContext(remote, tmp, { buildFile });
    } else {
      await new Promise((resolve, reject) => {
        const file = fs.createWriteStream(tmp);
        ctx.req.pipe(file);
        file.on('finish', resolve);
        file.on('error', reject);
        ctx.req.on('error', reject);
      });
    }

    const out = ctx.stream('application/json');
    const write = msg => out.write(JSON.stringify(msg) + '\r\n');
    try {
      await engine.build(tmp, {
        buildFile,
        tags: ctx.query.getAll('t'),
        buildArgs,
        labels: json('labels', {}),
        target: ctx.query.get('target') || '',
        noCache: ctx.flag('nocache'),
        pull: ctx.flag('pull'),
        quiet: ctx.flag('q'),
        networkMode: ['', 'default', null].includes(ctx.query.get('networkmode')) ? 'bridge' : ctx.query.get('networkmode'),
        platform: ctx.query.get('platform') || '',
        cacheFrom: json('cachefrom', []).filter(x => typeof x === 'string' && x),
        cacheTo: json('cacheto', []).filter(x => typeof x === 'string' && x),
        ssh: ctx.query.get('sshsession') || null,
      }, write);
    } catch (err) {
      write({ errorDetail: { code: err.code || 1, message: err.message }, error: err.message });
    } finally {
      fs.rmSync(tmp, { force: true });
      out.end();
    }
  }, { rawBody: true });

  /* ── image signatures and scans (image/sign.js, image/scan.js) ──────── */

  add('POST', '/tnc/images/sign', 'images.sign', async ctx => {
    const b = ctx.body || {};
    if (!b.Image || !b.Key) throw httpError(400, 'Image and Key (a PEM private key) are required');
    ctx.json(200, await require('../image/sign').signImage(engine, b.Image, { key: b.Key, passphrase: b.Passphrase || '', annotations: b.Annotations || null }));
  });

  add('POST', '/tnc/images/verify', 'images.verify', async ctx => {
    const b = ctx.body || {};
    if (!b.Image || !b.Key) throw httpError(400, 'Image and Key (a PEM public key) are required');
    ctx.json(200, await require('../image/sign').verifyImage(engine, b.Image, { key: b.Key }));
  });

  add('GET', '/tnc/images/scan', 'images.scan', async ctx => {
    const image = ctx.query.get('image');
    if (!image) throw httpError(400, 'image is required');
    const scan = require('../image/scan');
    const report = await scan.scanImage(engine, image, { offline: ctx.flag('offline') });
    const format = ctx.query.get('sbom');
    ctx.json(200, format ? scan.sbom(format, image, report) : report);
  });

  // build --ssh: the client's SSH agent for RUN --mount=type=ssh, as a framed raw stream (build/sshagent.js).
  add('POST', '/tnc/ssh-agent', 'build.ssh', async ctx => {
    const ids = (ctx.query.get('ids') || '').split(',').map(x => x.trim()).filter(Boolean);
    const session = ctx.query.get('session');
    if (!/^[0-9a-f]{32}$/.test(session || '')) throw httpError(400, 'invalid ssh agent session');
    await require('../build/sshagent').acceptSession(session, ids, ctx.hijack('application/octet-stream'));
  });

  // BuildKit (buildx engine driver): the control API and the client session, both over h2c.
  add('POST', '/grpc', 'buildkit.grpc', async ctx => {
    if ((process.env.SYNZ_DOCK_BUILDKIT || process.env.TNC_DOCK_BUILDKIT) === '0') throw httpError(501, 'BuildKit is turned off (TNC_DOCK_BUILDKIT=0)');
    await engine.buildkit.ready();
    const socket = ctx.upgrade('h2c');
    if (!socket) return;
    await engine.track(() => engine.buildkit.grpc(socket));
  });

  add('POST', '/session', 'buildkit.session', async ctx => {
    if ((process.env.SYNZ_DOCK_BUILDKIT || process.env.TNC_DOCK_BUILDKIT) === '0') throw httpError(501, 'BuildKit is turned off (TNC_DOCK_BUILDKIT=0)');
    await engine.buildkit.ready();
    const conn = ctx.upgradeStream(ctx.req.headers.upgrade || 'h2c');
    if (!conn) return;
    await engine.track(() => engine.buildkit.session(conn, ctx.req.rawHeaders));
  });

  /* ── containers ──────────────────────────────────────────────────────── */

  add('GET', '/containers/json', 'containers.list', ctx => {
    let list = engine.listContainers({ all: ctx.flag('all'), filters: parseFilters(ctx) });
    const limit = parseInt(ctx.query.get('limit') || '-1', 10);
    if (limit > 0) list = list.slice(0, limit);
    ctx.json(200, list);
  });

  add('POST', '/containers/create', 'containers.create', ctx => {
    ctx.json(201, engine.create(ctx.query.get('name'), ctx.body, { platform: ctx.query.get('platform') || ctx.body.Platform || '' }));
  });

  /* ── container files (cp), export, diff ──────────────────────────────── */

  const statHeader = st => Buffer.from(JSON.stringify(st)).toString('base64');

  add('HEAD', '/containers/:id/archive', 'containers.archive.stat', async ctx => {
    const st = await engine.fs.stat(ctx.params[0], ctx.query.get('path'));
    ctx.head(200, { [PATH_STAT_HEADER]: statHeader(st), 'Content-Type': 'application/json' });
  });

  add('GET', '/containers/:id/archive', 'containers.archive.get', async ctx => {
    let out = null;
    await engine.fs.getArchive(ctx.params[0], ctx.query.get('path'),
      st => { out = ctx.stream('application/x-tar', { [PATH_STAT_HEADER]: statHeader(st) }); },
      { write: d => out.write(d) });
    out?.end();
  });

  add('PUT', '/containers/:id/archive', 'containers.archive.put', async ctx => {
    await engine.fs.putArchive(ctx.params[0], ctx.query.get('path'), ctx.req, {
      copyUIDGID: ctx.flag('copyUIDGID'), noOverwriteDirNonDir: ctx.flag('noOverwriteDirNonDir'),
    });
    ctx.empty(200);
  }, { rawBody: true });

  add('GET', '/containers/:id/export', 'containers.export', async ctx => {
    engine.findContainer(ctx.params[0]);
    const out = ctx.stream('application/x-tar');
    try { await engine.fs.exportTar(ctx.params[0], out); } finally { out.end(); }
  });

  add('GET', '/containers/:id/changes', 'containers.changes', async ctx => {
    const list = await engine.fs.changes(ctx.params[0]);
    ctx.json(200, list.length ? list : null);
  });

  /* ── stats / top / pause / rename / update ───────────────────────────── */

  add('GET', '/containers/:id/stats', 'containers.stats', async ctx => {
    engine.findContainer(ctx.params[0]);
    const stream = ctx.flag('stream', true);
    const out = ctx.stream('application/json');
    let closed = false;
    out.onClose(() => { closed = true; });
    try {
      await engine.stats.run(ctx.params[0], { stream, oneShot: ctx.flag('one-shot') }, st => out.write(JSON.stringify(st) + '\n'), () => closed);
    } finally {
      out.end();
    }
  });

  add('GET', '/containers/:id/top', 'containers.top', async ctx => ctx.json(200, await engine.stats.top(ctx.params[0])));

  add('POST', '/containers/:id/pause', 'containers.pause', async ctx => { await engine.pause(ctx.params[0]); ctx.empty(204); });
  add('POST', '/containers/:id/unpause', 'containers.unpause', async ctx => { await engine.unpause(ctx.params[0]); ctx.empty(204); });

  add('POST', '/containers/:id/rename', 'containers.rename', ctx => {
    engine.rename(ctx.params[0], ctx.query.get('name'));
    ctx.empty(204);
  });

  add('POST', '/containers/:id/update', 'containers.update', async ctx => {
    ctx.json(200, await engine.update(ctx.params[0], ctx.body || {}));
  });

  add('GET', '/containers/:id/json', 'containers.inspect', ctx => ctx.json(200, engine.inspect(ctx.params[0])));

  add('POST', '/containers/:id/start', 'containers.start', async ctx => {
    const r = await engine.start(ctx.params[0]);
    ctx.empty(r === 'notModified' ? 304 : 204);
  });

  add('POST', '/containers/:id/stop', 'containers.stop', async ctx => {
    const t = ctx.query.get('t') ?? ctx.query.get('timeout');
    const r = await engine.stop(ctx.params[0], t === null ? undefined : parseInt(t, 10));
    ctx.empty(r === 'notModified' ? 304 : 204);
  });

  add('POST', '/containers/:id/restart', 'containers.restart', async ctx => {
    const t = ctx.query.get('t');
    await engine.restart(ctx.params[0], t === null ? undefined : parseInt(t, 10));
    ctx.empty(204);
  });

  add('POST', '/containers/:id/kill', 'containers.kill', async ctx => {
    await engine.kill(ctx.params[0], ctx.query.get('signal') || 'SIGKILL');
    ctx.empty(204);
  });

  add('POST', '/containers/:id/wait', 'containers.wait', async ctx => {
    const waiting = engine.wait(ctx.params[0], ctx.query.get('condition') || 'not-running');
    const out = ctx.stream('application/json');  // headers now, body when it exits
    const result = await waiting;
    out.write(JSON.stringify(result) + '\n');
    out.end();
  });

  // TNC extension: TCP readiness probe of a container port (used by serverSystem)
  add('GET', '/containers/:id/probe', 'containers.probe', async ctx => {
    ctx.json(200, { ok: await engine.probe(ctx.params[0], parseInt(ctx.query.get('port'), 10)) });
  });

  add('POST', '/containers/:id/resize', 'containers.resize', async ctx => {
    await engine.resize(ctx.params[0], parseInt(ctx.query.get('h'), 10), parseInt(ctx.query.get('w'), 10));
    ctx.empty(200);
  });

  add('DELETE', '/containers/:id', 'containers.remove', async ctx => {
    await engine.remove(ctx.params[0], { force: ctx.flag('force'), volumes: ctx.flag('v') });
    ctx.empty(204);
  });

  add('GET', '/containers/:id/logs', 'containers.logs', async ctx => {
    const c = engine.findContainer(ctx.params[0]);
    if ((c.config?.HostConfig?.LogConfig?.Type || 'json-file') === 'none') {
      throw httpError(501, 'configured logging driver does not support reading');
    }
    const want = { stdout: ctx.flag('stdout'), stderr: ctx.flag('stderr') };
    if (!want.stdout && !want.stderr) throw httpError(400, 'Bad parameters: you must choose at least one stream');
    const opts = {
      since: parseTime(ctx.query.get('since'), 0),
      until: parseTime(ctx.query.get('until'), Infinity),
      tail: ctx.query.get('tail') || 'all',
    };
    const timestamps = ctx.flag('timestamps');
    const tty = !!c.config.Config.Tty;  // TTY output is one raw stream, no frame headers
    const out = ctx.stream(tty ? RAW_STREAM : MUX_STREAM);
    const send = e => {
      if (!want[e.stream]) return;
      const payload = formatEntry(e, { timestamps });
      out.write(tty ? payload : muxFrame(e.stream, payload));
    };

    const file = engine.logFile(c.id);
    const { entries, offset } = readEntries(file, opts);
    entries.forEach(send);
    if (!ctx.flag('follow') || c.state !== 'running') return out.end();

    const isStopped = () => { const cur = store.getContainer(c.id); return !cur || cur.state !== 'running'; };
    const f = follow(file, offset, send, isStopped);
    const onEvent = ev => { if (ev.actorId === c.id && (ev.action === 'die' || ev.action === 'destroy')) f.pin(); };
    engine.on('event', onEvent);
    out.onClose(f.cancel);
    try { await f.done; } finally { engine.off('event', onEvent); }
    out.end();
  });

  /*
    Attach: output from the log (and its future lines), stdin to the
    container. conn is a hijacked connection, or a WebSocket for attach/ws
    (raw output there: WebSocket messages need no stream framing).
  */
  const attach = async (ctx, c, conn, { mux }) => {
    const want = { stdout: ctx.flag('stdout'), stderr: ctx.flag('stderr') };
    const file = engine.logFile(c.id);
    const send = e => { if (want[e.stream]) conn.write(mux ? muxFrame(e.stream, formatEntry(e)) : formatEntry(e)); };

    let offset = 0;
    if (ctx.flag('logs')) {
      const r = readEntries(file);
      r.entries.forEach(send);
      offset = r.offset;
    } else {
      try { offset = require('fs').statSync(file).size; } catch (_) { offset = 0; }
    }
    if (!ctx.flag('stream')) return conn.end();

    // Ends after the container's next exit (or removal), once its output is drained.
    let finished = false;
    let f = null;
    const onEvent = ev => {
      if (ev.actorId !== c.id || (ev.action !== 'die' && ev.action !== 'destroy')) return;
      finished = true;
      f?.pin();  // AutoRemove deletes the log right after 'die': hold it open first
    };
    engine.on('event', onEvent);
    if (ctx.flag('stdin') && c.config.Config.OpenStdin) {
      // the container may not be started yet (run -i): wait for its stdin FIFO
      let stdin = null;
      const pending = [];
      const ready = (async () => {
        for (let i = 0; i < 200 && !finished; i++) {
          const cur = store.getContainer(c.id);
          if (cur?.state === 'running') break;
          await new Promise(r => setTimeout(r, 50));
        }
        stdin = engine.openStdin(c);
        for (const d of pending.splice(0)) stdin.write(d);
      })();
      conn.onData(d => { if (stdin) stdin.write(d); else pending.push(d); });
      conn.onEnd(async () => { await ready; await stdin.end(); });
    } else {
      conn.onData(() => {});
    }
    f = follow(file, offset, send, () => finished, mux ? 100 : 25);
    conn.onClose(() => f.cancel());
    try { await f.done; } finally { engine.off('event', onEvent); }
    conn.end();
  };

  add('POST', '/containers/:id/attach', 'containers.attach', async ctx => {
    const c = engine.findContainer(ctx.params[0]);
    if (c.state === 'exited') throw httpError(409, 'You cannot attach to a stopped container, start it first');
    const tty = !!c.config.Config.Tty;
    await attach(ctx, c, ctx.hijack(tty ? RAW_STREAM : MUX_STREAM), { mux: !tty });
  });

  // The same over a WebSocket (browsers, some SDKs): binary messages both ways, no stream framing.
  add('GET', '/containers/:id/attach/ws', 'containers.attach.ws', async ctx => {
    const ws = require('./websocket');
    if (!ctx.socket || !ws.isUpgrade(ctx.req)) throw httpError(400, 'attach/ws needs a WebSocket upgrade');
    const c = engine.findContainer(ctx.params[0]);
    if (c.state === 'exited') throw httpError(409, 'You cannot attach to a stopped container, start it first');
    ctx.done = true;
    const sock = ws.accept(ctx.req, ctx.socket, ctx.stdinPrefix);
    let closed = false;
    sock.on('close', () => { closed = true; });
    const conn = {
      write: d => sock.send(Buffer.isBuffer(d) ? d : Buffer.from(d), true),
      end: () => sock.close(),
      onData: fn => sock.on('message', m => fn(m)),
      onEnd: fn => sock.on('close', fn),
      onClose: fn => { if (closed) setImmediate(fn); else sock.on('close', fn); },
    };
    // attach/ws streams by default: logs/stream flags may be left out
    if (!ctx.query.has('stream')) ctx.query.set('stream', '1');
    for (const k of ['stdout', 'stderr', 'stdin']) if (!ctx.query.has(k)) ctx.query.set(k, '1');
    await attach(ctx, c, conn, { mux: false });
  });

  /* ── exec ────────────────────────────────────────────────────────────── */

  add('POST', '/containers/:id/exec', 'exec.create', ctx => {
    ctx.json(201, engine.createExec(ctx.params[0], ctx.body));
  });

  add('POST', '/exec/:id/start', 'exec.start', async ctx => {
    const e = engine.getExec(ctx.params[0]);
    const proc = await engine.startExec(ctx.params[0]);
    if (ctx.body.Detach) {
      proc.end();
      proc.stdout.resume();
      proc.stderr.resume();
      return ctx.empty(200);
    }
    const tty = !!e.config.Tty;
    const conn = ctx.hijack(tty ? RAW_STREAM : MUX_STREAM);
    proc.stdout.on('data', d => { if (e.config.AttachStdout !== false) conn.write(tty ? d : muxFrame('stdout', d)); });
    proc.stderr.on('data', d => { if (e.config.AttachStderr !== false) conn.write(tty ? d : muxFrame('stderr', d)); });
    if (e.config.AttachStdin) {
      conn.onData(d => proc.write(d));
      conn.onEnd(() => proc.end());
    } else {
      proc.end();
    }
    conn.onClose(() => { if (e.Running) proc.kill('SIGKILL'); });
    await proc.exited;
    // let any buffered output flush before closing
    await new Promise(r => setImmediate(r));
    conn.end();
  });

  add('GET', '/exec/:id/json', 'exec.inspect', ctx => ctx.json(200, engine.execInspect(ctx.params[0])));
  add('POST', '/exec/:id/resize', 'exec.resize', async ctx => {
    await engine.resizeExec(ctx.params[0], parseInt(ctx.query.get('h'), 10), parseInt(ctx.query.get('w'), 10));
    ctx.empty(200);
  });

  /* ── volumes ─────────────────────────────────────────────────────────── */

  add('GET', '/volumes', 'volumes.list', ctx => {
    const filters = parseFilters(ctx);
    let list = store.listVolumes();
    if (filters.name?.length) list = list.filter(v => filters.name.some(n => v.name.includes(n)));
    if (filters.label?.length) list = list.filter(v => filters.label.every(l => labelMatch(v.labels, l)));
    if (filters.dangling?.length) {
      const dangling = filters.dangling[0] === 'true' || filters.dangling[0] === '1';
      list = list.filter(v => (engine.volumes.usedBy(v.name).length === 0) === dangling);
    }
    ctx.json(200, { Volumes: list.map(v => engine.volumes.toApi(v)), Warnings: [] });
  });

  add('POST', '/volumes/create', 'volumes.create', ctx => {
    if (ctx.body.Driver && ctx.body.Driver !== 'local') throw httpError(400, `volume driver "${ctx.body.Driver}" is not supported; only local`);
    ctx.json(201, engine.volumes.toApi(engine.volumes.create(ctx.body.Name || null, ctx.body.Labels || {})));
  });

  add('GET', '/volumes/:name', 'volumes.inspect', ctx => {
    const v = store.getVolume(ctx.params[0]);
    if (!v) throw httpError(404, `get ${ctx.params[0]}: no such volume`);
    ctx.json(200, engine.volumes.toApi(v));
  });

  add('DELETE', '/volumes/:name', 'volumes.remove', ctx => {
    engine.volumes.remove(ctx.params[0], ctx.flag('force'));
    ctx.empty(204);
  });

  /* ── networks ────────────────────────────────────────────────────────── */

  const netMatches = (n, filters) => {
    const has = (k, pred) => !filters[k]?.length || filters[k].some(pred);
    return has('name', v => n.name.includes(v))
      && has('id', v => n.id.startsWith(v))
      && has('driver', v => n.driver === v)
      && has('type', v => (v === 'builtin') === !!n.builtin)
      && (filters.label || []).every(v => labelMatch(n.labels, v));
  };

  add('GET', '/networks', 'networks.list', ctx => {
    engine.host;
    const filters = parseFilters(ctx);
    ctx.json(200, engine.network.list().filter(n => netMatches(n, filters)).map(n => engine.networkInspect(n)));
  });

  add('POST', '/networks/create', 'networks.create', ctx => {
    engine.host;
    const n = engine.network.create(ctx.body);
    engine.emitEvent('network', 'create', n.id, { name: n.name, type: n.driver });
    ctx.json(201, { Id: n.id, Warning: '' });
  });

  add('POST', '/networks/prune', 'networks.prune', async ctx => {
    engine.host;
    const deleted = [];
    for (const n of store.listNetworks()) {
      if (store.listContainers().some(c => (c.config.networks || []).some(w => w.name === n.name))) continue;
      await engine.removeNetwork(n.id);
      deleted.push(n.name);
    }
    ctx.json(200, { NetworksDeleted: deleted });
  });

  add('GET', '/networks/:id', 'networks.inspect', ctx => {
    engine.host;
    ctx.json(200, engine.networkInspect(engine.network.resolve(ctx.params[0])));
  });

  add('DELETE', '/networks/:id', 'networks.remove', async ctx => {
    await engine.removeNetwork(ctx.params[0]);
    ctx.empty(204);
  });

  add('POST', '/networks/:id/connect', 'networks.connect', async ctx => {
    await engine.connectNetwork(ctx.params[0], ctx.body.Container, ctx.body.EndpointConfig || {});
    ctx.empty(200);
  });

  add('POST', '/networks/:id/disconnect', 'networks.disconnect', async ctx => {
    await engine.disconnectNetwork(ctx.params[0], ctx.body.Container);
    ctx.empty(200);
  });

  return routes;
}

module.exports = { buildRoutes, toApiEvent, parseTime };
