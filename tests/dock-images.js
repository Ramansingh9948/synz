#!/usr/bin/env node
/**
 * tests/dock-images.js — Real images people run every day, end to end.
 *
 * dock-e2e.js proves the engine with alpine and nginx; this proves the
 * workloads dock is for: databases with data that must survive, and language
 * runtimes. Every check goes through the synz commands, and published
 * ports are reached from this machine with the database's own wire protocol.
 *
 * Needs a running dock daemon and network access to pull postgres:16-alpine,
 * redis:7-alpine, mariadb:11, node:22-alpine and python:3.12-alpine
 * (~600 MB the first time). Not part of `npm test`.
 *
 *   synz dock start && node tests/dock-images.js
 *
 * It only creates and removes its own containers and volumes (prefix e2e-img-).
 */

'use strict';

const net  = require('net');
const path = require('path');
const { spawnSync } = require('child_process');
process.env.TNC_REQUIRE_LOGIN = process.env.TNC_REQUIRE_LOGIN || 'off';   // engine checks run without a SYNZ account

const CLI = [process.execPath, path.join(__dirname, '..', 'bin', 'synz.js')];
const sleep = ms => new Promise(r => setTimeout(r, ms));
const results = [];

function tnc(args, { ok = true, input = '' } = {}) {
  const r = spawnSync(CLI[0], [CLI[1], ...args], { encoding: 'utf8', timeout: 600000, input });
  if (ok && r.status !== 0) {
    throw new Error(`synz ${args.join(' ')} → exit ${r.status}: ${(r.stderr || r.stdout).trim().split('\n').slice(-3).join(' | ')}`);
  }
  return { code: r.status, out: (r.stdout || '') + (r.stderr || '') };
}

const rm = (...names) => { for (const n of names) tnc(['rm', '-f', n], { ok: false }); };
const rmVolume = name => tnc(['volume', 'rm', '-f', name], { ok: false });

// Retries `fn` until it returns truthy or the deadline passes.
async function until(what, fn, ms = 90000) {
  const end = Date.now() + ms;
  let last;
  while (Date.now() < end) {
    try { if ((last = await fn())) return last; } catch (e) { last = e.message; }
    await sleep(1000);
  }
  throw new Error(`${what} not ready after ${ms / 1000}s (last: ${String(last).slice(0, 200)})`);
}

// Opens a TCP connection to a published port, writes `payload`, resolves with the first reply bytes.
function talk(port, payload, ms = 5000) {
  return new Promise((resolve, reject) => {
    const s = net.createConnection(port, '127.0.0.1', () => s.write(payload));
    const timer = setTimeout(() => { s.destroy(); reject(new Error(`no reply on :${port}`)); }, ms);
    s.once('data', d => { clearTimeout(timer); s.destroy(); resolve(d); });
    s.once('error', e => { clearTimeout(timer); reject(e); });
  });
}

async function check(name, fn) {
  const t = Date.now();
  try {
    await fn();
    results.push({ name, ok: true });
    console.log(`  ✓ ${name} (${Date.now() - t} ms)`);
  } catch (err) {
    results.push({ name, ok: false });
    console.log(`  ✗ ${name}: ${err.message}`);
  }
}

function assert(cond, msg) { if (!cond) throw new Error(msg); }

