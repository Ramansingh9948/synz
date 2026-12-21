#!/usr/bin/env node
/*
  tests/fixtures/fake-wsl.js — stands in for wsl.exe in unit tests.
    --list --quiet [--running]           prints the distro list in UTF-16LE (like wsl.exe)
    --terminate <distro>                 exit 0
    -d <distro> -u root --cd <dir> --exec <argv...>   runs argv locally
  Known Linux paths are mapped to harmless local commands.
*/
'use strict';
const { spawn } = require('child_process');
const args = process.argv.slice(2);
const distros = (process.env.FAKE_WSL_DISTROS ?? 'tnc-dock').split(',').filter(Boolean);
if (args[0] === '--list') {
  const running = args.includes('--running') ? (process.env.FAKE_WSL_RUNNING ?? 'tnc-dock').split(',').filter(Boolean) : distros;
  process.stdout.write(Buffer.from(running.map(d => `${d}\r\n`).join(''), 'utf16le'));
  process.exit(0);
}
if (args[0] === '--terminate') process.exit(0);
const exec = args.indexOf('--exec');
const cdIdx = args.indexOf('--cd');
if (args[0] !== '-d' || exec === -1 || !distros.includes(args[1])) { process.stderr.write('There is no distribution with the supplied name.\n'); process.exit(1); }
let argv = args.slice(exec + 1);
if (argv[0] === '/usr/local/bin/tnc-wsl-init') argv = [process.execPath, '-e', '0'];
const cwd = cdIdx !== -1 && args[cdIdx + 1] !== '/' ? args[cdIdx + 1] : process.cwd();
const child = spawn(argv[0], argv.slice(1), { cwd, stdio: 'inherit' });
child.on('close', code => process.exit(code ?? 1));
child.on('error', () => process.exit(127));
