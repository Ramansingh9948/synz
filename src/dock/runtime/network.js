/*
  src/dock/runtime/network.js — Container networking on the Linux side.

  Networks:
    bridge   built-in default: bridge tnc0, gateway 172.28.0.1/16, containers
             get 172.28.128.0/17 (the low range is the legacy engine's)
    host     share the Linux host's network
    none     own namespace, loopback only
    <user>   user-defined bridge networks: one Linux bridge each (tncb-<id>),
             a /24 from 172.29.0.0/16, outbound NAT, isolated from every
             other dock network, and name resolution between members

  A container gets one network namespace; each network it joins adds a veth
  (eth0, eth1, ...). The first network carries the default route.

  Name resolution on user-defined networks: an embedded resolver at
  127.0.0.11 (tnc-shim dns, one process for all containers; see
  Engine._refreshDns) answers the names, aliases and hostnames of the
  containers on the same networks, every replica in turn, and forwards the
  rest. dock also keeps /etc/hosts current with the same names, for programs
  that read only that. (Like the default bridge elsewhere, "bridge" has neither.)

  overlay  one network across several machines (Linux as root): a bridge on
           each, joined by a VXLAN tunnel (UDP 4789) to the peers named in
           -o peers=…; the same subnet everywhere, each machine handing out
           its own --ip-range and routing outbound traffic itself. Names of
           the other machines' containers come from the engines' announcements
           (runtime/overlaydns.js). With -o encrypted (and the same -o key=… or
           -o key-file=… on every machine) the tunnel's packets are IPsec ESP
           (AES-256-GCM, transport mode, the kernel's own xfrm), one key per
           direction derived from the shared key; plain VXLAN from a peer is
           dropped. Without it the tunnel is not encrypted: keep it on a
           trusted LAN or a VPN between the machines.
*/

'use strict';

const crypto = require('crypto');

const DEFAULT_BRIDGE = { id: 'bridge', name: 'bridge', driver: 'bridge', builtin: true, dns: false,
                         bridgeIf: 'tnc0', subnet: '172.28.0.0/16', gateway: '172.28.0.1', prefixLen: 16,
                         poolStart: '172.28.128.1', poolEnd: '172.28.255.254' };
const HOST = { id: 'host', name: 'host', driver: 'host', builtin: true };
const NONE = { id: 'none', name: 'none', driver: 'null', builtin: true };
const USER_POOL = { base: '172.29', first: 0, last: 255 };

const ipToInt = ip => ip.split('.').reduce((a, o) => (a << 8 | Number(o)) >>> 0, 0);
const intToIp = n => [n >>> 24, n >>> 16 & 255, n >>> 8 & 255, n & 255].join('.');

function httpError(status, message) {
  const err = new Error(message);
  err.statusCode = status;
  return err;
}

/*
  An IPv4 IPAM config { Subnet, IPRange? } → the network number, prefix and
  the first and last address dock may hand out (inside IPRange when given).
*/
function ipv4Range(cfg) {
  const m = /^(\d+\.\d+\.\d+\.\d+)\/(\d+)$/.exec(cfg.Subnet);
  if (!m || Number(m[2]) < 8 || Number(m[2]) > 30) throw httpError(400, `invalid subnet ${cfg.Subnet}`);
  const plen = Number(m[2]);
  const mask = (~0 << (32 - plen)) >>> 0;
  const netInt = (ipToInt(m[1]) & mask) >>> 0;
  const bcast = (netInt | ~mask) >>> 0;
  let [lo, hi] = [netInt + 1, bcast - 1];
  if (cfg.IPRange) {
    const r = /^(\d+\.\d+\.\d+\.\d+)\/(\d+)$/.exec(cfg.IPRange);
    if (!r) throw httpError(400, `invalid ip range ${cfg.IPRange}`);
    const rmask = (~0 << (32 - Number(r[2]))) >>> 0;
    const rs = (ipToInt(r[1]) & rmask) >>> 0;
    if (((rs & mask) >>> 0) !== netInt) throw httpError(400, `ip range ${cfg.IPRange} is not inside ${cfg.Subnet}`);
    [lo, hi] = [Math.max(lo, rs), Math.min(hi, (rs | ~rmask) >>> 0)];
  }
  return { netInt, plen, lo, hi };
}

/*
  Every new network namespace, as other engines set it up: ports below 1024
  and ping without extra capabilities. A userns-remap container's capabilities
  do not count in a namespace the host made, so without these nginx could not
  listen on 80 there.
*/
const NETNS_DEFAULTS = `ip netns exec "$NS" sh -c 'echo 0 > /proc/sys/net/ipv4/ip_unprivileged_port_start; echo "0 2147483647" > /proc/sys/net/ipv4/ping_group_range' 2>/dev/null || true`;

// Firewall basics shared by every bridge: forwarding, isolation chain, accept for dock bridges.
const BASE_SETUP = `
mkdir -p /var/run/netns
echo 1 > /proc/sys/net/ipv4/ip_forward
iptables -N TNC-ISOLATION 2>/dev/null || true
iptables -C FORWARD -j TNC-ISOLATION 2>/dev/null || iptables -I FORWARD 1 -j TNC-ISOLATION
iptables -C FORWARD -i tnc+ -j ACCEPT 2>/dev/null || iptables -A FORWARD -i tnc+ -j ACCEPT
iptables -C FORWARD -o tnc+ -j ACCEPT 2>/dev/null || iptables -A FORWARD -o tnc+ -j ACCEPT
`;

