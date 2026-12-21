/*
  src/dock/ci/workflow.js — Reads .tnc/workflows/*.yml (the GitHub Actions
  format teams already write) into jobs, matrix legs and steps for the dock
  CI runner.

  What is understood: jobs, needs, if (on jobs and steps), env (workflow, job,
  step), strategy.matrix with include/exclude, fail-fast, max-parallel,
  runs-on, container, services, steps with run / uses / with / shell /
  working-directory / continue-on-error / id, timeout-minutes, and
  ${{ }} expressions over matrix, env, github, runner, secrets, steps and
  inputs, with always() success() failure() cancelled() contains()
  startsWith() endsWith() format() join() toJSON() fromJSON() hashFiles().

  TNC extension: `platform: linux/arm64` on a job (or a runs-on label with
  arm64 / amd64 in it) runs that job for that CPU; dock emulates the other
  one, so one machine runs both legs of an arch matrix.
*/

'use strict';

const yaml = require('js-yaml');

/* ── expressions ────────────────────────────────────────────────────────── */

function tokenize(src) {
  const out = [];
  let i = 0;
  while (i < src.length) {
    const c = src[i];
    if (/\s/.test(c)) { i++; continue; }
    if (c === "'") {
      let j = i + 1, s = '';
      while (j < src.length) {
        if (src[j] === "'" && src[j + 1] === "'") { s += "'"; j += 2; continue; }
        if (src[j] === "'") break;
        s += src[j++];
      }
      out.push({ t: 'str', v: s });
      i = j + 1;
      continue;
    }
    const two = src.slice(i, i + 2);
    if (['==', '!=', '&&', '||', '<=', '>='].includes(two)) { out.push({ t: 'op', v: two }); i += 2; continue; }
    if ('()[],.!<>'.includes(c)) { out.push({ t: 'op', v: c }); i++; continue; }
    const num = /^-?\d+(\.\d+)?/.exec(src.slice(i));
    if (num) { out.push({ t: 'num', v: Number(num[0]) }); i += num[0].length; continue; }
    const id = /^[A-Za-z_][A-Za-z0-9_-]*\*?/.exec(src.slice(i));
    if (id) { out.push({ t: 'id', v: id[0] }); i += id[0].length; continue; }
    throw new Error(`cannot read expression near "${src.slice(i, i + 12)}"`);
  }
  return out;
}

const truthy = v => !(v === false || v === null || v === undefined || v === '' || v === 0 || Number.isNaN(v));
const loose = v => (typeof v === 'string' ? v.toLowerCase() : v);

