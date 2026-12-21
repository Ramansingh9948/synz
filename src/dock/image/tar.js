/*
  src/dock/image/tar.js — Minimal tar writer and streaming reader (pure JavaScript).

  Writer: ustar headers, with a pax record for names or link targets longer
  than 100 bytes. Used for build contexts, image save and cp.
  Reader: ustar, pax ("x" path/linkpath/size) and GNU long names ("L"/"K");
  entries are handed out as they arrive, so large layers never sit in memory.
*/

'use strict';

/* ── writer ─────────────────────────────────────────────────────────────── */

function octal(n, len) { return n.toString(8).padStart(len - 1, '0') + '\0'; }

function header({ name, mode, size, mtime, type, linkname = '', uid = 0, gid = 0 }) {
  const b = Buffer.alloc(512);
  b.write(name, 0, 100, 'utf8');
  b.write(octal(mode & 0o7777, 8), 100);
  b.write(octal(uid, 8), 108);
  b.write(octal(gid, 8), 116);
  b.write(octal(size, 12), 124);
  b.write(octal(Math.floor(mtime), 12), 136);
  b.write('        ', 148);
  b.write(type, 156);
  b.write(linkname, 157, 100, 'utf8');
  b.write('ustar\0', 257);
  b.write('00', 263);
  let sum = 0;
  for (const x of b) sum += x;
  b.write(octal(sum, 7) + ' ', 148);
  return b;
}

function pad(len) { return Buffer.alloc((512 - (len % 512)) % 512); }

function paxRecord(key, value) {
  const body = ` ${key}=${value}\n`;
  const bodyLen = Buffer.byteLength(body);
  let len = bodyLen + 1;
  while (String(len).length + bodyLen !== len) len = String(len).length + bodyLen;   // the length counts its own digits
  return `${len}${body}`;
}

// The header blocks for one entry (a pax record first when a name is too long).
function entryHeader(e) {
  const out = [];
  const long = Buffer.byteLength(e.name) > 100 || Buffer.byteLength(e.linkname || '') > 100;
  if (long) {
    const pax = Buffer.from(paxRecord('path', e.name) + (e.linkname ? paxRecord('linkpath', e.linkname) : ''));
    out.push(header({ name: 'PaxHeader', mode: 0o644, size: pax.length, mtime: e.mtime, type: 'x' }), pax, pad(pax.length));
  }
  out.push(header({ ...e, name: e.name.slice(0, 100), linkname: (e.linkname || '').slice(0, 100) }));
  return out;
}

// Appends one entry (header, data, padding) to chunks.
function entry(chunks, e, data) {
  chunks.push(...entryHeader(e));
  if (data) chunks.push(data, pad(data.length));
}

const END = Buffer.alloc(1024);

/* ── reader ─────────────────────────────────────────────────────────────── */

function readString(b, off, len) {
  const s = b.subarray(off, off + len);
  const nul = s.indexOf(0);
  return s.subarray(0, nul === -1 ? s.length : nul).toString('utf8');
}

function readOctal(b, off, len) {
  if (b[off] & 0x80) {   // base-256 (large files)
    let n = 0;
    for (let i = off + 1; i < off + len; i++) n = n * 256 + b[i];
    return n;
  }
  const s = readString(b, off, len).trim();
  return s ? parseInt(s, 8) : 0;
}

function parsePax(buf) {
  const out = {};
  let i = 0;
  while (i < buf.length) {
    const sp = buf.indexOf(0x20, i);
    if (sp === -1) break;
    const len = parseInt(buf.subarray(i, sp).toString('utf8'), 10);
    if (!len) break;
    const rec = buf.subarray(sp + 1, i + len - 1).toString('utf8');
    const eq = rec.indexOf('=');
    if (eq !== -1) out[rec.slice(0, eq)] = rec.slice(eq + 1);
    i += len;
  }
  return out;
}

/*
  Streaming reader. onEntry(e) gets { name, type, size, mode, linkname, mtime }
  and returns an object { write(buf), end() } to receive the data, or null to
  skip it. Feed chunks with push(); call end() at the end of input.
*/
class TarReader {
  constructor(onEntry) {
    this.onEntry = onEntry;
    this.buf = Buffer.alloc(0);
    this.state = 'header';
    this.remaining = 0;
    this.padding = 0;
    this.sink = null;
    this.meta = {};
    this.metaKind = null;
    this.metaBufs = [];
    this.done = false;
  }

  push(chunk) {
    this.buf = this.buf.length ? Buffer.concat([this.buf, chunk]) : chunk;
    for (;;) {
      if (this.done) { this.buf = Buffer.alloc(0); return; }
      if (this.state === 'header') {
        if (this.buf.length < 512) return;
        const h = this.buf.subarray(0, 512);
        this.buf = this.buf.subarray(512);
        if (h.every(x => x === 0)) { this.done = true; continue; }
        this._header(h);
      } else if (this.state === 'data') {
        if (this.remaining > 0) {
          if (!this.buf.length) return;
          const n = Math.min(this.remaining, this.buf.length);
          const part = this.buf.subarray(0, n);
          this.buf = this.buf.subarray(n);
          this.remaining -= n;
          if (this.metaKind) this.metaBufs.push(part);
          else if (this.sink) this.sink.write(part);
          if (this.remaining > 0) return;
        }
        if (this.buf.length < this.padding) return;
        this.buf = this.buf.subarray(this.padding);
        this._finishEntry();
        this.state = 'header';
      }
    }
  }

  _header(h) {
    let name = readString(h, 0, 100);
    const prefix = readString(h, 345, 155);
    if (prefix && readString(h, 257, 6).startsWith('ustar')) name = `${prefix}/${name}`;
    const type = String.fromCharCode(h[156] || 0x30);
    let size = readOctal(h, 124, 12);
    const e = { name, type: type === '\0' ? '0' : type, size, mode: readOctal(h, 100, 8), uid: readOctal(h, 108, 8), gid: readOctal(h, 116, 8), linkname: readString(h, 157, 100), mtime: readOctal(h, 136, 12) };
    this.remaining = size;
    this.padding = (512 - (size % 512)) % 512;
    this.state = 'data';
    if (['x', 'L', 'K', 'g'].includes(e.type)) {
      this.metaKind = e.type;
      this.metaBufs = [];
      return;
    }
    if (this.meta.path) e.name = this.meta.path;
    if (this.meta.linkpath) e.linkname = this.meta.linkpath;
    if (this.meta.size) { e.size = Number(this.meta.size); this.remaining = e.size; this.padding = (512 - (e.size % 512)) % 512; }
    this.meta = {};
    this.metaKind = null;
    this.sink = this.onEntry(e) || null;
  }

  _finishEntry() {
    if (this.metaKind) {
      const data = Buffer.concat(this.metaBufs);
      if (this.metaKind === 'x') Object.assign(this.meta, parsePax(data));
      else if (this.metaKind === 'L') this.meta.path = readString(data, 0, data.length);
      else if (this.metaKind === 'K') this.meta.linkpath = readString(data, 0, data.length);
      this.metaKind = null;
      this.metaBufs = [];
      return;
    }
    if (this.sink) this.sink.end();
    this.sink = null;
  }

  end() {
    if (this.state === 'data' && this.remaining > 0) throw new Error('unexpected end of tar archive');
  }
}

module.exports = { header, pad, paxRecord, entry, entryHeader, END, TarReader };