// $1 bridge  $2 gateway  $3 prefix  $4 subnet  $5 chain  $6 internal(0|1)
const BRIDGE_SETUP = `
${BASE_SETUP}
br="$1"; gw="$2"; plen="$3"; subnet="$4"; chain="$5"; internal="$6"
ip link show "$br" >/dev/null 2>&1 || ip link add "$br" type bridge
ip -4 addr show dev "$br" | grep -q "$gw/$plen" || ip addr add "$gw/$plen" dev "$br"
ip link set "$br" up
if [ "$internal" = 1 ]; then
  iptables -t nat -D POSTROUTING -s "$subnet" ! -o "$br" -j MASQUERADE 2>/dev/null || true
else
  iptables -t nat -C POSTROUTING -s "$subnet" ! -o "$br" -j MASQUERADE 2>/dev/null || iptables -t nat -A POSTROUTING -s "$subnet" ! -o "$br" -j MASQUERADE
fi
if ! iptables -L "$chain" -n >/dev/null 2>&1; then
  iptables -N "$chain"
  iptables -A "$chain" -o "$br" -j RETURN
  iptables -A "$chain" -o tnc+ -j DROP
  if [ "$internal" = 1 ]; then iptables -A "$chain" -j DROP; fi
  iptables -A "$chain" -j RETURN
fi
iptables -C TNC-ISOLATION -i "$br" -j "$chain" 2>/dev/null || iptables -A TNC-ISOLATION -i "$br" -j "$chain"
# IPv6 (network create --ipv6): $7 subnet6, $8 gateway6
subnet6="$7"; gw6="$8"
if [ -n "$gw6" ]; then
  echo 0 > "/proc/sys/net/ipv6/conf/$br/disable_ipv6"
  echo 1 > /proc/sys/net/ipv6/conf/all/forwarding
  ip -6 addr show dev "$br" | grep -q "$gw6/64" || ip -6 addr add "$gw6/64" dev "$br" nodad
  if command -v ip6tables >/dev/null 2>&1; then
    ip6tables -N TNC-ISOLATION 2>/dev/null || true
    ip6tables -C FORWARD -j TNC-ISOLATION 2>/dev/null || ip6tables -I FORWARD 1 -j TNC-ISOLATION
    ip6tables -C FORWARD -i tnc+ -j ACCEPT 2>/dev/null || ip6tables -A FORWARD -i tnc+ -j ACCEPT
    ip6tables -C FORWARD -o tnc+ -j ACCEPT 2>/dev/null || ip6tables -A FORWARD -o tnc+ -j ACCEPT
    if ! ip6tables -L "$chain" -n >/dev/null 2>&1; then
      ip6tables -N "$chain"
      ip6tables -A "$chain" -o "$br" -j RETURN
      ip6tables -A "$chain" -o tnc+ -j DROP
      if [ "$internal" = 1 ]; then ip6tables -A "$chain" -j DROP; fi
      ip6tables -A "$chain" -j RETURN
    fi
    ip6tables -C TNC-ISOLATION -i "$br" -j "$chain" 2>/dev/null || ip6tables -A TNC-ISOLATION -i "$br" -j "$chain"
    # outbound IPv6 through this machine's address; best effort (a kernel without IPv6 NAT keeps it inside)
    if [ "$internal" != 1 ]; then
      ip6tables -t nat -C POSTROUTING -s "$subnet6" ! -o "$br" -j MASQUERADE 2>/dev/null || ip6tables -t nat -A POSTROUTING -s "$subnet6" ! -o "$br" -j MASQUERADE 2>/dev/null || true
    fi
  fi
fi
`;

// $1 bridge $2 subnet $3 chain
const BRIDGE_REMOVE = `
br="$1"; subnet="$2"; chain="$3"; subnet6="$4"
iptables -D TNC-ISOLATION -i "$br" -j "$chain" 2>/dev/null
iptables -F "$chain" 2>/dev/null; iptables -X "$chain" 2>/dev/null
iptables -t nat -D POSTROUTING -s "$subnet" ! -o "$br" -j MASQUERADE 2>/dev/null
if [ -n "$subnet6" ] && command -v ip6tables >/dev/null 2>&1; then
  ip6tables -D TNC-ISOLATION -i "$br" -j "$chain" 2>/dev/null
  ip6tables -F "$chain" 2>/dev/null; ip6tables -X "$chain" 2>/dev/null
  ip6tables -t nat -D POSTROUTING -s "$subnet6" ! -o "$br" -j MASQUERADE 2>/dev/null
fi
ip link del "$br" 2>/dev/null
true
`;

/*
  IPv6 subnets: /64s only (one per network). Given one in IPAM, else a unique
  local one derived from the network id (fdXX:XXXX:XXXX::/64), gateway ::1,
  containers from ::2.
*/
function ipv6Subnet(id, ipam = {}) {
  const given = (ipam.Config || []).map(c => c.Subnet).find(s => s && s.includes(':'));
  if (given) {
    const [addr, len] = given.split('/');
    if (Number(len) !== 64) throw httpError(400, `IPv6 subnet ${given}: only /64 subnets are supported`);
    const groups = expand6(addr);
    if (!groups) throw httpError(400, `invalid IPv6 subnet ${given}`);
    return groups.slice(0, 4).map(g => g.replace(/^0+(?=.)/, '')).join(':');
  }
  return `fd${id.slice(0, 2)}:${id.slice(2, 6)}:${id.slice(6, 10)}:0`;
}

