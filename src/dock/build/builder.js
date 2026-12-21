/*
  src/dock/build/builder.js — Image builder (classic engine-API build, multi-stage).

  For every filesystem step (RUN, COPY, ADD, WORKDIR) the builder mounts the
  current layers as overlayfs with an empty upper dir, performs the step on
  the Linux side, and commits the upper dir as a new gzip layer (overlay
  whiteouts converted to OCI). Metadata steps only change the image config.

  Cache: each layer step is keyed by the parent layers, the instruction, its
  environment and (for COPY/ADD) a content hash of the sources, so unchanged
  steps are reused — e.g. "COPY package.json → RUN npm ci" stays cached while
  only app code changes.

  RUN --mount: cache (a folder kept across builds on the Linux side), secret
  (from build --secret, never stored in a layer or the cache key), bind (the
  context, a stage or an image, read-only unless rw), tmpfs and ssh (the
  client's SSH agent from build --ssh, see build/sshagent.js). Heredocs run
  as scripts (RUN <<EOF) or become files (COPY <<EOF /dest).

  Stages run side by side: each starts once the stages it uses (FROM, COPY
  --from, RUN --mount from=) are built, up to TNC_DOCK_BUILD_PARALLEL (4) at once.

  --cache-from / --cache-to share the cache across machines (build/cache.js).

  userns-remap (runtime/userns.js): RUN steps run in the same unprivileged
  id range as containers, on layers unpacked for it; a step's changes go back
  to the image's own ids before they are committed, so the layers (and the
  cache keys) are the same as without remap. A build file with RUN
  --security=insecure is built without remap.

  Platforms: --platform picks the target (default: this machine); FROM
  --platform picks a stage's own. TARGETPLATFORM/TARGETOS/TARGETARCH and
  BUILDPLATFORM/BUILDOS/BUILDARCH are set like other builders set them.
*/

'use strict';

const fs     = require('fs');
const path   = require('path');
const crypto = require('crypto');

const { parseBuildFile, expand, splitWords, parseKeyValues, parseDuration, buildError, HEREDOC } = require('./buildfile');
const { parsePlatform, platformString } = require('../runtime/emulation');
const { buildSpec, resolveUser } = require('../runtime/spec');
const { parseReference } = require('../image/reference');
const { IO_CGROUP } = require('../runtime/rootfs');

const LAYER_MEDIA = 'application/vnd.oci.image.layer.v1.tar+gzip';
const DEFAULT_SHELL = ['/bin/sh', '-c'];
const GO_ARCH = { x64: 'amd64', arm64: 'arm64' };

const sha256 = data => crypto.createHash('sha256').update(data).digest('hex');
const short = hex => hex.replace(/^sha256:/, '').slice(0, 12);

// $1 upper  $2 output blob path  $3 shim   → prints "<digest> <diff_id> <size>" or EMPTY
// REMAP="uid gid size" (a remapped build step): owners go back out of the range first
const COMMIT = `
set -e
upper="$1"; out="$2"; shim="$3"; DOCK_IO_CGROUP="$4"
${IO_CGROUP}
if [ -n "\${REMAP:-}" ]; then "$shim" idshift "$upper" $REMAP from; fi
"$shim" oci-whiteouts "$upper"
cd "$upper"
if [ -z "$(ls -A)" ]; then echo EMPTY; exit 0; fi
tar -cf - . | gzip -n > "$out"
d=$(sha256sum "$out" | cut -d' ' -f1)
i=$(gzip -dc "$out" | sha256sum | cut -d' ' -f1)
s=$(stat -c %s "$out")
echo "$d $i $s"
`;

/*
  Runs "$@" (crun run) with stdout and stderr on FIFOs relayed to this
  script's own: a build step may reopen them by name (/dev/stdout,
  /dev/stderr), which fails on the socket pairs a spawned process gets.
  $1: owner of the FIFOs ('' keeps root; userns-remap: the range's root). Exits with "$@"'s code.
*/
const STEP_STDIO = `
d=$(mktemp -d) || exit 1
mkfifo "$d/o" "$d/e" || exit 1
[ -n "$1" ] && chown "$1" "$d" "$d/o" "$d/e"
shift
cat "$d/o" & a=$!
cat "$d/e" >&2 & b=$!
"$@" > "$d/o" 2> "$d/e"
rc=$?
wait $a $b
rm -rf "$d"
exit $rc
`;

// $1 base  $2 tmp  $3 merged  $4 dest  $5 force-dir(0|1)  $6 owner ('' keeps)  $7 mode ('' keeps)  $8 extract(0|1)
// then source patterns (globbed by the shell, relative to base)
const COPY = `
set -e
base="$1"; tmp="$2"; merged="$3"; dest="$4"; forcedir="$5"; owner="$6"; mode="$7"; extract="$8"; DOCK_IO_CGROUP="$9"; shift 9
${IO_CGROUP}
rm -rf "$tmp"; mkdir -p "$tmp"
list="$tmp.list"; : > "$list"
for pat; do
  found=0
  for src in "$base"/$pat; do
    if [ -e "$src" ] || [ -L "$src" ]; then printf '%s\\n' "$src" >> "$list"; found=1; fi
  done
  if [ $found = 0 ]; then echo "file not found in build context or excluded by the ignore file: $pat" >&2; exit 2; fi
done
count=$(wc -l < "$list")
dirmode=$forcedir
[ "$count" -gt 1 ] && dirmode=1
[ -d "$merged$dest" ] && dirmode=1
x="$tmp/x"
while IFS= read -r src; do
  if [ -d "$src" ] && [ ! -L "$src" ]; then
    mkdir -p "$x"; cp -a "$src/." "$x/"
  elif [ "$extract" = 1 ] && case "$src" in *.tar|*.tar.gz|*.tgz|*.tar.bz2|*.tar.xz) true;; *) false;; esac; then
    mkdir -p "$x"; tar -xf "$src" -C "$x"
  elif [ "$dirmode" = 1 ]; then
    mkdir -p "$x"; cp -a "$src" "$x/"
  else
    cp -a "$src" "$x"
  fi
done < "$list"
[ -n "$owner" ] && chown -R "$owner" "$x"
[ -n "$mode" ] && chmod -R "$mode" "$x"
mkdir -p "$merged$(dirname "$dest")"
if [ -d "$x" ] && [ -d "$merged$dest" ]; then cp -a "$x/." "$merged$dest/"; else rm -rf "$merged$dest"; cp -a "$x" "$merged$dest"; fi
rm -rf "$tmp" "$list"
`;

