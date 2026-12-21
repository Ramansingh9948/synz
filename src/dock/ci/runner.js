/*
  src/dock/ci/runner.js — Runs a workflow on dock: every job (and every matrix
  leg) in its own fresh container, on this machine.

    jobs run in waves along `needs:`; jobs of a wave and the legs of a matrix
    run in parallel (strategy.max-parallel, default 4)
    a leg: copy of the project → /work, a container for runs-on/container/
      setup-* (linux/amd64 or linux/arm64 as asked; dock emulates the other
      CPU), `services:` started in the job container's network namespace so
      they answer on localhost (and by their name), then each step as an exec
    steps: run (bash -eo pipefail when the image has bash, else sh -e),
      GITHUB_ENV / GITHUB_PATH / GITHUB_OUTPUT / GITHUB_STATE files, workflow
      commands (::set-output::, ::add-mask:: …), if:, continue-on-error,
      timeout-minutes, working-directory
    uses: JavaScript actions (with pre and post), composite actions and
      container actions (an image or the action's own build file), from
      owner/repo@ref, ./path or docker:// (see actions.js); actions/checkout
      and setup-* are covered by the workspace and the image, actions/cache is
      not needed, upload-artifact / download-artifact keep files on this machine
    fail-fast (default on) cancels the other legs of a failed matrix
    macOS and Windows jobs are skipped: they need such a machine

  Everything it creates is labelled tnc.ci.run=<id> and removed at the end
  (keep: true leaves it for debugging).
*/

'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { execFileSync, spawnSync } = require('child_process');

const { DockApi, demuxer, qs } = require('../cli/api');
const { pullImage } = require('../cli/commands');
const { dockPaths } = require('../paths');
const W = require('./workflow');
const A = require('./actions');
const { packContext } = require('../cli/context');
const { BUILD_FILE, BUILD_FILE_PARAM } = require('../api/wire');

const WORK = '/work';
const FILES = '/__tnc_files';    // GITHUB_ENV, GITHUB_OUTPUT … inside the job container (a folder on this machine)
const FILE_COMMANDS = ['env', 'path', 'output', 'state', 'summary'];
const sleep = ms => new Promise(r => setTimeout(r, ms));
const short = s => String(s).replace(/[^a-zA-Z0-9_.-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40) || 'x';

/* ── project copy ───────────────────────────────────────────────────────── */

// Tracked and untracked-but-not-ignored files (git), else everything but node_modules; .git is cloned too.
function copyProject(src, dest) {
  fs.mkdirSync(dest, { recursive: true });
  let files = null;
  try {
    files = execFileSync('git', ['-C', src, 'ls-files', '-z', '-co', '--exclude-standard'], { maxBuffer: 1 << 28, stdio: ['ignore', 'pipe', 'ignore'] })
      .toString('utf8').split('\0').filter(Boolean);
  } catch (_) {}
  const copyOne = rel => {
    const from = path.join(src, rel), to = path.join(dest, rel);
    let st;
    try { st = fs.lstatSync(from); } catch (_) { return; }          // deleted but still tracked
    fs.mkdirSync(path.dirname(to), { recursive: true });
    if (st.isSymbolicLink()) { try { fs.symlinkSync(fs.readlinkSync(from), to); } catch (_) {} return; }
    if (st.isFile()) fs.copyFileSync(from, to, fs.constants.COPYFILE_FICLONE);
  };
  if (files) {
    files.forEach(copyOne);
    if (fs.existsSync(path.join(src, '.git'))) {
      const cp = process.platform === 'darwin' ? spawnSync('cp', ['-cR', path.join(src, '.git'), path.join(dest, '.git')]) : null;
      if (!cp || cp.status !== 0) fs.cpSync(path.join(src, '.git'), path.join(dest, '.git'), { recursive: true });
    }
  } else {
    fs.cpSync(src, dest, { recursive: true, filter: p => !/[\\/](node_modules|\.git)$/.test(p) });
  }
}

function gitInfo(dir) {
  const g = args => { try { return execFileSync('git', ['-C', dir, ...args], { stdio: ['ignore', 'pipe', 'ignore'] }).toString().trim(); } catch (_) { return ''; } };
  const branch = g(['rev-parse', '--abbrev-ref', 'HEAD']) || 'main';
  const remote = g(['remote', 'get-url', 'origin']);
  const repo = (/[:/]([^/:]+\/[^/]+?)(\.git)?$/.exec(remote) || [])[1] || path.basename(dir);
  return { branch, sha: g(['rev-parse', 'HEAD']) || '0'.repeat(40), repository: repo };
}

/* ── GITHUB_ENV style files ─────────────────────────────────────────────── */

// "K=V" lines and "K<<EOF … EOF" blocks
function parseKeyFile(text) {
  const out = {};
  const lines = String(text || '').split('\n');
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (!line.trim()) continue;
    const heredoc = /^([^=<\s]+)<<(.+)$/.exec(line);
    if (heredoc) {
      const end = heredoc[2].trim();
      const body = [];
      while (++i < lines.length && lines[i] !== end) body.push(lines[i]);
      out[heredoc[1]] = body.join('\n');
      continue;
    }
    const eq = line.indexOf('=');
    if (eq > 0) out[line.slice(0, eq)] = line.slice(eq + 1);
  }
  return out;
}

/* ── the run ────────────────────────────────────────────────────────────── */

class CiRun {
  /*
    opts: { projectDir, workflowText, workflowFile, onLog(event), api, maxParallel,
            inPlace, keep, secrets, event, onlyJobs }
    onLog events: { type: 'run'|'job'|'leg'|'step'|'out'|'note'|'done', job, leg, step, stream, text, status, … }
  */
  constructor(opts) {
    this.opts = opts;
    this.api = opts.api || new DockApi();
    this.id = crypto.randomBytes(4).toString('hex');
    this.log = ev => { try { opts.onLog?.(ev); } catch (_) {} };
    this.dir = path.join(dockPaths().home, 'ci', this.id);
    this.created = [];      // container ids to remove at the end
    this.arch = { arm64: 'arm64', x64: 'amd64' }[process.arch] || 'amd64';
    this.artifactsDir = path.join(dockPaths().home, 'ci', 'artifacts', this.id);
    this.masks = new Set();
    this.fetches = new Map();   // owner/repo@ref → download
    this.nodes = new Map();     // arch → node for JavaScript actions
    this.builds = new Map();    // container actions built in this run
  }

