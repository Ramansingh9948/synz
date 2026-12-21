/*
  src/dock/setup/index.js — installs the dock runtime for this machine.

    macOS (Apple Silicon or Intel)  MicroVM kernel + initramfs, universal tnc-vz
    Windows (x64 or ARM64)          WSL2 distro "tnc-dock" (crun, iproute2, iptables, tnc-shim)
    Linux (x86_64 or aarch64)       tnc-shim + crun next to the daemon (runs natively as root)

  Artifacts come from a bundle directory (--from, e.g. a local build of
  native/bundle/build.sh) or the release URL, and every file is checked
  against the bundle manifest's sha256 before it is installed.
*/

'use strict';

const fs     = require('fs');
const os     = require('os');
const path   = require('path');
const crypto = require('crypto');
const { spawnSync } = require('child_process');

const SYNZ_DIR = process.env.SYNZ_HOME || path.join(os.homedir(), '.synz');
const BUNDLE_VERSION = '0.2.6';
// Compatible runtime bundle CDN until synz.dev hosts dedicated release artifacts.
const DEFAULT_BASE_URL = process.env.SYNZ_BUNDLE_URL || process.env.TNC_DOCK_BUNDLE_URL
  || `https://thinkncollab.com/downloads/dock/${BUNDLE_VERSION}`;
const WSL_DISTRO = 'tnc-dock';

const linuxArch = (arch = process.arch) => ({ arm64: 'aarch64', x64: 'x86_64' }[arch]);

function setupError(message) {
  const err = new Error(message);
  err.setup = true;
  return err;
}

function sha256File(file) {
  const h = crypto.createHash('sha256');
  const fd = fs.openSync(file, 'r');
  const buf = Buffer.alloc(1 << 20);
  let n;
  while ((n = fs.readSync(fd, buf, 0, buf.length, null)) > 0) h.update(buf.subarray(0, n));
  fs.closeSync(fd);
  return h.digest('hex');
}

// Files older bundles lack; setup installs without them (only cp needs the static busybox; the menu-bar app is extra).
const OPTIONAL_FILES = /^tnc-busybox-linux-|^tnc-tray-/;

// Which bundle files this platform needs.
function wantedFiles(platform = process.platform, arch = process.arch) {
  const a = linuxArch(arch);
  if (!a) throw setupError(`unsupported CPU architecture ${arch}`);
  if (platform === 'darwin') return [`tnc-dock-vm-${a}.tar.gz`, 'tnc-vz-darwin-universal', 'tnc-tray-darwin-universal.tar.gz'];
  if (platform === 'win32') return [`tnc-dock-wsl-${a}.tar.gz`];
  if (platform === 'linux') return [`tnc-shim-linux-${a}`, `crun-linux-${a}`, `tnc-busybox-linux-${a}`];
  throw setupError(`unsupported platform ${platform}`);
}

async function download(url, dest) {
  const res = await fetch(url, { redirect: 'follow' });
  if (!res.ok) throw setupError(`download failed: ${url} (HTTP ${res.status})`);
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  fs.writeFileSync(`${dest}.part`, Buffer.from(await res.arrayBuffer()));
  fs.renameSync(`${dest}.part`, dest);
}