// "fd00::1" → eight 4-digit groups, or null.
function expand6(addr) {
  if (!/^[0-9a-fA-F:]+$/.test(addr) || (addr.match(/::/g) || []).length > 1) return null;
  const [head, tail] = addr.split('::');
  const h = head ? head.split(':') : [];
  const t = tail !== undefined ? (tail ? tail.split(':') : []) : [];
  const fill = addr.includes('::') ? 8 - h.length - t.length : 0;
  const all = [...h, ...Array(Math.max(0, fill)).fill('0'), ...t];
  if (all.length !== 8 || all.some(g => !/^[0-9a-fA-F]{1,4}$/.test(g))) return null;
  return all.map(g => g.toLowerCase().padStart(4, '0'));
}

// $1 netns (created if missing)  $2 bridge  $3 host veth  $4 peer veth  $5 ifname
// $6 ip  $7 prefix  $8 mac  $9 gateway  $10 default-route(0|1)
const ATTACH = `
set -e
ns="$1"; br="$2"; vh="$3"; vp="$4"; ifn="$5"; ip="$6"; plen="$7"; mac="$8"; gw="$9"; route="\${10}"
mkdir -p /var/run/netns
[ -e "/var/run/netns/$ns" ] || { ip netns add "$ns"; ip -n "$ns" link set lo up; ${NETNS_DEFAULTS.replace(/\$NS/g, '$ns')}; }
ip link del "$vh" 2>/dev/null || true
ip link add "$vh" type veth peer name "$vp"
ip link set "$vh" master "$br"
ip link set "$vh" up
ip link set "$vp" netns "$ns"
ip -n "$ns" link set "$vp" name "$ifn"
ip -n "$ns" link set "$ifn" address "$mac"
ip -n "$ns" addr add "$ip/$plen" dev "$ifn"
# an address may have belonged to a container that just left: drop the bridge's
# stale neighbour entry and announce the new MAC (gratuitous ARP on link up)
ip neigh flush to "$ip" dev "$br" 2>/dev/null || true
ip netns exec "$ns" sh -c "echo 1 > /proc/sys/net/ipv4/conf/$ifn/arp_notify" 2>/dev/null || true
ip -n "$ns" link set "$ifn" up
if [ "$route" = 1 ]; then ip -n "$ns" route replace default via "$gw"; fi
# \${13}: MTU of an overlay network (the tunnel takes 50 bytes of every packet)
if [ -n "\${13}" ]; then ip link set "$vh" mtu "\${13}"; ip -n "$ns" link set "$ifn" mtu "\${13}"; fi
# IPv6: \${11} address, \${12} gateway (empty: an IPv4-only network)
ip6="\${11}"; gw6="\${12}"
if [ -n "$ip6" ]; then
  ip netns exec "$ns" sh -c "echo 0 > /proc/sys/net/ipv6/conf/$ifn/disable_ipv6"
  ip -n "$ns" -6 addr add "$ip6/64" dev "$ifn" nodad
  if [ "$route" = 1 ]; then ip -n "$ns" -6 route replace default via "$gw6" dev "$ifn"; fi
fi
`;

/*
  macvlan / ipvlan: the container's interface sits directly on a LAN
  interface of this machine ($2 parent, the default-route interface when
  empty), with an address of that LAN; no bridge, no NAT.
  $1 netns  $2 parent  $3 macvlan|ipvlan  $4 mode  $5 temp name  $6 ifname
  $7 ip  $8 prefix  $9 gateway  $10 default-route(0|1)  $11 mac
*/
const LAN_ATTACH = `
set -e
ns="$1"; parent="$2"; kind="$3"; mode="$4"; vp="$5"; ifn="$6"; ip="$7"; plen="$8"; gw="$9"; route="\${10}"; mac="\${11}"
mkdir -p /var/run/netns
[ -e "/var/run/netns/$ns" ] || { ip netns add "$ns"; ip -n "$ns" link set lo up; ${NETNS_DEFAULTS.replace(/\$NS/g, '$ns')}; }
[ -n "$parent" ] || parent=$(ip -4 route show default | awk '{print $5; exit}')
ip link show "$parent" >/dev/null 2>&1 || { echo "parent interface \\"$parent\\" does not exist on this machine" >&2; exit 1; }
ip link del "$vp" 2>/dev/null || true
if [ "$kind" = macvlan ]; then ip link add "$vp" link "$parent" type macvlan mode "$mode"; else ip link add "$vp" link "$parent" type ipvlan mode "$mode"; fi
ip link set "$vp" netns "$ns"
ip -n "$ns" link set "$vp" name "$ifn"
if [ "$kind" = macvlan ]; then ip -n "$ns" link set "$ifn" address "$mac"; fi
ip -n "$ns" addr add "$ip/$plen" dev "$ifn"
ip -n "$ns" link set "$ifn" up
if [ "$route" = 1 ] && [ -n "$gw" ]; then ip -n "$ns" route replace default via "$gw"; fi
`;

