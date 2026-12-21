/*
  src/dock/runtime/userns.js — userns-remap: the root of a container is not
  root on this machine.

  With `synz dock config --userns-remap default` (or a user name) every
  container gets its own user namespace whose ids 0…65535 are host ids
  base…base+65535, taken from /etc/subuid and /etc/subgid ("default" adds a
  range for the user tnc-remap when there is none). A process that escapes
  the container is an unprivileged user on the host, and files it creates on
  bind mounts belong to that range.

  How the pieces fit:
    layers     unpacked once more per range, owners moved into it
               (tnc-shim idshift … to), under layers-<base>/
    upper dir  owned by the range's root, so the container can write /
    volumes    new named volumes are given to the range's root
    commit, export, cp out   owners moved back (… from), so images and tars
               look the same as without remap
    cp in      owners moved into the range
  Not remapped: --userns=host containers, --privileged and host-namespace
  containers (which need --userns=host, as with other engines), and builds.

  Native Linux as root only: the MicroVM and WSL already keep containers
  away from this machine, and rootless mode is a user namespace itself.
*/

'use strict';

const fs = require('fs');

const DEFAULT_USER = 'tnc-remap';
const RANGE = 65536;

function remapSetting(cfg = require('../config').effective()) {
  const v = (process.env.SYNZ_USERNS_REMAP || process.env.SYNZ_DOCK_USERNS_REMAP || process.env.TNC_DOCK_USERNS_REMAP) ?? cfg.usernsRemap ?? '';
  return String(v).trim();
}

// "name:start:count" lines of /etc/subuid or /etc/subgid.
function parseSubIds(text) {
  return String(text || '').split('\n').map(l => l.trim()).filter(l => l && !l.startsWith('#')).map(l => {
    const [name, start, count] = l.split(':');
    return { name, start: Number(start), count: Number(count) };
  }).filter(r => r.name && Number.isInteger(r.start) && Number.isInteger(r.count) && r.count > 0);
}

// The first free start for a RANGE-sized block above every existing one (at least 100000).
function freeStart(ranges) {
  return Math.max(100000, ...ranges.map(r => r.start + r.count));
}

/*
  The range for setting ("default", "user" or "user:group") as
  { uid, gid, size, user }, adding the default user's lines when missing.
  files: paths of the subuid/subgid files (tests point them elsewhere).
*/
function resolveRemap(setting, { subuid = '/etc/subuid', subgid = '/etc/subgid', write = true } = {}) {
  if (!setting || setting === 'off' || setting === 'false') return null;
  const [userPart, groupPart] = setting.split(':');
  const user = userPart === 'default' ? DEFAULT_USER : userPart;
  const group = groupPart || user;
  const pick = (file, name) => {
    const text = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
    const ranges = parseSubIds(text);
    const mine = ranges.find(r => r.name === name && r.count >= RANGE);
    if (mine) return mine.start;
    if (userPart !== 'default' || !write) {
      throw Object.assign(new Error(`userns-remap: ${name} has no range of ${RANGE} ids in ${file}; add one (sudo usermod --add-subuids 200000-265535 --add-subgids 200000-265535 ${name}) or use --userns-remap default`), { statusCode: 500 });
    }
    const start = freeStart(ranges);
    fs.appendFileSync(file, `${text && !text.endsWith('\n') ? '\n' : ''}${name}:${start}:${RANGE}\n`);
    return start;
  };
  const uid = pick(subuid, user);
  const gid = pick(subgid, group);
  return { uid, gid, size: RANGE, user };
}

// OCI id mappings for a range.
function idMappings(r) {
  return {
    uidMappings: [{ containerID: 0, hostID: r.uid, size: r.size }],
    gidMappings: [{ containerID: 0, hostID: r.gid, size: r.size }],
  };
}

function shiftId(id, base, size, to) {
  if (to) return base + (id < size ? id : Math.min(65534, size - 1));
  return id >= base && id < base + size ? id - base : 65534;
}

