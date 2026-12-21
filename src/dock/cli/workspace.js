/*
  src/dock/cli/workspace.js — synz workspace: one secure TNC container per
  project that every coding agent and editor connects to.

    workspace up [PATH]          create or start it, print how to connect
                                 (--compose / --network: reach compose services by name)
    workspace ls                 list workspaces
    workspace shell [NAME]       login shell inside (as tnc, no capabilities)
    workspace exec NAME CMD…     run a command inside (claude, codex, npm test, …)
    workspace ssh-config [NAME]  print the SSH host entries
    workspace stop NAME | rm NAME

  The container recipe and key handling live in ../workspace/workspace.js.
*/

'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const chalk = require('chalk');
const { EngineError, qs } = require('./api');
const { parseArgs, parseBytes, UsageError } = require('./args');
const { packContext } = require('./context');
const { dockPaths } = require('../paths');
const fmt = require('./format');
const ws = require('../workspace/workspace');
const { BUILD_FILE_PARAM, COMPOSE_LEGACY_FILES } = require('../api/wire');

const home = () => dockPaths().home;

async function findContainer(api, name) {
  try { return await api.json('GET', `/containers/${ws.containerName(name)}/json`); } catch (e) {
    if (e instanceof EngineError && e.status === 404) return null;
    throw e;
  }
}

async function imageExists(api, tag) {
  try { await api.json('GET', `/images/${tag}/json`); return true; } catch (e) {
    if (e instanceof EngineError && e.status === 404) return false;
    throw e;
  }
}

