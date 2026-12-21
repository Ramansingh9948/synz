/*
  src/dock/workspace/workspace.js — one TNC container per project that every
  coding agent and editor connects to (Claude Code CLI or desktop, Codex,
  Cursor, VS Code, Antigravity, …), instead of a sandbox per tool.

  The container:
    /work            the project folder (bind mount; nothing in it is chowned)
    /home/tnc        a named volume, so agent logins and editor servers survive recreation
    sshd             runs as the unprivileged user tnc with no capabilities, key-only,
                     published on 127.0.0.1 only
  The entrypoint starts as root just long enough to fix the home volume owner and
  install the SSH keys, then setpriv drops to tnc with an empty bounding set;
  no-new-privileges keeps it there (no sudo, no setuid binaries).

  Keys never leave this machine's dock home:
    <home>/workspaces/<name>/client/id_ed25519      the editor's login key (not mounted)
    <home>/workspaces/<name>/server/                host key + authorized_keys (mounted read-only)
    <home>/workspaces/<name>/known_hosts            the pinned host key (no trust-on-first-use)
    <home>/workspaces/ssh_config                    Host tnc-<name> entries, Included from ~/.ssh/config
*/

'use strict';

const fs     = require('fs');
const os     = require('os');
const net    = require('net');
const path   = require('path');
const crypto = require('crypto');
const { spawnSync } = require('child_process');
const { BUILD_FILE } = require('../api/wire');

const USER = 'tnc';
const SSH_PORT_IN = 2222;
const FIRST_HOST_PORT = 22220;
const LABEL = 'tnc.workspace';
const DEFAULT_AGENTS = ['@anthropic-ai/claude-code', '@openai/codex'];
const AGENT_ALIASES = { claude: '@anthropic-ai/claude-code', codex: '@openai/codex', gemini: '@google/gemini-cli' };

const IMAGE_RECIPE = `FROM node:22-bookworm-slim
ARG AGENTS=""
RUN apt-get update \\
 && apt-get install -y --no-install-recommends openssh-server git ca-certificates curl wget less procps ripgrep python3 python3-venv openssh-client \\
 && rm -rf /var/lib/apt/lists/* \\
 && groupmod -n ${USER} node && usermod -l ${USER} -d /home/${USER} -m -s /bin/bash node \\
 && mkdir -p /run/sshd /etc/tnc-workspace
RUN find / -xdev -perm /6000 -type f -exec chmod a-s {} + ; true
RUN if [ -n "$AGENTS" ]; then npm install -g $AGENTS && npm cache clean --force; fi
COPY profile.sh /etc/profile.d/tnc-workspace.sh
COPY sshd_config /etc/tnc-workspace/sshd_config
COPY entrypoint.sh /usr/local/bin/tnc-workspace-entry
RUN chmod 755 /usr/local/bin/tnc-workspace-entry && chmod 644 /etc/tnc-workspace/sshd_config
ENV TNC_WORKSPACE=1 NPM_CONFIG_PREFIX=/home/${USER}/.local PATH=/home/${USER}/.local/bin:$PATH
WORKDIR /work
EXPOSE ${SSH_PORT_IN}
CMD ["/usr/local/bin/tnc-workspace-entry"]
`;

// Login shells (ssh, workspace shell): user-level npm/pip installs land in ~/.local.
const PROFILE = `export NPM_CONFIG_PREFIX="$HOME/.local"
export PATH="$HOME/.local/bin:$PATH"
export TNC_WORKSPACE=1
cd /work 2>/dev/null || true
`;

const SSHD_CONFIG = `Port ${SSH_PORT_IN}
HostKey /etc/tnc-workspace/ssh_host_ed25519_key
PidFile /tmp/tnc-sshd.pid
AuthorizedKeysFile /etc/tnc-workspace/authorized_keys
AllowUsers ${USER}
PubkeyAuthentication yes
PasswordAuthentication no
KbdInteractiveAuthentication no
PermitRootLogin no
PermitEmptyPasswords no
UsePAM no
StrictModes yes
PermitUserEnvironment no
AllowAgentForwarding no
AllowTcpForwarding local
GatewayPorts no
PermitTunnel no
X11Forwarding no
AcceptEnv LANG LC_*
SetEnv TNC_WORKSPACE=1 NPM_CONFIG_PREFIX=/home/${USER}/.local PATH=/home/${USER}/.local/bin:/usr/local/bin:/usr/bin:/bin
Subsystem sftp internal-sftp
PrintMotd no
# loopback only: editors and probes open many short connections; don't drop new ones early
MaxStartups 100:30:200
LoginGraceTime 30
`;