/*
  The VXLAN side of an overlay network, after BRIDGE_SETUP made its bridge.
  $1 bridge  $2 vxlan device  $3 VNI  $4 UDP port  $5 local address ('' = any)  $6 MTU
  then the peers' addresses. Flooding entries send broadcast and unknown
  traffic to every peer; the bridge learns where each container is.
*/
const VXLAN_SETUP = `
set -e
br="$1"; vx="$2"; vni="$3"; port="$4"; local="$5"; mtu="$6"; shift 6
if ! ip link show "$vx" >/dev/null 2>&1; then
  if [ -n "$local" ]; then ip link add "$vx" type vxlan id "$vni" dstport "$port" local "$local"; else ip link add "$vx" type vxlan id "$vni" dstport "$port"; fi
fi
ip link set "$vx" mtu "$mtu"
ip link set "$br" mtu "$mtu"
ip link set "$vx" master "$br"
ip link set "$vx" up
for peer; do
  bridge fdb show dev "$vx" | grep -q "dst $peer " || bridge fdb append 00:00:00:00:00:00 dev "$vx" dst "$peer"
done
iptables -C INPUT -p udp --dport "$port" -j ACCEPT 2>/dev/null || iptables -I INPUT -p udp --dport "$port" -j ACCEPT
# the engines' name announcements on the overlay itself (runtime/overlaydns.js)
iptables -C INPUT -i "$br" -p udp --dport 7946 -j ACCEPT 2>/dev/null || iptables -I INPUT -i "$br" -p udp --dport 7946 -j ACCEPT
`;

/*
  IPsec for an encrypted overlay: the address this machine uses towards each
  peer ($@), one "peer local" line each.
*/
const ROUTE_SOURCES = `
for peer; do
  src=$(ip -4 route get "$peer" 2>/dev/null | sed -n 's/.* src \\([0-9.]*\\).*/\\1/p' | head -n1)
  [ -n "$src" ] || { echo "no route to overlay peer $peer" >&2; exit 1; }
  echo "$peer $src"
done
`;

/*
  The ESP security associations and policies of an encrypted overlay, between
  local and each peer, as "ip -batch" text (it goes on stdin, so the keys
  never appear in a process list). Each direction has its own key and SPI,
  derived from the network's key, so both machines compute the same pair. The
  "in" policy makes the kernel drop VXLAN packets from a peer that are not ESP.
*/
/*
  existing: Map(spi number → aead key hex) of the SAs already in the kernel
  (parseXfrmStates): a missing one is added, one with another key (the network
  was made again with a new key) replaced, a matching one left alone, so
  attaching more containers never drops the tunnel's traffic.
*/
function ipsecBatch(net, pairs, { remove = false, existing = new Map() } = {}) {
  const key = Buffer.from(net.ipsecKey, 'hex');
  const derive = (from, to) => {
    const b = Buffer.from(crypto.hkdfSync('sha256', key, Buffer.from('tnc-overlay-ipsec'), Buffer.from(`${net.vni}|${from}>${to}`), 40));
    return { spi: `0x${((b.readUInt32BE(36) & 0x7fffffff) | 0x1000).toString(16)}`, aead: `0x${b.subarray(0, 36).toString('hex')}` };
  };
  const reqid = net.vni;
  const lines = [];
  for (const [peer, local] of pairs) {
    const out = derive(local, peer), inn = derive(peer, local);
    const sel = (s, d) => `src ${s}/32 dst ${d}/32 proto udp dport ${net.port}`;
    if (remove) {
      lines.push(`xfrm policy delete ${sel(local, peer)} dir out`, `xfrm policy delete ${sel(peer, local)} dir in`,
                 `xfrm state delete src ${local} dst ${peer} proto esp spi ${out.spi}`, `xfrm state delete src ${peer} dst ${local} proto esp spi ${inn.spi}`);
      continue;
    }
    for (const [src, dst, sa] of [[local, peer, out], [peer, local, inn]]) {
      const have = existing.get(parseInt(sa.spi, 16));
      if (have === sa.aead) continue;
      if (have !== undefined) lines.push(`xfrm state delete src ${src} dst ${dst} proto esp spi ${sa.spi}`);
      lines.push(`xfrm state add src ${src} dst ${dst} proto esp spi ${sa.spi} reqid ${reqid} mode transport aead 'rfc4106(gcm(aes))' ${sa.aead} 128`);
    }
    lines.push(
      `xfrm policy update ${sel(local, peer)} dir out tmpl src ${local} dst ${peer} proto esp reqid ${reqid} mode transport`,
      `xfrm policy update ${sel(peer, local)} dir in tmpl src ${peer} dst ${local} proto esp reqid ${reqid} mode transport`,
    );
  }
  return lines.join('\n') + '\n';
}

// `ip xfrm state list` → Map(spi → aead key hex)
function parseXfrmStates(text) {
  const out = new Map();
  for (const block of String(text).split(/^(?=src )/m)) {
    const spi = /proto esp spi 0x([0-9a-f]+)/.exec(block);
    const key = /aead \S+ (0x[0-9a-f]+) \d+/.exec(block);
    if (spi && key) out.set(parseInt(spi[1], 16), key[1]);
  }
  return out;
}

