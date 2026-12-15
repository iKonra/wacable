'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { classifyClose, describeClose, logoutVerdict, tempBanHoldMs, isProxyFailure, logoutCause, CloseReason } = require('../src/core/close');
const { boom } = require('./helpers');

test('classifies server codes', () => {
  assert.equal(classifyClose({ statusCode: 403 }), CloseReason.BANNED);
  assert.equal(classifyClose({}), CloseReason.TRANSIENT, 'no status code is never a ban');
  assert.equal(classifyClose({ statusCode: 401 }), CloseReason.LOGGED_OUT);
  assert.equal(classifyClose({ statusCode: 406 }), CloseReason.LOGGED_OUT);
  assert.equal(classifyClose({ statusCode: 402 }), CloseReason.TEMP_BANNED);
  assert.equal(classifyClose({ statusCode: 440 }), CloseReason.REPLACED);
  assert.equal(classifyClose({ statusCode: 401, conflictType: 'replaced' }), CloseReason.REPLACED);
  assert.equal(classifyClose({ statusCode: 515 }), CloseReason.RESTART_REQUIRED);
  assert.equal(classifyClose({ statusCode: 405 }), CloseReason.BAD_VERSION);
  assert.equal(classifyClose({ statusCode: 411 }), CloseReason.MULTIDEVICE_MISMATCH);
});

test('describes stream errors and login failures', () => {
  const s = describeClose(boom(401, 'Stream Errored (conflict)', { tag: 'conflict', attrs: { type: 'device_removed' } }));
  assert.equal(s.source, 'stream');
  assert.equal(s.conflictType, 'device_removed');
  assert.equal(logoutCause(s), 'device_removed');
  const f = describeClose(boom(402, 'Connection Failure', { reason: '402', expire: '3600' }));
  assert.equal(f.source, 'failure');
  assert.equal(f.expireSec, 3600);
  assert.equal(logoutCause(describeClose(boom(401, 'Intentional Logout'))), 'own_logout');
});

test('a 401 is verified once before being confirmed', () => {
  const st = {};
  assert.equal(logoutVerdict(st, { now: 1000 }).action, 'verify');
  assert.deepEqual(logoutVerdict(st, { now: 2000 }), { action: 'confirm', verified: true });
  assert.equal(logoutVerdict(st, { manual: true }).action, 'confirm');
});

test('temp-ban hold is clamped', () => {
  assert.equal(tempBanHoldMs(null), 3600000);
  assert.equal(tempBanHoldMs(1), 300000);
  assert.equal(tempBanHoldMs(10 ** 9), 86400000);
});

test('proxy failures only count when unambiguous', () => {
  assert.equal(isProxyFailure({ hasProxy: false, reason: 'ECONNREFUSED' }), false);
  assert.equal(isProxyFailure({ hasProxy: true, reason: 'connect ECONNREFUSED' }), true);
  assert.equal(isProxyFailure({ hasProxy: true, reason: 'ECONNRESET', established: true }), false);
  assert.equal(isProxyFailure({ hasProxy: true, statusCode: 515, pairing: true }), false);
});
