# dock: the one container engine inside synz

dock replaced the old container code that lived in `src/core/sandbox/` (removed; sandboxes are now dock containers, `src/dock/sandbox.js`). That code had three separate ways of running things: `engine.js`, the CI runner in `local-runner.js` (which used Lima on macOS), and Homebrew services. dock is a single daemon that speaks the **SYNZ Engine API**, plus the synz commands that drive it (`src/dock/cli/`: run, ps, logs, exec, build, compose, …).

```
synz (one CLI · one daemon · one state DB)
 └─ dock daemon  (src/dock/daemon.js)
     ├─ api/      SYNZ Engine API on ~/.synz/dock/dock.sock (npipe on Windows)
     ├─ state/    SQLite (node:sqlite, WAL) at ~/.synz/dock/state.db
     ├─ cli/      synz container commands + compose (client side of the API)
     ├─ compat/   check suite (API cases + synz command cases) that defines what is supported
     ├─ bench/    reproducible memory measurement
     └─ (P1+)     image · container · network · volume · build · compose · vm · runner
         ├─ Linux:   crun, namespaces, cgroups v2, overlayfs (native)
         ├─ macOS:   the same Linux daemon inside the tnc-vz MicroVM
         └─ Windows: the same Linux daemon inside a synz-owned WSL2 distro
Every consumer goes through dock: the synz CLI commands, local CI steps (`synz ci`),
and dev services (`synz service`).
```

## Commands

| Command | What it does |
| --- | --- |
| `synz run / ps / logs / exec / build / compose / …` | Container commands (`synz <command> --help`); the daemon starts on first use |
| `synz cp / stats / top / pause / unpause / rename / update / diff / port / commit` | Files in and out of containers, live resource use, processes, limits, snapshots as images |
| `synz save / load / import`, `image history`, `container export` | Images and filesystems as tar files (the saved layout loads in any engine) |
| `synz dock start\|stop\|status` | Start, stop or check the daemon |
| `synz dock check [--md file]` | Run all API and CLI compatibility cases. Exits 1 if any required case fails; later-phase cases are reported as pending or early |
| `synz dock config [--cpus N] [--memory 8g] [--disk-size GB] [--share PATH]` | Linux VM resources and extra shared folders (`dock vm-restart` applies them) |
| `synz dock use [--system] [--off]` / `dock env` | Point the engine CLI (context `synz`), compose, Dev Containers, testcontainers and (`--system`, macOS) the standard socket path at dock; repair plugin links left by a removed engine / print the engine-host variable |
| `synz dock migrate [--from ADDR] [--images] [--volumes] [--dry-run]` | Copy images (with tags) and volumes (with owners and modes) from another engine; containers are recreated here |
| `synz ci run [WORKFLOW] [--job ID] [--max-parallel N] [--secret K=V] [--in-place] [--keep] [--json]` | Local CI (`ci/workflow.js`, `ci/runner.js`): jobs in waves along `needs`, matrix legs in parallel, each in a container (`runs-on`/`platform` pick linux/amd64 or linux/arm64), `services` in the job's network namespace, `uses:` JavaScript / composite / container actions and local artifacts (`ci/actions.js`) |
| `synz dock ui [--port N] [--no-open]` | Dashboard on 127.0.0.1 while the command runs (`ui/server.js`): token in the URL fragment, Host check, allowlist of reads and lifecycle actions; its own `/ui/*` endpoints for settings and troubleshooting, and a terminal (TTY exec over a WebSocket, `api/websocket.js`, token as the subprotocol, Origin checked) |
| `synz dock selftest` | 12 end-to-end checks on this machine, saved as a shareable JSON report |
| `synz dock autostart on\|off\|status` | Start at login (`setup/autostart.js`): a LaunchAgent on macOS (plus one for the menu-bar app), a systemd unit on Linux, a hidden Startup launcher on Windows. The daemon exits 0 when another copy already serves the socket, so the login item never loops |
| `synz dock app install\|uninstall\|open` / `dock tray` | Menu-bar / tray app (`tray/`). `tray/agent.js` builds the menu and handles clicks (JSON lines over stdio); `native/tnc-tray/main.swift` (macOS) and `tray.ps1` (Windows) only draw it |
| Embedded DNS | `tnc-shim dns` (C, one process on the Linux side): opens 127.0.0.11:53 (UDP + TCP) inside each container's network namespace, answers from `<dock home>/dns/records` (`Engine._dnsRecords`: namespaces, networks, names) by the container whose socket the query came in on, forwards the rest; reloads on SIGHUP. No NAT rules (the VM kernel has no `xt_nat`) |
| Rootless Linux | `linux/host.js` `RootlessLinuxHost`: a holder process (`unshare` user + mount + net, subuid map) keeps the Linux side; commands via `nsenter`, ports via `tnc-shim connect`; pasta/slirp4netns at 10.0.2.100/24 (DNS 10.0.2.3); whiteouts made by overlayfs itself (`runtime/rootfs.js`), `user.overlay.*` xattrs + `userxattr`; cgroups: the daemon runs in a `systemd-run --user --scope -p Delegate=yes` scope D (`daemon-main.js`), containers in `D/containers/<id>` (`_setupCgroups`), else `--cgroup-manager=disabled` |
| GPUs / CDI devices | `runtime/cdi.js`: `--gpus`, DeviceRequests and CDI names resolved from `/etc/cdi`, `/var/run/cdi` on the Linux side into device nodes, mounts, env and OCI hooks; refused on macOS |
| Credential helpers | `image/credhelpers.js`: `credentialHelpers` setting, then the engine CLI config's `credHelpers` / `credsStore`; the `get` protocol, answers cached a minute |
| zstd layers, `GET /metrics` | `runtime/rootfs.js` unpacks a zstd layer through `<blob>.tar` made on this machine; `/metrics` is Prometheus text from the state DB |
| `synz dock diagnose` / `dock reset [--all] [--yes]` | Diagnostics `.tar.gz` (redacted, `setup/diagnose.js`) / delete all containers, images, volumes and the VM disk |
| `synz dock config --https-proxy URL --ca-cert FILE --mirror URL --insecure-registry HOST --credential-store auto\|file` | Network settings in `config.json`. Proxy and CA reach the daemon as `NODE_USE_ENV_PROXY` / `NODE_EXTRA_CA_CERTS` (`daemon-main.js` re-runs itself with them); builds and new containers get the proxy variables |
| `synz bench idle\|current\|stopped` | Measure real memory and save JSON to `~/.synz/bench/` |