(async () => {
  console.log('dock real-image checks\n');

  await check('postgres: query over the published port, data survives a new container', async () => {
    const vol = 'e2e-img-pgdata';
    rm('e2e-img-pg', 'e2e-img-pg2');
    rmVolume(vol);
    const start = name => tnc(['run', '-d', '--name', name, '-e', 'POSTGRES_PASSWORD=secret', '-p', '15432:5432',
                               '-v', `${vol}:/var/lib/postgresql/data`, 'postgres:16-alpine']);
    const psql = (name, sql) => tnc(['exec', name, 'psql', '-h', '127.0.0.1', '-U', 'postgres', '-tAc', sql]).out.trim();
    // over TCP: the entrypoint's temporary init server listens only on the unix socket
    const ready = name => tnc(['exec', name, 'pg_isready', '-h', '127.0.0.1', '-U', 'postgres'], { ok: false }).code === 0;
    try {
      start('e2e-img-pg');
      await until('postgres', () => ready('e2e-img-pg'));
      psql('e2e-img-pg', "CREATE TABLE t (v text); INSERT INTO t VALUES ('kept')");
      // SSLRequest: a real postgres answers one byte, 'S' or 'N'
      const ssl = Buffer.alloc(8);
      ssl.writeUInt32BE(8, 0);
      ssl.writeUInt32BE(80877103, 4);
      const reply = await talk(15432, ssl);
      assert(['S', 'N'].includes(reply.toString('latin1', 0, 1)), `port 15432 answered ${JSON.stringify(reply.toString('latin1'))}`);
      rm('e2e-img-pg');
      start('e2e-img-pg2');
      await until('postgres (second container)', () => ready('e2e-img-pg2'));
      const v = await until('row', () => psql('e2e-img-pg2', 'SELECT v FROM t'), 20000);
      assert(v === 'kept', `row after recreate: ${JSON.stringify(v)}`);
    } finally {
      rm('e2e-img-pg', 'e2e-img-pg2');
      rmVolume(vol);
    }
  });

  await check('redis: PING over the published port, memory limit applied', async () => {
    rm('e2e-img-redis');
    try {
      tnc(['run', '-d', '--name', 'e2e-img-redis', '-m', '128m', '-p', '16379:6379', 'redis:7-alpine']);
      const pong = await until('redis', async () => (await talk(16379, 'PING\r\n')).toString());
      assert(/^\+PONG/.test(pong), `PING → ${JSON.stringify(pong)}`);
      const max = tnc(['exec', 'e2e-img-redis', 'cat', '/sys/fs/cgroup/memory.max']).out.trim();
      assert(max === String(128 * 1024 * 1024), `memory.max ${max}`);
    } finally {
      rm('e2e-img-redis');
    }
  });

  await check('mariadb: initialises and answers SQL', async () => {
    rm('e2e-img-maria');
    try {
      tnc(['run', '-d', '--name', 'e2e-img-maria', '-e', 'MARIADB_ROOT_PASSWORD=secret', '-p', '13306:3306', 'mariadb:11']);
      const out = await until('mariadb', () => {
        const r = tnc(['exec', 'e2e-img-maria', 'mariadb', '-uroot', '-psecret', '-N', '-e', 'SELECT 40+2'], { ok: false });
        return r.code === 0 && r.out.trim();
      }, 180000);
      assert(/42/.test(out), `SELECT → ${out}`);
      // MySQL protocol: the server speaks first with a handshake (protocol version 10)
      const hello = await talk(13306, Buffer.alloc(0));
      assert(hello[4] === 10, `handshake byte ${hello[4]}`);
    } finally {
      rm('e2e-img-maria');
    }
  });

  await check('node and python runtimes run code', async () => {
    const nodeOut = tnc(['run', '--rm', 'node:22-alpine', 'node', '-e', 'console.log("node-ok", process.versions.node.split(".")[0])']).out;
    assert(/node-ok 22/.test(nodeOut), `node: ${nodeOut.trim()}`);
    const pyOut = tnc(['run', '--rm', 'python:3.12-alpine', 'python', '-c', 'import sqlite3, ssl, json; print("py-ok")']).out;
    assert(/py-ok/.test(pyOut), `python: ${pyOut.trim()}`);
  });

  await check('container filesystem survives stop and start', async () => {
    rm('e2e-img-fs');
    try {
      // each start appends a line; two lines after a restart means the first write was kept
      tnc(['run', '-d', '--name', 'e2e-img-fs', 'alpine:3.20', 'sh', '-c', 'echo run >> /runs; sleep 300']);
      await until('first run', () => tnc(['exec', 'e2e-img-fs', 'cat', '/runs'], { ok: false }).code === 0, 20000);
      tnc(['stop', '-t', '1', 'e2e-img-fs']);
      tnc(['start', 'e2e-img-fs']);
      const runs = await until('second run', () => {
        const n = tnc(['exec', 'e2e-img-fs', 'cat', '/runs'], { ok: false }).out.trim().split('\n').length;
        return n >= 2 && n;
      }, 20000);
      assert(runs === 2, `/runs has ${runs} lines after one restart`);
    } finally {
      rm('e2e-img-fs');
    }
  });

  const failed = results.filter(r => !r.ok);
  console.log(`\n${results.length - failed.length}/${results.length} checks passed`);
  process.exit(failed.length ? 1 : 0);
})();
