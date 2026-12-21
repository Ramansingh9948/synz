'use strict';

// Offline tests for the dock CI runner: workflow parsing, expressions, matrix,
// runner/image selection and the GITHUB_ENV-style files. Nothing here needs the daemon.

const { describe, it } = require('node:test');
const assert = require('node:assert');

const W = require('../src/dock/ci/workflow');
const { parseKeyFile, shellArgv } = require('../src/dock/ci/runner');

const ctx = (vars = {}, status = 'success') => ({ vars: { matrix: { node: '20.x', arch: 'arm64' }, env: { NODE_ENV: 'test' }, github: { ref: 'refs/heads/main', event_name: 'workflow_dispatch' }, ...vars }, status });

describe('ci expressions', () => {
  it('reads contexts, compares loosely and calls functions', () => {
    assert.strictEqual(W.interpolate('node ${{ matrix.node }} on ${{ matrix.arch }}', ctx()), 'node 20.x on arm64');
    assert.strictEqual(W.interpolate('${{ github.ref == \'refs/heads/MAIN\' }}', ctx()), true);
    assert.strictEqual(W.interpolate("${{ contains('linux-arm64', 'ARM') && startsWith(env.NODE_ENV, 'te') }}", ctx()), true);
    assert.strictEqual(W.interpolate("${{ format('{0}-{1}', matrix.node, 'x') }}", ctx()), '20.x-x');
    assert.strictEqual(W.interpolate('${{ matrix.missing || \'fallback\' }}', ctx()), 'fallback');
    assert.strictEqual(W.interpolate("${{ fromJSON('[1,2]')[1] }}", ctx()), 2);
    assert.throws(() => W.evaluate('nosuch()', ctx()), /unknown function/);
  });

  it('applies if: like the hosted runners (success() implied unless a status function is used)', () => {
    assert.strictEqual(W.condition(undefined, ctx({}, 'success')), true);
    assert.strictEqual(W.condition(undefined, ctx({}, 'failure')), false);
    assert.strictEqual(W.condition('always()', ctx({}, 'failure')), true);
    assert.strictEqual(W.condition('${{ failure() }}', ctx({}, 'failure')), true);
    assert.strictEqual(W.condition("github.ref == 'refs/heads/main'", ctx({}, 'failure')), false);
    assert.strictEqual(W.condition("github.event_name == 'push'", ctx()), false);
    assert.strictEqual(W.condition('!cancelled()', ctx({}, 'failure')), true);
  });
});

describe('ci matrix', () => {
  it('expands axes, applies exclude, extends and adds with include', () => {
    const legs = W.expandMatrix({
      node: [18, 20], arch: ['amd64', 'arm64'],
      exclude: [{ node: 18, arch: 'arm64' }],
      include: [{ node: 20, experimental: true }, { node: 22, arch: 'amd64' }],
    });
    assert.deepStrictEqual(legs, [
      { node: 18, arch: 'amd64' },
      { node: 20, arch: 'amd64', experimental: true },
      { node: 20, arch: 'arm64', experimental: true },
      { node: 22, arch: 'amd64' },
    ]);
    assert.deepStrictEqual(W.expandMatrix(undefined), [{}]);
    assert.deepStrictEqual(W.expandMatrix({ include: [{ a: 1 }] }), [{ a: 1 }]);
  });
});