  async run() {
    const wf = W.parseWorkflow(this.opts.workflowText);
    this.wf = wf;
    await this.api.ensureRunning({ quiet: true });
    const info = gitInfo(this.opts.projectDir);
    this.github = {
      workflow: wf.name, ref: `refs/heads/${info.branch}`, ref_name: info.branch, sha: info.sha, repository: info.repository,
      event_name: this.opts.event || 'workflow_dispatch', workspace: WORK, actor: os.userInfo().username, run_id: this.id,
      run_number: 1, run_attempt: 1, job: '', repository_owner: info.repository.split('/')[0],
      server_url: 'https://github.com', api_url: 'https://api.github.com', graphql_url: 'https://api.github.com/graphql',
    };
    const secrets = { GITHUB_TOKEN: '', ...(this.opts.secrets || {}) };
    this.github.token = secrets.GITHUB_TOKEN;
    for (const v of Object.values(secrets)) if (v) this.masks.add(String(v));
    this.baseVars = { github: this.github, secrets, inputs: {}, vars: {} };
    const started = Date.now();
    this.log({ type: 'run', text: wf.name, id: this.id, jobs: Object.keys(wf.jobs) });

    const only = this.opts.onlyJobs?.length ? new Set(this.opts.onlyJobs) : null;
    const results = {};
    const remaining = new Set(Object.keys(wf.jobs).filter(id => !only || only.has(id)));
    try {
      while (remaining.size) {
        const wave = [...remaining].filter(id => wf.jobs[id].needs.every(n => results[n] || (only && !only.has(n))));
        if (!wave.length) throw new Error('jobs wait on each other');
        wave.forEach(id => remaining.delete(id));
        await Promise.all(wave.map(async id => { results[id] = await this.runJob(wf.jobs[id], results); }));
      }
    } finally {
      await this.cleanup();
    }
    const jobs = Object.values(results);
    const passed = jobs.every(j => ['success', 'skipped'].includes(j.status));
    const summary = { id: this.id, name: wf.name, passed, durationMs: Date.now() - started, jobs };
    if (fs.existsSync(this.artifactsDir)) { summary.artifacts = this.artifactsDir; this.log({ type: 'note', text: `artifacts: ${this.artifactsDir}` }); }
    this.log({ type: 'done', status: passed ? 'success' : 'failure', summary });
    return summary;
  }

  async runJob(job, results) {
    const needs = Object.fromEntries(job.needs.map(n => [n, { result: results[n]?.status || 'skipped', outputs: {} }]));
    const depsOk = job.needs.every(n => results[n]?.status === 'success' || (this.opts.onlyJobs?.length && !results[n]));
    const vars = { ...this.baseVars, env: this.wf.env, needs, matrix: {}, steps: {}, job: {}, runner: {} };
    const base = { id: job.id, name: job.name, legs: [] };
    let run;
    try { run = W.condition(job.if, { vars, status: depsOk ? 'success' : 'failure' }); } catch (err) {
      this.log({ type: 'note', job: job.id, text: `if: ${err.message}` });
      return { ...base, status: 'failure' };
    }
    if (!run) { this.log({ type: 'job', job: job.id, name: job.name, status: 'skipped' }); return { ...base, status: 'skipped' }; }
    if (job.reusable) {
      this.log({ type: 'note', job: job.id, text: `reusable workflow ${job.reusable} is not run locally` });
      return { ...base, status: 'skipped' };
    }

    let matrix;
    try { matrix = W.expandMatrix(W.interpolateDeep(job.strategy.matrix, { vars })); } catch (err) {
      this.log({ type: 'note', job: job.id, text: `matrix: ${err.message}` });
      return { ...base, status: 'failure' };
    }
    const failFast = job.strategy['fail-fast'] !== false;
    const limit = Math.max(1, Number(job.strategy['max-parallel']) || this.opts.maxParallel || 4);
    this.log({ type: 'job', job: job.id, name: job.name, status: 'running', legs: matrix.length });

    const legs = matrix.map((m, n) => ({ n, matrix: m, label: Object.values(m).map(v => (typeof v === 'object' ? JSON.stringify(v) : String(v))).join(', '), cancelled: false }));
    const out = [];
    let next = 0;
    const worker = async () => {
      while (next < legs.length) {
        const leg = legs[next++];
        if (leg.cancelled) { out[leg.n] = { label: leg.label, matrix: leg.matrix, status: 'cancelled', steps: [] }; continue; }
        const r = await this.runLeg(job, leg, vars);
        out[leg.n] = r;
        if (r.status === 'failure' && failFast && !job.continueOnError) legs.forEach(l => { if (l !== leg) this.cancelLeg(l); });
      }
    };
    await Promise.all(Array.from({ length: Math.min(limit, legs.length) }, worker));
    const statuses = out.map(l => l.status);
    const status = statuses.includes('failure') ? (job.continueOnError ? 'success' : 'failure')
      : statuses.includes('cancelled') ? 'cancelled'
      : statuses.every(s => s === 'skipped') ? 'skipped' : 'success';
    this.log({ type: 'job', job: job.id, name: job.name, status });
    return { ...base, status, legs: out };
  }

  cancelLeg(leg) {
    leg.cancelled = true;
    if (leg.socket) leg.socket.destroy();
  }