async function buildImage(api, tag, agents, { err, quiet }) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tnc-workspace-image-'));
  try {
    ws.writeImageContext(dir);
    const { tar, buildFile } = packContext(dir);
    if (!quiet) err.write(chalk.dim(`building the workspace image ${tag} (once; agents: ${agents.join(' ') || 'none'})\n`));
    await api.progress('POST', `/build${qs({ t: tag, [BUILD_FILE_PARAM]: buildFile, buildargs: { AGENTS: agents.join(' ') } })}`, tar, msg => {
      if (msg.stream && !quiet && /^Step |^Successfully/.test(msg.stream)) err.write(chalk.dim(msg.stream));
    }, { 'Content-Type': 'application/x-tar' });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

function resolveName(args, required = true) {
  if (args[0]) return ws.workspaceName(args[0]);
  if (!required) return null;
  return ws.workspaceName(path.basename(process.cwd()));
}

const pathsOf = meta => meta.paths || (meta.path ? [meta.path] : []);
const mountsOf = meta => ws.folderMounts(pathsOf(meta));
// What editors and agent apps should open: /work, or the multi-folder .code-workspace file.
const openTarget = meta => (pathsOf(meta).length > 1 ? `/run/tnc-workspace/${meta.name}.code-workspace` : '/work');

function connectHelp(meta, { out, sshConfigChanged, sshConfigFile, sshConfigWritten, projects = [] }) {
  const { detectApps } = require('../workspace/apps');
  const host = ws.sshHost(meta.name);
  const ssh = sshConfigWritten ? `ssh ${host}` : `ssh -F ${sshConfigFile} ${host}`;
  const b = chalk.bold;
  const c = chalk.cyan;
  const mounts = mountsOf(meta);
  const folder = mounts.length > 1 ? '/work' : '/work';

  out.write(`\n${chalk.green('✓')} Workspace ${b(meta.name)} is running. SSH host: ${c(host)}\n\n`);
  out.write(`${b('Your folders inside it')} (same files as on your Mac, live):\n`);
  for (const m of mounts) out.write(`   ${m.host}  →  ${c(m.target)}\n`);
  out.write('\n');
  if (meta.joined?.length) {
    out.write(`${b('Services it reaches by name')} (networks: ${meta.joined.join(', ')}):\n`);
    for (const pr of projects) {
      out.write(`   compose project ${pr.p.name}: ${Object.keys(pr.p.services).map(s => c(s)).join(', ')}\n`);
    }
    const extra = (meta.networks || []);
    if (extra.length) out.write(`   any container on ${extra.join(', ')}, by its name or alias\n`);
    out.write(chalk.dim(`   e.g. synz workspace exec ${meta.name} getent hosts ${projects[0] ? Object.keys(projects[0].p.services)[0] : 'NAME'} · names resolve once those containers run (synz compose up)\n\n`));
  }

  out.write(`${b('Open it in your apps')} (all of them share this one workspace):\n\n`);
  const rows = detectApps();
  let n = 1;
  for (const a of rows) {
    const mark = a.ready ? chalk.green('●') : chalk.dim('○');
    out.write(`  ${mark} ${b(a.label)}${a.ready ? '' : chalk.dim(`  (${a.note})`)}\n`);
    if (a.kind === 'editor') {
      out.write(`      ${c(`synz workspace open ${meta.name} --app ${a.id}`)}\n`);
      out.write(chalk.dim(`      or in the app: Cmd+Shift+P → "Remote-SSH: Connect to Host" → ${host} → open ${openTarget(meta)}\n`));
    } else if (a.id === 'claude') {
      out.write(`      Code tab → environment picker (where it says Local) → SSH → ${c(host)} → folder ${c(folder)}\n`);
      out.write(chalk.dim('      Claude installs its engine in the workspace the first time; your Claude login is used inside it.\n'));
    } else if (a.id === 'codex') {
      out.write(`      Settings → Connections → enable ${c(host)} → pick folder ${c(folder)}\n`);
      out.write(chalk.dim(`      First, log Codex in inside the workspace once: synz workspace exec ${meta.name} codex login --device-auth\n`));
    }
    out.write('\n');
    n++;
  }
  out.write(`  ${chalk.green('●')} ${b('Terminal')}\n      ${c(ssh)}   ${chalk.dim(`(then: claude, codex, npm test, …)`)}\n\n`);
  out.write(chalk.dim(`Status of every app: synz workspace apps   ·   Stop: synz workspace stop ${meta.name}   ·   Remove: synz workspace rm ${meta.name} (folders are never touched)\n`));
  if (sshConfigWritten) {
    out.write(chalk.dim(`SSH: 127.0.0.1:${meta.port}, key-only, host key pinned.${sshConfigChanged ? ` Host ${host} written to ${ws.userSshConfig()} (inside the synz block).` : ''}\n`));
  } else {
    out.write(chalk.dim('~/.ssh/config was not changed (--no-ssh-config), so apps will not list the host; only the ssh -F command above works.\n'));
  }
}

/* ── networks: --network and compose projects ─────────────────────────── */

const UP_FLAGS = {
  name: { type: 'string' }, port: { type: 'string' }, memory: { short: 'm', type: 'string', default: '2g' },
  cpus: { type: 'string', default: '2' }, agents: { type: 'string' }, rebuild: { type: 'bool' },
  'no-ssh-config': { type: 'bool' }, quiet: { short: 'q', type: 'bool' },
  network: { type: 'list' }, compose: { type: 'string' }, 'no-compose': { type: 'bool' },
};

// Bare --compose (no FILE|DIR after it) means "the compose file in the workspace folder".
function parseUpArgs(argv) {
  const fixed = argv.map((a, i) => (a === '--compose' && (i + 1 >= argv.length || argv[i + 1].startsWith('-')) ? '--compose=' : a));
  return parseArgs(fixed, UP_FLAGS);
}

function composeFileIn(dir) {
  const { FILES } = require('./compose');
  for (const f of FILES) if (fs.existsSync(path.join(dir, f))) return path.join(dir, f);
  return null;
}

// --compose FILE|DIR → absolute compose file (stored in workspace.json).
function composeFileArg(arg) {
  const p = path.resolve(arg);
  if (!fs.existsSync(p)) throw new UsageError(`--compose: ${p} does not exist`);
  if (!fs.statSync(p).isDirectory()) return p;
  const f = composeFileIn(p);
  if (!f) throw new UsageError(`--compose: no compose.yaml, compose.yml, ${COMPOSE_LEGACY_FILES.join(', ')} in ${p}`);
  return f;
}

/*
  The compose projects a workspace joins: [{ p, nets }] where p is the loaded
  project (name resolved like synz compose: TNC_COMPOSE_PROJECT, the file's
  name:, else its folder) and nets its networks. 'auto' looks in each workspace
  folder itself (not parents); a broken file found that way is skipped with a warning.
*/
function composeProjects(compose, projectDirs, { warn = () => {}, required = false } = {}) {
  const { loadProject, projectNetworks } = require('./compose');
  if (!compose) return [];
  const files = compose === 'auto' ? projectDirs.map(composeFileIn).filter(Boolean) : [compose];
  if (required && !files.length) throw new UsageError(`--compose: no compose file in ${projectDirs.join(', ')}; pass --compose FILE|DIR`);
  if (compose !== 'auto' && !fs.existsSync(compose)) throw new UsageError(`compose file ${compose} (remembered for this workspace) is gone; pass --compose FILE|DIR or --no-compose`);
  const out = [];
  for (const file of files) {
    try {
      const p = loadProject({ file });
      out.push({ p, nets: projectNetworks(p) });
    } catch (e) {
      if (compose !== 'auto' || required) throw e;
      warn(`skipping ${file}: ${e.message}`);
    }
  }
  return out;
}

async function networkExists(api, name) {
  try { await api.json('GET', `/networks/${encodeURIComponent(name)}`); return true; } catch (e) {
    if (e instanceof EngineError && e.status === 404) return false;
    throw e;
  }
}

/*
  Puts the workspace container on exactly the wanted networks (plus its own
  default one). Compose networks that don't exist yet are created the way
  synz compose up would create them, so the order of the two commands does
  not matter. Networks it joined on an earlier up and no longer wants are
  disconnected. Returns the networks it is on now (besides the default).
*/
async function joinNetworks(api, id, { networks, projects, joinedBefore = [], explicitCompose = false, err, quiet }) {
  const { ensureNetworks } = require('./compose');
  const say = m => { if (!quiet) err.write(chalk.dim(m + '\n')); };
  for (const n of networks) {
    if (!(await networkExists(api, n))) throw new UsageError(`network ${n} does not exist; create it with: synz network create ${n}`);
  }
  const usable = [];
  for (const pr of projects) {
    try {
      await ensureNetworks(api, pr.p, pr.p.services, (_, n) => say(`created network ${n} for compose project ${pr.p.name} (synz compose up will use it)`));
      usable.push(pr);
    } catch (e) {
      if (explicitCompose) throw e;
      say(`not joining compose project ${pr.p.name}: ${e.message}`);
    }
  }
  const want = ws.wantedNetworks(networks, usable.flatMap(pr => pr.nets)).filter(n => n !== 'bridge');
  const info = await api.json('GET', `/containers/${id}/json`);
  const on = Object.keys(info.NetworkSettings?.Networks || {});
  for (const n of want) {
    if (!on.includes(n)) await api.json('POST', `/networks/${encodeURIComponent(n)}/connect`, { Container: id });
  }
  for (const n of joinedBefore) {
    if (n !== 'bridge' && !want.includes(n) && on.includes(n)) {
      await api.json('POST', `/networks/${encodeURIComponent(n)}/disconnect`, { Container: id }).catch(() => {});
      say(`left network ${n}`);
    }
  }
  return { joined: want, projects: usable };
}

async function up(argv, { api, out, err }) {
  const { opts: o, args } = parseUpArgs(argv);
  const projectDirs = (args.length ? args : ['.']).map(a => {
    const d = fs.realpathSync(path.resolve(a));
    if (!fs.statSync(d).isDirectory()) throw new UsageError(`${d} is not a folder`);
    if (d === os.homedir() || d === '/') throw new UsageError('pick project folders, not your whole home or /');
    return d;
  });
  if (new Set(projectDirs).size !== projectDirs.length) throw new UsageError('the same folder is listed twice');
  if (projectDirs.length > 1 && !o.name) throw new UsageError('several folders need a workspace name: --name NAME');
  const mounts = ws.folderMounts(projectDirs);
  const name = ws.workspaceName(o.name || path.basename(projectDirs[0]));
  const dockHome = home();
  const agents = ws.agentPackages(o.agents);
  const image = ws.imageTag(agents);
  const pathLabel = projectDirs.join('\n');

  let meta = ws.readMeta(dockHome, name);
  const choice = ws.networkChoice(meta, {
    network: o.network, noCompose: o['no-compose'],
    compose: o.compose === undefined || o.compose === '' ? o.compose : composeFileArg(o.compose),
  });
  const projects = composeProjects(choice.compose, projectDirs, {
    warn: m => err.write(chalk.yellow(`warning: ${m}\n`)), required: o.compose === '',
  });
  let c = await findContainer(api, name);
  const servedNow = c?.Config?.Labels?.[`${ws.LABEL}.path`];
  const foldersChanged = !!(c && servedNow && servedNow !== pathLabel);
  if (foldersChanged && args.length === 0) {
    throw new UsageError(`workspace "${name}" serves ${servedNow.split('\n').join(', ')}; pass its folders or a different --name`);
  }
  if (c && (o.rebuild || foldersChanged || (o.agents !== undefined && c.Config.Image !== image) || (o.port && meta && String(meta.port) !== o.port))) {
    await api.json('DELETE', `/containers/${c.Id}?force=1`);   // the home volume (logins, editor servers) stays
    c = null;
    if (foldersChanged) err.write(chalk.dim(`folders changed; recreating workspace ${name} (logins in its home volume are kept)\n`));
  }

  if (!c) {
    const taken = ws.listMeta(dockHome).filter(m => m.name !== name).map(m => m.port);
    const port = o.port ? parseInt(o.port, 10) : (meta?.port && await ws.portFree(meta.port) ? meta.port : await ws.pickPort(taken));
    if (!Number.isInteger(port) || port < 1 || port > 65535) throw new UsageError(`invalid --port ${o.port}`);
    const keys = ws.ensureKeys(dockHome, name, port);
    ws.writeCodeWorkspace(keys.server, name, mounts);
    if (o.rebuild || !(await imageExists(api, image))) await buildImage(api, image, agents, { err, quiet: o.quiet });
    meta = { name, path: projectDirs[0], paths: projectDirs, port, image, agents, createdAt: meta?.createdAt || new Date().toISOString() };
    ws.saveMeta(dockHome, meta);
    const body = ws.containerBody({
      name, image, mounts, serverDir: keys.server, port,
      memory: parseBytes(o.memory), nanoCpus: Math.round(parseFloat(o.cpus) * 1e9),
    });
    const created = await api.json('POST', `/containers/create${qs({ name: ws.containerName(name) })}`, body);
    c = { Id: created.Id, State: { Running: false } };
  }
  const joined = await joinNetworks(api, c.Id, {
    networks: choice.networks, projects, joinedBefore: meta?.joined || [],
    explicitCompose: o.compose !== undefined, err, quiet: o.quiet,
  });
  meta = { ...(ws.readMeta(dockHome, name) || meta), networks: choice.networks, compose: choice.compose, joined: joined.joined };
  ws.saveMeta(dockHome, meta);
  if (!c.State?.Running) await api.json('POST', `/containers/${c.Id}/start`);

  const ok = await waitForSsh(api, c.Id);
  if (!ok) {
    const logs = await api.stream('GET', `/containers/${c.Id}/logs${qs({ stdout: 1, stderr: 1, tail: 20 })}`).then(async r => {
      const chunks = []; for await (const ch of r) chunks.push(ch); return Buffer.concat(chunks).toString('utf8').replace(/[\x00-\x08]/g, '');
    }).catch(() => '');
    throw new Error(`workspace ssh did not come up on 127.0.0.1:${meta.port}\n${logs.trim()}`);
  }

  const sshConfigFile = ws.writeSshConfig(dockHome);
  const sshConfigChanged = o['no-ssh-config'] ? false : ws.syncUserSshConfig(dockHome);
  if (o.quiet) { out.write(`${ws.sshHost(name)}\n`); return 0; }
  connectHelp(meta, { out, sshConfigChanged, sshConfigFile, sshConfigWritten: !o['no-ssh-config'], projects: joined.projects });
  return 0;
}

// Opens an editor app (Cursor, Antigravity IDE, VS Code) straight onto the workspace.
async function open(argv, { api, out }) {
  const { detectApps, openEditor, APPS } = require('../workspace/apps');
  const { opts: o, args } = parseArgs(argv, { app: { short: 'a', type: 'string' } });
  const name = resolveName(args);
  const meta = ws.readMeta(home(), name);
  if (!meta) throw new UsageError(`no workspace "${name}"; start one with: synz workspace up`);
  const c = await findContainer(api, name);
  if (!c?.State?.Running) throw new UsageError(`workspace "${name}" is not running; run: synz workspace up ${pathsOf(meta).join(' ')}`);
  const apps = detectApps();
  const editors = apps.filter(a => a.kind === 'editor');
  let app;
  if (o.app) {
    if (!APPS[o.app]) throw new UsageError(`unknown app "${o.app}" (${Object.keys(APPS).join(', ')})`);
    app = apps.find(a => a.id === o.app);
    if (app.kind !== 'editor') {
      throw new UsageError(`${app.label} is connected inside the app, not from here: ${app.note}. Host: ${ws.sshHost(name)}`);
    }
    if (!app.ready) throw new UsageError(`${app.label}: ${app.note}`);
  } else {
    const ready = editors.filter(a => a.ready);
    if (ready.length !== 1) throw new UsageError(`pick one with --app (${ready.map(a => a.id).join(', ') || 'no editor app is ready; see synz workspace apps'})`);
    app = ready[0];
  }
  openEditor(app, ws.sshHost(name), openTarget(meta));
  out.write(`opening ${app.label} on ${ws.sshHost(name)}:${openTarget(meta)}\n`);
  out.write(chalk.dim('  first time: it installs its server in the workspace (a minute or two)\n'));
  return 0;
}

// Which desktop apps are installed and how each connects.
async function appsCmd(argv, { out }) {
  const { detectApps } = require('../workspace/apps');
  parseArgs(argv, {});
  const rows = detectApps().map(a => [a.label, a.bundle ? 'installed' : '-', a.ready ? 'ready' : 'no', a.note]);
  fmt.table(['APP', 'INSTALLED', 'READY', 'HOW'], rows, { out });
  return 0;
}

async function waitForSsh(api, id) {
  for (let i = 0; i < 60; i++) {
    const r = await api.json('GET', `/containers/${id}/probe${qs({ port: ws.SSH_PORT_IN })}`).catch(() => ({ ok: false }));
    if (r.ok) return true;
    const info = await api.json('GET', `/containers/${id}/json`).catch(() => null);
    if (info && !info.State.Running && info.State.Status === 'exited') return false;
    await new Promise(r => setTimeout(r, 250));
  }
  return false;
}

async function ls(argv, { api, out }) {
  parseArgs(argv, {});
  const rows = [];
  for (const m of ws.listMeta(home())) {
    const c = await findContainer(api, m.name);
    const nets = c ? Object.keys(c.NetworkSettings?.Networks || {}).filter(n => n !== 'bridge') : (m.joined || []);
    rows.push([m.name, c ? c.State.Status : 'removed', `${ws.sshHost(m.name)} (127.0.0.1:${m.port})`, nets.join(', ') || '-', pathsOf(m).join(', ')]);
  }
  if (!rows.length) { out.write('no workspaces yet: synz workspace up [FOLDER]\n'); return 0; }
  fmt.table(['NAME', 'STATUS', 'SSH HOST', 'NETWORKS', 'PROJECT'], rows, { out });
  return 0;
}

// Runs a command inside as tnc with no capabilities (same as an SSH session).
async function inside(name, cmd, ctx, { root = false, tty = process.stdin.isTTY } = {}) {
  const { COMMANDS } = require('./commands');
  const c = await findContainer(ctx.api, name);
  if (!c) throw new UsageError(`no workspace "${name}"; start one with: synz workspace up`);
  if (!c.State.Running) throw new UsageError(`workspace "${name}" is stopped; run: synz workspace up ${c.Config.Labels[`${ws.LABEL}.path`] || ''}`.trim());
  const flags = ['-i', ...(tty ? ['-t'] : []), '-w', '/work', '-e', `TERM=${process.env.TERM || 'xterm-256color'}`];
  const argv = root
    ? [...flags, '-u', 'root', ws.containerName(name), ...cmd]
    : [...flags, '-u', 'root', ws.containerName(name), ...ws.DROP.split(' '), 'bash', '-lc', 'exec "$@"', 'bash', ...cmd];
  return COMMANDS.exec(argv, ctx);
}

async function shell(argv, ctx) {
  const { args } = parseArgs(argv, {});
  return inside(resolveName(args), ['bash', '-l'], ctx);
}

async function exec(argv, ctx) {
  const { opts: o, args } = parseArgs(argv, { root: { type: 'bool' } }, { stopAtPositional: true });
  if (args.length < 2) throw new UsageError('exec takes NAME COMMAND…, e.g. synz workspace exec myapp claude');
  const [name, ...cmd] = args;
  return inside(ws.workspaceName(name), cmd, ctx, { root: o.root });
}

async function sshConfig(argv, { out }) {
  const { args } = parseArgs(argv, {});
  const name = resolveName(args, false);
  const list = ws.listMeta(home()).filter(m => !name || m.name === name);
  if (name && !list.length) throw new UsageError(`no workspace "${name}"`);
  for (const m of list) out.write(ws.hostEntry(m, home()) + '\n');
  return 0;
}

async function stop(argv, { api, out }) {
  const { args } = parseArgs(argv, {});
  const name = resolveName(args);
  const c = await findContainer(api, name);
  if (!c) throw new UsageError(`no workspace "${name}"`);
  await api.json('POST', `/containers/${c.Id}/stop`);
  out.write(`stopped workspace ${name}\n`);
  return 0;
}

async function rm(argv, { api, out }) {
  const { opts: o, args } = parseArgs(argv, { volumes: { short: 'v', type: 'bool' } });
  const name = resolveName(args);
  const dockHome = home();
  const c = await findContainer(api, name);
  if (!c && !ws.readMeta(dockHome, name)) throw new UsageError(`no workspace "${name}"`);
  if (c) await api.json('DELETE', `/containers/${c.Id}?force=1`);
  await require('../workspace/share').removeGuestContainer(api, name);   // a share left running
  if (o.volumes) await api.json('DELETE', `/volumes/${ws.homeVolume(name)}`).catch(() => {});
  ws.removeState(dockHome, name);
  ws.writeSshConfig(dockHome);
  ws.syncUserSshConfig(dockHome);
  out.write(`removed workspace ${name}${o.volumes ? ' and its home volume' : ` (home volume ${ws.homeVolume(name)} kept; -v removes it)`}\n`);
  out.write(chalk.dim('  your project folder was not touched\n'));
  return 0;
}

/* ── share with a teammate's editor ───────────────────────────────────── */

// One question at a time, even when two people join at once.
let asking = Promise.resolve();
function askAllow(question) {
  const ask = () => new Promise(resolve => {
    const rl = require('readline').createInterface({ input: process.stdin, output: process.stderr });
    rl.question(`${question} [y/N] `, a => { rl.close(); resolve(/^y(es)?$/i.test(a.trim())); });
  });
  return (asking = asking.then(ask, ask));
}

async function shareCmd(argv, { api, out, err }) {
  const share = require('../workspace/share');
  const { opts: o, args } = parseArgs(argv, { room: { type: 'string' }, yes: { short: 'y', type: 'bool' }, 'no-lan': { type: 'bool' } });
  const name = resolveName(args);
  const meta = ws.readMeta(home(), name);
  if (!meta) throw new UsageError(`no workspace "${name}"; start one with: synz workspace up`);
  const c = await findContainer(api, name);
  if (!c?.State?.Running) throw new UsageError(`workspace "${name}" is not running; run: synz workspace up ${pathsOf(meta).join(' ')}`);
  if (!o.yes && !process.stdin.isTTY) throw new UsageError('no terminal to ask before letting someone in; pass --yes to allow everyone with the code');
  const log = line => err.write(chalk.dim(`  ${new Date().toLocaleTimeString()} ${line}\n`));
  let stopSelf = () => {};
  const s = await share.share(meta, home(), {
    api, owner: c, onStop: () => stopSelf(),
    roomId: o.room || process.env.THINKNCOLLAB_ROOM_ID || null,
    lan: !o['no-lan'],
    log,
    approve: ({ name: who, userId }) => (o.yes ? true : askAllow(`${chalk.bold(who || 'Someone')}${userId ? chalk.dim(` (${userId})`) : ''} wants to open workspace ${name} in their editor. Allow?`)),
  });
  out.write(`${chalk.green('✓')} sharing workspace ${chalk.bold(name)}\n\n`);
  out.write(`  Your teammate runs:  ${chalk.cyan(`synz workspace join ${s.code}`)}\n\n`);
  out.write(chalk.dim(`  They get a guest container: your folders and services, but not your home (no Claude / Codex logins).\n`));
  out.write(chalk.dim(`  Their editor connects over SSH${s.lanPort ? ` (same private network: directly, port ${s.lanPort}; otherwise through SYNZ)` : ' through SYNZ'}.\n`));
  out.write(chalk.dim(`  ${o.yes ? 'Everyone with the code is let in.' : 'You are asked before anyone is let in.'} Ctrl-C stops sharing and removes the guest container.\n`));
  await new Promise(resolve => {
    stopSelf = resolve;
    process.once('SIGINT', resolve);
    process.once('SIGTERM', resolve);
  });
  await s.cleanup();
  out.write('\nsharing stopped; guest container and its home removed\n');
  return 0;
}

async function joinCmd(argv, { out }) {
  const share = require('../workspace/share');
  const { detectApps, openEditor, APPS } = require('../workspace/apps');
  const { opts: o, args } = parseArgs(argv, { app: { short: 'a', type: 'string' }, 'no-open': { type: 'bool' } });
  if (args.length !== 1) throw new UsageError('join takes the code from synz workspace share, e.g. synz workspace join abcd2345ef-XXXXXXXXXXXXXXXX-XXXXXXXXXXXXXXXX');
  if (o.app && !APPS[o.app]) throw new UsageError(`unknown app "${o.app}" (${Object.keys(APPS).join(', ')})`);
  out.write(chalk.dim('asking the owner to let you in…\n'));
  const j = await share.join(args[0], home());
  out.write(`${chalk.green('✓')} joined ${chalk.bold(j.workspace)}${j.owner ? ` (${j.owner})` : ''}: SSH host ${chalk.cyan(j.host)}, folder ${j.folder}\n`);
  if (o['no-open']) return 0;
  const editors = detectApps().filter(a => a.kind === 'editor' && a.ready);
  const app = o.app ? editors.find(a => a.id === o.app) : editors.find(a => a.id === 'vscode') || editors[0];
  if (!app) {
    out.write(`  open it in your editor: Remote-SSH → Connect to Host → ${j.host} → ${j.folder}\n`);
    return 0;
  }
  openEditor(app, j.host, j.folder);
  out.write(`  opening ${app.label}… (first time it installs its server in the workspace, a minute or two)\n`);
  return 0;
}

async function joinedCmd(argv, { out }) {
  const rows = ws.listJoined(home()).map(j => [j.host, j.workspace, j.owner || '-', j.folder, new Date(j.joinedAt).toLocaleString()]);
  fmt.table(['SSH HOST', 'WORKSPACE', 'OWNER', 'FOLDER', 'JOINED'], rows, { out });
  return 0;
}

async function leaveCmd(argv, { out }) {
  const share = require('../workspace/share');
  if (argv.length !== 1) throw new UsageError('leave takes the SSH host or share id, e.g. synz workspace leave tnc-join-abcd2345ef');
  const id = argv[0].replace(/^tnc-join-/, '');
  if (!ws.listJoined(home()).some(j => j.shareId === id)) throw new UsageError(`not joined to "${argv[0]}" (see: synz workspace joined)`);
  share.leave(id, home());
  out.write(`left ${share.joinHost(id)}\n`);
  return 0;
}

// The ssh ProxyCommand of a joined workspace (written into ~/.ssh/config by join).
async function proxyCmd(argv) {
  if (argv.length !== 1) throw new UsageError('proxy takes a share id');
  return require('../workspace/share').proxy(argv[0], home());
}

const SUB = {
  up, open, apps: appsCmd, ls, list: ls, shell, exec, 'ssh-config': sshConfig, stop, rm, remove: rm,
  share: shareCmd, join: joinCmd, joined: joinedCmd, leave: leaveCmd, proxy: proxyCmd,
};

async function workspace(argv, ctx) {
  const [sub = 'ls', ...rest] = argv;
  if (sub !== 'exec' && rest.some(a => a === '--help' || a === '-h')) { ctx.out.write(USAGE + '\n'); return 0; }
  const fn = SUB[sub];
  if (!fn) throw new UsageError(`unknown workspace command "${sub}" (up, open, apps, ls, shell, exec, ssh-config, share, join, joined, leave, stop, rm)`);
  try {
    return await fn(rest, ctx);
  } catch (e) {
    if (e.workspace) throw new UsageError(e.message);
    throw e;
  }
}

const USAGE = `Usage: synz workspace up [FOLDER…] | open [NAME] --app APP | apps | ls | shell [NAME] | exec [--root] NAME CMD… | ssh-config [NAME] | share [NAME] | join CODE | joined | leave HOST | stop NAME | rm [-v] NAME

One secure TNC container that all your coding agents and editors share: Claude desktop,
Codex app, Cursor, Antigravity IDE, VS Code, and the claude / codex CLIs. No sandbox per tool.

  up [FOLDER…]          Create/start the workspace (default: .). One folder is /work;
                        several are /work/<folder name> each, e.g.
                        synz workspace up ~/web ~/api ~/infra --name main
      --name NAME       Workspace name (default: folder name; required for several folders)
      --agents LIST     Agent CLIs to bake in: claude codex gemini or npm packages; "none" (default: claude codex)
  -m, --memory 2g       --cpus 2          --port PORT (default: first free from 22220)
      --rebuild         Rebuild the image and recreate the container (home volume kept)
      --no-ssh-config   Do not add the Include line to ~/.ssh/config
      --compose [FILE|DIR]  Join that compose project's networks, so services are
                        reachable by name (db, redis, …). Default: the compose file
                        in the workspace folder, if there is one
      --no-compose      Do not join any compose project
      --network NET     Also join NET (repeatable; "none" clears). Remembered for next up
  open [NAME] --app APP Open an editor on the workspace: cursor, antigravity, vscode
  apps                  Which desktop apps are installed and how each one connects
  shell [NAME]          Login shell inside as user tnc
  exec NAME CMD…        Run CMD inside as tnc (--root for system packages, e.g. apt-get)
  ssh-config [NAME]     Print the SSH host entries (host tnc-NAME)
  rm [-v] NAME          Remove the container (-v: also the home volume). The project folder is never touched.

Share with a teammate's editor (VS Code, Cursor, Antigravity), signed in to SYNZ on both sides:
  share [NAME]          Start a guest container (your folders and networks, its own home: none of
                        your agent logins), print a join code, share until Ctrl-C removes it
      --room ROOM       Only members of that SYNZ room may join
      --yes             Let in everyone with the code without asking
      --no-lan          Always go through SYNZ, never directly over the local network
                        (direct is only offered on private addresses: 10.x, 172.16-31.x, 192.168.x, 100.64-127.x)
  join CODE             On the teammate's machine: add host tnc-join-… to ~/.ssh/config and open
                        the editor on it (--app vscode|cursor|antigravity, --no-open). Needs no dock.
  joined | leave HOST   List joined workspaces / forget one

Security: SSH listens on 127.0.0.1 only, key-only, host key pinned; sessions run as tnc
with no capabilities, no sudo, no setuid binaries (no-new-privileges); memory, CPU and
process limits apply. Agent logins live in the workspace's home volume, not on your Mac.`;

module.exports = { workspace, USAGE, parseUpArgs, composeProjects, composeFileArg };
