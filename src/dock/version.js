/*
  src/dock/version.js — SYNZ dock engine version & SYNZ Engine API version
*/

'use strict';

module.exports = {
  DOCK_VERSION:    '0.1.0',
  // SYNZ Engine API version. Clients negotiate down to this via /_ping.
  API_VERSION:     '1.44',
  MIN_API_VERSION: '1.24',
  // Current roadmap phase. Compat cases tagged with a phase <= this one MUST pass.
  PHASE:           'P7',
};