describe('ci runners and images', () => {
  it('maps runs-on and platform to an OS and a CPU', () => {
    assert.deepStrictEqual(W.runnerFor('ubuntu-latest'), { os: 'linux', arch: null, label: 'ubuntu-latest' });
    assert.strictEqual(W.runnerFor('ubuntu-24.04-arm').arch, 'arm64');
    assert.strictEqual(W.runnerFor(['self-hosted', 'linux', 'x64']).arch, 'amd64');
    assert.strictEqual(W.runnerFor('ubuntu-latest', 'linux/arm64').arch, 'arm64');
    assert.strictEqual(W.runnerFor('macos-14').os, 'macos');
    assert.strictEqual(W.runnerFor('windows-latest').os, 'windows');
    assert.strictEqual(W.runnerFor('ubuntu-latest').arch, null, 'a word like "farm" must not read as arm');
  });

  it('picks the image a setup action asks for', () => {
    assert.strictEqual(W.imageFromSetup({ uses: 'actions/setup-node@v4', with: { 'node-version': '18.x' } }), 'node:18-bookworm');
    assert.strictEqual(W.imageFromSetup({ uses: 'actions/setup-node@v4', with: { 'node-version': 'lts/*' } }), 'node:lts-bookworm');
    assert.strictEqual(W.imageFromSetup({ uses: 'actions/setup-python@v5', with: { 'python-version': '3.12' } }), 'python:3.12-bookworm');
    assert.strictEqual(W.imageFromSetup({ uses: 'actions/setup-go@v5', with: { 'go-version': '1.22' } }), 'golang:1.22-bookworm');
    assert.strictEqual(W.imageFromSetup({ uses: 'actions/setup-java@v4', with: { 'java-version': '17' } }), 'eclipse-temurin:17-jdk');
    assert.strictEqual(W.imageFromSetup({ uses: 'actions/checkout@v4' }), null);
  });

  it('turns service options into a healthcheck and env', () => {
    const o = W.parseServiceOptions(`--health-cmd "mongosh --eval 'db.runCommand({ ping: 1 })'" --health-interval 10s --health-timeout 5s --health-retries 5 -e A=1`);
    assert.deepStrictEqual(o.Healthcheck, { Test: ['CMD-SHELL', "mongosh --eval 'db.runCommand({ ping: 1 })'"], Interval: 10e9, Timeout: 5e9, Retries: 5 });
    assert.deepStrictEqual(o.Env, ['A=1']);
  });
});

describe('ci workflow files', () => {
  it('reads jobs, needs and steps, and rejects unknown needs and cycles', () => {
    const wf = W.parseWorkflow(`
name: t
env: { A: '1' }
jobs:
  build:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - run: echo hi
        continue-on-error: true
  deploy:
    needs: build
    if: github.ref == 'refs/heads/main'
    runs-on: ubuntu-latest
    steps: [{ run: make deploy, id: d }]
`);
    assert.deepStrictEqual(Object.keys(wf.jobs), ['build', 'deploy']);
    assert.deepStrictEqual(wf.jobs.deploy.needs, ['build']);
    assert.strictEqual(W.stepName(wf.jobs.build.steps[1]), 'Run echo hi');
    assert.strictEqual(wf.jobs.build.steps[1].continueOnError, true);
    assert.throws(() => W.parseWorkflow('jobs: { a: { needs: x, steps: [] } }'), /needs x/);
    assert.throws(() => W.parseWorkflow('jobs: { a: { needs: b, steps: [] }, b: { needs: a, steps: [] } }'), /cycle/);
  });

  it('reads GITHUB_ENV / GITHUB_OUTPUT lines and heredocs', () => {
    assert.deepStrictEqual(parseKeyFile('A=1\nB=x=y\nMULTI<<EOF\nline 1\nline 2\nEOF\n'), { A: '1', B: 'x=y', MULTI: 'line 1\nline 2' });
  });

  it('runs steps with bash -eo pipefail when the image has bash, else sh -e', () => {
    assert.deepStrictEqual(shellArgv('bash', 'x').slice(0, 5), ['bash', '--noprofile', '--norc', '-eo', 'pipefail']);
    assert.deepStrictEqual(shellArgv('sh', 'x'), ['sh', '-e', '-c', 'x']);
    const auto = shellArgv(undefined, 'echo hi');
    assert.strictEqual(auto[0], 'sh');
    assert.strictEqual(auto[auto.length - 1], 'echo hi');
  });
});