/*
  A streaming tar rewriter: owner ids of every entry moved into (to) or out of
  the range (ustar header fields and PAX uid/gid records); asRoot: every
  entry owned by the container's root first (cp without -a). User and group
  names are dropped, so the extracting tar uses the ids. push(chunk) returns
  the bytes ready to pass on; end() the rest.
*/
function tarShifter(r, to, { asRoot = false } = {}) {
  const map = (u, g) => [shiftId(asRoot ? 0 : u, r.uid, r.size, to), shiftId(asRoot ? 0 : g, r.gid, r.size, to)];
  let buf = Buffer.alloc(0);
  let skip = 0;            // file data bytes (padded) still to pass through untouched
  let pax = null;          // collecting a PAX header's data: { header, size, data: [] }
  const octal = (b, off, len) => parseInt(b.subarray(off, off + len).toString('latin1').replace(/\0.*$/s, '').trim() || '0', 8);
  const setOctal = (b, off, len, v) => b.write(v.toString(8).padStart(len - 1, '0') + '\0', off, len, 'latin1');
  const checksum = h => {
    h.fill(0x20, 148, 156);
    let sum = 0;
    for (let i = 0; i < 512; i++) sum += h[i];
    h.write(sum.toString(8).padStart(6, '0') + '\0 ', 148, 8, 'latin1');
  };
  // PAX records are "<length> key=value\n", the length counting itself
  const rewritePax = data => {
    const out = [];
    let i = 0;
    while (i < data.length) {
      const sp = data.indexOf(0x20, i);
      if (sp === -1) break;
      const len = Number(data.subarray(i, sp).toString('latin1'));
      if (!len) break;
      const rec = data.subarray(sp + 1, i + len - 1).toString('utf8');
      i += len;
      const eq = rec.indexOf('=');
      const key = rec.slice(0, eq);
      let val = rec.slice(eq + 1);
      if (key === 'uname' || key === 'gname') continue;
      if (key === 'uid') val = String(map(Number(val), 0)[0]);
      else if (key === 'gid') val = String(map(0, Number(val))[1]);
      const body = Buffer.from(`${key}=${val}\n`);
      let n = body.length + 2;
      while (String(n).length + 1 + body.length !== n) n = String(n).length + 1 + body.length;
      out.push(Buffer.from(`${n} `), body);
    }
    return Buffer.concat(out);
  };
  const blocks = n => Math.ceil(n / 512) * 512;

  function push(chunk) {
    buf = buf.length ? Buffer.concat([buf, chunk]) : chunk;
    const out = [];
    for (;;) {
      if (skip > 0) {
        const n = Math.min(skip, buf.length);
        if (!n) break;
        out.push(buf.subarray(0, n));
        buf = buf.subarray(n);
        skip -= n;
        continue;
      }
      if (pax) {
        const need = blocks(pax.size);
        if (buf.length < need) break;
        const data = rewritePax(buf.subarray(0, pax.size));
        buf = buf.subarray(need);
        setOctal(pax.header, 124, 12, data.length);
        checksum(pax.header);
        out.push(pax.header, data, Buffer.alloc(blocks(data.length) - data.length));
        pax = null;
        continue;
      }
      if (buf.length < 512) break;
      const h = Buffer.from(buf.subarray(0, 512));
      buf = buf.subarray(512);
      if (h.every(b => b === 0)) { out.push(h); continue; }
      const type = String.fromCharCode(h[156] || 0x30);
      const size = octal(h, 124, 12);
      const [u, g] = map(octal(h, 108, 8), octal(h, 116, 8));
      setOctal(h, 108, 8, u);
      setOctal(h, 116, 8, g);
      if (h.subarray(257, 262).toString('latin1') === 'ustar') { h.fill(0, 265, 297); h.fill(0, 297, 329); }
      checksum(h);
      if (type === 'x') { pax = { header: h, size }; continue; }
      out.push(h);
      skip = blocks(size);
    }
    return out.length ? Buffer.concat(out) : Buffer.alloc(0);
  }
  return { push, end: () => { const rest = buf; buf = Buffer.alloc(0); return rest; } };
}

// An async iterable of tar chunks with owners moved.
async function* shiftTarStream(source, r, to, opts) {
  const t = tarShifter(r, to, opts);
  for await (const chunk of source) {
    const b = t.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    if (b.length) yield b;
  }
  const rest = t.end();
  if (rest.length) yield rest;
}

// A sink ({ write, end, … }) that receives tar bytes and passes them on with owners moved.
function shiftTarSink(sink, r, to) {
  const t = tarShifter(r, to);
  return {
    ...sink,
    write: d => { const b = t.push(Buffer.isBuffer(d) ? d : Buffer.from(d)); return b.length ? sink.write(b) : true; },
    end: () => { const rest = t.end(); if (rest.length) sink.write(rest); return sink.end(); },
  };
}

module.exports = { remapSetting, resolveRemap, parseSubIds, freeStart, idMappings, shiftId, tarShifter, shiftTarStream, shiftTarSink, DEFAULT_USER, RANGE };
