/*
  src/dock/ci/actions.js — What `uses:` needs in the dock CI runner: reading
  and downloading actions, a node for JavaScript actions, workflow commands
  (::set-output:: and friends), hashFiles() and local artifacts.

    owner/repo[/path]@ref   downloaded once into ~/.synz/dock/ci/cache/actions
                            (git, shallow); a branch or tag is fetched again
                            after a day, a commit SHA never
    ./path                  an action in the project
    docker://image          a container action from an image

  The cache folder is mounted read-only at /__tnc in every job container, so
  an action's files and the node that runs it need no copying. JavaScript
  actions run with a pinned node (checked by sha256) on glibc images, and with
  the image's own node on musl images.
*/

'use strict';

const fs = require('fs');
const path = require('path');
const https = require('https');
const crypto = require('crypto');
const { execFile, execFileSync } = require('child_process');
const { promisify } = require('util');
const yaml = require('js-yaml');

const { globToRegExp } = require('../cli/context');

const MOUNT = '/__tnc';                       // the cache folder inside job containers
const REFRESH_MS = 24 * 3600 * 1000;          // branches and tags move: fetch again after a day

// Runs JavaScript actions (node20 and node24 alike). Bump together with the sums.
const NODE = {
  version: 'v24.22.0',
  sha256: {
    arm64: 'b7e7991d5407815adfa74a2a9cd4db683552c8ce32ff4a295c22e972849c3f5d',
    amd64: '28ea0a438de9a13bd7891fd758eee6c7819ee8af5442dfd8d45bd65e56d4228c',
  },
};
const NODE_ARCH = { arm64: 'arm64', amd64: 'x64' };

const cacheDir = home => path.join(home, 'ci', 'cache');
const toPosix = p => p.split(path.sep).join('/');

/* ── uses: ──────────────────────────────────────────────────────────────── */

const NAME = /^[A-Za-z0-9_.-]+$/;
const safeSegment = s => NAME.test(s) && s !== '.' && s !== '..';

function parseUses(uses) {
  const u = String(uses || '').trim();
  if (u.startsWith('docker://')) return { kind: 'docker', image: u.slice('docker://'.length) };
  if (u === '.' || u.startsWith('./')) {
    const rel = path.posix.normalize(u);
    if (rel.startsWith('..')) throw new Error(`uses: ${uses} leaves the project`);
    return { kind: 'local', rel };
  }
  const at = u.lastIndexOf('@');
  if (at === -1) throw new Error(`uses: ${uses} needs a version (owner/repo@ref)`);
  const [owner, repo, ...sub] = u.slice(0, at).split('/');
  const ref = u.slice(at + 1);
  if (!owner || !repo || ![owner, repo, ...sub].every(safeSegment) || !/^[A-Za-z0-9_.\/-]+$/.test(ref) || ref.split('/').some(s => !safeSegment(s))) {
    throw new Error(`cannot read uses: ${uses}`);
  }
  return { kind: 'remote', owner, repo, sub: sub.join('/'), ref };
}

const git = (args, cwd) => promisify(execFile)('git', args, { cwd, env: { ...process.env, GIT_TERMINAL_PROMPT: '0' } });

