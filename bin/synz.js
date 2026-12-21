#!/usr/bin/env node
'use strict';

/*
  SYNZ CLI — Standalone Entry Point for the Container Engine (src/dock)
*/

const path = require('path');
const chalk = require('chalk');

const rawArgs = process.argv.slice(2);
const invoker = path.basename(process.argv[1] || '').replace(/\.(js|cmd|exe)$/, '');
const isDockerInvoker =
  process.env.SYNZ_DOCKER_SHIM === '1' ||
  process.env.TNC_DOCKER_SHIM === '1' ||
  invoker === 'docker' ||
  invoker === 'docker-compose';

if (
  invoker === 'docker-compose' ||
  ((process.env.SYNZ_DOCKER_COMPOSE === '1' || process.env.TNC_DOCKER_COMPOSE === '1') && rawArgs[0] !== 'compose')
) {
  rawArgs.unshift('compose');
}

function extractGlobalFlags(inputArgs) {
  const remaining = [...inputArgs];
  let i = 0;
  while (i < remaining.length) {
    const arg = remaining[i];
    if (arg === '-H' || arg === '--host') {
      if (remaining[i + 1]) {
        const hostVal = remaining[i + 1];
        const sock = hostVal.startsWith('unix://') ? hostVal.slice(7) : hostVal;
        process.env.DOCK_SOCKET = sock;
        process.env.DOCKER_HOST = hostVal;
        remaining.splice(i, 2);
        continue;
      }
    } else if (arg.startsWith('-H=') || arg.startsWith('--host=')) {
      const hostVal = arg.split('=')[1];
      const sock = hostVal.startsWith('unix://') ? hostVal.slice(7) : hostVal;
      process.env.DOCK_SOCKET = sock;
      process.env.DOCKER_HOST = hostVal;
      remaining.splice(i, 1);
      continue;
    } else if (arg === '--context') {
      if (remaining[i + 1]) {
        process.env.SYNZ_DOCK_CONTEXT = remaining[i + 1];
        remaining.splice(i, 2);
        continue;
      }
    } else if (arg.startsWith('--context=')) {
      process.env.SYNZ_DOCK_CONTEXT = arg.split('=')[1];
      remaining.splice(i, 1);
      continue;
    } else if (arg === '-l' || arg === '--log-level') {
      if (remaining[i + 1]) {
        remaining.splice(i, 2);
        continue;
      }
    } else if (arg.startsWith('-l=') || arg.startsWith('--log-level=')) {
      remaining.splice(i, 1);
      continue;
    } else if (arg === '-D' || arg === '--debug') {
      remaining.splice(i, 1);
      continue;
    } else {
      break;
    }
    i++;
  }
  return remaining;
}

const args = extractGlobalFlags(rawArgs);
const pkg = require('../package.json');

if (isDockerInvoker && (args.includes('--version') || (args.length === 1 && args[0] === '-v'))) {
  console.log(`Docker version 29.9.1, build synz-${pkg.version}`);
  process.exit(0);
}

if (isDockerInvoker && args.length === 1 && args[0] === 'info') {
  args[0] = 'system';
  args.push('info');
}

if (!isDockerInvoker && args.length === 1 && (args[0] === '--version' || args[0] === '-v' || args[0] === '-V')) {
  console.log(`synz v${pkg.version}`);
  process.exit(0);
}

function printHelp() {
  console.log(`
${chalk.bold('SYNZ')} v${pkg.version} — ${chalk.dim('Container Engine, Compose, BuildKit & MicroVM/WSL2 Runtime')}

${chalk.bold('Engine & Runtime:')}
  synz setup                 Install the Linux / MicroVM / WSL2 runtime
  synz start | stop | status Manage the background daemon
  synz config                Configure VM CPUs, memory, disk, shares, proxy
  synz use | shim | env      Drop-in docker / docker-compose / Testcontainers integration
  synz ui                    Open the local web UI dashboard
  synz selftest | check      Run end-to-end diagnostics & API compatibility checks

${chalk.bold('Containers, Compose & Tools:')}
  synz run | ps | logs | exec | stop | rm | inspect
  synz build | buildx | images | pull | push | tag | login | logout
  synz compose <up|down|ps|logs|build|exec>
  synz volume | network | system | context | stats | top | cp | diff | commit
  synz workspace | service | k8s | ci | bench
`);
}

const ENGINE_SUBCOMMANDS = new Set([
  'setup', 'start', 'stop', 'status', 'check', 'selftest', 'daemon',
  'config', 'use', 'shim', 'env', 'vm-restart', 'migrate', 'ui',
  'autostart', 'app', 'tray', 'diagnose', 'reset',
]);

async function main() {
  const cmd = args[0];

  if (!cmd || cmd === '--help' || cmd === '-h' || cmd === 'help') {
    if (args[0] === 'help' && args[1]) {
      args.shift();
    } else {
      printHelp();
      return;
    }
  }

  const target = args[0];
  const rest = args.slice(1);

  if (target === 'dock' || target === 'engine') {
    await require('../src/commands/dock/dock').execute(rest);
    return;
  }

  if (
    ENGINE_SUBCOMMANDS.has(target) &&
    !(['start', 'stop'].includes(target) && rest.some(a => !a.startsWith('-')))
  ) {
    await require('../src/commands/dock/dock').execute([target, ...rest]);
    return;
  }

  if (target === 'ci') {
    await require('../src/commands/dock/ci').execute(rest);
    return;
  }

  if (target === 'bench') {
    await require('../src/commands/dock/bench').execute(rest);
    return;
  }

  const containerCmds = require('../src/commands/dock/containers');
  const match = containerCmds.find(c => c.name === target || (c.aliases && c.aliases.includes(target)));
  if (match) {
    await match.execute(rest, null, target);
    return;
  }

  console.error(chalk.red(`Unknown command "${target}". Run "synz --help" for usage.`));
  process.exitCode = 1;
}

main().catch((err) => {
  console.error(chalk.red(`synz error: ${err?.message || err}`));
  process.exit(1);
});