// "-o key=": 64 hex characters or 32 bytes in base64; "-o key-file=": a file holding one.
function overlayKey(Options, readFile = f => require('fs').readFileSync(f, 'utf8')) {
  let raw = Options.key;
  if (!raw && Options['key-file']) {
    try { raw = readFile(Options['key-file']).trim(); } catch (err) { throw httpError(400, `key-file ${Options['key-file']}: ${err.message}`); }
  }
  if (!raw) throw httpError(400, 'an encrypted overlay needs the same key on every machine: -o key=$(openssl rand -hex 32) or -o key-file=PATH');
  const s = String(raw).trim();
  const buf = /^[0-9a-f]{64}$/i.test(s) ? Buffer.from(s, 'hex') : Buffer.from(s, 'base64');
  if (buf.length !== 32 || (!/^[0-9a-f]{64}$/i.test(s) && buf.toString('base64').replace(/=+$/, '') !== s.replace(/=+$/, ''))) {
    throw httpError(400, 'the overlay key must be 32 bytes: 64 hex characters or base64');
  }
  return buf.toString('hex');
}

const isOn = v => v !== undefined && !['0', 'false', 'no', 'off'].includes(String(v).toLowerCase());

const NETNS_ONLY =`set -e; mkdir -p /var/run/netns; [ -e "/var/run/netns/$1" ] || { ip netns add "$1"; ip -n "$1" link set lo up; ${NETNS_DEFAULTS.replace(/\$NS/g, '$1')}; }`;
const DETACH_ONE = `ip -n "$1" link del "$2" 2>/dev/null; ip link del "$3" 2>/dev/null; true`;
const DETACH_ALL = `ip netns del "$1" 2>/dev/null; true`;

/*
  Cuts a container off from the machine dock runs on (label tnc.host-access=none;
  a workspace's guest container): inside its own network namespace, DROP TCP
  and everything else but UDP to each address given ($2…: this machine's alias,
  the network gateways) and to the Linux side's default gateway (the Mac or
  Windows host behind the VM). UDP stays for DNS (the forward to this machine is
  TCP only); only core matches are used, as the VM kernel has no REJECT or port
  match modules. The container has no NET_ADMIN, so it cannot undo this. Other
  containers on its networks and the internet stay reachable.
*/
const ISOLATE_HOST = `
set -e
ns="$1"; shift
gw=$(ip route show default 2>/dev/null | awk '/^default/ {print $3; exit}')
ipt() { ip netns exec "$ns" iptables "$@"; }
for ip in "$@" $gw; do
  [ -n "$ip" ] || continue
  ipt -C OUTPUT -d "$ip" -j DROP 2>/dev/null && continue
  ipt -A OUTPUT -d "$ip" -p udp -j ACCEPT
  ipt -A OUTPUT -d "$ip" -j DROP
done
`;

class Network {
  constructor({ host, store }) {
    this.host = host;
    this.store = store;
    this.reserved = new Set();
    this.lastIp = new Map();    // network id → last address handed out
  }

  /* ── network records ───────────────────────────────────────────────────── */

  builtins() { return [DEFAULT_BRIDGE, HOST, NONE]; }

  resolve(ref) {
    if (!ref || ref === 'default' || ref === 'bridge') return DEFAULT_BRIDGE;
    if (ref === 'host') return HOST;
    if (ref === 'none') return NONE;
    const n = this.store.findNetwork(ref);
    if (!n) throw httpError(404, `network ${ref} not found`);
    return { ...n, dns: true, prefixLen: n.prefixLen || 24 };    // user bridges are /24s; LAN and overlay networks keep their own
  }

  list() {
    return [...this.builtins(), ...this.store.listNetworks().map(n => ({ ...n, dns: true, prefixLen: n.prefixLen || 24 }))];
  }

  create({ Name, Driver, Labels, Internal = false, Options, EnableIPv6 = false, IPAM }) {
    Driver = Driver || 'bridge';  // clients send "" for the default driver
    Labels = Labels || {};
    Options = Options || {};
    if (!Name) throw httpError(400, 'network name is required');
    if (!/^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/.test(Name)) throw httpError(400, `invalid network name "${Name}", only [a-zA-Z0-9][a-zA-Z0-9_.-] are allowed`);
    if (['bridge', 'host', 'none', 'default'].includes(Name)) throw httpError(403, `${Name} is a pre-defined network and cannot be created`);
    if (this.store.findNetwork(Name)?.name === Name) throw httpError(409, `network with name ${Name} already exists`);
    if (Driver === 'macvlan' || Driver === 'ipvlan') return this._createLan({ Name, Driver, Labels, Internal, Options, IPAM });
    if (Driver === 'overlay') return this._createOverlay({ Name, Labels, Internal, Options, IPAM });
    if (Driver !== 'bridge') throw httpError(400, `network driver "${Driver}" is not supported; use bridge, macvlan, ipvlan or overlay`);
    const used = new Set(this.store.listNetworks().map(n => n.subnet));
    let subnet = null;
    for (let i = USER_POOL.first; i <= USER_POOL.last; i++) {
      const s = `${USER_POOL.base}.${i}.0/24`;
      if (!used.has(s)) { subnet = s; break; }
    }
    if (!subnet) throw httpError(500, 'no free subnets left in 172.29.0.0/16');
    const id = crypto.randomBytes(32).toString('hex');
    const base = subnet.split('/')[0].split('.').slice(0, 3).join('.');
    const v6 = EnableIPv6 || (IPAM?.Config || []).some(c => c.Subnet?.includes(':')) ? ipv6Subnet(id, IPAM) : null;
    return this.store.insertNetwork({
      id, name: Name, driver: 'bridge', subnet,
      gateway: `${base}.1`, poolStart: `${base}.2`, poolEnd: `${base}.254`,
      ...(v6 ? { subnet6: `${v6}::/64`, gateway6: `${v6}::1`, prefix6: v6 } : {}),
      bridgeIf: `tncb-${id.slice(0, 8)}`, chain: `TNC-ISO-${id.slice(0, 8)}`,
      labels: Labels, internal: !!Internal, options: Options,
    });
  }