  async runLeg(job, leg, jobVars) {
    const started = Date.now();
    const tag = { job: job.id, leg: leg.label };
    const vars = { ...jobVars, matrix: leg.matrix, steps: {}, job: { status: 'success' } };
    const ctx = () => ({ vars, status: leg.status });
    leg.status = 'success';
    let legName = job.name;
    try { legName = String(W.interpolate(job.name, ctx())); } catch (_) {}
    const result = { name: legName, label: leg.label, matrix: leg.matrix, status: 'success', steps: [] };
    const finish = status => { result.status = status; result.durationMs = Date.now() - started; this.log({ type: 'leg', ...tag, status, durationMs: result.durationMs }); return result; };

    let runner;
    try {
      runner = W.runnerFor(W.interpolateDeep(job.runsOn, ctx()), W.interpolate(job.platform, ctx()));
    } catch (err) { this.log({ type: 'note', ...tag, text: err.message }); return finish('failure'); }
    if (runner.os !== 'linux') {
      this.log({ type: 'note', ...tag, text: `runs-on ${runner.label}: ${runner.os} jobs need a ${runner.os} machine, skipped here` });
      return finish('skipped');
    }
    const arch = runner.arch || this.arch;
    vars.runner = { os: 'Linux', arch: arch === 'arm64' ? 'ARM64' : 'X64', temp: '/tmp', name: `tnc-${this.id}` };

    // image: container > setup-* action > default
    let image;
    try {
      const container = W.interpolateDeep(job.container, ctx());
      const setup = job.steps.find(s => s.uses && W.imageFromSetup({ uses: s.uses, with: W.interpolateDeep(s.with, ctx()) }));
      image = container?.image || (setup && W.imageFromSetup({ uses: setup.uses, with: W.interpolateDeep(setup.with, ctx()) })) || W.DEFAULT_IMAGE;
      result.container = container;
    } catch (err) { this.log({ type: 'note', ...tag, text: err.message }); return finish('failure'); }
    result.image = image;
    result.platform = `linux/${arch}`;
    this.log({ type: 'leg', ...tag, status: 'running', image, platform: result.platform });

    const base = `tnc-ci-${this.id}-${short(job.id)}-${leg.n}`;
    let work = this.opts.projectDir;
    try {
      if (!this.opts.inPlace) {
        work = path.join(this.dir, `${short(job.id)}-${leg.n}`);
        copyProject(this.opts.projectDir, work);
      }
      const services = W.interpolateDeep(job.services || {}, ctx()) || {};
      const svcNames = Object.keys(services);
      const containerEnv = Object.entries(result.container?.env || {}).map(([k, v]) => `${k}=${v}`);
      const imageId = await this.resolveImage(image, arch, tag);
      const files = path.join(this.dir, 'files', base);
      fs.mkdirSync(files, { recursive: true });
      fs.mkdirSync(A.cacheDir(dockPaths().home), { recursive: true });
      const id = await this.createStart(base, {
        Image: imageId,
        Entrypoint: ['tail', '-f', '/dev/null'],
        Cmd: [],
        WorkingDir: WORK,
        Env: containerEnv,
        Labels: { 'tnc.ci.run': this.id, 'tnc.ci.job': job.id },
        HostConfig: { Binds: [`${work}:${WORK}`, `${files}:${FILES}`, `${A.cacheDir(dockPaths().home)}:${A.MOUNT}:ro`], ExtraHosts: svcNames.map(n => `${n}:127.0.0.1`) },
      }, '');
      leg.container = id;

      // services share the job's network namespace: localhost:<port> and <name>:<port> both reach them
      for (const name of svcNames) {
        const s = typeof services[name] === 'string' ? { image: services[name] } : services[name];
        if (!s?.image) continue;
        const o = W.parseServiceOptions(s.options);
        const env = Array.isArray(s.env) ? s.env : Object.entries(s.env || {}).map(([k, v]) => `${k}=${v}`);
        const svcImage = await this.resolveImage(s.image, this.arch, tag);
        await this.createStart(`${base}-${short(name)}`, {
          Image: svcImage,
          ...(o.Entrypoint ? { Entrypoint: o.Entrypoint } : {}),
          Env: [...env, ...o.Env],
          Labels: { 'tnc.ci.run': this.id, 'tnc.ci.service': name },
          ...(o.Healthcheck ? { Healthcheck: o.Healthcheck } : {}),
          HostConfig: { ...o.HostConfig, NetworkMode: `container:${id}` },
        }, '');
        this.log({ type: 'note', ...tag, text: `service ${name} (${s.image}) started` });
      }
      for (const name of svcNames) await this.waitHealthy(`${base}-${short(name)}`, name, tag);

      const L = { id, tag, job, leg, vars, work, files, arch, env: W.interpolateDeep({ ...this.wf.env, ...job.env }, ctx()), path: [], posts: [] };
      this.writeEvent(L);
      const top = { vars, env: {}, state: leg, results: result.steps, prefix: '', depth: 0 };
      await this.runSteps(L, job.steps, top);
      // post steps of the actions that ran, last first
      for (const post of L.posts.reverse()) await this.runPost(L, post, top);
      return finish(leg.cancelled && leg.status !== 'failure' ? 'cancelled' : leg.status);
    } catch (err) {
      this.log({ type: 'note', ...tag, text: err.message });
      return finish(leg.cancelled ? 'cancelled' : 'failure');
    } finally {
      if (!this.opts.keep && !this.opts.inPlace) fs.rmSync(work, { recursive: true, force: true });
    }
  }

  /* ── steps ────────────────────────────────────────────────────────────── */

  ctxOf(L, scope) {
    return { vars: scope.vars, status: scope.state.status, hashFiles: patterns => A.hashFiles(L.work, patterns) };
  }

  setStatus(L, scope, status) {
    scope.state.status = status;
    if (scope.state === L.leg) L.vars.job.status = status;
  }