## Platforms

| Machine | Linux side | Install | Verified |
| --- | --- | --- | --- |
| macOS, Apple Silicon | tnc-vz MicroVM (aarch64) | `synz setup` | ✅ check suite, e2e, and selftest verified |
| macOS, Intel | tnc-vz MicroVM (x86_64) | `synz dock setup` | ⏳ needs `synz dock selftest` on an Intel Mac |
| Windows 10/11 x64 or ARM64 | WSL2 distro `tnc-dock` | `synz dock setup` | ⏳ needs `synz dock selftest` on Windows (unit tests use a fake wsl.exe) |
| Linux x86_64 / aarch64 | native (root) | `sudo synz dock setup` | CI job `dock (native Linux)` |

Requirements: Node.js ≥ 22.5 everywhere; macOS 12+; Windows needs WSL2
(`wsl --install --no-distribution` in an admin PowerShell, then reboot).

**Bundles** (`native/bundle/build.sh`, CI workflow `dock bundles`) are built from
`native/bundle/bundle.lock`: Alpine 3.20.10 netboot kernel/initramfs/modloop and
minirootfs, Alpine packages and crun 1.14.4, all sha256-pinned. `synz dock setup`
downloads them from `https://thinkncollab.com/downloads/dock/<version>/` (site backend
`routes/dockDownloadRoutes.js`; override with `SYNZ_BUNDLE_URL` / `TNC_DOCK_BUNDLE_URL`, or use `--from <dir>`)
and verifies every file against the bundle's `manifest.json`. The arm64 Alpine kernel
ships as an EFI zboot image; the builder unpacks it to the plain `Image` the
Virtualization framework boots. Windows keeps volumes on the distro's ext4 disk
(not NTFS), maps `C:\...` paths to `/mnt/c/...`, and stops the distro when idle.

