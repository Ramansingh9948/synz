/*
  src/dock/cli/files.js — synz commands that move files and images as tar:

    cp [-a] [-L] SRC DEST       copy between a container and this machine
                                (one side is CONTAINER:PATH; "-" is a tar on stdin/stdout)
    container export [-o FILE] CONTAINER
    diff CONTAINER              files changed since the container was created
    save [-o FILE] IMAGE…       images to a tar (loads in any engine)
    load [-i FILE] [-q]         images from a tar
    import [-c CHANGE] [-m MSG] FILE|- [REPO[:TAG]]   root filesystem tar → image

  Tar is read and written in JavaScript, so it behaves the same on macOS,
  Linux and Windows.
*/

'use strict';

const fs = require('fs');
const path = require('path');
const { Readable, PassThrough } = require('stream');
const { EngineError, qs, enc } = require('./api');
const { parseArgs, UsageError } = require('./args');
const { entryHeader, pad, END, TarReader } = require('../image/tar');
const { safeRel } = require('../image/archive');
const { PATH_STAT_HEADER } = require('../api/wire');

const DIR_BIT = 2 ** 31;
const LINK_BIT = 2 ** 27;
const isDirMode = m => m >= DIR_BIT;
const isLinkMode = m => Math.floor(m / LINK_BIT) % 2 === 1;

// "web:/etc/hosts" → { container, path }; anything else (incl. C:\x) is local.
function splitSpec(s) {
  if (/^[A-Za-z]:[\\/]/.test(s)) return { local: s };
  const m = /^([a-zA-Z0-9][a-zA-Z0-9_.-]*):(.*)$/.exec(s);
  return m ? { container: m[1], path: m[2] || '/' } : { local: s };
}

async function containerStat(api, container, p) {
  try {
    const res = await api.stream('HEAD', `/containers/${enc(container)}/archive${qs({ path: p })}`);
    res.resume();
    const raw = res.headers[PATH_STAT_HEADER.toLowerCase()];
    return raw ? JSON.parse(Buffer.from(raw, 'base64').toString('utf8')) : null;
  } catch (e) {
    if (e instanceof EngineError && e.status === 404) return null;
    throw e;
  }
}

function lstatOrNull(p) { try { return fs.lstatSync(p); } catch (_) { return null; } }
function statOrNull(p) { try { return fs.statSync(p); } catch (_) { return null; } }

// No folder between root and target may be a symlink (a tar entry must not write through one).
function assertNoLinkParents(root, target) {
  const rel = path.relative(root, target);
  if (rel.startsWith('..') || path.isAbsolute(rel)) throw new Error(`refusing to write outside ${root}: ${target}`);
  let cur = root;
  for (const part of rel.split(path.sep).slice(0, -1)) {
    cur = path.join(cur, part);
    const st = lstatOrNull(cur);
    if (st && st.isSymbolicLink()) throw new Error(`refusing to write through the symlink ${cur}`);
  }
}

/*
  Extracts a tar stream into this machine. The tar's top entry (the copied
  file or folder, or "." for a folder's contents) lands at destRoot.
*/
async function extractLocal(source, destRoot) {
  const base = path.resolve(destRoot);
  const fixTimes = [];
  // "./x" (a folder's contents) → "x"; "name/x" (the entry itself) → "x"; null when unsafe
  const mapName = raw => {
    if (raw === '.' || raw.startsWith('./')) {
      const r = raw.replace(/^\.\/?/, '').replace(/\/+$/, '');
      return r === '' ? '' : safeRel(r);
    }
    const r = safeRel(raw);
    return r === null ? null : r.split('/').slice(1).join('/');
  };
  const reader = new TarReader(e => {
    const relTarget = mapName(e.name);
    if (relTarget === null) return null;
    const target = relTarget ? path.join(base, ...relTarget.split('/')) : base;
    assertNoLinkParents(path.dirname(base), target);
    if (e.type === '5') {
      fs.mkdirSync(target, { recursive: true });
      fixTimes.push([target, e.mtime]);
      return null;
    }
    fs.mkdirSync(path.dirname(target), { recursive: true });
    if (e.type === '2') {
      try { fs.unlinkSync(target); } catch (_) {}
      fs.symlinkSync(e.linkname, target);
      return null;
    }
    if (e.type === '1') {
      const src = mapName(e.linkname);
      if (src !== null) { try { fs.unlinkSync(target); } catch (_) {} fs.copyFileSync(src ? path.join(base, ...src.split('/')) : base, target); }
      return null;
    }
    if (e.type !== '0' && e.type !== '7') return null;
    if (lstatOrNull(target)?.isSymbolicLink()) fs.unlinkSync(target);
    const fd = fs.openSync(target, 'w', e.mode & 0o777 || 0o644);
    return {
      write: b => fs.writeSync(fd, b),
      end: () => { fs.closeSync(fd); try { fs.chmodSync(target, e.mode & 0o7777); fs.utimesSync(target, e.mtime, e.mtime); } catch (_) {} },
    };
  });
  for await (const chunk of source) reader.push(chunk);
  reader.end();
  for (const [p, t] of fixTimes.reverse()) { try { fs.utimesSync(p, t, t); } catch (_) {} }
}

