/*
  src/dock/image/reference.js — Image reference parsing & normalization.

    alpine                → <public registry>/library/alpine:latest   (familiar: alpine:latest)
    nginx:alpine          → <public registry>/library/nginx:alpine
    ghcr.io/org/app:v1    → ghcr.io/org/app:v1
    localhost:5000/x@sha256:… → digest reference
*/

'use strict';

const { DEFAULT_REGISTRY_HOST, DEFAULT_REGISTRY_API, INDEX_HOST } = require('../api/wire');

const DIGEST = /^sha256:[0-9a-f]{64}$/;
const NAME_COMPONENT = /^[a-z0-9]+(?:(?:[._]|__|-+)[a-z0-9]+)*$/;
const TAG = /^[\w][\w.-]{0,127}$/;

function invalid(ref, why) {
  const err = new Error(`invalid reference format: "${ref}" (${why})`);
  err.statusCode = 400;
  return err;
}

function parseReference(ref) {
  if (!ref || typeof ref !== 'string') throw invalid(String(ref), 'empty');
  let rest = ref;
  let digest = null;
  const at = rest.indexOf('@');
  if (at !== -1) {
    digest = rest.slice(at + 1);
    rest = rest.slice(0, at);
    if (!DIGEST.test(digest)) throw invalid(ref, 'bad digest');
  }

  let tag = null;
  const lastColon = rest.lastIndexOf(':');
  if (lastColon > rest.lastIndexOf('/')) {
    tag = rest.slice(lastColon + 1);
    rest = rest.slice(0, lastColon);
    if (!TAG.test(tag)) throw invalid(ref, 'bad tag');
  }

  const parts = rest.split('/');
  let domain = DEFAULT_REGISTRY_HOST;
  if (parts.length > 1 && (parts[0].includes('.') || parts[0].includes(':') || parts[0] === 'localhost')) {
    domain = parts.shift();
  }
  if (domain === INDEX_HOST) domain = DEFAULT_REGISTRY_HOST;
  if (domain === DEFAULT_REGISTRY_HOST && parts.length === 1) parts.unshift('library');
  if (parts.length === 0 || !parts.every(p => NAME_COMPONENT.test(p))) throw invalid(ref, 'bad repository name');

  if (!tag && !digest) tag = 'latest';
  const path = parts.join('/');
  const familiarName = domain === DEFAULT_REGISTRY_HOST
    ? (path.startsWith('library/') ? path.slice('library/'.length) : path)
    : `${domain}/${path}`;

  return {
    domain,
    path,                                    // repository path on the registry
    tag,
    digest,
    apiHost: domain === DEFAULT_REGISTRY_HOST ? DEFAULT_REGISTRY_API : domain,
    familiarName,                            // what users see: "alpine", "ghcr.io/org/app"
    familiar: digest ? `${familiarName}@${digest}` : `${familiarName}:${tag}`,
    tagged: tag ? `${familiarName}:${tag}` : null,
  };
}

module.exports = { parseReference };
