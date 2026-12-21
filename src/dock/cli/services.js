/*
  src/dock/cli/services.js — ready-made dev services and a local registry, as dock containers.

    synz service start postgres|redis|mysql|mongo [-p PORT]   create or start it, wait until healthy
    synz service stop|restart|logs [-f]|rm [-v] NAME
    synz service status [NAME]
    synz registry start [--lan] [PORT] | stop | status | push TAG | pull TAG
    synz registry trust HOST:PORT [--fingerprint SHA256]

  Each service is one container "tnc-svc-<name>" with its data in the named volume
  "tnc-svc-<name>", published on 127.0.0.1 only, restarted unless stopped. These
  replace the old host-binary services and the separate registry daemon, so every
  container synz runs goes through the one engine.
*/

'use strict';

const chalk = require('chalk');
const { EngineError, qs, enc } = require('./api');
const { parseArgs, UsageError } = require('./args');
const { pullImage, runCommand, splitRepoTag } = require('./commands');
const fmt = require('./format');

const LABEL = 'tnc.service';
const SERVICES = {
  postgres: {
    image: 'postgres:16-alpine', port: 5432, data: '/var/lib/postgresql/data',
    env: ['POSTGRES_HOST_AUTH_METHOD=trust'],
    health: ['CMD-SHELL', 'pg_isready -U postgres'],
    url: p => `postgresql://postgres@localhost:${p}/postgres`,
  },
  redis: {
    image: 'redis:7-alpine', port: 6379, data: '/data', env: [],
    health: ['CMD', 'redis-cli', 'ping'],
    url: p => `redis://localhost:${p}`,
  },
  mysql: {
    image: 'mysql:8.4', port: 3306, data: '/var/lib/mysql',
    env: ['MYSQL_ALLOW_EMPTY_PASSWORD=yes'],
    health: ['CMD-SHELL', 'mysqladmin ping -h 127.0.0.1 --silent'],
    url: p => `mysql://root@localhost:${p}`,
  },
  mongo: {
    image: 'mongo:7', port: 27017, data: '/data/db', env: [],
    health: ['CMD', 'mongosh', '--quiet', '--eval', 'db.adminCommand("ping")'],
    url: p => `mongodb://localhost:${p}`,
  },
};
const ALIASES = { pg: 'postgres', postgresql: 'postgres', mariadb: 'mysql', mongodb: 'mongo' };
const REGISTRY = { name: 'tnc-registry', image: 'registry:2', port: 5000, data: '/var/lib/registry' };

const containerName = svc => `tnc-svc-${svc}`;
const sleep = ms => new Promise(r => setTimeout(r, ms));

function serviceOf(arg) {
  const svc = ALIASES[arg] || arg;
  if (!SERVICES[svc]) throw new UsageError(`unknown service "${arg}" (${Object.keys(SERVICES).join(', ')})`);
  return svc;
}

async function inspectOrNull(api, name) {
  try { return await api.json('GET', `/containers/${enc(name)}/json`); } catch (e) { if (e instanceof EngineError && e.status === 404) return null; throw e; }
}

const hostPortOf = info => Number(info?.HostConfig?.PortBindings && Object.values(info.HostConfig.PortBindings)[0]?.[0]?.HostPort) || null;