### Releasing a bundle (all platforms at once)

The `dock bundles` workflow builds every platform in one run (Linux x86_64 + aarch64,
macOS universal launcher, Windows WSL2 rootfs for both CPUs, the synz package) and
writes one `manifest.json`. A version tag also publishes it:

```
# bump BUNDLE_VERSION in src/dock/setup/index.js when the runtime changes, commit, then:
git tag dock-bundle-v0.2.3 && git push origin dock-bundle-v0.2.3
```

The publish job checks that the tag matches `BUNDLE_VERSION` and that every file
matches its sha256, then creates (or updates) the GitHub release `dock-bundle-v<version>`
in the public repository `DOCK_RELEASE_REPO` and marks it latest. The site
(`routes/dockDownloadRoutes.js`, env `DOCK_RELEASE_REPO=owner/name`) serves that
release at `https://thinkncollab.com/downloads/dock/…`: manifests are read from the
release (cached 5 min) and downloads redirect to the release assets.

Without the release token, bundles can also be pushed with git to the public
`Ramansingh9948/dock-releases` repository: put the files and `manifest.json` in
`<version>/` and copy that manifest to the root as the latest. The site serves it
with no configuration (raw files on `main`); a GitHub release of the same version wins.
0.2.0 is published this way.

One-time setup for the release job:
1. Create a public repository for releases (e.g. `SYNZ/dock-releases`) with one commit (a README).
2. Create a fine-grained token with **Contents: read and write** on that repository only.
3. In this repository's Settings → Secrets and variables → Actions: secret `DOCK_RELEASE_TOKEN`
   (the token) and variable `DOCK_RELEASE_REPO` (`owner/name`).
4. Only if the release repository is not `Ramansingh9948/dock-releases`: set `DOCK_RELEASE_REPO=owner/name` on the site server.

### Testing on another machine (Intel Mac, Windows)

```
git clone -b shell/dock <repo> && cd SYNZ-Shell-V2 && npm install
# copy the dist-bundles/ folder from a build machine, then:
node bin/synz.js dock setup --from <path-to>/dist-bundles
node bin/synz.js dock selftest      # prints 12 checks and saves a report JSON
```

## Setup and tests (P1)

```
native/tnc-vz/scripts/build-dock-image.sh   # adds the dock runtime to the MicroVM (macOS)
synz dock start
synz dock check                         # API + command check suite (P7 cases required; P8 cross-architecture case is optional)
node tests/dock-e2e.js                      # 20 real checks: pull, logs, run --rm, NAT, ports, exec, volumes, stop, restart, registry push/pull, workspace, workspace + compose, udp, cp symlink safety, host alias, hot reload, temp-folder binds
node tests/dock-images.js                   # postgres, redis, mariadb, node, python: data survives, wire protocols on published ports
(cd tests/ecosystem && npm i && npm test)    # testcontainers, Dev Containers CLI, the engine CLI + compose binaries and buildx, unmodified
```

The control plane (API, state, images, logs, ports) runs on your machine. Linux work runs through
`linux/host.js`: local processes on Linux, or guest-init's `spawn`/`connect` primitives inside the
MicroVM on macOS. Each container is supervised by `native/tnc-shim` (it writes logs and the exit code), so
containers keep running across daemon restarts and the daemon picks them up again on start.

Registries (`image/registry.js`, `image/auth.js`): `synz login` / `logout` / `push`, API `POST /auth`
(verify + save), `DELETE /auth?serveraddress=` (TNC extension: forget a login), `POST /images/{name}/push?tag=`
(JSON progress like pull; no tag = every local tag of the repository). Auth answers the registry's
`WWW-Authenticate` challenge: Bearer tokens from the realm (stored login sent as Basic credentials) or plain Basic.
Push HEADs each blob, mounts across repositories on the same registry when it can, otherwise POSTs an upload
and PUTs it in one piece with the digest, then PUTs an OCI manifest. Logins live in `<home>/auth.json`
(mode 0600, keys are registry hosts); only the daemon reads it, and nothing logs or returns the secrets.
A request header with credentials (see `api/wire.js`) overrides the saved login for that call.
Loopback registries use plain HTTP, others only if listed in `SYNZ_DOCK_INSECURE_REGISTRIES`.