// Tar of a local file or folder, its top entry named rootName ('' = the folder's contents).
function packLocal(src, rootName, { follow = false, keepOwner = false } = {}) {
  const top = path.resolve(src);
  async function* gen() {
    const visit = function* (abs, name, first) {
      const st = first && follow ? fs.statSync(abs) : fs.lstatSync(abs);
      const meta = { mode: st.mode, mtime: st.mtimeMs / 1000, uid: keepOwner ? st.uid : 0, gid: keepOwner ? st.gid : 0 };
      if (st.isSymbolicLink()) {
        yield* entryHeader({ ...meta, name, size: 0, type: '2', linkname: fs.readlinkSync(abs).split(path.sep).join('/') });
      } else if (st.isDirectory()) {
        yield* entryHeader({ ...meta, name: `${name}/`, size: 0, type: '5' });
        for (const child of fs.readdirSync(abs).sort()) yield* visit(path.join(abs, child), `${name}/${child}`, false);
      } else if (st.isFile()) {
        yield* entryHeader({ ...meta, name, size: st.size, type: '0' });
        const fd = fs.openSync(abs, 'r');
        try {
          const buf = Buffer.alloc(1 << 20);
          let n;
          while ((n = fs.readSync(fd, buf, 0, buf.length, null)) > 0) yield Buffer.from(buf.subarray(0, n));
        } finally { fs.closeSync(fd); }
        yield pad(st.size);
      }
    };
    yield* visit(top, rootName || '.', true);     // "." = the folder's contents, as "./child" entries
    yield END;
  }
  return Readable.from(gen());
}

const CP_USAGE = 'cp takes SRC DEST where at least one side is CONTAINER:PATH, e.g. synz cp web:/etc/nginx/nginx.conf ./ or synz cp c1:/app c2:/app';

// Rewrites an archive tar stream's top-level entry name for container-to-container cp.
function rewriteTarRoot(source, rootName, keepOwner = false) {
  const out = new PassThrough();
  const relFromArchive = raw => {
    if (raw === '.' || raw === './' || raw.startsWith('./')) {
      const r = raw.replace(/^\.\/?/, '').replace(/\/+$/, '');
      return r === '' ? '' : safeRel(r);
    }
    const r = safeRel(raw);
    return r === null ? null : r.split('/').slice(1).join('/');
  };
  const remap = raw => {
    const sub = relFromArchive(raw);
    if (sub === null) return null;
    return rootName ? (sub ? `${rootName}/${sub}` : rootName) : (sub || '.');
  };
  const reader = new TarReader(e => {
    const next = remap(e.name);
    if (next === null) return null;
    const name = e.type === '5' && !next.endsWith('/') ? `${next}/` : next;
    let linkname = e.linkname || '';
    if (e.type === '1' && linkname) {
      const remappedLink = remap(linkname);
      if (remappedLink !== null) linkname = remappedLink;
    }
    const meta = {
      name,
      mode: e.mode,
      mtime: e.mtime,
      uid: keepOwner ? (e.uid || 0) : 0,
      gid: keepOwner ? (e.gid || 0) : 0,
      size: e.type === '0' || e.type === '7' ? e.size : 0,
      type: e.type,
      linkname,
    };
    for (const h of entryHeader(meta)) out.write(h);
    if (e.type !== '0' && e.type !== '7') return null;
    return {
      write: b => out.write(b),
      end: () => { const p = pad(e.size); if (p.length) out.write(p); },
    };
  });
  (async () => {
    try {
      for await (const chunk of source) reader.push(chunk);
      reader.end();
      out.write(END);
      out.end();
    } catch (e) {
      out.destroy(e);
    }
  })();
  return out;
}