// Creates the container if missing (pulling the image), starts it if stopped. Returns its inspect.
async function ensureContainer(api, { name, image, port, hostPort, data, env = [], health, labels, err, hostIp = '127.0.0.1', binds = [] }) {
  let info = await inspectOrNull(api, name);
  if (info && hostPort && hostPortOf(info) !== hostPort) {
    throw new UsageError(`${name} already exists on port ${hostPortOf(info)}; remove it first (data stays in its volume): synz rm -f ${name}`);
  }
  if (!info) {
    const body = {
      Image: image, Env: env, Labels: labels,
      ExposedPorts: { [`${port}/tcp`]: {} },
      ...(health ? { Healthcheck: { Test: health, Interval: 2e9, Timeout: 5e9, Retries: 30 } } : {}),
      HostConfig: {
        Binds: [`${name}:${data}`, ...binds],
        PortBindings: { [`${port}/tcp`]: [{ HostIp: hostIp, HostPort: String(hostPort || port) }] },
        RestartPolicy: { Name: 'unless-stopped' },
      },
    };
    try {
      await api.json('POST', `/containers/create${qs({ name })}`, body);
    } catch (e) {
      if (!(e instanceof EngineError && e.status === 404)) throw e;
      err.write(`pulling ${image}\n`);
      await pullImage(api, image, { err });
      await api.json('POST', `/containers/create${qs({ name })}`, body);
    }
    info = await inspectOrNull(api, name);
  }
  if (!info.State.Running) {
    await api.json('POST', `/containers/${enc(name)}/start`);
    info = await inspectOrNull(api, name);
  }
  return info;
}

async function waitHealthy(api, name, err, timeoutMs = 120000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const info = await inspectOrNull(api, name);
    if (!info?.State.Running) throw new Error(`${name} stopped while starting; see: synz logs ${name}`);
    const h = info.State.Health?.Status;
    if (!info.Config.Healthcheck || h === 'healthy') return;
    if (h === 'unhealthy') throw new Error(`${name} is unhealthy; see: synz logs ${name}`);
    if (Date.now() > deadline) throw new Error(`${name} did not become healthy in ${timeoutMs / 1000}s; see: synz logs ${name}`);
    await sleep(500);
  }
}

/* ── service ─────────────────────────────────────────────────────────── */

const SERVICE_USAGE = `Usage: synz service start NAME [-p PORT] | stop NAME | restart NAME | status [NAME] | logs [-f] NAME | rm [-v] NAME

Dev databases as containers: ${Object.keys(SERVICES).join(', ')}. Each listens on 127.0.0.1 only,
keeps its data in the volume tnc-svc-NAME, and restarts with dock unless you stop it.

  start NAME [-p PORT]   Create or start it and wait until it is healthy (default ports: ${Object.entries(SERVICES).map(([n, s]) => `${n} ${s.port}`).join(', ')})
  rm NAME [-v]           Remove the container; -v also deletes its data volume`;

