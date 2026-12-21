/*
  src/dock/bench/runner.js — Reproducible memory benchmark scenarios.

  Scenarios:
    stopped  Nothing of synz running in the background → must be 0 bytes.
    current  Measure whatever synz processes are running right now.
    idle     macOS: boot the MicroVM with no containers, let it settle, sample,
             then shut it down again (only if bench booted it).

  Every report records the machine, OS, VM size and hashes of the kernel,
  initramfs and tnc-vz binary, so anyone can reproduce or dispute a number.
*/

'use strict';

const fs     = require('fs');
const os     = require('os');
const net    = require('net');
const path   = require('path');
const crypto = require('crypto');
const { spawn, spawnSync } = require('child_process');
const { sample, findOurProcesses } = require('./memory');

const SYNZ_DIR   = process.env.SYNZ_HOME || path.join(os.homedir(), '.synz');
const VM_DIR     = path.join(os.homedir(), '.tnc');
const TNC_VZ_BIN = path.join(VM_DIR, 'bin', 'tnc-vz');
const VM_SOCK    = path.join(VM_DIR, 'vmctl.sock');
const BENCH_DIR  = path.join(SYNZ_DIR, 'bench');

const sleep = ms => new Promise(r => setTimeout(r, ms));

function sha256Prefix(file) {
  try {
    return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex').slice(0, 16);
  } catch (_) {
    return null;
  }
}

function cmdOut(cmd, args) {
  const r = spawnSync(cmd, args, { encoding: 'utf8' });
  return r.status === 0 ? r.stdout.trim() : null;
}

function machineInfo() {
  const info = {
    platform:  process.platform,
    arch:      process.arch,
    osRelease: os.release(),
    cpuModel:  os.cpus()[0]?.model || null,
    ncpu:      os.cpus().length,
    totalMem:  os.totalmem(),
    node:      process.version,
  };
  if (process.platform === 'darwin') {
    info.macos = cmdOut('sw_vers', ['-productVersion']);
    info.model = cmdOut('sysctl', ['-n', 'hw.model']);
    info.vmArtifacts = {
      tncVz:     sha256Prefix(TNC_VZ_BIN),
      kernel:    sha256Prefix(path.join(VM_DIR, 'kernel', 'vmlinuz')),
      initramfs: sha256Prefix(path.join(VM_DIR, 'kernel', 'initramfs.img')),
    };
  }
  return info;
}

function stats(values) {
  if (values.length === 0) return { min: 0, median: 0, p95: 0, max: 0 };
  const s = [...values].sort((a, b) => a - b);
  const at = q => s[Math.min(s.length - 1, Math.floor(q * (s.length - 1) + 0.5))];
  return { min: s[0], median: at(0.5), p95: at(0.95), max: s[s.length - 1] };
}

function pingVM(timeout = 1500) {
  return new Promise(resolve => {
    const c = net.createConnection(VM_SOCK, () => c.write(JSON.stringify({ cmd: 'ping' }) + '\n'));
    const t = setTimeout(() => { c.destroy(); resolve(false); }, timeout);
    c.on('data', () => { clearTimeout(t); c.destroy(); resolve(true); });
    c.on('error', () => { clearTimeout(t); resolve(false); });
  });
}

async function collect({ duration, interval, onSample }) {
  const samples = [];
  const end = Date.now() + duration * 1000;
  do {
    const s = sample();
    samples.push(s);
    onSample?.(s, samples.length);
    if (Date.now() + interval * 1000 > end) break;
    await sleep(interval * 1000);
  } while (Date.now() < end);
  return samples;
}

function summarize(samples) {
  const roles = {};
  for (const s of samples) {
    const byRole = {};
    for (const p of s.processes) byRole[p.role] = (byRole[p.role] || 0) + p.bytes;
    for (const [role, bytes] of Object.entries(byRole)) (roles[role] ||= []).push(bytes);
  }
  const methods = new Set(samples.flatMap(s => s.processes.map(p => p.method)));
  return {
    samples:   samples.length,
    total:     stats(samples.map(s => s.totalBytes)),
    byRole:    Object.fromEntries(Object.entries(roles).map(([r, v]) => [r, stats(v)])),
    methods:   [...methods],
    processes: samples.at(-1)?.processes.map(({ pid, role, args, method }) => ({ pid, role, method, args })) || [],
  };
}

async function bootVM({ cpus, mem, log }) {
  if (!fs.existsSync(TNC_VZ_BIN)) throw new Error('tnc-vz is not installed. Run: synz vm setup');
  const workspace = path.join(BENCH_DIR, 'workspace');
  fs.mkdirSync(workspace, { recursive: true });
  const logFile = path.join(BENCH_DIR, 'vm-boot.log');
  const out = fs.openSync(logFile, 'w');

  const started = Date.now();
  const proc = spawn(TNC_VZ_BIN, ['start', '--cpus', String(cpus), '--mem', String(mem), '--workspace', workspace], {
    detached: true,
    stdio: ['ignore', out, out],
  });
  proc.unref();
  fs.closeSync(out);

  const deadline = started + 30000;
  while (Date.now() < deadline) {
    if (await pingVM()) return { pid: proc.pid, bootMs: Date.now() - started, logFile };
    if (proc.exitCode !== null) break;
    await sleep(200);
  }
  throw new Error(`MicroVM did not become ready within 30s (see ${logFile})`);
}

