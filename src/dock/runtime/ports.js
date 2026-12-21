/*
  src/dock/runtime/ports.js — Published ports (-p host:container[/tcp|/udp]).

  TCP: a listener on the user's machine forwards each connection to the
  container: directly on Linux, through guest-init's connect primitive on
  macOS. UDP: a socket on the user's machine relays datagrams per client
  address: directly on Linux, through `tnc-shim udp` on the Linux side
  elsewhere; a client that is quiet for UDP_IDLE_MS is forgotten. No iptables
  DNAT, so it works the same everywhere and never touches the user's firewall.

  HostPort may be a range ("8000-8010"): the first free port in it is used.
  A binding without an address listens on 127.0.0.1 (this machine only), not
  on every interface: `dock config --publish-address 0.0.0.0` changes that, and
  -p 0.0.0.0:8080:80 opens one port to the network.
*/

'use strict';

const net = require('net');
const dgram = require('dgram');

const UDP_IDLE_MS = 60000;

function defaultAddress() {
  try { return require('../config').effective().publishAddress || '127.0.0.1'; } catch (_) { return '127.0.0.1'; }
}

function parseBindings(portBindings = {}, fallbackIp = defaultAddress()) {
  const out = [];
  for (const [key, binds] of Object.entries(portBindings || {})) {
    const [portStr, proto = 'tcp'] = key.split('/');
    const containerPort = parseInt(portStr, 10);
    if (!Number.isInteger(containerPort)) continue;
    for (const b of binds || [{}]) {
      const range = /^(\d+)-(\d+)$/.exec(String(b.HostPort || ''));
      const hostPorts = range ? Array.from({ length: Number(range[2]) - Number(range[1]) + 1 }, (_, i) => Number(range[1]) + i)
                              : [b.HostPort ? parseInt(b.HostPort, 10) : 0];
      out.push({ key, containerPort, proto, hostIp: b.HostIp || fallbackIp, hostPort: hostPorts[0], hostPorts });
    }
  }
  return out;
}

function portError(b, err) {
  const e = new Error(err.code === 'EADDRINUSE'
    ? `driver failed programming external connectivity: Bind for ${b.hostIp}:${b.hostPorts.length > 1 ? `${b.hostPorts[0]}-${b.hostPorts[b.hostPorts.length - 1]}` : b.hostPort} failed: port is already allocated`
    : err.code === 'EACCES' && Number(b.hostPort) < 1024 && process.platform === 'linux' && process.getuid?.() !== 0
      ? `cannot publish port ${b.hostPort}: ports below 1024 need root; use a higher one (-p 8080:80), or allow it once: sudo sysctl -w net.ipv4.ip_unprivileged_port_start=${b.hostPort}`
      : `cannot publish port ${b.hostPort}: ${err.message}`);
  e.statusCode = 500;
  return e;
}

class PortProxies {
  constructor({ host, log = () => {} }) {
    this.host = host;
    this.log = log;
    this.byContainer = new Map(); // id → [{ close() , port }]
  }

  // Starts listeners; returns the engine-API "Ports" map with real host ports.
  async start(id, portBindings, containerIp) {
    const bindings = parseBindings(portBindings);
    const started = [];
    const ports = {};
    try {
      for (const b of bindings) {
        if (b.proto !== 'tcp' && b.proto !== 'udp') {
          const err = new Error(`publishing ${b.proto} ports is not supported; use tcp or udp`);
          err.statusCode = 400;
          throw err;
        }
        let entry = null;
        let lastErr = null;
        for (const hp of b.hostPorts) {
          try {
            entry = b.proto === 'udp' ? await this._listenUdp({ ...b, hostPort: hp }, containerIp) : await this._listen({ ...b, hostPort: hp }, containerIp);
            break;
          } catch (err) {
            lastErr = err;
            if (err.code !== 'EADDRINUSE') break;
          }
        }
        if (!entry) throw portError(b, lastErr);
        started.push(entry);
        (ports[b.key] ||= []).push({ HostIp: b.hostIp, HostPort: String(entry.port) });
      }
    } catch (err) {
      for (const e of started) e.close();
      throw err.statusCode ? err : portError(bindings[0] || {}, err);
    }
    this.byContainer.set(id, started);
    return ports;
  }