async function service(argv, ctx) {
  const { api, out, err } = ctx;
  const [sub = 'status', ...rest] = argv;
  if (['--help', '-h', 'help'].includes(sub)) { out.write(SERVICE_USAGE + '\n'); return 0; }
  switch (sub) {
    case 'start': {
      const { opts: o, args } = parseArgs(rest, { port: { short: 'p', type: 'string' } });
      if (args.length !== 1) throw new UsageError('service start takes one name, e.g. synz service start postgres');
      const svc = serviceOf(args[0]);
      const def = SERVICES[svc];
      const hostPort = o.port ? Number(o.port) : undefined;
      if (o.port && !(hostPort > 0 && hostPort < 65536)) throw new UsageError(`invalid port "${o.port}"`);
      const name = containerName(svc);
      const info = await ensureContainer(api, { name, image: def.image, port: def.port, hostPort, data: def.data, env: def.env, health: def.health, labels: { [LABEL]: svc }, err });
      err.write(chalk.dim(`waiting for ${svc} to be ready…\n`));
      await waitHealthy(api, name, err);
      const port = hostPortOf(info) || def.port;
      out.write(`${chalk.green('✓')} ${svc} is running   ${def.url(port)}\n`);
      out.write(chalk.dim(`  container ${name}, data in volume ${name}\n`));
      return 0;
    }
    case 'stop': case 'restart': {
      if (rest.length !== 1) throw new UsageError(`service ${sub} takes one name`);
      const name = containerName(serviceOf(rest[0]));
      await api.json('POST', `/containers/${enc(name)}/${sub}`);
      out.write(`${name}\n`);
      return 0;
    }
    case 'logs': {
      const { opts: o, args } = parseArgs(rest, { follow: { short: 'f', type: 'bool' }, tail: { short: 'n', type: 'string' } });
      if (args.length !== 1) throw new UsageError('service logs takes one name');
      return runCommand('logs', [...(o.follow ? ['-f'] : []), ...(o.tail ? ['-n', o.tail] : []), containerName(serviceOf(args[0]))], { ...ctx, autoStart: false });
    }
    case 'rm': case 'remove': {
      const { opts: o, args } = parseArgs(rest, { volumes: { short: 'v', type: 'bool' } });
      if (args.length !== 1) throw new UsageError('service rm takes one name');
      const name = containerName(serviceOf(args[0]));
      await api.json('DELETE', `/containers/${enc(name)}${qs({ force: true })}`);
      if (o.volumes) await api.json('DELETE', `/volumes/${enc(name)}`);
      out.write(`${name}${o.volumes ? ' (and its data)' : ''}\n`);
      return 0;
    }
    case 'status': case 'ls': {
      const list = await api.json('GET', `/containers/json${qs({ all: true, filters: { label: [LABEL] } })}`);
      const only = rest[0] ? serviceOf(rest[0]) : null;
      const rows = Object.keys(SERVICES).filter(s => !only || s === only).map(svc => {
        const c = list.find(x => x.Labels[LABEL] === svc);
        const port = c?.Ports?.find(p => p.PublicPort)?.PublicPort;
        return [svc, c ? c.Status : 'not created', c && c.State === 'running' && port ? SERVICES[svc].url(port) : '-'];
      });
      fmt.table(['SERVICE', 'STATUS', 'CONNECT'], rows, { out });
      return 0;
    }
    default: throw new UsageError(`unknown service command "${sub}" (start, stop, restart, status, logs, rm)`);
  }
}

/* ── registry ────────────────────────────────────────────────────────── */

const REGISTRY_USAGE = `Usage: synz registry start [--lan] [PORT] | stop | status | push IMAGE | pull IMAGE | trust HOST:PORT [--fingerprint SHA256]

A local image registry as the container ${REGISTRY.name} (127.0.0.1:${REGISTRY.port} by default, data in the volume ${REGISTRY.name}).
  --lan        reachable from other machines, over TLS with its own certificate (made here; prints its fingerprint)
  trust        on another machine: pin that registry's certificate after checking the fingerprint, so pulls and pushes
               are verified TLS (no insecure-registry exception)
  push IMAGE   tags IMAGE as localhost:PORT/IMAGE and pushes it there
  pull IMAGE   pulls localhost:PORT/IMAGE`;

/*
  The LAN registry's certificate: <dock home>/registry-tls/{cert,key}.pem,
  self-signed (ECDSA P-256) for localhost, this machine's name and its private
  IPv4 addresses. Made with openssl, and made again when this machine has an
  address the certificate does not name (a new DHCP lease): renewed is then true.
*/
function lanAddresses() {
  const { isPrivate } = require('../workspace/share');
  return Object.values(require('os').networkInterfaces()).flat().filter(a => a && a.family === 'IPv4' && !a.internal && isPrivate(a.address)).map(a => a.address);
}