/* ── host-side source matching (for cache keys) ─────────────────────────── */

function globToRegex(seg) {
  let re = '';
  for (const ch of seg) {
    if (ch === '*') re += '[^/]*';
    else if (ch === '?') re += '[^/]';
    else re += ch.replace(/[.+^${}()|[\]\\]/g, '\\$&');
  }
  return new RegExp(`^${re}$`);
}

function matchContext(root, pattern) {
  const segs = pattern.split('/').filter(s => s && s !== '.');
  let current = [root];
  for (const seg of segs) {
    const next = [];
    const re = /[*?]/.test(seg) ? globToRegex(seg) : null;
    for (const dir of current) {
      if (!re) {
        const p = path.join(dir, seg);
        if (fs.existsSync(p) || isLink(p)) next.push(p);
        continue;
      }
      let entries = [];
      try { entries = fs.readdirSync(dir); } catch (_) {}
      for (const e of entries) if (re.test(e)) next.push(path.join(dir, e));
    }
    current = next;
  }
  return segs.length ? current : [root];
}

function isLink(p) {
  try { return fs.lstatSync(p).isSymbolicLink(); } catch (_) { return false; }
}

function hashPaths(root, paths) {
  const h = crypto.createHash('sha256');
  const visit = p => {
    const st = fs.lstatSync(p);
    h.update(`${path.relative(root, p)}\0${st.mode}\0`);
    if (st.isSymbolicLink()) h.update(fs.readlinkSync(p));
    else if (st.isDirectory()) for (const e of fs.readdirSync(p).sort()) visit(path.join(p, e));
    else h.update(fs.readFileSync(p));
  };
  for (const p of paths.sort()) visit(p);
  return h.digest('hex');
}

/* ── builder ────────────────────────────────────────────────────────────── */

// "type=cache,target=/root/.npm,id=npm" → { type, target, … }; bare "readonly"/"rw" are flags.
function parseMount(spec, line) {
  const m = { type: 'bind' };
  for (const part of String(spec).split(',')) {
    if (!part) continue;
    const i = part.indexOf('=');
    const k = (i === -1 ? part : part.slice(0, i)).toLowerCase();
    const v = i === -1 ? 'true' : part.slice(i + 1);
    const key = { dst: 'target', destination: 'target', src: 'source', ro: 'readonly', 'read-only': 'readonly', readwrite: 'rw' }[k] || k;
    m[key] = v;
  }
  if (!['cache', 'secret', 'bind', 'tmpfs', 'ssh'].includes(m.type)) throw buildError(`line ${line}: RUN --mount type "${m.type}" is not supported (cache, secret, bind, tmpfs, ssh)`);
  if (m.type === 'ssh') {
    m.id = m.id || 'default';
  } else if (m.type === 'secret') {
    if (!m.id && !m.target) throw buildError(`line ${line}: RUN --mount=type=secret needs id=…`);
    m.id = m.id || path.posix.basename(m.target);
    if (!m.target && !m.env) m.target = `/run/secrets/${m.id}`;
  } else if (!m.target) throw buildError(`line ${line}: RUN --mount=type=${m.type} needs target=…`);
  if (m.target && !m.target.startsWith('/')) throw buildError(`line ${line}: mount target must be absolute: ${m.target}`);
  return m;
}

const GO_ARCH_NAME = arch => GO_ARCH[arch] || arch;

class Builder {
  constructor(engine, { contextDir, buildDir, out, quiet = false, noCache = false, pull = false, buildArgs = {},
                        target = '', labels = {}, networkMode = 'bridge', platform = null, secretsDir = null, extraContextsDir = null,
                        cacheFrom = [], cacheTo = [], ssh = null }) {
    this.engine = engine;
    this.store = engine.store;
    this.host = engine.host;
    this.contextDir = contextDir;
    this.buildDir = buildDir;
    this.out = out;
    this.quiet = quiet;
    this.noCache = noCache;
    this.pull = pull;
    this.buildArgs = buildArgs;
    this.usedArgs = new Set();
    this.target = target;
    this.labels = labels;
    this.networkMode = networkMode;
    this.bid = crypto.randomBytes(6).toString('hex');
    this.mounted = new Set();
    this.step = 0;
    this.seq = 0;
    this.secretsDir = secretsDir;
    this.extraContextsDir = extraContextsDir;
    const { parseCacheSpec } = require('./cache');
    this.cacheFrom = cacheFrom.map(c => parseCacheSpec(c, 'from'));
    this.cacheTo = cacheTo.map(c => parseCacheSpec(c, 'to'));
    this.imported = new Map();
    this.records = [];
    this.ssh = ssh;   // the session of build --ssh (build/sshagent.js), for RUN --mount=type=ssh
    this.userns = null;   // the userns-remap range RUN steps run in (set in run())
    const host = { os: 'linux', arch: GO_ARCH_NAME(process.arch) };
    this.buildPlatform = host;
    this.targetPlatform = platform || host;
    const pa = (prefix, p) => ({
      [`${prefix}PLATFORM`]: platformString(p), [`${prefix}OS`]: p.os || 'linux',
      [`${prefix}ARCH`]: p.arch, [`${prefix}VARIANT`]: p.variant || '',
    });
    this.autoArgs = { ...pa('TARGET', this.targetPlatform), ...pa('BUILD', host) };
  }

  say(text) {
    if (!this.quiet) this.out({ stream: text.endsWith('\n') ? text : text + '\n' });
  }

  /*
    The proxy settings (dock config --https-proxy …) for RUN steps, like the
    predefined proxy build args: only names the step does not set itself, and
    never part of the cache key or the image.
  */
  _namedContext(ref) {
    if (!this.extraContextsDir || !ref) return null;
    const p = path.resolve(this.extraContextsDir, ref);
    return p.startsWith(this.extraContextsDir + path.sep) && fs.existsSync(p) ? p : null;
  }

