/*
  src/dock/runtime/seccomp.js — Default seccomp profile for containers.

  An allow-list: the ~360 syscalls ordinary programs use are allowed, every
  other one fails with EPERM. The list is the widely used default profile
  (seccomp-profile.json, Apache-2.0, see seccomp-profile.LICENSE), resolved
  for each container the way that profile is meant to be read:

    - rules for another CPU architecture are dropped
    - rules that need a capability apply only when the container has it
      (--cap-add SYS_ADMIN brings mount, clone with namespace flags …;
      --cap-add SYS_PTRACE brings ptrace …)
    - rules with excludes.caps apply only when the container lacks those caps

  What it keeps out by default: namespaces (unshare, setns, clone with
  namespace flags, clone3 → ENOSYS so libc uses clone), mounts, kernel
  modules and kexec, bpf, perf, keyctl, io_uring, AF_VSOCK and other unusual
  socket families, ptrace, clock changes, reboot.

  Disable with --security-opt seccomp=unconfined, or run --privileged.
*/

'use strict';

const os = require('os');
const PROFILE = require('./seccomp-profile.json');

// Node's CPU name → the profile's architecture name, and the seccomp architectures it covers.
const ARCH = {
  arm64: { name: 'arm64', seccomp: 'SCMP_ARCH_AARCH64' },
  x64:   { name: 'amd64', seccomp: 'SCMP_ARCH_X86_64' },
};

// The Linux kernel containers run on: the MicroVM's on macOS and Windows, this machine's on Linux.
const VM_KERNEL = '6.6';
function kernelVersion() {
  return process.platform === 'linux' ? os.release() : VM_KERNEL;
}

function atLeast(have, want) {
  const a = String(have).split(/[.-]/).map(Number), b = String(want).split(/[.-]/).map(Number);
  for (let i = 0; i < b.length; i++) {
    if ((a[i] || 0) !== b[i]) return (a[i] || 0) > b[i];
  }
  return true;
}

// Whether a profile rule applies to this container.
function applies(rule, arch, caps, kernel) {
  const inc = rule.includes || {};
  const exc = rule.excludes || {};
  if (inc.arches && !inc.arches.includes(arch)) return false;
  if (inc.caps && !inc.caps.every(c => caps.has(c))) return false;
  if (inc.minKernel && !atLeast(kernel, inc.minKernel)) return false;
  if (exc.arches && exc.arches.includes(arch)) return false;
  if (exc.caps && exc.caps.some(c => caps.has(c))) return false;
  return true;
}

/*
  The OCI seccomp section for a container with these capabilities.
  arch is Node's name for this machine's CPU (process.arch).
*/
function defaultSeccomp(arch = process.arch, caps = []) {
  const a = ARCH[arch];
  if (!a) return { defaultAction: 'SCMP_ACT_ALLOW', architectures: [], syscalls: [] };   // unknown CPU: no filter rather than a wrong one
  const held = new Set(caps);
  const map = (PROFILE.archMap || []).find(m => m.architecture === a.seccomp);
  const kernel = kernelVersion();
  const syscalls = PROFILE.syscalls
    .filter(r => applies(r, a.name, held, kernel))
    .map(r => {
      const out = { names: r.names, action: r.action };
      if (r.args && r.args.length) out.args = r.args.map(x => ({ index: x.index, value: x.value, ...(x.valueTwo ? { valueTwo: x.valueTwo } : {}), op: x.op }));
      if (r.errnoRet !== undefined) out.errnoRet = r.errnoRet;
      return out;
    });
  return {
    defaultAction: PROFILE.defaultAction,
    ...(PROFILE.defaultErrnoRet !== undefined ? { defaultErrnoRet: PROFILE.defaultErrnoRet } : {}),
    architectures: [a.seccomp, ...((map && map.subArchitectures) || [])],
    syscalls,
  };
}

module.exports = { defaultSeccomp };
