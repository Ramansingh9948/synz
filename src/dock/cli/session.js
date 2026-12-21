/*
  src/dock/cli/session.js — connects this terminal to a container or exec stream.

  TTY sessions put the local terminal in raw mode, forward resizes, and detach
  on Ctrl-P Ctrl-Q. Non-TTY sessions split the multiplexed stream into stdout
  and stderr and forward stdin until it ends.
*/

'use strict';

const { demuxer } = require('./api');
const foreground = require('../../core/foreground');

const DETACH = Buffer.from([0x10, 0x11]);   // Ctrl-P Ctrl-Q

/*
  conn: { socket, tty } from DockApi.hijack()
  stdin: forward local stdin; resize(h, w): called with the terminal size
  Resolves { detached } when the stream ends.
*/
function pipeSession(conn, { stdin = false, resize = null } = {}) {
  const { socket, tty } = conn;
  const input = process.stdin;
  const raw = tty && stdin && input.isTTY;
  let detached = false;
  let lastByte = null;

  return new Promise(resolve => {
    let done = false;
    // once: 'end' and 'close' both come, and by the second the caller may already be
    // reading the terminal again (the synz shell's next prompt), which a second
    // pause / raw-mode change would cut off
    const cleanup = () => {
      if (done) return;
      done = true;
      if (raw) { try { input.setRawMode(false); } catch (_) {} }
      if (raw) foreground.leave();
      input.removeListener('data', onInput);
      input.removeListener('end', onEnd);
      input.pause();
      process.stdout.removeListener('resize', onResize);
    };
    const onEnd = () => { if (typeof socket.end === 'function') socket.end(); };
    const onInput = d => {
      if (raw) {
        // detach sequence, possibly split across two reads
        const seq = lastByte !== null ? Buffer.concat([Buffer.from([lastByte]), d]) : d;
        if (seq.includes(DETACH)) {
          detached = true;
          process.stderr.write('\r\nread escape sequence\r\n');
          socket.destroy();
          return;
        }
        lastByte = d[d.length - 1];
      }
      socket.write(d);
    };
    const onResize = () => {
      if (resize && process.stdout.columns) resize(process.stdout.rows, process.stdout.columns);
    };

    if (tty) {
      socket.on('data', d => process.stdout.write(d));
    } else {
      const feed = demuxer(d => process.stdout.write(d), d => process.stderr.write(d));
      socket.on('data', feed);
    }
    socket.on('error', () => {});
    socket.on('close', () => { cleanup(); resolve({ detached }); });
    socket.on('end', () => { cleanup(); resolve({ detached }); });

    if (stdin && !conn.readOnly) {
      if (raw) { input.setRawMode(true); foreground.enter(); }
      input.on('data', onInput);
      input.on('end', onEnd);
      input.resume();
    }
    if (tty && resize && process.stdout.isTTY) {
      onResize();
      process.stdout.on('resize', onResize);
    }
  });
}

module.exports = { pipeSession };
