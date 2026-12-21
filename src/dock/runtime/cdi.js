/*
  src/dock/runtime/cdi.js — GPUs and other devices through CDI (Container Device Interface).

  Vendors describe their devices in CDI spec files (the NVIDIA Container
  Toolkit writes one with `nvidia-ctk cdi generate --output=/etc/cdi/nvidia.yaml`):
  device nodes, libraries to mount, variables and hooks. dock reads them on the
  Linux side (native Linux, or the WSL distro) from /etc/cdi and /var/run/cdi.

  What a container asks for:
    --gpus all | --gpus 2 | --gpus device=0,1     → DeviceRequests (driver nvidia, capability gpu)
    --device nvidia.com/gpu=all                    → a CDI name among the devices
    compose deploy.resources.reservations.devices  → DeviceRequests
  GPUs on macOS are not possible: Apple's Virtualization framework has no passthrough.
*/

'use strict';

const yaml = require('js-yaml');

const SPEC_DIRS = ['/etc/cdi', '/var/run/cdi'];
const CDI_NAME = /^[a-z0-9][a-z0-9.-]*\/[a-zA-Z0-9][a-zA-Z0-9_.-]*=[a-zA-Z0-9][a-zA-Z0-9_.:-]*$/;
const GPU_KIND = 'nvidia.com/gpu';

const isGpuRequest = r => r && (r.Driver === 'nvidia' || (r.Capabilities || []).some(set => [].concat(set).includes('gpu')));

/*
  The CDI requests in a HostConfig. Returns { requests, devices }: requests
  are { kind, ids | count } entries; devices are the HostConfig.Devices that
  are not CDI names (ordinary /dev paths, handled as before).
*/
function requested(hostConfig = {}) {
  const requests = [];
  for (const r of hostConfig.DeviceRequests || []) {
    if (r.Driver === 'cdi') {
      for (const id of r.DeviceIDs || []) {
        if (!CDI_NAME.test(id)) throw badRequest(`invalid CDI device name "${id}" (vendor.com/class=name)`);
        const [kind, name] = id.split('=');
        requests.push({ kind, ids: [name] });
      }
    } else if (isGpuRequest(r)) {
      if ((r.DeviceIDs || []).length) requests.push({ kind: GPU_KIND, ids: r.DeviceIDs.map(String) });
      else requests.push({ kind: GPU_KIND, count: r.Count === undefined || r.Count < 0 ? -1 : Number(r.Count) });
    }
  }
  const devices = [];
  for (const d of hostConfig.Devices || []) {
    if (CDI_NAME.test(d.PathOnHost || '')) {
      const [kind, name] = d.PathOnHost.split('=');
      requests.push({ kind, ids: [name] });
    } else devices.push(d);
  }
  return { requests, devices };
}

function badRequest(message) {
  const err = new Error(message);
  err.statusCode = 400;
  return err;
}

/*
  Parses the output of the listing script: "=== FILE" headers, then the file.
  Returns [{ kind, devices: [{ name, containerEdits }], containerEdits, file }].
*/
function parseSpecs(listing) {
  const specs = [];
  for (const part of String(listing).split(/^=== /m).filter(Boolean)) {
    const nl = part.indexOf('\n');
    const file = part.slice(0, nl).trim();
    try {
      const doc = /\.json$/.test(file) ? JSON.parse(part.slice(nl + 1)) : yaml.load(part.slice(nl + 1));
      if (doc && doc.kind && Array.isArray(doc.devices)) specs.push({ ...doc, file });
    } catch (_) { /* a broken spec file is skipped, as the CDI reference library does */ }
  }
  return specs;
}

// Shell that prints every spec file of the CDI folders (run on the Linux side).
const LIST_SCRIPT = `for d in ${SPEC_DIRS.join(' ')}; do for f in "$d"/*.yaml "$d"/*.yml "$d"/*.json; do [ -f "$f" ] && { echo "=== $f"; cat "$f"; echo; }; done; done; true`;

/*
  The edits for the requests: { env: [], deviceNodes: [], mounts: [], hooks: {} }.
  "all", or a count, selects among the kind's devices (a vendor "all" device,
  when the spec has one, is used for "all").
*/
function resolve(requests, specs) {
  const edits = { env: [], deviceNodes: [], mounts: [], hooks: {} };
  if (!requests.length) return edits;
  const used = new Set();
  const take = (spec, dev) => {
    const key = `${spec.kind}=${dev.name}`;
    if (used.has(key)) return;
    used.add(key);
    merge(edits, dev.containerEdits);
  };
  const specEditsAdded = new Set();
  for (const req of requests) {
    const ofKind = specs.filter(s => s.kind === req.kind);
    if (!ofKind.length) {
      throw badRequest(req.kind === GPU_KIND
        ? 'no GPUs are described for containers on this machine: install the NVIDIA Container Toolkit and run: sudo nvidia-ctk cdi generate --output=/etc/cdi/nvidia.yaml'
        : `no CDI spec for ${req.kind} in ${SPEC_DIRS.join(' or ')}`);
    }
    const all = ofKind.flatMap(s => s.devices.map(d => ({ spec: s, dev: d })));
    let chosen;
    if (req.ids) {
      chosen = req.ids.map(id => {
        if (id === 'all' && !all.some(x => x.dev.name === 'all')) return null;
        const hit = all.find(x => x.dev.name === id) || all.find(x => String(x.dev.name) === `gpu${id}`);
        if (!hit) throw badRequest(`unknown CDI device ${req.kind}=${id} (known: ${all.map(x => x.dev.name).join(', ')})`);
        return hit;
      });
      if (chosen.includes(null)) chosen = all;
    } else {
      const named = all.filter(x => x.dev.name !== 'all');
      const allDev = all.find(x => x.dev.name === 'all');
      if (req.count === -1) chosen = allDev ? [allDev] : named;
      else {
        if (req.count > named.length) throw badRequest(`${req.count} GPUs requested, ${named.length} available`);
        chosen = named.slice(0, req.count);
      }
    }
    for (const { spec, dev } of chosen) {
      if (!specEditsAdded.has(spec.file)) { specEditsAdded.add(spec.file); merge(edits, spec.containerEdits); }
      take(spec, dev);
    }
  }
  edits.env = [...new Map(edits.env.map(e => [e.split('=')[0], e])).values()];
  return edits;
}

function merge(into, e = {}) {
  if (!e) return;
  into.env.push(...(e.env || []));
  for (const n of e.deviceNodes || []) if (!into.deviceNodes.some(x => x.path === n.path)) into.deviceNodes.push(n);
  for (const m of e.mounts || []) if (!into.mounts.some(x => x.containerPath === m.containerPath)) into.mounts.push(m);
  for (const h of e.hooks || []) (into.hooks[h.hookName] ||= []).push({ path: h.path, ...(h.args ? { args: h.args } : {}), ...(h.env ? { env: h.env } : {}), ...(h.timeout ? { timeout: h.timeout } : {}) });
}

// CDI mounts → OCI bind mounts.
function ociMounts(edits, guestPath = p => p) {
  return edits.mounts.map(m => ({ destination: m.containerPath, type: m.type || 'bind', source: guestPath(m.hostPath), options: m.options || ['rbind', 'ro', 'nosuid', 'nodev'] }));
}

module.exports = { requested, parseSpecs, resolve, ociMounts, isGpuRequest, LIST_SCRIPT, CDI_NAME, GPU_KIND };
