/*
  src/dock/runtime/logs.js — json-file logs written by tnc-shim.

  Each line: {"log":"...","stream":"stdout|stderr","time":"RFC3339Nano"}
  The file lives on the user's disk, so the host reads it directly — no
  round trip to the Linux side, and logs survive container removal until rm.
*/

'use strict';

const fs = require('fs');

const STREAM_ID = { stdin: 0, stdout: 1, stderr: 2 };

// 8-byte multiplexing header used by engine API clients for non-TTY streams.
function muxFrame(stream, payload) {
  const header = Buffer.alloc(8);
  header[0] = STREAM_ID[stream] ?? 1;
  header.writeUInt32BE(payload.length, 4);
  return Buffer.concat([header, payload]);
}

function parseLine(line) {
  try {
    const e = JSON.parse(line);
    return typeof e.log === 'string' ? e : null;
  } catch (_) {
    return null;
  }
}

function timeMs(rfc3339) {
  return Date.parse(rfc3339);
}

function readEntries(file, { since = 0, until = Infinity, tail = 'all' } = {}) {
  let text = '';
  try { text = fs.readFileSync(file, 'utf8'); } catch (_) { return { entries: [], offset: 0 }; }
  // rotated files (json.log.N … json.log.1) hold older lines
  let older = '';
  for (let i = 20; i >= 1; i--) {
    try { older += fs.readFileSync(`${file}.${i}`, 'utf8'); } catch (_) {}
  }
  let entries = (older + text).split('\n').filter(Boolean).map(parseLine).filter(Boolean)
    .filter(e => { const t = timeMs(e.time); return t >= since && t <= until; });
  const n = tail === 'all' || tail === undefined ? NaN : parseInt(tail, 10);
  if (Number.isInteger(n) && n >= 0) entries = n === 0 ? [] : entries.slice(-n);
  return { entries, offset: Buffer.byteLength(text) };
}

/*
  Calls onEntry for every new entry appended after `offset`, polling the file.
  Resolves when shouldStop() returns true and the file is fully drained, or
  when the returned cancel() is called.

  Reads go through an open fd, so lines stay readable after the file is
  unlinked (AutoRemove deletes the container dir right after 'die'). Call
  pin() synchronously when the writer is about to go away, so the fd is open
  even if no poll has run since the file appeared.
*/
function follow(file, offset, onEntry, shouldStop, interval = 100) {
  let cancelled = false;
  let partial = '';
  let pos = offset;
  let fd = null;
  let ino = null;
  const open = () => {
    try {
      fd = fs.openSync(file, 'r');
      ino = fs.fstatSync(fd).ino;
    } catch (_) { fd = null; }
    return fd !== null;
  };
  const close = () => { if (fd !== null) { try { fs.closeSync(fd); } catch (_) {} fd = null; } };
  const pin = () => { if (fd === null && !cancelled) open(); };
  const done = (async () => {
    try {
      while (!cancelled) {
        const stopping = shouldStop();
        if (fd === null) open();
        let size = 0;
        if (fd !== null) {
          size = fs.fstatSync(fd).size;
          if (size < pos) { pos = 0; partial = ''; }   // truncated in place
        }
        if (size > pos) {
          const buf = Buffer.alloc(size - pos);
          fs.readSync(fd, buf, 0, buf.length, pos);
          pos = size;
          const text = partial + buf.toString('utf8');
          const lines = text.split('\n');
          partial = lines.pop();
          for (const l of lines) {
            const e = l && parseLine(l);
            if (e) onEntry(e);
          }
          continue;
        }
        // drained this fd: if the path now names a new file (rotated), continue from its start
        let cur = null;
        try { cur = fs.statSync(file).ino; } catch (_) {}
        if (fd !== null && cur !== null && cur !== ino) { close(); pos = 0; partial = ''; continue; }
        if (stopping) return;
        await new Promise(r => setTimeout(r, interval));
      }
    } finally {
      close();
    }
  })();
  return { done, pin, cancel: () => { cancelled = true; } };
}

function formatEntry(e, { timestamps = false } = {}) {
  return Buffer.from((timestamps ? `${e.time} ` : '') + e.log, 'utf8');
}

module.exports = { muxFrame, readEntries, follow, formatEntry, timeMs };
