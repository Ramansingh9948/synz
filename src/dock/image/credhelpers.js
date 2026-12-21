/*
  src/dock/image/credhelpers.js — registry logins from credential helper programs.

  The same helpers the engine CLI uses (cloud logins such as ECR and GCR, or an
  OS keychain): `<prefix><name> get` reads the registry URL on stdin and prints
  {"ServerURL", "Username", "Secret"}. Which helper serves a registry:
    1. dock config --credential-helper HOST=NAME   (credentialHelpers in config.json)
    2. the engine CLI's own config.json: credHelpers[HOST], then credsStore
  A helper that is not installed, or fails, simply yields no login. Answers are
  kept for a minute (cloud tokens last hours; helpers can be slow).
*/

'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const { CREDENTIAL_HELPER_PREFIX, ENGINE_CLI_CONFIG_DIR, ENGINE_CLI_CONFIG_VAR, DEFAULT_REGISTRY, DEFAULT_REGISTRY_HOST } = require('../api/wire');

const TTL_MS = 60 * 1000;
const cache = new Map();   // host → { at, value }

function cliConfig(env = process.env) {
  const file = path.join(env[ENGINE_CLI_CONFIG_VAR] || path.join(os.homedir(), ENGINE_CLI_CONFIG_DIR), 'config.json');
  try { return JSON.parse(fs.readFileSync(file, 'utf8')) || {}; } catch (_) { return {}; }
}

// "https://ghcr.io/v1/" → "ghcr.io"; keys in credHelpers come in both forms.
const bareHost = k => String(k).replace(/^[a-z]+:\/\//i, '').split('/')[0].toLowerCase();

function helperFor(host, { dockConfig = require('../config').readConfig(), engineConfig = cliConfig() } = {}) {
  const find = map => {
    for (const [k, v] of Object.entries(map || {})) if (bareHost(k) === host && v) return String(v);
    return null;
  };
  return find(dockConfig.credentialHelpers) || find(engineConfig.credHelpers) || (engineConfig.credsStore ? String(engineConfig.credsStore) : null);
}

// What a helper is asked for: the public registry under its index URL, others by host.
const serverUrl = host => (host === DEFAULT_REGISTRY_HOST ? DEFAULT_REGISTRY : host);

function run(helper, host) {
  if (!/^[A-Za-z0-9._-]+$/.test(helper)) return null;     // a program name, never a path or a shell word
  const exe = `${CREDENTIAL_HELPER_PREFIX}${helper}${process.platform === 'win32' ? '.exe' : ''}`;
  const r = spawnSync(exe, ['get'], { input: serverUrl(host), encoding: 'utf8', timeout: 10000, windowsHide: true });
  if (r.error || r.status !== 0) return null;
  try {
    const v = JSON.parse(r.stdout);
    if (!v || typeof v.Secret !== 'string' || !v.Secret) return null;
    return { username: v.Username || '', password: v.Secret, helper };
  } catch (_) {
    return null;
  }
}

/*
  { username, password, helper } for host, or null. opts.helperFor and
  opts.run replace the lookup and the program call (tests).
*/
function lookup(host, opts = {}) {
  const hit = cache.get(host);
  if (hit && Date.now() - hit.at < TTL_MS) return hit.value;
  const helper = (opts.helperFor || helperFor)(host);
  const value = helper ? (opts.run || run)(helper, host) : null;
  cache.set(host, { at: Date.now(), value });
  return value;
}

module.exports = { lookup, helperFor, cliConfig, bareHost, serverUrl, _clear: () => cache.clear() };
