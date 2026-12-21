/*
  src/dock/runtime/log-drivers.js — Container log driver validation, rotation args,
  and host-side forwarding for syslog and fluentd.
*/

'use strict';

const fs = require('fs');
const net = require('net');
const dgram = require('dgram');
const os = require('os');
const { follow } = require('./logs');

const SUPPORTED_DRIVERS = new Set(['json-file', 'local', 'none', 'syslog', 'fluentd']);

const FACILITIES = {
  kern: 0, user: 1, mail: 2, daemon: 3, auth: 4, syslog: 5, lpr: 6, news: 7,
  uucp: 8, cron: 9, authpriv: 10, ftp: 11,
  local0: 16, local1: 17, local2: 18, local3: 19, local4: 20, local5: 21, local6: 22, local7: 23,
};

function httpError(status, message) {
  const err = new Error(message);
  err.statusCode = status;
  return err;
}

function sizeBytes(v) {
  const m = /^(\d+(?:\.\d+)?)\s*([kmg]?)b?$/i.exec(String(v || '').trim());
  return m ? Math.round(parseFloat(m[1]) * { '': 1, k: 1024, m: 1024 ** 2, g: 1024 ** 3 }[m[2].toLowerCase()]) : 0;
}

function logDriverType(logConfig = {}) {
  return logConfig?.Type || 'json-file';
}

function validateLogConfig(logConfig = {}) {
  const type = logDriverType(logConfig);
  if (!SUPPORTED_DRIVERS.has(type)) {
    throw httpError(400, `log driver "${type}" is not supported; use json-file, local, syslog, fluentd, or none`);
  }
  return type;
}

function logRotationArgs(logConfig = {}) {
  const type = validateLogConfig(logConfig);
  if (type === 'none') return [];
  const cfg = logConfig?.Config || {};
  const max = sizeBytes(cfg['max-size'] || (process.env.SYNZ_LOG_MAX_SIZE || process.env.SYNZ_DOCK_LOG_MAX_SIZE || process.env.TNC_DOCK_LOG_MAX_SIZE) || '20m');
  const files = parseInt(cfg['max-file'] || (process.env.SYNZ_LOG_MAX_FILE || process.env.SYNZ_DOCK_LOG_MAX_FILE || process.env.TNC_DOCK_LOG_MAX_FILE) || '5', 10);
  return max > 0 ? ['--log-max-bytes', String(max), '--log-max-files', String(Math.max(1, files))] : [];
}