Workspaces (`workspace/workspace.js`, `cli/workspace.js`): one container per project for every coding agent and
editor. The image (node:22 bookworm, git, ripgrep, python, agent CLIs) runs an entrypoint that, as root with only
CHOWN/DAC_OVERRIDE/FOWNER/SETUID/SETGID/SETPCAP, installs the SSH keys and fixes the home volume owner, then
`setpriv` drops to `tnc` with empty capability sets (bounding set included) and execs sshd on 2222. The keys are made
on the host (`<home>/workspaces/<name>/`): the client key never enters the container, the host key is pinned in
`known_hosts`. Port 2222 is published on 127.0.0.1 only. Editors need `AllowTcpForwarding local` and sftp, both on.
Several folders mount at `/work/<folder name>` with a generated `.code-workspace`. Host entries go into a marked block
at the end of `~/.ssh/config` (the Codex app lists only hosts written there, not Included ones). `workspace/apps.js`
finds the desktop apps; editors open with `--folder-uri vscode-remote://ssh-remote+tnc-<name>/work`. `MaxStartups` is
raised (loopback only) because probes and editors open many short connections at once.
Networks: `workspace up` connects the container (network connect API, after create and on every up) to the
`--network` names and to the networks a compose project's services use (`compose.js` `projectNetworks`: `<project>_default`
and named ones, project name resolved like `loadProject`). The compose file is the one given with `--compose FILE|DIR`,
or found in a workspace folder itself (not its parents); `--no-compose` turns that off. Missing compose networks are
created with `ensureNetworks` and the compose labels, so `compose up` adopts them. `workspace.json` keeps `networks`,
`compose` ('auto' | file | false) and `joined`; a network joined earlier and no longer wanted is disconnected. Names
resolve through each container's `/etc/hosts`, which the engine rewrites on connect, disconnect and start.

`tnc-vz` ignores SIGPIPE (fixed with workspaces): before, a TCP client that hung up while a container was still
sending, such as an ssh probe that closes before reading the server banner, killed `tnc-vz` and with it the VM and
every container. Bundle 0.2.1 carries the fix to installs made with `synz dock setup`; 0.2.0 does not have it.

Bundle 0.2.2 adds busybox-static (cp), the binfmt_misc and xt_REDIRECT modules (Rosetta 2, the host alias),
tnc-shim's `inroot`, `udp`, `init` and `hostfwd` modes, and tnc-vz's extra folder shares and guest→Mac vsock port. `cp`, `--init`, UDP ports and `--platform` need it; on an older runtime they answer 501 and say to run
`synz dock setup`.

Bundle 0.2.3 adds tnc-shim's `dns` (embedded DNS at 127.0.0.11), `muxlisten` (RUN --mount=type=ssh), `idshift`
and `--stdio-owner` (userns-remap) modes and the rootless `user.overlay` opaque markers. On an older runtime those
features say to run `synz dock setup`. For a local VM image, `native/tnc-vz/scripts/build-dock-image.sh` builds the same from source.

Files (`runtime/fsops.js`): `cp` (API `HEAD|GET|PUT /containers/{id}/archive`), `container export` and `diff`. The host's
static busybox (`/bin/busybox.static` in the VM and WSL, `tnc-busybox-linux-<arch>` on Linux) runs through `tnc-shim inroot`,
which chroots into the container root first, so every path (symlinks included) resolves inside the container and no binary
from the image ever runs as the host's root. A running container is reached at `/proc/<pid>/root` (volumes included),
a stopped one through its overlay, mounted for the copy.

