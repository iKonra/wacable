/**
 * The receiving side of the engine with a stubbed server: what it answers,
 * what it sends again and to whom, and what reaches the application.
 */
import { EventEmitter } from 'node:events';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { MessageStore } from '../src';
import { account, logger, stubSocket, type Account } from './engine-harness';

const state = vi.hoisted(() => ({ sock: null as any }));
vi.mock('../src/engine/Socket/socket.js', () => ({ makeSocket: () => state.sock }));

// @ts-ignore engine JS module
const { makeMessagesRecvSocket } = await import('../src/engine/Socket/messages-recv.js');
// @ts-ignore engine JS module
const { makeEventBuffer } = await import('../src/engine/Utils/event-buffer.js');
const { proto, DEFAULT_CONNECTION_CONFIG } = await import('../src/engine/index.js');

const settle = (ms = 30) => new Promise((r) => setTimeout(r, ms));
let bot: Account, ana: Account, net: ReturnType<typeof stubSocket>, sock: any, store: MessageStore, upserts: any[];

beforeEach(() => {
  bot = account('5491100000009', '900', 5);
  ana = account('5491100000001', '100');
  store = new MessageStore();
  upserts = [];
  net = stubSocket(bot, [ana], { ev: makeEventBuffer(logger), ws: Object.assign(new EventEmitter(), { isOpen: true }) });
  state.sock = net.sock;
  // the same store and wiring a line uses
  sock = makeMessagesRecvSocket({ ...DEFAULT_CONNECTION_CONFIG, logger, getMessage: store.getMessage, retryRequestDelayMs: 1 } as any);
  sock.ev.on('messages.upsert', ({ messages }: any) => { for (const m of messages) { store.put(m); upserts.push(m); } });
});
afterEach(() => sock.ev.destroy?.());

/** `text` from `who`, encrypted for the bot. */
async function fromPerson(who: Account, id: string, text: string, attrs: Record<string, string> = {}) {
  if (!(await who.repo.validateSession(bot.creds.me.id)).exists) await who.repo.injectE2ESession({ jid: bot.creds.me.id, session: bot.session() });
  const padded = Buffer.concat([proto.Message.encode({ conversation: text }).finish(), Buffer.from([1])]);
  const { type, ciphertext } = await who.repo.encryptMessage({ jid: bot.creds.me.id, data: padded });
  return {
    tag: 'message', attrs: { from: who.pn, sender_lid: `${who.lid}@lid`, id, t: String(Math.floor(Date.now() / 1000)), type: 'text', notify: 'Ana', ...attrs },
    content: [{ tag: 'enc', attrs: { v: '2', type }, content: ciphertext }]
  };
}
const arrive = async (node: any, ms?: number) => { sock.ws.emit(`CB:${node.tag}`, node); await settle(ms); };
const retryFor = (id: string, from: string, count = '1') => ({
  tag: 'receipt', attrs: { from, id, type: 'retry', t: '1766400000' },
  content: [{ tag: 'retry', attrs: { count, id, t: '1766400000', v: '1' } }, { tag: 'registration', attrs: {}, content: Buffer.from([0, 0, 0, 0]) }]
});
const texts = () => upserts.map((m) => m.message?.conversation ?? m.message?.extendedTextMessage?.text);
const messagesSent = () => net.sent.filter((n) => n.tag === 'message');

test('a re-send request for a message someone sent us is not answered with it (GHSA-mchp-4q3r-rw7m)', async () => {
  await arrive(await fromPerson(ana, 'THEIRS', 'I owe you 1000'));
  expect(texts()).toEqual(['I owe you 1000']);
  for (const count of ['1', '2', '3']) await arrive(retryFor('THEIRS', ana.pn, count));
  expect(messagesSent()).toEqual([]);
  expect(net.sent.filter((n) => n.tag === 'ack' && n.attrs.class === 'receipt')).toHaveLength(3); // acknowledged all the same
});

test('one for ours goes again, only to the device that asked', async () => {
  const mine = await sock.sendMessage(ana.pn, { text: 'open until 8' });
  store.put(mine);
  net.sent.length = 0;
  await arrive(retryFor(mine.key.id, ana.pn));
  const [again, ...others] = messagesSent();
  expect(others).toEqual([]);
  expect(again.attrs).toMatchObject({ id: mine.key.id });
  expect(again.content.filter((n: any) => n.tag === 'enc')).toHaveLength(1);
  expect(again.content.some((n: any) => n.tag === 'participants')).toBe(false); // nobody else gets it twice
});

test('after a reconnect it is still sent again, from the message store', async () => {
  store.put({ key: { remoteJid: ana.pn, id: 'BEFORE', fromMe: true }, message: { conversation: 'sent yesterday' } } as any);
  await arrive(retryFor('BEFORE', ana.pn));
  expect(messagesSent().map((n) => n.attrs.id)).toEqual(['BEFORE']);
});

test('a message delivered twice reaches the application once', async () => {
  const node = await fromPerson(ana, 'A', 'hello');
  await arrive(node);
  await arrive(structuredClone(node));
  expect(texts()).toEqual(['hello']);
  expect(net.sent.some((n) => n.tag === 'receipt' && n.attrs.type === 'retry')).toBe(false);
  // Baileys keeps one file per message in the session folder; here they stay in memory
  expect(bot.keys.data['message-secret']).toBeUndefined();
});

test('one that cannot be read is asked for again, and arrives when it comes', async () => {
  await arrive(await fromPerson(ana, 'A', 'first'));
  const broken = await fromPerson(ana, 'B', 'second');
  broken.content[0]!.content = Buffer.from(broken.content[0]!.content);
  (broken.content[0]!.content as Buffer)[20]! ^= 0xff;
  await arrive(broken);
  const [asked] = net.sent.filter((n) => n.tag === 'receipt' && n.attrs.type === 'retry');
  expect(asked.attrs).toMatchObject({ id: 'B', to: ana.pn });
  await arrive(await fromPerson(ana, 'B', 'second'));
  expect(texts().filter(Boolean)).toEqual(['first', 'second']);
});

test('while catching up, one message nobody can read does not hold back the rest', async () => {
  const nodes = [];
  for (const [id, text] of [['1', 'one'], ['2', 'two'], ['3', 'three']] as const) nodes.push(await fromPerson(ana, id, text, { offline: '0' }));
  nodes[1]!.content = [{ tag: 'enc', attrs: { v: '2', type: 'msg' }, content: Buffer.from('garbage') }];
  sock.ws.emit('CB:message', { tag: 'message', attrs: { offline: '0' } }); // not even a message
  for (const node of nodes) sock.ws.emit('CB:message', node);
  await settle(120);
  expect(texts().filter(Boolean)).toEqual(['one', 'three']);
  expect(upserts.every((m) => m.offline)).toBe(true);
});

test('messages of the same person by number and by LID share one session, in parallel too', async () => {
  await arrive(await fromPerson(ana, 'A', 'hello'));
  // the mapping came with the first message: both forms now lead to the same ratchet
  const replies = await Promise.all([ana.pn, `${ana.lid}@lid`, ana.pn, `${ana.lid}@lid`].map((jid) => bot.repo.encryptMessage({ jid, data: Buffer.from(`to ${jid}`) })));
  const read = [];
  for (const { type, ciphertext } of replies) read.push(Buffer.from(await ana.repo.decryptMessage({ jid: bot.creds.me.id, type, ciphertext })).toString());
  expect(read).toHaveLength(4); // a counter used twice would have failed here
  expect(Object.keys((bot.keys as any).data.session).filter((id) => (bot.keys as any).data.session[id])).toEqual(['100_1.0']);
});
