/*
  src/dock/image/scan.js — `synz image scan`: what is installed in an
  image, and which known vulnerabilities affect it.

  Packages are read from the image's own layers (later layers and their
  whiteouts win, as in the running container):
    Alpine   lib/apk/db/installed
    Debian, Ubuntu   var/lib/dpkg/status, var/lib/dpkg/status.d/* (distroless)
    npm      node_modules/<name>/package.json
    Python   site-packages/<name>.dist-info/METADATA (and dist-packages)
    RPM      var/lib/rpm/rpmdb.sqlite (Fedora, RHEL 9, Alma, Rocky, Amazon
             Linux 2023): the package headers, read here; the older Berkeley
             DB format (RHEL 7/8) is listed as not read

  Vulnerabilities come from OSV (osv.dev, the open database that collects
  the distributions' and GitHub's advisories): one batch query with every
  package and version, then the advisories that matched. Only package names
  and versions leave this machine; --offline skips OSV and gives the package
  list (and SBOM) only. TNC_OSV_URL points at another OSV-compatible server.

  SBOMs: CycloneDX 1.5 or SPDX 2.3 JSON, with package URLs.
*/

'use strict';

const fs = require('fs');
const zlib = require('zlib');
const { TarReader } = require('./tar');

const SEVERITIES = ['UNKNOWN', 'LOW', 'MEDIUM', 'HIGH', 'CRITICAL'];
const MAX_FILE = 20 << 20;

/* ── reading the layers ──────────────────────────────────────────────── */

// The paths a scan reads (relative, no leading slash).
function wanted(p) {
  return p === 'etc/os-release' || p === 'usr/lib/os-release' || p === 'lib/apk/db/installed' ||
    p === 'var/lib/dpkg/status' || (/^var\/lib\/dpkg\/status\.d\/[^/]+$/.test(p) && !p.endsWith('.md5sums')) ||
    /(^|\/)node_modules\/(@[^/]+\/)?[^/@][^/]*\/package\.json$/.test(p) ||
    /(^|\/)(site|dist)-packages\/[^/]+\.dist-info\/METADATA$/.test(p) ||
    /^(var\/lib\/rpm\/(rpmdb\.sqlite|Packages)|usr\/lib\/sysimage\/rpm\/rpmdb\.sqlite)$/.test(p);
}

const norm = n => n.replace(/^\.?\/+/, '').replace(/\/+$/, '');

/*
  Applies one layer (a tar stream) to files: Map path → Buffer. Whiteouts
  delete what earlier layers put there.
*/
async function applyLayer(stream, files) {
  const reader = new TarReader(e => {
    const name = norm(e.name);
    const base = name.split('/').pop();
    if (base === '.wh..wh..opq') {
      const dir = name.slice(0, -base.length);
      for (const k of [...files.keys()]) if (k.startsWith(dir)) files.delete(k);
      return null;
    }
    if (base.startsWith('.wh.')) {
      const target = name.slice(0, -base.length) + base.slice(4);
      for (const k of [...files.keys()]) if (k === target || k.startsWith(target + '/')) files.delete(k);
      return null;
    }
    if (files.has(name) && e.type !== '0') files.delete(name);
    if ((e.type !== '0' && e.type !== '7') || !wanted(name) || e.size > MAX_FILE) return null;
    const parts = [];
    return { write: b => parts.push(Buffer.from(b)), end: () => files.set(name, Buffer.concat(parts)) };
  });
  for await (const chunk of stream) reader.push(chunk);
  reader.end();
}

function layerStream(file, mediaType = '') {
  const raw = fs.createReadStream(file);
  if (/zstd/.test(mediaType)) {
    if (!zlib.createZstdDecompress) throw new Error(`zstd layers need Node 22.15+ or 23.8+ (this is ${process.version})`);
    return raw.pipe(zlib.createZstdDecompress());
  }
  if (/gzip/.test(mediaType) || !/\.tar$/.test(mediaType)) {
    // gzip unless the media type says plain tar: sniff the magic bytes to be sure
    const fd = fs.openSync(file, 'r');
    const head = Buffer.alloc(2);
    fs.readSync(fd, head, 0, 2, 0);
    fs.closeSync(fd);
    if (head[0] === 0x1f && head[1] === 0x8b) return raw.pipe(zlib.createGunzip());
  }
  return raw;
}

async function readImageFiles(blobsDir, image) {
  const files = new Map();
  for (const l of image.layers || []) {
    await applyLayer(layerStream(`${blobsDir}/${l.digest.replace(/^sha256:/, '')}`, l.mediaType), files);
  }
  return files;
}