Stats (`runtime/stats.js`): `GET /containers/{id}/stats` and `top` read the container's cgroup v2 files and `/proc` on the
Linux side in one round trip per sample; nothing is estimated. `pause`/`unpause` use the cgroup freezer (`crun pause`);
`update` applies limits to a running container with `crun update`.

Images as files (`image/archive.js`, `image/tar.js`): `save` writes an OCI layout plus `manifest.json`, layers as stored;
`load` reads either (plain or gzip); `import` makes a one-layer image from a rootfs tar; `commit` adds the container's
changes as a layer (a copy of the overlay's upper dir is converted, never the live one) and applies `--change` lines.

Platforms (`runtime/emulation.js`): `--platform linux/amd64` on `run`, `create`, `pull` and `build` (also `FROM --platform`,
`TARGETARCH`, `BUILDPLATFORM`, …). On Apple Silicon, tnc-vz shares Rosetta 2 with the VM and dock registers it with
binfmt_misc (flag F, so it works in every container); on Linux an existing qemu binfmt handler is used.

Build: `RUN --mount=type=cache|secret|bind|tmpfs`, `RUN --security=insecure`, heredocs in RUN/COPY/ADD, `--secret`.
Secrets travel in the context under `.tnc-build-secrets/`, are moved out of it before any step runs, are bind-mounted
from `/run` on the Linux side for one step, and are never part of a layer or a cache key.

Ports: UDP (`-p 5353:53/udp`, relayed by `tnc-shim udp` on the Linux side) and ranges (`-p 8000-8002:8000-8002`,
`-p 9000-9010:80` takes the first free one). Run flags: `--init` (tnc-shim as PID 1), `--mount`, `--ulimit`, `--sysctl`
(namespaced only), `--dns/--dns-search/--dns-option`, `--memory-swap`, `--memory-reservation`, `--cpuset-cpus`,
`--cpu-shares`, `--device`, `--volumes-from`, `--group-add`, `--security-opt`, `--log-opt`, `--cidfile`, `--label-file`.
A port without an address listens on `127.0.0.1` (`synz config --publish-address` / `SYNZ_DOCK_PUBLISH_ADDRESS` change that).

Container isolation (`runtime/spec.js`, `runtime/seccomp.js`): the usual default capabilities; a deny-all device list
with the standard allows (a container cannot open a disk it mknods); masked and read-only `/proc` and `/sys` paths;
the widely used allow-list seccomp profile (`runtime/seccomp-profile.json`, Apache-2.0), resolved per container by CPU
and capabilities: no namespaces, mounts, bpf, io_uring, keyctl, kernel modules or vsock sockets without the matching
capability. `--privileged` and `--security-opt seccomp=unconfined` lift it.

Compose: several `-f` files merge (maps merge, lists append, volumes by target), `include:`, `extends:` (same file or
another), `secrets:`/`configs:` (file, environment or inline content → read-only files), build secrets, `platform:`,
UDP and port ranges, and the run flags above as service keys.

Drop-in for other engines (`runtime/hostfwd.js`, `runtime/fsevents.js`, `setup/integrate.js`):
- `host.tnc.internal` (with the alias other engines use, `HOST_ALIAS` in `api/wire.js`, and `--add-host x:host-gateway`) is in every container's `/etc/hosts`.
  On macOS it is 192.168.65.254: iptables REDIRECTs that address to `tnc-shim hostfwd` in the VM, which opens a
  vsock stream (port 2376) that tnc-vz hands to the daemon at `~/.synz/dock/hostfwd.sock`; the daemon connects to
  the Mac's 127.0.0.1 (then ::1). On Linux it is the network gateway, on WSL the WSL gateway.
- Bind-mounting the standard engine socket path (`ENGINE_SOCKET` in `api/wire.js`) or dock's own socket gives the container the engine API: in the VM
  through the same relay (`/run/tnc-dock/engine.sock`). Every relayed stream carries a per-daemon token kept in
  `/run/tnc-dock` on the Linux side, which no container can read. Not on Windows yet.
- Hot reload: while a container with a bind mount runs, the daemon watches the host folder (`fs.watch`, recursive) and
  re-applies each changed path's own times on the Linux side (`touch -c -r p p`), which raises inotify in every
  container; the echo of that touch is recognised by its unchanged mtime. `SYNZ_DOCK_FS_EVENTS=0` turns it off.
- Shared folders: `$HOME`, `/tmp` (`/private/tmp`), `/private/var/folders`, `/Volumes`, plus `dock config --share`.
- VM size: default half the CPUs (at least 2) and half the memory up to 4 GB; a ceiling, macOS backs only used pages.


BuildKit (`build/buildkit.js`): buildx's engine driver and BuildKit-mode CLI builds use `POST /grpc` and
`POST /session` (h2c). dock runs a stock buildkitd (pinned `v0.33.1`, downloaded and sha256-checked into
`~/.synz/dock/buildkit/` on first use, run from the shared folder under tnc-shim; state on the data disk), proxies
the control API over HTTP/2 and the session as `Control/Session` bytes. Solve requests for the engine exporter are
sent as `image`; when a Solve succeeds the image is copied into dock's store before the client is told, and the
reply carries the image ID. `/_ping` says `Builder-Version: 2`; `SYNZ_DOCK_BUILDKIT=0` turns all of it off. `synz setup`
also downloads it, so the first BuildKit build works offline.
Build cache sharing (`build/cache.js`): every step's key hashes only portable inputs (parent layers,
instruction, file contents), so `--cache-to type=registry|local|inline` and `--cache-from` move the
table (key → layer) between machines; layers are fetched only for steps that hit. Stages run side by
side once the stages they read from are built (`SYNZ_DOCK_BUILD_PARALLEL`, default 4).
`RUN --mount=type=ssh` (`build/sshagent.js`): the CLI holds the agent and relays its connections over
`POST /tnc/ssh-agent`; `tnc-shim muxlisten` is the socket in the step. Registry transfers resume:
chunked PATCH uploads (offset read back after a failure), Range downloads.
Supply chain: `image/sign.js` (simple-signing signatures, the `.sig` tag, `--trust-key` policy on pull),
`image/scan.js` (package databases from the layers, OSV, CycloneDX/SPDX).
userns-remap (`runtime/userns.js`): per-range layer copies (`tnc-shim idshift`), upper dir and new
volumes given to the range's root, tar owners moved for `cp`/`export`, back for `commit`.
Overlay networks (`runtime/network.js`): a bridge plus a VXLAN device with flooding entries per peer; the
engines announce their containers' names on the overlay (`runtime/overlaydns.js`, UDP 7946) into each
other's resolver. Remapped builds: steps run in the range and commit with `REMAP` (`idshift … from`
before the tar). Build steps write to FIFOs (`STEP_STDIO`), so `/dev/stderr` can be reopened. Unpacked
layers nothing needs (no image, no build-cache step) are removed at daemon start and after `build prune`
(`Engine.gcLayers`). Scans read `rpmdb.sqlite` headers themselves; keyless signing runs cosign.
buildx multi-platform: `/info` reports a multi-platform image store (`MULTI_PLATFORM_STORE_STATUS`), so the
engine driver accepts `--platform a,b`; the Solve proxy turns a push into a stored result, imports every
platform and pushes them with `Engine.pushIndex` (dock's credentials, not the client's session).
Not yet: the Berkeley DB rpm database (RHEL 7/8). Encrypted overlays (`-o encrypted`) are IPsec ESP transport mode between the peers, set up with `ip -batch` on stdin (`ipsecBatch`).

