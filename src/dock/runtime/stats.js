/*
  src/dock/runtime/stats.js — Live resource use (stats) and processes (top).

  Everything is read from the container's cgroup v2 directory and /proc on
  the Linux side, in one shell round trip per sample. No estimates: a value
  the kernel does not report is left out.
*/

'use strict';

/*
  $1 cgroup dir (/sys/fs/cgroup/<path>)  $2 pid (0 = none). Prints "key value" lines.
  cgroup v1 hosts (RHEL/CentOS 8 by default) keep one tree per controller,
  /sys/fs/cgroup/<controller>/<path>, with other file names: the v1 branch
  reports the same keys from those.
*/
const SAMPLE = `
cg="$1"; pid="$2"
if [ ! -f /sys/fs/cgroup/cgroup.controllers ] && [ -d /sys/fs/cgroup/memory ]; then
  rel="\${cg#/sys/fs/cgroup}"
  m=/sys/fs/cgroup/memory$rel; c=/sys/fs/cgroup/cpuacct$rel; [ -d "$c" ] || c="/sys/fs/cgroup/cpu,cpuacct$rel"
  q=/sys/fs/cgroup/cpu$rel; [ -d "$q" ] || q="/sys/fs/cgroup/cpu,cpuacct$rel"
  p=/sys/fs/cgroup/pids$rel; b=/sys/fs/cgroup/blkio$rel
  [ -d "$m" ] || [ -d "$p" ] || { echo missing 1; exit 0; }
  echo "cpu_usage_usec $(( $(cat "$c/cpuacct.usage" 2>/dev/null || echo 0) / 1000 ))"
  echo "cpu_user_usec $(awk '$1=="user"{print $2 * 10000}' "$c/cpuacct.stat" 2>/dev/null)"
  echo "cpu_system_usec $(awk '$1=="system"{print $2 * 10000}' "$c/cpuacct.stat" 2>/dev/null)"
  echo "cpu_throttled $(awk '$1=="nr_throttled"{print $2}' "$q/cpu.stat" 2>/dev/null)"
  echo "cpu_periods $(awk '$1=="nr_periods"{print $2}' "$q/cpu.stat" 2>/dev/null)"
  echo "cpu_throttled_usec $(awk '$1=="throttled_time"{print int($2 / 1000)}' "$q/cpu.stat" 2>/dev/null)"
  echo "system_jiffies $(awk '$1=="cpu"{s=0; for(i=2;i<=NF;i++) s+=$i; print s}' /proc/stat)"
  echo "online_cpus $(grep -c '^processor' /proc/cpuinfo)"
  echo "mem_total_kb $(awk '$1=="MemTotal:"{print $2}' /proc/meminfo)"
  echo "memory_current $(cat "$m/memory.usage_in_bytes" 2>/dev/null)"
  # "no limit" is a huge number in v1
  echo "memory_max $(awk '{print ($1 > 4611686018427387904) ? "max" : $1}' "$m/memory.limit_in_bytes" 2>/dev/null)"
  echo "memory_peak $(cat "$m/memory.max_usage_in_bytes" 2>/dev/null)"
  awk '$1 ~ /^total_/ {k=substr($1, 7); if (k=="rss") k="anon"; if (k=="cache") k="file"; print "memstat_" k, $2}' "$m/memory.stat" 2>/dev/null
  echo "pids_current $(cat "$p/pids.current" 2>/dev/null)"
  echo "pids_max $(cat "$p/pids.max" 2>/dev/null)"
  awk '$2=="Read"{r[$1]+=$3} $2=="Write"{w[$1]+=$3} END{for (d in r) print "io", d, r[d], w[d]}' "$b/blkio.throttle.io_service_bytes" 2>/dev/null
  if [ "$pid" != 0 ] && [ -r "/proc/$pid/net/dev" ]; then
    tail -n +3 "/proc/$pid/net/dev" | tr ':' ' ' | awk '$1!="lo"{print "net", $1, $2, $3, $4, $5, $10, $11, $12, $13}'
  fi
  exit 0
fi
[ -d "$cg" ] || { echo missing 1; exit 0; }
echo "cpu_usage_usec $(awk '$1=="usage_usec"{print $2}' "$cg/cpu.stat")"
echo "cpu_user_usec $(awk '$1=="user_usec"{print $2}' "$cg/cpu.stat")"
echo "cpu_system_usec $(awk '$1=="system_usec"{print $2}' "$cg/cpu.stat")"
echo "cpu_throttled $(awk '$1=="nr_throttled"{print $2}' "$cg/cpu.stat")"
echo "cpu_periods $(awk '$1=="nr_periods"{print $2}' "$cg/cpu.stat")"
echo "cpu_throttled_usec $(awk '$1=="throttled_usec"{print $2}' "$cg/cpu.stat")"
echo "system_jiffies $(awk '$1=="cpu"{s=0; for(i=2;i<=NF;i++) s+=$i; print s}' /proc/stat)"
echo "online_cpus $(grep -c '^processor' /proc/cpuinfo)"
echo "mem_total_kb $(awk '$1=="MemTotal:"{print $2}' /proc/meminfo)"
echo "memory_current $(cat "$cg/memory.current" 2>/dev/null)"
echo "memory_max $(cat "$cg/memory.max" 2>/dev/null)"
echo "memory_peak $(cat "$cg/memory.peak" 2>/dev/null)"
awk '{print "memstat_" $1, $2}' "$cg/memory.stat" 2>/dev/null
echo "pids_current $(cat "$cg/pids.current" 2>/dev/null)"
echo "pids_max $(cat "$cg/pids.max" 2>/dev/null)"
awk '{r=0; w=0; for(i=2;i<=NF;i++){split($i,kv,"="); if(kv[1]=="rbytes") r+=kv[2]; if(kv[1]=="wbytes") w+=kv[2]} print "io", $1, r, w}' "$cg/io.stat" 2>/dev/null
if [ "$pid" != 0 ] && [ -r "/proc/$pid/net/dev" ]; then
  tail -n +3 "/proc/$pid/net/dev" | tr ':' ' ' | awk '$1!="lo"{print "net", $1, $2, $3, $4, $5, $10, $11, $12, $13}'
fi
`;