function registryCert(home = require('../paths').dockHome()) {
  const fs = require('fs');
  const path = require('path');
  const dir = path.join(home, 'registry-tls');
  const cert = path.join(dir, 'cert.pem'), key = path.join(dir, 'key.pem');
  let covers = false;
  try {
    const san = new (require('crypto').X509Certificate)(fs.readFileSync(cert)).subjectAltName || '';
    covers = fs.existsSync(key) && lanAddresses().every(a => san.split(', ').includes(`IP Address:${a}`));
  } catch (_) {}
  const renewed = !covers && fs.existsSync(cert);
  if (!covers) {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const host = require('os').hostname().replace(/[^A-Za-z0-9.-]/g, '');
    const san = ['DNS:localhost', 'IP:127.0.0.1', ...(host ? [`DNS:${host}`, ...(host.endsWith('.local') ? [] : [`DNS:${host}.local`])] : []), ...lanAddresses().map(a => `IP:${a}`)];
    const r = require('child_process').spawnSync('openssl', ['req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-nodes', '-days', '825',
      '-subj', '/CN=tnc-registry', '-addext', `subjectAltName=${san.join(',')}`, '-keyout', key, '-out', cert], { encoding: 'utf8' });
    if (r.status !== 0) throw new Error(`could not make the registry certificate with openssl: ${(r.stderr || r.error?.message || '').trim().slice(0, 300)}`);
    fs.chmodSync(key, 0o600);
  }
  return { dir, renewed, pem: require('fs').readFileSync(cert, 'utf8') };
}

async function trustRegistry(rest, { out }) {
  const certs = require('../image/certs');
  const { opts: o, args } = parseArgs(rest, { fingerprint: { type: 'string' } });
  const m = /^([A-Za-z0-9.-]+|\[[0-9a-fA-F:]+\]):(\d{1,5})$/.exec(args[0] || '');
  if (!m || args.length !== 1) throw new UsageError('registry trust takes HOST:PORT, e.g. synz registry trust 192.168.1.20:5000 --fingerprint AB:CD:…');
  const pem = await certs.fetchCertificate(m[1].replace(/^\[|\]$/g, ''), Number(m[2]));
  const fp = certs.fingerprintOf(pem);
  const norm = x => String(x || '').toUpperCase().replace(/[^0-9A-F]/g, '');
  if (!o.fingerprint) {
    out.write(`${args[0]} presents a certificate with fingerprint\n  ${fp}\n`);
    if (!process.stdin.isTTY) throw new UsageError('compare it with the one "registry start --lan" printed on that machine, then run again with --fingerprint');
    const rl = require('readline').createInterface({ input: process.stdin, output: process.stdout });
    const answer = await new Promise(r => rl.question('Is it the same as on the registry machine? [y/N] ', r));
    rl.close();
    if (!/^y(es)?$/i.test(answer.trim())) { out.write('not trusted\n'); return 1; }
  } else if (norm(o.fingerprint) !== norm(fp)) {
    throw new Error(`the certificate of ${args[0]} has fingerprint ${fp}, not the one given: not trusted (someone may be in between)`);
  }
  certs.trust(args[0], pem);
  out.write(`${chalk.green('✓')} ${args[0]} trusted: pulls and pushes to it are verified TLS\n`);
  return 0;
}

async function registryPort(api) {
  const info = await inspectOrNull(api, REGISTRY.name);
  if (!info?.State.Running) throw new UsageError(`the registry is not running; start it with: synz registry start`);
  return hostPortOf(info) || REGISTRY.port;
}