## Rules

1. **No fake numbers.** If something isn't implemented, the API returns 501 with a JSON message. Stats come from cgroups. Memory figures in the README, site or decks come from `synz bench` output, with the saved JSON report.
2. **The scope is `compat/cases.js`.** If a case isn't listed there, dock doesn't claim to support it. A phase is done when all of its cases pass.
3. **One engine.** Container features go into `src/dock/` only; the old sandbox engine is gone and its commands (`dev`, `sandbox`, `freeze`, `resume`, `deploy`, `push ecr://`) run on dock.
4. **State changes are append-only migrations** in `state/store.js`.
5. **Node.js >= 22.5** (needed for the built-in `node:sqlite`; no native addon to compile).
6. **Our names everywhere.** Files, functions, commands, comments and UI text use SYNZ names (dock, SYNZ Engine API, `tnc.compose.*` labels). The few third-party strings dock cannot rename (the public registry address, registry and stream media types, the registry-credentials request header) live only in `api/wire.js`.

## Roadmap

| Phase | Exit test |
| --- | --- |
| **P0** ✅ | Daemon, socket, state DB, API version negotiation, check suite and `bench` all working |
| **P1** ✅ (macOS VM; native Linux untested) | Linux runtime: pull, run, logs, exec, rm, overlayfs, bridge, volumes |
| **P2** ✅ | Networks + name resolution, healthchecks, TTY/stdin, multi-stage build, compose |
| **P3** ✅ | Data disk, idle sleep and IO cgroup; Windows has a WSL2 backend, with real Windows selftest still pending |
| **CLI** ✅ | Own commands: `synz run/ps/logs/exec/build/compose/…`; no third-party client needed |
| P4–P6 ✅ | Hardening (seccomp, log rotation, socket group), userns-remap, supply-chain |
| **P7** ✅ (macOS VM) | cp, stats/top, pause, rename, update, commit, save/load/import, history, diff, export; `--platform`; UDP and port ranges; run flags; `RUN --mount` + heredocs; compose include/extends/secrets/configs |
| P8 | Other CPUs' images where the machine can run them (Rosetta 2, qemu binfmt) |

