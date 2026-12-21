// tests/ecosystem/testcontainers.test.mjs — testcontainers-node, unmodified, on dock.
//
// Covers what test suites actually use: port mapping and wait strategies,
// exec, copying files both ways, logs, networks with aliases, healthchecks,
// building from a build file, restart, and the Ryuk reaper (left enabled, as
// it is by default, so it must be able to reach the engine socket).

import { BUILD_FILE, TC_FROM_BUILD_FILE } from './env.mjs';
import { describe, it, after } from 'node:test';
import assert from 'node:assert';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { GenericContainer, Network, Wait } from 'testcontainers';

const started = [];
const keep = c => { started.push(c); return c; };
after(async () => { for (const c of started.reverse()) await c.stop().catch(() => {}); });

function talk(host, port, payload) {
  return new Promise((resolve, reject) => {
    const s = net.createConnection(port, host, () => s.write(payload));
    s.setTimeout(5000, () => { s.destroy(); reject(new Error(`no reply on ${host}:${port}`)); });
    s.once('data', d => { s.destroy(); resolve(d.toString()); });
    s.once('error', reject);
  });
}

const streamText = stream => new Promise((resolve, reject) => {
  const chunks = [];
  stream.on('data', c => chunks.push(Buffer.from(c)));
  stream.on('end', () => resolve(Buffer.concat(chunks)));
  stream.on('error', reject);
});

describe('testcontainers on dock', () => {
  it('starts redis with a mapped port (default wait: listening ports, Ryuk on)', async () => {
    const c = keep(await new GenericContainer('redis:7-alpine').withExposedPorts(6379).start());
    assert.match(await talk(c.getHost(), c.getMappedPort(6379), 'PING\r\n'), /^\+PONG/);
  });

  it('waits for a log message and runs exec (postgres)', async () => {
    const c = keep(await new GenericContainer('postgres:16-alpine')
      .withEnvironment({ POSTGRES_PASSWORD: 'secret' })
      .withExposedPorts(5432)
      .withWaitStrategy(Wait.forLogMessage(/database system is ready to accept connections/, 2))
      .start());
    const r = await c.exec(['psql', '-U', 'postgres', '-tAc', 'SELECT 40+2']);
    assert.strictEqual(r.exitCode, 0, r.output);
    assert.strictEqual(r.output.trim(), '42');
  });

  it('copies content in before start and an archive out after', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-dock-'));
    fs.writeFileSync(path.join(dir, 'host.txt'), 'from-host-file');
    const c = keep(await new GenericContainer('alpine:3.20')
      .withCommand(['sleep', '300'])
      .withCopyContentToContainer([{ content: 'from-content', target: '/data/content.txt' }])
      .withCopyFilesToContainer([{ source: path.join(dir, 'host.txt'), target: '/data/host.txt' }])
      .start());
    const r = await c.exec(['cat', '/data/content.txt', '/data/host.txt']);
    assert.strictEqual(r.output, 'from-contentfrom-host-file');
    await c.exec(['sh', '-c', 'echo made-inside > /data/out.txt']);
    const tar = await streamText(await c.copyArchiveFromContainer('/data/out.txt'));
    assert.ok(tar.includes('made-inside'), 'archive from the container holds the file');
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('streams logs', async () => {
    const c = keep(await new GenericContainer('alpine:3.20')
      .withCommand(['sh', '-c', 'echo log-line-1; echo log-line-2 >&2; sleep 300'])
      .withWaitStrategy(Wait.forLogMessage('log-line-2'))
      .start());
    const stream = await c.logs();
    const text = await new Promise(resolve => {
      let buf = '';
      stream.on('data', d => { buf += d; if (buf.includes('log-line-2')) { stream.destroy(); resolve(buf); } });
      setTimeout(() => { stream.destroy(); resolve(buf); }, 5000);
    });
    assert.match(text, /log-line-1/);
    assert.match(text, /log-line-2/);
  });

  it('puts two containers on a network and resolves aliases', async () => {
    const network = await new Network().start();
    try {
      keep(await new GenericContainer('nginx:alpine').withNetwork(network).withNetworkAliases('web').start());
      const client = keep(await new GenericContainer('alpine:3.20').withNetwork(network).withCommand(['sleep', '300']).start());
      const r = await client.exec(['wget', '-qO-', 'http://web/']);
      assert.match(r.output, /nginx/i);
    } finally {
      for (const c of started.splice(-2)) await c.stop().catch(() => {});
      await network.stop();
    }
  });

  it('waits for a healthcheck and for an HTTP endpoint', async () => {
    const healthy = keep(await new GenericContainer('alpine:3.20')
      .withCommand(['sh', '-c', 'sleep 2; touch /ready; sleep 300'])
      .withHealthCheck({ test: ['CMD-SHELL', 'test -f /ready'], interval: 500, timeout: 1000, retries: 30 })
      .withWaitStrategy(Wait.forHealthCheck())
      .start());
    assert.ok(healthy.getId());
    const web = keep(await new GenericContainer('nginx:alpine').withExposedPorts(80)
      .withWaitStrategy(Wait.forHttp('/', 80).forStatusCode(200)).start());
    assert.ok(web.getMappedPort(80) > 0);
  });

  it('builds an image from a build file and runs it', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-dock-build-'));
    fs.writeFileSync(path.join(dir, BUILD_FILE), 'FROM alpine:3.20\nRUN echo built-by-testcontainers > /msg\nCMD ["sh", "-c", "cat /msg; sleep 300"]\n');
    const image = await GenericContainer[TC_FROM_BUILD_FILE](dir).build('dock-tc-build:1', { deleteOnExit: false });
    const c = keep(await image.withWaitStrategy(Wait.forLogMessage('built-by-testcontainers')).start());
    assert.ok(c.getId());
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('restarts a container and keeps the port mapping working', async () => {
    const c = keep(await new GenericContainer('redis:7-alpine').withExposedPorts(6379).start());
    await c.restart();
    assert.match(await talk(c.getHost(), c.getMappedPort(6379), 'PING\r\n'), /^\+PONG/);
  });
});
