/*
  src/dock/runtime/overlaydns.js — Names across the machines of an overlay network.

  Each machine's engine tells the others which of its containers are on an
  overlay network: a small UDP broadcast on the overlay itself (to its
  subnet's broadcast address, port GOSSIP_PORT), which the VXLAN tunnel
  carries to every peer. What arrives goes into the embedded resolver
  (127.0.0.11), so `ping api` works from a container on machine B when api
  runs on machine A; a name on several machines answers with all of them.

    { t: "tnc-overlay", v: 1, vni, from: <sender's gateway>, records: [[name, ip], …] }

  Sent every few seconds when something changed, and at least every
  HEARTBEAT; a machine that stops sending is forgotten after EXPIRE. Only
  messages whose source is the sender's own gateway address on that network
  are taken (containers cannot use those addresses), and nothing outside the
  network's subnet.
*/

'use strict';

const dgram = require('dgram');
const { ipToInt } = require('./network');

const GOSSIP_PORT = 7946;
const TICK = 3000;
const HEARTBEAT = 10000;
const EXPIRE = 35000;

const intToIp = n => [n >>> 24, n >>> 16 & 255, n >>> 8 & 255, n & 255].join('.');

function inSubnet(ip, subnet) {
  const [base, len] = subnet.split('/');
  const mask = (~0 << (32 - Number(len))) >>> 0;
  return ((ipToInt(ip) & mask) >>> 0) === ((ipToInt(base) & mask) >>> 0);
}

function broadcastOf(subnet) {
  const [base, len] = subnet.split('/');
  const mask = (~0 << (32 - Number(len))) >>> 0;
  return intToIp(((ipToInt(base) & mask) | ~mask) >>> 0);
}

const NAME = /^[A-Za-z0-9_][A-Za-z0-9_.-]{0,252}$/;

class OverlayNames {
  constructor(engine, { port = GOSSIP_PORT } = {}) {
    this.engine = engine;
    this.port = port;
    this.sock = null;
    this.timer = null;
    this.remote = new Map();     // vni → Map(from → { at, records: [[name, ip]] })
    this.sent = new Map();       // vni → { at, key }
  }

  // The overlay networks that span machines.
  nets() {
    return this.engine.store.listNetworks().filter(n => n.driver === 'overlay' && (n.peers || []).length);
  }

  // Starts or stops the socket to match the networks there are.
  sync() {
    const any = this.engine.host.kind === 'local' && this.nets().length > 0;
    if (any && !this.sock) this._start();
    else if (!any && this.sock) this.stop();
  }

  _start() {
    const sock = dgram.createSocket({ type: 'udp4', reuseAddr: true });
    sock.on('error', err => { this.engine.log(`overlay names: ${err.message}`); this.stop(); });
    sock.on('message', (buf, rinfo) => this._receive(buf, rinfo));
    sock.bind(this.port, () => {
      try { sock.setBroadcast(true); } catch (_) {}
      this.timer = setInterval(() => this.announce(), TICK);
      this.timer.unref?.();
      this.announce();
    });
    this.sock = sock;
  }

  stop() {
    clearInterval(this.timer);
    this.timer = null;
    try { this.sock?.close(); } catch (_) {}
    this.sock = null;
  }

  // This machine's containers on net: [[name, ip], …].
  localRecords(net) {
    const out = [];
    for (const c of this.engine.store.listContainers()) {
      if (c.state !== 'running') continue;
      const ep = c.runtime.networks?.[net.name];
      if (!ep?.ip) continue;
      for (const name of new Set([c.name, ...(ep.aliases || [])])) if (NAME.test(name)) out.push([name, ep.ip]);
    }
    return out.sort((a, b) => (a[0] + a[1]).localeCompare(b[0] + b[1]));
  }

  announce() {
    if (!this.sock) return;
    const now = Date.now();
    for (const net of this.nets()) {
      const records = this.localRecords(net);
      const key = JSON.stringify(records);
      const last = this.sent.get(net.vni);
      if (last && last.key === key && now - last.at < HEARTBEAT) continue;
      this.sent.set(net.vni, { at: now, key });
      const msg = Buffer.from(JSON.stringify({ t: 'tnc-overlay', v: 1, vni: net.vni, from: net.gateway, records }));
      if (msg.length > 60000) continue;
      this.sock.send(msg, this.port, broadcastOf(net.subnet), () => {});
    }
    this._expire(now);
  }

  _receive(buf, rinfo) {
    let m;
    try { m = JSON.parse(buf.toString('utf8')); } catch (_) { return; }
    if (m?.t !== 'tnc-overlay' || m.v !== 1 || !Array.isArray(m.records)) return;
    const net = this.nets().find(n => n.vni === m.vni);
    if (!net || m.from === net.gateway || rinfo.address !== m.from || !inSubnet(m.from, net.subnet)) return;
    const records = m.records.filter(r => Array.isArray(r) && NAME.test(String(r[0])) && typeof r[1] === 'string' && inSubnet(r[1], net.subnet)).slice(0, 4096);
    if (!this.remote.has(net.vni)) this.remote.set(net.vni, new Map());
    const peers = this.remote.get(net.vni);
    const before = JSON.stringify(peers.get(m.from)?.records || []);
    peers.set(m.from, { at: Date.now(), records });
    if (before !== JSON.stringify(records)) this.engine._refreshDns().catch(() => {});
  }

  _expire(now = Date.now()) {
    let changed = false;
    for (const peers of this.remote.values()) {
      for (const [from, e] of peers) if (now - e.at > EXPIRE) { peers.delete(from); changed = true; }
    }
    if (changed) this.engine._refreshDns().catch(() => {});
  }

  // Resolver lines (for Engine._dnsRecords) for the other machines' containers.
  dnsLines() {
    const lines = [];
    for (const net of this.nets()) {
      const nk = net.id.slice(0, 12);
      for (const e of this.remote.get(net.vni)?.values() || []) for (const [name, ip] of e.records) lines.push(`a ${nk} ${name} ${ip}`);
    }
    return lines;
  }
}

module.exports = { OverlayNames, GOSSIP_PORT, broadcastOf, inSubnet };