// $1 cgroup dir. Prints one tab-separated line per process: uid pid ppid start_ticks cpu_ticks tty cmdline
const TOP = `
cg="$1"
# cgroup v1: the processes are listed in each controller's tree; the pids one has them all
if [ ! -f /sys/fs/cgroup/cgroup.controllers ] && [ -d /sys/fs/cgroup/pids ]; then cg="/sys/fs/cgroup/pids\${cg#/sys/fs/cgroup}"; fi
btime=$(awk '$1=="btime"{print $2}' /proc/stat)
echo "btime $btime"
find "$cg" -name cgroup.procs -exec cat {} + 2>/dev/null | sort -n | uniq | while read -r p; do
  [ -r "/proc/$p/stat" ] || continue
  uid=$(awk '$1=="Uid:"{print $2}' "/proc/$p/status")
  set -- $(sed 's/^.*) //' "/proc/$p/stat")
  ppid=$2; tty=$5; utime=\${12}; stime=\${13}; start=\${20}
  cmd=$(tr '\\0' ' ' < "/proc/$p/cmdline")
  [ -n "$cmd" ] || cmd="[$(cat "/proc/$p/comm")]"
  printf '%s\\t%s\\t%s\\t%s\\t%s\\t%s\\t%s\\n' "$uid" "$p" "$ppid" "$start" "$((utime + stime))" "$tty" "$cmd"
done
`;

const CLK_TCK = 100;

function parseSample(text) {
  const s = { memstat: {}, io: [], net: {} };
  for (const line of text.split('\n')) {
    const f = line.trim().split(/\s+/);
    if (!f[0]) continue;
    if (f[0] === 'io') s.io.push({ dev: f[1], read: Number(f[2]) || 0, write: Number(f[3]) || 0 });
    else if (f[0] === 'net') {
      s.net[f[1]] = {
        rx_bytes: +f[2], rx_packets: +f[3], rx_errors: +f[4], rx_dropped: +f[5],
        tx_bytes: +f[6], tx_packets: +f[7], tx_errors: +f[8], tx_dropped: +f[9],
      };
    } else if (f[0].startsWith('memstat_')) s.memstat[f[0].slice(8)] = Number(f[1]);
    else s[f[0]] = f[1] === undefined || f[1] === '' ? undefined : f[1] === 'max' ? 'max' : Number(f[1]);
  }
  return s;
}

class Stats {
  constructor(engine) {
    this.engine = engine;
  }

  // where the container's cgroup is (rootless: under the user's delegated tree, saved at start)
  cgroupDir(id, cgroupPath = null) {
    return `/sys/fs/cgroup${cgroupPath || `/tnc-dock/${id}`}`;
  }

  async sample(c) {
    if (c.state !== 'running') return null;
    const r = await this.engine.host.run(['/bin/sh', '-c', SAMPLE, 'dock', this.cgroupDir(c.id, c.runtime.cgroupPath), String(c.runtime.pid || 0)]);
    const s = parseSample(r.stdout);
    if (s.missing) return null;
    s.read = new Date().toISOString();
    return s;
  }

