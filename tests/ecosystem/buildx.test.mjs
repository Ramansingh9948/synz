// tests/ecosystem/buildx.test.mjs — buildx (its engine driver) and BuildKit-mode builds
// through the engine CLI, unmodified, on dock.
//
// The pinned buildx plugin goes into a private CLI config folder under .cache/,
// so the user's own configuration is never touched.

import { ENGINE_CLI, CONFIG_VAR, BUILDX_REPO, BUILD_FILE } from './env.mjs';
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const BUILDX = 'v0.37.2';
const SUMS = {
  'darwin-arm64': '149e6a006edaa430f297b2bdcf65baaa6d7ee5ccfc7aa67dd50ce1c2b1db47e2',
  'darwin-amd64': '91cfde39945b0a76f0320db72d16f22ddf320da1d7a967b6871369041577cb88',
  'linux-arm64': 'efa38cb7aa7db2dbb9ad049b00b0a9737f66f033626177b5a4e845184ad7ab29',
  'linux-amd64': '982ca20490b45ed1ec8d99795974d3d874a358f75938c9c237305010e6b7e548',
};
const platform = `${process.platform}-${process.arch === 'x64' ? 'amd64' : process.arch}`;
const config = path.join(here, '.cache', 'cli-config');
const plugin = path.join(config, 'cli-plugins', `${ENGINE_CLI}-buildx`);

const hasCli = spawnSync(ENGINE_CLI, ['--version']).status === 0;
const env = { ...process.env, [CONFIG_VAR]: config };
const engine = (args, opts = {}) => {
  const r = spawnSync(ENGINE_CLI, args, { encoding: 'utf8', timeout: 600000, env: { ...env, ...(opts.env || {}) }, input: opts.input });
  return { code: r.status, out: (r.stdout || '') + (r.stderr || '') };
};
const tail = r => r.out.trim().split('\n').slice(-8).join('\n');
const dirs = [];
const tmp = files => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'bx-dock-'));
  for (const [n, t] of Object.entries(files)) { fs.mkdirSync(path.dirname(path.join(d, n)), { recursive: true }); fs.writeFileSync(path.join(d, n), t); }
  dirs.push(d);
  return d;
};

async function ensureBuildx() {
  if (fs.existsSync(plugin)) return;
  const sum = SUMS[platform];
  if (!sum) throw new Error(`no pinned buildx for ${platform}`);
  const res = await fetch(`${BUILDX_REPO}/${BUILDX}/buildx-${BUILDX}.${platform}`);
  if (!res.ok) throw new Error(`buildx download: HTTP ${res.status}`);
  const buf = Buffer.from(await res.arrayBuffer());
  const got = crypto.createHash('sha256').update(buf).digest('hex');
  if (got !== sum) throw new Error(`buildx sha256 mismatch: ${got}`);
  fs.mkdirSync(path.dirname(plugin), { recursive: true });
  fs.writeFileSync(plugin, buf, { mode: 0o755 });
}

