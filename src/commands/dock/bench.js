/*
  src/commands/dock/bench.js — Reproducible memory benchmark.

  Usage:
    synz bench [idle|current|stopped] [--duration 30] [--interval 2]
                   [--settle 10] [--mem 512] [--cpus 2] [--json]

  Every run is saved to ~/.synz/bench/<scenario>-<time>.json with machine and
  VM artifact hashes. Public numbers (README, site, decks) must come from here.
*/

'use strict';

const chalk = require('chalk');
const { runBench, saveReport } = require('../../dock/bench/runner');

const MB = 1024 * 1024;
const fmt = b => `${(b / MB).toFixed(1)} MB`;

function flag(args, name, fallback) {
  const i = args.indexOf(`--${name}`);
  if (i === -1 || args[i + 1] === undefined) return fallback;
  const n = Number(args[i + 1]);
  if (!Number.isFinite(n) || n <= 0) throw new Error(`--${name} must be a positive number`);
  return n;
}

function printReport(report) {
  const m = report.machine;
  const where = m.platform === 'darwin' ? `macOS ${m.macos} · ${m.model}` : `${m.platform} ${m.osRelease}`;
  console.log(chalk.bold(`\nthinknsh bench — ${report.scenario}`) + chalk.dim(`  (${where} · ${m.ncpu} CPUs · ${fmt(m.totalMem)} RAM)`));

  if (report.scenario === 'stopped') {
    const r = report.result;
    if (r.satisfied) {
      console.log(chalk.green('  ✓ No synz background processes: 0 MB'));
    } else {
      console.log(chalk.yellow(`  ✗ ${r.processes.length} synz background process(es) still running:`));
      for (const p of r.processes) console.log(chalk.dim(`    ${p.pid} ${p.role} ${p.args.slice(0, 100)}`));
    }
    return;
  }

  const r = report.result;
  if (report.bootMs !== undefined) console.log(`  VM boot to ready   ${report.bootMs} ms  ${chalk.dim(`(${report.params.vmCpus} CPUs, ${report.params.vmMemMB} MB VM)`)}`);
  console.log(`  samples            ${r.samples}  ${chalk.dim(`(every ${report.params.interval}s, method: ${r.methods.join(', ') || 'n/a'})`)}`);
  console.log(chalk.bold(`  total              median ${fmt(r.total.median)}  min ${fmt(r.total.min)}  p95 ${fmt(r.total.p95)}  max ${fmt(r.total.max)}`));
  for (const [role, s] of Object.entries(r.byRole)) {
    console.log(`    ${role.padEnd(16)} median ${fmt(s.median)}`);
  }
  if (r.processes.length === 0) console.log(chalk.dim('  (no synz background processes were running)'));
  if (r.methods.includes('rss')) console.log(chalk.yellow('  note: some processes were measured by RSS (footprint/PSS unavailable)'));
}

module.exports = {
  name:        'bench',
  description: 'Measure the real memory cost of synz (reproducible, saved as JSON)',
  usage:       'synz bench [idle|containers|current|stopped] [--duration s] [--interval s] [--settle s] [--mem MB] [--cpus n] [--json]',
  requiresAuth: false,
  examples: [
    'synz bench idle            # boot an empty MicroVM, measure, shut it down',
    'synz bench containers      # postgres + redis through dock, measured',
    'synz bench current         # measure what is running right now',
    'synz bench stopped         # verify nothing runs in the background (0 MB)',
  ],

  async execute(args = []) {
    const scenario = args[0] && !args[0].startsWith('--') ? args[0] : 'idle';
    const json = args.includes('--json');
    try {
      const report = await runBench({
        scenario,
        duration: flag(args, 'duration', 30),
        interval: flag(args, 'interval', 2),
        settle:   flag(args, 'settle', 10),
        mem:      flag(args, 'mem', 512),
        cpus:     flag(args, 'cpus', 2),
        log: json ? () => {} : msg => console.log(chalk.dim(`  ${msg}`)),
        onSample: json ? null : (s, n) => process.stdout.write(chalk.dim(`\r  sample ${n}: ${fmt(s.totalBytes)}   `)),
      });
      const file = saveReport(report);
      if (json) {
        console.log(JSON.stringify(report, null, 2));
      } else {
        process.stdout.write('\n');
        printReport(report);
        console.log(chalk.dim(`\n  saved: ${file}\n`));
      }
      if (scenario === 'stopped' && !report.result.satisfied) process.exitCode = 1;
    } catch (err) {
      console.error(chalk.red(`bench failed: ${err.message}`));
      process.exitCode = 1;
    }
  },
};
