import { test } from 'vitest';
import assert from 'node:assert/strict';
import { TraceBus, type TraceEvent } from '../src/trace/bus';
import { Cache } from '../src/util/cache';
import { Mutex, TaskQueue } from '../src/util/mutex';
import { WacableError } from '../src/util/errors';
import { describeClose } from '../src/core/close';

test('iq round-trips become spans with latency per xmlns', () => {
  const bus = new TraceBus();
  const events: TraceEvent[] = [];
  bus.on((e) => events.push(e));
  bus.frame('L', 'out', { tag: 'iq', attrs: { id: '1', type: 'get', xmlns: 'w:p' } }, 20, 1000);
  bus.frame('L', 'in', { tag: 'iq', attrs: { id: '1', type: 'result' } }, 30, 1150);
  const iq = events.find((e) => e.type === 'iq');
  assert.ok(iq && iq.type === 'iq');
  assert.equal(iq.ms, 150);
  assert.equal(iq.xmlns, 'w:p');
  const snap = bus.snapshot();
  assert.equal(snap.iq['w:p']!.p50, 150);
  assert.deepEqual(snap.frames, { in: 1, out: 1, bytesIn: 30, bytesOut: 20 });
});

test('outgoing messages are followed through ack, delivery and read', () => {
  const bus = new TraceBus();
  const stages: string[] = [];
  bus.on((e) => { if (e.type === 'message') stages.push(`${e.stage}:${e.ms}`); });
  bus.frame('L', 'out', { tag: 'message', attrs: { id: 'M1', to: 'x@s.whatsapp.net' } }, 100, 0);
  bus.frame('L', 'in', { tag: 'ack', attrs: { id: 'M1', class: 'message' } }, 10, 120);
  bus.frame('L', 'in', { tag: 'receipt', attrs: { id: 'M1' } }, 10, 900);
  bus.frame('L', 'in', { tag: 'receipt', attrs: { id: 'M1', type: 'read' } }, 10, 5000);
  assert.deepEqual(stages, ['sent:0', 'server_ack:120', 'delivered:900', 'read:5000']);
  const m = bus.snapshot().messages;
  assert.equal(m.pendingAck, 0);
  assert.equal(m.ack.p50, 120);
  assert.equal(m.delivery.p50, 900);
  bus.frame('L', 'out', { tag: 'message', attrs: { id: 'M2' } }, 100, 0);
  bus.frame('L', 'in', { tag: 'ack', attrs: { id: 'M2', class: 'message', error: '463' } }, 10, 50);
  assert.equal(stages.at(-1), 'rejected:50');
  assert.equal(bus.snapshot().messages.rejected, 1);
});

test('a throwing listener never breaks the bus', () => {
  const bus = new TraceBus();
  bus.on(() => { throw new Error('boom'); });
  assert.doesNotThrow(() => bus.frame('L', 'in', { tag: 'x', attrs: {} }, 1));
});

test('cache: ttl, lru, seconds-style options and dispose', () => {
  let t = 0;
  const disposed: string[] = [];
  const c = new Cache<string, number>({ max: 2, ttl: 100, now: () => t, dispose: (_v, k) => disposed.push(k) });
  c.set('a', 1); c.set('b', 2);
  c.get('a'); // a is now most recent
  c.set('c', 3); // evicts b
  assert.equal(c.has('b'), false);
  assert.deepEqual(c.mget(['a', 'c', 'zz']), { a: 1, c: 3 });
  t = 200;
  assert.equal(c.get('a'), undefined);
  assert.deepEqual(disposed, ['b', 'a']);
  const s = new Cache({ stdTTL: 5, now: () => t });
  s.set('k', 'v');
  t += 4999; assert.equal(s.get('k'), 'v');
  t += 2; assert.equal(s.get('k'), undefined);
});

test('mutex and queue run one task at a time, in order', async () => {
  const m = new Mutex();
  const order: number[] = [];
  const slow = (n: number, ms: number) => () => new Promise<void>((r) => setTimeout(() => { order.push(n); r(); }, ms));
  const p = [m.runExclusive(slow(1, 20)), m.runExclusive(slow(2, 1)), m.runExclusive(slow(3, 5))];
  assert.equal(m.isLocked(), true);
  await Promise.all(p);
  assert.deepEqual(order, [1, 2, 3]);
  assert.equal(m.isLocked(), false);
  await assert.rejects(m.runExclusive(() => { throw new Error('x'); }));
  assert.equal(await m.runExclusive(() => 7), 7, 'keeps working after a failure');
  const q = new TaskQueue({ concurrency: 1 });
  const out: number[] = [];
  await Promise.all([q.add(slow(10, 10)), q.add(slow(11, 1))]);
  await q.onIdle();
  assert.deepEqual(order.slice(-2), [10, 11]);
  void out;
});

test('WacableError is read by the close classifier like any server close', () => {
  const err = new WacableError('Stream Errored (conflict)', { statusCode: 440, data: { tag: 'conflict', attrs: { type: 'replaced' } } });
  const info = describeClose(err);
  assert.equal(info.statusCode, 440);
  assert.equal(info.conflictType, 'replaced');
  assert.equal(WacableError.is(err), true);
  assert.equal(new WacableError(new Error('wrapped')).message, 'wrapped');
});