## Memory & Latency (measured with `synz bench` + `footprint(1)`, macOS 27.3, Mac17,3 Apple M5, 16 GB, Node v25.9.0)

| State / Operation | Before P3 | Verified (Mac17,3 · `phys_footprint`) | Notes |
| --- | --- | --- | --- |
| Stopped (zero processes) | — | **0 MB** | Zero daemons, zero VM processes |
| Daemon asleep (MicroVM off) | n/a (VM never stopped) | **20 MB** | Isolated `synz` daemon `phys_footprint`; VM sleeps after idle timeout |
| MicroVM booted, no containers | 225 MB (512 MB VM, RAM rootfs) | **299.1 MB** (`274.7 MB` VM + `4.4 MB` `tnc-vz` + `20 MB` daemon) | Cold VM boot: `1,908 ms` (2 CPUs, 512 MB cap, disk-backed layers) |
| `postgres:16-alpine` + `redis:7-alpine` | 888 MB | **663.0 MB** (`586.2 MB` VM + `8.8 MB` `tnc-vz` + `68 MB` daemon) | `synz bench containers --duration 10 --interval 2 --settle 5 --json` |
| Cold wake (`asleep` -> `alpine:3.20 true` exit) | n/a | **2,576 ms** (`2.58 s`) | Automatic on-demand boot + container execution |
| Warm `run --rm alpine:3.20 true` (N = 5) | — | **640 ms** median (`544` min / `648` p95 & max) | Includes Node CLI startup + create/start/rm |
| `exec` into running container (`selftest`) | — | **7 ms** | `crun` + hijacked stdio mux (`2 ms` `/_ping`) |

What P3 changed:
- **Data disk:** layers, container filesystems and build cache live on a sparse ext4 image
  (`~/.synz/dock/vm-disk.img`, 64 GB max, only written blocks use space), not guest RAM. They survive VM restarts.
- **Idle sleep:** the VM stops after `SYNZ_DOCK_IDLE_MINUTES` (default 5) with no containers and no API use,
  and boots again on the next request that needs Linux.
- **IO cgroup:** layer unpacking and build commits run with `memory.high=96M`, so their page cache reuses
  pages instead of growing the VM footprint (this alone cut ~340 MB in the stack test).
- **No balloon:** inflating the virtio balloon *raised* the footprint from 389 MB to 3954 MB (the guest
  touches every page it gives up, and macOS keeps them), so dock doesn't use it. The VM memory is a cap
  (`SYNZ_DOCK_VM_MEMORY_MB`, default 2048); macOS backs only the pages the guest touches.