async function resolveContainerDest(api, c, destPath, srcIsDir, srcName, srcContents) {
  let dst = await containerStat(api, c, destPath);
  if (dst && isLinkMode(dst.mode) && dst.linkTarget) {
    const target = await containerStat(api, c, dst.linkTarget);
    if (target && isDirMode(target.mode)) dst = target;
  }
  if (dst && isDirMode(dst.mode)) {
    return { dir: destPath, rootName: srcIsDir && srcContents ? '' : srcName };
  }
  if (dst && srcIsDir) throw new UsageError(`cannot copy a directory to a file: ${destPath}`);
  if (!dst && /\/$/.test(destPath)) throw new UsageError(`destination directory ${destPath} does not exist in ${c}`);
  const dir = path.posix.dirname(path.posix.resolve('/', destPath));
  const parent = await containerStat(api, c, dir);
  if (!parent || !isDirMode(parent.mode)) throw new UsageError(`destination directory ${dir} does not exist in ${c}`);
  return { dir, rootName: path.posix.basename(destPath) };
}

async function cp(argv, { api, out, err }) {
  const { opts: o, args } = parseArgs(argv, {
    archive: { short: 'a', type: 'bool' }, 'follow-link': { short: 'L', type: 'bool' }, quiet: { short: 'q', type: 'bool' },
  });
  if (args.length !== 2) throw new UsageError(CP_USAGE);
  const [src, dest] = args.map(splitSpec);
  if (!src.container && !dest.container) throw new UsageError(CP_USAGE);

  if (src.container && dest.container) {
    let cpath = src.path;
    let st = await containerStat(api, src.container, cpath);
    if (!st) throw new EngineError(`Could not find the file ${cpath} in container ${src.container}`, 404);
    if (o['follow-link'] && isLinkMode(st.mode) && st.linkTarget) {
      cpath = st.linkTarget;
      st = await containerStat(api, src.container, cpath);
    }
    const srcContents = /\/\.$/.test(cpath);
    const srcDir = isDirMode(st.mode);
    const { dir, rootName } = await resolveContainerDest(api, dest.container, dest.path, srcDir, st.name, srcContents);
    const getRes = await api.stream('GET', `/containers/${enc(src.container)}/archive${qs({ path: cpath })}`);
    const body = rewriteTarRoot(getRes, rootName, o.archive);
    const putRes = await api.stream('PUT', `/containers/${enc(dest.container)}/archive${qs({ path: dir, copyUIDGID: o.archive })}`, body, { 'Content-Type': 'application/x-tar' });
    putRes.resume();
    if (!o.quiet && err.isTTY) err.write(`Successfully copied ${src.container}:${src.path} to ${dest.container}:${dest.path}\n`);
    return 0;
  }

  if (src.container) {
    let cpath = src.path;
    let st = await containerStat(api, src.container, cpath);
    if (!st) throw new EngineError(`Could not find the file ${cpath} in container ${src.container}`, 404);
    if (o['follow-link'] && isLinkMode(st.mode) && st.linkTarget) { cpath = st.linkTarget; st = await containerStat(api, src.container, cpath); }
    const res = await api.stream('GET', `/containers/${enc(src.container)}/archive${qs({ path: cpath })}`);
    if (dest.local === '-') {
      for await (const c of res) out.write(c);
      return 0;
    }
    const contents = /\/\.$/.test(cpath);
    const srcDir = isDirMode(st.mode);
    const target = path.resolve(dest.local);
    const tst = statOrNull(target);
    if (!tst && /[\\/]$/.test(dest.local) && !srcDir) throw new UsageError(`destination directory ${dest.local} does not exist`);
    if (tst && !tst.isDirectory() && srcDir) throw new UsageError(`cannot copy a directory to a file: ${dest.local}`);
    if (!tst && !statOrNull(path.dirname(target))) throw new UsageError(`destination directory ${path.dirname(target)} does not exist`);
    const root = tst?.isDirectory() && !(srcDir && contents) ? path.join(target, st.name) : target;
    await extractLocal(res, root);
    if (!o.quiet && err.isTTY) err.write(`Successfully copied ${st.size >= 0 ? st.size : 0}B to ${dest.local}\n`);
    return 0;
  }

  // this machine → container
  const c = dest.container;
  if (src.local === '-') {
    const dst = await containerStat(api, c, dest.path);
    if (!dst || !isDirMode(dst.mode)) throw new UsageError(`destination "${dest.path}" must be a directory when the source is a tar on stdin`);
    await (await api.stream('PUT', `/containers/${enc(c)}/archive${qs({ path: dest.path, copyUIDGID: o.archive })}`, process.stdin, { 'Content-Type': 'application/x-tar' })).resume();
    return 0;
  }
  const local = path.resolve(src.local);
  const lst = o['follow-link'] ? statOrNull(local) : lstatOrNull(local);
  if (!lst) throw new UsageError(`could not find ${src.local}`);
  const contents = /[\\/]\.$/.test(src.local);
  const { dir, rootName } = await resolveContainerDest(api, c, dest.path, lst.isDirectory(), path.basename(local), contents);
  const body = packLocal(local, rootName, { follow: o['follow-link'], keepOwner: o.archive });
  const res = await api.stream('PUT', `/containers/${enc(c)}/archive${qs({ path: dir, copyUIDGID: o.archive })}`, body, { 'Content-Type': 'application/x-tar' });
  res.resume();
  if (!o.quiet && err.isTTY) err.write(`Successfully copied ${src.local} to ${c}:${dest.path}\n`);
  return 0;
}