  /*
    Runs the steps of a job (scope.state is the leg) or of a composite action
    (its own state). Returns the resulting status.
  */
  async runSteps(L, steps, scope) {
    for (const step of steps) {
      if (L.leg.cancelled) { this.setStatus(L, scope, 'cancelled'); break; }
      scope.vars.env = { ...L.env, ...scope.env };
      const c = this.ctxOf(L, scope);
      // a name you gave is evaluated; the default "Run …" shows the script as written, like the hosted runners
      const name = scope.prefix + (step.name ? String(W.interpolate(String(step.name), c)) : W.stepName(step));
      const sres = { name, status: 'skipped', exitCode: null, durationMs: 0 };
      if (scope.results) scope.results.push(sres);
      let go;
      try { go = W.condition(step.if, c); } catch (err) { this.log({ type: 'note', ...L.tag, text: `step "${name}" if: ${err.message}` }); go = false; }
      if (!go) { this.log({ type: 'step', ...L.tag, step: name, status: 'skipped' }); continue; }
      const t0 = Date.now();
      this.log({ type: 'step', ...L.tag, step: name, status: 'running' });
      let r;
      try {
        r = step.uses ? await this.runUses(L, step, scope, name) : await this.runScript(L, step, scope, name);
      } catch (err) {
        this.log({ type: 'note', ...L.tag, step: name, text: err.message });
        r = { code: 1, outputs: {} };
      }
      sres.status = r.code === 0 ? 'success' : L.leg.cancelled ? 'cancelled' : 'failure';
      sres.exitCode = r.code;
      sres.durationMs = Date.now() - t0;
      const ignored = sres.status === 'failure' && W.truthy(W.interpolate(step.continueOnError, c));
      if (step.id) scope.vars.steps[step.id] = { outputs: r.outputs || {}, outcome: sres.status, conclusion: ignored ? 'success' : sres.status };
      this.log({ type: 'step', ...L.tag, step: name, status: sres.status, exitCode: r.code, durationMs: sres.durationMs, ignored });
      if (sres.status === 'failure' && !ignored) this.setStatus(L, scope, 'failure');
      if (sres.status === 'cancelled') this.setStatus(L, scope, 'cancelled');
    }
    return scope.state.status;
  }

  async runPost(L, post, top) {
    const sres = { name: post.name, status: 'skipped', exitCode: null, durationMs: 0 };
    top.results.push(sres);
    let go;
    try { go = W.condition(post.if, this.ctxOf(L, top)); } catch (_) { go = false; }
    if (!go) { this.log({ type: 'step', ...L.tag, step: post.name, status: 'skipped' }); return; }
    const t0 = Date.now();
    this.log({ type: 'step', ...L.tag, step: post.name, status: 'running' });
    let r;
    try { r = await post.run(); } catch (err) { this.log({ type: 'note', ...L.tag, step: post.name, text: err.message }); r = { code: 1 }; }
    sres.status = r.code === 0 ? 'success' : 'failure';
    sres.exitCode = r.code;
    sres.durationMs = Date.now() - t0;
    this.log({ type: 'step', ...L.tag, step: post.name, status: sres.status, exitCode: r.code, durationMs: sres.durationMs });
    if (sres.status === 'failure') this.setStatus(L, top, 'failure');
  }

  // The variables every step sees. where: 'job' (the job container) or 'container' (a container action).
  stepEnv(L, scope, extra, where = 'job') {
    const ws = where === 'job' ? WORK : '/github/workspace';
    const fc = where === 'job' ? FILES : '/github/file_commands';
    const g = this.github;
    return {
      ...L.env, ...scope.env, ...extra,
      CI: 'true', SYNZ_CI: 'true', TNC_CI: 'true', GITHUB_ACTIONS: 'true',
      GITHUB_WORKSPACE: ws, GITHUB_REF: g.ref, GITHUB_REF_NAME: g.ref_name, GITHUB_REF_TYPE: 'branch', GITHUB_SHA: g.sha,
      GITHUB_REPOSITORY: g.repository, GITHUB_REPOSITORY_OWNER: g.repository_owner, GITHUB_EVENT_NAME: g.event_name,
      GITHUB_EVENT_PATH: `${fc}/event.json`, GITHUB_JOB: L.job.id, GITHUB_WORKFLOW: g.workflow, GITHUB_ACTOR: g.actor,
      GITHUB_RUN_ID: this.id, GITHUB_RUN_NUMBER: '1', GITHUB_RUN_ATTEMPT: '1',
      GITHUB_SERVER_URL: g.server_url, GITHUB_API_URL: g.api_url, GITHUB_GRAPHQL_URL: g.graphql_url,
      RUNNER_OS: 'Linux', RUNNER_ARCH: L.vars.runner.arch, RUNNER_NAME: L.vars.runner.name, RUNNER_ENVIRONMENT: 'self-hosted',
      RUNNER_TEMP: '/tmp', RUNNER_TOOL_CACHE: '/opt/hostedtoolcache',
      GITHUB_ENV: `${fc}/env`, GITHUB_PATH: `${fc}/path`, GITHUB_OUTPUT: `${fc}/output`, GITHUB_STATE: `${fc}/state`,
      GITHUB_STEP_SUMMARY: `${fc}/summary`,
    };
  }

  /* ── GITHUB_ENV / GITHUB_PATH / GITHUB_OUTPUT / GITHUB_STATE (a folder shared with the containers) ── */

  resetFiles(L) {
    for (const f of FILE_COMMANDS) {
      const p = path.join(L.files, f);
      fs.writeFileSync(p, '');
      fs.chmodSync(p, 0o666);    // the container may write as another user
    }
  }

  readFiles(L) {
    const read = f => { try { return fs.readFileSync(path.join(L.files, f), 'utf8'); } catch (_) { return ''; } };
    L.env = { ...L.env, ...parseKeyFile(read('env')) };
    L.path = [...read('path').split('\n').map(s => s.trim()).filter(Boolean).reverse(), ...L.path];
    return { outputs: parseKeyFile(read('output')), state: parseKeyFile(read('state')) };
  }

