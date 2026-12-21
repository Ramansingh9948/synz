/*
  src/dock/cli/manage.js — synz commands to watch and change containers:

    stats [-a] [--no-stream] [--json] [CONTAINER…]   live CPU, memory, network, disk, pids
    top CONTAINER                                    its processes
    pause | unpause CONTAINER…                       freeze / thaw every process
    rename CONTAINER NEW_NAME
    update [--memory …] [--cpus …] [--restart …] CONTAINER…
    commit [-m MSG] [-a AUTHOR] [-c CHANGE] CONTAINER [REPO[:TAG]]
    history IMAGE                                    how an image was built, layer by layer
    port CONTAINER [PRIVATE[/PROTO]]                 published ports
*/

'use strict';

const chalk = require('chalk');
const { EngineError, qs, enc } = require('./api');
const { parseArgs, parseBytes, UsageError } = require('./args');
const fmt = require('./format');

async function each(names, fn, { out, err }, what) {
  if (!names.length) throw new UsageError(`${what} needs at least one container`);
  let failed = 0;
  for (const n of names) {
    try { await fn(n); out.write(`${n}\n`); } catch (e) { failed++; err.write(`Error: ${e.message}\n`); }
  }
  return failed ? 1 : 0;
}

/* ── stats ────────────────────────────────────────────────────────────── */

