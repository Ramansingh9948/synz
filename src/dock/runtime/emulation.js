/*
  src/dock/runtime/emulation.js — Running images built for another CPU.

  linux/amd64 images on Apple Silicon run through Rosetta 2: tnc-vz shares
  the Rosetta runtime with the MicroVM (virtiofs tag "rosetta"), and this
  module mounts it and registers it with binfmt_misc ("F": the kernel opens
  the interpreter once, so it works inside every container's mount namespace).
  On native Linux, a binfmt handler the machine already has (qemu-user-static)
  is used; dock does not install one.
*/

'use strict';

function httpError(status, message) {
  const err = new Error(message);
  err.statusCode = status;
  return err;
}

const GO_ARCH = { x64: 'amd64', arm64: 'arm64' };

// "linux/amd64", "amd64", "linux/arm64/v8" → { os, arch, variant }
function parsePlatform(p) {
  if (!p) return null;
  const parts = String(p).toLowerCase().split('/');
  const [os, arch, variant] = parts.length === 1 ? ['linux', parts[0]] : parts;
  const norm = { x86_64: 'amd64', x86: '386', aarch64: 'arm64', armhf: 'arm' }[arch] || arch;
  if (os !== 'linux') throw httpError(400, `"${p}": only linux images are supported`);
  if (!norm) throw httpError(400, `invalid platform "${p}" (example: linux/amd64)`);
  return { os, arch: norm, variant };
}

const platformString = ({ os = 'linux', arch, variant }) => [os, arch, variant].filter(Boolean).join('/');

// Rosetta registration: magic and mask match x86-64 ELF executables.
const ROSETTA_RULE = ':rosetta:M::\\x7fELF\\x02\\x01\\x01\\x00\\x00\\x00\\x00\\x00\\x00\\x00\\x00\\x00\\x02\\x00\\x3e\\x00'
  + ':\\xff\\xff\\xff\\xff\\xff\\xfe\\xfe\\x00\\xff\\xff\\xff\\xff\\xff\\xff\\xff\\xff\\xfe\\xff\\xff\\xff:/run/tnc-rosetta/rosetta:CF';

// $1 rule. Exit 0 when registered, 3 when the MicroVM has no Rosetta share.
const ROSETTA = `
set -e
bf=/proc/sys/fs/binfmt_misc
[ -e "$bf/register" ] || mount -t binfmt_misc binfmt_misc "$bf" 2>/dev/null || { echo "binfmt_misc is not available in this MicroVM" >&2; exit 4; }
[ -e "$bf/rosetta" ] && exit 0
mkdir -p /run/tnc-rosetta
mountpoint -q /run/tnc-rosetta || mount -t virtiofs rosetta /run/tnc-rosetta 2>/dev/null || exit 3
printf '%s' "$1" > "$bf/register"
`;

// QEMU handler names per architecture on a native Linux host.
const QEMU = { amd64: 'x86_64', arm64: 'aarch64', arm: 'arm', '386': 'i386', ppc64le: 'ppc64le', s390x: 's390x', riscv64: 'riscv64' };

class Emulation {
  constructor(engine) {
    this.engine = engine;
    this.ready = new Set();
  }

  hostArch() {
    return GO_ARCH[process.arch] || process.arch;
  }

  // Makes sure binaries for arch can run on the Linux side; throws a clear error otherwise.
  async ensure(arch) {
    if (!arch || arch === this.hostArch() || this.ready.has(arch)) return;
    const host = this.engine.host;
    if (host.kind === 'vm') {
      if (arch !== 'amd64' || this.hostArch() !== 'arm64') {
        throw httpError(400, `linux/${arch} images cannot run on this Mac (${this.hostArch()}); only linux/amd64 on Apple Silicon runs through Rosetta 2`);
      }
      const r = await host.run(['/bin/sh', '-c', ROSETTA, 'dock', ROSETTA_RULE]);
      if (r.code === 3) {
        throw httpError(400, 'linux/amd64 images need Rosetta 2. Install it with: softwareupdate --install-rosetta --agree-to-license, then: synz dock stop && synz dock start');
      }
      if (r.code !== 0) throw httpError(500, `cannot enable Rosetta 2 for linux/amd64: ${(r.stderr || r.stdout).trim() || `exit ${r.code}`}. Update the runtime: synz dock setup`);
    } else {
      const name = QEMU[arch] || arch;
      const r = await host.run(['/bin/sh', '-c', 'ls /proc/sys/fs/binfmt_misc/ 2>/dev/null']);
      const handlers = r.stdout.split(/\s+/);
      if (!handlers.some(h => h === `qemu-${name}` || (arch === 'amd64' && h === 'rosetta'))) {
        throw httpError(400, `linux/${arch} images need a binfmt handler for ${name} on this machine; install qemu-user-static (binfmt) first`);
      }
    }
    // the MicroVM forgets the registration when it sleeps; checking again is one cheap round trip
    if (host.kind !== 'vm') this.ready.add(arch);
  }
}

module.exports = { Emulation, parsePlatform, platformString };
