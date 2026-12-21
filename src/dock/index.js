/*
  src/dock/index.js — dock: the single container engine inside synz.
  See src/dock/README.md for the architecture and roadmap.
*/

'use strict';

module.exports = {
  ...require('./version'),
  ...require('./paths'),
  ...require('./daemon'),
  client: require('./client'),
  Store:  require('./state/store'),
};