// Downloads owner/repo@ref (once; again after a day for a branch or tag). Returns { dir, rel }.
async function fetchAction(home, a) {
  const rel = path.join('actions', a.owner, a.repo, a.ref.replace(/\//g, '%2F'));
  const dir = path.join(cacheDir(home), rel);
  const ready = path.join(dir, '.tnc-ready');
  const pinned = /^[0-9a-f]{40}$/i.test(a.ref);
  try {
    if (pinned || Date.now() - fs.statSync(ready).mtimeMs < REFRESH_MS) { fs.accessSync(ready); return { dir, rel }; }
  } catch (_) {}
  const tmp = `${dir}.tmp-${process.pid}-${crypto.randomBytes(3).toString('hex')}`;
  fs.mkdirSync(path.dirname(dir), { recursive: true });
  const url = `https://github.com/${a.owner}/${a.repo}.git`;
  try {
    if (pinned) {
      fs.mkdirSync(tmp);
      await git(['init', '-q'], tmp);
      await git(['fetch', '-q', '--depth', '1', url, a.ref], tmp);
      await git(['checkout', '-q', 'FETCH_HEAD'], tmp);
    } else {
      await git(['clone', '-q', '--depth', '1', '--branch', a.ref, '--', url, tmp]);
    }
  } catch (err) {
    fs.rmSync(tmp, { recursive: true, force: true });
    const why = String(err.stderr || err.message).trim().split('\n').pop();
    throw new Error(`cannot download ${a.owner}/${a.repo}@${a.ref}: ${why}`);
  }
  fs.rmSync(path.join(tmp, '.git'), { recursive: true, force: true });
  fs.writeFileSync(path.join(tmp, '.tnc-ready'), `${a.owner}/${a.repo}@${a.ref}\n`);
  fs.rmSync(dir, { recursive: true, force: true });
  try { fs.renameSync(tmp, dir); } catch (_) { fs.rmSync(tmp, { recursive: true, force: true }); }   // another leg got there first
  return { dir, rel };
}

function loadAction(dir) {
  const file = ['action.yml', 'action.yaml'].map(f => path.join(dir, f)).find(f => fs.existsSync(f));
  if (!file) throw new Error(`no action.yml in ${dir}`);
  const def = yaml.load(fs.readFileSync(file, 'utf8')) || {};
  if (!def.runs || !def.runs.using) throw new Error(`${file} has no runs.using`);
  return def;
}

// INPUT_* variables: the action's defaults (with expressions), then what `with:` gives.
function actionInputs(def, given, interpolate) {
  const inputs = {};
  const missing = [];
  for (const [k, d] of Object.entries(def.inputs || {})) {
    if (d && d.default !== undefined && d.default !== null) inputs[k] = String(interpolate(String(d.default)) ?? '');
  }
  for (const [k, v] of Object.entries(given || {})) {
    inputs[k] = v === null || v === undefined ? '' : typeof v === 'object' ? JSON.stringify(v) : String(v);
  }
  for (const [k, d] of Object.entries(def.inputs || {})) if (d?.required && !(k in inputs)) missing.push(k);
  const env = Object.fromEntries(Object.entries(inputs).map(([k, v]) => [`INPUT_${k.replace(/ /g, '_').toUpperCase()}`, v]));
  return { inputs, env, missing };
}

// with: args for docker:// steps — words, with '…' and "…" keeping spaces
function splitArgs(text) {
  const out = [];
  let cur = '', q = null, any = false;
  for (const ch of text) {
    if (q) { if (ch === q) q = null; else cur += ch; continue; }
    if (ch === '"' || ch === "'") { q = ch; any = true; continue; }
    if (/\s/.test(ch)) { if (cur || any) out.push(cur); cur = ''; any = false; continue; }
    cur += ch;
  }
  if (cur || any) out.push(cur);
  return out;
}

/* ── node for JavaScript actions ────────────────────────────────────────── */

function download(url, file, hops = 5) {
  return new Promise((resolve, reject) => {
    https.get(url, res => {
      if ([301, 302, 303, 307, 308].includes(res.statusCode) && res.headers.location && hops > 0) {
        res.resume();
        return resolve(download(new URL(res.headers.location, url).href, file, hops - 1));
      }
      if (res.statusCode !== 200) { res.resume(); return reject(new Error(`${url}: HTTP ${res.statusCode}`)); }
      const out = fs.createWriteStream(file);
      res.pipe(out);
      out.on('finish', resolve);
      out.on('error', reject);
      res.on('error', reject);
    }).on('error', reject);
  });
}

// The pinned node for a CPU, downloaded and checked once. Returns its path relative to the cache.
async function ensureNode(home, arch) {
  const name = `node-${NODE.version}-linux-${NODE_ARCH[arch]}`;
  const rel = path.join('node', name);
  const dir = path.join(cacheDir(home), rel);
  if (fs.existsSync(path.join(dir, 'bin', 'node'))) return path.join(rel, 'bin', 'node');
  if (!NODE.sha256[arch]) throw new Error(`no node for linux/${arch}`);
  const tmp = path.join(cacheDir(home), 'node', `.tmp-${process.pid}-${crypto.randomBytes(3).toString('hex')}`);
  fs.mkdirSync(tmp, { recursive: true });
  try {
    const tgz = path.join(tmp, `${name}.tar.gz`);
    await download(`https://nodejs.org/dist/${NODE.version}/${name}.tar.gz`, tgz);
    const sum = crypto.createHash('sha256').update(fs.readFileSync(tgz)).digest('hex');
    if (sum !== NODE.sha256[arch]) throw new Error(`${name}.tar.gz: sha256 ${sum} is not the pinned one`);
    execFileSync('tar', ['-xzf', tgz, '-C', tmp]);
    fs.rmSync(dir, { recursive: true, force: true });
    try { fs.renameSync(path.join(tmp, name), dir); } catch (_) {}   // another leg got there first
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
  return path.join(rel, 'bin', 'node');
}

/* ── workflow commands ──────────────────────────────────────────────────── */

const unescapeData = s => s.replace(/%0D/gi, '\r').replace(/%0A/gi, '\n').replace(/%25/g, '%');
const unescapeProp = s => unescapeData(s).replace(/%3A/gi, ':').replace(/%2C/gi, ',');

// "::name key=v,k2=v2::value" → { cmd, props, value } (null for an ordinary line)
function parseCommand(line) {
  const m = /^::([A-Za-z][A-Za-z-]*)(?:\s+([^:]*))?::(.*)$/.exec(line);
  if (!m) return null;
  const props = {};
  for (const kv of (m[2] || '').split(',')) {
    const i = kv.indexOf('=');
    if (i > 0) props[kv.slice(0, i).trim()] = unescapeProp(kv.slice(i + 1));
  }
  return { cmd: m[1].toLowerCase(), props, value: unescapeData(m[3]) };
}

/* ── files: hashFiles() and artifacts ───────────────────────────────────── */

function walkFiles(root) {
  const out = [];
  const walk = rel => {
    let entries;
    try { entries = fs.readdirSync(path.join(root, rel), { withFileTypes: true }); } catch (_) { return; }
    for (const e of entries) {
      const r = rel ? `${rel}/${e.name}` : e.name;
      if (e.isDirectory()) { if (e.name !== '.git') walk(r); } else if (e.isFile()) out.push(r);
    }
  };
  walk('');
  return out.sort();
}

// Files under root matched by glob lines ("!" excludes); "./" and a leading root are dropped.
function matchFiles(root, patterns) {
  const lines = [].concat(patterns).flatMap(p => String(p ?? '').split('\n')).map(s => s.trim()).filter(Boolean);
  const rules = lines.map(l => {
    const neg = l.startsWith('!');
    let g = (neg ? l.slice(1) : l).replace(/^\.\//, '');
    if (path.isAbsolute(g)) g = toPosix(path.relative(root, g));
    return { neg, re: globToRegExp(g), dir: new RegExp(`^${globToRegExp(g).source.slice(1, -1)}/`) };
  });
  return walkFiles(root).filter(f => {
    let keep = false;
    for (const r of rules) if (r.re.test(f) || r.dir.test(f)) keep = !r.neg;
    return keep;
  });
}

// Like the hosted runners: sha256 over the sha256 of each matched file.
function hashFiles(root, patterns) {
  const files = matchFiles(root, patterns);
  if (!files.length) return '';
  const all = crypto.createHash('sha256');
  for (const f of files) all.update(crypto.createHash('sha256').update(fs.readFileSync(path.join(root, f))).digest());
  return all.digest('hex');
}

// upload-artifact: one folder given → its contents; otherwise paths relative to the workspace.
function saveArtifact(root, pathSpec, dest) {
  const lines = String(pathSpec || '').split('\n').map(s => s.trim()).filter(Boolean);
  const single = lines.length === 1 && !/[*?!]/.test(lines[0]) ? path.resolve(root, lines[0]) : null;
  let base = root;
  let files;
  if (single && fs.existsSync(single) && fs.statSync(single).isDirectory()) { base = single; files = walkFiles(single); }
  else if (single && fs.existsSync(single)) { base = path.dirname(single); files = [path.basename(single)]; }
  else files = matchFiles(root, lines);
  for (const f of files) {
    const to = path.join(dest, f);
    fs.mkdirSync(path.dirname(to), { recursive: true });
    fs.copyFileSync(path.join(base, f), to);
  }
  return files.length;
}

module.exports = {
  MOUNT, NODE, cacheDir, parseUses, fetchAction, loadAction, actionInputs, ensureNode, splitArgs,
  parseCommand, matchFiles, hashFiles, saveArtifact, toPosix,
};
