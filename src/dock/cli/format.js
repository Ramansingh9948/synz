/*
  src/dock/cli/format.js — output helpers for the container commands.
*/

'use strict';

const chalk = require('chalk');

const shortId = id => String(id || '').replace(/^sha256:/, '').slice(0, 12);

function size(bytes) {
  if (bytes === undefined || bytes === null || bytes < 0) return '-';
  const units = ['B', 'kB', 'MB', 'GB', 'TB'];
  let n = bytes;
  let u = 0;
  while (n >= 1000 && u < units.length - 1) { n /= 1000; u++; }
  return `${n < 10 && u ? n.toFixed(2) : n < 100 && u ? n.toFixed(1) : Math.round(n)}${units[u]}`;
}

function ago(seconds) {
  const s = Math.max(0, Math.floor(Date.now() / 1000 - seconds));
  if (s < 60) return s < 2 ? 'just now' : `${s} seconds ago`;
  const steps = [[60, 'minute'], [3600, 'hour'], [86400, 'day'], [604800, 'week'], [2592000, 'month'], [31536000, 'year']];
  let [div, unit] = steps[0];
  for (const st of steps) if (s >= st[0]) [div, unit] = st;
  const n = Math.floor(s / div);
  return n === 1 ? `${unit === 'hour' ? 'an' : 'a'} ${unit} ago` : `${n} ${unit}s ago`;
}

function duration(ms) {
  const s = Math.floor(ms / 1000);
  if (s < 60) return `${s < 1 ? 'less than a' : s} second${s === 1 ? '' : 's'}`;
  if (s < 3600) return `${Math.floor(s / 60)} minute${s < 120 ? '' : 's'}`;
  if (s < 86400) return `${Math.floor(s / 3600)} hour${s < 7200 ? '' : 's'}`;
  return `${Math.floor(s / 86400)} day${s < 172800 ? '' : 's'}`;
}

// Prints rows as aligned columns. columns: [header, ...]; rows: [[cell, ...]]
function table(columns, rows, { out = process.stdout } = {}) {
  const widths = columns.map((c, i) => Math.max(c.length, ...rows.map(r => String(r[i] ?? '').length)));
  const line = cells => cells.map((c, i) => (i === cells.length - 1 ? String(c ?? '') : String(c ?? '').padEnd(widths[i]))).join('   ').trimEnd();
  out.write(chalk.bold(line(columns)) + '\n');
  for (const r of rows) out.write(line(r) + '\n');
}

function ports(list = []) {
  const seen = new Set();
  return list
    .filter(p => p.PublicPort)
    .map(p => `${p.IP && p.IP !== '0.0.0.0' ? p.IP + ':' : ''}${p.PublicPort}->${p.PrivatePort}/${p.Type}`)
    .filter(s => (seen.has(s) ? false : seen.add(s)))
    .join(', ');
}

// Progress for image pulls: one line per layer, redrawn in place on a terminal.
function pullPrinter(out = process.stderr) {
  const tty = out.isTTY;
  const order = [];
  const state = new Map();
  let drawn = 0;
  const render = () => {
    if (!tty) return;
    if (drawn) out.write(`\x1b[${drawn}A`);
    for (const id of order) out.write(`\x1b[2K${state.get(id)}\n`);
    drawn = order.length;
  };
  return {
    onMessage(msg) {
      if (!msg.progressDetail) {   // not a layer line: "Pulling from …", "Digest: …", "Status: …"
        if (msg.status) out.write(`${msg.id ? `${msg.id}: ` : ''}${msg.status}\n`);
        return;
      }
      const pd = msg.progressDetail || {};
      const pct = pd.total ? ` ${Math.floor((pd.current / pd.total) * 100)}% of ${size(pd.total)}` : '';
      const text = `${msg.id}: ${msg.status}${pct}`;
      if (!state.has(msg.id)) order.push(msg.id);
      state.set(msg.id, text);
      if (tty) render();
      else if (!pd.total) out.write(text + '\n');   // pipes: final states only
    },
    done() { if (tty && drawn) render(); },
  };
}

function formatTemplate(tpl, data) {
  const get = (obj, p) => p.split('.').reduce((acc, k) => (acc == null ? undefined : acc[k]), obj);
  return String(tpl)
    .replace(/\\t/g, '\t')
    .replace(/\\n/g, '\n')
    .replace(/\{\{\s*(?:(json)\s+)?\.([a-zA-Z0-9_.]*)\s*\}\}/g, (_, fn, p) => {
      const val = p ? get(data, p) : data;
      if (fn === 'json') return JSON.stringify(val);
      if (val === undefined || val === null) return '<no value>';
      return typeof val === 'object' ? JSON.stringify(val) : String(val);
    });
}

module.exports = { shortId, size, ago, duration, table, ports, pullPrinter, formatTemplate };