function evaluate(src, ctx) {
  const toks = tokenize(src);
  let p = 0;
  const peek = () => toks[p];
  const take = v => { const t = toks[p]; if (!t || (v && t.v !== v)) throw new Error(`expected ${v} in "${src}"`); p++; return t; };

  const FUNCS = {
    always: () => true,
    success: () => ctx.status === 'success',
    failure: () => ctx.status === 'failure',
    cancelled: () => ctx.status === 'cancelled',
    contains: (a, b) => (Array.isArray(a) ? a.some(x => loose(x) === loose(b)) : String(a ?? '').toLowerCase().includes(String(b ?? '').toLowerCase())),
    startswith: (a, b) => String(a ?? '').toLowerCase().startsWith(String(b ?? '').toLowerCase()),
    endswith: (a, b) => String(a ?? '').toLowerCase().endsWith(String(b ?? '').toLowerCase()),
    format: (f, ...args) => String(f).replace(/\{(\d+)\}/g, (_, n) => String(args[n] ?? '')),
    join: (a, sep = ',') => (Array.isArray(a) ? a.join(sep) : String(a ?? '')),
    tojson: v => JSON.stringify(v, null, 2),
    fromjson: s => JSON.parse(s),
    hashfiles: (...patterns) => (ctx.hashFiles ? ctx.hashFiles(patterns) : ''),
  };
  ctx.usedStatus = ctx.usedStatus || false;

  const primary = () => {
    const t = peek();
    if (!t) throw new Error(`unexpected end of "${src}"`);
    if (t.v === '(' && t.t === 'op') { p++; const v = or(); take(')'); return v; }
    if (t.v === '!' && t.t === 'op') { p++; return !truthy(primary()); }
    if (t.t === 'str' || t.t === 'num') { p++; return t.v; }
    if (t.t !== 'id') throw new Error(`unexpected "${t.v}" in "${src}"`);
    p++;
    if (t.v === 'true') return true;
    if (t.v === 'false') return false;
    if (t.v === 'null') return null;
    let v;
    if (peek()?.v === '(') {
      p++;
      const args = [];
      if (peek()?.v !== ')') { args.push(or()); while (peek()?.v === ',') { p++; args.push(or()); } }
      take(')');
      const fn = FUNCS[t.v.toLowerCase()];
      if (!fn) throw new Error(`unknown function ${t.v}() in "${src}"`);
      if (['always', 'success', 'failure', 'cancelled'].includes(t.v.toLowerCase())) ctx.usedStatus = true;
      v = fn(...args);
    } else {
      v = ctx.vars[t.v];
    }
    for (;;) {
      if (peek()?.v === '.') { p++; const k = take().v; v = k === '*' ? v : (v == null ? undefined : v[k]); continue; }
      if (peek()?.v === '[') { p++; const k = or(); take(']'); v = v == null ? undefined : v[k]; continue; }
      break;
    }
    return v;
  };
  const cmp = () => {
    let l = primary();
    while (peek() && ['==', '!=', '<', '>', '<=', '>='].includes(peek().v)) {
      const op = take().v, r = primary();
      const a = loose(l), b = loose(r);
      l = op === '==' ? a == b : op === '!=' ? a != b : op === '<' ? a < b : op === '>' ? a > b : op === '<=' ? a <= b : a >= b;   // eslint-disable-line eqeqeq
    }
    return l;
  };
  const and = () => { let l = cmp(); while (peek()?.v === '&&') { p++; const r = cmp(); l = truthy(l) ? r : l; } return l; };
  const or = () => { let l = and(); while (peek()?.v === '||') { p++; const r = and(); l = truthy(l) ? l : r; } return l; };
  const v = or();
  if (p < toks.length) throw new Error(`unexpected "${toks[p].v}" in "${src}"`);
  return v;
}

// Replaces ${{ … }} in a string; a value that is a single expression keeps its type.
function interpolate(value, ctx) {
  if (typeof value !== 'string' || !value.includes('${{')) return value;
  const whole = /^\$\{\{([\s\S]*?)\}\}$/.exec(value.trim());
  if (whole) return evaluate(whole[1], ctx);
  return value.replace(/\$\{\{([\s\S]*?)\}\}/g, (_, e) => {
    const v = evaluate(e, ctx);
    return v === null || v === undefined ? '' : typeof v === 'object' ? JSON.stringify(v) : String(v);
  });
}

function interpolateDeep(value, ctx) {
  if (Array.isArray(value)) return value.map(v => interpolateDeep(v, ctx));
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, interpolateDeep(v, ctx)]));
  return interpolate(value, ctx);
}

// An `if:` value: a bare expression or one wrapped in ${{ }}. Without a status function, success() is implied.
function condition(expr, ctx) {
  if (expr === undefined || expr === null || expr === '') return ctx.status === 'success';
  if (typeof expr === 'boolean') return expr && ctx.status === 'success';
  const src = String(expr).trim().replace(/^\$\{\{([\s\S]*)\}\}$/, '$1');
  const local = { ...ctx, usedStatus: false };
  const v = truthy(evaluate(src, local));
  return local.usedStatus ? v : v && ctx.status === 'success';
}

/* ── matrix ─────────────────────────────────────────────────────────────── */