  _proxyEnv(env, endpoints) {
    const { containerProxyEnv, effective } = require('../config');
    const fromConfig = containerProxyEnv(effective(), this.engine._hostGateway(endpoints) || undefined);
    return Object.entries(fromConfig).filter(([k]) => !(k in env) && !(k in this.buildArgs)).map(([k, v]) => `${k}=${v}`);
  }

  async run(buildFilePath) {
    const text = fs.readFileSync(buildFilePath, 'utf8');
    const { instructions } = parseBuildFile(text);
    if (!instructions.length) throw buildError('the build file cannot be empty');

    // Global ARGs (before the first FROM) and stages.
    const globalArgs = {};
    const stages = [];
    for (const ins of instructions) {
      if (ins.cmd === 'FROM') {
        const words = splitWords(ins.args);
        const asIdx = words.findIndex(w => w.toLowerCase() === 'as');
        stages.push({ index: stages.length, name: asIdx !== -1 ? words[asIdx + 1].toLowerCase() : null,
                      baseRaw: words[0], from: ins, instructions: [] });
      } else if (!stages.length) {
        if (ins.cmd !== 'ARG') throw buildError(`line ${ins.line}: ${ins.cmd} must come after FROM (only ARG may come before)`);
        for (const [k, v] of parseKeyValues(ins.args, 'ARG')) {
          globalArgs[k] = this.buildArgs[k] ?? v ?? this.autoArgs[k] ?? '';
          if (k in this.buildArgs) this.usedArgs.add(k);
        }
      } else {
        stages[stages.length - 1].instructions.push(ins);
      }
    }

    this.globalArgs = globalArgs;
    // userns-remap: steps run like containers do, unless one needs real root (--security=insecure)
    const range = this.engine.usernsRange?.();
    if (range && !instructions.some(i => i.cmd === 'RUN' && i.flags?.security === 'insecure')) this.userns = { uid: range.uid, gid: range.gid, size: range.size };
    const fromEnv = { ...this.autoArgs, ...globalArgs };
    for (const s of stages) {
      s.platform = s.from.flags.platform ? parsePlatform(expand(s.from.flags.platform, fromEnv)) : this.targetPlatform;
    }
    const targetStage = this.target
      ? stages.find(s => s.name === this.target.toLowerCase())
      : stages[stages.length - 1];
    if (!targetStage) throw buildError(`failed to reach build target ${this.target} in the build file`);

    // Only the stages the target depends on are built.
    const needed = new Set();
    const need = s => {
      if (needed.has(s.index)) return;
      needed.add(s.index);
      const base = this._stageRef(stages, expand(s.baseRaw, { ...this.autoArgs, ...globalArgs }), s.index);
      if (base) need(base);
      for (const dep of this._stageDeps(s, stages, globalArgs)) need(dep);
    };
    need(targetStage);
    const plan = stages.filter(s => needed.has(s.index) && s.index <= targetStage.index);
    this.total = plan.reduce((n, s) => n + 1 + s.instructions.length, 0);

    if (this.cacheFrom.length && !this.noCache) {
      const { importCaches } = require('./cache');
      this.imported = await importCaches(this.engine, this.cacheFrom, t => this.say(t));
    }

    const running = [];
    try {
      // each stage waits for the stages it uses, then takes a slot
      const limit = Math.max(1, Number((process.env.SYNZ_DOCK_BUILD_PARALLEL || process.env.TNC_DOCK_BUILD_PARALLEL)) || 4);
      let active = 0;
      const waiting = [];
      const slot = () => (active < limit ? (active++, Promise.resolve()) : new Promise(r => waiting.push(r)));
      const release = () => { const next = waiting.shift(); if (next) next(); else active--; };
      for (const s of plan) {
        const deps = this._stageDeps(s, stages, globalArgs).filter(d => needed.has(d.index));
        s.ready = (async () => {
          await Promise.all(deps.map(d => d.ready));
          await slot();
          try { s.state = await this._buildStage(s, stages, globalArgs); } finally { release(); }
          return s.state;
        })();
        running.push(s.ready);
        s.ready.catch(() => {});
      }
      await Promise.all(running);
      const unused = Object.keys(this.buildArgs).filter(k => !this.usedArgs.has(k));
      if (unused.length) this.say(`[Warning] One or more build-args [${unused.join(' ')}] were not consumed`);
      const targetStages = new Set();
      for (let s = targetStage; s; s = this._stageRef(stages, expand(s.baseRaw, { ...this.autoArgs, ...globalArgs }), s.index)) targetStages.add(s.index);
      const image = this._finish(targetStage.state, targetStage.platform, targetStages);
      if (this.cacheTo.length) {
        const { exportCaches } = require('./cache');
        await exportCaches(this.engine, this.cacheTo, this.records, targetStages, t => this.say(t));
      }
      return image;
    } finally {
      await Promise.allSettled(running);
      for (const stop of this.sshStops || []) stop();
      if (this.sshListeners) await this.host.sh('rm -rf "$1"', [`/run/tnc-ssh/${this.bid}`]).catch(() => {});
      for (const sid of this.mounted) await this.engine.rootfs.remove(sid).catch(() => {});
    }
  }

  // The earlier stages a stage reads from: its FROM, COPY --from and RUN --mount from=.
  _stageDeps(s, stages, globalArgs) {
    const env = { ...this.autoArgs, ...globalArgs };
    const refs = [expand(s.baseRaw, env)];
    for (const ins of s.instructions) {
      if ((ins.cmd === 'COPY' || ins.cmd === 'ADD') && ins.flags.from) refs.push(expand(ins.flags.from, env));
      if (ins.cmd === 'RUN') for (const m of ins.mounts || []) {
        const from = /(?:^|,)from=([^,]+)/.exec(m);
        if (from) refs.push(expand(from[1], env));
      }
    }
    return [...new Set(refs.map(r => this._stageRef(stages, r, s.index)).filter(Boolean))];
  }

  // A stage another one reads from, once it is built.
  async _builtStage(stages, ref, before) {
    const dep = this._stageRef(stages, ref, before);
    if (dep && !dep.state) await dep.ready;
    return dep;
  }

