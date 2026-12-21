/*
  src/dock/cli/compat-cmds.js — Docker CLI compatibility commands: context, buildx, builder.
*/

'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const { dockHome, dockPaths } = require('../paths');
const { parseArgs, UsageError } = require('./args');
const fmt = require('./format');

const CONTEXT_USAGE = `Usage: synz context COMMAND

Manage dock engine contexts.

Commands:
  ls          List contexts
  show        Print the name of the current context
  use         Set the current context
  inspect     Display detailed information on one or more contexts
  create      Create a context
  rm          Remove one or more contexts`;

const BUILDX_USAGE = `Usage: synz buildx COMMAND

Extended build capabilities with BuildKit.

Commands:
  build       Start a build (alias of build, supports --load, --progress, --metadata-file)
  ls          List builder instances
  inspect     Inspect current builder instance
  prune       Remove build cache
  version     Show buildx version information`;

const BUILDER_USAGE = `Usage: synz builder prune [-f] [-a]

Manage builds and build cache.`;

function contextsFile(home = dockHome()) {
  return path.join(home, 'contexts.json');
}

function defaultEndpoint(home = dockHome()) {
  const sock = dockPaths(home).socket;
  return process.platform === 'win32' ? `npipe://${sock.replace(/\\/g, '/')}` : `unix://${sock}`;
}

function readContextStore(home = dockHome()) {
  const file = contextsFile(home);
  let data = { current: 'synz', contexts: {} };
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (parsed && typeof parsed === 'object') data = { current: parsed.current || 'synz', contexts: parsed.contexts || {} };
  } catch (_) {}
  const ep = defaultEndpoint(home);
  const builtins = {
    default: { name: 'default', description: 'Current DOCKER_HOST based configuration', host: process.env.DOCKER_HOST || ep, builtin: true },
    synz: { name: 'synz', description: 'SYNZ dock engine', host: ep, builtin: true },
  };
  return { file, current: data.current, custom: data.contexts, all: { ...builtins, ...data.contexts } };
}

function writeContextStore(file, current, custom) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify({ current, contexts: custom }, null, 2) + '\n');
}

function parseDockerEndpoint(spec) {
  const s = String(spec || '').trim();
  const parts = s.split(',').map(p => p.trim()).filter(Boolean);
  for (const p of parts) {
    if (p.startsWith('host=')) return p.slice(5);
  }
  if (s && !s.includes('=')) return s;
  return '';
}

async function contextCmd(argv, { out }) {
  const [sub = 'ls', ...rest] = argv;
  if (['--help', '-h', 'help'].includes(sub)) { out.write(CONTEXT_USAGE + '\n'); return 0; }
  const store = readContextStore();

  switch (sub) {
    case 'ls':
    case 'list': {
      const { opts: o } = parseArgs(rest, { quiet: { short: 'q', type: 'bool' }, format: { type: 'string' }, json: { type: 'bool' } });
      const list = Object.values(store.all);
      if (o.quiet) {
        for (const c of list) out.write(`${c.name}\n`);
        return 0;
      }
      if (o.json || o.format === 'json') {
        out.write(JSON.stringify(list.map(c => ({ Name: c.name, Current: c.name === store.current, Description: c.description || '', DockerEndpoint: c.host })), null, 2) + '\n');
        return 0;
      }
      fmt.table(['NAME', 'DESCRIPTION', 'DOCKER ENDPOINT'], list.map(c => [
        `${c.name}${c.name === store.current ? ' *' : ''}`,
        c.description || '',
        c.host,
      ]), { out });
      return 0;
    }
    case 'show': {
      out.write(`${(process.env.SYNZ_CONTEXT || process.env.SYNZ_DOCK_CONTEXT || process.env.TNC_DOCK_CONTEXT) || store.current}\n`);
      return 0;
    }
    case 'use': {
      const { args } = parseArgs(rest, {});
      if (args.length !== 1) throw new UsageError('context use takes one context name');
      const name = args[0];
      if (!store.all[name]) throw new UsageError(`context "${name}" does not exist`);
      writeContextStore(store.file, name, store.custom);
      out.write(`${name}\n`);
      return 0;
    }
    case 'inspect': {
      const { args } = parseArgs(rest, {});
      const targets = args.length ? args : [(process.env.SYNZ_CONTEXT || process.env.SYNZ_DOCK_CONTEXT || process.env.TNC_DOCK_CONTEXT) || store.current];
      const res = targets.map(name => {
        const c = store.all[name];
        if (!c) throw new UsageError(`context "${name}" does not exist`);
        return {
          Name: c.name,
          Metadata: { Description: c.description || '' },
          Endpoints: { docker: { Host: c.host, SkipTLSVerify: false } },
        };
      });
      out.write(JSON.stringify(res, null, 2) + '\n');
      return 0;
    }
    case 'create': {
      const { opts: o, args } = parseArgs(rest, { description: { type: 'string' }, docker: { type: 'string' } });
      if (args.length !== 1) throw new UsageError('context create takes one context name');
      const name = args[0];
      if (store.all[name]) throw new UsageError(`context "${name}" already exists`);
      const host = parseDockerEndpoint(o.docker) || defaultEndpoint();
      store.custom[name] = { name, description: o.description || '', host, createdAt: new Date().toISOString() };
      writeContextStore(store.file, store.current, store.custom);
      out.write(`${name}\n`);
      return 0;
    }
    case 'rm':
    case 'remove': {
      const { opts: o, args } = parseArgs(rest, { force: { short: 'f', type: 'bool' } });
      if (!args.length) throw new UsageError('context rm takes at least one context name');
      for (const name of args) {
        if (store.all[name]?.builtin) throw new UsageError(`cannot remove built-in context "${name}"`);
        if (!store.custom[name]) {
          if (o.force) continue;
          throw new UsageError(`context "${name}" does not exist`);
        }
        delete store.custom[name];
        if (store.current === name) store.current = 'synz';
        out.write(`${name}\n`);
      }
      writeContextStore(store.file, store.current, store.custom);
      return 0;
    }
    default:
      throw new UsageError(`unknown context command "${sub}" (ls, show, use, inspect, create, rm)`);
  }
}

