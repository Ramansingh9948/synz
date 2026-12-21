/*
  src/dock/cli/moved.js — older command names that now run on the dock commands.

    capsule → build / images / run / rmi / inspect
    vault   → volume (plus backup / restore through a throwaway container)
    mesh    → network
    stack   → compose
    vm      → dock (one engine, one VM)

  Each call prints which command it ran, so scripts keep working while people
  learn the new names.
*/

'use strict';

const fs = require('fs');
const path = require('path');
const chalk = require('chalk');
const { UsageError } = require('./args');

const BACKUP_IMAGE = 'alpine:3.20';

function note(err, from, to) {
  err.write(chalk.dim(`note: "${from}" is now "synz ${to}"\n`));
}

// Runs a dock CLI command in-process with the caller's context.
function run(name, argv, ctx) {
  return require('./commands').COMMANDS[name](argv, ctx);
}

async function capsule(argv, ctx) {
  const [sub = 'ls', ...rest] = argv;
  const go = (to, args) => { note(ctx.err, `capsule ${sub}`, [to, ...args].join(' ')); return run(to, args, ctx); };
  switch (sub) {
    case 'seal': {
      const tag = rest[0] || `${path.basename(process.cwd()).toLowerCase().replace(/[^a-z0-9._-]/g, '-')}:latest`;
      return go('build', ['-t', tag, '.']);
    }
    case 'ls': case 'list': return go('images', rest);
    case 'open': {
      if (!rest[0]) throw new UsageError('capsule open takes an image tag');
      return go('run', ['--rm', ...(process.stdin.isTTY ? ['-it'] : []), rest[0], ...rest.slice(1)]);
    }
    case 'rm': case 'remove': return go('rmi', rest);
    case 'inspect': return go('inspect', ['--type', 'image', ...rest]);
    case 'export': case 'import':
      throw new UsageError(`capsule ${sub} is not available yet; move images through a registry instead: synz registry start, then synz registry push|pull IMAGE`);
    default: throw new UsageError(`unknown capsule command "${sub}"; images are managed with: synz build, images, rmi, inspect`);
  }
}

async function vault(argv, ctx) {
  const [sub = 'ls', ...rest] = argv;
  switch (sub) {
    case 'create': case 'ls': case 'list': case 'inspect': case 'rm': case 'remove':
      note(ctx.err, `vault ${sub}`, ['volume', sub, ...rest].join(' '));
      return run('volume', [sub, ...rest], ctx);
    case 'backup': {
      const name = rest[0];
      const oi = rest.indexOf('-o');
      const outFile = oi !== -1 ? rest[oi + 1] : null;
      if (!name || !outFile) throw new UsageError('vault backup takes NAME -o FILE.tar.gz');
      const abs = path.resolve(outFile);
      fs.mkdirSync(path.dirname(abs), { recursive: true });
      note(ctx.err, 'vault backup', `run --rm -v ${name}:/data:ro … tar czf`);
      const code = await run('run', ['--rm', '-v', `${name}:/data:ro`, '-v', `${path.dirname(abs)}:/backup`, BACKUP_IMAGE,
        'tar', 'czf', `/backup/${path.basename(abs)}`, '-C', '/data', '.'], ctx);
      if (!code) ctx.out.write(`${abs}\n`);
      return code;
    }
    case 'restore': {
      const file = rest.find(a => !a.startsWith('-'));
      const ni = rest.indexOf('--name');
      if (!file) throw new UsageError('vault restore takes FILE.tar.gz [--name VOLUME]');
      const abs = path.resolve(file);
      if (!fs.existsSync(abs)) throw new UsageError(`${abs} not found`);
      const name = ni !== -1 ? rest[ni + 1] : path.basename(abs).replace(/\.(tar\.gz|tgz|tar)$/, '');
      note(ctx.err, 'vault restore', `volume create ${name} + run --rm … tar xzf`);
      const created = await run('volume', ['create', name], ctx);
      if (created) return created;
      return run('run', ['--rm', '-v', `${name}:/data`, '-v', `${path.dirname(abs)}:/backup:ro`, BACKUP_IMAGE,
        'tar', 'xzf', `/backup/${path.basename(abs)}`, '-C', '/data'], ctx);
    }
    default: throw new UsageError(`unknown vault command "${sub}"; volumes are managed with: synz volume ls|create|rm|inspect|prune`);
  }
}

async function mesh(argv, ctx) {
  const [sub = 'ls', ...rest] = argv;
  if (!['create', 'ls', 'list', 'rm', 'remove', 'connect', 'disconnect', 'inspect'].includes(sub)) {
    throw new UsageError(`unknown mesh command "${sub}"; networks are managed with: synz network ls|create|rm|connect|disconnect`);
  }
  note(ctx.err, `mesh ${sub}`, ['network', sub, ...rest].join(' '));
  return run('network', [sub, ...rest], ctx);
}

async function stack(argv, ctx) {
  note(ctx.err, `stack ${argv.join(' ')}`.trim(), ['compose', ...argv].join(' '));
  return run('compose', argv, ctx);
}

async function vm(argv, ctx) {
  const [sub = 'status', ...rest] = argv;
  if (sub === 'ps') { note(ctx.err, 'vm ps', 'ps'); return run('ps', rest, ctx); }
  if (!['setup', 'start', 'stop', 'status'].includes(sub)) {
    throw new UsageError(`unknown vm command "${sub}"; the engine and its VM are managed with: synz dock setup|start|stop|status`);
  }
  note(ctx.err, `vm ${sub}`, `dock ${sub}`);
  const before = process.exitCode;
  await require('../../commands/dock/dock').execute([sub, ...rest]);
  const code = process.exitCode || 0;
  process.exitCode = before;
  return code;
}

module.exports = { capsule, vault, mesh, stack, vm };