  writeEvent(L) {
    const g = this.github;
    const [owner, name] = g.repository.includes('/') ? g.repository.split('/') : [g.actor, g.repository];
    fs.writeFileSync(path.join(L.files, 'event.json'), JSON.stringify({
      ref: g.ref, after: g.sha, repository: { full_name: g.repository, name, owner: { login: owner } }, sender: { login: g.actor },
    }));
  }

  // ::set-output::, ::add-mask:: and friends. True when handled (the line is not printed as is).
  command(L, step, c, got) {
    switch (c.cmd) {
      case 'set-output': if (c.props.name) got.outputs[c.props.name] = c.value; return true;
      case 'save-state': if (c.props.name) got.state[c.props.name] = c.value; return true;
      case 'add-mask': if (c.value) this.masks.add(c.value); return true;
      case 'group': this.log({ type: 'out', ...L.tag, step, stream: 'stdout', text: `▸ ${this.mask(c.value)}` }); return true;
      case 'endgroup': case 'debug': case 'echo': case 'add-matcher': case 'remove-matcher': return true;
      case 'error': case 'warning': case 'notice': {
        const at = c.props.file ? ` (${c.props.file}${c.props.line ? `:${c.props.line}` : ''})` : '';
        this.log({ type: 'note', ...L.tag, step, text: this.mask(`${c.cmd}: ${c.value}${at}`) });
        return true;
      }
      default: return false;
    }
  }

  mask(text) {
    for (const m of this.masks) if (m && text.includes(m)) text = text.split(m).join('***');
    return text;
  }

  // Runs argv in the job container as one step (or step part); returns { code, outputs, state }.
  async execStep(L, argv, env, o) {
    this.resetFiles(L);
    const got = { outputs: {}, state: {} };
    if (L.path.length) argv = ['sh', '-c', 'PATH="$0:$PATH"; export PATH; exec "$@"', L.path.join(':'), ...argv];
    const code = await this.exec(L.id, argv, env, {
      tag: L.tag, step: o.step, workdir: o.workdir || WORK, leg: L.leg, timeoutMs: o.timeoutMs,
      onCommand: c => this.command(L, o.step, c, got),
    });
    const f = this.readFiles(L);
    return { code, outputs: { ...got.outputs, ...f.outputs }, state: { ...got.state, ...f.state } };
  }

  runScript(L, step, scope, name) {
    const c = this.ctxOf(L, scope);
    const script = String(W.interpolate(step.run || '', c));
    const env = this.stepEnv(L, scope, W.interpolateDeep(step.env, c) || {});
    const shell = step.shell || (scope.depth ? '' : L.job.defaults.shell);
    const wd = step.workingDirectory || (scope.depth ? '' : L.job.defaults['working-directory']);
    const timeout = Number(step.timeoutMinutes || L.job.timeoutMinutes) || 0;
    return this.execStep(L, shellArgv(shell, script), env, {
      step: name, workdir: wd ? path.posix.join(WORK, String(W.interpolate(wd, c))) : WORK, timeoutMs: timeout * 60000,
    });
  }

  /* ── actions ──────────────────────────────────────────────────────────── */

  async runUses(L, step, scope, name) {
    const c = this.ctxOf(L, scope);
    const given = W.interpolateDeep(step.with, c) || {};
    const built = this.builtin(L, step, given, name);
    if (built) return built;
    if (scope.depth >= 8) throw new Error('actions call each other more than 8 levels deep');

    const u = A.parseUses(step.uses);
    const stepEnv = W.interpolateDeep(step.env, c) || {};
    if (u.kind === 'docker') {
      // docker://image takes its args and entrypoint from with:
      const def = { runs: { image: step.uses, entrypoint: given.entrypoint, args: given.args ? A.splitArgs(String(given.args)) : [] } };
      return this.runContainerAction(L, scope, name, { def }, {}, stepEnv);
    }

    let hostDir, inDir, repository = '';
    if (u.kind === 'local') {
      hostDir = path.join(L.work, u.rel);
      inDir = path.posix.join(WORK, u.rel);
    } else {
      const got = await this.fetchAction(u, L, name);
      hostDir = path.join(got.dir, u.sub);
      inDir = path.posix.join(A.MOUNT, A.toPosix(got.rel), u.sub);
      repository = `${u.owner}/${u.repo}`;
    }
    const def = A.loadAction(hostDir);
    const using = String(def.runs.using).toLowerCase();
    const defCtx = { ...c, vars: { ...scope.vars, github: { ...scope.vars.github, action_path: inDir } } };
    const { inputs, env: inputEnv, missing } = A.actionInputs(def, given, v => W.interpolate(v, defCtx));
    if (missing.length) this.log({ type: 'note', ...L.tag, step: name, text: `required input not given: ${missing.join(', ')}` });
    const actionEnv = { GITHUB_ACTION_PATH: inDir, GITHUB_ACTION: step.id || `__${repository || u.rel || 'action'}`, GITHUB_ACTION_REPOSITORY: repository, GITHUB_ACTION_REF: u.ref || '' };

    if (/^node\d+$/.test(using)) return this.runNodeAction(L, scope, name, def, inDir, { ...stepEnv, ...inputEnv, ...actionEnv });
    if (using === 'composite') return this.runComposite(L, scope, name, def, inDir, inputs, { ...stepEnv, ...actionEnv });
    if (using === 'docker') return this.runContainerAction(L, scope, name, { def, hostDir }, inputs, { ...stepEnv, ...inputEnv, ...actionEnv });
    throw new Error(`${step.uses}: runs.using "${def.runs.using}" is not supported`);
  }