// One table row from an engine stats object (CPU % from the delta to precpu).
function statsRow(s) {
  const cpuDelta = (s.cpu_stats?.cpu_usage?.total_usage || 0) - (s.precpu_stats?.cpu_usage?.total_usage || 0);
  const sysDelta = (s.cpu_stats?.system_cpu_usage || 0) - (s.precpu_stats?.system_cpu_usage || 0);
  const cpus = s.cpu_stats?.online_cpus || 1;
  const cpu = sysDelta > 0 && cpuDelta > 0 ? (cpuDelta / sysDelta) * cpus * 100 : 0;
  const mem = s.memory_stats || {};
  const used = Math.max(0, (mem.usage || 0) - (mem.stats?.inactive_file || 0));
  const limit = mem.limit || 0;
  const net = Object.values(s.networks || {}).reduce((a, n) => [a[0] + n.rx_bytes, a[1] + n.tx_bytes], [0, 0]);
  const blk = (s.blkio_stats?.io_service_bytes_recursive || []).reduce((a, e) => {
    if (e.op === 'read' || e.op === 'Read') a[0] += e.value;
    if (e.op === 'write' || e.op === 'Write') a[1] += e.value;
    return a;
  }, [0, 0]);
  return {
    id: fmt.shortId(s.id), name: (s.name || '').replace(/^\//, ''),
    cpu: `${cpu.toFixed(2)}%`, mem: `${fmt.size(used)} / ${fmt.size(limit)}`,
    memPct: `${limit ? ((used / limit) * 100).toFixed(2) : '0.00'}%`,
    net: `${fmt.size(net[0])} / ${fmt.size(net[1])}`, block: `${fmt.size(blk[0])} / ${fmt.size(blk[1])}`,
    pids: String(s.pids_stats?.current ?? 0),
  };
}

const STATS_COLUMNS = ['CONTAINER ID', 'NAME', 'CPU %', 'MEM USAGE / LIMIT', 'MEM %', 'NET I/O', 'BLOCK I/O', 'PIDS'];
const rowCells = r => [r.id, r.name, r.cpu, r.mem, r.memPct, r.net, r.block, r.pids];

async function stats(argv, { api, out }) {
  const { opts: o, args } = parseArgs(argv, {
    all: { short: 'a', type: 'bool' }, 'no-stream': { type: 'bool' }, json: { type: 'bool' }, 'no-trunc': { type: 'bool' }, format: { type: 'string' },
  });
  const names = args.length ? args
    : (await api.json('GET', `/containers/json${qs({ all: o.all || undefined })}`)).map(c => c.Id);
  if (!names.length) { fmt.table(STATS_COLUMNS, [], { out }); return 0; }

  if (o['no-stream']) {
    const rows = await Promise.all(names.map(async n => {
      const res = await api.stream('GET', `/containers/${enc(n)}/stats${qs({ stream: 0 })}`);
      let text = '';
      for await (const c of res) text += c;
      return JSON.parse(text.trim().split('\n').pop());
    }));
    const mapped = rows.map(statsRow);
    if (o.format) {
      for (const r of mapped) {
        const obj = { Container: r.id, ID: r.id, Name: r.name, CPUPerc: r.cpu, MemUsage: r.mem, MemPerc: r.memPct, NetIO: r.net, BlockIO: r.block, PIDs: r.pids };
        out.write(`${fmt.formatTemplate(o.format, obj)}\n`);
      }
    } else if (o.json) out.write(JSON.stringify(mapped, null, 2) + '\n');
    else fmt.table(STATS_COLUMNS, mapped.map(rowCells), { out });
    return 0;
  }

  // streaming: one long request per container, the screen redrawn every second
  const latest = new Map();
  const streams = [];
  let stopped = false;
  for (const n of names) {
    const res = await api.stream('GET', `/containers/${enc(n)}/stats${qs({ stream: 1 })}`);
    streams.push(res);
    (async () => {
      let buf = '';
      for await (const c of res) {
        buf += c;
        let i;
        while ((i = buf.indexOf('\n')) !== -1) {
          const line = buf.slice(0, i);
          buf = buf.slice(i + 1);
          if (line.trim()) latest.set(n, JSON.parse(line));
        }
      }
      latest.delete(n);
    })().catch(() => latest.delete(n));
  }
  const draw = () => {
    const rows = names.filter(n => latest.has(n)).map(n => statsRow(latest.get(n)));
    if (o.json) { out.write(JSON.stringify(rows) + '\n'); return; }
    if (out.isTTY) out.write('\x1b[2J\x1b[H');
    fmt.table(STATS_COLUMNS, rows.map(rowCells), { out });
  };
  // until Ctrl-C, or until every container has stopped (their streams end)
  await new Promise(resolve => {
    const timer = setInterval(draw, 1000);
    const stop = () => { stopped = true; clearInterval(timer); for (const r of streams) r.destroy(); resolve(); };
    process.once('SIGINT', stop);
    Promise.allSettled(streams.map(r => new Promise(res => r.on('close', res)))).then(() => { if (!stopped) stop(); });
  });
  return 0;
}

/* ── top / pause / rename / update ────────────────────────────────────── */

async function top(argv, { api, out }) {
  const { args } = parseArgs(argv, {});
  if (args.length !== 1) throw new UsageError('top takes one container');
  const r = await api.json('GET', `/containers/${enc(args[0])}/top`);
  fmt.table(r.Titles, r.Processes, { out });
  return 0;
}

const pause = (argv, ctx) => each(parseArgs(argv, {}).args, n => ctx.api.json('POST', `/containers/${enc(n)}/pause`), ctx, 'pause');
const unpause = (argv, ctx) => each(parseArgs(argv, {}).args, n => ctx.api.json('POST', `/containers/${enc(n)}/unpause`), ctx, 'unpause');

async function rename(argv, { api }) {
  const { args } = parseArgs(argv, {});
  if (args.length !== 2) throw new UsageError('rename takes CONTAINER NEW_NAME');
  await api.json('POST', `/containers/${enc(args[0])}/rename${qs({ name: args[1] })}`);
  return 0;
}

async function update(argv, ctx) {
  const { opts: o, args } = parseArgs(argv, {
    memory: { short: 'm', type: 'string' }, 'memory-swap': { type: 'string' }, 'memory-reservation': { type: 'string' },
    cpus: { type: 'string' }, 'cpu-shares': { short: 'c', type: 'string' }, 'cpuset-cpus': { type: 'string' },
    'cpu-quota': { type: 'string' }, 'cpu-period': { type: 'string' }, 'pids-limit': { type: 'string' }, restart: { type: 'string' },
    'blkio-weight': { type: 'string' },
  });
  const body = {
    ...(o.memory ? { Memory: parseBytes(o.memory) } : {}),
    ...(o['memory-swap'] ? { MemorySwap: o['memory-swap'] === '-1' ? -1 : parseBytes(o['memory-swap']) } : {}),
    ...(o['memory-reservation'] ? { MemoryReservation: parseBytes(o['memory-reservation']) } : {}),
    ...(o.cpus ? { NanoCpus: Math.round(parseFloat(o.cpus) * 1e9) } : {}),
    ...(o['cpu-shares'] ? { CpuShares: parseInt(o['cpu-shares'], 10) } : {}),
    ...(o['cpuset-cpus'] ? { CpusetCpus: o['cpuset-cpus'] } : {}),
    ...(o['cpu-quota'] ? { CpuQuota: parseInt(o['cpu-quota'], 10) } : {}),
    ...(o['cpu-period'] ? { CpuPeriod: parseInt(o['cpu-period'], 10) } : {}),
    ...(o['pids-limit'] ? { PidsLimit: parseInt(o['pids-limit'], 10) } : {}),
    ...(o['blkio-weight'] ? { BlkioWeight: parseInt(o['blkio-weight'], 10) } : {}),
  };
  if (o.restart) {
    const [name, count] = o.restart.split(':');
    if (!['no', 'always', 'unless-stopped', 'on-failure'].includes(name)) throw new UsageError(`invalid restart policy "${o.restart}"`);
    body.RestartPolicy = { Name: name, MaximumRetryCount: count ? parseInt(count, 10) : 0 };
  }
  if (!Object.keys(body).length) throw new UsageError('update needs at least one limit to change, e.g. synz update --memory 1g web');
  return each(args, async n => {
    const r = await ctx.api.json('POST', `/containers/${enc(n)}/update`, body);
    for (const w of r?.Warnings || []) ctx.err.write(chalk.yellow(`Warning: ${w}\n`));
  }, ctx, 'update');
}

/* ── commit / history / port ──────────────────────────────────────────── */

async function commit(argv, { api, out }) {
  const { opts: o, args } = parseArgs(argv, {
    message: { short: 'm', type: 'string' }, author: { short: 'a', type: 'string' }, change: { short: 'c', type: 'list' },
    pause: { short: 'p', type: 'bool', default: true },
  });
  if (!args.length || args.length > 2) throw new UsageError('commit takes CONTAINER [REPO[:TAG]], e.g. synz commit web myweb:snapshot');
  const [container, ref] = args;
  let repo;
  let tag;
  if (ref) {
    const slash = ref.lastIndexOf('/');
    const colon = ref.lastIndexOf(':');
    [repo, tag] = colon > slash ? [ref.slice(0, colon), ref.slice(colon + 1)] : [ref, 'latest'];
  }
  const r = await api.json('POST', `/commit${qs({ container, repo, tag, comment: o.message, author: o.author, changes: o.change, pause: o.pause ? undefined : '0' })}`, {});
  out.write(`${r.Id}\n`);
  return 0;
}

async function history(argv, { api, out }) {
  const { opts: o, args } = parseArgs(argv, { quiet: { short: 'q', type: 'bool' }, 'no-trunc': { type: 'bool' }, human: { short: 'H', type: 'bool', default: true } });
  if (args.length !== 1) throw new UsageError('history takes one image');
  const rows = await api.json('GET', `/images/${args[0]}/history`);
  if (o.quiet) { rows.forEach(r => out.write(`${o['no-trunc'] ? r.Id : r.Id === '<missing>' ? r.Id : fmt.shortId(r.Id)}\n`)); return 0; }
  const by = s => (o['no-trunc'] || s.length <= 45 ? s : `${s.slice(0, 44)}…`);
  fmt.table(['IMAGE', 'CREATED', 'CREATED BY', 'SIZE', 'COMMENT'],
    rows.map(r => [r.Id === '<missing>' ? r.Id : (o['no-trunc'] ? r.Id : fmt.shortId(r.Id)), r.Created ? fmt.ago(r.Created) : '', by(r.CreatedBy.replace(/\s+/g, ' ')), fmt.size(r.Size), r.Comment]), { out });
  return 0;
}

async function port(argv, { api, out }) {
  const { args } = parseArgs(argv, {});
  if (!args.length || args.length > 2) throw new UsageError('port takes CONTAINER [PRIVATE_PORT[/PROTO]]');
  const info = await api.json('GET', `/containers/${enc(args[0])}/json`);
  const ports = info.NetworkSettings?.Ports || {};
  if (args[1]) {
    const key = args[1].includes('/') ? args[1] : `${args[1]}/tcp`;
    const binds = ports[key];
    if (!binds?.length) throw new EngineError(`no public port '${key}' published for ${args[0]}`, 404);
    for (const b of binds) out.write(`${b.HostIp || '0.0.0.0'}:${b.HostPort}\n`);
    return 0;
  }
  for (const [key, binds] of Object.entries(ports)) for (const b of binds || []) out.write(`${key} -> ${b.HostIp || '0.0.0.0'}:${b.HostPort}\n`);
  return 0;
}

module.exports = { stats, top, pause, unpause, rename, update, commit, history, port, statsRow };
