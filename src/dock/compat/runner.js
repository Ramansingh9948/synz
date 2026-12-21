/*
  src/dock/compat/runner.js — Runs the compat scoreboard against a dock socket.

  Result per case:
    pass     — works
    fail     — required for the current phase and broken (exit code 1)
    pending  — belongs to a later phase and not working yet (expected)
    early    — belongs to a later phase but already works
*/

'use strict';

const fs   = require('fs');
const os   = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const { request }   = require('../client');
const { PHASE }     = require('../version');
const { API_CASES, CLI_CASES, CLEANUP } = require('./cases');

const CLI = [process.execPath, path.join(__dirname, '..', '..', '..', 'bin', 'synz.js')];

function classify(phase, ok, currentPhase) {
  const required = phase <= currentPhase;
  if (ok) return required ? 'pass' : 'early';
  return required ? 'fail' : 'pending';
}

async function runApiCase(socketPath, c, currentPhase) {
  const [method, path, body] = c.req;
  let verdict;
  try {
    const res = await request(socketPath, method, path, { body, timeout: 10000 });
    verdict = c.check(res);
  } catch (err) {
    verdict = err.message;
  }
  const ok = verdict === true;
  return { id: c.id, kind: 'api', area: c.area, phase: c.phase,
           result: classify(c.phase, ok, currentPhase), detail: ok ? '' : String(verdict) };
}

// home: the daemon's TNC_DOCK_HOME, so the CLI talks to that daemon.
function runCliCase(home, c, currentPhase) {
  const dir = c.files ? fs.mkdtempSync(path.join(os.tmpdir(), 'dock-compat-')) : null;
  for (const [name, body] of Object.entries(c.files || {})) fs.writeFileSync(path.join(dir, name), body);
  const sub = argv => argv.map(a => (dir ? a.replace('{dir}', dir) : a));
  const env = { ...process.env, TNC_DOCK_HOME: home };
  const cli = argv => spawnSync(CLI[0], [CLI[1], ...sub(argv)], { encoding: 'utf8', env, input: undefined, timeout: 180000 });
  for (const argv of c.setup || []) cli(argv);
  const run = spawnSync(CLI[0], [CLI[1], ...sub(c.argv)], { encoding: 'utf8', input: c.stdin, timeout: 180000, env });
  for (const argv of c.teardown || []) cli(argv);
  if (dir) fs.rmSync(dir, { recursive: true, force: true });
  const out = `${run.stdout || ''}${run.stderr || ''}`;
  const ok = run.status === (c.status ?? 0) && c.expect.test(out);
  return { id: c.id, kind: 'cli', area: 'cli', phase: c.phase,
           result: classify(c.phase, ok, currentPhase),
           detail: ok ? '' : (out.trim().split('\n').pop() || `exit ${run.status}`).slice(0, 160) };
}

async function cleanup(socketPath) {
  for (const [method, path] of CLEANUP) {
    await request(socketPath, method, path, { timeout: 30000 }).catch(() => {});
  }
}

// throughPhase limits which cases run at all (e.g. 'P0' for offline unit tests).
// cli: false skips the CLI cases (unit tests without network access).
async function runCompat({ socketPath, home = path.dirname(socketPath), currentPhase = PHASE, cli = true, throughPhase = null }) {
  const inScope = c => !throughPhase || c.phase <= throughPhase;
  await cleanup(socketPath);
  const results = [];
  for (const c of API_CASES.filter(inScope)) results.push(await runApiCase(socketPath, c, currentPhase));
  if (cli) for (const c of CLI_CASES.filter(inScope)) results.push(runCliCase(home, c, currentPhase));
  await cleanup(socketPath);

  const tally = {};
  for (const r of results) tally[r.result] = (tally[r.result] || 0) + 1;
  return {
    phase: currentPhase,
    results,
    tally,
    ok: !results.some(r => r.result === 'fail'),
  };
}

function toMarkdown(report) {
  const icon = { pass: '✅', fail: '❌', pending: '⏳', early: '🟢' };
  const lines = [
    `# dock check report (phase ${report.phase})`,
    '',
    '| Case | Kind | Phase | Result | Detail |',
    '| --- | --- | --- | --- | --- |',
    ...report.results.map(r =>
      `| ${r.id} | ${r.kind} | ${r.phase} | ${icon[r.result]} ${r.result} | ${r.detail.replace(/\|/g, '\\|')} |`),
  ];
  return lines.join('\n') + '\n';
}

module.exports = { runCompat, toMarkdown };