function parseAddress(raw, defaultProto, defaultHost, defaultPort) {
  const s = String(raw || '').trim();
  if (!s) return { proto: defaultProto, host: defaultHost, port: defaultPort };
  if (s.startsWith('unix://') || s.startsWith('unixgram://')) {
    return { proto: 'unix', path: s.replace(/^unix(?:gram)?:\/\//, '') };
  }
  const m = /^(tcp|udp):\/\/([^:]+):(\d+)$/i.exec(s);
  if (m) return { proto: m[1].toLowerCase(), host: m[2], port: Number(m[3]) };
  const hp = /^([^:]+):(\d+)$/.exec(s);
  if (hp) return { proto: defaultProto, host: hp[1], port: Number(hp[2]) };
  return { proto: defaultProto, host: s, port: defaultPort };
}

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

function formatSyslog(entry, { facility = 3, tag = 'dock', hostname = os.hostname(), pid = 0 } = {}) {
  const severity = entry.stream === 'stderr' ? 3 : 6; // err : info
  const pri = facility * 8 + severity;
  const d = new Date(Date.parse(entry.time) || Date.now());
  const day = String(d.getUTCDate()).padStart(2, ' ');
  const hh = String(d.getUTCHours()).padStart(2, '0');
  const mm = String(d.getUTCMinutes()).padStart(2, '0');
  const ss = String(d.getUTCSeconds()).padStart(2, '0');
  const ts = `${MONTHS[d.getUTCMonth()]} ${day} ${hh}:${mm}:${ss}`;
  const msg = String(entry.log || '').replace(/[\r\n]+$/, '');
  const proc = pid > 0 ? `${tag}[${pid}]` : tag;
  return `<${pri}>${ts} ${hostname} ${proc}: ${msg}`;
}

function formatFluentdPacket(entry, { tag, containerId, containerName }) {
  const ts = Math.floor((Date.parse(entry.time) || Date.now()) / 1000);
  const record = {
    log: String(entry.log || '').replace(/[\r\n]+$/, ''),
    source: entry.stream || 'stdout',
    container_id: containerId,
    container_name: `/${containerName}`,
  };
  return JSON.stringify([tag, [[ts, record]]]) + '\n';
}

class LogForwarder {
  constructor({ log = () => {} } = {}) {
    this.log = log;
    this.active = new Map();
  }

  start(c, logFile) {
    this.stop(c.id);
    const lc = c.config?.HostConfig?.LogConfig;
    const type = logDriverType(lc);
    if (type !== 'syslog' && type !== 'fluentd') return;
    const cfg = lc?.Config || {};
    const tag = cfg.tag || c.id.slice(0, 12);
    let stopped = false;

    let offset = 0;
    try { offset = fs.statSync(logFile).size; } catch (_) {}

    let udpSock = null;
    let tcpSock = null;
    let connecting = false;
    const queue = [];

    const flushTcp = () => {
      if (!tcpSock || !tcpSock.writable) return;
      while (queue.length) {
        const msg = queue.shift();
        tcpSock.write(msg);
      }
    };

    const target = type === 'syslog'
      ? parseAddress(cfg['syslog-address'], 'udp', '127.0.0.1', 514)
      : parseAddress(cfg['fluentd-address'], 'tcp', '127.0.0.1', 24224);

    if (target.proto === 'udp') {
      udpSock = dgram.createSocket('udp4');
      udpSock.on('error', () => {});
    }

    const ensureTcp = () => {
      if (stopped || (tcpSock && !tcpSock.destroyed) || connecting) return;
      connecting = true;
      const opts = target.proto === 'unix' ? { path: target.path } : { host: target.host, port: target.port };
      const s = net.connect(opts, () => {
        connecting = false;
        tcpSock = s;
        flushTcp();
      });
      s.on('error', err => {
        connecting = false;
        if (tcpSock === s) tcpSock = null;
        this.log(`log-driver ${type} (${c.name}): ${err.message}`);
      });
      s.on('close', () => {
        connecting = false;
        if (tcpSock === s) tcpSock = null;
      });
    };

    const facilityName = String(cfg['syslog-facility'] || 'daemon').toLowerCase();
    const facility = FACILITIES[facilityName] ?? FACILITIES.daemon;
    const hostname = os.hostname();
    const pid = c.runtime?.pid || 0;

    const sendEntry = entry => {
      const payload = type === 'syslog'
        ? formatSyslog(entry, { facility, tag, hostname, pid })
        : formatFluentdPacket(entry, { tag, containerId: c.id, containerName: c.name });
      if (target.proto === 'udp') {
        const buf = Buffer.from(payload, 'utf8');
        udpSock?.send(buf, target.port, target.host);
        return;
      }
      if (queue.length < 1000) queue.push(type === 'syslog' ? payload + '\n' : payload);
      if (tcpSock && tcpSock.writable) flushTcp();
      else ensureTcp();
    };

    const follower = follow(logFile, offset, sendEntry, () => stopped, 100);
    this.active.set(c.id, {
      stop: () => {
        stopped = true;
        follower.cancel();
        try { udpSock?.close(); } catch (_) {}
        try { tcpSock?.destroy(); } catch (_) {}
      },
    });
  }

  stop(id) {
    const h = this.active.get(id);
    if (!h) return;
    this.active.delete(id);
    h.stop();
  }

  stopAll() {
    for (const id of [...this.active.keys()]) this.stop(id);
  }
}

module.exports = {
  SUPPORTED_DRIVERS,
  validateLogConfig,
  logDriverType,
  logRotationArgs,
  parseAddress,
  formatSyslog,
  formatFluentdPacket,
  LogForwarder,
};
