/*
  src/dock/api/websocket.js — the server side of RFC 6455, enough for streams.

  Used by GET /containers/{id}/attach/ws (the engine API's WebSocket attach)
  and by the dashboard's terminal. Text and binary frames, fragmentation,
  ping/pong and close; no extensions. accept() writes the 101 response on a
  socket from an HTTP 'upgrade' event and returns a small duplex wrapper.
*/

'use strict';

const crypto = require('crypto');
const { EventEmitter } = require('events');

const GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const MAX_MESSAGE = 16 << 20;

function isUpgrade(req) {
  return /websocket/i.test(req.headers.upgrade || '') && !!req.headers['sec-websocket-key'];
}

function acceptKey(key) {
  return crypto.createHash('sha1').update(key + GUID).digest('base64');
}

// One frame; server frames are never masked.
function frame(opcode, payload) {
  const data = Buffer.isBuffer(payload) ? payload : Buffer.from(String(payload));
  let head;
  if (data.length < 126) head = Buffer.from([0x80 | opcode, data.length]);
  else if (data.length < 65536) { head = Buffer.alloc(4); head[0] = 0x80 | opcode; head[1] = 126; head.writeUInt16BE(data.length, 2); }
  else { head = Buffer.alloc(10); head[0] = 0x80 | opcode; head[1] = 127; head.writeBigUInt64BE(BigInt(data.length), 2); }
  return Buffer.concat([head, data]);
}

/*
  Parses as many complete frames as buf holds.
  Returns { frames: [{ fin, opcode, payload }], rest } or throws on a protocol error.
*/
function parseFrames(buf, { requireMask = true } = {}) {
  const frames = [];
  let off = 0;
  while (buf.length - off >= 2) {
    const b0 = buf[off], b1 = buf[off + 1];
    const masked = (b1 & 0x80) !== 0;
    if (requireMask && !masked) throw new Error('client frames must be masked');
    let len = b1 & 0x7f;
    let p = off + 2;
    if (len === 126) { if (buf.length < p + 2) break; len = buf.readUInt16BE(p); p += 2; }
    else if (len === 127) { if (buf.length < p + 8) break; const big = buf.readBigUInt64BE(p); if (big > BigInt(MAX_MESSAGE)) throw new Error('frame too large'); len = Number(big); p += 8; }
    if (len > MAX_MESSAGE) throw new Error('frame too large');
    const maskAt = p;
    if (masked) p += 4;
    if (buf.length < p + len) break;
    let payload = buf.subarray(p, p + len);
    if (masked) {
      const mask = buf.subarray(maskAt, maskAt + 4);
      payload = Buffer.from(payload);
      for (let i = 0; i < payload.length; i++) payload[i] ^= mask[i & 3];
    }
    frames.push({ fin: (b0 & 0x80) !== 0, opcode: b0 & 0x0f, payload });
    off = p + len;
  }
  return { frames, rest: buf.subarray(off) };
}

/*
  Completes the handshake. protocol: the subprotocol to echo back (or null).
  Returns an EventEmitter: 'message' (Buffer, isBinary), 'close'; and
  send(data, binary), close(code).
*/
function accept(req, socket, head = Buffer.alloc(0), { protocol = null } = {}) {
  const headers = [
    'HTTP/1.1 101 Switching Protocols',
    'Upgrade: websocket',
    'Connection: Upgrade',
    `Sec-WebSocket-Accept: ${acceptKey(req.headers['sec-websocket-key'])}`,
  ];
  if (protocol) headers.push(`Sec-WebSocket-Protocol: ${protocol}`);
  socket.write(headers.join('\r\n') + '\r\n\r\n');
  socket.setNoDelay?.(true);

  const ws = new EventEmitter();
  let buf = Buffer.from(head);
  let parts = [];
  let partOpcode = 0;
  let closed = false;
  const finish = () => { if (closed) return; closed = true; ws.emit('close'); };

  ws.send = (data, binary = Buffer.isBuffer(data)) => {
    if (closed || socket.destroyed) return false;
    return socket.write(frame(binary ? 0x2 : 0x1, data));
  };
  ws.close = (code = 1000) => {
    if (!closed && !socket.destroyed) {
      const b = Buffer.alloc(2);
      b.writeUInt16BE(code);
      socket.write(frame(0x8, b));
      socket.end();
    }
    finish();
  };
  ws.socket = socket;

  const onData = chunk => {
    buf = buf.length ? Buffer.concat([buf, chunk]) : chunk;
    let parsed;
    try { parsed = parseFrames(buf); } catch (_) { ws.close(1002); socket.destroy(); return; }
    buf = Buffer.from(parsed.rest);
    for (const f of parsed.frames) {
      if (f.opcode === 0x8) { ws.close(1000); return; }
      if (f.opcode === 0x9) { socket.write(frame(0xA, f.payload)); continue; }
      if (f.opcode === 0xA) continue;
      if (f.opcode === 0x1 || f.opcode === 0x2) { partOpcode = f.opcode; parts = [f.payload]; }
      else if (f.opcode === 0x0) parts.push(f.payload);
      else continue;
      if (f.fin) {
        const msg = Buffer.concat(parts);
        parts = [];
        ws.emit('message', msg, partOpcode === 0x2);
      }
    }
  };
  socket.on('data', onData);
  // HTTP server sockets allow half-open connections: close ours when the peer hangs up
  socket.on('end', () => { if (!socket.destroyed) socket.end(); finish(); });
  socket.on('close', finish);
  socket.on('error', finish);
  socket.resume();      // an upgraded socket may arrive paused (the API server pauses it until a handler attaches)
  if (buf.length) setImmediate(() => onData(Buffer.alloc(0)));
  return ws;
}

module.exports = { accept, isUpgrade, acceptKey, frame, parseFrames };
