/*
  src/dock/build/changes.js — Build file instructions applied to an image
  config without a build (commit --change, import --change).

  Supported: CMD, ENTRYPOINT, ENV, EXPOSE, LABEL, ONBUILD, STOPSIGNAL, USER,
  VOLUME, WORKDIR, HEALTHCHECK — the instructions that only change metadata.
*/

'use strict';

const path = require('path');
const { parseBuildFile, parseKeyValues, splitWords, parseDuration, buildError } = require('./buildfile');

const DEFAULT_SHELL = ['/bin/sh', '-c'];

function applyChanges(config = {}, changes = []) {
  const cfg = JSON.parse(JSON.stringify(config || {}));
  const list = (Array.isArray(changes) ? changes : [changes]).map(String).filter(c => c.trim());
  if (!list.length) return cfg;
  const { instructions } = parseBuildFile(list.join('\n'));
  const shell = args => [...(cfg.Shell || DEFAULT_SHELL), args];
  for (const ins of instructions) {
    switch (ins.cmd) {
      case 'CMD': cfg.Cmd = ins.json || shell(ins.args); break;
      case 'ENTRYPOINT': cfg.Entrypoint = ins.json || shell(ins.args); break;
      case 'ENV': {
        const env = (cfg.Env || []).slice();
        for (const [k, v] of parseKeyValues(ins.args, 'ENV')) {
          const i = env.findIndex(e => e.split('=')[0] === k);
          if (i === -1) env.push(`${k}=${v}`); else env[i] = `${k}=${v}`;
        }
        cfg.Env = env;
        break;
      }
      case 'EXPOSE':
        cfg.ExposedPorts = { ...(cfg.ExposedPorts || {}) };
        for (const p of splitWords(ins.args)) cfg.ExposedPorts[p.includes('/') ? p : `${p}/tcp`] = {};
        break;
      case 'LABEL':
        cfg.Labels = { ...(cfg.Labels || {}) };
        for (const [k, v] of parseKeyValues(ins.args, 'LABEL')) cfg.Labels[k] = v;
        break;
      case 'ONBUILD': cfg.OnBuild = [...(cfg.OnBuild || []), ins.args]; break;
      case 'STOPSIGNAL': cfg.StopSignal = ins.args; break;
      case 'USER': cfg.User = ins.args; break;
      case 'VOLUME':
        cfg.Volumes = { ...(cfg.Volumes || {}) };
        for (const v of ins.json || splitWords(ins.args)) cfg.Volumes[v] = {};
        break;
      case 'WORKDIR': cfg.WorkingDir = path.posix.resolve(cfg.WorkingDir || '/', ins.args); break;
      case 'HEALTHCHECK': {
        if (/^NONE$/i.test(ins.args.trim())) { cfg.Healthcheck = { Test: ['NONE'] }; break; }
        const m = /^CMD\s+(.*)$/is.exec(ins.args.trim());
        if (!m) throw buildError('HEALTHCHECK must be NONE or CMD ...');
        let test;
        try { const j = JSON.parse(m[1]); if (Array.isArray(j)) test = ['CMD', ...j]; } catch (_) {}
        cfg.Healthcheck = { Test: test || ['CMD-SHELL', m[1]] };
        for (const [flag, key] of [['interval', 'Interval'], ['timeout', 'Timeout'], ['start-period', 'StartPeriod']]) {
          if (ins.flags[flag]) cfg.Healthcheck[key] = parseDuration(ins.flags[flag]);
        }
        if (ins.flags.retries) cfg.Healthcheck.Retries = parseInt(ins.flags.retries, 10);
        break;
      }
      default:
        throw Object.assign(new Error(`${ins.cmd} is not a valid change command`), { statusCode: 400 });
    }
  }
  return cfg;
}

module.exports = { applyChanges };
