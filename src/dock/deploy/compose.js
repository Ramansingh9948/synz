/*
  src/dock/deploy/compose.js — compose file → dock cluster deployments.

  The same compose file runs locally (`synz compose up`) and
  on servers (`synz cluster deploy`). Each service becomes a deployment
  named "<stack>-<service>"; services of a stack share a network and reach
  each other by service name.

  Supported: image, command, entrypoint, environment, env_file, ports and expose (tcp),
  named volumes, healthcheck, deploy.replicas, deploy.resources.limits,
  and the x-tnc extension: { nodeSelector, ingress, secrets }.
  Rejected with a clear message: build (push the image first), bind mounts.
*/

'use strict';

const fs   = require('fs');
const path = require('path');
const yaml = require('js-yaml');
const { expand, splitWords } = require('../build/buildfile');

function composeError(message) {
  const err = new Error(message);
  err.statusCode = 400;
  return err;
}

function readDotEnv(file) {
  const out = {};
  if (!fs.existsSync(file)) return out;
  for (const line of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
    const m = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)\s*$/.exec(line);
    if (!m || line.trim().startsWith('#')) continue;
    out[m[1]] = m[2].replace(/^(['"])(.*)\1$/, '$2');
  }
  return out;
}

// Interpolates ${VAR} / ${VAR:-default} in every string of the document.
function interpolate(node, env) {
  if (typeof node === 'string') return expand(node.replace(/\$\$/g, '\\$'), env);
  if (Array.isArray(node)) return node.map(n => interpolate(n, env));
  if (node && typeof node === 'object') return Object.fromEntries(Object.entries(node).map(([k, v]) => [k, interpolate(v, env)]));
  return node;
}

function duration(v) {
  if (v === undefined || v === null) return undefined;
  if (typeof v === 'number') return v;
  const m = /^(\d+(?:\.\d+)?)(ms|s|m|h)?$/.exec(String(v).trim());
  if (!m) throw composeError(`invalid duration "${v}"`);
  return parseFloat(m[1]) * ({ ms: 0.001, s: 1, m: 60, h: 3600 }[m[2] || 's']);
}

function memoryMB(v) {
  if (v === undefined) return undefined;
  const m = /^(\d+(?:\.\d+)?)\s*([kmg]?)b?$/i.exec(String(v).trim());
  if (!m) throw composeError(`invalid memory "${v}"`);
  return Math.round(parseFloat(m[1]) * ({ '': 1 / (1024 * 1024), k: 1 / 1024, m: 1, g: 1024 }[m[2].toLowerCase()]));
}

function toList(v) {
  if (v === undefined || v === null) return null;
  return Array.isArray(v) ? v.map(String) : splitWords(String(v));
}

function parsePorts(service, name) {
  // "expose" ports are reachable by other services and ingress, but get no fixed node port
  const exposed = (service.expose || []).map(e => ({ containerPort: Number(String(e).split('/')[0]), hostPort: null }));
  return [...(service.ports || []).map(p => {
    if (typeof p === 'object') {
      if (p.protocol && p.protocol !== 'tcp') throw composeError(`service ${name}: only tcp ports are supported`);
      return { containerPort: Number(p.target), hostPort: p.published ? Number(p.published) : null };
    }
    const [spec, proto = 'tcp'] = String(p).split('/');
    if (proto !== 'tcp') throw composeError(`service ${name}: only tcp ports are supported (${p})`);
    const parts = spec.split(':');
    const containerPort = Number(parts.pop());
    const hostPort = parts.length ? Number(parts.pop()) : null;
    if (!containerPort || (parts.length === 0 && hostPort === 0)) throw composeError(`service ${name}: invalid port "${p}"`);
    return { containerPort, hostPort };
  }), ...exposed].filter((p, i, all) => all.findIndex(q => q.containerPort === p.containerPort) === i);
}

function parseVolumes(service, name) {
  return (service.volumes || []).map(v => {
    const spec = typeof v === 'object' ? v : null;
    const [source, target, mode] = spec ? [spec.source, spec.target, spec.read_only ? 'ro' : ''] : String(v).split(':');
    if (!target) throw composeError(`service ${name}: anonymous volumes are not supported on clusters; name the volume`);
    if (!source || source.startsWith('.') || source.startsWith('/') || source.startsWith('~') || spec?.type === 'bind') {
      throw composeError(`service ${name}: bind mounts (${source}) cannot be deployed to servers; use a named volume`);
    }
    return { name: source, containerPath: target, readOnly: mode === 'ro' };
  });
}

function parseHealthcheck(hc) {
  if (!hc || hc.disable) return null;
  const test = Array.isArray(hc.test) ? hc.test : ['CMD-SHELL', String(hc.test)];
  return {
    test,
    intervalSec: duration(hc.interval),
    timeoutSec: duration(hc.timeout),
    retries: hc.retries,
    startPeriodSec: duration(hc.start_period),
  };
}

/*
  Returns { stack, services: { service: spec }, warnings: [] }.
*/
function composeToStack(file, { stackName, env = process.env } = {}) {
  const dir = path.dirname(path.resolve(file));
  const doc0 = yaml.load(fs.readFileSync(file, 'utf8')) || {};
  const varEnv = { ...readDotEnv(path.join(dir, '.env')), ...env };
  const doc = interpolate(doc0, varEnv);
  const stack = (stackName || doc.name || path.basename(dir)).toLowerCase().replace(/[^a-z0-9-]/g, '-');
  if (!doc.services || typeof doc.services !== 'object') throw composeError('compose file has no services');

  const warnings = [];
  const services = {};
  for (const [name, s] of Object.entries(doc.services)) {
    if (!s.image) {
      throw composeError(`service ${name}: servers cannot build images; build and push it, then set "image:"${s.build ? ' (build: is only used locally)' : ''}`);
    }
    if (s.build) warnings.push(`service ${name}: "build" is ignored on the cluster; "${s.image}" will be pulled`);
    if (s.depends_on) warnings.push(`service ${name}: depends_on is not enforced on the cluster; pods restart until their dependencies answer`);

    const environment = {};
    for (const f of [].concat(s.env_file || [])) Object.assign(environment, readDotEnv(path.resolve(dir, typeof f === 'object' ? f.path : f)));
    if (Array.isArray(s.environment)) {
      for (const kv of s.environment) {
        const i = String(kv).indexOf('=');
        if (i === -1) { if (varEnv[kv] !== undefined) environment[kv] = varEnv[kv]; } else environment[kv.slice(0, i)] = kv.slice(i + 1);
      }
    } else {
      for (const [k, v] of Object.entries(s.environment || {})) environment[k] = v === null ? (varEnv[k] ?? '') : String(v);
    }

    const limits = s.deploy?.resources?.limits || {};
    const x = s['x-tnc'] || {};
    services[name] = {
      image: s.image,
      command: toList(s.entrypoint),
      args: toList(s.command),
      env: environment,
      secretEnv: x.secrets || [],
      ports: parsePorts(s, name),
      replicas: s.deploy?.replicas ?? 1,
      resources: {
        ...(limits.cpus ? { cpu: Number(limits.cpus) } : {}),
        ...(limits.memory ? { memoryMB: memoryMB(limits.memory) } : {}),
      },
      healthcheck: parseHealthcheck(s.healthcheck),
      volumes: parseVolumes(s, name),
      nodeSelector: x.nodeSelector || {},
      ingress: x.ingress || null,
    };
  }
  return { stack, services, warnings };
}

module.exports = { composeToStack, memoryMB, duration, readDotEnv, interpolate };
