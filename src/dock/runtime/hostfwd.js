/*
  src/dock/runtime/hostfwd.js — Containers reaching this Mac: the host alias
  (host.tnc.internal and HOST_ALIAS) and the engine socket inside containers.

  macOS (MicroVM):
    container ── TCP to HOST_IP:port ──► iptables REDIRECT ──► tnc-shim hostfwd (Linux side)
      ── vsock 2376 ──► tnc-vz ──► ~/.tnc/dock/hostfwd.sock ──► this module
      ── 127.0.0.1:port on the Mac (then ::1)
    container ── ENGINE_SOCKET (bind of /run/tnc-dock/engine.sock) ──► same path
      ── this daemon's own socket
  Every stream starts with "TNC1 <token> <target>\n". The token is new for
  each daemon start and lives in /run/tnc-dock on the Linux side, which no
  container can read, so only the relay can open streams; a container that
  connects to the vsock port itself is refused.

  Native Linux needs none of this (the host alias is the bridge
  gateway, the socket is a plain bind); Windows/WSL uses the WSL gateway.
*/

'use strict';

const fs = require('fs');
const net = require('net');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const { frame: muxFrame, decoder: muxDecoder, OPEN: MUX_OPEN, DATA: MUX_DATA, CLOSE: MUX_CLOSE } = require('../build/sshagent');

// The address containers use for this Mac (like other engines, outside the VM's own NAT range).
const HOST_IP = '192.168.65.254';
const RELAY_PORT = 2380;
const GUEST_DIR = '/run/tnc-dock';
const ENGINE_SOCK = `${GUEST_DIR}/engine.sock`;
const FWD_SOCK = path.join(os.homedir(), '.tnc', 'dock', 'hostfwd.sock');   // fixed: tnc-vz connects here

// $1 dir  $2 host ip  $3 relay port. Idempotent: rules are checked before they are added.
const GUEST_SETUP = `
set -e
mkdir -p "$1"; chmod 0700 "$1"
# a relay left by an earlier daemon holds the port and an old token
pkill -f "[t]nc-shim hostfwd" 2>/dev/null || true   # [t]: never matches this script itself
for chain in PREROUTING OUTPUT; do
  iptables -t nat -C "$chain" -d "$2" -p tcp -j REDIRECT --to-ports "$3" 2>/dev/null ||
    iptables -t nat -A "$chain" -d "$2" -p tcp -j REDIRECT --to-ports "$3"
done
`;

class HostForward {
  constructor({ engine, socketPath, log = () => {} }) {
    this.engine = engine;
    this.socketPath = socketPath;
    this.log = log;
    this.token = crypto.randomBytes(24).toString('hex');
    this.server = null;
    this.relay = null;       // the Linux-side relay process
    this.starting = null;
    this.unsupported = false;
    this.wslChannels = new Map();
  }

  /*
    Only the daemon of the default home owns the relay: tnc-vz hands streams to
    one fixed socket, and starting the relay ends any other. A daemon with its
    own TNC_DOCK_HOME (tests, a second install) would otherwise take the relay
    from the real one and cut its containers off from this machine.
  */
  get enabled() {
    const { isDefaultHome } = require('../paths');
    const home = this.engine.paths?.home;
    const isDefault = !home || isDefaultHome(home);
    const kind = this.engine.host.kind;
    return (kind === 'vm' && !this.unsupported && isDefault) || kind === 'wsl';
  }

  // The Mac side: accepts streams tnc-vz hands over and connects them.
  listen() {
    if (this.server || process.platform !== 'darwin' || !this.enabled) return Promise.resolve();
    fs.mkdirSync(path.dirname(FWD_SOCK), { recursive: true, mode: 0o700 });
    try { fs.unlinkSync(FWD_SOCK); } catch (_) {}
    this.server = net.createServer(sock => this._accept(sock));
    return new Promise(resolve => {
      this.server.once('error', err => { this.log(`hostfwd: ${err.message}`); this.server = null; resolve(); });
      this.server.listen(FWD_SOCK, () => { fs.chmodSync(FWD_SOCK, 0o600); resolve(); });
    });
  }

  _accept(sock) {
    let buf = Buffer.alloc(0);
    sock.on('error', () => {});
    const onData = chunk => {
      buf = Buffer.concat([buf, chunk]);
      const nl = buf.indexOf(10);
      if (nl === -1) { if (buf.length > 512) sock.destroy(); return; }
      sock.removeListener('data', onData);
      sock.pause();
      const [magic, token, kind, arg] = buf.subarray(0, nl).toString('utf8').trim().split(' ');
      const rest = buf.subarray(nl + 1);
      const want = Buffer.from(this.token);
      const got = Buffer.from(token || '');
      if (magic !== 'TNC1' || got.length !== want.length || !crypto.timingSafeEqual(got, want)) return sock.destroy();
      if (kind === 'engine') return this._pipe(sock, rest, [{ path: this.socketPath }]);
      const port = Number(arg);
      if (kind === 'tcp' && port > 0 && port < 65536) return this._pipe(sock, rest, [{ host: '127.0.0.1', port }, { host: '::1', port }]);
      sock.destroy();
    };
    sock.on('data', onData);
  }

