// tests/ecosystem/env.mjs — point the third-party tools at dock, nothing else.
//
// Each tool is used exactly as a developer would after `synz dock use`:
// only the engine-host variable changes. A failure here is a gap in dock, not
// in the test. Third-party binary and variable names live here only.

import os from 'node:os';
import path from 'node:path';

// Linux: the root engine's shared socket (src/dock/paths.js); elsewhere the engine home.
export const SOCKET = process.env.SYNZ_SOCKET || process.env.DOCK_SOCKET || (process.platform === 'linux' ? '/run/synz/synz.sock' : path.join(os.homedir(), '.synz', 'engine', 'synz.sock'));
export const ENGINE_CLI  = 'docker';           // the engine CLI binary
export const COMPOSE_CLI = 'docker-compose';    // the standalone compose binary
export const HOST_VAR    = 'DOCKER_HOST';
export const CONFIG_VAR  = 'DOCKER_CONFIG';
export const BUILD_FILE  = 'Dockerfile';       // the conventional build file name
export const BUILD_FILE_KEY = 'dockerfile';    // its key in devcontainer.json `build`
export const TC_FROM_BUILD_FILE = 'fromDockerfile';  // testcontainers' builder method
export const BUILDX_REPO = 'https://github.com/docker/buildx/releases/download';
process.env[HOST_VAR] = `unix://${SOCKET}`;