  _listen(b, containerIp) {
    return new Promise((resolve, reject) => {
      const sockets = new Set();
      const server = net.createServer(client => {
        const upstream = this.host.connect(containerIp, b.containerPort);
        sockets.add(client);
        sockets.add(upstream);
        const done = () => { client.destroy(); upstream.destroy(); sockets.delete(client); sockets.delete(upstream); };
        client.on('error', done);
        upstream.on('error', done);
        client.on('close', done);
        upstream.on('close', done);
        client.pipe(upstream);
        upstream.pipe(client);
      });
      server.once('error', reject);
      server.listen(b.hostPort, b.hostIp, () => resolve({
        port: server.address().port,
        close: () => { server.close(); for (const s of sockets) s.destroy(); },
      }));
    });
  }

  // One relay per client address; replies go back to that address.
  _listenUdp(b, containerIp) {
    return new Promise((resolve, reject) => {
      const v6 = b.hostIp.includes(':');
      const sock = dgram.createSocket({ type: v6 ? 'udp6' : 'udp4', reuseAddr: false });
      const peers = new Map();   // "addr:port" → { send(buf), close(), seen }
      const relayFor = rinfo => {
        const key = `${rinfo.address}:${rinfo.port}`;
        let p = peers.get(key);
        if (p) return p;
        const reply = buf => sock.send(buf, rinfo.port, rinfo.address, () => {});
        p = this.host.kind === 'local' ? this._directUdp(containerIp, b.containerPort, reply) : this._shimUdp(containerIp, b.containerPort, reply);
        p.seen = Date.now();
        peers.set(key, p);
        return p;
      };
      const sweep = setInterval(() => {
        for (const [k, p] of peers) if (Date.now() - p.seen > UDP_IDLE_MS) { p.close(); peers.delete(k); }
      }, 10000);
      sweep.unref();
      sock.on('message', (msg, rinfo) => { const p = relayFor(rinfo); p.seen = Date.now(); p.send(msg); });
      sock.once('error', err => { clearInterval(sweep); reject(err); });
      sock.bind(b.hostPort, b.hostIp, () => {
        sock.removeAllListeners('error');
        sock.on('error', err => this.log(`udp ${b.hostPort}: ${err.message}`));
        resolve({
          port: sock.address().port,
          close: () => { clearInterval(sweep); for (const p of peers.values()) p.close(); peers.clear(); try { sock.close(); } catch (_) {} },
        });
      });
    });
  }

  _directUdp(ip, port, reply) {
    const s = dgram.createSocket('udp4');
    s.on('message', reply);
    s.on('error', () => {});
    s.connect(port, ip);
    const queue = [];
    s.once('connect', () => { for (const m of queue.splice(0)) s.send(m); });
    return {
      send: m => { try { s.send(m); } catch (_) { queue.push(m); } },
      close: () => { try { s.close(); } catch (_) {} },
    };
  }

  // tnc-shim udp on the Linux side: 2-byte length + payload frames over its stdio.
  _shimUdp(ip, port, reply) {
    const proc = this.host.spawn([this.host.binaries().shim, 'udp', ip, String(port)]);
    let buf = Buffer.alloc(0);
    proc.stdout.on('data', d => {
      buf = buf.length ? Buffer.concat([buf, d]) : d;
      while (buf.length >= 2) {
        const n = buf.readUInt16BE(0);
        if (buf.length < 2 + n) break;
        reply(Buffer.from(buf.subarray(2, 2 + n)));
        buf = buf.subarray(2 + n);
      }
    });
    proc.stderr.resume();
    return {
      send: m => {
        const h = Buffer.alloc(2);
        h.writeUInt16BE(Math.min(m.length, 65535));
        proc.write(Buffer.concat([h, m.subarray(0, 65535)]));
      },
      close: () => { proc.end(); proc.kill('SIGTERM'); },
    };
  }

  stop(id) {
    for (const e of this.byContainer.get(id) || []) e.close();
    this.byContainer.delete(id);
  }

  stopAll() {
    for (const id of [...this.byContainer.keys()]) this.stop(id);
  }
}

module.exports = { PortProxies, parseBindings };