  // Connects to the first target that accepts, then splices the two streams.
  _pipe(sock, head, targets) {
    const attempt = i => {
      if (i >= targets.length) return sock.destroy();
      const up = net.connect(targets[i]);
      up.once('error', () => attempt(i + 1));
      up.once('connect', () => {
        up.removeAllListeners('error');
        up.on('error', () => sock.destroy());
        sock.on('error', () => up.destroy());
        if (head.length) up.write(head);
        sock.pipe(up);
        up.pipe(sock);
        sock.resume();
      });
    };
    attempt(0);
  }

  /*
    The Linux side: token file, REDIRECT rules and the relay process. Runs
    after each MicroVM boot (the relay ends with the VM or with this daemon).
  */
  async ensureGuest() {
    if (!this.enabled) return;
    if (this.relay) return;
    if (this.starting) return this.starting;
    this.starting = (async () => {
      const host = this.engine.host;
      if (host.kind === 'wsl') {
        await this._startWslRelay(host);
        return;
      }
      await host.sh(GUEST_SETUP, [GUEST_DIR, HOST_IP, RELAY_PORT]);
      await host.run(['/bin/sh', '-c', 'umask 077; cat > "$1"', 'dock', `${GUEST_DIR}/token`], { input: this.token });
      const { shim } = host.binaries();
      const proc = host.spawn([shim, 'hostfwd', '--token-file', `${GUEST_DIR}/token`, '--tcp', String(RELAY_PORT), '--unix', ENGINE_SOCK]);
      let errText = '';
      proc.stdout.resume();
      proc.stderr.on('data', d => { if (errText.length < 2000) errText += d; });
      proc.end();
      this.relay = proc;
      proc.exited.then(code => {
        if (this.relay === proc) this.relay = null;
        if (code === 2 || /usage/.test(errText)) {
          this.unsupported = true;
          this.log('hostfwd: this dock runtime has no relay (the host alias needs: synz setup)');
        } else if (code && code !== 255) this.log(`hostfwd relay ended (exit ${code}): ${errText.trim()}`);
      });
    })().catch(err => { this.log(`hostfwd setup: ${err.message}`); }).finally(() => { this.starting = null; });
    return this.starting;
  }

  async _startWslRelay(host) {
    await host.run(['/bin/sh', '-c', 'mkdir -p "$1" && chmod 0755 "$1" && rm -f "$2"', 'dock', GUEST_DIR, ENGINE_SOCK]);
    const { shim } = host.binaries();
    const proc = host.spawn([shim, 'muxlisten', ENGINE_SOCK]);
    this.relay = proc;
    const closeChannel = ch => {
      const sock = this.wslChannels.get(ch);
      if (sock) {
        this.wslChannels.delete(ch);
        sock.destroy();
      }
    };
    proc.stdout.on('data', muxDecoder((type, ch, payload) => {
      if (type === MUX_OPEN) {
        const up = net.connect({ path: this.socketPath });
        this.wslChannels.set(ch, up);
        up.on('data', d => { try { proc.write(muxFrame(MUX_DATA, ch, d)); } catch (_) {} });
        const done = () => {
          if (this.wslChannels.delete(ch)) {
            try { proc.write(muxFrame(MUX_CLOSE, ch)); } catch (_) {}
          }
        };
        up.on('end', done);
        up.on('close', done);
        up.on('error', done);
      } else if (type === MUX_DATA) {
        const up = this.wslChannels.get(ch);
        if (up && up.writable) up.write(payload);
      } else if (type === MUX_CLOSE) {
        closeChannel(ch);
      }
    }));
    let errText = '';
    proc.stderr.on('data', d => { if (errText.length < 2000) errText += d; });
    proc.exited.then(code => {
      if (this.relay === proc) this.relay = null;
      for (const ch of [...this.wslChannels.keys()]) closeChannel(ch);
      if (code && code !== 255) this.log(`hostfwd wsl relay ended (exit ${code}): ${errText.trim()}`);
    });
  }

  stop() {
    for (const s of this.wslChannels.values()) { try { s.destroy(); } catch (_) {} }
    this.wslChannels.clear();
    if (this.relay) this.relay.kill('SIGTERM');
    this.relay = null;
    if (this.server) this.server.close();
    this.server = null;
  }
}

module.exports = { HostForward, HOST_IP, ENGINE_SOCK, FWD_SOCK };
