/*
  src/dock/build/remote.js — Fetches remote build contexts (HTTP tar/Dockerfile or Git repo).
*/

'use strict';

const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
const { entryHeader, pad, END } = require('../image/tar');
const { BUILD_FILE } = require('../api/wire');

const ARCHIVE_MAGIC = [
  [0x1f, 0x8b],                   // gzip
  [0x42, 0x5a, 0x68],             // bzip2
  [0xfd, 0x37, 0x7a, 0x58, 0x5a], // xz
  [0x28, 0xb5, 0x2f, 0xfd],       // zstd
];

function isTarOrCompressed(buf) {
  if (ARCHIVE_MAGIC.some(m => buf.length >= m.length && m.every((b, i) => buf[i] === b))) return true;
  if (buf.length >= 263 && buf.subarray(257, 262).toString('ascii') === 'ustar') return true;
  return false;
}

function httpError(status, message) {
  const err = new Error(message);
  err.statusCode = status;
  return err;
}

function parseGitRemote(raw) {
  const hash = raw.indexOf('#');
  const url = hash === -1 ? raw : raw.slice(0, hash);
  const frag = hash === -1 ? '' : raw.slice(hash + 1);
  const colon = frag.indexOf(':');
  const ref = colon === -1 ? frag : frag.slice(0, colon);
  const subdir = colon === -1 ? '' : frag.slice(colon + 1);
  const isGit = /^git:\/\//i.test(url) || /\.git$/i.test(url) || hash !== -1;
  return { isGit, url, ref, subdir };
}

// Packs a directory (excluding .git) into a tar file on disk.
function packDirToTar(dir, outFile) {
  const out = fs.openSync(outFile, 'w');
  try {
    const visit = (abs, rel) => {
      const st = fs.lstatSync(abs);
      const meta = { mode: st.mode, mtime: st.mtimeMs / 1000, uid: 0, gid: 0 };
      if (st.isSymbolicLink()) {
        for (const h of entryHeader({ ...meta, name: rel, size: 0, type: '2', linkname: fs.readlinkSync(abs).split(path.sep).join('/') })) {
          fs.writeSync(out, h);
        }
      } else if (st.isDirectory()) {
        if (rel) {
          for (const h of entryHeader({ ...meta, name: `${rel}/`, size: 0, type: '5' })) fs.writeSync(out, h);
        }
        for (const name of fs.readdirSync(abs).sort()) {
          if (name === '.git') continue;
          visit(path.join(abs, name), rel ? `${rel}/${name}` : name);
        }
      } else if (st.isFile()) {
        for (const h of entryHeader({ ...meta, name: rel, size: st.size, type: '0' })) fs.writeSync(out, h);
        const fd = fs.openSync(abs, 'r');
        try {
          const buf = Buffer.alloc(1 << 20);
          let n;
          while ((n = fs.readSync(fd, buf, 0, buf.length, null)) > 0) fs.writeSync(out, buf, 0, n);
        } finally {
          fs.closeSync(fd);
        }
        const p = pad(st.size);
        if (p.length) fs.writeSync(out, p);
      }
    };
    visit(dir, '');
    fs.writeSync(out, END);
  } finally {
    fs.closeSync(out);
  }
}

function packSingleDockerfile(buf, outFile, fileName = BUILD_FILE) {
  const out = fs.openSync(outFile, 'w');
  try {
    const meta = { mode: 0o644, mtime: Date.now() / 1000, uid: 0, gid: 0 };
    for (const h of entryHeader({ ...meta, name: fileName, size: buf.length, type: '0' })) fs.writeSync(out, h);
    fs.writeSync(out, buf);
    const p = pad(buf.length);
    if (p.length) fs.writeSync(out, p);
    fs.writeSync(out, END);
  } finally {
    fs.closeSync(out);
  }
}

function runGit(args, cwd) {
  const r = spawnSync('git', args, { cwd, encoding: 'utf8', env: { ...process.env, GIT_TERMINAL_PROMPT: '0' } });
  if (r.error) throw httpError(500, `git is required for remote git builds (${r.error.message})`);
  if (r.status !== 0) throw httpError(400, `git ${args[0]} failed: ${(r.stderr || r.stdout || '').trim()}`);
}

async function fetchRemoteContext(remote, outFile, { buildFile = BUILD_FILE } = {}) {
  if (!/^(https?|git):\/\//i.test(remote)) {
    throw httpError(400, `unsupported remote build context URL: ${remote}`);
  }
  const parsed = parseGitRemote(remote);
  if (parsed.isGit) {
    const work = `${outFile}.git`;
    fs.mkdirSync(work, { recursive: true });
    try {
      const cloneArgs = ['clone', '--depth', '1'];
      if (parsed.ref && !/^[0-9a-f]{7,40}$/i.test(parsed.ref)) cloneArgs.push('--branch', parsed.ref);
      cloneArgs.push(parsed.url, work);
      runGit(cloneArgs);
      if (parsed.ref && /^[0-9a-f]{7,40}$/i.test(parsed.ref)) {
        runGit(['fetch', '--depth', '1', 'origin', parsed.ref], work);
        runGit(['checkout', 'FETCH_HEAD'], work);
      }
      const ctxDir = parsed.subdir ? path.resolve(work, parsed.subdir) : work;
      const rel = path.relative(work, ctxDir);
      if (rel.startsWith('..') || path.isAbsolute(rel) || !fs.existsSync(ctxDir) || !fs.statSync(ctxDir).isDirectory()) {
        throw httpError(400, `remote git subdirectory "${parsed.subdir}" was not found`);
      }
      packDirToTar(ctxDir, outFile);
      return;
    } finally {
      fs.rmSync(work, { recursive: true, force: true });
    }
  }

  const res = await fetch(remote, { redirect: 'follow' });
  if (!res.ok) throw httpError(res.status === 404 ? 404 : 502, `fetching remote build context failed: HTTP ${res.status}`);
  const buf = Buffer.from(await res.arrayBuffer());
  const ct = (res.headers.get('content-type') || '').toLowerCase();
  if (isTarOrCompressed(buf) || /application\/(x-tar|gzip|x-gzip|x-xz|x-bzip2|zstd|octet-stream)/.test(ct)) {
    fs.writeFileSync(outFile, buf);
  } else {
    packSingleDockerfile(buf, outFile, buildFile || BUILD_FILE);
  }
}

module.exports = { fetchRemoteContext, parseGitRemote, isTarOrCompressed, packDirToTar, packSingleDockerfile };
