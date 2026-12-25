// What the transport tells the line about the engine's events.
import { EventEmitter } from 'node:events';
import { beforeEach, expect, test, vi } from 'vitest';
import { noopLogger } from '../src/util/logger';

const state = vi.hoisted(() => ({ sock: null as any }));
vi.mock('../src/engine/index.js', async (original) => ({ ...(await original() as object), default: () => state.sock }));
const { createNativeTransport } = await import('../src');

let conn: any, receipts: any[];
beforeEach(async () => {
  state.sock = { ev: new EventEmitter(), ws: new EventEmitter(), user: { id: '5490000000001:1@s.whatsapp.net' } };
  conn = await createNativeTransport().connect({
    auth: { creds: {}, keys: { get: async () => ({}), set: async () => {} } }, identity: { browser: ['a', 'b', 'c'], country: 'AR', language: 'es' }, agent: null,
    getMessage: async () => undefined, retryCache: {} as any, hardTimeoutMs: 90_000, logger: noopLogger as any
  } as any);
  receipts = [];
  conn.on('receipt', (r: any) => receipts.push(r));
});

test('a private receipt is reported once, a group or status one per person', () => {
  const key = { id: 'A', fromMe: true, remoteJid: '5491100000001@s.whatsapp.net' };
  // the engine announces a private receipt twice: as the message's status and with its time
  state.sock.ev.emit('messages.update', [{ key, update: { status: 4 } }]);
  state.sock.ev.emit('message-receipt.update', [{ key, receipt: { userJid: key.remoteJid, readTimestamp: 1 } }]);
  for (const remoteJid of ['120363000000000000@g.us', 'status@broadcast']) {
    state.sock.ev.emit('message-receipt.update', [{ key: { ...key, remoteJid }, receipt: { userJid: '100@lid', readTimestamp: 1 } }]);
  }
  expect(receipts).toEqual([
    { id: 'A', remoteJid: key.remoteJid, status: 'read' },
    { id: 'A', remoteJid: '120363000000000000@g.us', participant: '100@lid', status: 'read' },
    { id: 'A', remoteJid: 'status@broadcast', participant: '100@lid', status: 'read' }
  ]);
});

test('statuses delivered on their own stanza count as catch-up traffic', () => {
  const seen: string[] = [];
  conn.on('offline:activity', () => seen.push('activity'));
  state.sock.ws.emit('CB:status', { tag: 'status', attrs: { offline: '0' } });
  state.sock.ws.emit('CB:message', { tag: 'message', attrs: {} }); // live
  expect(seen).toEqual(['activity']);
});