function expandMatrix(matrix) {
  if (!matrix || typeof matrix !== 'object') return [{}];
  const { include = [], exclude = [], ...axes } = matrix;
  let combos = [{}];
  for (const [k, values] of Object.entries(axes)) {
    const list = Array.isArray(values) ? values : [values];
    combos = combos.flatMap(c => list.map(v => ({ ...c, [k]: v })));
  }
  if (!Object.keys(axes).length) combos = [];
  const matches = (combo, pattern) => Object.entries(pattern).every(([k, v]) => JSON.stringify(combo[k]) === JSON.stringify(v));
  combos = combos.filter(c => !exclude.some(e => matches(c, e)));
  // include: extend every combo whose original axis values it matches, else add it as a new combo
  for (const inc of include) {
    const axisPart = Object.fromEntries(Object.entries(inc).filter(([k]) => k in axes));
    const hits = combos.filter(c => matches(c, axisPart) && Object.keys(axisPart).length);
    if (hits.length) hits.forEach(c => Object.assign(c, inc));
    else combos.push({ ...inc });
  }
  return combos.length ? combos : [{}];
}

/* ── images and platforms ───────────────────────────────────────────────── */

const DEFAULT_IMAGE = (process.env.SYNZ_CI_IMAGE || process.env.TNC_CI_IMAGE) || 'node:22-bookworm';

function versionTag(v) {
  const s = String(v ?? '').trim();
  if (!s || /^lts/i.test(s) || /[<>=^~*]/.test(s)) return 'lts';
  return s.replace(/\.x$/i, '').replace(/^v/, '');
}

// The image a setup action asks for, when the job names no container.
function imageFromSetup(step) {
  const uses = String(step.uses || '').toLowerCase();
  const w = step.with || {};
  if (uses.startsWith('actions/setup-node')) return `node:${versionTag(w['node-version'])}-bookworm`;
  if (uses.startsWith('actions/setup-python')) return `python:${versionTag(w['python-version']) === 'lts' ? '3' : versionTag(w['python-version'])}-bookworm`;
  if (uses.startsWith('actions/setup-go')) return `golang:${versionTag(w['go-version']) === 'lts' ? '1' : versionTag(w['go-version'])}-bookworm`;
  if (uses.startsWith('actions/setup-java')) return `eclipse-temurin:${versionTag(w['java-version']) === 'lts' ? '21' : versionTag(w['java-version'])}-jdk`;
  return null;
}

// runs-on (and the TNC `platform:` key) → { os, arch } where arch is amd64 | arm64 | null (this machine's).
function runnerFor(runsOn, platform) {
  const labels = (Array.isArray(runsOn) ? runsOn : [runsOn]).filter(Boolean).map(l => String(l).toLowerCase());
  const all = labels.join(' ');
  let os = 'linux';
  if (/macos|darwin/.test(all)) os = 'macos';
  else if (/windows/.test(all)) os = 'windows';
  let arch = null;
  const p = String(platform || '').toLowerCase();
  if (/arm64|aarch64/.test(p) || /(^|[-\s/])(arm|arm64|aarch64)($|[-\s])/.test(all)) arch = 'arm64';
  else if (/amd64|x86_64|x64/.test(p) || /(^|[-\s/])(x64|amd64|x86_64)($|[-\s])/.test(all)) arch = 'amd64';
  return { os, arch, label: labels.join(', ') || 'ubuntu-latest' };
}

