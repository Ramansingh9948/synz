// tests/ecosystem/engine-cli.test.mjs — the engine CLI and the compose binary, unmodified, on dock.
// Skipped when they are not installed.

import { ENGINE_CLI, COMPOSE_CLI, BUILD_FILE } from './env.mjs';
import { describe, it, after } from 'node:test';
import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

const has = bin => spawnSync(bin, ['version'], { encoding: 'utf8' }).status === 0;
const engine = (args, input) => {
  const r = spawnSync(ENGINE_CLI, args, { encoding: 'utf8', input, timeout: 600000 });
  return { code: r.status, out: (r.stdout || '') + (r.stderr || '') };
};
const dirs = [];
const tmp = () => { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'eng-dock-')); dirs.push(d); return d; };
after(() => {
  engine(['rm', '-f', 'dk-eco-cp']);
  engine(['rmi', '-f', 'dk-eco:outside', 'dk-eco:features']);
  for (const d of dirs) fs.rmSync(d, { recursive: true, force: true });
});

describe('engine CLI on dock', { skip: !has(ENGINE_CLI) && 'engine CLI not installed' }, () => {
  it('builds with a build file outside the context (what Dev Containers does)', () => {
    const d = tmp();
    fs.mkdirSync(path.join(d, 'ctx'));
    fs.mkdirSync(path.join(d, 'elsewhere'));
    fs.writeFileSync(path.join(d, 'ctx', 'a.txt'), 'outside-ok\n');
    fs.writeFileSync(path.join(d, 'elsewhere', BUILD_FILE), 'FROM alpine:3.20\nCOPY a.txt /a\nCMD ["cat", "/a"]\n');
    const b = engine(['build', '-q', '-t', 'dk-eco:outside', '-f', path.join(d, 'elsewhere', BUILD_FILE), path.join(d, 'ctx')]);
    assert.strictEqual(b.code, 0, b.out);
    assert.match(engine(['run', '--rm', 'dk-eco:outside']).out, /outside-ok/);
  });

  it('builds RUN --mount=type=cache and COPY heredocs', () => {
    const d = tmp();
    fs.writeFileSync(path.join(d, BUILD_FILE),
      'FROM alpine:3.20\nRUN --mount=type=cache,target=/cache echo cached > /x\nCOPY <<EOF /y\nheredoc-ok\nEOF\nCMD ["cat", "/x", "/y"]\n');
    const b = engine(['build', '-q', '-t', 'dk-eco:features', d]);
    assert.strictEqual(b.code, 0, b.out);
    const out = engine(['run', '--rm', 'dk-eco:features']).out;
    assert.match(out, /cached/);
    assert.match(out, /heredoc-ok/);
  });

  it('cp in and out, exec, stats, inspect', () => {
    const d = tmp();
    fs.writeFileSync(path.join(d, 'in.txt'), 'cp-in-ok');
    assert.strictEqual(engine(['run', '-d', '--name', 'dk-eco-cp', 'alpine:3.20', 'sleep', '300']).code, 0);
    assert.strictEqual(engine(['cp', path.join(d, 'in.txt'), 'dk-eco-cp:/tmp/in.txt']).code, 0);
    assert.match(engine(['exec', 'dk-eco-cp', 'cat', '/tmp/in.txt']).out, /cp-in-ok/);
    engine(['exec', 'dk-eco-cp', 'sh', '-c', 'echo cp-out-ok > /tmp/out.txt']);
    assert.strictEqual(engine(['cp', 'dk-eco-cp:/tmp/out.txt', path.join(d, 'out.txt')]).code, 0);
    assert.strictEqual(fs.readFileSync(path.join(d, 'out.txt'), 'utf8').trim(), 'cp-out-ok');
    assert.match(engine(['stats', '--no-stream', '--format', '{{.Name}} {{.PIDs}}', 'dk-eco-cp']).out, /dk-eco-cp \d+/);
    assert.match(engine(['inspect', '-f', '{{.State.Status}}', 'dk-eco-cp']).out, /running/);
  });

  it('runs an amd64 image on any machine', () => {
    assert.match(engine(['run', '--rm', '--platform', 'linux/amd64', 'alpine:3.20', 'uname', '-m']).out, /x86_64/);
  });
});

describe('compose on dock', { skip: !has(COMPOSE_CLI) && 'compose binary not installed' }, () => {
  it('starts after a healthcheck and reaches services by name', () => {
    const d = tmp();
    fs.writeFileSync(path.join(d, 'compose.yaml'), [
      'services:',
      '  web:',
      '    image: nginx:alpine',
      '    healthcheck: { test: ["CMD-SHELL", "wget -qO- http://127.0.0.1/ >/dev/null"], interval: 1s, retries: 30 }',
      '  probe:',
      '    image: alpine:3.20',
      '    command: ["sh", "-c", "wget -qO- http://web/ | grep -q nginx"]',
      '    depends_on: { web: { condition: service_healthy } }',
    ].join('\n') + '\n');
    const f = ['-f', path.join(d, 'compose.yaml'), '-p', 'dkeco'];
    try {
      const r = spawnSync(COMPOSE_CLI, [...f, 'up', '--abort-on-container-exit', '--exit-code-from', 'probe'], { encoding: 'utf8', timeout: 600000 });
      assert.strictEqual(r.status, 0, (r.stderr || r.stdout).split('\n').slice(-6).join('\n'));
    } finally {
      spawnSync(COMPOSE_CLI, [...f, 'down', '-v']);
    }
  });
});
