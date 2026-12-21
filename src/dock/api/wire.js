/*
  src/dock/api/wire.js — third-party addresses dock cannot rename, kept in ONE place.

  Public images (alpine, postgres, nginx, …) are hosted on the public registry
  below, and image references without a registry host resolve to it. Registry
  manifests and the engine's stream framing use the media types below. Everything
  else in dock uses SYNZ names.
*/

'use strict';

module.exports = {
  // Default public image registry (images like alpine/postgres are hosted there).
  DEFAULT_REGISTRY:      'https://index.docker.io/v1/',
  DEFAULT_REGISTRY_HOST: 'docker.io',              // name used in image references
  DEFAULT_REGISTRY_API:  'registry-1.docker.io',   // host that serves its v2 API
  // Image search of the public registry (GET ?q=TERM&n=LIMIT → { results: [...] }).
  DEFAULT_REGISTRY_SEARCH: 'https://index.docker.io/v1/search',
  // Media types fixed by the registry and stream wire formats.
  MANIFEST_LIST_V2: 'application/vnd.docker.distribution.manifest.list.v2+json',
  MANIFEST_V2:      'application/vnd.docker.distribution.manifest.v2+json',
  LAYER_V2_GZIP:    'application/vnd.docker.image.rootfs.diff.tar.gzip',
  RAW_STREAM:       'application/vnd.docker.raw-stream',
  MUX_STREAM:       'application/vnd.docker.multiplexed-stream',
  ROOT_DIR_FIELD:   'DockerRootDir',                // /info field name
  // Request header clients use to pass registry credentials on pull/push.
  REGISTRY_AUTH_HEADER: 'x-registry-auth',
  // Response header with a path's stat (base64 JSON) on archive (cp) requests.
  PATH_STAT_HEADER: 'X-Docker-Container-Path-Stat',
  // BuildKit: the session metadata headers clients send on /session, the gRPC
  // package of its API, the exporter name engine-API build clients ask for,
  // and the repository that publishes buildkitd releases.
  SESSION_HEADER_PREFIX: 'x-docker-expose-session-',
  BUILDKIT_GRPC_PACKAGE: 'moby.buildkit.v1',
  ENGINE_EXPORTER:       'moby',
  BUILDKIT_RELEASES:     'https://github.com/moby/buildkit/releases/download',
  // Build files: the conventional file name, its ignore file, and the /build
  // query field (also the compose `build:` key) that names another file.
  BUILD_FILE:            'Dockerfile',
  BUILD_IGNORE_FILE:     '.dockerignore',
  BUILD_FILE_PARAM:      'dockerfile',
  COMPOSE_LEGACY_FILES:  ['docker-compose.yaml', 'docker-compose.yml'],
  // Names images and tools expect inside containers.
  HOST_ALIAS:            'host.docker.internal',
  ENGINE_SOCKET:         '/var/run/docker.sock',
  ENGINE_SOCKETS:        ['/var/run/docker.sock', '/run/docker.sock'],
  ENV_MARKER:            '/.dockerenv',
  // Old name of the public registry's index host, still found in references.
  INDEX_HOST:            'index.docker.io',
  // The engine CLI, its context endpoint flag, the variable SDKs read, the
  // testcontainers property, and a CLI image used by the checks.
  ENGINE_CLI:            'docker',
  CONTEXT_ENDPOINT_FLAG: '--docker',
  ENGINE_HOST_VAR:       'DOCKER_HOST',
  TESTCONTAINERS_HOST_KEY: 'docker.host',
  ENGINE_CLI_IMAGE:      'docker:27-cli',
  // Credential helpers (ECR, GCR, OS keychains): the program-name prefix, and where the
  // engine CLI keeps its config (credHelpers / credsStore) and the variable that moves it.
  CREDENTIAL_HELPER_PREFIX: 'docker-credential-',
  ENGINE_CLI_CONFIG_DIR:    '.docker',
  ENGINE_CLI_CONFIG_VAR:    'DOCKER_CONFIG',
  // File name older dock versions used for the CLI context saved by `dock use`.
  LEGACY_PREVIOUS_CONTEXT_FILE: 'previous-docker-context',
  // Image signatures in the Sigstore "simple signing" format (cosign verifies them):
  // the payload's identity and digest keys, and how it names the public registry.
  SIGNING_IDENTITY_KEY:     'docker-reference',
  SIGNING_DIGEST_KEY:       'docker-manifest-digest',
  SIGNING_DEFAULT_REGISTRY: 'index.docker.io',
  // /info DriverStatus entry of an engine whose image store keeps multi-platform
  // images; buildx's engine driver allows --platform a,b only when it sees it.
  MULTI_PLATFORM_STORE_STATUS: ['driver-type', 'io.containerd.snapshotter.v1'],
};