  // One stats object in the engine API shape; prev is the previous sample (for CPU %).
  toApi(c, s, prev) {
    const cpu = sample => (sample ? {
      cpu_usage: {
        total_usage: (sample.cpu_usage_usec || 0) * 1000,
        usage_in_kernelmode: (sample.cpu_system_usec || 0) * 1000,
        usage_in_usermode: (sample.cpu_user_usec || 0) * 1000,
      },
      system_cpu_usage: Math.round((sample.system_jiffies || 0) * (1e9 / CLK_TCK)),
      online_cpus: sample.online_cpus || 1,
      throttling_data: {
        periods: sample.cpu_periods || 0, throttled_periods: sample.cpu_throttled || 0,
        throttled_time: (sample.cpu_throttled_usec || 0) * 1000,
      },
    } : { cpu_usage: { total_usage: 0 }, throttling_data: { periods: 0, throttled_periods: 0, throttled_time: 0 } });
    const empty = { read: '0001-01-01T00:00:00Z', preread: '0001-01-01T00:00:00Z', pids_stats: {}, blkio_stats: {},
                    num_procs: 0, storage_stats: {}, cpu_stats: cpu(null), precpu_stats: cpu(null), memory_stats: {},
                    name: `/${c.name}`, id: c.id };
    if (!s) return empty;
    const memTotal = (s.mem_total_kb || 0) * 1024;
    const limit = s.memory_max === 'max' || !s.memory_max ? memTotal : Math.min(s.memory_max, memTotal || s.memory_max);
    const out = {
      read: s.read,
      preread: prev?.read || '0001-01-01T00:00:00Z',
      pids_stats: { current: s.pids_current || 0, ...(s.pids_max !== 'max' && s.pids_max ? { limit: s.pids_max } : {}) },
      blkio_stats: {
        io_service_bytes_recursive: s.io.flatMap(d => {
          const [major, minor] = d.dev.split(':').map(Number);
          return [{ major, minor, op: 'read', value: d.read }, { major, minor, op: 'write', value: d.write }];
        }),
      },
      num_procs: 0,
      storage_stats: {},
      cpu_stats: cpu(s),
      precpu_stats: cpu(prev),
      memory_stats: {
        usage: s.memory_current || 0,
        ...(s.memory_peak ? { max_usage: s.memory_peak } : {}),
        limit,
        stats: s.memstat,
      },
      name: `/${c.name}`,
      id: c.id,
    };
    if (Object.keys(s.net).length) out.networks = s.net;
    return out;
  }

  /*
    Calls emit(stats) once (stream=false) or every second until stopped()
    returns true or the container stops. stream=false takes two samples a
    second apart so CPU % is meaningful, unless oneShot.
  */
  async run(ref, { stream = true, oneShot = false }, emit, stopped = () => false) {
    const engine = this.engine;
    let c = engine.findContainer(ref);
    if (c.state === 'running') await engine.ready();
    let prev = null;
    if (!stream && !oneShot && c.state === 'running') {
      prev = await this.sample(c);
      await new Promise(r => setTimeout(r, 1000));
      c = engine.store.getContainer(c.id) || c;
    }
    for (;;) {
      const s = await this.sample(c);
      emit(this.toApi(c, s, prev));
      if (!stream || stopped()) return;
      prev = s;
      await new Promise(r => setTimeout(r, 1000));
      c = engine.store.getContainer(c.id);
      if (!c || stopped()) return;
    }
  }

  async top(ref) {
    const engine = this.engine;
    const c = engine.findContainer(ref);
    if (c.state !== 'running') throw Object.assign(new Error(`Container ${c.id} is not running`), { statusCode: 409 });
    await engine.ready();
    const r = await engine.host.run(['/bin/sh', '-c', TOP, 'dock', this.cgroupDir(c.id, c.runtime.cgroupPath)]);
    let btime = 0;
    const rows = [];
    for (const line of r.stdout.split('\n')) {
      if (line.startsWith('btime ')) { btime = Number(line.slice(6)); continue; }
      const f = line.split('\t');
      if (f.length < 7) continue;
      const [uid, pid, ppid, start, ticks, tty, cmd] = f;
      const started = new Date((btime + Number(start) / CLK_TCK) * 1000);
      const secs = Math.floor(Number(ticks) / CLK_TCK);
      const time = [Math.floor(secs / 3600), Math.floor(secs / 60) % 60, secs % 60].map(n => String(n).padStart(2, '0')).join(':');
      const stime = `${String(started.getHours()).padStart(2, '0')}:${String(started.getMinutes()).padStart(2, '0')}`;
      rows.push([uid, pid, ppid, '0', stime, Number(tty) ? 'pts' : '?', time, cmd.trim()]);
    }
    return { Titles: ['UID', 'PID', 'PPID', 'C', 'STIME', 'TTY', 'TIME', 'CMD'], Processes: rows };
  }
}

module.exports = { Stats, parseSample, SAMPLE };