describe('buildx on dock', { skip: !hasCli && 'engine CLI not installed' }, () => {
  before(ensureBuildx);
  after(() => {
    engine(['rmi', '-f', 'dk-bx:multi', 'dk-bx:plain', 'dk-bx:secret', 'dk-bx:outside']);
    for (const d of dirs) fs.rmSync(d, { recursive: true, force: true });
  });

  it('the engine driver sees a BuildKit worker', () => {
    const r = engine(['buildx', 'inspect', '--bootstrap']);
    assert.strictEqual(r.code, 0, tail(r));
    assert.match(r.out, new RegExp(`Driver:\\s+${ENGINE_CLI}\\b`));
    assert.match(r.out, /BuildKit version:\s+v\d/);
  });

  it('buildx build --load: multi-stage, cache mount, heredoc; the image runs', () => {
    const d = tmp({ [BUILD_FILE]: [
      'FROM alpine:3.20 AS build',
      'RUN --mount=type=cache,target=/var/cache/x echo cached > /var/cache/x/c && cp /var/cache/x/c /built',
      'FROM alpine:3.20',
      'COPY --from=build /built /built',
      'COPY <<EOF /hello',
      'heredoc-ok',
      'EOF',
      'CMD ["sh", "-c", "cat /built /hello"]',
    ].join('\n') + '\n' });
    const b = engine(['buildx', 'build', '--load', '-t', 'dk-bx:multi', d]);
    assert.strictEqual(b.code, 0, tail(b));
    const r = engine(['run', '--rm', 'dk-bx:multi']);
    assert.match(r.out, /cached/);
    assert.match(r.out, /heredoc-ok/);
  });

  it('a plain CLI build uses BuildKit and the image id it prints is usable', () => {
    const d = tmp({ [BUILD_FILE]: 'FROM alpine:3.20\nRUN echo plain > /p\nCMD ["cat", "/p"]\n' });
    const iid = path.join(d, 'iid');
    const b = engine(['build', '--iidfile', iid, '-t', 'dk-bx:plain', d]);
    assert.strictEqual(b.code, 0, tail(b));
    assert.doesNotMatch(b.out, /legacy builder is deprecated/);
    const id = fs.readFileSync(iid, 'utf8').trim();
    assert.match(id, /^sha256:[0-9a-f]{64}$/);
    assert.match(engine(['run', '--rm', id]).out, /plain/);
  });

  it('build secrets reach RUN without landing in the image', () => {
    const d = tmp({ [BUILD_FILE]: 'FROM alpine:3.20\nRUN --mount=type=secret,id=tok sh -c \'test "$(cat /run/secrets/tok)" = s3cret && echo secret-ok > /ok\'\nCMD ["cat", "/ok"]\n', 'tok.txt': 's3cret' });
    const b = engine(['buildx', 'build', '--load', '--secret', `id=tok,src=${path.join(d, 'tok.txt')}`, '-t', 'dk-bx:secret', d]);
    assert.strictEqual(b.code, 0, tail(b));
    assert.match(engine(['run', '--rm', 'dk-bx:secret']).out, /secret-ok/);
    const h = engine(['run', '--rm', 'dk-bx:secret', 'sh', '-c', 'ls /run/secrets 2>/dev/null | wc -l']);
    assert.match(h.out.trim(), /^0$/);
  });

  it('a build file outside the context and build args', () => {
    const d = tmp({ 'ctx/a.txt': 'ctx-file\n', [`elsewhere/${BUILD_FILE}`]: 'FROM alpine:3.20\nARG WHO\nCOPY a.txt /a\nRUN echo "$WHO" >> /a\nCMD ["cat", "/a"]\n' });
    const b = engine(['buildx', 'build', '--load', '--build-arg', 'WHO=arg-ok', '-f', path.join(d, 'elsewhere', BUILD_FILE), '-t', 'dk-bx:outside', path.join(d, 'ctx')]);
    assert.strictEqual(b.code, 0, tail(b));
    const out = engine(['run', '--rm', 'dk-bx:outside']).out;
    assert.match(out, /ctx-file/);
    assert.match(out, /arg-ok/);
  });

  it('forwards an ssh agent into RUN --mount=type=ssh (--ssh default)', () => {
    const d = tmp({ [BUILD_FILE]: 'FROM alpine:3.20\nRUN --mount=type=ssh test -S "$SSH_AUTH_SOCK" && echo ssh-ok\n' });
    const sock = path.join(d, 'agent.sock');
    const agent = spawnSync('ssh-agent', ['-a', sock], { encoding: 'utf8' });
    const pid = /SSH_AGENT_PID=(\d+)/.exec(agent.stdout || '')?.[1];
    assert.ok(pid, `ssh-agent did not start: ${agent.stderr}`);
    try {
      const b = engine(['buildx', 'build', '--progress', 'plain', '--no-cache', '--ssh', 'default', d], { env: { SSH_AUTH_SOCK: sock } });
      assert.strictEqual(b.code, 0, tail(b));
      assert.match(b.out, /ssh-ok/);
    } finally {
      process.kill(Number(pid));
    }
  });

  it('a failing RUN fails the build with its exit code', () => {
    const d = tmp({ [BUILD_FILE]: 'FROM alpine:3.20\nRUN exit 7\n' });
    const b = engine(['buildx', 'build', d]);
    assert.notStrictEqual(b.code, 0);
    assert.match(b.out, /exit code: 7/);
  });

  it('cache usage and prune', () => {
    assert.strictEqual(engine(['buildx', 'du']).code, 0);
    assert.strictEqual(engine(['buildx', 'prune', '-f', '--filter', 'until=1h']).code, 0);
  });
});
