/*
  src/dock/cli/k8s.js — a local Kubernetes cluster as one dock container.

    synz k8s up [--port 6443] [--version V] [--no-kube-proxy]   create or start it, wait until the node is Ready
    synz k8s status | down | rm [-f] | kubeconfig [--print] | load IMAGE… | kubectl ARG…

  The cluster is k3s (a certified Kubernetes distribution) in the privileged
  container tnc-k8s, its state inside that container (on the Linux side's own
  disk: its database needs a Unix socket, which the macOS file share cannot
  hold), kept across down/up and removed by rm, the API on 127.0.0.1
  only. Its kubeconfig is <dock home>/k8s/kubeconfig.yaml and is merged into
  ~/.kube/config as the context "synz", so kubectl, Helm and editors work
  unchanged. Kubernetes Secrets are encrypted at rest (k3s secrets-encryption).
  `load` puts images from this engine into the cluster without a registry.

  Kubernetes networking needs kernel features older dock VMs do not have
  (VXLAN, iptables comment/port matches); `up` checks for them first.
*/

'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const chalk = require('chalk');
const yaml = require('js-yaml');
const { EngineError, qs, enc } = require('./api');
const { parseArgs, UsageError } = require('./args');
const { pullImage } = require('./commands');
const { dockHome } = require('../paths');

const NAME = 'tnc-k8s';
const IMAGE = 'rancher/k3s';
const VERSION = 'v1.31.4-k3s1';
const CONTEXT = 'synz';
const sleep = ms => new Promise(r => setTimeout(r, ms));

const USAGE = `Usage: synz k8s up [--port 6443] [--version ${VERSION}] [--no-kube-proxy]
       synz k8s status | down | rm [-f] | kubeconfig [--print] | load IMAGE… | kubectl ARG…

A local Kubernetes cluster (k3s) as the container ${NAME}; the API on 127.0.0.1 only.
  up           create or start it and wait until the node is Ready; adds the kubectl context "${CONTEXT}"
  down         stop it (workloads and state are kept)
  rm           delete the cluster and its state
  kubeconfig   where the kubeconfig is (--print: print it)
  load IMAGE   copy images from this engine into the cluster (no registry needed)
  kubectl      run kubectl inside the cluster container, e.g. synz k8s kubectl get pods -A
  --no-kube-proxy   API and pods only, without Service networking (for kernels without the iptables features)`;

const kubeDir = (home = dockHome()) => path.join(home, 'k8s');
const kubeconfigFile = (home = dockHome()) => path.join(kubeDir(home), 'kubeconfig.yaml');

async function inspectOrNull(api, name) {
  try { return await api.json('GET', `/containers/${enc(name)}/json`); } catch (e) { if (e instanceof EngineError && e.status === 404) return null; throw e; }
}

// Runs argv in the cluster container; resolves to { code, stdout, stderr }.
async function execK8s(api, argv, { stdinFile = null } = {}) {
  const tmp = path.join(os.tmpdir(), `tnc-k8s-${process.pid}-${Date.now()}.out`);
  const { execIn } = require('../runtime/exec');
  try {
    const r = await execIn(api, NAME, argv, { stdinFile, outFile: tmp });
    return { ...r, stdout: fs.readFileSync(tmp, 'utf8') };
  } finally {
    fs.rmSync(tmp, { force: true });
  }
}

/*
  Kubernetes needs about 2 GB; in dock's VM, MemTotal is the VM's size (dock config --memory).
  Checked right after the container starts, before k3s has grown.
*/
const MEMORY = `m=$(awk '/^MemTotal/ {print $2}' /proc/meminfo)
[ "$m" -ge 1800000 ] || { echo "only $((m / 1024)) MB of memory for containers; Kubernetes needs 2 GB or more"; exit 4; }`;

/*
  Kubernetes' networking (kube-proxy, flannel, network policies) uses VXLAN and
  iptables matches by port and comment. Tried inside the container's own network
  namespace, so nothing outside it changes.
*/
const PROBE = `set -e
ip link add tnc-probe type vxlan id 42 dstport 4789 dev eth0 2>/dev/null && ip link del tnc-probe || { echo "no VXLAN"; exit 3; }
iptables -N TNC-PROBE
iptables -A TNC-PROBE -p tcp --dport 1 -m comment --comment probe -j RETURN 2>/dev/null || { iptables -X TNC-PROBE; echo "no iptables port/comment matches"; exit 3; }
iptables -F TNC-PROBE; iptables -X TNC-PROBE`;

