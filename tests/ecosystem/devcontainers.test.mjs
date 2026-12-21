// tests/ecosystem/devcontainers.test.mjs — the Dev Containers CLI (what VS Code
// and Codespaces-style tools run), unmodified, on dock.
//
// The Dev Containers CLI drives the engine CLI binary on PATH, so this also
// checks that binary against dock for inspect/run/exec/build/labels.

import { ENGINE_CLI, BUILD_FILE, BUILD_FILE_KEY } from './env.mjs';
import { describe, it, after } from 'node:test';
import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const CLI = path.join(here, 'node_modules', '@devcontainers', 'cli', 'devcontainer.js');
const folders = [];

function devcontainer(args) {
  const r = spawnSync(process.execPath, [CLI, ...args], { encoding: 'utf8', timeout: 600000 });
  return { code: r.status, out: r.stdout || '', err: r.stderr || '' };
}

function project(files) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dc-dock-'));
  for (const [name, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, name)), { recursive: true });
    fs.writeFileSync(path.join(dir, name), text);
  }
  folders.push(dir);
  return dir;
}

function up(dir) {
  const r = devcontainer(['up', '--workspace-folder', dir]);
  const last = r.out.trim().split('\n').pop();
  let result = null;
  try { result = JSON.parse(last); } catch (_) {}
  assert.ok(result && result.outcome === 'success', `devcontainer up failed (exit ${r.code}): ${(r.err || r.out).trim().split('\n').slice(-8).join(' | ')}`);
  return result;
}

const exec = (dir, cmd) => devcontainer(['exec', '--workspace-folder', dir, 'sh', '-c', cmd]);

after(() => {
  for (const dir of folders) {
    const ids = spawnSync(ENGINE_CLI, ['ps', '-aq', '--filter', `label=devcontainer.local_folder=${dir}`], { encoding: 'utf8' }).stdout.trim();
    if (ids) spawnSync(ENGINE_CLI, ['rm', '-f', ...ids.split('\n')]);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('dev containers on dock', () => {
  it('image-based: workspace mounted, containerEnv, postCreateCommand, remoteUser', () => {
    const dir = project({
      '.devcontainer/devcontainer.json': JSON.stringify({
        image: 'node:22-alpine',
        containerEnv: { DOCK_DC: 'env-ok' },
        postCreateCommand: 'echo post-create-ran > /tmp/post-create',
        remoteUser: 'node',
      }),
      'hello.txt': 'workspace-mounted',
    });
    const res = up(dir);
    const r = exec(dir, `cat ${res.remoteWorkspaceFolder}/hello.txt; echo; echo $DOCK_DC; cat /tmp/post-create; id -un`);
    assert.strictEqual(r.code, 0, r.err);
    assert.match(r.out, /workspace-mounted/);
    assert.match(r.out, /env-ok/);
    assert.match(r.out, /post-create-ran/);
    assert.match(r.out, /^node$/m);
  });

  it('writes from the container land in the project folder', () => {
    const dir = project({ '.devcontainer/devcontainer.json': JSON.stringify({ image: 'alpine:3.20', overrideCommand: true }) });
    const res = up(dir);
    const r = exec(dir, `echo from-devcontainer > ${res.remoteWorkspaceFolder}/out.txt`);
    assert.strictEqual(r.code, 0, r.err);
    assert.strictEqual(fs.readFileSync(path.join(dir, 'out.txt'), 'utf8').trim(), 'from-devcontainer');
  });

  it('applies a local Dev Container Feature (install.sh, options, containerEnv)', () => {
    const dir = project({
      '.devcontainer/devcontainer.json': JSON.stringify({ image: 'alpine:3.20', features: { './hello': { greeting: 'feature-ok' } } }),
      '.devcontainer/hello/devcontainer-feature.json': JSON.stringify({
        id: 'hello', version: '1.0.0', name: 'hello',
        options: { greeting: { type: 'string', default: 'hi' } },
        containerEnv: { HELLO_FEATURE: 'env-from-feature' },
      }),
      '.devcontainer/hello/install.sh': '#!/bin/sh\nset -e\necho "$GREETING" > /usr/local/share/hello.txt\n',
    });
    fs.chmodSync(path.join(dir, '.devcontainer/hello/install.sh'), 0o755);
    up(dir);
    const r = exec(dir, 'cat /usr/local/share/hello.txt; echo $HELLO_FEATURE');
    assert.strictEqual(r.code, 0, r.err);
    assert.match(r.out, /feature-ok/);
    assert.match(r.out, /env-from-feature/);
  });

  it('build-file-based: builds, then a second up reuses the container', () => {
    const dir = project({
      '.devcontainer/devcontainer.json': JSON.stringify({ build: { [BUILD_FILE_KEY]: BUILD_FILE, args: { GREETING: 'built-ok' } } }),
      [`.devcontainer/${BUILD_FILE}`]: 'FROM alpine:3.20\nARG GREETING\nRUN echo "$GREETING" > /greeting\n',
    });
    const first = up(dir);
    const r = exec(dir, 'cat /greeting');
    assert.strictEqual(r.code, 0, r.err);
    assert.match(r.out, /built-ok/);
    const second = up(dir);
    assert.strictEqual(second.containerId, first.containerId, 'second up should reuse the running container');
  });
});
