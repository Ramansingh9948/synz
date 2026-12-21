/*
  src/commands/dock/ci.js — Run CI workflows locally on dock.

  Usage:
    synz ci run [WORKFLOW] [--job ID]… [--max-parallel N] [--secret K=V]… [--in-place] [--keep] [--json]
    synz ci list

  WORKFLOW is a file, or a name in .synz/workflows/ (then .github/workflows/).
  Each job and each matrix leg runs in its own container; `runs-on: …arm…`,
  `platform: linux/arm64` or an arch matrix runs legs for both CPUs here.
*/

'use strict';

const fs = require('fs');
const path = require('path');
const chalk = require('chalk');

const DIRS = ['.synz/workflows', '.tnc/workflows', '.github/workflows'];

function listWorkflows(root) {
  const out = [];
  for (const d of DIRS) {
    const dir = path.join(root, d);
    if (!fs.existsSync(dir)) continue;
    for (const f of fs.readdirSync(dir).sort()) if (/\.ya?ml$/.test(f)) out.push(path.join(dir, f));
  }
  return out;
}

function findWorkflow(root, arg) {
  if (arg && fs.existsSync(arg) && fs.statSync(arg).isFile()) return path.resolve(arg);
  const all = listWorkflows(root);
  if (!arg) return all[0] || null;
  return all.find(f => path.basename(f) === arg || path.basename(f).replace(/\.ya?ml$/, '') === arg) || null;
}

const COLORS = [chalk.cyan, chalk.magenta, chalk.yellow, chalk.blue, chalk.green, chalk.redBright];
const ICON = { success: chalk.green('✓'), failure: chalk.red('✗'), skipped: chalk.dim('○'), cancelled: chalk.yellow('⊘'), running: chalk.dim('▸') };
const secs = ms => `${(ms / 1000).toFixed(1)}s`;

function printer() {
  const colorOf = new Map();
  const prefix = ev => {
    const key = ev.leg ? `${ev.job} (${ev.leg})` : ev.job;
    if (!colorOf.has(key)) colorOf.set(key, COLORS[colorOf.size % COLORS.length]);
    return colorOf.get(key)(`[${key}]`);
  };
  return ev => {
    switch (ev.type) {
      case 'run': console.log(chalk.bold(`▶ ${ev.text}`) + chalk.dim(`  (run ${ev.id})`)); break;
      case 'job': if (ev.status === 'skipped') console.log(`${prefix(ev)} ${ICON.skipped} job skipped`); break;
      case 'leg':
        if (ev.status === 'running') console.log(`${prefix(ev)} ${chalk.dim(`${ev.image} · ${ev.platform}`)}`);
        else console.log(`${prefix(ev)} ${ICON[ev.status] || ''} ${ev.status} ${chalk.dim(secs(ev.durationMs || 0))}`);
        break;
      case 'step':
        if (ev.status === 'running') console.log(`${prefix(ev)} ${ICON.running} ${chalk.bold(ev.step)}`);
        else if (ev.status !== 'skipped' || ev.exitCode === undefined) {
          const extra = ev.status === 'failure' ? chalk.red(` (exit ${ev.exitCode}${ev.ignored ? ', continue-on-error' : ''})`) : '';
          console.log(`${prefix(ev)} ${ICON[ev.status] || ''} ${ev.step}${extra}${ev.durationMs ? chalk.dim(` ${secs(ev.durationMs)}`) : ''}`);
        }
        break;
      case 'out': console.log(`${prefix(ev)} ${ev.stream === 'stderr' ? chalk.dim(ev.text) : ev.text}`); break;
      case 'note': console.log(`${ev.job ? `${prefix(ev)} ` : ''}${chalk.dim(ev.text)}`); break;
      default: break;
    }
  };
}

function summary(r) {
  console.log('');
  for (const j of r.jobs) {
    if (!j.legs.length) { console.log(`  ${ICON[j.status] || ''} ${j.name} ${chalk.dim(j.status)}`); continue; }
    for (const l of j.legs) {
      const failed = l.status === 'failure' ? [...(l.steps || [])].reverse().find(s => s.status === 'failure') : null;
      console.log(`  ${ICON[l.status] || ''} ${l.name || j.name}${l.label && !String(l.name || '').includes(l.label) ? ` (${l.label})` : ''} ${chalk.dim(`${l.platform || ''} ${secs(l.durationMs || 0)}`)}${failed ? chalk.red(`  failed at "${failed.name}"`) : ''}`);
    }
  }
  console.log('');
  console.log(r.passed ? chalk.bgGreen.black(' PASS ') + ` ${r.name}` : chalk.bgRed.white(' FAIL ') + ` ${r.name}`);
}

module.exports = {
  name: 'ci',
  description: 'Run CI workflows (.synz/workflows) locally: jobs, matrix legs for both CPUs, services, each in a fresh container',
  usage: 'synz ci run [WORKFLOW] [--job ID] [--max-parallel N] [--secret K=V] [--in-place] [--keep] [--json] | ci list',
  requiresAuth: false,
  examples: [
    'synz ci list',
    'synz ci run                       # the first workflow in .synz/workflows',
    'synz ci run nodejs-ci --job build-and-test',
    'synz ci run ci.yml --secret NPM_TOKEN=xyz',
  ],

  async execute(args = []) {
    const sub = args[0] || 'run';
    const root = process.cwd();
    if (sub === 'list') {
      const all = listWorkflows(root);
      if (!all.length) { console.log(chalk.yellow('no workflows in .synz/workflows or .github/workflows')); return; }
      for (const f of all) console.log(path.relative(root, f));
      return;
    }
    if (sub !== 'run') { console.log(chalk.yellow(`usage: ${module.exports.usage}`)); process.exitCode = 1; return; }
    const rest = args.slice(1);
    const opts = { jobs: [], secrets: {}, maxParallel: 0, inPlace: false, keep: false, json: false };
    let file = null;
    for (let i = 0; i < rest.length; i++) {
      const a = rest[i];
      if (a === '--job') opts.jobs.push(rest[++i]);
      else if (a === '--max-parallel') opts.maxParallel = Number(rest[++i]);
      else if (a === '--secret') { const kv = String(rest[++i] || ''); const eq = kv.indexOf('='); if (eq > 0) opts.secrets[kv.slice(0, eq)] = kv.slice(eq + 1); else opts.secrets[kv] = process.env[kv] || ''; }
      else if (a === '--in-place') opts.inPlace = true;
      else if (a === '--keep') opts.keep = true;
      else if (a === '--json') opts.json = true;
      else if (!a.startsWith('-') && !file) file = a;
      else { console.log(chalk.red(`unknown option ${a}`)); process.exitCode = 1; return; }
    }
    const wfPath = findWorkflow(root, file);
    if (!wfPath) { console.log(chalk.red(file ? `no workflow ${file}` : 'no workflows in .synz/workflows or .github/workflows')); process.exitCode = 1; return; }
    const { runWorkflow } = require('../../dock/ci/runner');
    try {
      const r = await runWorkflow({
        projectDir: root, workflowText: fs.readFileSync(wfPath, 'utf8'), workflowFile: path.basename(wfPath),
        onLog: opts.json ? () => {} : printer(), maxParallel: opts.maxParallel, inPlace: opts.inPlace, keep: opts.keep,
        secrets: opts.secrets, onlyJobs: opts.jobs,
      });
      if (opts.json) console.log(JSON.stringify(r, null, 2)); else summary(r);
      if (!r.passed) process.exitCode = 1;
    } catch (err) {
      console.log(chalk.red(`✗ ${err.message}`));
      process.exitCode = 1;
    }
  },
};