  _stageRef(stages, ref, before) {
    if (/^\d+$/.test(ref)) return stages[Number(ref)];
    return stages.find(s => s.name && s.name === ref.toLowerCase() && s.index < before) || null;
  }

  /* ── stages ──────────────────────────────────────────────────────────── */

  // A local image for ref built for arch, pulled when missing (or with --pull).
  async _image(ref, arch) {
    let img = this.pull ? null : this.engine.findImage(ref);
    if (img && img.architecture && arch && img.architecture !== arch) img = null;
    if (!img) {
      this.say(`Pulling ${ref}${arch !== this.buildPlatform.arch ? ` (linux/${arch})` : ''}`);
      img = await this.engine.pull(ref, () => {}, { platform: { os: 'linux', arch } });
    }
    return img;
  }

  async _baseState(stage, stages, globalArgs) {
    const ref = expand(stage.baseRaw, { ...this.autoArgs, ...globalArgs });
    const prior = await this._builtStage(stages, ref, stage.index);
    if (prior) return { ...JSON.parse(JSON.stringify(prior.state)), arch: prior.platform.arch };
    if (ref === 'scratch') {
      return { layers: [], diffIds: [], config: { Env: ['PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin'] }, history: [], baseId: 'scratch', arch: stage.platform.arch };
    }
    const img = await this._image(ref, stage.platform.arch);
    return {
      arch: img.architecture || stage.platform.arch,
      layers: (img.layers || []).map(l => ({ ...l })),
      diffIds: [...(img.config?.rootfs?.diff_ids || [])],
      config: JSON.parse(JSON.stringify(img.config?.config || {})),
      history: [...(img.config?.history || [])],
      baseId: img.id,
    };
  }

  async _buildStage(stage, stages, globalArgs) {
    this.say(`Step ${++this.step}/${this.total} : ${stage.from.original}`);
    const st = await this._baseState(stage, stages, globalArgs);
    st.stage = stage.index;
    st.args = {};
    st.cmdSet = false;
    this.say(` ---> ${short(st.baseId === 'scratch' ? sha256('scratch') : st.baseId)}`);

    for (const ins of stage.instructions) {
      this.say(`Step ${++this.step}/${this.total} : ${ins.original}`);
      await this._instruction(st, ins, stages, stage);
    }
    return st;
  }

  _env(st) {
    const env = { ...st.args };
    for (const kv of st.config.Env || []) {
      const i = kv.indexOf('=');
      env[kv.slice(0, i)] = kv.slice(i + 1);
    }
    return env;
  }

  _setEnv(st, key, value) {
    const env = (st.config.Env || []).filter(kv => kv.split('=')[0] !== key);
    env.push(`${key}=${value}`);
    st.config.Env = env;
  }

  _shellForm(st, args) {
    return [...(st.config.Shell || DEFAULT_SHELL), args];
  }

  _chainKey(st) {
    return sha256(JSON.stringify(st.diffIds));
  }

  _stepId(st) {
    return short(sha256(JSON.stringify([st.diffIds, st.config])));
  }

  async _instruction(st, ins, stages, stage) {
    const env = this._env(st);
    const x = s => expand(s, env);
    switch (ins.cmd) {
      case 'ENV':
        for (const [k, v] of parseKeyValues(ins.args, 'ENV')) this._setEnv(st, k, expand(v, this._env(st)));
        return this._meta(st, ins);
      case 'ARG':
        for (const [k, def] of parseKeyValues(ins.args, 'ARG')) {
          if (k in this.buildArgs) { st.args[k] = this.buildArgs[k]; this.usedArgs.add(k); }
          else st.args[k] = def !== undefined ? x(def) : (this.globalArgs[k] ?? this.autoArgs[k] ?? '');
        }
        return this._meta(st, ins);
      case 'LABEL':
        st.config.Labels = { ...(st.config.Labels || {}) };
        for (const [k, v] of parseKeyValues(ins.args, 'LABEL')) st.config.Labels[x(k)] = x(v);
        return this._meta(st, ins);
      case 'MAINTAINER':
        st.author = ins.args;
        return this._meta(st, ins);
      case 'EXPOSE':
        st.config.ExposedPorts = { ...(st.config.ExposedPorts || {}) };
        for (const p of splitWords(x(ins.args))) st.config.ExposedPorts[p.includes('/') ? p : `${p}/tcp`] = {};
        return this._meta(st, ins);
      case 'VOLUME':
        st.config.Volumes = { ...(st.config.Volumes || {}) };
        for (const v of (ins.json || splitWords(ins.args)).map(x)) st.config.Volumes[v] = {};
        return this._meta(st, ins);
      case 'USER':
        st.config.User = x(ins.args);
        return this._meta(st, ins);
      case 'STOPSIGNAL':
        st.config.StopSignal = x(ins.args);
        return this._meta(st, ins);
      case 'SHELL':
        if (!ins.json) throw buildError(`line ${ins.line}: SHELL requires the arguments to be in JSON form`);
        st.config.Shell = ins.json;
        return this._meta(st, ins);
      case 'CMD':
        st.config.Cmd = ins.json || this._shellForm(st, ins.args);
        st.cmdSet = true;
        return this._meta(st, ins);
      case 'ENTRYPOINT':
        st.config.Entrypoint = ins.json || this._shellForm(st, ins.args);
        if (!st.cmdSet) st.config.Cmd = null;   // an inherited CMD is reset by a new ENTRYPOINT
        return this._meta(st, ins);
      case 'HEALTHCHECK':
        st.config.Healthcheck = this._healthcheck(ins);
        return this._meta(st, ins);
      case 'ONBUILD':
        st.config.OnBuild = [...(st.config.OnBuild || []), ins.args];
        this.say(' ---> ONBUILD triggers are stored but not executed by dock yet');
        return this._meta(st, ins);
      case 'WORKDIR': {
        const dir = path.posix.resolve(st.config.WorkingDir || '/', x(ins.args));
        st.config.WorkingDir = dir;
        return this._fsStep(st, ins, `WORKDIR ${dir}`, async () => {});
      }
      case 'RUN':
        return this._run(st, ins, env, stages, stage);
      case 'COPY':
      case 'ADD':
        return this._copy(st, ins, env, stages, stage);
      default:
        throw buildError(`line ${ins.line}: unknown instruction: ${ins.cmd}`);
    }
  }

