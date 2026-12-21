/*
  src/dock/image/certs.js — registries with their own certificate.

  A registry on the LAN (synz registry start --lan) has a self-signed
  certificate. Machines that use it keep that certificate in
  <dock home>/certs.d/<host:port>/ca.crt (synz registry trust, after
  checking its fingerprint), and requests to that host are verified against it
  instead of the public CAs: TLS, with no "insecure registry" exception.

  tlsFetch(url, init) is fetch() for registry requests: hosts with a ca.crt go
  through https.request with that CA (and follow redirects the same way);
  everything else is the global fetch.
*/

'use strict';

const fs = require('fs');
const path = require('path');
const https = require('https');
const tls = require('tls');
const crypto = require('crypto');
const { Readable } = require('stream');
const { dockHome } = require('../paths');

const certsDir = (home = dockHome()) => path.join(home, 'certs.d');
const safeHost = host => /^[A-Za-z0-9.-]+(:\d{1,5})?$|^\[[0-9a-f:]+\](:\d{1,5})?$/i.test(host);

function caFor(host, home = dockHome()) {
  if (!safeHost(host)) return null;
  try { return fs.readFileSync(path.join(certsDir(home), host, 'ca.crt'), 'utf8'); } catch (_) { return null; }
}

const fingerprintOf = pem => new crypto.X509Certificate(pem).fingerprint256;

// The certificate a TLS server presents, unverified (the caller checks its fingerprint).
function fetchCertificate(host, port, { timeout = 10000 } = {}) {
  return new Promise((resolve, reject) => {
    const s = tls.connect({ host, port, servername: require('net').isIP(host) ? undefined : host, rejectUnauthorized: false, timeout }, () => {
      const raw = s.getPeerCertificate(true)?.raw;
      s.end();
      if (!raw) return reject(new Error(`${host}:${port} sent no certificate`));
      resolve(`-----BEGIN CERTIFICATE-----\n${raw.toString('base64').match(/.{1,64}/g).join('\n')}\n-----END CERTIFICATE-----\n`);
    });
    s.on('timeout', () => s.destroy(new Error(`${host}:${port} did not answer`)));
    s.on('error', reject);
  });
}

function trust(hostPort, pem, home = dockHome()) {
  if (!safeHost(hostPort)) throw new Error(`invalid registry address ${hostPort}`);
  const dir = path.join(certsDir(home), hostPort);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'ca.crt'), pem);
}

function tlsFetch(url, init = {}, { home = dockHome(), redirects = 10 } = {}) {
  const u = new URL(url);
  const ca = u.protocol === 'https:' ? caFor(u.host, home) : null;
  if (!ca) return fetch(url, init);
  return new Promise((resolve, reject) => {
    const headers = { ...(init.headers || {}) };
    const req = https.request(u, { method: init.method || 'GET', headers, ca, signal: init.signal }, res => {
      const status = res.statusCode;
      if ([301, 302, 303, 307, 308].includes(status) && res.headers.location && init.redirect !== 'manual') {
        res.resume();
        if (redirects <= 0) return reject(new Error(`too many redirects from ${u.host}`));
        const next = new URL(res.headers.location, u);
        const again = status === 303 ? { ...init, method: 'GET', body: undefined } : init;
        // a redirect elsewhere (blob storage) must not carry this registry's credentials
        if (next.host !== u.host && again.headers) again.headers = Object.fromEntries(Object.entries(again.headers).filter(([k]) => k.toLowerCase() !== 'authorization'));
        return resolve(tlsFetch(next.href, again, { home, redirects: redirects - 1 }));
      }
      const h = new Headers();
      for (const [k, v] of Object.entries(res.headers)) for (const x of [].concat(v)) h.append(k, x);
      const nullBody = status === 204 || status === 304 || (init.method || 'GET').toUpperCase() === 'HEAD';
      resolve(new Response(nullBody ? null : Readable.toWeb(res), { status, headers: h }));
    });
    req.on('error', reject);
    const body = init.body;
    if (body == null) return req.end();
    if (typeof body === 'string' || Buffer.isBuffer(body) || body instanceof Uint8Array) return req.end(body);
    (async () => {
      for await (const chunk of body) if (!req.write(chunk)) await new Promise(r => req.once('drain', r));
      req.end();
    })().catch(err => req.destroy(err));
  });
}

module.exports = { tlsFetch, caFor, trust, fetchCertificate, fingerprintOf, certsDir };
