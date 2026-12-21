/**
 * tests/dock-windows.test.js — Windows (WSL2) backend logic, runnable anywhere:
 * a fake wsl.exe (tests/fixtures/fake-wsl.js) stands in for WSL. Real WSL2 is
 * covered by `synz dock selftest` on a Windows machine.
 */
const { describe, it } = require('node:test');
const assert = require('node:assert');
const path = require('path');
const { WslLinuxHost, windowsToWsl } = require('../src/dock/linux/host');
const { splitBind } = require('../src/dock/runtime/volumes');
const { wantedFiles, sanitizeWslTar } = require('../src/dock/setup');
const { dockPaths } = require('../src/dock/paths');
const fs = require('fs');
const zlib = require('zlib');
const os = require('os');

const FAKE = [process.execPath, path.join(__dirname, 'fixtures', 'fake-wsl.js')];
const host = (env = {}) => {
  Object.assign(process.env, env);
  return new WslLinuxHost({ wsl: FAKE });
};

describe('dock on Windows (WSL2 backend)', () => {
  it('maps Windows drive paths into the distro and rejects UNC paths', () => {
    assert.strictEqual(windowsToWsl('C:\\Users\\me\\proj'), '/mnt/c/Users/me/proj');
    assert.strictEqual(windowsToWsl('d:/data'), '/mnt/d/data');
    assert.throws(() => windowsToWsl('\\\\server\\share\\x'), /not a local Windows drive path/);
  });

  it('parses Windows bind mounts without splitting on the drive colon', () => {
    assert.deepStrictEqual(splitBind('C:\\proj\\app:/app'), ['C:\\proj\\app', '/app', '']);
    assert.deepStrictEqual(splitBind('C:/proj:/app:ro'), ['C:/proj', '/app', 'ro']);
    assert.deepStrictEqual(splitBind('data:/var/lib/x'), ['data', '/var/lib/x']);
  });

  // the fake runs argv on this machine, so it needs a POSIX shell (not on plain Windows)
  it('runs commands through wsl.exe --exec with exit codes, stdin and env', { skip: process.platform === 'win32' && 'needs sh' }, async () => {
    const h = host();
    const r = await h.run(['sh', '-c', 'echo out; echo err >&2; exit 3']);
    assert.deepStrictEqual([r.code, r.stdout, r.stderr], [3, 'out\n', 'err\n']);
    assert.strictEqual((await h.run(['cat'], { input: 'piped' })).stdout, 'piped');
    assert.strictEqual((await h.run(['sh', '-c', 'echo $ONLY'], { env: ['ONLY=yes', 'PATH=/usr/bin:/bin'] })).stdout, 'yes\n');
  });

  it('reads the UTF-16 distro list: ready() when present, clear errors when not', async () => {
    assert.strictEqual(await host({ FAKE_WSL_DISTROS: 'Ubuntu,tnc-dock', FAKE_WSL_RUNNING: 'tnc-dock' }).isUp(), true);
    await host({ FAKE_WSL_DISTROS: 'tnc-dock' }).ready();
    await assert.rejects(host({ FAKE_WSL_DISTROS: 'Ubuntu' }).ready(), /synz setup/);
    assert.strictEqual(await host({ FAKE_WSL_DISTROS: 'tnc-dock', FAKE_WSL_RUNNING: '' }).isUp(), false);
    process.env.FAKE_WSL_DISTROS = 'tnc-dock';
    process.env.FAKE_WSL_RUNNING = 'tnc-dock';
  });

  it('picks the right setup artifacts per platform and CPU', () => {
    assert.deepStrictEqual(wantedFiles('win32', 'x64'), ['tnc-dock-wsl-x86_64.tar.gz']);
    assert.deepStrictEqual(wantedFiles('win32', 'arm64'), ['tnc-dock-wsl-aarch64.tar.gz']);
    assert.deepStrictEqual(wantedFiles('darwin', 'x64'), ['tnc-dock-vm-x86_64.tar.gz', 'tnc-vz-darwin-universal', 'tnc-tray-darwin-universal.tar.gz']);
    assert.deepStrictEqual(wantedFiles('darwin', 'arm64'), ['tnc-dock-vm-aarch64.tar.gz', 'tnc-vz-darwin-universal', 'tnc-tray-darwin-universal.tar.gz']);
    assert.deepStrictEqual(wantedFiles('linux', 'x64'), ['tnc-shim-linux-x86_64', 'crun-linux-x86_64', 'tnc-busybox-linux-x86_64']);
  });

  it('sanitizes tarballs containing PAX headers / macOS xattrs', () => {
    const tmp = path.join(os.tmpdir(), `test-pax-${Date.now()}.tar.gz`);
    // Create a mock tar with a PAX extended header block (typeflag 'x') and a normal file block
    const paxHeader = Buffer.alloc(512);
    paxHeader.write('PaxHeaders.123/file', 0);
    paxHeader.write('0000040', 124); // 32 bytes
    paxHeader[156] = 'x'.charCodeAt(0);
    const paxData = Buffer.alloc(512);
    paxData.write('32 LIBARCHIVE.xattr.test=123\n');

    const fileHeader = Buffer.alloc(512);
    fileHeader.write('file.txt', 0);
    fileHeader.write('0000010', 124); // 8 bytes
    fileHeader[156] = '0'.charCodeAt(0);
    const fileData = Buffer.alloc(512);
    fileData.write('hello!!\n');

    const zeroBlock = Buffer.alloc(1024);
    const tarBuf = Buffer.concat([paxHeader, paxData, fileHeader, fileData, zeroBlock]);
    fs.writeFileSync(tmp, zlib.gzipSync(tarBuf));

    const { path: cleanPath, cleanup } = sanitizeWslTar(tmp);
    try {
      assert.notStrictEqual(cleanPath, tmp);
      const unzipped = zlib.gunzipSync(fs.readFileSync(cleanPath));
      // First 512 bytes must now be file.txt, not PaxHeaders
      assert.strictEqual(unzipped.subarray(0, 8).toString('latin1'), 'file.txt');
    } finally {
      cleanup();
      try { fs.unlinkSync(tmp); } catch (_) {}
    }
  });

  it('uses a named pipe for the engine socket on Windows', { skip: process.platform !== 'win32' && 'named pipes are Windows-only' }, () => {
    const p = dockPaths();
    assert.match(p.socket, /^\\\\\.\\pipe\\synz/);
  });
});

describe('WSL missing message', () => {
  const { wslMissingMessage } = require('../src/dock/setup');
  it('gives the steps, and the BIOS hint only when virtualization is off', () => {
    const plain = wslMissingMessage('');
    assert.match(plain, /Run as administrator/);
    assert.match(plain, /wsl --install --no-distribution/);
    assert.match(plain, /Restart Windows/);
    assert.match(plain, /synz setup/);
    assert.doesNotMatch(plain, /BIOS/);
    assert.doesNotMatch(wslMissingMessage('Please enable the Virtual Machine Platform Windows feature'), /BIOS/);
    assert.match(wslMissingMessage('Please enable virtualization in the BIOS.'), /VT-x/);
  });
});
