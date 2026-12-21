/*
  src/dock/image/sign.js — Image signatures (`synz trust …`) and the pull policy that checks them.

  The format is Sigstore's "simple signing" with a key, as cosign writes it,
  so either tool verifies what the other signed:
    - the payload names the repository and the manifest digest it vouches for;
    - an ECDSA P-256 / SHA-256 signature of the payload, base64, sits in the
      annotation SIG_ANNOTATION of the layer that holds the payload;
    - those layers make up the manifest tagged sha256-<digest>.sig in the
      same repository (a new signature is added next to the ones there).
  Keys are PEM files: a PKCS#8 private key (encrypted when a password is
  given) and its SPKI public key. cosign checks such a signature with
  `cosign verify --key KEY.pub --insecure-ignore-tlog IMAGE` (dock does not
  use the public transparency log). Keyless (OIDC) signing is cosign's own.

  Policy (`dock config --trust-key 'ghcr.io/me/*=KEY.pub'`): a pull of an
  image whose repository matches a scope must carry a signature by that key,
  or the pull fails and nothing is stored.
*/

'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { SIGNING_IDENTITY_KEY, SIGNING_DIGEST_KEY, SIGNING_DEFAULT_REGISTRY, DEFAULT_REGISTRY_HOST } = require('../api/wire');

const PAYLOAD_MEDIA = 'application/vnd.dev.cosign.simplesigning.v1+json';
const SIG_ANNOTATION = 'dev.cosignproject.cosign/signature';
const PAYLOAD_TYPE = 'cosign container image signature';
const ZERO_TIME = '0001-01-01T00:00:00Z';

function signError(status, message) {
  const err = new Error(message);
  err.statusCode = status;
  return err;
}

/* ── keys ─────────────────────────────────────────────────────────────── */