  /*
    macvlan / ipvlan networks: containers get addresses of a LAN this machine
    is on. The subnet and gateway are that LAN's (IPAM, required); an IP
    range limits what dock hands out. Only native Linux as root has a LAN to
    join: the MicroVM, the WSL distro and rootless mode sit behind NAT.
  */
  _needLinuxRoot(Driver, why) {
    if (this.host.kind === 'local') return;
    const behind = { vm: "the Linux VM's NAT", wsl: "WSL's NAT", rootless: 'rootless user-mode networking' }[this.host.kind] || 'NAT';
    throw httpError(400, `${Driver} networks need dock on Linux as root: here containers run behind ${behind}, so ${why}`);
  }

  _createLan({ Name, Driver, Labels, Internal, Options, IPAM }) {
    this._needLinuxRoot(Driver, 'there is no LAN interface to put them on');
    const cfg = (IPAM?.Config || []).find(c => c.Subnet && !c.Subnet.includes(':'));
    if (!cfg) throw httpError(400, `a ${Driver} network needs the LAN's subnet and gateway, e.g. --subnet 192.168.1.0/24 --gateway 192.168.1.1`);
    const { netInt, plen, lo, hi } = ipv4Range(cfg);
    const gateway = cfg.Gateway || intToIp(netInt + 1);
    const mode = Driver === 'macvlan' ? (Options.macvlan_mode || 'bridge') : (Options.ipvlan_mode || 'l2');
    if (!(Driver === 'macvlan' ? ['bridge', 'private', 'vepa', 'passthru'] : ['l2', 'l3', 'l3s']).includes(mode)) throw httpError(400, `invalid ${Driver} mode ${mode}`);
    if (Options.parent && !/^[A-Za-z0-9_.@-]{1,15}$/.test(Options.parent)) throw httpError(400, `invalid parent interface ${Options.parent}`);
    const id = crypto.randomBytes(32).toString('hex');
    return this.store.insertNetwork({
      id, name: Name, driver: Driver, subnet: `${intToIp(netInt)}/${plen}`, gateway, prefixLen: plen,
      poolStart: intToIp(lo), poolEnd: intToIp(hi), parent: Options.parent || '', mode,
      labels: Labels, internal: !!Internal, options: Options,
    });
  }

  /*
    overlay: the subnet is the same on every machine (and so, by default, the
    VNI: derived from the name); each machine's --ip-range keeps their
    addresses apart, and its first address is that machine's gateway.
  */
  _createOverlay({ Name, Labels, Internal, Options, IPAM }) {
    this._needLinuxRoot('overlay', 'other machines cannot reach its tunnel');
    const cfg = (IPAM?.Config || []).find(c => c.Subnet && !c.Subnet.includes(':'));
    if (!cfg) throw httpError(400, 'an overlay network needs its subnet (the same on every machine), e.g. --subnet 10.20.0.0/16 --ip-range 10.20.1.0/24');
    const peers = String(Options.peers || '').split(',').map(x => x.trim()).filter(Boolean);
    for (const p of peers) if (!require('net').isIPv4(p)) throw httpError(400, `peer ${p} is not an IPv4 address`);
    if (peers.length && !cfg.IPRange) throw httpError(400, 'an overlay network across machines needs --ip-range: a different part of the subnet on each machine, so their containers never get the same address');
    const { netInt, plen, hi } = ipv4Range(cfg);
    let { lo } = ipv4Range(cfg);
    if ((lo & 0xff) === 0) lo++;     // a range like 10.20.1.0/24 starts its gateway at .1
    if (lo >= hi) throw httpError(400, `ip range ${cfg.IPRange || cfg.Subnet} is too small`);
    const gateway = cfg.Gateway || intToIp(lo);
    const size = 2 ** (32 - plen);
    for (const n of [DEFAULT_BRIDGE, ...this.store.listNetworks()]) {
      const [a, l] = String(n.subnet || '').split('/');
      if (!a || a.includes(':')) continue;
      const s0 = ipToInt(a), s1 = s0 + 2 ** (32 - Number(l));
      if (netInt < s1 && s0 < netInt + size) throw httpError(400, `subnet ${cfg.Subnet} overlaps network ${n.name} (${n.subnet})`);
    }
    const vni = Options.vni !== undefined ? Number(Options.vni) : (parseInt(crypto.createHash('sha256').update(Name).digest('hex').slice(0, 6), 16) || 1);
    if (!Number.isInteger(vni) || vni < 1 || vni > 16777215) throw httpError(400, 'vni must be a number from 1 to 16777215');
    const port = Number(Options.port || 4789);
    const encrypted = isOn(Options.encrypted);
    const ipsecKey = encrypted ? overlayKey(Options) : null;
    const mtu = Number(Options.mtu || (encrypted ? 1400 : 1450));    // ESP takes up to 40 more bytes
    if (!Number.isInteger(port) || port < 1 || port > 65535) throw httpError(400, 'port must be a UDP port number');
    if (!Number.isInteger(mtu) || mtu < 1280 || mtu > 9000) throw httpError(400, 'mtu must be from 1280 to 9000');
    if (Options.local && !require('net').isIPv4(Options.local)) throw httpError(400, `local ${Options.local} is not an IPv4 address`);
    const id = crypto.randomBytes(32).toString('hex');
    return this.store.insertNetwork({
      id, name: Name, driver: 'overlay', subnet: `${intToIp(netInt)}/${plen}`, gateway, prefixLen: plen,
      poolStart: intToIp(cfg.Gateway ? lo : lo + 1), poolEnd: intToIp(hi),
      bridgeIf: `tnco-${id.slice(0, 8)}`, vxlanIf: `tncx-${id.slice(0, 8)}`, chain: `TNC-ISO-${id.slice(0, 8)}`,
      vni, port, mtu, peers, local: Options.local || '',
      ...(encrypted ? { encrypted: true, ipsecKey } : {}),
      labels: Labels, internal: !!Internal, options: Object.fromEntries(Object.entries(Options).filter(([k]) => k !== 'key')),
    });
  }

