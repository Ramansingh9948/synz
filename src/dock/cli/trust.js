/*
  src/dock/cli/trust.js — `synz trust` (image signatures, image/sign.js) and
  `synz image scan` (packages and known vulnerabilities, image/scan.js).
*/

'use strict';

const fs = require('fs');
const path = require('path');
const chalk = require('chalk');
const { parseArgs, UsageError } = require('./args');

const USAGE = `Usage: synz trust key generate [--output DIR] [--name NAME]
       synz trust sign --key KEY [-a KEY=VALUE]… IMAGE
       synz trust verify --key KEY.pub IMAGE
       synz trust sign --keyless IMAGE                (cosign: signs with your GitHub/Google/… login)
       synz trust verify --keyless --identity EMAIL|URL --issuer URL IMAGE

Signs images in their registry and checks those signatures (the Sigstore
simple-signing format: cosign verify --key KEY.pub --insecure-ignore-tlog
checks them too). Push the image first. The key's password comes from
TNC_SIGN_PASSWORD or a prompt. Only signed pulls: synz dock config --trust-key 'ghcr.io/me/*=KEY.pub'.`;

const SCAN_USAGE = `Usage: synz image scan [OPTIONS] IMAGE

Lists the packages in an image (apk, deb, npm, Python) and the known
vulnerabilities that affect them, from OSV (osv.dev). Only package names and
versions are sent; --offline sends nothing and lists the packages only.

      --severity LEVEL     Show LEVEL and worse (LOW, MEDIUM, HIGH, CRITICAL)
      --exit-code N        Exit with N when something at --severity or worse is found (CI)
      --json               The report as JSON
      --sbom cyclonedx|spdx  Print an SBOM instead of the report
  -o, --output FILE        Write the JSON or SBOM to FILE
      --offline            Do not ask OSV`;

async function promptSecret(question, err) {
  if ((process.env.SYNZ_SIGN_PASSWORD || process.env.TNC_SIGN_PASSWORD) !== undefined) return (process.env.SYNZ_SIGN_PASSWORD || process.env.TNC_SIGN_PASSWORD);
  if (!process.stdin.isTTY) return '';
  const { promptHidden } = require('./commands');
  return promptHidden(question, { err });
}

