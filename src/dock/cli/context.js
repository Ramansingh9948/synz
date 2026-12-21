/*
  src/dock/cli/context.js — packs a build context folder into a tar for the daemon.

  Honors an ignore file at the context root (.tncignore, or the ignore file an
  existing project already has): glob patterns relative to the root, with *, ?, **,
  trailing / for folders and ! for exceptions; a pattern that matches a folder
  excludes everything below it. The build file and the ignore file are always sent.
  Pure JavaScript, so it behaves the same on macOS, Linux and Windows.
*/

'use strict';

const fs = require('fs');
const path = require('path');
const { BUILD_FILE, BUILD_IGNORE_FILE } = require('../api/wire');

const IGNORE_FILES = ['.tncignore', BUILD_IGNORE_FILE];
const BUILD_FILES = [BUILD_FILE, 'Containerfile'];

function globToRegExp(glob) {
  let re = '';
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i];
    if (c === '*') {
      if (glob[i + 1] === '*') {
        i++;
        if (glob[i + 1] === '/') { i++; re += '(?:.*/)?'; } else re += '.*';
      } else re += '[^/]*';
    } else if (c === '?') re += '[^/]';
    else re += c.replace(/[.+^${}()|[\]\\]/g, '\\$&');
  }
  return new RegExp(`^${re}$`);
}

function readIgnore(dir) {
  for (const name of IGNORE_FILES) {
    const file = path.join(dir, name);
    if (!fs.existsSync(file)) continue;
    const rules = fs.readFileSync(file, 'utf8').split(/\r?\n/)
      .map(l => l.trim())
      .filter(l => l && !l.startsWith('#'))
      .map(l => {
        const negate = l.startsWith('!');
        let p = (negate ? l.slice(1) : l).trim().replace(/\\/g, '/').replace(/^\/+/, '').replace(/^\.\//, '');
        const dirOnly = p.endsWith('/');
        p = p.replace(/\/+$/, '');
        return { negate, re: globToRegExp(p), dirOnly };
      });
    return { name, rules };
  }
  return { name: null, rules: [] };
}

// Last matching rule wins; a path is also excluded when one of its parent folders is.
function makeFilter(rules) {
  const test = (rel, isDir) => {
    let excluded = false;
    for (const r of rules) {
      if (r.dirOnly && !isDir) continue;
      if (r.re.test(rel)) excluded = !r.negate;
    }
    return excluded;
  };
  return (rel, isDir) => {
    const parts = rel.split('/');
    for (let i = 1; i < parts.length; i++) if (test(parts.slice(0, i).join('/'), true)) {
      // a later "!" rule can re-include something below an excluded folder
      if (!rules.some(r => r.negate && r.re.test(rel))) return true;
    }
    return test(rel, isDir);
  };
}

const { entry } = require('../image/tar');

/*
  Returns { tar: Buffer, buildFile: path inside the context, files: count }.
  file: -f value (relative to the current folder or absolute), optional.
  secrets: [{ id, data }] from build --secret; they travel under
  .tnc-build-secrets/ and the daemon moves them out of the context before
  the build starts, so no COPY can ever pick them up.
*/
function packContext(dir, file, { secrets = [], buildContexts = {} } = {}) {
  const root = path.resolve(dir);
  let buildFile;
  let external = null;
  if (file) {
    const abs = path.resolve(file);
    const rel = path.relative(root, abs);
    if (!fs.existsSync(abs)) throw new Error(`build file ${file} not found`);
    if (rel.startsWith('..') || path.isAbsolute(rel)) { buildFile = '.tnc-buildfile'; external = abs; } else buildFile = rel.split(path.sep).join('/');
  } else {
    buildFile = BUILD_FILES.find(f => fs.existsSync(path.join(root, f)));
    if (!buildFile) throw new Error(`no build file (${BUILD_FILES.join(' or ')}) in ${root}; pass -f <file>`);
  }

  const ignore = readIgnore(root);
  const excluded = makeFilter(ignore.rules);
  const keep = new Set([buildFile, ignore.name].filter(Boolean));
  const posix = process.platform !== 'win32';
  const chunks = [];
  let files = 0;

  const walk = (baseRoot, relDir, prefix, applyIgnore) => {
    const abs = path.join(baseRoot, relDir);
    for (const name of fs.readdirSync(abs).sort()) {
      const rel = relDir ? `${relDir}/${name}` : name;
      const full = path.join(abs, name);
      const st = fs.lstatSync(full);
      const isDir = st.isDirectory();
      if (applyIgnore) {
        if (!keep.has(rel) && excluded(rel, isDir)) continue;
        if (rel === '.tnc-build-secrets' || rel === '.tnc-build-contexts') continue;
      }
      const tarName = prefix ? `${prefix}/${rel}` : rel;
      const mtime = st.mtimeMs / 1000;
      if (st.isSymbolicLink()) {
        entry(chunks, { name: tarName, mode: 0o777, size: 0, mtime, type: '2', linkname: fs.readlinkSync(full).split(path.sep).join('/') });
      } else if (isDir) {
        entry(chunks, { name: `${tarName}/`, mode: posix ? st.mode : 0o755, size: 0, mtime, type: '5' });
        walk(baseRoot, rel, prefix, applyIgnore);
      } else if (st.isFile()) {
        const data = fs.readFileSync(full);
        entry(chunks, { name: tarName, mode: posix ? st.mode : 0o644, size: data.length, mtime, type: '0' }, data);
        if (!prefix) files++;
      }
    }
  };
  walk(root, '', '', true);
  if (external) {
    const data = fs.readFileSync(external);
    entry(chunks, { name: buildFile, mode: 0o644, size: data.length, mtime: Date.now() / 1000, type: '0' }, data);
  }
  for (const { id, data } of secrets) {
    entry(chunks, { name: `.tnc-build-secrets/${id}`, mode: 0o600, size: data.length, mtime: Date.now() / 1000, type: '0' }, data);
  }
  for (const [ctxName, ctxDir] of Object.entries(buildContexts)) {
    const ctxRoot = path.resolve(ctxDir);
    entry(chunks, { name: `.tnc-build-contexts/${ctxName}/`, mode: 0o755, size: 0, mtime: Date.now() / 1000, type: '5' });
    walk(ctxRoot, '', `.tnc-build-contexts/${ctxName}`, false);
  }
  chunks.push(Buffer.alloc(1024));
  return { tar: Buffer.concat(chunks), buildFile, files };
}

module.exports = { packContext, makeFilter, readIgnore, globToRegExp };
