/*
  src/dock/bench/memory.js — Honest memory measurement of synz's own processes.

  What we count (what a user sees in Activity Monitor / top):
    macOS → phys_footprint from `footprint <pid>` (falls back to RSS, labelled)
    Linux → Pss from /proc/<pid>/smaps_rollup (falls back to VmRSS, labelled)

  Which processes are ours:
    - tnc-vz launcher (~/.synz/bin/tnc-vz start ...)
    - the Virtualization.framework XPC process that hosts our VM. Its parent is
      launchd, not tnc-vz, so it is attributed by start time (it launches within
      seconds of tnc-vz). VMs of other engines started at other times are not
      counted.
    - background synz daemons (dock daemon, port proxy, tunnel)
  The interactive synz CLI itself is not counted, same as a client CLI is
  never counted when measuring any other engine.
*/

'use strict';

const fs = require('fs');
const { spawnSync } = require('child_process');

const VZ_XPC = 'com.apple.Virtualization.VirtualMachine';
const VZ_ATTRIBUTION_WINDOW_MS = 15000;
const UNIT = { B: 1, KB: 1024, MB: 1024 ** 2, GB: 1024 ** 3 };

// Background scripts synz spawns detached. Matched by script path, not by
// loose keywords, so unrelated processes are never counted.
const DAEMON_SCRIPTS = /[/\\]dock[/\\]daemon-main\.js\b/;

function parseFootprint(text) {
  const m = /phys_footprint:\s*([\d.]+)\s*(B|KB|MB|GB)\b/.exec(text)
         || /Footprint:\s*([\d.]+)\s*(B|KB|MB|GB)\b/.exec(text);
  return m ? Math.round(parseFloat(m[1]) * UNIT[m[2]]) : null;
}

function parseKbField(text, field) {
  const m = new RegExp(`^${field}:\\s*(\\d+)\\s*kB`, 'm').exec(text);
  return m ? parseInt(m[1], 10) * 1024 : null;
}

// One line of `ps -axo pid=,ppid=,lstart=,args=`; lstart is always 5 tokens.
function parsePsLine(line) {
  const t = line.trim().split(/\s+/);
  if (t.length < 8) return null;
  const pid = parseInt(t[0], 10);
  const ppid = parseInt(t[1], 10);
  const started = Date.parse(t.slice(2, 7).join(' '));
  if (!Number.isInteger(pid) || Number.isNaN(started)) return null;
  return { pid, ppid, started, args: t.slice(7).join(' ') };
}

function listProcesses() {
  const ps = spawnSync('ps', ['-axo', 'pid=,ppid=,lstart=,args='], { encoding: 'utf8', maxBuffer: 32 * 1024 * 1024 });
  if (ps.status !== 0) throw new Error(`ps failed: ${ps.stderr}`);
  return ps.stdout.split('\n').map(parsePsLine).filter(Boolean);
}

function rssBytes(pid) {
  const ps = spawnSync('ps', ['-o', 'rss=', '-p', String(pid)], { encoding: 'utf8' });
  const kb = parseInt((ps.stdout || '').trim(), 10);
  return Number.isInteger(kb) ? kb * 1024 : null;
}

function memoryOf(pid) {
  if (process.platform === 'darwin') {
    const fp = spawnSync('footprint', [String(pid)], { encoding: 'utf8' });
    const bytes = fp.status === 0 ? parseFootprint(fp.stdout) : null;
    if (bytes !== null) return { bytes, method: 'phys_footprint' };
  } else if (process.platform === 'linux') {
    try {
      const pss = parseKbField(fs.readFileSync(`/proc/${pid}/smaps_rollup`, 'utf8'), 'Pss');
      if (pss !== null) return { bytes: pss, method: 'pss' };
    } catch (_) {}
    try {
      const rss = parseKbField(fs.readFileSync(`/proc/${pid}/status`, 'utf8'), 'VmRSS');
      if (rss !== null) return { bytes: rss, method: 'rss' };
    } catch (_) {}
  }
  const rss = rssBytes(pid);
  return rss === null ? null : { bytes: rss, method: 'rss' };
}

function ancestorsOf(pid, byPid) {
  const out = new Set();
  let cur = byPid.get(pid);
  while (cur && !out.has(cur.pid)) {
    out.add(cur.pid);
    cur = byPid.get(cur.ppid);
  }
  return out;
}

// Returns [{ pid, role, started, args }] for every process that belongs to synz.
function findOurProcesses(procs = listProcesses()) {
  const byPid = new Map(procs.map(p => [p.pid, p]));
  const self = ancestorsOf(process.pid, byPid);
  const ours = [];

  const launchers = procs.filter(p => /[/\\]\.(?:synz|tnc)[/\\]bin[/\\]tnc-vz\s+start\b/.test(p.args));
  for (const p of launchers) ours.push({ ...p, role: 'vm-launcher' });

  const vzCandidates = procs.filter(p => p.args.includes(VZ_XPC));
  for (const l of launchers) {
    const match = vzCandidates
      .filter(v => v.started >= l.started - 1000 && v.started - l.started <= VZ_ATTRIBUTION_WINDOW_MS)
      .sort((a, b) => Math.abs(a.started - l.started) - Math.abs(b.started - l.started))[0];
    if (match && !ours.some(o => o.pid === match.pid)) ours.push({ ...match, role: 'vm' });
  }

  for (const p of procs) {
    if (self.has(p.pid) || ours.some(o => o.pid === p.pid)) continue;
    if (DAEMON_SCRIPTS.test(p.args)) ours.push({ ...p, role: 'daemon' });
  }
  return ours;
}

function sample() {
  const procs = findOurProcesses();
  const measured = procs.map(p => ({ pid: p.pid, role: p.role, args: p.args, ...(memoryOf(p.pid) || { bytes: 0, method: 'gone' }) }));
  return {
    time: Date.now(),
    totalBytes: measured.reduce((a, p) => a + p.bytes, 0),
    processes: measured,
  };
}

module.exports = { parseFootprint, parseKbField, parsePsLine, findOurProcesses, memoryOf, sample, listProcesses };