function createBody({ port, version, kubeProxy, home }) {
  const args = ['server', '--disable=traefik', '--secrets-encryption', `--node-name=${NAME}`, '--data-dir=/var/lib/tnc-k3s',
                // the data dir is on the container's own overlay, where containerd cannot stack another
                // overlay (and fuse-overlayfs is not in the image): plain copies of each image's layers
                '--snapshotter=native',
                // the kubelet cannot size an overlay root (no block device behind it), and a
                // container may not raise the host's conntrack table: settings kind uses for the same
                '--kubelet-arg=local-storage-capacity-isolation=false', '--kube-proxy-arg=conntrack-max-per-core=0',
                '--tls-san=127.0.0.1', '--tls-san=localhost', '--write-kubeconfig-mode=600'];
  if (!kubeProxy) args.push('--disable-kube-proxy', '--disable-network-policy', '--flannel-backend=host-gw');
  return {
    Image: `${IMAGE}:${version}`,
    Cmd: args,
    Env: ['K3S_KUBECONFIG_OUTPUT=/output/kubeconfig.yaml', 'K3S_KUBECONFIG_MODE=600'],
    Labels: { 'tnc.k8s': '1', 'tnc.k8s.port': String(port), 'tnc.k8s.kube-proxy': kubeProxy ? '1' : '0' },
    Hostname: NAME,
    ExposedPorts: { '6443/tcp': {} },
    HostConfig: {
      Privileged: true,
      UsernsMode: 'host',      // privileged needs the host user namespace, also with userns-remap on
      Tmpfs: { '/run': '', '/var/run': '' },
      Binds: [`${kubeDir(home)}:/output`],
      PortBindings: { '6443/tcp': [{ HostIp: '127.0.0.1', HostPort: String(port) }] },
      RestartPolicy: { Name: 'unless-stopped' },
    },
  };
}

/*
  Writes the cluster into ~/.kube/config as cluster/user/context `name`
  ("synz" for the local one, pointing at 127.0.0.1:port), keeping every
  other entry; the current context becomes it only when there was none.
*/
function mergeKubeconfig(generated, port, { name = CONTEXT, server = `https://127.0.0.1:${port}`, file = process.env.KUBECONFIG?.split(path.delimiter)[0] || path.join(os.homedir(), '.kube', 'config') } = {}) {
  const g = yaml.load(generated);
  const cluster = { ...g.clusters[0].cluster, server };
  const user = g.users[0].user;
  let cfg = { apiVersion: 'v1', kind: 'Config', clusters: [], users: [], contexts: [], preferences: {} };
  try { cfg = { ...cfg, ...(yaml.load(fs.readFileSync(file, 'utf8')) || {}) }; } catch (_) {}
  const put = (list, entry) => [...(list || []).filter(x => x.name !== entry.name), entry];
  cfg.clusters = put(cfg.clusters, { name, cluster });
  cfg.users = put(cfg.users, { name, user });
  cfg.contexts = put(cfg.contexts, { name, context: { cluster: name, user: name } });
  if (!cfg['current-context']) cfg['current-context'] = name;
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  fs.writeFileSync(file, yaml.dump(cfg), { mode: 0o600 });
  try { fs.chmodSync(file, 0o600); } catch (_) {}
  return { file, current: cfg['current-context'] };
}

function removeFromKubeconfig({ file = process.env.KUBECONFIG?.split(path.delimiter)[0] || path.join(os.homedir(), '.kube', 'config') } = {}) {
  let cfg;
  try { cfg = yaml.load(fs.readFileSync(file, 'utf8')); } catch (_) { return; }
  if (!cfg) return;
  for (const k of ['clusters', 'users', 'contexts']) cfg[k] = (cfg[k] || []).filter(x => x.name !== CONTEXT);
  if (cfg['current-context'] === CONTEXT) delete cfg['current-context'];
  fs.writeFileSync(file, yaml.dump(cfg), { mode: 0o600 });
}