  _healthcheck(ins) {
    const rest = ins.args.trim();
    if (/^NONE$/i.test(rest)) return { Test: ['NONE'] };
    const m = /^CMD\s+(.*)$/is.exec(rest);
    if (!m) throw buildError(`line ${ins.line}: HEALTHCHECK must be NONE or CMD ...`);
    let test;
    try { const j = JSON.parse(m[1]); test = Array.isArray(j) ? ['CMD', ...j] : null; } catch (_) {}
    const hc = { Test: test || ['CMD-SHELL', m[1]] };
    const f = ins.flags;
    if (f.interval) hc.Interval = parseDuration(f.interval);
    if (f.timeout) hc.Timeout = parseDuration(f.timeout);
    if (f['start-period']) hc.StartPeriod = parseDuration(f['start-period']);
    if (f['start-interval']) hc.StartInterval = parseDuration(f['start-interval']);
    if (f.retries) hc.Retries = parseInt(f.retries, 10);
    return hc;
  }

  _meta(st, ins) {
    st.history.push({ created: new Date().toISOString(), created_by: `/bin/sh -c #(nop) ${ins.original}`, empty_layer: true });
    this.say(` ---> ${this._stepId(st)}`);
  }

  /* ── filesystem steps ────────────────────────────────────────────────── */

  // Runs fn(merged, sid) on a fresh overlay and commits the change as a layer.
  async _fsStep(st, ins, cacheText, fn, { cacheable = true, createdBy } = {}) {
    const key = sha256(`${this._chainKey(st)}\n${cacheText}`);
    let hit = cacheable && !this.noCache ? this.store.getBuildCache(key) : null;
    if (hit && hit.digest !== '' && !fs.existsSync(this._blobPath(hit.digest))) hit = null;
    if (!hit && cacheable && !this.noCache && this.imported.has(key)) {
      const imp = this.imported.get(key);
      try {
        await imp.fetch();
        hit = imp.entry;
        this.store.putBuildCache(key, hit);
      } catch (err) { this.say(`[Warning] cached layer for this step could not be fetched: ${err.message}`); }
    }
    if (hit) {
      this.say(' ---> Using cache');
      this._addLayer(st, hit, createdBy || ins.original);
      this.records.push({ key, layer: hit, stage: st.stage });
      this.say(` ---> ${this._stepId(st)}`);
      return;
    }

    const sid = `build-${this.bid}-${++this.seq}`;
    const merged = await this.engine.rootfs.prepare(sid, { layers: st.layers }, st.config.WorkingDir || '/', { userns: this.userns });
    this.mounted.add(sid);
    try {
      await fn(merged, sid);
      const layer = await this._commit(sid);
      this.store.putBuildCache(key, layer);
      this._addLayer(st, layer, createdBy || ins.original);
      if (cacheable) this.records.push({ key, layer, stage: st.stage });
    } finally {
      await this.engine.rootfs.remove(sid).catch(() => {});
      this.mounted.delete(sid);
    }
    this.say(` ---> ${this._stepId(st)}`);
  }

  _blobPath(digest) {
    return path.join(this.engine.paths.blobs, digest.replace(/^sha256:/, ''));
  }

  async _commit(sid) {
    const tmp = path.join(this.engine.paths.blobs, `build-${sid}.tmp`);
    const { shim } = this.host.binaries();
    const upper = `${this.engine.rootfs.root}/containers/${sid}/upper`;
    const r = await this.host.sh(this.userns ? `REMAP="${this.userns.uid} ${this.userns.gid} ${this.userns.size}"\n${COMMIT}` : COMMIT,
      [upper, this.host.guestPath(tmp), shim, this.host.kind === 'vm' ? 1 : 0]);
    const line = r.stdout.trim().split('\n').pop();
    if (line === 'EMPTY') return { digest: '', diffId: '', size: 0 };
    const [d, i, s] = line.split(' ');
    fs.renameSync(tmp, this._blobPath(d));
    return { digest: `sha256:${d}`, diffId: `sha256:${i}`, size: Number(s) };
  }

  _addLayer(st, layer, createdBy) {
    const entry = { created: new Date().toISOString(), created_by: createdBy };
    if (!layer.digest) {
      entry.empty_layer = true;
    } else {
      st.layers.push({ digest: layer.digest, size: layer.size, mediaType: LAYER_MEDIA });
      st.diffIds.push(layer.diffId);
    }
    st.history.push(entry);
  }

  // argv for a RUN, and what to feed its stdin (a heredoc script with a #! line).
  _runArgv(st, ins) {
    if (ins.json) return { argv: ins.json, stdin: null };
    if (ins.heredocs?.length) {
      const cmdPart = ins.args.replace(new RegExp(HEREDOC.source, 'g'), '').trim();
      if (!cmdPart && ins.heredocs.length === 1) {
        const script = ins.heredocs[0].content;
        const shebang = /^#!(.*)\n/.exec(script);
        if (shebang) return { argv: splitWords(shebang[1].trim()), stdin: script };
        return { argv: [...(st.config.Shell || DEFAULT_SHELL), script], stdin: null };
      }
      return { argv: this._shellForm(st, ins.heredocText), stdin: null };
    }
    return { argv: this._shellForm(st, ins.args), stdin: null };
  }