// Runs CMD as tnc with no capabilities (used for sshd and for workspace shell/exec).
const DROP = `setpriv --reuid=${USER} --regid=${USER} --init-groups --inh-caps=-all --bounding-set=-all env HOME=/home/${USER} USER=${USER} LOGNAME=${USER}`;

// Root only for: home owner, key install. Then tnc, zero capabilities, for good.
const ENTRYPOINT = `#!/bin/sh
set -eu
src=/run/tnc-workspace
[ -f "$src/ssh_host_ed25519_key" ] && [ -f "$src/authorized_keys" ] || { echo "tnc workspace: keys missing in $src" >&2; exit 1; }
install -o ${USER} -g ${USER} -m 600 "$src/ssh_host_ed25519_key" /etc/tnc-workspace/ssh_host_ed25519_key
install -o root -g root -m 644 "$src/authorized_keys" /etc/tnc-workspace/authorized_keys
[ "$(stat -c %U /home/${USER})" = "${USER}" ] || chown ${USER}:${USER} /home/${USER}
chmod 700 /home/${USER}
exec ${DROP} /usr/sbin/sshd -D -e -f /etc/tnc-workspace/sshd_config
`;

function workspaceError(message) {
  const err = new Error(message);
  err.workspace = true;
  return err;
}

// "My Project!" → "my-project"
function workspaceName(input) {
  const n = String(input || '').toLowerCase().replace(/[^a-z0-9_.-]+/g, '-').replace(/^[-_.]+|[-_.]+$/g, '').slice(0, 40);
  if (!n) throw workspaceError(`cannot make a workspace name from "${input}"; pass --name`);
  return n;
}

const containerName = name => `tnc-ws-${name}`;
const homeVolume = name => `tnc-ws-${name}-home`;
const sshHost = name => `tnc-${name}`;

// "claude codex" | "claude,@scope/pkg" | "none" → npm package list
function agentPackages(spec) {
  if (spec === undefined || spec === null || spec === '') return DEFAULT_AGENTS;
  if (spec === 'none') return [];
  return [...new Set(String(spec).split(/[\s,]+/).filter(Boolean).map(a => AGENT_ALIASES[a] || a))].map(p => {
    if (!/^(@[a-z0-9][\w.-]*\/)?[a-z0-9][\w.-]*(@[\w.^~<>=-]+)?$/i.test(p)) throw workspaceError(`invalid agent package "${p}"`);
    return p;
  });
}

// Image tag changes whenever the image recipe or agent list changes.
function imageTag(agents) {
  const h = crypto.createHash('sha256').update(IMAGE_RECIPE).update(SSHD_CONFIG).update(ENTRYPOINT).update(PROFILE).update(agents.join(' ')).digest('hex');
  return `tnc-workspace:${h.slice(0, 12)}`;
}

// Writes the build context (build file, sshd_config, entrypoint) into dir.
function writeImageContext(dir) {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, BUILD_FILE), IMAGE_RECIPE);
  fs.writeFileSync(path.join(dir, 'sshd_config'), SSHD_CONFIG);
  fs.writeFileSync(path.join(dir, 'profile.sh'), PROFILE);
  fs.writeFileSync(path.join(dir, 'entrypoint.sh'), ENTRYPOINT, { mode: 0o755 });
}

/* ── state on disk ────────────────────────────────────────────────────── */

function workspacesDir(dockHome) { return path.join(dockHome, 'workspaces'); }

function stateDir(dockHome, name) { return path.join(workspacesDir(dockHome), name); }

function readMeta(dockHome, name) {
  try { return JSON.parse(fs.readFileSync(path.join(stateDir(dockHome, name), 'workspace.json'), 'utf8')); } catch (_) { return null; }
}

function listMeta(dockHome) {
  let names = [];
  try { names = fs.readdirSync(workspacesDir(dockHome)); } catch (_) {}
  return names.map(n => readMeta(dockHome, n)).filter(Boolean).sort((a, b) => a.name.localeCompare(b.name));
}