  // An IPv6 address of an IPv6 network, sequential from ::2 (the gateway is ::1).
  _allocate6(net, containerId) {
    if (!net.prefix6) return null;
    const used = new Set(this.reserved);
    for (const c of this.store.listContainers()) {
      if (c.id === containerId) continue;
      for (const e of Object.values(c.runtime.networks || {})) if (e.ip6) used.add(e.ip6);
    }
    for (let n = 2; n < 0xffff; n++) {
      const ip = `${net.prefix6}::${n.toString(16)}`;
      if (!used.has(ip)) { this.reserved.add(ip); return ip; }
    }
    throw httpError(500, `no free IPv6 addresses left in network ${net.name}`);
  }

  async remove(n) {
    if (n.builtin) throw httpError(403, `${n.name} is a pre-defined network and cannot be removed`);
    // macvlan / ipvlan networks have no bridge: their interfaces go with the containers' namespaces
    if ((n.driver === 'bridge' || n.driver === 'overlay') && await this.host.isUp().catch(() => false)) {
      if (n.vxlanIf) await this.host.sh('ip link del "$1" 2>/dev/null; true', [n.vxlanIf]);
      if (n.encrypted && n.peers?.length) {
        const pairs = await this._routeSources(n).catch(() => []);
        if (pairs.length) await this.host.sh('ip -force -batch - 2>/dev/null; true', [], { input: ipsecBatch(n, pairs, { remove: true }) });
      }
      await this.host.sh(BRIDGE_REMOVE, [n.bridgeIf, n.subnet, n.chain, n.subnet6 || '']);
    }
    this.store.deleteNetwork(n.id);
  }

  /* ── addressing ────────────────────────────────────────────────────────── */

  _allocate(net, containerId) {
    const used = new Set(this.reserved);
    if (net.gateway) used.add(net.gateway);      // a LAN's gateway may lie inside its range
    for (const c of this.store.listContainers()) {
      if (c.id === containerId) continue;
      for (const e of Object.values(c.runtime.networks || {})) if (e.ip) used.add(e.ip);
      if (c.runtime.ip) used.add(c.runtime.ip);
    }
    // sequential allocation with wrap-around (like libnetwork): a just-freed
    // address is reused last, not first
    const start = ipToInt(net.poolStart);
    const end = ipToInt(net.poolEnd);
    const size = end - start + 1;
    const last = this.lastIp.get(net.id);
    const from = last ? ((ipToInt(last) - start + 1) % size) : 0;
    for (let i = 0; i < size; i++) {
      const ip = intToIp(start + ((from + i) % size));
      if (!used.has(ip)) {
        this.reserved.add(ip);
        this.lastIp.set(net.id, ip);
        return ip;
      }
    }
    throw httpError(500, `no free addresses left in network ${net.name}`);
  }

  names(id, idx) {
    // container ids are hex; build steps (build-<build>-<n>) share their first characters, so they go by a hash
    const key = /^[0-9a-f]{12}/.test(id) ? id : crypto.createHash('sha256').update(id).digest('hex');
    return { ns: `tnc-${key.slice(0, 12)}`, vh: `vt${key.slice(0, 8)}${idx}`, vp: `vp${key.slice(0, 8)}${idx}` };
  }

  async _ensureBridge(net) {
    const chain = net.builtin ? 'TNC-ISO-default' : net.chain;
    await this.host.sh(BRIDGE_SETUP, [net.bridgeIf, net.gateway, net.prefixLen, net.subnet, chain, net.internal ? 1 : 0, net.subnet6 || '', net.gateway6 || '']);
    if (net.driver === 'overlay') {
      await this.host.sh(VXLAN_SETUP, [net.bridgeIf, net.vxlanIf, String(net.vni), String(net.port), net.local || '', String(net.mtu), ...(net.peers || [])]).catch(err => {
        throw httpError(500, `overlay network ${net.name}: ${/vxlan|Unknown device type|not supported/i.test(err.message) ? 'this kernel has no VXLAN support (modprobe vxlan)' : err.message}`);
      });
      if (net.encrypted && net.peers?.length) {
        const pairs = await this._routeSources(net);
        const { stdout: states } = await this.host.sh('ip xfrm state list proto esp 2>/dev/null; true');
        const batch = ipsecBatch(net, pairs, { existing: parseXfrmStates(states) });
        await this.host.sh('ip -batch -', [], { input: batch }).catch(err => {
          throw httpError(500, `overlay network ${net.name}: cannot set up its encryption: ${/rfc4106|aead|not supported|Protocol not supported/i.test(err.message) ? 'this kernel has no IPsec ESP with AES-GCM (modprobe esp4)' : err.message}`);
        });
      }
    }
  }