// Returns { manifest, files: { name: localPath } } with every file verified.
async function fetchBundle({ from, baseUrl = DEFAULT_BASE_URL, log }) {
  let manifest;
  let dir;
  if (from) {
    dir = path.resolve(from);
    manifest = JSON.parse(fs.readFileSync(path.join(dir, 'manifest.json'), 'utf8'));
  } else {
    let res = await fetch(`${baseUrl}/manifest.json`, { redirect: 'follow' });
    if (!res.ok) {
      // Fallback: if the specific bundle version 404s, try the latest published manifest on the site
      const fallbackUrl = 'https://thinkncollab.com/downloads/dock';
      const fallbackRes = await fetch(`${fallbackUrl}/manifest.json`, { redirect: 'follow' });
      if (fallbackRes.ok) {
        manifest = await fallbackRes.json();
        baseUrl = `${fallbackUrl}/${manifest.version}`;
        res = fallbackRes;
      }
    }
    if (!res.ok) throw setupError(`cannot fetch bundle manifest from ${baseUrl} (HTTP ${res.status})`);
    if (!manifest) manifest = await res.json();
    dir = path.join(SYNZ_DIR, 'cache', 'bundles', manifest.version);
  }
  const files = {};
  for (const name of wantedFiles()) {
    const meta = manifest.files[name];
    if (!meta && OPTIONAL_FILES.test(name)) { log(`bundle ${manifest.version} has no ${name}; ${/tray/.test(name) ? 'the menu-bar app' : 'cp'} needs a newer bundle`); continue; }
    if (!meta) throw setupError(`bundle ${manifest.version} has no ${name}`);
    const local = path.join(dir, name);
    if (!from && (!fs.existsSync(local) || sha256File(local) !== meta.sha256)) {
      log(`downloading ${name} (${(meta.size / 1024 / 1024).toFixed(1)} MB)`);
      await download(`${baseUrl}/${name}`, local);
    }
    if (!fs.existsSync(local)) throw setupError(`missing ${local}`);
    if (sha256File(local) !== meta.sha256) throw setupError(`sha256 mismatch for ${name}; refusing to install`);
    files[name] = local;
  }
  return { manifest, files };
}

function run(cmd, args, opts = {}) {
  const r = spawnSync(cmd, args, { encoding: 'utf8', ...opts });
  return { code: r.status, out: `${r.stdout || ''}${r.stderr || ''}`.replace(/\0/g, '') };
}

function installDarwin(files, log) {
  const a = linuxArch();
  // Prebuilt tnc-vz reads ~/.tnc/kernel/{vmlinuz,initramfs.img}.
  const vmDir = path.join(os.homedir(), '.tnc');
  const kernelDir = path.join(vmDir, 'kernel');
  const vmBinDir = path.join(vmDir, 'bin');
  const appBinDir = path.join(SYNZ_DIR, 'bin');
  fs.mkdirSync(kernelDir, { recursive: true });
  fs.mkdirSync(vmBinDir, { recursive: true });
  fs.mkdirSync(appBinDir, { recursive: true });
  run(path.join(vmBinDir, 'tnc-vz'), ['stop']);               // the new image is used on next boot
  for (const f of ['vmlinuz', 'initramfs.img']) {
    const cur = path.join(kernelDir, f);
    if (fs.existsSync(cur) && !fs.existsSync(`${cur}.pre-bundle`)) fs.copyFileSync(cur, `${cur}.pre-bundle`);
  }
  const x = run('tar', ['-xzf', files[`tnc-dock-vm-${a}.tar.gz`], '-C', kernelDir]);
  if (x.code !== 0) throw setupError(`cannot unpack VM image: ${x.out}`);
  const vz = path.join(vmBinDir, 'tnc-vz');
  if (fs.existsSync(vz) && !fs.existsSync(`${vz}.pre-bundle`)) fs.copyFileSync(vz, `${vz}.pre-bundle`);
  fs.copyFileSync(files['tnc-vz-darwin-universal'], `${vz}.new`);
  fs.chmodSync(`${vz}.new`, 0o755);
  fs.renameSync(`${vz}.new`, vz);
  log(`MicroVM image (${a}) and tnc-vz installed`);
  const tray = files['tnc-tray-darwin-universal.tar.gz'];
  if (tray) {
    fs.rmSync(path.join(appBinDir, 'SYNZ.app'), { recursive: true, force: true });
    fs.rmSync(path.join(appBinDir, 'Thinknsh.app'), { recursive: true, force: true });
    const t = run('tar', ['-xzf', tray, '-C', appBinDir]);
    if (t.code !== 0) throw setupError(`cannot unpack the menu-bar app: ${t.out}`);
    log('menu-bar app unpacked (install it: synz app install)');
  }
}

function wslDistros() {
  // wsl.exe prints UTF-16; spawnSync with utf8 leaves NULs, which run() strips
  const r = run('wsl.exe', ['--list', '--quiet']);
  return r.code === 0 ? r.out.split(/\r?\n/).map(s => s.trim()).filter(Boolean) : null;
}