async function stopVM(pid) {
  spawnSync(TNC_VZ_BIN, ['stop'], { stdio: 'ignore', timeout: 15000 });
  for (let i = 0; i < 50; i++) {
    try { process.kill(pid, 0); } catch (_) { return; }
    await sleep(100);
  }
  try { process.kill(pid, 'SIGKILL'); } catch (_) {}
}

async function runBench({ scenario = 'idle', duration = 30, interval = 2, settle = 10, mem = 512, cpus = 2, log = () => {}, onSample } = {}) {
  if (process.platform === 'win32') {
    throw new Error('synz bench does not support Windows yet (WSL2 measurement lands with the Windows VM backend)');
  }

  const report = { tool: 'synz bench', version: 1, scenario, startedAt: new Date().toISOString(), machine: machineInfo(), params: { duration, interval } };

  if (scenario === 'stopped') {
    const procs = findOurProcesses();
    report.params = {};
    report.result = {
      processes: procs.map(({ pid, role, args }) => ({ pid, role, args })),
      totalBytes: procs.length === 0 ? 0 : null,
      satisfied: procs.length === 0,
    };
    return report;
  }

  if (scenario === 'current') {
    report.result = summarize(await collect({ duration, interval, onSample }));
    return report;
  }

  if (scenario === 'containers') {
    report.result = await benchContainers({ duration, interval, settle, onSample, log });
    report.params = { ...report.params, settle, containers: STACK.map(c => c.Image) };
    return report;
  }

  if (scenario !== 'idle') throw new Error(`unknown scenario "${scenario}" (use idle, containers, current or stopped)`);

  if (process.platform !== 'darwin') {
    // No VM on Linux: idle cost is just the background daemons.
    report.result = summarize(await collect({ duration, interval, onSample }));
    report.note = 'Linux runs containers natively; no VM is involved.';
    return report;
  }

  if (findOurProcesses().some(p => p.role === 'vm' || p.role === 'vm-launcher')) {
    throw new Error('A MicroVM is already running, so "idle" cannot be measured cleanly. Stop it (synz vm stop) or use: synz bench current');
  }

  report.params = { ...report.params, settle, vmMemMB: mem, vmCpus: cpus };
  log(`booting MicroVM (${cpus} CPUs, ${mem} MB)...`);
  const vm = await bootVM({ cpus, mem, log });
  report.bootMs = vm.bootMs;
  try {
    log(`ready in ${vm.bootMs} ms; settling ${settle}s before sampling...`);
    await sleep(settle * 1000);
    report.result = summarize(await collect({ duration, interval, onSample }));
  } finally {
    log('stopping MicroVM...');
    await stopVM(vm.pid);
  }
  return report;
}

// A typical dev stack, run through the dock daemon.
const STACK = [
  { name: 'bench-postgres', Image: 'postgres:16-alpine', Env: ['POSTGRES_PASSWORD=bench'] },
  { name: 'bench-redis',    Image: 'redis:7-alpine' },
];

async function benchContainers({ duration, interval, settle, onSample, log }) {
  const { dockPaths } = require('../paths');
  const { request, ping } = require('../client');
  const sock = dockPaths().socket;
  if (!(await ping(sock))) throw new Error('dock is not running. Start it first: synz dock start');
  const api = async (method, p, body) => {
    const r = await request(sock, method, p, { body, timeout: 300000 });
    if (r.status >= 400) throw new Error(`${method} ${p}: ${r.status} ${JSON.stringify(r.body)}`);
    return r.body;
  };
  try {
    for (const c of STACK) {
      await request(sock, 'DELETE', `/containers/${c.name}?force=1`).catch(() => {});
      const [repo, tag] = c.Image.split(':');
      log(`pulling ${c.Image} (if needed)`);
      await api('POST', `/images/create?fromImage=${repo}&tag=${tag}`);
      const { Id } = await api('POST', `/containers/create?name=${c.name}`, { Image: c.Image, Env: c.Env });
      await api('POST', `/containers/${Id}/start`);
    }
    log(`containers up; settling ${settle}s before sampling...`);
    await sleep(settle * 1000);
    return summarize(await collect({ duration, interval, onSample }));
  } finally {
    for (const c of STACK) await request(sock, 'DELETE', `/containers/${c.name}?force=1`, { timeout: 30000 }).catch(() => {});
  }
}

function saveReport(report) {
  fs.mkdirSync(BENCH_DIR, { recursive: true });
  const file = path.join(BENCH_DIR, `${report.scenario}-${report.startedAt.replace(/[:.]/g, '-')}.json`);
  fs.writeFileSync(file, JSON.stringify(report, null, 2));
  return file;
}

module.exports = { runBench, saveReport, stats, summarize, machineInfo };
