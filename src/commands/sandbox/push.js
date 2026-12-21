/*
  src/commands/sandbox/push.js — push an image to a cloud registry by its short scheme.

  Usage:
    synz push ecr://my-app:latest                  AWS ECR (the account and region of the aws CLI)
    synz push gar://us-docker.pkg.dev/proj/repo/app:1   Google Artifact Registry (gcloud)
    synz push gcr://my-project/my-app:latest       gcr.io (gcloud)
    synz push ghcr://user/my-app:latest            GitHub (GITHUB_TOKEN, or an earlier synz login ghcr.io)
    synz push LOCAL ecr://my-app:latest            push the local image LOCAL under that name
    synz push --export my-app:latest [out.tar]     write the image to an archive (synz save)

  The scheme gets the registry host and a short-lived login from that cloud's
  CLI; the image is then tagged and pushed by dock (synz tag / login / push).
  A plain `synz push registry/app:tag` is the dock command itself.
*/

const chalk = require('chalk');
const { execFileSync } = require('child_process');

const sh = (cmd, args) => execFileSync(cmd, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

function cloudCli(cmd, args, setup) {
  try { return sh(cmd, args); } catch (e) {
    const why = e.code === 'ENOENT' ? `${cmd} is not installed` : (e.stderr || e.message).trim().split('\n').pop();
    throw new Error(`${why}\n  Setup: ${setup}`);
  }
}

/*
  { host, path, tag, username, password } for a scheme://path[:tag] target;
  username null means use the login dock already has for host.
*/
function resolveTarget(target, flags) {
  const m = /^([a-z]+):\/\/(.+)$/.exec(target);
  if (!m) throw new Error(`"${target}" is not a scheme://name target (ecr://, gar://, gcr://, ghcr://)`);
  const [, scheme, rest] = m;
  const tagAt = rest.lastIndexOf(':') > rest.lastIndexOf('/') ? rest.lastIndexOf(':') : -1;
  const ref = tagAt === -1 ? rest : rest.slice(0, tagAt);
  const tag = tagAt === -1 ? 'latest' : rest.slice(tagAt + 1);
  switch (scheme) {
    case 'ecr': {
      const region = process.env.AWS_REGION || process.env.AWS_DEFAULT_REGION || cloudCli('aws', ['configure', 'get', 'region'], 'aws configure');
      const account = cloudCli('aws', ['sts', 'get-caller-identity', '--query', 'Account', '--output', 'text'], 'aws configure');
      return {
        host: `${account}.dkr.ecr.${region}.amazonaws.com`, path: ref, tag, username: 'AWS',
        password: cloudCli('aws', ['ecr', 'get-login-password', '--region', region], 'aws configure'),
      };
    }
    case 'gar':
    case 'gcr': {
      const [first, ...more] = ref.split('/');
      const host = first.includes('.') ? first : 'gcr.io';
      return {
        host, path: first.includes('.') ? more.join('/') : ref, tag, username: 'oauth2accesstoken',
        password: cloudCli('gcloud', ['auth', 'print-access-token'], 'gcloud auth login'),
      };
    }
    case 'ghcr': {
      const password = flags.token || process.env.GITHUB_TOKEN || null;
      return { host: 'ghcr.io', path: ref, tag, username: password ? (flags.username || process.env.GITHUB_ACTOR || 'token') : null, password };
    }
    default:
      throw new Error(`unknown registry scheme "${scheme}://" (ecr, gar, gcr, ghcr)`);
  }
}

module.exports = {
  name: 'push',
  aliases: ['image-push', 'export'],
  description: 'Push an image to AWS ECR, Google Artifact Registry or GHCR by scheme (ecr:// gar:// ghcr://)',
  usage: 'synz push [LOCAL] <scheme://name:tag> | push --export IMAGE [out.tar]',
  examples: [
    'synz push ecr://my-app:latest',
    'synz push gar://us-docker.pkg.dev/my-project/apps/my-app:v1',
    'synz push ghcr://username/my-app:latest',
    'synz push --export postgres:16 ./postgres.tar',
  ],

  async execute(args = [], shell) {
    const { runCommand } = require('../../dock/cli/commands');
    const { DockApi } = require('../../dock/cli/api');
    const flags = {};
    const rest = [];
    for (let i = 0; i < args.length; i++) {
      const a = args[i];
      if (a === '--export' || a === 'export') flags.export = true;
      else if (/^--(username|token|output)$/.test(a) || a === '-o') flags[a.replace(/^-+/, '').replace(/^o$/, 'output')] = args[++i];
      else rest.push(a);
    }

    if (flags.export) {
      const image = rest[0];
      if (!image) { console.log(chalk.red('Usage: synz push --export <image>:<tag> [output.tar]')); return; }
      const out = flags.output || rest[1] || `${image.replace(/[/:@]+/g, '-')}.tar`;
      const code = await runCommand('save', ['-o', out, image]);
      if (code === 0) {
        console.log(chalk.green(`[OK] ${image} → ${out}`));
        console.log(chalk.dim(`  Load it on another machine: synz load -i ${out}`));
      }
      process.exitCode = code;
      return;
    }

    const target = rest[rest.length - 1];
    if (!target) {
      console.log(chalk.yellow(`Usage: ${module.exports.usage}`));
      return;
    }
    try {
      const t = resolveTarget(target, flags);
      const local = rest.length >= 2 ? rest[0] : `${t.path.split('/').pop()}:${t.tag}`;
      const remote = `${t.host}/${t.path}:${t.tag}`;
      const api = new DockApi();
      await api.ensureRunning({ quiet: true });
      try { await api.json('GET', `/images/${encodeURIComponent(local)}/json`); } catch (_) {
        throw new Error(`no local image "${local}"; build it (synz build -t ${local} .) or name it: synz push IMAGE ${target}`);
      }
      if (t.username) await api.json('POST', '/auth', { username: t.username, password: t.password, serveraddress: t.host });
      if (local !== remote && (await runCommand('tag', [local, remote])) !== 0) { process.exitCode = 1; return; }
      console.log(chalk.cyan(`Pushing ${local} → ${remote}`));
      const code = await runCommand('push', [remote]);
      if (code === 0) console.log(chalk.green(`\n[OK] Pushed: ${remote}`));
      process.exitCode = code;
    } catch (e) {
      console.log(chalk.red(`\n[Error] Push failed: ${e.message}`));
      process.exitCode = 1;
    }
  },
};

module.exports.resolveTarget = resolveTarget;
