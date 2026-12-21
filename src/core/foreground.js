/*
  src/core/foreground.js — who owns the terminal right now.

  While an interactive session (synz run -it, exec -it, workspace shell, …)
  has the terminal in raw mode, background output of the synz shell (room
  chat, notifications, task verdicts) would land in the middle of the
  container's screen. It waits here instead and is printed when the session
  hands the terminal back, before the next prompt.
*/

'use strict';

let depth = 0;
const queued = [];
const MAX_QUEUED = 500;

// Runs print now, or after the current interactive session ends.
function whenFree(print) {
  if (depth === 0) return print();
  if (queued.length < MAX_QUEUED) queued.push(print);
}

function enter() { depth++; }

function leave() {
  depth = Math.max(0, depth - 1);
  if (depth > 0) return;
  const pending = queued.splice(0);
  if (pending.length) process.stdout.write('\n');
  for (const print of pending) { try { print(); } catch (_) {} }
}

const busy = () => depth > 0;

module.exports = { whenFree, enter, leave, busy };