  // checkout and setup-* are covered by the workspace copy and the image; cache is not needed; artifacts stay on this machine.
  builtin(L, step, given, name) {
    const uses = String(step.uses).toLowerCase();
    const note = text => this.log({ type: 'note', ...L.tag, step: name, text });
    const ok = (outputs = {}) => ({ code: 0, outputs });
    if (uses.startsWith('actions/checkout@')) {
      if (given.repository && given.repository !== this.github.repository) note(`checkout of ${given.repository} is not done locally; the workspace is this project`);
      else note(`workspace ready in ${WORK}`);
      return ok();
    }
    if (/^actions\/setup-(node|python|go|java)@/.test(uses)) { note('provided by the job image'); return ok(); }
    if (/^actions\/cache(\/(restore|save))?@/.test(uses)) { note('cache: not needed locally'); return ok({ 'cache-hit': 'false' }); }
    if (uses.startsWith('actions/upload-artifact@')) {
      const art = String(given.name || 'artifact');
      if (!/^[^/\\:*?"<>|]+$/.test(art) || art === '.' || art === '..') { note(`invalid artifact name "${art}"`); return { code: 1, outputs: {} }; }
      const dest = path.join(this.artifactsDir, art);
      const n = A.saveArtifact(L.work, given.path, dest);
      if (!n) {
        const mode = String(given['if-no-files-found'] || 'warn');
        if (mode === 'error') { note(`no files found for: ${given.path}`); return { code: 1, outputs: {} }; }
        if (mode === 'warn') note(`no files found for: ${given.path}; nothing saved`);
        return ok();
      }
      note(`artifact "${art}": ${n} file(s) saved in ${dest}`);
      return ok({ 'artifact-id': art, 'artifact-url': `file://${dest}` });
    }
    if (uses.startsWith('actions/download-artifact@')) {
      const target = path.resolve(L.work, String(given.path || '.'));
      if (path.relative(L.work, target).startsWith('..')) { note(`download path ${given.path} is outside the workspace`); return { code: 1, outputs: {} }; }
      let names = [];
      try { names = given.name ? [String(given.name)] : fs.readdirSync(this.artifactsDir); } catch (_) {}
      for (const art of names) {
        const src = path.join(this.artifactsDir, art);
        if (path.dirname(src) !== this.artifactsDir || !fs.existsSync(src)) { note(`artifact "${art}" not found in this run`); return { code: 1, outputs: {} }; }
        fs.cpSync(src, given.name ? target : path.join(target, art), { recursive: true });
      }
      note(`${names.length} artifact(s) placed in ${given.path || '.'}`);
      return ok({ 'download-path': path.posix.join(WORK, A.toPosix(path.relative(L.work, target))) });
    }
    return null;
  }

  // owner/repo@ref, downloaded once per run even when several legs use it.
  fetchAction(u, L, name) {
    const key = `${u.owner}/${u.repo}@${u.ref}`;
    if (!this.fetches.has(key)) this.fetches.set(key, A.fetchAction(dockPaths().home, u));
    return this.fetches.get(key);
  }

  // The node a JavaScript action runs with: the pinned one on glibc images, else the image's own.
  async nodeIn(L, name) {
    if (L.node) return L.node;
    const [libc, own] = (await this.capture(L.id, 'if ls /lib/ld-musl-* >/dev/null 2>&1; then echo musl; else echo glibc; fi; command -v node || true'))
      .split('\n').map(s => s.trim());
    if (libc === 'glibc') {
      if (!this.nodes.has(L.arch)) {
        this.log({ type: 'note', ...L.tag, step: name, text: `getting node ${A.NODE.version} (linux/${L.arch}) for JavaScript actions` });
        this.nodes.set(L.arch, A.ensureNode(dockPaths().home, L.arch));
      }
      L.node = path.posix.join(A.MOUNT, A.toPosix(await this.nodes.get(L.arch)));
    } else if (own) {
      L.node = own;
    } else {
      throw new Error('JavaScript actions need node: this image uses musl libc and has no node (use a -bookworm image, or one with node)');
    }
    return L.node;
  }

  async runNodeAction(L, scope, name, def, inDir, env) {
    const node = await this.nodeIn(L, name);
    const full = this.stepEnv(L, scope, env);
    const stateEnv = state => Object.fromEntries(Object.entries(state).map(([k, v]) => [`STATE_${k}`, v]));
    const part = (file, state) => this.execStep(L, [node, path.posix.join(inDir, String(file))], { ...full, ...stateEnv(state) }, { step: name });
    let state = {};
    if (def.runs.pre && W.condition(def.runs['pre-if'] || 'always()', this.ctxOf(L, scope))) {
      const r = await part(def.runs.pre, state);
      state = { ...state, ...r.state };
      if (r.code !== 0) return r;
    }
    const r = await part(def.runs.main, state);
    state = { ...state, ...r.state };
    if (def.runs.post) L.posts.push({ name: `Post ${name}`, if: def.runs['post-if'] || 'always()', run: () => part(def.runs.post, state) });
    return r;
  }

  async runComposite(L, scope, name, def, inDir, inputs, env) {
    const inner = {
      vars: { ...scope.vars, inputs, steps: {}, github: { ...scope.vars.github, action_path: inDir } },
      env: { ...scope.env, ...env },
      state: { status: 'success' }, results: null, prefix: `${name} › `, depth: scope.depth + 1,
    };
    const status = await this.runSteps(L, (def.runs.steps || []).map(W.normalizeStep), inner);
    const c = this.ctxOf(L, inner);
    const outputs = {};
    for (const [k, o] of Object.entries(def.outputs || {})) {
      try { outputs[k] = String(W.interpolate(String(o?.value ?? ''), c) ?? ''); } catch (_) {}
    }
    return { code: status === 'success' ? 0 : 1, outputs };
  }

  // A container action: an image (docker://…) or the action's own build file, run next to the job container.
  async runContainerAction(L, scope, name, src, inputs, env) {
    const def = src.def;
    const ref = String(def.runs.image || '');
    let image;
    if (ref.startsWith('docker://')) image = await this.resolveImage(ref.slice('docker://'.length), L.arch, L.tag);
    else image = await this.buildAction(L, src.hostDir, ref, name);
    const c = this.ctxOf(L, { ...scope, vars: { ...scope.vars, inputs } });
    const runsEnv = W.interpolateDeep(def.runs.env || {}, c) || {};
    const full = this.stepEnv(L, scope, { ...runsEnv, ...env, HOME: '/github/home' }, 'container');
    const args = [].concat(def.runs.args || []).map(a => String(W.interpolate(String(a), c) ?? ''));
    const run = (entrypoint, withArgs) => this.runContainer(L, {
      Image: image,
      Env: Object.entries(full).map(([k, v]) => `${k}=${v ?? ''}`),
      ...(entrypoint ? { Entrypoint: [String(entrypoint)] } : {}),
      ...(withArgs && args.length ? { Cmd: args } : {}),
      WorkingDir: '/github/workspace',
      Labels: { 'tnc.ci.run': this.id },
      HostConfig: { Binds: [`${L.work}:/github/workspace`, `${L.files}:/github/file_commands`], NetworkMode: `container:${L.id}` },
    }, name);
    if (def.runs['pre-entrypoint']) {
      const r = await run(def.runs['pre-entrypoint']);
      if (r.code !== 0) return r;
    }
    const r = await run(def.runs.entrypoint, true);
    if (def.runs['post-entrypoint']) L.posts.push({ name: `Post ${name}`, if: def.runs['post-if'] || 'always()', run: () => run(def.runs['post-entrypoint']) });
    return r;
  }

  // Builds an action's image once per run (tagged tnc-ci-action:<hash>, kept as a cache).
  buildAction(L, hostDir, file, name) {
    const key = crypto.createHash('sha256').update(`${hostDir}\0${file}\0${L.arch}`).digest('hex').slice(0, 16);
    if (!this.builds.has(key)) {
      this.builds.set(key, (async () => {
        this.log({ type: 'note', ...L.tag, step: name, text: `building the action's image (${file || BUILD_FILE})` });
        const { tar, buildFile } = packContext(hostDir, file ? path.join(hostDir, file) : undefined);
        const t = `tnc-ci-action:${key}`;
        await this.api.progress('POST', `/build${qs({ t, [BUILD_FILE_PARAM]: buildFile, platform: `linux/${L.arch}`, q: true })}`, tar, () => {}, { 'Content-Type': 'application/x-tar' });
        return (await this.inspectImage(t)).Id;
      })());
    }
    return this.builds.get(key);
  }

  // Creates, attaches and runs a one-off container; returns { code, outputs, state }.
  async runContainer(L, body, step) {
    this.resetFiles(L);
    const got = { outputs: {}, state: {} };
    const c = await this.api.json('POST', `/containers/create${qs({ name: `tnc-ci-${this.id}-act-${crypto.randomBytes(3).toString('hex')}` })}`, body);
    this.created.push(c.Id);
    const { socket } = await this.api.hijack(`/containers/${c.Id}/attach${qs({ stream: true, stdout: true, stderr: true })}`, null);
    const done = this.pump(socket, { tag: L.tag, step, leg: L.leg, onCommand: cmd => this.command(L, step, cmd, got) });
    await this.api.json('POST', `/containers/${c.Id}/start`);
    await done;
    const w = await this.api.json('POST', `/containers/${c.Id}/wait`);
    await this.api.json('DELETE', `/containers/${c.Id}${qs({ force: true, v: true })}`).catch(() => {});
    const f = this.readFiles(L);
    return { code: w.StatusCode, outputs: { ...got.outputs, ...f.outputs }, state: { ...got.state, ...f.state } };
  }

  async inspectImage(ref) {
    try { return await this.api.json('GET', `/images/${encodeURIComponent(ref)}/json`); } catch (_) { return null; }
  }

  /*
    The image id to run for a CPU. One tag names one image, so legs for two
    CPUs must not race on it: pulls of a name are serialized, the tag itself
    stays on this machine's CPU, and the other CPU's image is kept under a
    private tag (tnc-ci/<name>:<arch>) and used by id.
  */
  async resolveImage(image, arch, tag) {
    this.locks = this.locks || new Map();
    const prev = this.locks.get(image) || Promise.resolve();
    let release;
    const mine = new Promise(r => { release = r; });
    this.locks.set(image, prev.then(() => mine));
    await prev;
    try {
      let native = await this.inspectImage(image);
      if (arch === this.arch) {
        if (!native || native.Architecture !== this.arch) {
          this.log({ type: 'note', ...tag, text: `pulling ${image}` });
          await pullImage(this.api, image, { quiet: true });
          native = await this.inspectImage(image);
        }
        return native.Id;
      }
      const priv = `tnc-ci/${short(image).toLowerCase()}:${arch}`;
      const kept = await this.inspectImage(priv);
      if (kept && kept.Architecture === arch) return kept.Id;
      this.log({ type: 'note', ...tag, text: `pulling ${image} (linux/${arch})` });
      const before = native && native.Architecture === this.arch ? native.Id : null;
      await pullImage(this.api, image, { quiet: true, platform: `linux/${arch}` });
      const foreign = await this.inspectImage(image);
      const [repo, t] = priv.split(':');
      await this.api.json('POST', `/images/${encodeURIComponent(foreign.Id)}/tag${qs({ repo, tag: t })}`);
      const at = image.lastIndexOf(':') > image.lastIndexOf('/') ? image.lastIndexOf(':') : -1;
      const name = { repo: at === -1 ? image : image.slice(0, at), tag: at === -1 ? 'latest' : image.slice(at + 1) };
      if (before) await this.api.json('POST', `/images/${encodeURIComponent(before)}/tag${qs(name)}`);
      else await this.api.json('DELETE', `/images/${encodeURIComponent(image)}`).catch(() => {});   // only untags: the private tag keeps it
      return foreign.Id;
    } finally {
      release();
    }
  }

  async createStart(name, body, platform) {
    await this.api.json('DELETE', `/containers/${encodeURIComponent(name)}${qs({ force: true, v: true })}`).catch(() => {});
    const c = await this.api.json('POST', `/containers/create${qs({ name, platform: platform || undefined })}`, body);
    this.created.push(c.Id);
    await this.api.json('POST', `/containers/${c.Id}/start`);
    return c.Id;
  }

  async waitHealthy(name, label, tag) {
    const deadline = Date.now() + 180000;
    while (Date.now() < deadline) {
      const c = await this.api.json('GET', `/containers/${encodeURIComponent(name)}/json`);
      const st = c.State || {};
      if (!st.Running) throw new Error(`service ${label} stopped (exit ${st.ExitCode})`);
      const h = st.Health?.Status;
      if (!h || h === 'healthy') { if (h) this.log({ type: 'note', ...tag, text: `service ${label} is healthy` }); return; }
      if (h === 'unhealthy') throw new Error(`service ${label} is unhealthy`);
      await sleep(1000);
    }
    throw new Error(`service ${label} did not become healthy in 3 minutes`);
  }

  // Runs argv in the job container; streams output to the log; resolves with the exit code.
  async exec(id, argv, env, out) {
    const e = await this.api.json('POST', `/containers/${id}/exec`, {
      Cmd: argv, Env: Object.entries(env || {}).map(([k, v]) => `${k}=${v ?? ''}`), WorkingDir: out?.workdir || WORK,
      AttachStdout: true, AttachStderr: true, Tty: false,
    });
    const { socket } = await this.api.hijack(`/exec/${e.Id}/start`, { Detach: false, Tty: false });
    const timedOut = await this.pump(socket, out);
    if (timedOut) { this.log({ type: 'note', ...out.tag, step: out.step, text: `timed out after ${out.timeoutMs / 60000} min` }); return 124; }
    for (let i = 0; i < 20; i++) {
      const info = await this.api.json('GET', `/exec/${e.Id}/json`).catch(() => null);
      if (info && !info.Running && info.ExitCode !== null) return info.ExitCode;
      await sleep(50);
    }
    return 255;
  }

  // Streams a multiplexed exec/attach socket to the log, line by line (workflow commands go to out.onCommand,
  // masked values are hidden). Resolves when it ends: true when out.timeoutMs cut it off.
  pump(socket, out) {
    if (out?.leg) out.leg.socket = socket;
    const lines = { stdout: '', stderr: '' };
    const line = (stream, text) => {
      if (out.onCommand && text.startsWith('::')) {
        const c = A.parseCommand(text.replace(/\r$/, ''));
        if (c && out.onCommand(c)) return;
      }
      this.log({ type: 'out', ...out.tag, step: out.step, stream, text: this.mask(text) });
    };
    const emit = (stream, chunk) => {
      if (!out) return;
      lines[stream] += chunk.toString('utf8');
      let i;
      while ((i = lines[stream].indexOf('\n')) !== -1) {
        line(stream, lines[stream].slice(0, i));
        lines[stream] = lines[stream].slice(i + 1);
      }
    };
    const feed = demuxer(c => emit('stdout', c), c => emit('stderr', c));
    let timedOut = false;
    const timer = out?.timeoutMs ? setTimeout(() => { timedOut = true; socket.destroy(); }, out.timeoutMs) : null;
    return new Promise(resolve => {
      let ended = false;
      const end = () => {
        if (ended) return;
        ended = true;
        clearTimeout(timer);
        for (const s of ['stdout', 'stderr']) if (out && lines[s]) line(s, lines[s]);
        if (out?.leg) out.leg.socket = null;
        resolve(timedOut);
      };
      socket.on('data', feed);
      socket.on('end', end);
      socket.on('close', end);
      socket.on('error', end);
    });
  }

  // Runs a short shell command and returns its stdout.
  async capture(id, script) {
    const e = await this.api.json('POST', `/containers/${id}/exec`, { Cmd: ['sh', '-c', script], AttachStdout: true, AttachStderr: false });
    const { socket } = await this.api.hijack(`/exec/${e.Id}/start`, { Detach: false, Tty: false });
    const chunks = [];
    const feed = demuxer(c => chunks.push(Buffer.from(c)), () => {});
    await new Promise(resolve => { socket.on('data', feed); socket.on('end', resolve); socket.on('close', resolve); socket.on('error', resolve); });
    return Buffer.concat(chunks).toString('utf8');
  }

  async cleanup() {
    if (this.opts.keep) { this.log({ type: 'note', text: `kept: containers labelled tnc.ci.run=${this.id}, copies in ${this.dir}` }); return; }
    for (const id of this.created.reverse()) await this.api.json('DELETE', `/containers/${id}${qs({ force: true, v: true })}`).catch(() => {});
    fs.rmSync(this.dir, { recursive: true, force: true });
  }
}

// bash -eo pipefail when the image has bash (like the hosted runners), else sh -e
function shellArgv(shell, script) {
  const s = String(shell || '').trim();
  if (!s) return ['sh', '-c', 'if command -v bash >/dev/null 2>&1; then exec bash --noprofile --norc -eo pipefail -c "$1"; else exec sh -e -c "$1"; fi', 'tnc-ci', script];
  if (s === 'bash') return ['bash', '--noprofile', '--norc', '-eo', 'pipefail', '-c', script];
  if (s === 'sh') return ['sh', '-e', '-c', script];
  if (s === 'python') return ['python3', '-c', script];
  // a custom template like "bash -x {0}": run the script from a file
  return ['sh', '-c', `f=$(mktemp); cat > "$f" <<'TNC_CI_EOF'\n${script}\nTNC_CI_EOF\n${s.replace('{0}', '"$f"')}`];
}

async function runWorkflow(opts) {
  return new CiRun(opts).run();
}

module.exports = { runWorkflow, CiRun, copyProject, parseKeyFile, shellArgv };