function sanitizeWslTar(tarPath) {
  // If tarball was built on macOS, it may contain Apple extended attributes
  // (e.g. com.apple.provenance) which cause bsdtar inside wsl --import to fail
  // with "Cannot restore extended attributes: Operation not supported".
  // Strip any PAX extended header blocks (typeflag 'x' and 'g').
  const zlib = require('zlib');
  let raw;
  try {
    raw = zlib.gunzipSync(fs.readFileSync(tarPath));
  } catch (_) {
    return { path: tarPath, cleanup: () => {} };
  }
  let pos = 0;
  const chunks = [];
  let hasPax = false;
  while (pos < raw.length) {
    const block = raw.subarray(pos, pos + 512);
    if (block.length < 512 || block.every(b => b === 0)) {
      chunks.push(raw.subarray(pos));
      break;
    }
    const sizeStr = block.subarray(124, 136).toString('latin1').replace(/\0.*$/, '').trim();
    const size = parseInt(sizeStr, 8) || 0;
    const typeflag = String.fromCharCode(block[156]);
    const total = 512 + Math.ceil(size / 512) * 512;
    if (typeflag === 'x' || typeflag === 'g') {
      hasPax = true;
    } else {
      chunks.push(raw.subarray(pos, pos + total));
    }
    pos += total;
  }
  if (!hasPax) return { path: tarPath, cleanup: () => {} };
  const tmpTar = path.join(os.tmpdir(), `tnc-dock-wsl-clean-${Date.now()}.tar.gz`);
  fs.writeFileSync(tmpTar, zlib.gzipSync(Buffer.concat(chunks)));
  return {
    path: tmpTar,
    cleanup: () => { try { fs.unlinkSync(tmpTar); } catch (_) {} },
  };
}

/*
  What to do when WSL2 is missing, step by step (it needs an administrator and
  a restart, which no installer can do silently). wslStatus: the output of
  wsl --status, which tells a switched-off virtualization apart from no WSL.
*/
function wslMissingMessage(wslStatus = '') {
  // virtualization off in the firmware (a missing Windows feature is what wsl --install turns on itself)
  const noVirtualization = /BIOS|UEFI|virtuali[sz]ation (is )?(not enabled|disabled)|enable virtuali[sz]ation/i.test(wslStatus);
  return [
    'Linux containers on Windows run in WSL2, and WSL2 is not ready on this PC yet.',
    '',
    'Set it up once (about 5 minutes):',
    '  1. Open PowerShell as administrator: Start, type "PowerShell", right-click it, "Run as administrator"',
    '  2. Run:   wsl --install --no-distribution',
    '  3. Restart Windows',
    '  4. Run:   synz setup',
    ...(noVirtualization ? ['',
      'This PC also has virtualization switched off. Turn it on in the BIOS/UEFI settings',
      '(often called "Intel VT-x", "AMD-V" or "SVM"), then do the steps above.'] : []),
    '',
    'Needs Windows 10 version 2004 or newer, or Windows 11.',
  ].join('\n');
}

function installWindows(files, log, { force = false } = {}) {
  const a = linuxArch();
  const status = run('wsl.exe', ['--status']);
  if (status.code !== 0) throw setupError(wslMissingMessage(status.out));
  const distros = wslDistros() || [];
  const tar = files[`tnc-dock-wsl-${a}.tar.gz`];
  const { path: cleanTar, cleanup } = sanitizeWslTar(tar);
  try {
    if (distros.includes(WSL_DISTRO) && !force) {
      // upgrade in place: keep image layers and volumes, refresh dock's binaries and config
      const r = run('wsl.exe', ['-d', WSL_DISTRO, '-u', 'root', '--', 'tar', '-xzf', '-', '-C', '/',
        './usr/bin/tnc-shim', './usr/bin/crun', './usr/local/bin/tnc-wsl-init', './etc/wsl.conf', './bin/busybox.static'], { input: fs.readFileSync(cleanTar) });
      if (r.code !== 0) throw setupError(`cannot upgrade WSL distro: ${r.out}`);
      run('wsl.exe', ['--terminate', WSL_DISTRO]);
      log(`WSL distro ${WSL_DISTRO} upgraded in place (layers and volumes kept)`);
      return;
    }
    if (distros.includes(WSL_DISTRO)) run('wsl.exe', ['--unregister', WSL_DISTRO]);
    const dir = path.join(SYNZ_DIR, 'wsl', WSL_DISTRO);
    fs.mkdirSync(dir, { recursive: true });
    const r = run('wsl.exe', ['--import', WSL_DISTRO, dir, cleanTar, '--version', '2']);
    if (r.code !== 0) throw setupError(`wsl --import failed: ${r.out.trim()}`);
    log(`WSL2 distro ${WSL_DISTRO} created in ${dir}`);
  } finally {
    cleanup();
  }
}

