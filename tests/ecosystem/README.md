# Ecosystem checks

The real third-party tools, unmodified, pointed at dock with only the engine-host
variable changed. This is the measure for "dock is a drop-in engine": a failure
here is a gap in dock, not in the test.

| File | Tool |
| --- | --- |
| `testcontainers.test.mjs` | testcontainers-node (Ryuk left on) |
| `devcontainers.test.mjs` | Dev Containers CLI (what VS Code runs; it drives the engine CLI binary) |
| `engine-cli.test.mjs` | the engine CLI and compose binaries (skipped if not installed) |
| `buildx.test.mjs` | buildx with its engine driver, and BuildKit-mode CLI builds (pinned plugin in `.cache/`) |

```
synz dock start
cd tests/ecosystem && npm install && npm test
```

Needs network access for npm and image pulls. Not part of the root `npm test`.
Containers, images and networks it creates are removed at the end.

Third-party binary and variable names are kept in `env.mjs`.

Not covered yet: the compose CLI plugin form, and Dev Container Features.