/* ── package databases ───────────────────────────────────────────────── */

function parseOsRelease(text) {
  const out = {};
  for (const line of String(text || '').split('\n')) {
    const m = /^([A-Z_]+)=(.*)$/.exec(line.trim());
    if (m) out[m[1]] = m[2].replace(/^["']|["']$/g, '');
  }
  return out;
}

function paragraphs(text) {
  return String(text).split(/\n\s*\n/).map(block => {
    const f = {};
    let last = null;
    for (const line of block.split('\n')) {
      if (/^\s/.test(line) && last) { f[last] += '\n' + line.trim(); continue; }
      const i = line.indexOf(':');
      if (i <= 0) continue;
      last = line.slice(0, i).trim();
      f[last] = line.slice(i + 1).trim();
    }
    return f;
  }).filter(f => Object.keys(f).length);
}

function apkPackages(text) {
  return String(text).split(/\n\s*\n/).map(block => {
    const f = {};
    for (const line of block.split('\n')) if (line[1] === ':') f[line[0]] = line.slice(2);
    return f;
  }).filter(f => f.P && f.V).map(f => ({ type: 'apk', name: f.P, version: f.V, source: f.o || f.P }));
}

function dpkgPackages(text) {
  return paragraphs(text).filter(f => f.Package && f.Version && (!f.Status || /\binstalled\b/.test(f.Status) && !/not-installed/.test(f.Status)))
    .map(f => {
      const src = /^(\S+)(?:\s+\(([^)]+)\))?/.exec(f.Source || '');
      return { type: 'deb', name: f.Package, version: f.Version, source: src ? src[1] : f.Package, sourceVersion: src?.[2] || f.Version };
    });
}

/*
  rpmdb.sqlite: table Packages(hnum, blob), each blob an RPM header —
  [index count u32][data size u32], index entries [tag, type, offset, count]
  (u32 each), then the data. Strings are NUL-terminated, INT32 big-endian.
*/
const RPM_TAG = { NAME: 1000, VERSION: 1001, RELEASE: 1002, EPOCH: 1003, ARCH: 1022, SOURCERPM: 1044 };

function rpmHeader(blob) {
  const il = blob.readUInt32BE(0);
  const dl = blob.readUInt32BE(4);
  const dataStart = 8 + il * 16;
  if (il > 100000 || dataStart + dl > blob.length) throw new Error('not an RPM header');
  const out = {};
  for (let i = 0; i < il; i++) {
    const at = 8 + i * 16;
    const tag = blob.readUInt32BE(at);
    const type = blob.readUInt32BE(at + 4);
    const off = dataStart + blob.readUInt32BE(at + 8);
    const name = Object.keys(RPM_TAG).find(k => RPM_TAG[k] === tag);
    if (!name || off >= blob.length) continue;
    if (type === 6 || type === 9) out[name] = blob.toString('utf8', off, blob.indexOf(0, off));   // STRING, I18NSTRING
    else if (type === 4) out[name] = blob.readUInt32BE(off);                                       // INT32
  }
  return out;
}

function rpmPackages(dbBuffer) {
  const os = require('os');
  const fsm = require('fs');
  const p = require('path').join(os.tmpdir(), `tnc-rpmdb-${process.pid}-${Date.now()}.sqlite`);
  fsm.writeFileSync(p, dbBuffer);
  try {
    const { DatabaseSync } = require('node:sqlite');
    const db = new DatabaseSync(p, { readOnly: true });
    try {
      const out = [];
      for (const row of db.prepare('SELECT blob FROM Packages').all()) {
        let h;
        try { h = rpmHeader(Buffer.from(row.blob)); } catch (_) { continue; }
        if (!h.NAME || !h.VERSION || h.NAME === 'gpg-pubkey') continue;
        const evr = `${h.EPOCH ? `${h.EPOCH}:` : ''}${h.VERSION}-${h.RELEASE || ''}`.replace(/-$/, '');
        const source = (h.SOURCERPM || '').replace(/-[^-]+-[^-]+\.src\.rpm$/, '') || h.NAME;
        out.push({ type: 'rpm', name: h.NAME, version: evr, arch: h.ARCH || '', source });
      }
      return out;
    } finally { db.close(); }
  } finally { fsm.rmSync(p, { force: true }); }
}

function packagesFromFiles(files) {
  const os = parseOsRelease(files.get('etc/os-release') || files.get('usr/lib/os-release'));
  const pkgs = [];
  const notes = [];
  if (files.has('lib/apk/db/installed')) pkgs.push(...apkPackages(files.get('lib/apk/db/installed')));
  if (files.has('var/lib/dpkg/status')) pkgs.push(...dpkgPackages(files.get('var/lib/dpkg/status')));
  for (const [p, b] of files) if (p.startsWith('var/lib/dpkg/status.d/')) pkgs.push(...dpkgPackages(b));
  const seen = new Set();
  for (const [p, b] of files) {
    let pkg = null;
    if (p.endsWith('/package.json') || p === 'package.json') {
      try { const j = JSON.parse(b.toString('utf8')); if (j.name && j.version) pkg = { type: 'npm', name: j.name, version: String(j.version), path: p }; } catch (_) {}
    } else if (p.endsWith('/METADATA')) {
      const f = paragraphs(b.toString('utf8').split(/\n\n/)[0])[0] || {};
      if (f.Name && f.Version) pkg = { type: 'pypi', name: f.Name, version: f.Version, path: p };
    }
    if (pkg && !seen.has(`${pkg.type}/${pkg.name}@${pkg.version}`)) { seen.add(`${pkg.type}/${pkg.name}@${pkg.version}`); pkgs.push(pkg); }
  }
  const rpmdb = files.get('var/lib/rpm/rpmdb.sqlite') || files.get('usr/lib/sysimage/rpm/rpmdb.sqlite');
  if (rpmdb) {
    try { pkgs.push(...rpmPackages(rpmdb)); }
    catch (err) { notes.push(`the RPM database could not be read (${err.message})`); }
  } else if (files.has('var/lib/rpm/Packages')) {
    notes.push('this image keeps its RPM packages in the older Berkeley DB format (RHEL/CentOS 7 and 8), which is not read; only its language packages were checked');
  }
  return { os, packages: pkgs, notes };
}

/* ── OSV ─────────────────────────────────────────────────────────────── */

// The OSV ecosystem of an OS package, or null when OSV does not cover the distribution.
function osEcosystem(os) {
  const id = (os.ID || '').toLowerCase();
  const v = os.VERSION_ID || '';
  if (id === 'alpine' && v) return `Alpine:v${v.split('.').slice(0, 2).join('.')}`;
  if (id === 'debian' && v) return `Debian:${v.split('.')[0]}`;
  if (id === 'ubuntu' && v) return /LTS/.test(os.VERSION || '') ? `Ubuntu:${v}:LTS` : `Ubuntu:${v}`;
  if (id === 'almalinux' && v) return `AlmaLinux:${v.split('.')[0]}`;
  if (id === 'rocky' && v) return `Rocky Linux:${v.split('.')[0]}`;
  if ((id === 'opensuse-leap' || id === 'opensuse') && v) return `openSUSE:Leap ${v}`;
  return null;
}

function osvQuery(pkg, os) {
  if (pkg.type === 'npm') return { package: { name: pkg.name, ecosystem: 'npm' }, version: pkg.version };
  if (pkg.type === 'pypi') return { package: { name: pkg.name, ecosystem: 'PyPI' }, version: pkg.version };
  const eco = osEcosystem(os);
  if (!eco) return null;
  // Debian and Alpine advisories are filed against source packages, the RPM distributions' against binary ones
  if (pkg.type === 'rpm') return { package: { name: pkg.name, ecosystem: eco }, version: pkg.version };
  return { package: { name: pkg.source || pkg.name, ecosystem: eco }, version: pkg.type === 'deb' ? (pkg.sourceVersion || pkg.version) : pkg.version };
}

const vulnCache = new Map();   // id → { at, data }

async function osvFetch(path, body) {
  const base = (process.env.SYNZ_OSV_URL || process.env.TNC_OSV_URL || 'https://api.osv.dev').replace(/\/+$/, '');
  const res = await fetch(`${base}${path}`, body
    ? { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }
    : {});
  if (!res.ok) throw Object.assign(new Error(`OSV ${path.split('?')[0]}: HTTP ${res.status}`), { statusCode: 502 });
  return res.json();
}

async function vulnDetails(id) {
  const hit = vulnCache.get(id);
  if (hit && Date.now() - hit.at < 6 * 3600e3) return hit.data;
  const data = await osvFetch(`/v1/vulns/${encodeURIComponent(id)}`);
  vulnCache.set(id, { at: Date.now(), data });
  return data;
}

/* CVSS v3.x base score from a vector string (the FIRST specification). */
function cvss3(vector) {
  const m = {};
  for (const part of String(vector).split('/')) { const [k, v] = part.split(':'); m[k] = v; }
  if (!/^CVSS:3/.test(vector) || !m.AV) return null;
  const AV = { N: 0.85, A: 0.62, L: 0.55, P: 0.2 }[m.AV];
  const AC = { L: 0.77, H: 0.44 }[m.AC];
  const UI = { N: 0.85, R: 0.62 }[m.UI];
  const changed = m.S === 'C';
  const PR = { N: 0.85, L: changed ? 0.68 : 0.62, H: changed ? 0.5 : 0.27 }[m.PR];
  const cia = x => ({ H: 0.56, L: 0.22, N: 0 }[x]);
  if ([AV, AC, UI, PR, cia(m.C), cia(m.I), cia(m.A)].some(x => x === undefined)) return null;
  const iss = 1 - (1 - cia(m.C)) * (1 - cia(m.I)) * (1 - cia(m.A));
  const impact = changed ? 7.52 * (iss - 0.029) - 3.25 * Math.pow(iss - 0.02, 15) : 6.42 * iss;
  const expl = 8.22 * AV * AC * PR * UI;
  if (impact <= 0) return 0;
  const roundUp = x => { const i = Math.round(x * 100000); return i % 10000 === 0 ? i / 100000 : (Math.floor(i / 10000) + 1) / 10; };
  return roundUp(Math.min(changed ? 1.08 * (impact + expl) : impact + expl, 10));
}

function scoreSeverity(score) {
  if (score === null || score === undefined) return 'UNKNOWN';
  if (score >= 9) return 'CRITICAL';
  if (score >= 7) return 'HIGH';
  if (score >= 4) return 'MEDIUM';
  if (score > 0) return 'LOW';
  return 'UNKNOWN';
}

function severityOf(v, eco) {
  const named = s => {
    const x = String(s || '').toUpperCase();
    if (x === 'MODERATE') return 'MEDIUM';
    if (x === 'IMPORTANT') return 'HIGH';
    if (x === 'NEGLIGIBLE' || x === 'UNIMPORTANT') return 'LOW';
    return SEVERITIES.includes(x) ? x : null;
  };
  const own = (v.affected || []).find(a => a.package?.ecosystem?.split(':')[0] === eco?.split(':')[0]);
  const fromEco = named(own?.ecosystem_specific?.severity) || named(own?.database_specific?.severity);
  if (fromEco) return fromEco;
  const fromDb = named(v.database_specific?.severity);
  if (fromDb) return fromDb;
  for (const s of v.severity || []) {
    if (/CVSS_V3/.test(s.type)) { const n = cvss3(s.score); if (n !== null) return scoreSeverity(n); }
  }
  return 'UNKNOWN';
}

// The release that fixes it, preferring one on the installed version's major line (4.17.20 → 4.17.21, not 5.x).
function fixedVersion(v, name, eco, installed = '') {
  const fixes = [];
  for (const a of v.affected || []) {
    if (a.package?.name !== name || (eco && a.package?.ecosystem !== eco)) continue;
    for (const r of a.ranges || []) for (const e of r.events || []) if (e.fixed) fixes.push(e.fixed);
  }
  const major = x => String(x).replace(/^\d+:/, '').split(/[.\-+~]/)[0];
  return fixes.find(f => major(f) === major(installed)) || fixes[0] || '';
}

async function findVulnerabilities(packages, os) {
  const queries = [];
  const owners = [];
  for (const p of packages) {
    const q = osvQuery(p, os);
    if (!q) continue;
    queries.push(q);
    owners.push(p);
  }
  const hits = [];
  for (let i = 0; i < queries.length; i += 1000) {
    const r = await osvFetch('/v1/querybatch', { queries: queries.slice(i, i + 1000) });
    (r.results || []).forEach((res, j) => { for (const v of res.vulns || []) hits.push({ pkg: owners[i + j], query: queries[i + j], id: v.id }); });
  }
  const ids = [...new Set(hits.map(h => h.id))];
  const details = new Map();
  for (let i = 0; i < ids.length; i += 8) {
    const batch = ids.slice(i, i + 8);
    const got = await Promise.all(batch.map(id => vulnDetails(id).catch(() => ({ id }))));
    batch.forEach((id, k) => details.set(id, got[k]));
  }
  const seen = new Set();
  const out = [];
  for (const h of hits) {
    const key = `${h.id} ${h.pkg.type} ${h.pkg.name} ${h.pkg.version}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const v = details.get(h.id) || { id: h.id };
    const eco = h.query.package.ecosystem;
    out.push({
      id: h.id,
      aliases: [...new Set([...(v.aliases || []), ...(v.upstream || [])].filter(a => /^CVE-/.test(a)))],
      package: h.pkg.name, version: h.pkg.version, type: h.pkg.type, ...(h.pkg.path ? { path: h.pkg.path } : {}),
      fixed: fixedVersion(v, h.query.package.name, eco, h.query.version),
      severity: severityOf(v, eco),
      summary: (v.summary || v.details || '').split('\n')[0].slice(0, 200),
    });
  }
  out.sort((a, b) => SEVERITIES.indexOf(b.severity) - SEVERITIES.indexOf(a.severity) || a.package.localeCompare(b.package));
  return out;
}

/* ── SBOM ────────────────────────────────────────────────────────────── */

function purl(p, os) {
  const distro = os.ID ? `?distro=${encodeURIComponent(`${os.ID}-${os.VERSION_ID || ''}`)}` : '';
  const ver = encodeURIComponent(p.version);
  if (p.type === 'npm') {
    const [scope, name] = p.name.startsWith('@') ? p.name.split('/') : [null, p.name];
    return `pkg:npm/${scope ? `${encodeURIComponent(scope)}/` : ''}${encodeURIComponent(name)}@${ver}`;
  }
  if (p.type === 'pypi') return `pkg:pypi/${encodeURIComponent(p.name.toLowerCase().replace(/[-_.]+/g, '-'))}@${ver}`;
  const ns = p.type === 'apk' ? 'alpine' : (os.ID || (p.type === 'rpm' ? 'redhat' : 'debian'));
  const arch = p.arch ? `${distro ? '&' : '?'}arch=${encodeURIComponent(p.arch)}` : '';
  return `pkg:${p.type}/${ns}/${encodeURIComponent(p.name)}@${ver}${distro}${arch}`;
}

function sbom(format, imageName, report) {
  const { DOCK_VERSION } = require('../version');
  const now = new Date().toISOString();
  if (format === 'spdx') {
    const id = s => `SPDXRef-${s.replace(/[^A-Za-z0-9.-]/g, '-')}`;
    return {
      spdxVersion: 'SPDX-2.3', dataLicense: 'CC0-1.0', SPDXID: 'SPDXRef-DOCUMENT', name: imageName,
      documentNamespace: `https://synz.dev/spdx/${encodeURIComponent(imageName)}-${Date.now()}`,
      creationInfo: { created: now, creators: [`Tool: synz-${DOCK_VERSION}`] },
      packages: report.packages.map((p, i) => ({
        name: p.name, SPDXID: id(`${p.type}-${p.name}-${i}`), versionInfo: p.version, downloadLocation: 'NOASSERTION',
        filesAnalyzed: false, externalRefs: [{ referenceCategory: 'PACKAGE-MANAGER', referenceType: 'purl', referenceLocator: purl(p, report.os) }],
      })),
    };
  }
  if (format !== 'cyclonedx') throw Object.assign(new Error('SBOM format must be cyclonedx or spdx'), { statusCode: 400 });
  return {
    bomFormat: 'CycloneDX', specVersion: '1.5', version: 1,
    metadata: { timestamp: now, tools: [{ vendor: 'SYNZ', name: 'synz', version: DOCK_VERSION }], component: { type: 'container', name: imageName } },
    components: [
      ...(report.os.ID ? [{ type: 'operating-system', name: report.os.ID, version: report.os.VERSION_ID || '' }] : []),
      ...report.packages.map(p => ({ type: 'library', name: p.name, version: p.version, purl: purl(p, report.os) })),
    ],
  };
}

