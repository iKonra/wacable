'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { reconnectDelay, ConflictTracker, StableTimer } = require('../src/core/backoff');

test('backoff grows and is capped', () => {
  assert.equal(reconnectDelay(0, { random: () => 1 }), 2000);
  assert.equal(reconnectDelay(3, { random: () => 1 }), 16000);
  assert.equal(reconnectDelay(10, { random: () => 1 }), 120000);
  assert.equal(reconnectDelay(25, { random: () => 1 }), 600000);
  assert.equal(reconnectDelay(0, { random: () => 0 }), 800);
});

test('repeated "replaced" closes trigger a hold', () => {
  const c = new ConflictTracker({ max: 3, holdMs: 99 });
  assert.equal(c.note(0).hold, false);
  assert.equal(c.note(1).hold, false);
  assert.deepEqual(c.note(2), { hold: true, count: 3, holdMs: 99 });
  assert.equal(c.note(3).count, 1, 'resets after a hold');
});

test('stable timer resets only after staying open', () => {
  let fired = 0; let cb;
  const t = new StableTimer({ onStable: () => fired++, setTimer: (fn) => { cb = fn; return {}; }, clearTimer: () => { cb = null; } });
  t.arm();
  t.disarm();
  assert.equal(cb, null);
  t.arm();
  cb();
  assert.equal(fired, 1);
});
