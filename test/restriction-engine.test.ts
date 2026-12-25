/**
 * The engine's answer to a rejected send, run against a stubbed socket: a 463
 * must ask the server about the account, without blocking or piling up.
 */
import { EventEmitter } from 'node:events';
import { beforeEach, expect, test, vi } from 'vitest';

const state = vi.hoisted(() => ({ ev: null as any, ws: null as any, lookup: null as any }));

vi.mock('../src/engine/Socket/messages-send.js', () => ({
  messageAckKey: (jid: string, id: string) => `${jid}|${id}`,
  makeMessagesSocket: () => ({
    ev: state.ev,
    ws: state.ws,
    authState: { creds: { me: { id: '5490000000001@s.whatsapp.net' } }, keys: { get: async () => ({}), set: async () => {} } },
    signalRepository: { lidMapping: { getLIDForPN: async () => null, getPNForLID: async () => null } },
    serverProps: {},
    sendNode: async () => {},
    notificationMutex: { mutex: (fn: () => unknown) => fn() },
    issuePrivacyTokens: async () => ({ tag: 'iq', attrs: {} }),
    fetchAccountReachoutTimelock: () => state.lookup(),
    registerSocketEndHandler: () => {},
    registerConnectionEndHandler: () => {},
    onUnexpectedError: (err: unknown) => { throw err; }
  })
}));

// @ts-ignore engine JS module
const { makeEventBuffer } = await import('../src/engine/Utils/event-buffer.js');
const { makeMessagesRecvSocket } = await import('../src/engine/Socket/messages-recv.js');
const settle = () => new Promise((r) => setTimeout(r, 5));
const quiet = { info() {}, warn() {}, debug() {}, trace() {}, error() {}, child() { return quiet; } } as any;
const reject = (id: string, error: string) => state.ws.emit('CB:ack,class:message', { tag: 'ack', attrs: { id, from: '5491100000002@s.whatsapp.net', class: 'message', error } });

let updates: any[];
beforeEach(() => {
  state.ev = makeEventBuffer(quiet);
  state.ws = new EventEmitter();
  updates = [];
  state.ev.on('messages.update', (u: any[]) => updates.push(...u.map((x) => x.key.id)));
  makeMessagesRecvSocket({ logger: quiet, shouldIgnoreJid: () => false } as any);
});

test('a 463 asks the server once at a time, and again for a later one', async () => {
  let asked = 0;
  let answer!: () => void;
  state.lookup = () => { asked++; return new Promise<void>((r) => { answer = r; }); };
  reject('A', '463');
  reject('B', '463');
  await settle();
  expect(asked).toBe(1);
  expect(updates).toEqual(['A', 'B']); // the failed sends are reported without waiting for the answer
  answer();
  await settle();
  reject('C', '463');
  await settle();
  expect(asked).toBe(2);
});

test('a failed query is harmless and other rejections do not ask', async () => {
  let asked = 0;
  state.lookup = async () => { asked++; throw new Error('timeout'); };
  reject('A', '479');
  await settle();
  expect(asked).toBe(0);
  reject('B', '463');
  await settle();
  reject('C', '463');
  await settle();
  expect(asked).toBe(2);
  expect(updates).toEqual(['A', 'B', 'C']);
});

test('the key of a scheduled message and the outcome of ours are passed on', async () => {
  const seen: any[] = [];
  state.ev.on('scheduled-message.reveal', (d: any) => seen.push(d));
  state.ev.on('scheduled-message.post', (d: any) => seen.push(d));
  const notify = (op_name: string, data: any) => state.ws.emit('CB:notification', { tag: 'notification', attrs: { id: '1', from: 's.whatsapp.net', type: 'mex' }, content: [{ tag: 'update', attrs: { op_name }, content: Buffer.from(JSON.stringify({ data })) }] });
  notify('NotificationScheduledMessageReveal', { xwa2_notify_scheduled_message_reveal: { rkid: 'K', rk: 'a_-b', st: '1' } });
  notify('NotificationScheduledMessagePost', { xwa2_notify_scheduled_message_post: { rkid: 'K', status: 'SUCCESS' } });
  await settle();
  expect(seen).toEqual([{ rkid: 'K', rk: 'a_-b', st: '1' }, { rkid: 'K', status: 'SUCCESS' }]);
});