/* ── the scan ────────────────────────────────────────────────────────── */

async function scanImage(engine, refStr, { offline = false } = {}) {
  const image = engine.requireImage(refStr);
  const files = await readImageFiles(engine.paths.blobs, image);
  const { os, packages, notes } = packagesFromFiles(files);
  const report = {
    image: refStr, id: image.id,
    os: { ID: os.ID || '', VERSION_ID: os.VERSION_ID || '', PRETTY_NAME: os.PRETTY_NAME || '' },
    packages, vulnerabilities: [], notes,
    counts: Object.fromEntries(SEVERITIES.map(s => [s, 0])),
    scanned: !offline,
  };
  if (packages.some(p => ['apk', 'deb', 'rpm'].includes(p.type)) && !osEcosystem(os)) notes.push(`OSV has no advisories for ${os.PRETTY_NAME || os.ID || 'this distribution'}; its OS packages were not checked`);
  if (!offline) {
    report.vulnerabilities = await findVulnerabilities(packages, os);
    for (const v of report.vulnerabilities) report.counts[v.severity]++;
  }
  return report;
}

module.exports = {
  scanImage, sbom, purl, packagesFromFiles, rpmHeader, rpmPackages, applyLayer, apkPackages, dpkgPackages, parseOsRelease, osEcosystem,
  cvss3, severityOf, findVulnerabilities, SEVERITIES,
};