async function waitReady(api, err, timeoutMs = 240000) {
  const deadline = Date.now() + timeoutMs;
  let last = '';
  while (Date.now() < deadline) {
    const info = await inspectOrNull(api, NAME);
    if (!info?.State.Running) throw new Error(`${NAME} stopped while starting; see: synz logs ${NAME}`);
    const r = await execK8s(api, ['kubectl', 'get', 'node', NAME, '-o', 'jsonpath={.status.conditions[?(@.type=="Ready")].status}']).catch(() => null);
    if (r?.stdout.trim() === 'True' && fs.existsSync(kubeconfigFile())) return;
    const msg = r?.stdout.trim() ? 'node not Ready yet' : 'API server starting';
    if (msg !== last) { err.write(chalk.dim(`  ${msg}…\n`)); last = msg; }
    await sleep(2000);
  }
  throw new Error(`the cluster did not become Ready in ${timeoutMs / 1000} s; see: synz logs ${NAME}`);
}

async function up(rest, { api, out, err }) {
  const { opts: o } = parseArgs(rest, { port: { type: 'string' }, version: { type: 'string' }, 'no-kube-proxy': { type: 'bool' } });
  const port = Number(o.port || 6443);
  if (!(port > 0 && port < 65536)) throw new UsageError(`invalid port "${o.port}"`);
  const version = o.version || VERSION;
  if (!/^v\d+\.\d+\.\d+[-+.\w]*$/.test(version)) throw new UsageError(`invalid version "${version}" (e.g. ${VERSION})`);
  const kubeProxy = !o['no-kube-proxy'];
  const home = dockHome();
  fs.mkdirSync(kubeDir(home), { recursive: true, mode: 0o700 });

  let info = await inspectOrNull(api, NAME);
  if (info && (info.Config.Labels?.['tnc.k8s.port'] !== String(port) || info.Config.Image !== `${IMAGE}:${version}` ||
               (info.Config.Labels?.['tnc.k8s.kube-proxy'] === '1') !== kubeProxy) && (o.port || o.version || o['no-kube-proxy'])) {
    throw new UsageError(`${NAME} already exists with other settings; remove it first: synz k8s rm`);
  }
  if (!info) {
    const body = createBody({ port, version, kubeProxy, home });
    try {
      await api.json('POST', `/containers/create${qs({ name: NAME })}`, body);
    } catch (e) {
      if (!(e instanceof EngineError && e.status === 404)) throw e;
      err.write(`pulling ${body.Image}\n`);
      await pullImage(api, body.Image, { err });
      await api.json('POST', `/containers/create${qs({ name: NAME })}`, body);
    }
    info = await inspectOrNull(api, NAME);
  }
  if (!info.State.Running) await api.json('POST', `/containers/${enc(NAME)}/start`);
  const removeIt = async () => {
    await api.json('POST', `/containers/${enc(NAME)}/stop?t=5`).catch(() => {});
    await api.json('DELETE', `/containers/${enc(NAME)}?force=1`).catch(() => {});
  };
  const mem = await execK8s(api, ['sh', '-c', MEMORY]).catch(e => ({ code: 1, stdout: e.message }));
  if (mem.code === 4) {
    await removeIt();
    throw new Error(`${mem.stdout.trim()}. Give dock's Linux VM more: synz dock config --memory 4g --cpus 2, then synz dock vm-restart (it stops running containers)`);
  }
  if (kubeProxy) {
    const probe = await execK8s(api, ['sh', '-c', PROBE]).catch(e => ({ code: 1, stdout: e.message }));
    if (probe.code !== 0) {
      await removeIt();
      throw new Error(`this machine's Linux kernel lacks what Kubernetes networking needs (${probe.stdout.trim() || 'probe failed'}). ` +
        'Update synz to a version whose VM includes them, then run synz dock setup and restart dock (synz dock stop && synz dock start); ' +
        'or run "synz k8s up --no-kube-proxy" for the API and pods without Service networking');
    }
  }
  err.write(`starting Kubernetes (${version}) in ${NAME}\n`);
  await waitReady(api, err);
  const { file, current } = mergeKubeconfig(fs.readFileSync(kubeconfigFile(home), 'utf8'), port);
  out.write(`${chalk.green('✓')} Kubernetes is running on https://127.0.0.1:${port}\n`);
  out.write(chalk.dim(`  kubectl context "${CONTEXT}" in ${file}${current === CONTEXT ? ' (current)' : `; switch: kubectl config use-context ${CONTEXT}`}\n`));
  out.write(chalk.dim('  local images: synz k8s load myapp:1   then use imagePullPolicy: IfNotPresent\n'));
  if (!kubeProxy) out.write(chalk.yellow('  without kube-proxy: Services (ClusterIP, NodePort) do not route\n'));
  return 0;
}