function generateKeyPair(passphrase = '') {
  const { privateKey, publicKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  return {
    privatePem: privateKey.export({ type: 'pkcs8', format: 'pem', ...(passphrase ? { cipher: 'aes-256-cbc', passphrase } : {}) }),
    publicPem: publicKey.export({ type: 'spki', format: 'pem' }),
  };
}

function privateKey(pem, passphrase = '') {
  if (/ENCRYPTED (SIGSTORE|COSIGN) PRIVATE KEY/.test(pem)) {
    throw signError(400, 'this is a cosign-encrypted key, which only cosign reads; make a key with: synz trust key generate (or sign with cosign itself)');
  }
  try {
    return crypto.createPrivateKey({ key: pem, format: 'pem', ...(passphrase ? { passphrase } : {}) });
  } catch (err) {
    if (/passphrase|decrypt|bad decrypt/i.test(err.message)) throw signError(400, 'the signing key is encrypted: give its password (SYNZ_SIGN_PASSWORD or the prompt)');
    throw signError(400, `not a private key: ${err.message}`);
  }
}

function publicKey(pem) {
  try { return crypto.createPublicKey({ key: pem, format: 'pem' }); }
  catch (err) { throw signError(400, `not a public key: ${err.message}`); }
}

/* ── payload ──────────────────────────────────────────────────────────── */

// The repository as signatures name it: registry host and path, the public registry by its index name.
function identity(ref) {
  return `${ref.domain === DEFAULT_REGISTRY_HOST ? SIGNING_DEFAULT_REGISTRY : ref.domain}/${ref.path}`;
}

function payload(ident, digest, annotations = null) {
  return JSON.stringify({
    critical: { identity: { [SIGNING_IDENTITY_KEY]: ident }, image: { [SIGNING_DIGEST_KEY]: digest }, type: PAYLOAD_TYPE },
    optional: annotations && Object.keys(annotations).length ? annotations : null,
  });
}

const sigTag = digest => `${digest.replace(':', '-')}.sig`;
const sha256 = b => 'sha256:' + crypto.createHash('sha256').update(b).digest('hex');

/* ── registry side ────────────────────────────────────────────────────── */

async function existingSignatures(client, digest) {
  try { return (await client.manifest(sigTag(digest))).body; }
  catch (err) { if (err.statusCode === 404) return null; throw err; }
}

// The digest a reference points at now (an index is signed as the index, like cosign does).
async function resolveDigest(client, ref) {
  if (ref.digest) return ref.digest;
  return (await client.manifest(ref.tag || 'latest')).digest;
}

/*
  Signs refStr (already in its registry) with the PEM private key. Returns
  { digest, identity, tag }.
*/
async function signImage(engine, refStr, { key, passphrase = '', annotations = null } = {}) {
  const { parseReference } = require('./reference');
  const { RegistryClient, pushArtifact, MEDIA } = require('./registry');
  const ref = parseReference(refStr);
  const k = privateKey(key, passphrase);
  const credentials = engine._credentials(ref.domain);
  const client = new RegistryClient(ref, { credentials, actions: ['pull', 'push'] });
  const digest = await resolveDigest(client, ref);
  const ident = identity(ref);
  const body = Buffer.from(payload(ident, digest, annotations));
  const signature = crypto.sign('sha256', body, k).toString('base64');

  const prior = await existingSignatures(client, digest);
  const layers = (prior?.layers || []).filter(l => l.mediaType === PAYLOAD_MEDIA).map(l => ({ ...l, file: null }));
  const tmp = path.join(os.tmpdir(), `tnc-sig-${process.pid}-${crypto.randomBytes(4).toString('hex')}`);
  fs.writeFileSync(tmp, body);
  try {
    const d = sha256(body);
    if (!layers.some(l => l.digest === d && l.annotations?.[SIG_ANNOTATION] === signature)) {
      layers.push({ mediaType: PAYLOAD_MEDIA, digest: d, size: body.length, file: tmp, annotations: { [SIG_ANNOTATION]: signature } });
    }
    const config = {
      architecture: '', created: ZERO_TIME, history: layers.map(() => ({ created: ZERO_TIME })), os: '',
      rootfs: { type: 'layers', diff_ids: layers.map(l => l.digest) }, config: {},
    };
    await pushArtifact(ref, { config: { mediaType: MEDIA.OCI_CONFIG, raw: JSON.stringify(config) }, layers, credentials, tag: sigTag(digest) });
  } finally {
    fs.rmSync(tmp, { force: true });
  }
  return { digest, identity: ident, tag: sigTag(digest), signatures: layers.length };
}

/*
  The signatures on refStr (or on the given digest) that key verifies:
  [{ identity, digest, annotations }]. Signatures by other keys are skipped.
*/
async function verifyImage(engine, refStr, { key, digest: given = null } = {}) {
  const { parseReference } = require('./reference');
  const { RegistryClient } = require('./registry');
  const ref = parseReference(refStr);
  const pub = publicKey(key);
  const client = new RegistryClient(ref, { credentials: engine._credentials(ref.domain) });
  const digest = given || await resolveDigest(client, ref);
  const sigs = await existingSignatures(client, digest);
  const good = [];
  for (const l of sigs?.layers || []) {
    const sig = l.annotations?.[SIG_ANNOTATION];
    if (l.mediaType !== PAYLOAD_MEDIA || !sig || l.size > 1 << 20) continue;
    const tmp = path.join(os.tmpdir(), `tnc-sig-${process.pid}-${crypto.randomBytes(4).toString('hex')}`);
    let body;
    try { await client.blob(l.digest, tmp, l.size); body = fs.readFileSync(tmp); } finally { fs.rmSync(tmp, { force: true }); }
    let ok = false;
    try { ok = crypto.verify('sha256', body, pub, Buffer.from(sig, 'base64')); } catch (_) {}
    if (!ok) continue;
    let p;
    try { p = JSON.parse(body.toString('utf8')); } catch (_) { continue; }
    if (p?.critical?.image?.[SIGNING_DIGEST_KEY] !== digest) continue;      // a signature copied from another image
    if (p.critical.type !== PAYLOAD_TYPE) continue;
    good.push({ identity: p.critical.identity?.[SIGNING_IDENTITY_KEY] || '', digest, annotations: p.optional || null });
  }
  return { digest, verified: good, identity: identity(ref) };
}

/* ── pull policy ──────────────────────────────────────────────────────── */

// "ghcr.io/me/*" matches every repository under ghcr.io/me; "*" every image.
function scopeMatches(scope, ident) {
  const s = scope.replace(/\/+$/, '');
  if (s === '*' || s === ident) return true;
  const re = new RegExp('^' + s.split('*').map(x => x.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('.*') + '$');
  return re.test(ident);
}

function policyFor(ref, policy = require('../config').effective().trustPolicy || []) {
  const ident = identity(ref);
  const alt = `${ref.domain}/${ref.path}`;
  return (Array.isArray(policy) ? policy : []).filter(p => p && p.scope && p.key && (scopeMatches(p.scope, ident) || scopeMatches(p.scope, alt)));
}

/*
  Throws (403) unless the pulled digest of ref carries a signature from every
  key whose scope matches. Without a matching scope it does nothing.
*/
async function enforcePolicy(engine, ref, digest) {
  const rules = policyFor(ref);
  for (const rule of rules) {
    let pem;
    try { pem = fs.readFileSync(rule.key, 'utf8'); } catch (_) { throw signError(500, `trust policy for ${rule.scope}: cannot read ${rule.key}`); }
    const r = await verifyImage(engine, ref.familiar, { key: pem, digest }).catch(err => ({ verified: [], error: err }));
    if (!r.verified.length) {
      throw signError(403, `${ref.familiar}@${digest} is not signed by ${path.basename(rule.key)}, which the trust policy for ${rule.scope} requires` +
        (r.error ? ` (${r.error.message})` : ''));
    }
  }
  return rules.length;
}

module.exports = {
  generateKeyPair, privateKey, publicKey, identity, payload, sigTag, signImage, verifyImage,
  scopeMatches, policyFor, enforcePolicy, PAYLOAD_MEDIA, SIG_ANNOTATION,
};
