import { test } from 'vitest';
import assert from 'node:assert/strict';
import { Line, LineManager, type CallEvent } from '../src';
import { tmpDir, fakeTransport, tick, type FakeConnection } from './helpers';

async function openLine(opts = {}) {
  const transport = fakeTransport();
  const line = new Line({ id: 'L1', transport, authDir: tmpDir() + '/L1', versionStore: null, ...opts });
  await line.start();
  const conn = transport.conns[0] as FakeConnection;
  conn.open();
  return { line, conn, transport };
}

const offer = (over: Partial<CallEvent> = {}): CallEvent => ({
  id: 'CALL1', from: '5490000000002@s.whatsapp.net', chatId: '5490000000002@s.whatsapp.net',
  status: 'offer', offline: false, at: Date.now(), ...over
});

test('block / unblock take a phone number or a JID', async () => {
  const { line, conn } = await openLine();
  await line.block('+54 9 11 0000-0002');
  await line.block('123456789@lid');
  await line.unblock('5491100000002');
  assert.deepEqual(conn.blocks, [
    { jid: '5491100000002@s.whatsapp.net', action: 'block' },
    { jid: '123456789@lid', action: 'block' },
    { jid: '5491100000002@s.whatsapp.net', action: 'unblock' }
  ]);
  assert.deepEqual(await line.blocklist(), ['123456789@lid']);
  await line.stop();
});

test('blocking needs an open line', async () => {
  const transport = fakeTransport();
  const line = new Line({ id: 'L1', transport, authDir: tmpDir() + '/L1', versionStore: null });
  await assert.rejects(line.block('5491100000002'), { code: 'LINE_OFFLINE' });
  await assert.rejects(line.blocklist(), { code: 'LINE_OFFLINE' });
});

test('a transport without blocking reports NOT_SUPPORTED', async () => {
  const { line, conn } = await openLine();
  delete (conn as any).updateBlock;
  await assert.rejects(line.block('5491100000002'), { code: 'NOT_SUPPORTED' });
  await line.stop();
});

test('block list changes from other devices are emitted', async () => {
  const { line, conn } = await openLine();
  const got: unknown[] = [];
  line.on('blocklist', (u) => got.push(u));
  conn.emit('blocklist', { jids: ['1@lid'], type: 'add' });
  conn.emit('blocklist', { jids: [], type: 'remove' });
  assert.deepEqual(got, [{ jids: ['1@lid'], type: 'add' }]);
  await line.stop();
});

test('calls are emitted and not declined by default', async () => {
  const { line, conn } = await openLine();
  const calls: CallEvent[] = [];
  line.on('call', (c) => calls.push(c));
  conn.emit('call', offer());
  await tick();
  assert.equal(calls.length, 1);
  assert.equal(calls[0].status, 'offer');
  assert.equal(conn.rejectedCalls.length, 0);
  await line.rejectCall(calls[0]);
  assert.deepEqual(conn.rejectedCalls, [{ callId: 'CALL1', from: '5490000000002@s.whatsapp.net' }]);
  await line.stop();
});

test('rejectCalls: true declines live offers only', async () => {
  const { line, conn } = await openLine({ rejectCalls: true });
  const calls: Array<CallEvent & { rejected?: boolean }> = [];
  line.on('call', (c) => calls.push(c));
  conn.emit('call', offer());
  conn.emit('call', offer({ id: 'OLD', offline: true }));
  conn.emit('call', offer({ id: 'CALL1', status: 'terminate' }));
  await tick();
  assert.deepEqual(conn.rejectedCalls.map((c) => c.callId), ['CALL1']);
  assert.equal(calls.find((c) => c.id === 'CALL1' && c.status === 'offer')?.rejected, true);
  assert.equal(calls.find((c) => c.id === 'OLD')?.rejected, undefined);
  await line.stop();
});

test('rejectCalls can decide per call', async () => {
  const { line, conn } = await openLine({ rejectCalls: (c: CallEvent) => !!c.isVideo });
  conn.emit('call', offer({ id: 'VOICE' }));
  conn.emit('call', offer({ id: 'VIDEO', isVideo: true }));
  await tick();
  assert.deepEqual(conn.rejectedCalls.map((c) => c.callId), ['VIDEO']);
  await line.stop();
});

test('a failed decline is a warning, the call is still emitted', async () => {
  const { line, conn } = await openLine({ rejectCalls: true });
  (conn as any).rejectCall = async () => { throw new Error('boom'); };
  const warns: unknown[] = [];
  const calls: unknown[] = [];
  line.on('warn', (w) => warns.push(w));
  line.on('call', (c) => calls.push(c));
  conn.emit('call', offer());
  await tick(); await tick();
  assert.deepEqual(warns, [{ code: 'CALL_REJECT_FAILED', callId: 'CALL1' }]);
  assert.equal(calls.length, 1);
  await line.stop();
});

