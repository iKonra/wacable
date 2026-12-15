'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { startAckWatch, allowDeafReconnect } = require('../src/core/ack-watch');
const { startOfflineDrain } = require('../src/core/offline-drain');
const { startKeepAlive } = require('../src/core/keepalive');
const { chooseVersion, compareVersions, fetchWaWebVersion, VersionStore } = require('../src/core/version');
const { TtlCache } = require('../src/core/ttl-cache');
const { MessageStore } = require('../src/store/message-store');
const { browserForPhone, countryForPhone, identityForPhone } = require('../src/identity/fingerprint');
const { proxyLabel } = require('../src/net/proxy-agent');
const { installQuietLibsignal } = require('../src/util/quiet-libsignal');
const { summarize, normalizeReason } = require('../src/telemetry/conn-log');

test('ack watch detects a deaf socket once', () => {
  let t = 0; const deaf = [];
  const w = startAckWatch({ autoStart: false, now: () => t, timeoutMs: 100, onDeaf: (i) => deaf.push(i) });
  w.sent('a'); w.sent('b'); w.acked('a');
  t = 50; assert.equal(w.check(), false);
  t = 150; assert.equal(w.check(), true);
  assert.equal(deaf.length, 1);
  assert.equal(w.check(), false);
  const early = startAckWatch({ autoStart: false, now: () => 0 });
  early.acked('x'); early.sent('x');
  assert.equal(early.pending, 0, 'ack before send is matched');
  const st = {};
  assert.equal(allowDeafReconnect(st, 0), true);
  assert.equal(allowDeafReconnect(st, 1000), false);
});

test('offline drain asks for more batches until complete', async () => {
  let t = 0; let asked = 0; let done = null;
  const d = startOfflineDrain({ autoStart: false, now: () => t, idleMs: 10, requestBatch: async () => { asked++; }, onDone: (i) => { done = i; } });
  assert.equal(d.tick(), false, 'nothing before preview');
  d.preview();
  t = 5; assert.equal(d.tick(), false);
  t = 20; assert.equal(d.tick(), true);
  await new Promise((r) => setImmediate(r));
  assert.equal(asked, 1);
  d.complete();
  assert.deepEqual(done, { reason: 'complete', requests: 1 });
});

test('keepalive reports failures without closing', async () => {
  const fails = []; const restores = []; let cb; let ok = false;
  const k = startKeepAlive({
    ping: async () => { if (!ok) throw new Error('timeout'); }, status: () => 'open',
    onFail: (i) => fails.push(i), onRestore: (i) => restores.push(i),
    setTimer: (fn) => { cb = fn; return {}; }, clearTimer: () => {}
  });
  await cb(); await cb();
  assert.equal(fails.length, 2);
  ok = true; await cb();
  assert.equal(restores[0].fails, 2);
  assert.equal(k.fails, 0);
  k.stop();
});

test('version never goes backwards', () => {
  assert.deepEqual(chooseVersion({ stored: [2, 3000, 5], fetched: [2, 3000, 4], bundled: [2, 3000, 1] }), [2, 3000, 5]);
  assert.deepEqual(chooseVersion({ stored: null, fetched: null, bundled: [2, 3000, 1] }), [2, 3000, 1]);
  assert.equal(compareVersions([2, 1, 0], [2, 0, 9]), 1);
});

test('fetches the client revision from sw.js', async () => {
  const fetchImpl = async () => ({ ok: true, text: async () => 'self.x={\\"client_revision\\":1012345678,' });
  assert.deepEqual(await fetchWaWebVersion({ fetchImpl }), [2, 3000, 1012345678]);
  assert.equal(await fetchWaWebVersion({ fetchImpl: async () => { throw new Error('offline'); } }), null);
  const store = new VersionStore({ bundled: [2, 3000, 1], fetchImpl });
  assert.deepEqual(await store.get(), [2, 3000, 1012345678]);
});

test('ttl cache and message store expire and cap', () => {
  let t = 0;
  const c = new TtlCache({ ttlMs: 10, max: 2, now: () => t });
  c.set('a', 1); c.set('b', 2); c.set('c', 3);
  assert.equal(c.get('a'), undefined);
  t = 20; assert.equal(c.get('b'), undefined);
  const s = new MessageStore({ maxPerChat: 2 });
  for (const id of ['1', '2', '3']) s.put({ key: { remoteJid: 'j', id }, message: { conversation: id } });
  assert.equal(s.get({ remoteJid: 'j', id: '1' }), undefined);
  assert.equal(s.get({ remoteJid: 'j', id: '3' }).conversation, '3');
});

test('identity is stable and coherent', () => {
  assert.deepEqual(browserForPhone('5490000000001'), browserForPhone('5490000000001'));
  assert.equal(countryForPhone('+54 9 11 0000-0000'), 'AR');
  assert.equal(countryForPhone('15550000000'), 'US');
  assert.equal(identityForPhone('5511900000000').language, 'pt');
});

test('proxy labels never leak credentials', () => {
  assert.equal(proxyLabel('socks5://user:secret@10.0.0.1:1080'), '10.0.0.1:1080');
  assert.equal(proxyLabel(null), 'direct');
});

test('quiet libsignal drops only session dumps', () => {
  const seen = [];
  const target = { log: (m) => seen.push(m), info() {}, warn() {}, debug() {} };
  const undo = installQuietLibsignal({ target });
  target.log('Closing session: SessionEntry { privKey }');
  target.log('normal line');
  undo();
  assert.deepEqual(seen, ['normal line']);
});

test('conn-log summary finds mass drops', () => {
  const ev = [
    { t: 'close', ts: 0, lineId: 'a', code: 428, reason: 'x' },
    { t: 'close', ts: 1000, lineId: 'b', code: 428, reason: 'x' },
    { t: 'close', ts: 2000, lineId: 'c', code: 428, reason: 'x' },
    { t: 'open', ts: 5000, lineId: 'a', downMs: 5000 }
  ];
  const s = summarize(ev);
  assert.equal(s.closes, 3);
  assert.equal(s.massDrops.length, 1);
  assert.equal(s.downMsByLine.a, 5000);
  assert.equal(normalizeReason('connect ETIMEDOUT 1.2.3.4:1080'), 'connect ETIMEDOUT <ip>');
});