async function status({ api, out }) {
  const info = await inspectOrNull(api, NAME);
  if (!info) { out.write('k8s: not created (synz k8s up)\n'); return 0; }
  if (!info.State.Running) { out.write('k8s: stopped (synz k8s up)\n'); return 0; }
  out.write(`k8s: running on https://127.0.0.1:${info.Config.Labels?.['tnc.k8s.port'] || 6443} (${info.Config.Image.split(':')[1]})\n`);
  const r = await execK8s(api, ['kubectl', 'get', 'nodes,pods', '-A', '-o', 'wide']).catch(() => null);
  if (r?.stdout) out.write(r.stdout);
  return 0;
}

// Images from this engine into the cluster's containerd (k8s.io namespace).
async function load(images, { api, out, err }) {
  if (!images.length) throw new UsageError('k8s load takes one or more images, e.g. synz k8s load myapp:1');
  const info = await inspectOrNull(api, NAME);
  if (!info?.State.Running) throw new UsageError('the cluster is not running; start it with: synz k8s up');
  const tmp = path.join(os.tmpdir(), `tnc-k8s-load-${process.pid}.tar`);
  try {
    const res = await api.stream('GET', `/images/get${qs({ names: images })}`);
    await new Promise((resolve, reject) => { const f = fs.createWriteStream(tmp); res.pipe(f); f.on('finish', resolve); f.on('error', reject); res.on('error', reject); });
    err.write(chalk.dim(`  importing ${images.join(', ')}\n`));
    const r = await execK8s(api, ['ctr', '-n', 'k8s.io', 'images', 'import', '--all-platforms', '-'], { stdinFile: tmp });
    if (r.code !== 0) throw new Error(`import failed: ${r.stderr || r.stdout}`);
    out.write(`${chalk.green('✓')} loaded ${images.join(', ')} into the cluster\n`);
    return 0;
  } finally {
    fs.rmSync(tmp, { force: true });
  }
}

async function k8s(argv, ctx) {
  const { api, out } = ctx;
  const [sub = 'status', ...rest] = argv;
  if (['--help', '-h', 'help'].includes(sub)) { out.write(USAGE + '\n'); return 0; }
  switch (sub) {
    case 'up': case 'start': return up(rest, ctx);
    case 'status': case 'ps': return status(ctx);
    case 'down': case 'stop':
      await api.json('POST', `/containers/${enc(NAME)}/stop?t=20`);
      out.write(`${NAME} stopped (state kept; synz k8s up starts it again)\n`);
      return 0;
    case 'rm': case 'delete': {
      if (!rest.includes('-f') && !rest.includes('--force')) {
        const { confirm } = require('./commands');
        if (!(await confirm('Delete the local Kubernetes cluster and everything in it?'))) return 1;
      }
      await api.json('DELETE', `/containers/${enc(NAME)}?force=1`).catch(e => { if (!(e instanceof EngineError && e.status === 404)) throw e; });
      fs.rmSync(kubeconfigFile(), { force: true });
      removeFromKubeconfig();
      out.write(`${NAME} removed\n`);
      return 0;
    }
    case 'kubeconfig':
      if (!fs.existsSync(kubeconfigFile())) throw new UsageError('no cluster yet: synz k8s up');
      if (rest.includes('--print')) out.write(fs.readFileSync(kubeconfigFile(), 'utf8'));
      else out.write(`${kubeconfigFile()}\n`);
      return 0;
    case 'load': return load(rest, ctx);
    case 'kubectl': {
      const r = await execK8s(api, ['kubectl', ...rest]);
      out.write(r.stdout);
      if (r.stderr) ctx.err.write(r.stderr + '\n');
      return r.code;
    }
    default: throw new UsageError(`unknown k8s command "${sub}" (up, status, down, rm, kubeconfig, load, kubectl)`);
  }
}

module.exports = { k8s, USAGE, createBody, mergeKubeconfig, removeFromKubeconfig, NAME, VERSION };