function installLinux(files, log) {
  const a = linuxArch();
  const binDir = path.join(SYNZ_DIR, 'bin');
  fs.mkdirSync(binDir, { recursive: true });
  for (const name of [`tnc-shim-linux-${a}`, `crun-linux-${a}`, `tnc-busybox-linux-${a}`]) {
    const target = name;
    if (!files[name]) continue;
    fs.copyFileSync(files[name], path.join(binDir, `${target}.new`));
    fs.chmodSync(path.join(binDir, `${target}.new`), 0o755);
    fs.renameSync(path.join(binDir, `${target}.new`), path.join(binDir, target));
  }
  log(`tnc-shim, crun and busybox installed in ${binDir}`);
  if (process.getuid?.() !== 0) {
    const problems = require('../linux/host').rootlessProblems();
    log(problems.length ? `rootless mode needs:\n    - ${problems.join('\n    - ')}` : 'rootless mode is ready (dock runs as you, no sudo)');
  }
}

/*
  BuildKit (buildx and BuildKit-mode builds) is fetched now so the first such
  build works offline. Optional: a failure only warns, and the daemon fetches
  it on first use instead. TNC_DOCK_BUILDKIT=0 skips it.
*/
async function prefetchBuildKit(log) {
  if ((process.env.SYNZ_BUILDKIT || process.env.SYNZ_DOCK_BUILDKIT || process.env.TNC_DOCK_BUILDKIT) === '0') return;
  const { installBuildKit, buildKitDir, buildKitInstalled, VERSION } = require('../build/buildkit');
  const arch = { arm64: 'arm64', x64: 'amd64' }[process.arch];
  if (!arch) return;
  const dir = buildKitDir(process.env.SYNZ_ENGINE_HOME || process.env.SYNZ_DOCK_HOME || process.env.TNC_DOCK_HOME || path.join(SYNZ_DIR, 'engine'), arch);
  if (buildKitInstalled(dir)) return log(`BuildKit ${VERSION} already installed`);
  try {
    log(`downloading BuildKit ${VERSION} (linux/${arch})`);
    await installBuildKit(dir, arch);
    log(`BuildKit ${VERSION} installed in ${dir}`);
  } catch (err) {
    log(`warning: ${err.message}; it will be downloaded on the first BuildKit build`);
  }
}

async function setup({ from, baseUrl, force = false, log = () => {} } = {}) {
  const { manifest, files } = await fetchBundle({ from, baseUrl, log });
  if (process.platform === 'darwin') installDarwin(files, log);
  else if (process.platform === 'win32') installWindows(files, log, { force });
  else installLinux(files, log);
  await prefetchBuildKit(log);
  fs.mkdirSync(path.join(SYNZ_DIR, 'engine'), { recursive: true });
  fs.writeFileSync(path.join(SYNZ_DIR, 'engine', 'runtime.json'), JSON.stringify({
    version: manifest.version, platform: process.platform, arch: process.arch, installedAt: new Date().toISOString(),
  }, null, 2));
  return manifest.version;
}

module.exports = { wslMissingMessage, setup, prefetchBuildKit, wantedFiles, fetchBundle, linuxArch, WSL_DISTRO, sha256File, BUNDLE_VERSION, sanitizeWslTar };