describe('ci actions', () => {
  const A = require('../src/dock/ci/actions');
  const fs = require('node:fs');
  const os = require('node:os');
  const path = require('node:path');

  it('reads uses: remote, local and image actions, and refuses paths that escape', () => {
    assert.deepStrictEqual(A.parseUses('actions/github-script@v7'), { kind: 'remote', owner: 'actions', repo: 'github-script', sub: '', ref: 'v7' });
    assert.deepStrictEqual(A.parseUses('org/mono/tools/lint@release/2.x'), { kind: 'remote', owner: 'org', repo: 'mono', sub: 'tools/lint', ref: 'release/2.x' });
    assert.deepStrictEqual(A.parseUses('./.github/actions/greet'), { kind: 'local', rel: '.github/actions/greet' });
    assert.deepStrictEqual(A.parseUses('docker://alpine:3.20'), { kind: 'docker', image: 'alpine:3.20' });
    assert.throws(() => A.parseUses('actions/checkout'), /needs a version/);
    assert.throws(() => A.parseUses('../x@v1'), /cannot read/);
    assert.throws(() => A.parseUses('a/b/../../c@v1'), /cannot read/);
    assert.throws(() => A.parseUses('a/b@../v1'), /cannot read/);
    assert.throws(() => A.parseUses('./../outside'), /leaves the project/);
  });

  it('turns defaults and with: into INPUT_ variables and reports missing required inputs', () => {
    const def = { inputs: { 'who-to-greet': { default: 'World' }, token: { default: '${{ github.token }}' }, 'max retries': { required: true } } };
    const r = A.actionInputs(def, { 'who-to-greet': 'dock', extra: 3 }, v => v.replace('${{ github.token }}', 'tok'));
    assert.deepStrictEqual(r.inputs, { 'who-to-greet': 'dock', token: 'tok', extra: '3' });
    assert.strictEqual(r.env['INPUT_WHO-TO-GREET'], 'dock');
    assert.strictEqual(r.env.INPUT_TOKEN, 'tok');
    assert.deepStrictEqual(r.missing, ['max retries']);
  });

  it('parses workflow commands with escaped data and properties', () => {
    assert.deepStrictEqual(A.parseCommand('::set-output name=a%3Ab::line1%0Aline2'), { cmd: 'set-output', props: { name: 'a:b' }, value: 'line1\nline2' });
    const c = A.parseCommand('::error file=app.js,line=4::bad %25 thing');
    assert.strictEqual(c.cmd, 'error');
    assert.deepStrictEqual(c.props, { file: 'app.js', line: '4' });
    assert.strictEqual(c.value, 'bad % thing');
    assert.strictEqual(A.parseCommand('::add-mask::s3cret').value, 's3cret');
    assert.strictEqual(A.parseCommand('plain output'), null);
    assert.strictEqual(A.parseCommand(':: not a command'), null);
  });

  it('hashFiles and artifacts match globs, folders and negations', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tnc-ci-'));
    try {
      for (const f of ['package-lock.json', 'web/package-lock.json', 'dist/a.js', 'dist/sub/b.js', 'dist/skip.map', '.git/HEAD']) {
        fs.mkdirSync(path.dirname(path.join(root, f)), { recursive: true });
        fs.writeFileSync(path.join(root, f), f);
      }
      assert.deepStrictEqual(A.matchFiles(root, '**/package-lock.json'), ['package-lock.json', 'web/package-lock.json']);
      assert.deepStrictEqual(A.matchFiles(root, 'dist\n!dist/*.map'), ['dist/a.js', 'dist/sub/b.js']);
      const h = A.hashFiles(root, ['**/package-lock.json']);
      assert.match(h, /^[0-9a-f]{64}$/);
      assert.strictEqual(A.hashFiles(root, ['nothing/**']), '');
      fs.writeFileSync(path.join(root, 'web/package-lock.json'), 'changed');
      assert.notStrictEqual(A.hashFiles(root, ['**/package-lock.json']), h);

      const one = path.join(root, '.out1');
      assert.strictEqual(A.saveArtifact(root, 'dist', one), 3);           // a folder: its contents
      assert.ok(fs.existsSync(path.join(one, 'sub/b.js')));
      const two = path.join(root, '.out2');
      assert.strictEqual(A.saveArtifact(root, 'dist/**/*.js\npackage-lock.json', two), 3);   // globs: workspace paths
      assert.ok(fs.existsSync(path.join(two, 'dist/sub/b.js')));
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('splits docker:// args like a shell would', () => {
    assert.deepStrictEqual(A.splitArgs(`sh -c 'echo "hi there"' ""`), ['sh', '-c', 'echo "hi there"', '']);
  });
});