async function registry(argv, ctx) {
  const { api, out, err } = ctx;
  const [sub = 'status', ...rest] = argv;
  if (['--help', '-h', 'help'].includes(sub)) { out.write(REGISTRY_USAGE + '\n'); return 0; }
  switch (sub) {
    case 'start': {
      const lan = rest.includes('--lan');
      const portArg = rest.filter(a => a !== '--lan')[0];
      const hostPort = portArg ? Number(portArg) : undefined;
      if (portArg && !(hostPort > 0 && hostPort < 65536)) throw new UsageError(`invalid port "${portArg}"`);
      const existing = await inspectOrNull(api, REGISTRY.name);
      if (existing && !!existing.Config?.Labels?.['tnc.registry-tls'] !== lan) {
        throw new UsageError(`${REGISTRY.name} already exists ${lan ? 'without' : 'with'} --lan; remove it first (images stay in its volume): synz rm -f ${REGISTRY.name}`);
      }
      let renewed = false;
      const tlsOpts = lan ? (() => {
        const c = registryCert();
        renewed = c.renewed;
        const { dir } = c;
        return { hostIp: '0.0.0.0', binds: [`${dir}:/certs:ro`], env: ['REGISTRY_HTTP_TLS_CERTIFICATE=/certs/cert.pem', 'REGISTRY_HTTP_TLS_KEY=/certs/key.pem'],
                 labels: { [LABEL]: 'registry', 'tnc.registry-tls': '1' } };
      })() : { labels: { [LABEL]: 'registry' } };
      const info = await ensureContainer(api, { ...REGISTRY, hostPort, ...tlsOpts, err });
      if (renewed && existing?.State?.Running) {
        await api.json('POST', `/containers/${REGISTRY.name}/restart`);     // the registry reads its certificate at start
        out.write(chalk.yellow('  this machine has a new address: the certificate was made again, so other machines must trust it again\n'));
      }
      const port = hostPortOf(info) || REGISTRY.port;
      if (lan) {
        const certs = require('../image/certs');
        const { pem } = registryCert();
        for (const h of ['localhost', '127.0.0.1', ...lanAddresses()]) certs.trust(`${h}:${port}`, pem);
        const fp = certs.fingerprintOf(pem);
        out.write(`${chalk.green('✓')} registry is running on port ${port} for this network, over TLS\n`);
        out.write(`  certificate fingerprint: ${fp}\n`);
        for (const a of lanAddresses()) out.write(chalk.dim(`  on another machine: synz registry trust ${a}:${port} --fingerprint ${fp}\n`));
        out.write(chalk.dim(`  then: synz push ${lanAddresses()[0] || 'HOST'}:${port}/myapp:1\n`));
        return 0;
      }
      out.write(`${chalk.green('✓')} registry is running on localhost:${port}\n`);
      out.write(chalk.dim(`  push: synz registry push myapp:1   (or synz push localhost:${port}/myapp:1)\n`));
      return 0;
    }
    case 'trust':
      return trustRegistry(rest, ctx);
    case 'stop':
      await api.json('POST', `/containers/${REGISTRY.name}/stop`);
      out.write(`${REGISTRY.name}\n`);
      return 0;
    case 'status': {
      const info = await inspectOrNull(api, REGISTRY.name);
      if (!info) { out.write('registry: not created (synz registry start)\n'); return 0; }
      const port = hostPortOf(info) || REGISTRY.port;
      out.write(`registry: ${info.State.Running ? `running on localhost:${port}` : 'stopped'}\n`);
      if (info.State.Running) {
        try {
          const certs = require('../image/certs');
          const scheme = certs.caFor(`127.0.0.1:${port}`) ? 'https' : 'http';
          const res = await certs.tlsFetch(`${scheme}://127.0.0.1:${port}/v2/_catalog`, { signal: AbortSignal.timeout(5000) });
          const repos = (await res.json()).repositories || [];
          out.write(repos.length ? repos.map(r => `  ${r}`).join('\n') + '\n' : '  (no repositories yet)\n');
        } catch (_) {
          out.write(chalk.dim('  (could not list repositories)\n'));
        }
      }
      return 0;
    }
    case 'push': case 'pull': {
      if (rest.length !== 1) throw new UsageError(`registry ${sub} takes one image, e.g. synz registry ${sub} myapp:1`);
      const port = await registryPort(api);
      const { repo, tag } = splitRepoTag(rest[0]);
      const target = `localhost:${port}/${repo}:${tag}`;
      if (sub === 'push') {
        const code = await runCommand('tag', [rest[0], target], { ...ctx, autoStart: false });
        if (code) return code;
        return runCommand('push', [target], { ...ctx, autoStart: false });
      }
      return runCommand('pull', [target], { ...ctx, autoStart: false });
    }
    default: throw new UsageError(`unknown registry command "${sub}" (start, stop, status, push, pull, trust)`);
  }
}

module.exports = { service, registry, SERVICES, serviceOf, SERVICE_USAGE, REGISTRY_USAGE };