// Writes a tar response to -o FILE or stdout (never to a terminal).
async function toFileOrStdout(res, file, out, what) {
  if (!file && out.isTTY) throw new UsageError(`refusing to write ${what} to a terminal; use -o FILE or redirect the output`);
  const sink = file ? fs.createWriteStream(file) : out;
  for await (const c of res) if (!sink.write(c)) await new Promise(r => sink.once('drain', r));
  if (file) await new Promise((resolve, reject) => sink.end(err => (err ? reject(err) : resolve())));
}

async function exportCmd(argv, { api, out }) {
  const { opts: o, args } = parseArgs(argv, { output: { short: 'o', type: 'string' } });
  if (args.length !== 1) throw new UsageError('export takes one container, e.g. synz container export -o web.tar web');
  const res = await api.stream('GET', `/containers/${enc(args[0])}/export`);
  await toFileOrStdout(res, o.output, out, 'the export');
  return 0;
}

async function diff(argv, { api, out }) {
  const { args } = parseArgs(argv, {});
  if (args.length !== 1) throw new UsageError('diff takes one container');
  const list = await api.json('GET', `/containers/${enc(args[0])}/changes`) || [];
  for (const ch of list) out.write(`${['C', 'A', 'D'][ch.Kind]} ${ch.Path}\n`);
  return 0;
}

async function save(argv, { api, out }) {
  const { opts: o, args } = parseArgs(argv, { output: { short: 'o', type: 'string' } });
  if (!args.length) throw new UsageError('save needs at least one image, e.g. synz save -o app.tar myapp:1.0');
  const res = await api.stream('GET', `/images/get${qs({ names: args })}`);
  await toFileOrStdout(res, o.output, out, 'image data');
  return 0;
}

async function load(argv, { api, out }) {
  const { opts: o } = parseArgs(argv, { input: { short: 'i', type: 'string' }, quiet: { short: 'q', type: 'bool' } });
  if (!o.input && process.stdin.isTTY) throw new UsageError('load reads a tar: use -i FILE or pipe it in (synz load < app.tar)');
  const body = o.input ? fs.createReadStream(path.resolve(o.input)) : process.stdin;
  await api.progress('POST', `/images/load${qs({ quiet: o.quiet })}`, body, msg => { if (msg.stream) out.write(msg.stream); }, { 'Content-Type': 'application/x-tar' });
  return 0;
}

async function importCmd(argv, { api, out }) {
  const { opts: o, args } = parseArgs(argv, {
    change: { short: 'c', type: 'list' }, message: { short: 'm', type: 'string' }, platform: { type: 'string' },
  });
  if (!args.length || args.length > 2) throw new UsageError('import takes FILE|URL|- [REPO[:TAG]], e.g. synz import rootfs.tar myimage:1');
  const [src, ref] = args;
  const isUrl = /^https?:\/\//i.test(src);
  if (src === '-' && process.stdin.isTTY) throw new UsageError('import - reads a tar from stdin; pipe one in');
  let repo;
  let tag;
  if (ref) {
    const slash = ref.lastIndexOf('/');
    const colon = ref.lastIndexOf(':');
    [repo, tag] = colon > slash ? [ref.slice(0, colon), ref.slice(colon + 1)] : [ref, 'latest'];
  }
  const body = isUrl ? null : (src === '-' ? process.stdin : fs.createReadStream(path.resolve(src)));
  const headers = isUrl ? {} : { 'Content-Type': 'application/x-tar' };
  let id = null;
  await api.progress('POST', `/images/create${qs({ fromSrc: isUrl ? src : '-', repo, tag, changes: o.change, message: o.message, platform: o.platform })}`,
    body, msg => { if (msg.status) id = msg.status; }, headers);
  if (id) out.write(`${id}\n`);
  return 0;
}

module.exports = { cp, exportCmd, diff, save, load, import: importCmd, splitSpec, extractLocal, packLocal };
