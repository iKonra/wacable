'use strict';

const close = require('./core/close');
const backoff = require('./core/backoff');
const keepalive = require('./core/keepalive');
const ackWatch = require('./core/ack-watch');
const offlineDrain = require('./core/offline-drain');
const version = require('./core/version');
const fingerprint = require('./identity/fingerprint');

module.exports = {
  // lines
  ...require('./line/line'),
  ...require('./line/line-manager'),
  // building blocks
  ...require('./auth/file-auth-state'),
  BufferJSON: require('./auth/buffer-json'),
  ...require('./core/ttl-cache'),
  ...require('./store/message-store'),
  ...require('./journal/inbound-journal'),
  ...require('./telemetry/conn-log'),
  ...require('./send/send-guard'),
  ...require('./send/naturalness'),
  ...require('./net/proxy-agent'),
  ...require('./util/quiet-libsignal'),
  ...require('./transport/transport'),
  VersionStore: version.VersionStore,
  fetchWaWebVersion: version.fetchWaWebVersion,
  CloseReason: close.CloseReason,
  identityForPhone: fingerprint.identityForPhone,
  // lower-level modules, for custom pipelines
  core: { close, backoff, keepalive, ackWatch, offlineDrain, version, fingerprint }
};
