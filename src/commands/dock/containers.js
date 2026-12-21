/*
  src/commands/dock/containers.js — registers the container commands
  (run, ps, logs, exec, build, compose, …) backed by the dock engine.
  The implementations live in src/dock/cli/.
*/

'use strict';

const { runCommand } = require('../../dock/cli/commands');

const DESCRIPTIONS = {
  run: 'Run a container (pulls the image if needed)',
  create: 'Create a container without starting it',
  start: 'Start stopped containers',
  stop: 'Stop running containers',
  restart: 'Restart containers',
  kill: 'Send a signal to containers',
  rm: 'Remove containers',
  wait: 'Wait for containers to stop and print exit codes',
  ps: 'List containers',
  logs: 'Show container output',
  exec: 'Run a command in a running container',
  inspect: 'Show details of containers, images, volumes or networks',
  images: 'List images',
  pull: 'Download an image',
  push: 'Upload an image to a registry (also: sandbox push ecr://… / --export)',
  login: 'Log in to a container registry (-u USER [REGISTRY])',
  logout: 'Log out of a container registry ([REGISTRY])',
  rmi: 'Remove images',
  tag: 'Give an image another name',
  manifest: 'Multi-platform images from local images (create, inspect, push, rm)',
  search: 'Search the public image registry',
  events: 'Stream engine events (container, image, volume, network)',
  build: 'Build an image from a Containerfile',
  trust: 'Sign images and check their signatures (key generate, sign, verify)',
  scan: 'Packages and known vulnerabilities of an image (also: image scan), or its SBOM',
  cp: 'Copy files between a container and this machine (CONTAINER:PATH)',
  stats: 'Live CPU, memory, network and disk use of containers',
  top: 'Show the processes of a container',
  pause: 'Freeze every process of containers',
  unpause: 'Thaw paused containers',
  rename: 'Rename a container',
  update: 'Change memory/CPU limits or the restart policy of containers',
  diff: 'Show files changed in a container',
  port: 'Show the published ports of a container',
  commit: 'Make an image from a container\'s changes',
  save: 'Write images to a tar file (loads in any engine)',
  load: 'Read images from a tar file',
  import: 'Make an image from a root filesystem tar',
  compose: 'Run multi-container apps from a compose file',
  workspace: 'One secure container per project for all coding agents and editors (Claude, Codex, Antigravity, Cursor)',
  service: 'Dev databases as containers: postgres, redis, mysql (start, stop, status, logs, rm)',
  registry: 'A local image registry as a container (start [--lan], stop, status, push, pull, trust)',
  k8s: 'A local Kubernetes cluster in one command (up, status, down, rm, load, kubectl)',
  capsule: 'Older name for image commands (build, images, run, rmi)',
  vault: 'Older name for volume commands, plus backup and restore',
  mesh: 'Older name for network commands',
  stack: 'Older name for compose',
  vm: 'Older name for dock setup/start/stop/status',
  volume: 'Manage volumes',
  network: 'Manage networks',
  system: 'Disk usage, cleanup and engine info',
  info: 'Display system-wide information',
  context: 'Manage dock engine contexts (ls, show, use, inspect, create, rm)',
  buildx: 'Extended build capabilities with BuildKit (build, ls, inspect, prune, version)',
  builder: 'Manage builds and build cache (prune)',
  container: 'Manage containers (ls, rm, prune, …)',
  image: 'Manage images (ls, rm, prune, …)',
};

// The CLI exits as soon as these resolve; they handle their own streaming.
const NAMES = Object.keys(DESCRIPTIONS);

/*
  push shares its name with `synz push ecr://... / --export` (src/commands/sandbox/push.js).
  The registry form is picked when the arguments look like a standard image target;
  scheme/export forms go to sandbox/push.
*/
const REGISTRY_FORM = {
  push: args => !args.some(a => /^[a-z][a-z0-9+.-]*:\/\//.test(a) || /^--export/.test(a)) && args[0] !== 'export',
};
const LEGACY = { push: '../sandbox/push' };
// Short names people already type.
const ALIASES = { volume: ['vol', 'volumes'], network: ['net', 'networks'], images: ['img'], service: ['svc', 'services', 'db'], capsule: ['cap'], vm: ['microvm', 'vz'], k8s: ['kube', 'kubernetes'] };

async function runLegacy(name, args, shell, invokedAs) {
  const cmd = require(LEGACY[name]);
  return cmd.execute(args, shell, invokedAs);
}

const tryAliases = name => {
  try { return { aliases: require(LEGACY[name]).aliases }; } catch (_) {
    return {};
  }
};

module.exports = NAMES.map(name => ({
  name,
  description: DESCRIPTIONS[name],
  usage: `synz ${name} --help`,
  requiresAuth: false,
  selfExiting: true,
  ...(LEGACY[name] ? tryAliases(name) : ALIASES[name] ? { aliases: ALIASES[name] } : {}),
  async execute(args = [], shell, invokedAs = name) {
    if (LEGACY[name] && (invokedAs !== name || !REGISTRY_FORM[name](args))) return runLegacy(name, args, shell, invokedAs);

    // Background Job logs interception if target is a background job/server
    if (name === 'logs' && shell?.jobManager) {
      const target = args.find(a => !a.startsWith('-'));
      const job = shell.jobManager.getJob(target);
      if (job) {
        const follow = args.includes('-f') || args.includes('--follow');
        const linesIdx = args.indexOf('-n');
        const lines = linesIdx !== -1 && args[linesIdx + 1] ? parseInt(args[linesIdx + 1], 10) : 30;
        await shell.jobManager.tailLogs(job.id, {
          lines,
          follow,
          onLine: (line) => process.stdout.write(line + (line.endsWith('\n') ? '' : '\n'))
        });
        return;
      }
    }

    process.exitCode = await runCommand(name, args);
  },
}));
module.exports.REGISTRY_FORM = REGISTRY_FORM;
module.exports.NAMES = NAMES;
// every name and alias that reaches these commands (bin/synz.js exits when they resolve)
module.exports.ALL_NAMES = module.exports.flatMap(c => [c.name, ...(c.aliases || [])]);