function stripBuildxFlags(argv) {
  const forwarded = [];
  let metadataFile = null;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--load') continue;
    if (a === '--metadata-file' && argv[i + 1]) { metadataFile = argv[++i]; continue; }
    if (a.startsWith('--metadata-file=')) { metadataFile = a.slice('--metadata-file='.length); continue; }
    if (a === '--progress' && argv[i + 1]) { i++; continue; }
    if (a.startsWith('--progress=')) continue;
    if (a === '--builder' && argv[i + 1]) { i++; continue; }
    if (a.startsWith('--builder=')) continue;
    if (a.startsWith('--provenance') || a.startsWith('--sbom')) {
      if ((a === '--provenance' || a === '--sbom') && argv[i + 1] && !argv[i + 1].startsWith('-')) i++;
      continue;
    }
    forwarded.push(a);
  }
  return { forwarded, metadataFile };
}

function hostPlatforms() {
  const arch = { arm64: 'arm64', x64: 'amd64' }[process.arch] || process.arch;
  return arch === 'arm64' ? 'linux/arm64, linux/amd64' : `linux/${arch}`;
}

async function builderCmd(argv, { api, out }) {
  const [sub = 'prune', ...rest] = argv;
  if (['--help', '-h', 'help'].includes(sub)) { out.write(BUILDER_USAGE + '\n'); return 0; }
  if (sub === 'prune') {
    parseArgs(rest, { force: { short: 'f', type: 'bool' }, all: { short: 'a', type: 'bool' } });
    const r = await api.json('POST', '/build/prune');
    out.write(`Total reclaimed space: ${fmt.size(r.SpaceReclaimed || 0)}\n`);
    return 0;
  }
  throw new UsageError(`unknown builder command "${sub}" (prune)`);
}

function findBuildxPlugin() {
  const cfgDir = process.env.DOCKER_CONFIG || path.join(os.homedir(), '.docker');
  const name = process.platform === 'win32' ? 'docker-buildx.exe' : 'docker-buildx';
  const candidate = path.join(cfgDir, 'cli-plugins', name);
  return fs.existsSync(candidate) ? candidate : null;
}

async function buildxCmd(argv, ctx, buildFn) {
  const plugin = findBuildxPlugin();
  if (plugin && (process.env.SYNZ_DOCKER_SHIM || process.env.TNC_DOCKER_SHIM) === '1' && process.env.DOCKER_CONFIG) {
    const env = { ...process.env };
    if (!env.DOCKER_HOST) env.DOCKER_HOST = `unix://${dockPaths().socket}`;
    const r = spawnSync(plugin, argv, { stdio: 'inherit', env });
    return r.status ?? 1;
  }
  const [sub = 'ls', ...rest] = argv;
  const { api, out } = ctx;
  if (['--help', '-h', 'help'].includes(sub)) { out.write(BUILDX_USAGE + '\n'); return 0; }

  switch (sub) {
    case 'version': {
      let ver = '0.2.10';
      try { ver = require('../../../package.json').version || ver; } catch (_) {}
      out.write(`github.com/docker/buildx v0.19.0 synz-${ver}\n`);
      return 0;
    }
    case 'ls': {
      const running = await api.json('GET', '/_ping').then(() => true).catch(() => false);
      fmt.table(['NAME/NODE', 'DRIVER/ENDPOINT', 'STATUS', 'PLATFORMS'], [
        ['synz *', 'docker', running ? 'running' : 'inactive', hostPlatforms()],
      ], { out });
      return 0;
    }
    case 'inspect': {
      const running = await api.json('GET', '/_ping').then(() => true).catch(() => false);
      out.write(`Name:          synz\nDriver:        docker\nStatus:        ${running ? 'running' : 'inactive'}\nBuildKit version: v0.33.1\nPlatforms:     ${hostPlatforms()}\n`);
      return 0;
    }
    case 'du': {
      const df = await api.json('GET', '/system/df');
      const list = df.BuildCache || [];
      const total = list.reduce((a, b) => a + (b.Size || 0), 0);
      out.write(`ID\tRECLAIMABLE\tSIZE\tLAST ACCESSED\n`);
      for (const b of list) out.write(`${b.ID || '-'}\t${b.InUse ? 'false' : 'true'}\t${fmt.size(b.Size || 0)}\t${b.LastUsedAt || '-'}\n`);
      out.write(`Total:\t${fmt.size(total)}\n`);
      return 0;
    }
    case 'use':
    case 'create': {
      out.write('synz\n');
      return 0;
    }
    case 'prune':
      return builderCmd(['prune', ...rest], ctx);
    case 'build': {
      const { forwarded, metadataFile } = stripBuildxFlags(rest);
      const code = await buildFn(forwarded, ctx);
      if (code === 0 && metadataFile) {
        fs.writeFileSync(path.resolve(metadataFile), JSON.stringify({ 'tnc.builder': 'synz' }, null, 2) + '\n');
      }
      return code;
    }
    default:
      throw new UsageError(`unknown buildx command "${sub}" (build, ls, inspect, du, prune, version)`);
  }
}

module.exports = {
  contextCmd, buildxCmd, builderCmd, readContextStore,
  CONTEXT_USAGE, BUILDX_USAGE, BUILDER_USAGE,
};
