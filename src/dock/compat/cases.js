/*
  src/dock/compat/cases.js — SYNZ Engine API compatibility scoreboard.

  Each case is a request existing clients (CLIs, compose, SDKs) really make, tagged
  with the roadmap phase that must make it pass. Cases with phase <= the
  current PHASE are required; later ones are reported as "pending".

  Scope is decided here, not by feature lists: if a case is not in this file,
  dock does not claim it.
*/

'use strict';

const { PATH_STAT_HEADER, BUILD_FILE, HOST_ALIAS, ENGINE_SOCKET, ENGINE_CLI, ENGINE_CLI_IMAGE } = require('../api/wire');


const isJson = res => res.body && typeof res.body === 'object';
const status = code => res => res.status === code || `HTTP ${res.status}, expected ${code}`;

// API cases: raw HTTP requests, exactly as clients send them.
const API_CASES = [
  // ── P0: daemon, negotiation, introspection ───────────────────────────────
  { id: 'ping',              phase: 'P0', area: 'system', req: ['GET',  '/_ping'],
    check: res => (res.status === 200 && res.body === 'OK' && res.headers['api-version'] !== undefined) || 'ping must return OK with Api-Version header' },
  { id: 'ping-head',         phase: 'P0', area: 'system', req: ['HEAD', '/_ping'], check: status(200) },
  { id: 'version',           phase: 'P0', area: 'system', req: ['GET',  '/version'],
    check: res => (res.status === 200 && isJson(res) && res.body.ApiVersion && res.body.Os === 'linux') || 'version body incomplete' },
  { id: 'version-prefixed',  phase: 'P0', area: 'system', req: ['GET',  '/v1.43/version'], check: status(200) },
  { id: 'version-too-new',   phase: 'P0', area: 'system', req: ['GET',  '/v9.99/version'],
    check: res => (res.status === 400 && /too new/.test(res.body?.message || '')) || 'too-new client must get 400' },
  { id: 'info',              phase: 'P0', area: 'system', req: ['GET',  '/info'],
    check: res => (res.status === 200 && Number.isInteger(res.body?.Containers) && !!res.body?.Swarm) || 'info body incomplete' },
  { id: 'unimplemented-501', phase: 'P0', area: 'system', req: ['GET',  '/swarm'],
    check: res => (res.status === 501 && typeof res.body?.message === 'string') || 'unimplemented endpoints must return 501 + JSON message' },

  // ── P1: core container lifecycle on Linux ────────────────────────────────
  { id: 'containers-list',   phase: 'P1', area: 'container', req: ['GET',  '/containers/json?all=1'], check: status(200) },
  { id: 'images-list',       phase: 'P1', area: 'image',     req: ['GET',  '/images/json'],           check: status(200) },
  { id: 'image-pull',        phase: 'P1', area: 'image',     req: ['POST', '/images/create?fromImage=alpine&tag=3.20'], check: status(200) },
  { id: 'container-create',  phase: 'P1', area: 'container', req: ['POST', '/containers/create?name=dock-compat', { Image: 'alpine:3.20', Cmd: ['echo', 'hi'] }], check: status(201) },
  { id: 'container-start',   phase: 'P1', area: 'container', req: ['POST', '/containers/dock-compat/start'], check: status(204) },
  { id: 'container-wait',    phase: 'P1', area: 'container', req: ['POST', '/containers/dock-compat/wait'],  check: status(200) },
  { id: 'container-logs',    phase: 'P1', area: 'container', req: ['GET',  '/containers/dock-compat/logs?stdout=1'], check: status(200) },
  // ── P7: files, stats, commit, image archives (on the stopped dock-compat container) ──
  { id: 'archive-stat',      phase: 'P7', area: 'container', req: ['HEAD', '/containers/dock-compat/archive?path=/etc/alpine-release'],
    check: res => (res.status === 200 && !!res.headers[PATH_STAT_HEADER.toLowerCase()]) || `HTTP ${res.status}, expected 200 with a path-stat header` },
  { id: 'archive-get',       phase: 'P7', area: 'container', req: ['GET',  '/containers/dock-compat/archive?path=/etc/alpine-release'],
    check: res => (res.status === 200 && /x-tar/.test(res.headers['content-type'] || '') && /alpine-release/.test(res.body)) || `HTTP ${res.status}, expected a tar` },
  { id: 'archive-missing',   phase: 'P7', area: 'container', req: ['GET',  '/containers/dock-compat/archive?path=/no/such/file'], check: status(404) },
  { id: 'container-changes', phase: 'P7', area: 'container', req: ['GET',  '/containers/dock-compat/changes'], check: status(200) },
  { id: 'container-export',  phase: 'P7', area: 'container', req: ['GET',  '/containers/dock-compat/export'],
    check: res => (res.status === 200 && /etc\/alpine-release/.test(res.body)) || `HTTP ${res.status}, expected the filesystem tar` },
  { id: 'container-stats',   phase: 'P7', area: 'container', req: ['GET',  '/containers/dock-compat/stats?stream=0'],
    check: res => (res.status === 200 && /"memory_stats"/.test(typeof res.body === 'string' ? res.body : JSON.stringify(res.body))) || `HTTP ${res.status}` },
  { id: 'commit',            phase: 'P7', area: 'image',     req: ['POST', '/commit?container=dock-compat&repo=dock-compat-commit&tag=api', {}],
    check: res => (res.status === 201 && /^sha256:/.test(res.body?.Id || '')) || `HTTP ${res.status}, expected 201 with an image Id` },
  { id: 'image-history',     phase: 'P7', area: 'image',     req: ['GET',  '/images/alpine:3.20/history'],
    check: res => (res.status === 200 && Array.isArray(res.body) && res.body.length > 0) || `HTTP ${res.status}` },
  { id: 'image-save',        phase: 'P7', area: 'image',     req: ['GET',  '/images/get?names=alpine:3.20'],
    check: res => (res.status === 200 && /manifest\.json/.test(res.body) && /oci-layout/.test(res.body)) || `HTTP ${res.status}, expected an image archive` },
  { id: 'metrics',           phase: 'P7', area: 'system',    req: ['GET',  '/metrics'],
    check: res => (res.status === 200 && /^dock_containers\{state="running"\} \d+$/m.test(res.body) && /# TYPE dock_api_requests_total counter/.test(res.body)) || `HTTP ${res.status}, expected Prometheus text` },
  { id: 'attach-ws-plain',   phase: 'P7', area: 'container', req: ['GET',  '/containers/dock-compat/attach/ws'],
    check: res => (res.status === 400 && /WebSocket/.test(res.body?.message || '')) || `HTTP ${res.status}, expected 400 without an upgrade` },
  { id: 'distribution',      phase: 'P7', area: 'registry',  req: ['GET',  '/distribution/alpine:3.20/json'],
    check: res => (res.status === 200 && /^sha256:/.test(res.body?.Descriptor?.digest || '') && Array.isArray(res.body?.Platforms) && res.body.Platforms.some(p => p.architecture === 'arm64')) || `HTTP ${res.status}, expected a descriptor and platforms` },
  { id: 'images-search',     phase: 'P7', area: 'registry',  req: ['GET',  '/images/search?term=alpine&limit=3'],
    check: res => (res.status === 200 && Array.isArray(res.body) && res.body.length > 0 && typeof res.body[0].name === 'string') || `HTTP ${res.status}, expected search results` },
  { id: 'manifest-push-missing', phase: 'P7', area: 'registry', req: ['POST', '/tnc/manifests/localhost:1/dock-compat-none:1/push', { Images: ['dock-compat-none:1'] }], check: status(404) },
  { id: 'container-remove',  phase: 'P1', area: 'container', req: ['DELETE', '/containers/dock-compat?force=1'], check: status(204) },
  { id: 'volumes-list',      phase: 'P1', area: 'volume',    req: ['GET',  '/volumes'],  check: status(200) },
  { id: 'networks-list',     phase: 'P1', area: 'network',   req: ['GET',  '/networks'], check: status(200) },
  { id: 'events',            phase: 'P1', area: 'system',    req: ['GET',  '/events?until=0'], check: status(200) },

  // ── P2: build, compose primitives ────────────────────────────────────────
  { id: 'network-create',    phase: 'P2', area: 'network',   req: ['POST', '/networks/create', { Name: 'dock-compat-net', Labels: { 'tnc.compose.project': 'compat' } }], check: status(201) },
  { id: 'network-remove',    phase: 'P2', area: 'network',   req: ['DELETE', '/networks/dock-compat-net'], check: status(204) },
  { id: 'system-df',         phase: 'P2', area: 'system',    req: ['GET',  '/system/df'], check: status(200) },
  // label-filtered, so the check never prunes the user's own stopped containers or volumes
  { id: 'containers-prune',  phase: 'P2', area: 'container', req: ['POST', `/containers/prune?filters=${encodeURIComponent('{"label":["tnc.compat=1"]}')}`], check: status(200) },
  { id: 'volumes-prune',     phase: 'P2', area: 'volume',    req: ['POST', `/volumes/prune?filters=${encodeURIComponent('{"label":["tnc.compat=1"]}')}`], check: status(200) },
  { id: 'auth-missing',      phase: 'P2', area: 'registry',  req: ['POST', '/auth', { serveraddress: 'localhost:1' }],
    check: res => (res.status === 400 && /required/.test(res.body?.message || '')) || 'login without credentials must get 400' },
  { id: 'image-push-missing', phase: 'P2', area: 'registry', req: ['POST', '/images/localhost:1/dock-compat-none/push?tag=1'], check: status(404) },
];

// CLI cases: the synz container commands against the same daemon.
// "{dir}" in argv is a temporary folder holding the case's files.
const CLI_CASES = [
  { id: 'cli-info',    phase: 'P0', argv: ['system', 'info'], expect: /dock \d/ },
  { id: 'cli-ps',      phase: 'P1', argv: ['ps', '-a'], expect: /CONTAINER ID/ },
  { id: 'cli-run',     phase: 'P1', argv: ['run', '--rm', 'alpine:3.20', 'echo', 'dock-ok'], expect: /dock-ok/ },
  { id: 'cli-exit',    phase: 'P1', argv: ['run', '--rm', 'alpine:3.20', 'sh', '-c', 'exit 3'], status: 3, expect: /^/ },
  { id: 'cli-port',    phase: 'P1', argv: ['run', '-d', '--name', 'dock-web', '-p', '18081:80', 'nginx:alpine'], expect: /^[0-9a-f]{12,}/m },
  { id: 'cli-exec',    phase: 'P1', argv: ['exec', 'dock-web', 'nginx', '-v'], expect: /nginx version/ },
  { id: 'cli-logs',    phase: 'P1', argv: ['logs', 'dock-web'], expect: /^/ },
  { id: 'cli-build',   phase: 'P2', argv: ['build', '-q', '-t', 'dock-compat-img:1', '{dir}'], files: { [BUILD_FILE]: 'FROM alpine:3.20 AS a\nRUN echo hi > /x\nFROM alpine:3.20\nCOPY --from=a /x /x\n' }, expect: /sha256:/, teardown: [['rmi', '-f', 'dock-compat-img:1']] },
  { id: 'cli-push',    phase: 'P2', argv: ['push', 'localhost:15001/dock-compat/app:1'], expect: /Pushed|Layer already exists/,
    setup: [['rm', '-f', 'dock-compat-registry'], ['run', '-d', '--name', 'dock-compat-registry', '-p', '15001:5000', 'registry:2'],
            ['run', '--rm', 'alpine:3.20', 'sleep', '2'],   // registry start-up
            ['tag', 'alpine:3.20', 'localhost:15001/dock-compat/app:1']],
    teardown: [['rmi', 'localhost:15001/dock-compat/app:1'], ['rm', '-f', 'dock-compat-registry']] },
  { id: 'cli-net-dns', phase: 'P2', argv: ['run', '--rm', '--network', 'dock-compat-net', 'alpine:3.20', 'sh', '-c', 'cat /etc/hosts | grep -c localhost'], expect: /^2$/m, setup: [['network', 'create', 'dock-compat-net']], teardown: [['network', 'rm', 'dock-compat-net']] },
  { id: 'cli-run-i',   phase: 'P2', argv: ['run', '--rm', '-i', 'alpine:3.20', 'cat'], stdin: 'stdin-ok\n', expect: /stdin-ok/ },
  { id: 'cli-health',  phase: 'P2', argv: ['run', '--rm', '--health-cmd', 'true', '--health-interval', '1s', 'alpine:3.20', 'sh', '-c', 'echo health-ok'], expect: /health-ok/ },
  // Limits are enforced by the kernel, not just stored: the container reads its own cgroup files
  // (private cgroup namespace) and a process over its memory limit is OOM-killed (exit 137).
  { id: 'cli-limits',  phase: 'P3', argv: ['run', '--rm', '-m', '64m', '--cpus', '0.5', '--pids-limit', '50', 'alpine:3.20', 'cat', '/sys/fs/cgroup/memory.max', '/sys/fs/cgroup/cpu.max', '/sys/fs/cgroup/pids.max'],
    expect: /^67108864\s+50000 100000\s+50\s*$/m },
  { id: 'cli-oom',     phase: 'P3', argv: ['run', '--rm', '-m', '32m', 'alpine:3.20', 'sh', '-c', 'tail /dev/zero'], status: 137, expect: /^/ },
  { id: 'cli-compose', phase: 'P3', argv: ['compose', '-f', '{dir}/compose.yaml', '-p', 'dockcompat', 'up', '-d', '--wait'],
    files: { 'compose.yaml': 'services:\n  web:\n    image: nginx:alpine\n    healthcheck: { test: ["CMD-SHELL", "wget -qO- http://127.0.0.1/ >/dev/null"], interval: 1s, retries: 30 }\n  probe:\n    image: alpine:3.20\n    command: ["sh", "-c", "wget -qO- http://web/ | grep -q nginx && sleep 300"]\n    depends_on: { web: { condition: service_healthy } }\n' },
    expect: /healthy/, teardown: [['compose', '-f', '{dir}/compose.yaml', '-p', 'dockcompat', 'down', '-v']] },
  // ── P7: cp, stats, top, pause, rename, update, run flags, build mounts/heredocs, images as files, compose extras
  { id: 'cli-cp-in',   phase: 'P7', argv: ['exec', 'dock-cp', 'cat', '/tmp/hello.txt'], files: { 'hello.txt': 'cp-in-ok\n' }, expect: /cp-in-ok/,
    setup: [['rm', '-f', 'dock-cp'], ['run', '-d', '--name', 'dock-cp', 'alpine:3.20', 'sleep', '300'], ['cp', '{dir}/hello.txt', 'dock-cp:/tmp/']] },
  { id: 'cli-cp-out',  phase: 'P7', argv: ['cp', 'dock-cp:/tmp/hello.txt', '-'], expect: /cp-in-ok/, teardown: [['rm', '-f', 'dock-cp']] },
  { id: 'cli-stats',   phase: 'P7', argv: ['stats', '--no-stream', 'dock-stats'], expect: /dock-stats\s+\d+\.\d+%/,
    setup: [['rm', '-f', 'dock-stats'], ['run', '-d', '--name', 'dock-stats', 'alpine:3.20', 'sleep', '300']] },
  { id: 'cli-top',     phase: 'P7', argv: ['top', 'dock-stats'], expect: /sleep 300/, teardown: [['rm', '-f', 'dock-stats']] },
  { id: 'cli-pause',   phase: 'P7', argv: ['ps', '-f', 'status=paused'], expect: /dock-pause/,
    setup: [['rm', '-f', 'dock-pause'], ['run', '-d', '--name', 'dock-pause', 'alpine:3.20', 'sleep', '300'], ['pause', 'dock-pause']],
    teardown: [['rm', '-f', 'dock-pause']] },
  { id: 'cli-rename',  phase: 'P7', argv: ['ps', '-a', '-f', 'name=dock-ren2'], expect: /dock-ren2/,
    setup: [['rm', '-f', 'dock-ren1', 'dock-ren2'], ['create', '--name', 'dock-ren1', 'alpine:3.20', 'true'], ['rename', 'dock-ren1', 'dock-ren2']],
    teardown: [['rm', '-f', 'dock-ren2']] },
  { id: 'cli-update',  phase: 'P7', argv: ['stats', '--no-stream', 'dock-upd'], expect: /\/ 67\.1MB/,
    setup: [['rm', '-f', 'dock-upd'], ['run', '-d', '--name', 'dock-upd', 'alpine:3.20', 'sleep', '300'], ['update', '--memory', '64m', 'dock-upd']],
    teardown: [['rm', '-f', 'dock-upd']] },
  { id: 'cli-init',    phase: 'P7', argv: ['run', '--rm', '--init', 'alpine:3.20', 'sh', '-c', 'tr "\\0" " " < /proc/1/cmdline'], expect: /tnc-init init/ },
  { id: 'cli-ulimit',  phase: 'P7', argv: ['run', '--rm', '--ulimit', 'nofile=1024:2048', 'alpine:3.20', 'sh', '-c', 'ulimit -n'], expect: /^1024$/m },
  { id: 'cli-dns',     phase: 'P7', argv: ['run', '--rm', '--dns', '9.9.9.9', '--dns-search', 'example.test', 'alpine:3.20', 'cat', '/etc/resolv.conf'],
    expect: /nameserver 9\.9\.9\.9[\s\S]*search example\.test/ },
  { id: 'cli-mount',   phase: 'P7', argv: ['run', '--rm', '--mount', 'type=tmpfs,target=/scratch', 'alpine:3.20', 'sh', '-c', 'grep " /scratch " /proc/mounts'], expect: /tmpfs/ },
  { id: 'cli-build-mounts', phase: 'P7', argv: ['build', '--no-cache', '-t', 'dock-compat-mounts:1', '--secret', 'id=tok,src={dir}/tok.txt', '{dir}'],
    files: {
      'tok.txt': 's3cret',
      'ctx.txt': 'bind-ok',
      [BUILD_FILE]: 'FROM alpine:3.20\nRUN --mount=type=cache,target=/cache echo x >> /cache/f && test -s /cache/f\n'
        + 'RUN --mount=type=secret,id=tok test "$(cat /run/secrets/tok)" = s3cret && echo secret-ok\n'
        + 'RUN --mount=type=bind,source=ctx.txt,target=/mnt/ctx.txt cat /mnt/ctx.txt\n'
        + 'RUN <<EOF\necho heredoc-ok > /hd\nEOF\nCOPY <<EOF /greeting\nhello-heredoc\nEOF\n'
        + 'RUN test ! -e /run/secrets/tok && test ! -e /cache/f && cat /hd /greeting\n',
    },
    expect: /secret-ok[\s\S]*bind-ok[\s\S]*heredoc-ok\s+hello-heredoc/, teardown: [['rmi', '-f', 'dock-compat-mounts:1']] },
  { id: 'cli-save-load', phase: 'P7', argv: ['load', '-i', '{dir}/a.tar'], files: { '.keep': '' }, expect: /Loaded image: alpine:3\.20/,
    setup: [['save', '-o', '{dir}/a.tar', 'alpine:3.20']] },
  { id: 'cli-commit',  phase: 'P7', argv: ['run', '--rm', 'dock-compat-commit:1', 'cat', '/c.txt'], expect: /committed/,
    setup: [['rm', '-f', 'dock-cm'], ['run', '--name', 'dock-cm', 'alpine:3.20', 'sh', '-c', 'echo committed > /c.txt'], ['commit', '-c', 'ENV X=1', 'dock-cm', 'dock-compat-commit:1']],
    teardown: [['rm', '-f', 'dock-cm'], ['rmi', '-f', 'dock-compat-commit:1']] },
  { id: 'cli-diff',    phase: 'P7', argv: ['diff', 'dock-df'], expect: /^A \/newfile$/m,
    setup: [['rm', '-f', 'dock-df'], ['run', '--name', 'dock-df', 'alpine:3.20', 'touch', '/newfile']], teardown: [['rm', '-f', 'dock-df']] },
  { id: 'cli-history', phase: 'P7', argv: ['image', 'history', 'alpine:3.20'], expect: /CREATED BY/ },
  { id: 'cli-import',  phase: 'P7', argv: ['run', '--rm', 'dock-compat-import:1', 'cat', '/etc/alpine-release'], files: { '.keep': '' }, expect: /^3\.20/m,
    setup: [['rm', '-f', 'dock-ex'], ['create', '--name', 'dock-ex', 'alpine:3.20', 'true'], ['container', 'export', '-o', '{dir}/fs.tar', 'dock-ex'],
            ['import', '-c', 'CMD ["sh"]', '{dir}/fs.tar', 'dock-compat-import:1']],
    teardown: [['rm', '-f', 'dock-ex'], ['rmi', '-f', 'dock-compat-import:1']] },
  { id: 'cli-compose-extends', phase: 'P7', argv: ['compose', '-f', '{dir}/compose.yaml', '-p', 'dockcompat2', 'exec', '-T', 'app', 'sh', '-c', 'cat /run/secrets/tok /cfg; echo; echo $FROM_BASE'],
    files: {
      'compose.yaml': 'include: [inc.yaml]\nservices:\n  base:\n    image: alpine:3.20\n    command: ["sleep", "300"]\n    environment: { FROM_BASE: "from-base" }\n'
        + '  app:\n    extends: base\n    secrets: [tok]\n    configs: [{ source: cfg, target: /cfg }]\n'
        + 'secrets:\n  tok: { file: ./tok.txt }\nconfigs:\n  cfg: { content: "config-ok" }\n',
      'inc.yaml': 'services:\n  extra:\n    image: alpine:3.20\n    command: ["sleep", "300"]\n',
      'tok.txt': 'tok-ok\n',
    },
    expect: /tok-ok[\s\S]*config-ok[\s\S]*from-base/,
    setup: [['compose', '-f', '{dir}/compose.yaml', '-p', 'dockcompat2', 'up', '-d']],
    teardown: [['compose', '-f', '{dir}/compose.yaml', '-p', 'dockcompat2', 'down']] },
  // drop-in for other engines: the host alias, the engine socket inside containers, folders beyond $HOME
  { id: 'cli-host-internal', phase: 'P7', argv: ['run', '--rm', 'alpine:3.20', 'getent', 'hosts', HOST_ALIAS], expect: new RegExp(HOST_ALIAS.replace(/\./g, '\\.')) },
  { id: 'cli-engine-socket', phase: 'P7', argv: ['run', '--rm', '-v', `${ENGINE_SOCKET}:${ENGINE_SOCKET}`, ENGINE_CLI_IMAGE, ENGINE_CLI, 'version', '--format', 'server={{.Server.APIVersion}}'],
    expect: /server=1\.\d+/ },
  { id: 'cli-bind-tmpdir', phase: 'P7', argv: ['run', '--rm', '-v', '{dir}:/d', 'alpine:3.20', 'cat', '/d/hello.txt'], files: { 'hello.txt': 'tmpdir-share-ok\n' }, expect: /tmpdir-share-ok/ },
  // ── P8: needs this machine to run another CPU's images (Rosetta 2 on Apple Silicon, qemu binfmt on Linux)
  { id: 'cli-platform', phase: 'P8', argv: ['run', '--rm', '--platform', 'linux/amd64', 'busybox:1.36', 'uname', '-m'], expect: /x86_64/,
    teardown: [['rmi', '-f', 'busybox:1.36']] },
];

// Requests run before and after the scoreboard so leftovers never break a rerun.
const CLEANUP = [
  ['DELETE', '/containers/dock-compat?force=1'],
  ['DELETE', '/containers/dock-web?force=1'],
  ['DELETE', '/networks/dock-compat-net'],
  ['DELETE', '/containers/dock-compat-registry?force=1'],
  ['DELETE', '/images/dock-compat-commit:api?force=1'],
  ...['dock-cp', 'dock-stats', 'dock-pause', 'dock-ren1', 'dock-ren2', 'dock-upd', 'dock-cm', 'dock-df', 'dock-ex']
    .map(n => ['DELETE', `/containers/${n}?force=1`]),
];

module.exports = { API_CASES, CLI_CASES, CLEANUP };
