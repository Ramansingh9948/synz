# SYNZ

**Sandboxed YAML Native Zero-hypervisor** — a lightweight, open-source OCI container engine, Compose runner, local CI runtime, and drop-in Docker Engine API/CLI replacement built with **one CLI, one daemon, and one SQLite state DB**.

[![License](https://img.shields.io/badge/License-Apache--2.0-blue.svg)](LICENSE)
[![Node](https://img.shields.io/badge/node-%3E%3D22.5.0-brightgreen.svg)](package.json)
[![OCI](https://img.shields.io/badge/OCI-Runtime%20%26%20Image-black.svg)](#architecture)

---

## Why SYNZ?

Modern container tooling often bundles heavy desktop VMs, fragmented background services, and high idle RAM overhead. **SYNZ** keeps the architecture minimal and unified:

- **Single CLI, Single Daemon, Single State DB:** `synz` drives `dock`, speaking a Docker-compatible Engine API over `~/.synz/dock/dock.sock` (named pipe on Windows) backed by SQLite (`node:sqlite`, WAL mode).
- **Cross-Platform Linux Runtime:**
  - **Linux (x86_64 / aarch64):** Native `crun`, namespaces, `cgroups v2`, and `overlayfs` (root **or** rootless via `unshare` + `pasta`/`slirp4netns`).
  - **macOS (Apple Silicon & Intel):** Lightweight `tnc-vz` MicroVM powered by Apple `Virtualization.framework` with VirtioFS and Rosetta 2 support.
  - **Windows (10/11 x64 & ARM64):** Dedicated WSL2 distro with Linux ext4 volumes.
- **Drop-In Docker Ecosystem Compatibility:** Point `docker`, `docker-compose`, Testcontainers, and Dev Containers at SYNZ with `synz dock use` and shims.
- **Built-in Local CI & Compose:** Run GitHub-Actions-style workflows (`synz ci run`) with dependency waves, matrix jobs, service containers, and local artifacts — directly on your machine.
- **Embedded Service DNS & Overlay Networking:** `tnc-shim dns` listens on `127.0.0.11:53` (UDP + TCP) inside user-defined network namespaces, resolves container names/aliases/hostnames, and supports multi-node encrypted overlay networks (VXLAN + IPsec ESP AES-256-GCM).
- **Security by Default:** Drops dangerous capabilities (`CAP_SYS_ADMIN`, etc.), mounts `/sys` and `/sys/fs/cgroup` read-only, applies `maskedPaths`/`readonlyPaths` and the Moby default seccomp allowlist (unless `--privileged` or `seccomp=unconfined` is explicitly requested).

---

## Architecture

```text
synz (one CLI · one daemon · one state DB)
 └─ dock daemon (src/dock/daemon.js)
     ├─ api/      Docker-compatible Engine API (~/.synz/dock/dock.sock)
     ├─ state/    SQLite WAL state database (~/.synz/dock/state.db)
     ├─ cli/      run · ps · logs · exec · build · compose · ci · k8s · ui
     ├─ runtime/  crun · namespaces · cgroups v2 · overlayfs · seccomp · DNS
     ├─ image/    OCI pull/push · buildkit · registry · zstd layers · credhelpers
     ├─ compat/   API & CLI compatibility suite
     └─ bench/    Reproducible memory measurement
         ├─ Linux:   native crun / rootless userns
         ├─ macOS:   tnc-vz MicroVM (Apple Virtualization.framework)
         └─ Windows: dedicated WSL2 distro
```

---

## Requirements

- **Node.js** `>= 22.5.0`
- **macOS** 12+ (Apple Silicon or Intel)
- **Windows** 10/11 with WSL2 (`wsl --install --no-distribution` in admin PowerShell)
- **Linux** x86_64 or aarch64 (root or rootless with `subuid`/`subgid` + `pasta`/`slirp4netns`)

---

## Quick Start

```bash
# 1. Install dependencies
git clone https://github.com/Ramansingh9948/synz.git
cd synz
npm install

# 2. Set up the runtime bundle (SHA-256 verified)
node bin/synz.js setup

# 3. Start the daemon & run your first container
node bin/synz.js start
node bin/synz.js run --rm alpine echo "hello from synz"
```

> Override the runtime bundle source with `SYNZ_BUNDLE_URL` (or pass `--from <dir>` to `setup`).

---

## Common Commands

| Command | Description |
| --- | --- |
| `synz run / ps / logs / exec / stop / rm` | Manage containers (daemon starts automatically on first use) |
| `synz build / push / pull / images / rmi` | Build and manage OCI images (including zstd layers) |
| `synz cp / stats / top / pause / unpause / commit` | Copy files, inspect live resources/processes, snapshot changes as images |
| `synz save / load / import` | Export and import portable image tar archives |
| `synz compose up / down` | Multi-container Compose stacks |
| `synz ci run [WORKFLOW]` | Run local CI workflows (waves, matrices, services, artifacts) |
| `synz k8s` | Local Kubernetes integration |
| `synz dock start \| stop \| status` | Control the background daemon |
| `synz dock config [--cpus N] [--memory 8g] [--disk-size GB]` | Configure VM resources, proxy, CA certs, mirrors |
| `synz dock use [--system] [--off]` | Point Docker CLI, Compose, Testcontainers & Dev Containers at SYNZ |
| `synz dock migrate [--from ADDR]` | Copy images and volumes from another container engine |
| `synz dock ui [--port N]` | Open the local web dashboard (`127.0.0.1`) |
| `synz dock autostart on \| off \| status` | Start daemon on login (LaunchAgent / systemd / Windows Startup) |
| `synz dock selftest` | Run end-to-end health checks and export a JSON report |
| `synz dock check [--md file]` | Run the API & CLI compatibility suite |
| `synz dock diagnose / reset` | Export redacted diagnostics or clean up state/VM disk |
| `synz bench idle \| current \| stopped` | Measure real memory footprint and save JSON to `~/.synz/bench/` |

---

## Platform Support

| Platform | Runtime Backend | Install | Status |
| --- | --- | --- | --- |
| macOS (Apple Silicon) | `tnc-vz` MicroVM (`aarch64`) | `synz setup` | Verified (check suite, e2e, selftest) |
| macOS (Intel) | `tnc-vz` MicroVM (`x86_64`) | `synz dock setup` | Pending Intel Mac selftest |
| Windows 10/11 (x64 / ARM64) | WSL2 (`tnc-dock`) | `synz dock setup` | Unit-tested (pending hardware selftest) |
| Linux (x86_64 / aarch64) | Native `crun` (root / rootless) | `sudo synz dock setup` | CI-verified (`dock-linux.yml`) |

---

## Development & Testing

```bash
# Run unit and integration tests
npm test

# Run the full compatibility suite against a running daemon
node bin/synz.js dock check

# Run local end-to-end self-test
node bin/synz.js dock selftest
```

### Repository Layout

- `bin/synz.js` — CLI entrypoint
- `src/dock/` — Daemon, Engine API, OCI runtime, image/registry, BuildKit, Compose, CI, DNS, UI, and setup
- `native/tnc-shim/` — Static C supervisor, PTY relay, port forwarder, and embedded DNS (`127.0.0.11:53`)
- `native/tnc-vz/` — macOS `Virtualization.framework` launcher (`main.m`) and guest PID 1 (`guest-init.c`)
- `native/tnc-tray/` — macOS menu-bar (Swift) and Windows tray (PowerShell) helpers
- `native/bundle/` — Reproducible SHA-256-pinned Alpine + `crun` bundle builder
- `tests/` — Unit, compatibility, sandbox, shim, supply-chain, and ecosystem tests

---

## Contributing

Contributions are welcome!

1. Fork the repository and create a feature branch (`git checkout -b feat/your-feature`).
2. Keep changes focused and ensure `npm test` passes.
3. Open a Pull Request describing what changed and how it was tested.

By contributing, you agree that your contributions are licensed under the **Apache License 2.0**.

---

## Security

If you discover a security vulnerability, please report it privately instead of opening a public issue. Do not include secrets, tokens, or private logs in public reports or PRs.

---

## License & Third-Party Notices

SYNZ is open-source software licensed under the **[Apache License 2.0](LICENSE)**.

See [NOTICE](NOTICE) for copyright attribution and third-party component licenses:
- Default seccomp profile (`src/dock/runtime/seccomp-profile.json`): [Moby Project](https://github.com/moby/profiles) (`Apache-2.0`)
- Standalone external runtime bundle binaries (`crun` LGPL-2.1-or-later, Alpine Linux packages GPL-2.0 / upstream licenses) downloaded via `native/bundle/bundle.lock` are executed as separate binaries and retain their own upstream licenses.