  // [[peer, the local address towards it]] of an overlay network
  async _routeSources(net) {
    if (net.local) return net.peers.map(p => [p, net.local]);
    const { stdout } = await this.host.sh(ROUTE_SOURCES, net.peers);
    return stdout.trim().split('\n').filter(Boolean).map(l => l.split(' '));
  }

  /* ── attach / detach ───────────────────────────────────────────────────── */

  /*
    Joins container `id` to `net` as interface index `idx`. Returns the
    endpoint record stored in runtime.networks[net.name].
  */
  async attachOne(id, net, idx, aliases = []) {
    const { ns, vh, vp } = this.names(id, idx);
    if (net.driver === 'null') {
      await this.host.sh(NETNS_ONLY, [ns]);
      return { networkId: 'none', ifname: null, aliases };
    }
    if (net.driver === 'macvlan' || net.driver === 'ipvlan') {
      const ip = this._allocate(net, id);
      const mac = '02:42:' + crypto.createHash('sha1').update(`${id}:${net.id}`).digest('hex').slice(0, 8).match(/../g).join(':');
      try {
        await this.host.sh(LAN_ATTACH, [ns, net.parent || '', net.driver, net.mode, vp, `eth${idx}`, ip, net.prefixLen, net.gateway, idx === 0 ? 1 : 0, mac]);
      } catch (err) {
        this.reserved.delete(ip);
        throw err;
      }
      return { networkId: net.id, ifname: `eth${idx}`, idx, ip, mac: net.driver === 'macvlan' ? mac : '', gateway: net.gateway, prefixLen: net.prefixLen, aliases };
    }
    await this._ensureBridge(net);
    const ip = this._allocate(net, id);
    const ip6 = this._allocate6(net, id);
    const mac = '02:42:' + crypto.createHash('sha1').update(`${id}:${net.id}`).digest('hex').slice(0, 8).match(/../g).join(':');
    try {
      await this.host.sh(ATTACH, [ns, net.bridgeIf, vh, vp, `eth${idx}`, ip, net.prefixLen, mac, net.gateway, idx === 0 ? 1 : 0, ip6 || '', net.gateway6 || '', net.driver === 'overlay' ? String(net.mtu) : '']);
    } catch (err) {
      this.reserved.delete(ip);
      if (ip6) this.reserved.delete(ip6);
      throw err;
    }
    return { networkId: net.id, ifname: `eth${idx}`, idx, ip, mac, gateway: net.gateway, prefixLen: net.prefixLen, aliases,
             ...(ip6 ? { ip6, gateway6: net.gateway6, prefixLen6: 64 } : {}) };
  }

  /*
    Joins all networks of a starting container. `wanted` is [{ name, aliases }],
    primary first. Returns { nsPath, endpoints: { name: endpoint } }, or
    nsPath null for host networking.
  */
  async attachAll(id, wanted) {
    const nets = wanted.map(w => ({ net: this.resolve(w.name), aliases: w.aliases || [] }));
    if (nets[0].net.driver === 'host') return { nsPath: null, endpoints: { host: { networkId: 'host' } } };
    const endpoints = {};
    try {
      for (let i = 0; i < nets.length; i++) {
        endpoints[nets[i].net.name] = await this.attachOne(id, nets[i].net, i, nets[i].aliases);
      }
    } catch (err) {
      await this.detachAll(id, endpoints);
      throw err;
    }
    return { nsPath: `/var/run/netns/${this.names(id, 0).ns}`, endpoints };
  }

  // ips: the addresses that reach this machine; see ISOLATE_HOST. Throws if it cannot be done.
  async isolateHost(id, ips) {
    const list = [...new Set(ips.filter(ip => ip && /^\d+\.\d+\.\d+\.\d+$/.test(ip)))];
    await this.host.sh(ISOLATE_HOST, [this.names(id, 0).ns, ...list]);
  }

  async detachOne(id, endpoint) {
    if (!endpoint || endpoint.idx === undefined) return;
    const { ns, vh } = this.names(id, endpoint.idx);
    await this.host.sh(DETACH_ONE, [ns, endpoint.ifname, vh]).catch(() => {});
    if (endpoint.ip) this.reserved.delete(endpoint.ip);
    if (endpoint.ip6) this.reserved.delete(endpoint.ip6);
  }

  async detachAll(id, endpoints = {}) {
    if (endpoints.host) return;
    await this.host.sh(DETACH_ALL, [this.names(id, 0).ns]).catch(() => {});
    for (const e of Object.values(endpoints)) { if (e.ip) this.reserved.delete(e.ip); if (e.ip6) this.reserved.delete(e.ip6); }
  }
}

module.exports = { Network, DEFAULT_BRIDGE, ipToInt, ipsecBatch, overlayKey, parseXfrmStates };