test('LineManager forwards call and blocklist events', async () => {
  const transport = fakeTransport();
  const mgr = new LineManager({ transport, authRoot: tmpDir(), versionStore: null });
  const line = mgr.add('A');
  await line.start();
  transport.conns[0].open();
  const seen: string[] = [];
  mgr.on('call', (l, c) => seen.push(`${l.id}:call:${c.id}`));
  mgr.on('blocklist', (l, u) => seen.push(`${l.id}:block:${u.jids[0]}`));
  transport.conns[0].emit('call', offer());
  transport.conns[0].emit('blocklist', { jids: ['9@lid'], type: 'add' });
  await tick();
  assert.deepEqual(seen, ['A:call:CALL1', 'A:block:9@lid']);
  await line.stop();
});

// ---- voice calls through the Line ------------------------------------------------

import { EventEmitter as Emitter } from 'node:events';
import type { CallAdapter, CallNode, AudioCodec } from '../src/voip';

function callAdapter() {
  const bus = new Emitter();
  const sent: CallNode[] = [];
  const adapter: CallAdapter = {
    selfLid: () => '111111111111111:1@lid',
    resolveLid: async () => '222222222222222@lid',
    devices: async () => ['222222222222222:0@lid'],
    encryptCallKey: async () => ({ type: 'msg', ciphertext: Buffer.from('ct') }),
    decryptCallKey: async () => Buffer.alloc(32, 1),
    deviceIdentity: () => null,
    messageId: () => 'MID',
    sendNode: async (n) => { sent.push(n); },
    onCallNode: (fn) => { bus.on('node', fn); return () => bus.off('node', fn); }
  };
  return { adapter, sent, deliver: (n: CallNode) => bus.emit('node', n) };
}
const silentCodec = (): AudioCodec => ({ name: 'none', encode: () => new Uint8Array([1]), decode: () => new Int16Array(0) });
const liveOffer = (id: string): CallNode => ({
  tag: 'call', attrs: { from: '222222222222222:0@lid' }, content: [{
    tag: 'offer', attrs: { 'call-id': id, 'call-creator': '222222222222222@lid' },
    content: [
      { tag: 'enc', attrs: { type: 'msg' }, content: Buffer.from('ct') },
      { tag: 'relay', attrs: {}, content: [{ tag: 'te2', attrs: {}, content: Buffer.from([10, 0, 0, 1, 0, 80]) }] }
    ]
  }]
});

async function openCallLine(opts: Record<string, unknown> = {}) {
  const ca = callAdapter();
  const transport = fakeTransport({ extend: (c) => { (c as any).callAdapter = ca.adapter; } });
  const line = new Line({ id: 'L1', transport, authDir: tmpDir() + '/L1', versionStore: null, calls: { codec: silentCodec }, ...opts });
  await line.start();
  (transport.conns[0] as FakeConnection).open();
  return { line, ...ca };
}

test('line.call() sends an offer; it needs an open line', async () => {
  const transport = fakeTransport();
  const offline = new Line({ id: 'L0', transport, authDir: tmpDir() + '/L0', versionStore: null });
  await assert.rejects(offline.call('5491100000002'), { code: 'LINE_OFFLINE' });
  await offline.start();
  (transport.conns[0] as FakeConnection).open();
  await assert.rejects(offline.call('5491100000002'), { code: 'NOT_SUPPORTED' }, 'transport without calls');
  await offline.stop();

  const { line, sent } = await openCallLine();
  const call = await line.call('5491100000002');
  assert.equal(call.state, 'calling');
  assert.equal(sent[0].attrs.to, '222222222222222@lid');
  assert.deepEqual(line.activeCalls().map((c) => c.id), [call.id]);
  await call.hangup();
  assert.equal(line.activeCalls().length, 0);
  await line.stop();
});

test('incomingCall: only with a listener, and never for calls rejectCalls declines', async () => {
  const quiet = await openCallLine();
  quiet.deliver(liveOffer('Q1'));
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(quiet.sent.length, 0, 'no listener: the offer is left alone (no preaccept)');
  await quiet.line.stop();

  const { line, sent, deliver } = await openCallLine();
  const got: string[] = [];
  line.on('incomingCall', (c) => got.push(c.id));
  deliver(liveOffer('C1'));
  await new Promise((r) => setTimeout(r, 20));
  assert.deepEqual(got, ['C1']);
  assert.equal(voipChild(sent[0]), 'preaccept');
  await line.stop();

  const declining = await openCallLine({ rejectCalls: true });
  const seen: string[] = [];
  declining.line.on('incomingCall', (c) => seen.push(c.id));
  declining.deliver(liveOffer('C2'));
  await new Promise((r) => setTimeout(r, 20));
  assert.deepEqual(seen, []);
  assert.equal(declining.sent.length, 0);
  await declining.line.stop();
});

test('a missing codec fails line.call() before anything is sent', async () => {
  const { line, sent } = await openCallLine({ calls: { codec: async () => { throw Object.assign(new Error('no opus'), { code: 'CODEC_UNAVAILABLE' }); } } });
  await assert.rejects(line.call('5491100000002'), { code: 'CODEC_UNAVAILABLE' });
  assert.equal(sent.length, 0);
  await line.stop();
});

const voipChild = (n: CallNode) => (Array.isArray(n.content) ? (n.content[0] as CallNode).tag : '');