/*
  Keyless signing is Sigstore's (an OIDC login, a short-lived certificate,
  the public transparency log): cosign does it. dock hands cosign the
  registry login it has for the image, in a private config folder that
  lives only as long as the command (never on the command line).
*/
async function keyless(sub, o, image, { out, err }) {
  const { spawnSync } = require('child_process');
  const which = spawnSync(process.platform === 'win32' ? 'where' : 'which', ['cosign'], { encoding: 'utf8' });
  if (which.status !== 0) throw new UsageError('keyless signing needs cosign on the PATH (https://docs.sigstore.dev/cosign/system_config/installation/); signing with a key needs nothing: synz trust key generate');
  if (sub === 'verify' && (!o.identity || !o.issuer)) throw new UsageError('trust verify --keyless needs --identity (the signer: an email or a workflow URL) and --issuer (e.g. https://token.actions.githubusercontent.com)');
  const os = require('os');
  const { parseReference } = require('../image/reference');
  const { AuthStore } = require('../image/auth');
  const { ENGINE_CLI_CONFIG_VAR, DEFAULT_REGISTRY, DEFAULT_REGISTRY_HOST } = require('../api/wire');
  const { dockPaths } = require('../paths');
  const ref = parseReference(image);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tnc-cosign-'));
  try {
    let creds = null;
    try { creds = new AuthStore(dockPaths().auth).get(ref.domain); } catch (_) {}
    if (!creds) { try { creds = require('../image/credhelpers').lookup(require('../image/auth').normalizeRegistry(ref.domain)); } catch (_) {} }
    // the engine CLI config names the public registry by its index URL, every other one by host
    const auths = creds ? { [ref.domain === DEFAULT_REGISTRY_HOST ? DEFAULT_REGISTRY : ref.domain]: { auth: Buffer.from(`${creds.username}:${creds.password}`).toString('base64') } } : {};
    fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({ auths }), { mode: 0o600 });
    const args = sub === 'sign'
      ? ['sign', '--yes', ...(o.annotation || []).flatMap(a => ['-a', a]), image]
      : ['verify', '--certificate-identity', o.identity, '--certificate-oidc-issuer', o.issuer, image];
    const r = spawnSync('cosign', args, { stdio: ['inherit', sub === 'verify' ? 'pipe' : 'inherit', 'inherit'], env: { ...process.env, [ENGINE_CLI_CONFIG_VAR]: dir } });
    if (sub === 'verify') {
      if (r.status === 0) out.write(`${chalk.green('✓')} ${image}: signed by ${o.identity} (${o.issuer}), in the transparency log\n`);
      else err.write(`${chalk.red('✗')} ${image}: no valid keyless signature by ${o.identity}\n`);
    }
    return r.status === 0 ? 0 : 1;
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

async function trust(argv, { api, out, err }) {
  const [sub, ...rest] = argv;
  if (!sub || sub === '--help' || sub === '-h') { out.write(USAGE + '\n'); return 0; }
  const sign = require('../image/sign');
  if (sub === 'key') {
    const [what, ...more] = rest;
    if (what !== 'generate') throw new UsageError('trust key generate [--output DIR] [--name NAME]');
    const { opts: o } = parseArgs(more, { output: { short: 'o', type: 'string' }, name: { type: 'string' } });
    const dir = path.resolve(o.output || '.');
    const name = o.name || 'tnc-sign';
    const keyFile = path.join(dir, `${name}.key`);
    const pubFile = path.join(dir, `${name}.pub`);
    if (fs.existsSync(keyFile)) throw new UsageError(`${keyFile} exists already`);
    let pass = await promptSecret('Password for the private key (empty: none): ', err);
    if (pass && process.stdin.isTTY && (process.env.SYNZ_SIGN_PASSWORD || process.env.TNC_SIGN_PASSWORD) === undefined) {
      const again = await promptSecret('Again: ', err);
      if (again !== pass) throw new UsageError('the passwords differ');
    }
    const { privatePem, publicPem } = sign.generateKeyPair(pass);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(keyFile, privatePem, { mode: 0o600 });
    fs.writeFileSync(pubFile, publicPem);
    pass = null;
    out.write(`private key: ${keyFile}${privatePem.includes('ENCRYPTED') ? ' (encrypted)' : chalk.yellow(' (not encrypted: keep it safe)')}\npublic key:  ${pubFile}\n`);
    return 0;
  }
  if (sub === 'sign' || sub === 'verify') {
    const { opts: o, args } = parseArgs(rest, {
      key: { short: 'k', type: 'string' }, annotation: { short: 'a', type: 'list' }, json: { type: 'bool' },
      keyless: { type: 'bool' }, identity: { type: 'string' }, issuer: { type: 'string' },
    });
    if (o.keyless) {
      if (args.length !== 1) throw new UsageError(`trust ${sub} --keyless IMAGE`);
      return keyless(sub, o, args[0], { out, err });
    }
    if (!o.key || args.length !== 1) throw new UsageError(`trust ${sub} --key ${sub === 'sign' ? 'KEY' : 'KEY.pub'} IMAGE`);
    const key = fs.readFileSync(path.resolve(o.key), 'utf8');
    if (sub === 'sign') {
      const annotations = Object.fromEntries((o.annotation || []).map(kv => { const i = kv.indexOf('='); if (i < 1) throw new UsageError(`-a takes KEY=VALUE, not ${kv}`); return [kv.slice(0, i), kv.slice(i + 1)]; }));
      const passphrase = key.includes('ENCRYPTED') ? await promptSecret('Password of the key: ', err) : '';
      const r = await api.json('POST', '/tnc/images/sign', { Image: args[0], Key: key, Passphrase: passphrase, Annotations: Object.keys(annotations).length ? annotations : null });
      out.write(o.json ? JSON.stringify(r, null, 2) + '\n' : `Signed ${r.identity}@${r.digest}\n${chalk.dim(`  signature stored as ${r.tag} (${r.signatures} signature${r.signatures === 1 ? '' : 's'})`)}\n`);
      return 0;
    }
    const r = await api.json('POST', '/tnc/images/verify', { Image: args[0], Key: key });
    if (o.json) out.write(JSON.stringify(r, null, 2) + '\n');
    else if (r.verified.length) out.write(`${chalk.green('✓')} ${r.identity}@${r.digest}: ${r.verified.length} valid signature${r.verified.length === 1 ? '' : 's'} by ${path.basename(o.key)}\n`);
    else err.write(`${chalk.red('✗')} ${r.identity}@${r.digest}: no signature by ${path.basename(o.key)}\n`);
    return r.verified.length ? 0 : 1;
  }
  throw new UsageError(`unknown trust command "${sub}" (key generate, sign, verify)`);
}

const SEV = ['UNKNOWN', 'LOW', 'MEDIUM', 'HIGH', 'CRITICAL'];
const COLOR = { CRITICAL: chalk.red.bold, HIGH: chalk.red, MEDIUM: chalk.yellow, LOW: chalk.cyan, UNKNOWN: chalk.dim };

async function scan(argv, { api, out }) {
  const { opts: o, args } = parseArgs(argv, {
    severity: { type: 'string' }, 'exit-code': { type: 'string' }, json: { type: 'bool' }, sbom: { type: 'string' },
    output: { short: 'o', type: 'string' }, offline: { type: 'bool' },
  });
  if (args[0] === '--help' || args.length !== 1) { out.write(SCAN_USAGE + '\n'); return args.length === 1 ? 0 : 2; }
  const min = (o.severity || 'UNKNOWN').toUpperCase();
  if (!SEV.includes(min)) throw new UsageError('--severity takes LOW, MEDIUM, HIGH or CRITICAL');
  if (o.sbom && !['cyclonedx', 'spdx'].includes(o.sbom)) throw new UsageError('--sbom takes cyclonedx or spdx');
  const { qs } = require('./api');
  const r = await api.json('GET', `/tnc/images/scan${qs({ image: args[0], offline: o.offline || !!o.sbom, sbom: o.sbom })}`);
  const write = text => { if (o.output) fs.writeFileSync(path.resolve(o.output), text); else out.write(text); };
  if (o.sbom) { write(JSON.stringify(r, null, 2) + '\n'); return 0; }
  const shown = r.vulnerabilities.filter(v => SEV.indexOf(v.severity) >= SEV.indexOf(min));
  if (o.json) write(JSON.stringify({ ...r, vulnerabilities: shown }, null, 2) + '\n');
  else {
    out.write(`${chalk.bold(args[0])}  ${r.os.PRETTY_NAME || r.os.ID || 'unknown OS'}  ${r.packages.length} packages\n`);
    for (const n of r.notes || []) out.write(chalk.yellow(`  note: ${n}\n`));
    if (!r.scanned) out.write(chalk.dim('  offline: not checked against OSV\n'));
    else if (!shown.length) out.write(chalk.green(`  no known vulnerabilities${min !== 'UNKNOWN' ? ` at ${min} or worse` : ''}\n`));
    else {
      out.write(`  ${SEV.slice().reverse().filter(s => r.counts[s]).map(s => COLOR[s](`${s} ${r.counts[s]}`)).join('  ')}\n\n`);
      for (const v of shown) {
        out.write(`  ${COLOR[v.severity](v.severity.padEnd(8))} ${v.aliases[0] || v.id}  ${v.package} ${v.version}${v.fixed ? chalk.green(` → ${v.fixed}`) : chalk.dim(' (no fix yet)')}\n`);
        if (v.summary) out.write(chalk.dim(`           ${v.summary}\n`));
      }
    }
  }
  const code = o['exit-code'] !== undefined ? Number(o['exit-code']) : 0;
  return shown.length && code ? code : 0;
}

module.exports = { trust, scan, USAGE, SCAN_USAGE };