function keygen(file, comment) {
  const r = spawnSync('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-C', comment, '-f', file], { encoding: 'utf8' });
  if (r.error) throw workspaceError('ssh-keygen was not found; install OpenSSH (it ships with macOS, Linux and Windows 10+)');
  if (r.status !== 0) throw workspaceError(`ssh-keygen failed: ${(r.stderr || '').trim()}`);
}

/*
  Creates (once) the client key, the host key, authorized_keys and the pinned
  known_hosts line for name on port. Returns the paths.
*/
function ensureKeys(dockHome, name, port) {
  const dir = stateDir(dockHome, name);
  const client = path.join(dir, 'client');
  const server = path.join(dir, 'server');
  for (const d of [workspacesDir(dockHome), dir, client, server]) fs.mkdirSync(d, { recursive: true, mode: 0o700 });
  for (const d of [dir, client, server]) fs.chmodSync(d, 0o700);
  const id = path.join(client, 'id_ed25519');
  const hostKey = path.join(server, 'ssh_host_ed25519_key');
  if (!fs.existsSync(id)) keygen(id, `synz-workspace-${name}`);
  if (!fs.existsSync(hostKey)) keygen(hostKey, `tnc-workspace-host-${name}`);
  // only the public key goes into the container; restrict what it may do
  const pub = fs.readFileSync(`${id}.pub`, 'utf8').trim();
  fs.writeFileSync(path.join(server, 'authorized_keys'), `no-agent-forwarding,no-X11-forwarding ${pub}\n`, { mode: 0o600 });
  fs.rmSync(`${hostKey}.pub`, { force: true });  // not needed inside; the pin below has it
  const hostPub = spawnSync('ssh-keygen', ['-y', '-f', hostKey], { encoding: 'utf8' }).stdout.trim();
  const knownHosts = path.join(dir, 'known_hosts');
  fs.writeFileSync(knownHosts, `[127.0.0.1]:${port} ${hostPub}\n`, { mode: 0o600 });
  return { dir, id, server, knownHosts };
}

function saveMeta(dockHome, meta) {
  const file = path.join(stateDir(dockHome, meta.name), 'workspace.json');
  fs.writeFileSync(file, JSON.stringify(meta, null, 2) + '\n', { mode: 0o600 });
}

function removeState(dockHome, name) {
  fs.rmSync(stateDir(dockHome, name), { recursive: true, force: true });
}

/* ── ssh config ───────────────────────────────────────────────────────── */

