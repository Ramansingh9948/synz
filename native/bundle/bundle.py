#!/usr/bin/env python3
"""
native/bundle/bundle.py — helpers for build.sh (run with python3 -I).

  bundle.py kernel <vmlinuz-virt> <out>         arm64 EFI zboot → plain Image; x86 bzImage copied
  bundle.py apks <dest> <apk>...                extract Alpine packages into dest (no scripts run)
  bundle.py modules <modloop-root> <kver> <name>...
                                                print module files (relative) in load order
"""
import gzip
import os
import shutil
import struct
import sys
import tarfile


def kernel(src, out):
    raw = open(src, 'rb').read()
    if raw[4:8] == b'zimg':                      # arm64 EFI zboot: compressed Image inside a PE
        off, size = struct.unpack_from('<II', raw, 8)
        comp = raw[0x18:0x38].split(b'\0')[0].decode()
        if comp != 'gzip':
            sys.exit(f'unsupported zboot compression: {comp}')
        img = gzip.decompress(raw[off:off + size])
        if img[0x38:0x3c] != b'ARMd':
            sys.exit('zboot payload is not an arm64 Image')
        open(out, 'wb').write(img)
    else:
        shutil.copyfile(src, out)


def apks(dest, files):
    for path in files:
        # .apk = signature + control + data gzip streams; read as one tar stream
        with tarfile.open(path, 'r:gz', ignore_zeros=True) as t:
            members = [m for m in t.getmembers() if not m.name.startswith('.')]
            # a package file replaces a busybox applet symlink (e.g. /sbin/ip):
            # remove the link first instead of writing through it
            for m in members:
                target = os.path.join(dest, m.name)
                if not m.isdir() and os.path.islink(target):
                    os.unlink(target)
            t.extractall(dest, members=members, filter='tar')


def modules(root, kver, names):
    base = os.path.join(root, 'modules', kver)
    dep = {}
    for line in open(os.path.join(base, 'modules.dep')):
        k, _, v = line.strip().partition(':')
        dep[k] = v.split()
    builtin = set()
    bpath = os.path.join(base, 'modules.builtin')
    if os.path.exists(bpath):
        builtin = {os.path.basename(l.strip()).split('.ko')[0] for l in open(bpath)}
    by_name = {os.path.basename(k).split('.ko')[0].replace('-', '_'): k for k in dep}
    order, seen = [], set()

    def walk(k):
        if k in seen:
            return
        seen.add(k)
        for d in dep[k]:
            walk(d)
        order.append(k)

    for n in names:
        key = n.replace('-', '_')
        if key in builtin:
            continue
        if key not in by_name:
            sys.exit(f'module {n} not found in modloop and not built in')
        walk(by_name[key])
    print('\n'.join(order))


if __name__ == '__main__':
    cmd, args = sys.argv[1], sys.argv[2:]
    if cmd == 'kernel':
        kernel(*args)
    elif cmd == 'apks':
        apks(args[0], args[1:])
    elif cmd == 'modules':
        modules(args[0], args[1], args[2:])
    else:
        sys.exit(f'unknown command {cmd}')