  // Resolves RUN --mount specs into OCI mounts; returns { mounts, cacheText, env, cleanup }.
  async _runMounts(st, ins, env, stages, stage, sid) {
    const specs = (ins.mounts || []).map(m => parseMount(expand(m, env), ins.line));
    const g = p => this.host.guestPath(p);
    const root = this.engine.rootfs.root;
    const mounts = [];
    const keyParts = [];
    const extraEnv = [];
    const cleanup = [];
    let sshCount = 0;
    for (const m of specs) {
      if (m.type === 'ssh') {
        const agents = require('./sshagent');
        const sess = this.ssh ? agents.session(this.ssh) : null;
        if (!sess || !sess.ids.has(m.id)) {
          if (m.required === 'true') throw buildError(`line ${ins.line}: the SSH agent "${m.id}" is required; pass it with: synz build --ssh ${m.id}`);
          continue;
        }
        const target = m.target || agents.DEFAULT_TARGET(sshCount);
        const sock = await this._sshSocket(sess, m.id);
        await this.host.sh('chown "$2" "$1" && chmod "$3" "$1"', [sock, this._owner(m.uid, m.gid), m.mode || '0600']);
        mounts.push({ destination: target, type: 'bind', source: sock, options: ['rbind', 'rw'] });
        if (sshCount++ === 0) extraEnv.push(`SSH_AUTH_SOCK=${target}`);
        keyParts.push(['ssh', m.id, target]);
      } else if (m.type === 'cache') {
        const id = m.id || m.target;
        // a remapped build keeps its own cache folders: their files belong to its range
        const dir = `${root}/cache-mounts/${sha256(id).slice(0, 32)}${this.userns ? `-${this.userns.uid}` : ''}`;
        const owner = this._owner(m.uid, m.gid);
        await this.host.sh('[ -d "$1" ] || { mkdir -p "$1"; chown "$2" "$1"; chmod "$3" "$1"; }', [dir, owner, m.mode || '0755']);
        mounts.push({ destination: m.target, type: 'bind', source: dir, options: ['rbind', 'rw'] });
        keyParts.push(['cache', m.target, id]);
      } else if (m.type === 'tmpfs') {
        mounts.push({ destination: m.target, type: 'tmpfs', source: 'tmpfs', options: ['nosuid', 'nodev', ...(m.size ? [`size=${m.size}`] : [])] });
        keyParts.push(['tmpfs', m.target]);
      } else if (m.type === 'secret') {
        const file = this.secretsDir && path.join(this.secretsDir, m.id);
        const have = file && fs.existsSync(file);
        if (!have) {
          if (m.required === 'true') throw buildError(`line ${ins.line}: secret ${m.id} is required; pass it with: synz build --secret id=${m.id},src=FILE`);
          continue;
        }
        if (m.env) extraEnv.push(`${m.env}=${fs.readFileSync(file, 'utf8')}`);
        if (m.target) {
          const dir = `/run/tnc-secrets/${sid}`;
          await this.host.sh('umask 077; mkdir -p "$1"; cat > "$1/$2"; chown "$3" "$1/$2"; chmod "$4" "$1/$2"',
            [dir, m.id, this._owner(m.uid, m.gid), m.mode || '0400'], { input: fs.readFileSync(file) });
          mounts.push({ destination: m.target, type: 'bind', source: `${dir}/${m.id}`, options: ['rbind', 'ro'] });
          cleanup.push(() => this.host.sh('rm -rf "$1"', [dir]));
        }
        keyParts.push(['secret', m.id, m.target || '', m.env || '']);
      } else if (m.type === 'bind') {
        const src = path.posix.normalize('/' + (m.source || '/')).replace(/\/+$/, '') || '/';
        const rw = m.rw === 'true' || m.readwrite === 'true';
        let source;
        if (m.from) {
          const ref = expand(m.from, env);
          const namedCtx = this._namedContext(ref);
          if (namedCtx) {
            const rel = src.replace(/^\//, '');
            if (rel.startsWith('..')) throw buildError(`line ${ins.line}: bind source outside the build context: ${m.source}`);
            keyParts.push(['bind', m.target, 'build-context', ref, hashPaths(namedCtx, matchContext(namedCtx, rel || '.'))]);
            source = g(path.join(namedCtx, rel));
          } else {
            const dep = await this._builtStage(stages, ref, stage.index);
            let layers;
            if (dep) { layers = dep.state.layers; keyParts.push(['bind', m.target, 'stage', dep.state.diffIds, src]); }
            else { const img = await this._image(ref, st.arch); layers = img.layers; keyParts.push(['bind', m.target, 'image', img.id, src]); }
            const bsid = `${sid}-bind-${mounts.length}`;
            const merged = await this.engine.rootfs.prepare(bsid, { layers }, '/', { userns: this.userns });
            this.mounted.add(bsid);
            cleanup.push(async () => { await this.engine.rootfs.remove(bsid).catch(() => {}); this.mounted.delete(bsid); });
            source = `${merged}${src === '/' ? '' : src}`;
          }
        } else {
          const rel = src.replace(/^\//, '');
          if (rel.startsWith('..')) throw buildError(`line ${ins.line}: bind source outside the build context: ${m.source}`);
          keyParts.push(['bind', m.target, 'context', hashPaths(this.contextDir, matchContext(this.contextDir, rel || '.'))]);
          source = g(path.join(this.contextDir, rel));
        }
        // a writable bind gets a throwaway copy: its writes never reach the source or the layer
        if (rw) {
          const tmp = `${root}/containers/${sid}/bind-rw-${mounts.length}`;
          await this.host.sh('mkdir -p "$2" && cp -a "$1/." "$2/" 2>/dev/null || cp -a "$1" "$2"', [source, tmp]);
          source = tmp;
        }
        mounts.push({ destination: m.target, type: 'bind', source, options: ['rbind', rw ? 'rw' : 'ro'] });
      }
    }
    return { mounts, cacheText: keyParts, env: extraEnv, cleanup };
  }

  // "uid:gid" as files of a step must be owned on the Linux side (moved into the remap range).
  _owner(uid = 0, gid = 0) {
    const r = this.userns;
    return r ? `${r.uid + Number(uid)}:${r.gid + Number(gid)}` : `${Number(uid)}:${Number(gid)}`;
  }

  // The Linux-side socket for one agent id of this build (one listener per id, for the whole build).
  async _sshSocket(sess, id) {
    this.sshListeners = this.sshListeners || new Map();
    if (!this.sshListeners.has(id)) {
      const dir = `/run/tnc-ssh/${this.bid}`;
      const sock = `${dir}/${sha256(id).slice(0, 16)}.sock`;
      this.sshListeners.set(id, (async () => {
        await this.host.sh('mkdir -p "$1" && chmod 0700 "$1"', [dir]);
        const l = require('./sshagent').startListener(this.host, sess, id, sock);
        this.sshStops = [...(this.sshStops || []), () => l.stop()];
        await l.ready;
        return sock;
      })());
    }
    return this.sshListeners.get(id);
  }

  async _run(st, ins, env, stages, stage) {
    const unknown = Object.keys(ins.flags).filter(f => !['network', 'mount', 'security'].includes(f));
    if (unknown.length) throw buildError(`line ${ins.line}: RUN --${unknown[0]} is not supported yet`);
    if (ins.flags.security && !['insecure', 'sandbox'].includes(ins.flags.security)) throw buildError(`line ${ins.line}: RUN --security must be insecure or sandbox`);
    const { argv, stdin } = this._runArgv(st, ins);
    const runEnv = Object.entries(env).map(([k, v]) => `${k}=${v}`);
    const network = ins.flags.network || this.networkMode;
    const privileged = ins.flags.security === 'insecure';
    const mountKey = (ins.mounts || []).length ? (ins.mounts || []).map(m => parseMount(expand(m, env), ins.line))
      .map(m => [m.type, m.target, m.id || '', m.source || '', m.from || '']) : [];
    const plain = !stdin && !mountKey.length && !privileged && st.arch === this.buildPlatform.arch;
    // plain RUN steps keep the key format older builds wrote, so their cache still hits
    const cacheText = plain
      ? JSON.stringify(['RUN', argv, runEnv.sort(), st.config.User || '', st.config.WorkingDir || '/'])
      : JSON.stringify(['RUN', argv, stdin, runEnv.sort(), st.config.User || '', st.config.WorkingDir || '/', mountKey, privileged, st.arch]);
    await this.engine.emulation.ensure(st.arch);

    await this._fsStep(st, ins, cacheText, async (merged, sid) => {
      this.say(` ---> Running in ${short(sha256(sid))}`);
      const extra = await this._runMounts(st, ins, env, stages, stage, sid);
      const userSpec = st.config.User || '';
      const user = userSpec && userSpec.split(':').some(p => !/^\d+$/.test(p))
        ? resolveUser(userSpec, await this.engine.rootfs.readFile(sid, '/etc/passwd'), await this.engine.rootfs.readFile(sid, '/etc/group'))
        : resolveUser(userSpec);

      const bundle = path.join(this.buildDir, sid);
      fs.mkdirSync(bundle, { recursive: true });
      const g = p => this.host.guestPath(p);
      const att = network === 'none' ? await this.engine.network.attachAll(sid, [{ name: 'none' }])
        : network === 'host' ? { nsPath: null, endpoints: { host: {} } }
        : await this.engine.network.attachAll(sid, [{ name: 'bridge' }]);
      try {
        fs.writeFileSync(path.join(bundle, 'hosts'), `127.0.0.1\tlocalhost\n::1\tlocalhost\n`);
        fs.writeFileSync(path.join(bundle, 'resolv.conf'), await this.engine._resolvConf());
        const spec = buildSpec({
          id: sid, rootfs: merged, args: argv, env: [...runEnv, ...extra.env, ...this._proxyEnv(env, att.endpoints)], cwd: st.config.WorkingDir || '/', user,
          hostname: short(sha256(sid)), nsPath: att.nsPath, hostConfig: privileged ? { Privileged: true } : {},
          cgroupParent: this.host.cgroupParent?.(), userns: this.userns,
          mounts: [
            { destination: '/etc/hosts', type: 'bind', source: g(path.join(bundle, 'hosts')), options: ['rbind', 'rw'] },
            { destination: '/etc/resolv.conf', type: 'bind', source: g(path.join(bundle, 'resolv.conf')), options: ['rbind', 'rw'] },
            ...extra.mounts,
          ],
        });
        fs.writeFileSync(path.join(bundle, 'config.json'), JSON.stringify(spec));
        const { crun } = this.host.binaries();
        const runArgv = [crun, `--cgroup-manager=${this.host.cgroupManager?.() || 'cgroupfs'}`, 'run', '--bundle', g(bundle), sid];
        // the step's output through FIFOs, which `echo … > /dev/stderr` can reopen (not the sockets the spawn gives)
        const proc = this.host.spawn(['/bin/sh', '-c', STEP_STDIO, 'sh', this.userns ? this._owner(0, 0) : '', ...runArgv]);
        if (stdin) proc.write(stdin);
        proc.end();
        const relay = d => { if (!this.quiet) this.out({ stream: d.toString('utf8') }); };
        proc.stdout.on('data', relay);
        proc.stderr.on('data', relay);
        const code = await proc.exited;
        this.say(` ---> Removed intermediate container ${short(sha256(sid))}`);
        if (code !== 0) {
          const err = buildError(`The command '${argv.join(' ')}' returned a non-zero code: ${code}`);
          err.code = code;
          throw err;
        }
      } finally {
        if (att.nsPath) await this.engine.network.detachAll(sid, att.endpoints);
        for (const fn of extra.cleanup) await fn().catch(() => {});
        // cache mounts and secrets are bind targets: drop the empty mount points they leave in the layer
        await this._dropMountTargets(sid, extra.mounts);
      }
    }, { createdBy: ins.heredocs?.length ? `RUN ${ins.original.replace(/^RUN\s+/i, '')}` : `${argv.join(' ')}` });
  }

  // Removes mount points crun created for RUN --mount targets, if they are still empty.
  async _dropMountTargets(sid, mounts) {
    if (!mounts.length) return;
    const upper = `${this.engine.rootfs.root}/containers/${sid}/upper`;
    await this.host.sh('u="$1"; shift; for t; do p="$u$t"; while [ "$p" != "$u" ]; do if [ -d "$p" ] && [ ! -L "$p" ]; then rmdir "$p" 2>/dev/null || break; elif [ -f "$p" ] && [ ! -s "$p" ]; then rm -f "$p"; else break; fi; p=$(dirname "$p"); done; done; true',
      [upper, ...mounts.map(m => m.destination)]).catch(() => {});
  }

  async _copy(st, ins, env, stages, stage) {
    const x = s => expand(s, env);
    let words;
    if (ins.heredocs?.length && !ins.flags.from) {
      // each <<NAME becomes a file NAME in the context with the heredoc's text
      const dir = `.tnc-heredoc-${stage.index}-${ins.line}`;
      fs.mkdirSync(path.join(this.contextDir, dir), { recursive: true });
      const byName = new Map(ins.heredocs.map(h => [h.name, h]));
      words = splitWords(ins.args).map(w => {
        const m = /^<<-?["']?([A-Za-z_][A-Za-z0-9_]*)["']?$/.exec(w);
        if (!m || !byName.has(m[1])) return x(w);
        const h = byName.get(m[1]);
        fs.writeFileSync(path.join(this.contextDir, dir, h.name), h.expand ? expand(h.content, env) : h.content);
        return `${dir}/${h.name}`;
      });
    } else {
      words = (ins.json || splitWords(ins.args)).map(x);
    }
    if (words.length < 2) throw buildError(`line ${ins.line}: ${ins.cmd} requires at least two arguments`);
    let dest = words.pop();
    const forceDir = dest.endsWith('/') || words.length > 1;
    dest = path.posix.resolve(st.config.WorkingDir || '/', dest);
    let sources = words;

    let base;
    let inputsHash;
    let fromSid = null;
    let fromNamed = false;
    if (ins.flags.from) {
      const ref = x(ins.flags.from);
      const namedCtx = this._namedContext(ref);
      if (namedCtx) {
        fromNamed = true;
        sources = sources.map(s => path.posix.normalize(s.replace(/^\/+/, '')));
        const matched = sources.flatMap(s => matchContext(namedCtx, s));
        inputsHash = sha256(ref + ':' + hashPaths(namedCtx, matched));
        base = this.host.guestPath(namedCtx);
      } else {
        const dep = await this._builtStage(stages, ref, stage.index);
        let layers;
        if (dep) {
          layers = dep.state.layers;
          inputsHash = sha256(JSON.stringify(dep.state.diffIds) + JSON.stringify(sources));
        } else {
          const img = await this._image(ref, st.arch);
          layers = img.layers;
          inputsHash = sha256(img.id + JSON.stringify(sources));
        }
        fromSid = `build-${this.bid}-from-${++this.seq}`;
        base = await this.engine.rootfs.prepare(fromSid, { layers }, '/', { userns: this.userns });
        this.mounted.add(fromSid);
        sources = sources.map(s => s.replace(/^\/+/, ''));
      }
    } else {
      // ADD with URLs: download into the context, then treat as plain files.
      if (ins.cmd === 'ADD') {
        sources = await Promise.all(sources.map(s => (/^https?:\/\//.test(s) ? this._download(s) : s)));
      }
      for (const s of sources) {
        const norm = path.posix.normalize(s.replace(/^\/+/, ''));
        if (norm.startsWith('..')) throw buildError(`line ${ins.line}: forbidden path outside the build context: ${s}`);
      }
      sources = sources.map(s => path.posix.normalize(s.replace(/^\/+/, '')));
      const matched = sources.flatMap(s => matchContext(this.contextDir, s));
      inputsHash = hashPaths(this.contextDir, matched);
      base = this.host.guestPath(this.contextDir);
    }

    const extract = ins.cmd === 'ADD' && !ins.flags.from;
    const cacheText = JSON.stringify([ins.cmd, ins.flags, sources, dest, inputsHash]);
    try {
      await this._fsStep(st, ins, cacheText, async (merged, sid) => {
        let owner = (ins.flags.from && !fromNamed) ? '' : this._owner(0, 0);
        if (ins.flags.chown) {
          const u = resolveUser(x(ins.flags.chown),
            await this.engine.rootfs.readFile(sid, '/etc/passwd'), await this.engine.rootfs.readFile(sid, '/etc/group'));
          owner = this._owner(u.uid, u.gid);
        }
        const tmp = `${this.engine.rootfs.root}/containers/${sid}/copy`;
        await this.host.sh(COPY, [base, tmp, merged, dest, forceDir ? 1 : 0, owner, ins.flags.chmod || '', extract ? 1 : 0,
                                  this.host.kind === 'vm' ? 1 : 0, ...sources]);
      });
    } finally {
      if (fromSid) {
        await this.engine.rootfs.remove(fromSid).catch(() => {});
        this.mounted.delete(fromSid);
      }
    }
  }

  async _download(url) {
    const res = await fetch(url);
    if (!res.ok) throw buildError(`failed to download ${url}: HTTP ${res.status}`);
    const name = path.posix.basename(new URL(url).pathname) || 'download';
    const rel = `.dock-add-${sha256(url).slice(0, 12)}/${name}`;
    fs.mkdirSync(path.join(this.contextDir, path.dirname(rel)), { recursive: true });
    fs.writeFileSync(path.join(this.contextDir, rel), Buffer.from(await res.arrayBuffer()));
    return rel;
  }

  /* ── final image ─────────────────────────────────────────────────────── */

  _finish(st, platform, targetStages = new Set([st.stage])) {
    const inline = this.cacheTo.some(c => c.type === 'inline')
      ? require('./cache').selectEntries(this.records, 'min', targetStages) : null;
    const config = {
      architecture: platform?.arch || st.arch || GO_ARCH[process.arch] || process.arch,
      ...(platform?.variant ? { variant: platform.variant } : {}),
      os: 'linux',
      created: new Date().toISOString(),
      ...(st.author ? { author: st.author } : {}),
      config: { ...st.config, Labels: { ...(st.config.Labels || {}), ...this.labels } },
      rootfs: { type: 'layers', diff_ids: st.diffIds },
      history: st.history,
      ...(inline ? { [require('./cache').INLINE_KEY]: inline } : {}),
    };
    const raw = JSON.stringify(config);
    const id = `sha256:${sha256(raw)}`;
    fs.writeFileSync(this._blobPath(id), raw);
    return {
      id,
      repoTags: [],
      repoDigests: [],
      digest: null,
      size: st.layers.reduce((a, l) => a + l.size, 0),
      layers: st.layers,
      config,
      architecture: config.architecture,
      os: 'linux',
      createdAt: Date.now(),
    };
  }
}

// Normalizes "-t name[:tag]" values to the stored familiar form.
function normalizeTag(t) {
  return parseReference(t).familiar;
}

module.exports = { Builder, normalizeTag, matchContext, hashPaths, parseMount, COMMIT };
