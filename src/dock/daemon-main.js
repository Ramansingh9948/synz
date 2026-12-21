/*
  src/dock/daemon-main.js — Process entry point for the synz daemon.
  Started detached by "synz start", or by the login item of
  "synz autostart on" (launchd, systemd, the Windows Startup folder).

  Proxy and CA settings (dock config --https-proxy / --ca-cert) are read by
  Node only at startup: when they are not in this process's environment yet,
  the daemon runs itself once more with them and forwards signals to it.

  Rootless (a normal user on Linux): resource limits need a cgroup tree this
  user owns. When the daemon is not in one already (the systemd user service
  of `dock autostart on` is), it runs itself in a systemd user scope with
  Delegate=yes; see RootlessLinuxHost._setupCgroups. Without a user systemd it
  runs as it is, and limits are not enforced.
*/

'use strict';

const fs = require('fs');
const { spawn, spawnSync } = require('child_process');
const { DockDaemon } = require('./daemon');
const { daemonEnv } = require('./config');

const log = msg => console.log(`${new Date().toISOString()} ${msg}`);

function missingEnv() {
  if ((process.env.SYNZ_ENV_APPLIED || process.env.SYNZ_DOCK_ENV_APPLIED || process.env.TNC_DOCK_ENV_APPLIED) === '1') return null;
  let want;
  try { want = daemonEnv(); } catch (err) { log(`settings: ${err.message}`); return null; }
  return Object.entries(want).some(([k, v]) => process.env[k] !== v) ? want : null;
}

const SCOPE = ['systemd-run', '--user', '--scope', '--quiet', '--collect', '-p', 'Delegate=yes'];

function needsScope() {
  if ((process.env.SYNZ_SCOPED || process.env.SYNZ_DOCK_SCOPED || process.env.TNC_DOCK_SCOPED) === '1' || !require('./paths').rootlessMode()) return false;
  try {
    const own = fs.readFileSync('/proc/self/cgroup', 'utf8').split('\n').find(l => l.startsWith('0::')).slice(3).trim();
    fs.accessSync(`/sys/fs/cgroup${own}/cgroup.procs`, fs.constants.W_OK);
    return false;                                   // already in a delegated cgroup
  } catch (_) {}
  return spawnSync(SCOPE[0], [...SCOPE.slice(1), 'true'], { stdio: 'ignore', timeout: 10000 }).status === 0;
}

const want = missingEnv();
const scope = needsScope();
if (want || scope) {
  if (want) log(`applying proxy/CA settings (${Object.keys(want).filter(k => k === k.toUpperCase()).join(', ')})`);
  if (scope) log('rootless: running in a systemd user scope with a delegated cgroup (resource limits)');
  const [cmd, ...args] = scope ? [...SCOPE, '--', process.execPath, __filename] : [process.execPath, __filename];
  const child = spawn(cmd, args, { stdio: 'inherit', env: { ...process.env, ...(want || {}), SYNZ_ENV_APPLIED: '1', SYNZ_SCOPED: '1', SYNZ_DOCK_ENV_APPLIED: '1', SYNZ_DOCK_SCOPED: '1', TNC_DOCK_ENV_APPLIED: '1', TNC_DOCK_SCOPED: '1' } });
  for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, () => child.kill(sig));
  child.on('exit', (code, signal) => process.exit(code ?? (signal ? 0 : 1)));
} else {
  const daemon = new DockDaemon({ log });

  let stopping = false;
  const shutdown = async signal => {
    if (stopping) return;
    stopping = true;
    log(`received ${signal}, shutting down`);
    await daemon.stop();
    process.exit(0);
  };

  process.on('SIGINT',  () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));

  daemon.start().catch(err => {
    log(`failed to start: ${err.message}`);
    // Another dock already serves the socket (the login item raced `dock start`): nothing to do.
    process.exit(err.alreadyRunning ? 0 : 1);
  });
}