// "--health-cmd 'x' --health-interval 10s -e K=V" → engine create fields
function parseServiceOptions(options = '') {
  const words = [];
  const re = /"((?:\\.|[^"])*)"|'([^']*)'|(\S+)/g;
  let m;
  while ((m = re.exec(String(options)))) words.push(m[1] !== undefined ? m[1].replace(/\\(.)/g, '$1') : m[2] !== undefined ? m[2] : m[3]);
  const ns = v => { const m2 = /^(\d+(?:\.\d+)?)(ms|s|m|h)?$/.exec(String(v)); return m2 ? Math.round(Number(m2[1]) * { ms: 1e6, s: 1e9, m: 60e9, h: 3600e9 }[m2[2] || 's']) : 0; };
  const out = { Healthcheck: null, Env: [], HostConfig: {} };
  for (let i = 0; i < words.length; i++) {
    const [flag, inline] = words[i].split(/=(.*)/s);
    const val = () => (inline !== undefined ? inline : words[++i]);
    switch (flag) {
      case '--health-cmd': out.Healthcheck = { ...(out.Healthcheck || {}), Test: ['CMD-SHELL', val()] }; break;
      case '--health-interval': out.Healthcheck = { ...(out.Healthcheck || {}), Interval: ns(val()) }; break;
      case '--health-timeout': out.Healthcheck = { ...(out.Healthcheck || {}), Timeout: ns(val()) }; break;
      case '--health-retries': out.Healthcheck = { ...(out.Healthcheck || {}), Retries: Number(val()) }; break;
      case '--health-start-period': out.Healthcheck = { ...(out.Healthcheck || {}), StartPeriod: ns(val()) }; break;
      case '-e': case '--env': out.Env.push(val()); break;
      case '--entrypoint': out.Entrypoint = [val()]; break;
      case '--tmpfs': out.HostConfig.Tmpfs = { ...(out.HostConfig.Tmpfs || {}), [val()]: '' }; break;
      case '--shm-size': out.HostConfig.ShmSize = val(); break;
      default: break;   // other flags have no effect locally
    }
  }
  return out;
}

/* ── workflow ───────────────────────────────────────────────────────────── */

// A step of a job or of a composite action.
function normalizeStep(s, i) {
  return {
    index: i,
    id: s.id,
    name: s.name,
    run: s.run,
    uses: s.uses,
    with: s.with || {},
    env: s.env || {},
    if: s.if,
    shell: s.shell,
    workingDirectory: s['working-directory'],
    continueOnError: s['continue-on-error'],
    timeoutMinutes: s['timeout-minutes'],
  };
}

function parseWorkflow(text) {
  const doc = yaml.load(text) || {};
  if (!doc.jobs || typeof doc.jobs !== 'object') throw new Error('the workflow has no jobs');
  const jobs = {};
  for (const [id, j] of Object.entries(doc.jobs)) {
    if (!j || typeof j !== 'object') continue;
    if (j.uses) { jobs[id] = { id, name: j.name || id, reusable: j.uses, needs: [].concat(j.needs || []), steps: [] }; continue; }
    jobs[id] = {
      id,
      name: j.name || id,
      needs: [].concat(j.needs || []),
      if: j.if,
      runsOn: j['runs-on'],
      platform: j.platform,
      container: typeof j.container === 'string' ? { image: j.container } : j.container || null,
      services: j.services || {},
      env: j.env || {},
      strategy: j.strategy || {},
      timeoutMinutes: j['timeout-minutes'],
      continueOnError: j['continue-on-error'],
      defaults: j.defaults?.run || {},
      steps: (j.steps || []).map(normalizeStep),
    };
  }
  for (const j of Object.values(jobs)) {
    for (const n of j.needs) if (!jobs[n]) throw new Error(`job ${j.id} needs ${n}, which is not in the workflow`);
  }
  // reject cycles
  const seen = {};
  const visit = (id, trail) => {
    if (seen[id] === 2) return;
    if (seen[id] === 1) throw new Error(`jobs depend on each other in a cycle: ${[...trail, id].join(' → ')}`);
    seen[id] = 1;
    for (const n of jobs[id].needs) visit(n, [...trail, id]);
    seen[id] = 2;
  };
  Object.keys(jobs).forEach(id => visit(id, []));
  return { name: doc.name || 'workflow', env: doc.env || {}, jobs };
}

// A step's display name, like the hosted runners show it.
function stepName(step) {
  if (step.name) return step.name;
  if (step.uses) return `Run ${step.uses}`;
  const first = String(step.run || '').split('\n').find(l => l.trim()) || '';
  return `Run ${first.trim().slice(0, 60)}`;
}

module.exports = {
  parseWorkflow, expandMatrix, evaluate, interpolate, interpolateDeep, condition,
  imageFromSetup, runnerFor, parseServiceOptions, stepName, normalizeStep, DEFAULT_IMAGE, truthy,
};
