'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { SendGuard, SendBlockedError } = require('../src/send/send-guard');
const { NaturalnessChecker, templateOf } = require('../src/send/naturalness');

const NOW = 10 * 24 * 3600 * 1000;
const base = { lineId: 'L', chat: 'c1', connectedAt: NOW - 3600000, now: NOW };
const code = (fn) => { try { fn(); return 'OK'; } catch (e) { assert.ok(e instanceof SendBlockedError); return e.code; } };

test('replies only, after warm-up', () => {
  const g = new SendGuard();
  assert.equal(code(() => g.check(base)), 'NOT_A_REPLY');
  g.recordIncoming('L', 'c1', NOW - 1000);
  assert.equal(code(() => g.check(base)), 'OK');
  assert.equal(code(() => g.check({ ...base, connectedAt: NOW - 1000 })), 'LINE_WARMUP');
  assert.equal(code(() => g.check({ ...base, connectedAt: 0 })), 'LINE_OFFLINE');
});

test('per-chat burst and unanswered limits', () => {
  const g = new SendGuard({ limits: { perChatBurst: 3, maxUnanswered: 5 } });
  g.recordIncoming('L', 'c1', NOW - 1000);
  for (let i = 0; i < 3; i++) g.recordSend({ lineId: 'L', chat: 'c1', now: NOW - 100 });
  const e = (() => { try { g.check(base); } catch (err) { return err; } })();
  assert.equal(e.code, 'CHAT_BURST');
  assert.ok(e.retryInMs > 0);
  g.recordSend({ lineId: 'L', chat: 'c1', now: NOW - 120000 });
  g.recordSend({ lineId: 'L', chat: 'c1', now: NOW - 120000 });
  assert.equal(code(() => g.check({ ...base, now: NOW + 120000 })), 'UNANSWERED');
  g.recordIncoming('L', 'c1', NOW + 120000);
  assert.equal(code(() => g.check({ ...base, now: NOW + 120000 })), 'OK');
});

test('the same long text to many chats is a broadcast', () => {
  const g = new SendGuard({ limits: { broadcastChats: 2 } });
  const text = 'Hello! This is exactly the same promotional message.';
  for (const c of ['a', 'b']) g.recordSend({ lineId: 'L', chat: c, text, now: NOW - 1000 });
  g.recordIncoming('L', 'c1', NOW - 1000);
  assert.equal(code(() => g.check({ ...base, text })), 'BROADCAST');
});

test('repeated server rejections pause the line', () => {
  const g = new SendGuard();
  g.recordIncoming('L', 'c1', NOW - 1000);
  assert.deepEqual(g.noteServerRejection('L', '463', NOW), { restricted: true, cooldown: false });
  g.noteServerRejection('L', '479', NOW);
  g.noteServerRejection('L', '479', NOW);
  assert.equal(code(() => g.check(base)), 'LINE_COOLDOWN');
  assert.ok(g.restrictedUntil('L', NOW) > NOW);
});

test('new-link ramp lowers the daily cap and snapshot/restore keeps it', () => {
  const g = new SendGuard();
  assert.equal(g.effectiveLimits({ lineId: 'L', linkedAt: NOW - 3600000, now: NOW }).perDay, 250);
  assert.equal(g.effectiveLimits({ lineId: 'L', solo: true, now: NOW }).perDay, Infinity);
  g.recordSend({ lineId: 'L', chat: 'c', now: NOW });
  const h = new SendGuard();
  assert.equal(h.restore(g.snapshot(NOW), NOW), 1);
  assert.equal(h.snapshot(NOW).lines.L.sends.length, 1);
});

test('enqueue sends one at a time', async () => {
  const g = new SendGuard({ sleep: async () => {} });
  const order = [];
  await Promise.all([1, 2, 3].map((n) => g.enqueue('L', async () => { order.push(n); })));
  assert.deepEqual(order, [1, 2, 3]);
});

test('naturalness flags shouting, shorteners and repeats, not data', () => {
  const n = new NaturalnessChecker();
  const codes = (t) => n.analyzeText(t).map((w) => w.code);
  assert.ok(codes('HELLO THIS IS A BIG PROMO FOR YOU').includes('ALL_CAPS'));
  assert.deepEqual(codes('My alias is JUAN.PEREZ.MP and CBU 0000003100012345678901'), []);
  assert.ok(codes('look https://bit.ly/x').includes('SHORTENER'));
  assert.equal(templateOf('I send you $5.000 Juan!'), templateOf('i send you 3000 juan'));
  const ctx = { lineId: 'L', chat: 'c', text: 'Here is your order summary for today' };
  n.record(ctx);
  assert.ok(n.check(ctx).some((w) => w.code === 'SAME_AS_LAST'));
});