const quote = p => (/[\s"]/.test(p) ? `"${p.replace(/"/g, '\\"')}"` : p);

function hostEntry(meta, dockHome) {
  const dir = stateDir(dockHome, meta.name);
  return [
    `Host ${sshHost(meta.name)}`,
    '  HostName 127.0.0.1',
    `  Port ${meta.port}`,
    `  User ${USER}`,
    `  IdentityFile ${quote(path.join(dir, 'client', 'id_ed25519'))}`,
    '  IdentitiesOnly yes',
    `  UserKnownHostsFile ${quote(path.join(dir, 'known_hosts'))}`,
    '  StrictHostKeyChecking yes',
    '  ForwardAgent no',
    '  ForwardX11 no',
    '',
  ].join('\n');
}

/*
  Workspaces of teammates joined with `synz workspace join`: one
  <home>/workspaces/joined/<share>/join.json each. Their Host entry reaches the
  teammate's workspace through `synz workspace proxy` (LAN or the platform relay).
*/
function joinedDir(dockHome) { return path.join(workspacesDir(dockHome), 'joined'); }

function listJoined(dockHome) {
  let ids = [];
  try { ids = fs.readdirSync(joinedDir(dockHome)); } catch (_) {}
  return ids.map(id => { try { return JSON.parse(fs.readFileSync(path.join(joinedDir(dockHome), id, 'join.json'), 'utf8')); } catch (_) { return null; } })
    .filter(Boolean).sort((a, b) => a.host.localeCompare(b.host));
}

function joinedEntry(j, dockHome) {
  const dir = path.join(joinedDir(dockHome), j.shareId);
  return [
    `Host ${j.host}`,
    `  HostName ${j.host}`,
    `  User ${USER}`,
    `  ProxyCommand ${quote(process.execPath)} ${quote(j.cli)} workspace proxy ${j.shareId}`,
    `  IdentityFile ${quote(path.join(dir, 'id_ed25519'))}`,
    '  IdentitiesOnly yes',
    `  UserKnownHostsFile ${quote(path.join(dir, 'known_hosts'))}`,
    `  HostKeyAlias ${j.host}`,
    '  StrictHostKeyChecking yes',
    '  ForwardAgent no',
    '  ForwardX11 no',
    '',
  ].join('\n');
}

const allEntries = dockHome => [
  ...listMeta(dockHome).map(m => hostEntry(m, dockHome)),
  ...listJoined(dockHome).map(j => joinedEntry(j, dockHome)),
];

// Rewrites <home>/workspaces/ssh_config from every workspace on record.
function writeSshConfig(dockHome) {
  const file = path.join(workspacesDir(dockHome), 'ssh_config');
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const body = ['# synz workspaces; generated, edits are overwritten', '', ...allEntries(dockHome)].join('\n');
  fs.writeFileSync(file, body, { mode: 0o600 });
  return file;
}

function userSshConfig() {
  return process.env.TNC_SSH_CONFIG || path.join(os.homedir(), '.ssh', 'config');
}

// Older versions added an Include line instead of the block below.
const INCLUDE_MARK = '# synz workspaces (synz workspace up)';
const BLOCK_START = '# >>> synz workspaces (managed by synz workspace; edits here are overwritten) >>>';
const BLOCK_END = '# <<< synz workspaces <<<';

/*
  Writes every workspace's Host entry into ~/.ssh/config itself, between
  markers at the end of the file. Some apps (the Codex app) only list hosts
  written there, not ones pulled in with Include. Appending keeps the user's
  global options at the top outside any Host block. Returns true if it changed the file.
*/
function syncUserSshConfig(dockHome, configFile = userSshConfig()) {
  let text = '';
  try { text = fs.readFileSync(configFile, 'utf8'); } catch (err) { if (err.code !== 'ENOENT') throw err; }
  const includeLine = `Include ${quote(path.join(workspacesDir(dockHome), 'ssh_config'))}`;
  const lines = text.split(/\r?\n/);
  const kept = [];
  let inBlock = false;
  for (const l of lines) {
    if (l.trim() === BLOCK_START) { inBlock = true; continue; }
    if (l.trim() === BLOCK_END) { inBlock = false; continue; }
    if (inBlock || l.trim() === INCLUDE_MARK || l.trim() === includeLine) continue;
    kept.push(l);
  }
  while (kept.length && kept[kept.length - 1].trim() === '') kept.pop();
  while (kept.length && kept[0].trim() === '' ) kept.shift();
  const entries = allEntries(dockHome).map(e => e.trimEnd());
  const block = entries.length ? [BLOCK_START, ...entries.flatMap(e => [e, '']), BLOCK_END] : [];
  const next = [...kept, ...(kept.length && block.length ? [''] : []), ...block].join('\n') + ((kept.length || block.length) ? '\n' : '');
  if (next === text) return false;
  fs.mkdirSync(path.dirname(configFile), { recursive: true, mode: 0o700 });
  fs.writeFileSync(configFile, next, { mode: 0o600 });
  try { fs.chmodSync(configFile, 0o600); } catch (_) {}
  return true;
}

/* ── folders ──────────────────────────────────────────────────────────── */

/*
  One folder → /work. Several → /work/<folder name> each, so one workspace
  (one container) can hold every project you work on together.
*/
function folderMounts(dirs) {
  if (!dirs.length) throw workspaceError('no project folder given');
  if (dirs.length === 1) return [{ host: dirs[0], target: '/work' }];
  const seen = new Map();
  return dirs.map(d => {
    const base = path.basename(d);
    if (!/^[\w.@+-]+$/.test(base)) throw workspaceError(`folder name "${base}" has characters that cannot be a path in the workspace; rename or pick another folder`);
    if (seen.has(base)) throw workspaceError(`two folders are both named "${base}" (${seen.get(base)} and ${d}); use separate workspaces`);
    seen.set(base, d);
    return { host: d, target: `/work/${base}` };
  });
}

// A multi-root workspace file editors can open: /run/tnc-workspace/<name>.code-workspace
function writeCodeWorkspace(serverDir, name, mounts) {
  const file = path.join(serverDir, `${name}.code-workspace`);
  const doc = { folders: mounts.map(m => ({ name: path.basename(m.host), path: m.target })), settings: {} };
  fs.writeFileSync(file, JSON.stringify(doc, null, 2) + '\n', { mode: 0o644 });
  return `/run/tnc-workspace/${name}.code-workspace`;
}

/* ── networks ─────────────────────────────────────────────────────────── */

/*
  What the workspace joins besides its own default network, kept in
  workspace.json so `workspace up` again keeps it:
    networks  extra networks by name (--network, repeatable or comma-separated; "none" clears)
    compose   'auto'   join the compose project found in a workspace folder (default)
              <file>   join that compose file's project (--compose FILE|DIR)
              false    no compose project (--no-compose)
  Flags given now replace what was saved; flags left out keep it.
*/
function networkChoice(saved, { network = [], compose, noCompose = false } = {}) {
  let networks = saved?.networks || [];
  if (network.length) {
    const list = network.flatMap(n => String(n).split(',')).map(n => n.trim()).filter(Boolean);
    networks = list.includes('none') ? [] : [...new Set(list)];
    for (const n of networks) {
      if (!/^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/.test(n)) throw workspaceError(`invalid network name "${n}"`);
      if (['host', 'none', 'null'].includes(n)) throw workspaceError(`a workspace cannot join the "${n}" network`);
    }
  }
  let comp = saved && 'compose' in saved ? saved.compose : 'auto';
  if (noCompose && compose !== undefined) throw workspaceError('--compose and --no-compose together');
  if (noCompose) comp = false;
  else if (compose !== undefined) comp = compose === '' ? 'auto' : compose;
  return { networks, compose: comp };
}

// The networks to be on, in order, without repeats: --network ones, then compose ones.
function wantedNetworks(networks, composeNets = []) {
  return [...new Set([...networks, ...composeNets.map(n => n.name)])];
}

/* ── ports ────────────────────────────────────────────────────────────── */

function portFree(port) {
  return new Promise(resolve => {
    const s = net.createServer();
    s.once('error', () => resolve(false));
    s.listen(port, '127.0.0.1', () => s.close(() => resolve(true)));
  });
}

async function pickPort(taken = []) {
  for (let p = FIRST_HOST_PORT; p < FIRST_HOST_PORT + 500; p++) {
    if (!taken.includes(p) && await portFree(p)) return p;
  }
  throw workspaceError(`no free port in ${FIRST_HOST_PORT}-${FIRST_HOST_PORT + 499}; pass --port`);
}

/* ── container ────────────────────────────────────────────────────────── */

function containerBody({ name, image, mounts, serverDir, port, memory, nanoCpus, pidsLimit = 4096 }) {
  return {
    Image: image,
    Hostname: `tnc-${name}`.slice(0, 63),
    Labels: { [LABEL]: name, [`${LABEL}.path`]: mounts.map(m => m.host).join('\n'), [`${LABEL}.port`]: String(port) },
    ExposedPorts: { [`${SSH_PORT_IN}/tcp`]: {} },
    HostConfig: {
      Binds: [...mounts.map(m => `${m.host}:${m.target}`), `${serverDir}:/run/tnc-workspace:ro`, `${homeVolume(name)}:/home/${USER}`],
      PortBindings: { [`${SSH_PORT_IN}/tcp`]: [{ HostIp: '127.0.0.1', HostPort: String(port) }] },
      Memory: memory,
      NanoCpus: nanoCpus,
      PidsLimit: pidsLimit,
      CapDrop: ['ALL'],
      CapAdd: ['CHOWN', 'DAC_OVERRIDE', 'FOWNER', 'SETUID', 'SETGID', 'SETPCAP'],   // entrypoint only; sshd and sessions get none
      SecurityOpt: ['no-new-privileges'],
      RestartPolicy: { Name: 'unless-stopped' },
    },
  };
}

module.exports = {
  USER, SSH_PORT_IN, FIRST_HOST_PORT, LABEL, DEFAULT_AGENTS,
  IMAGE_RECIPE, SSHD_CONFIG, ENTRYPOINT, PROFILE, DROP,
  workspaceName, containerName, homeVolume, sshHost, agentPackages, imageTag, writeImageContext,
  stateDir, readMeta, listMeta, saveMeta, removeState, ensureKeys, keygen, quote,
  joinedDir, listJoined, joinedEntry,
  hostEntry, writeSshConfig, syncUserSshConfig, userSshConfig, INCLUDE_MARK, BLOCK_START, BLOCK_END,
  folderMounts, writeCodeWorkspace, networkChoice, wantedNetworks,
  pickPort, portFree, containerBody, workspaceError,
};
