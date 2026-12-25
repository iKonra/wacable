// What the line sends lasts as long as the rest of its chat, and groups are not asked about on every message.
import { EventEmitter } from 'node:events';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { LineManager, SendGuard } from '../src';
import { GroupCache } from '../src/transport/group-cache';
import { createFakeWhatsApp, type FakeUser, type FakeWhatsApp } from '../src/testing';
import { noopLogger } from '../src/util/logger';
import { account, logger, stubSocket, type Account } from './engine-harness';

const state = vi.hoisted(() => ({ sock: null as any, native: null as any, config: null as any }));
// @ts-ignore engine JS module
vi.mock('../src/engine/Socket/socket.js', () => ({ makeSocket: () => state.sock }));
vi.mock('../src/engine/index.js', async (original) => ({ ...(await original() as object), default: (config: any) => { state.config = config; return state.native; } }));
// @ts-ignore engine JS module
const { makeMessagesSocket } = await import('../src/engine/Socket/messages-send.js');
// @ts-ignore engine JS module
const { DEFAULT_CONNECTION_CONFIG } = await import('../src/engine/Defaults/index.js');
// @ts-ignore engine JS module
const { decryptMessageNode } = await import('../src/engine/Utils/decode-wa-message.js');
const { createNativeTransport } = await import('../src');

const ANA = '5491100000001', JID = `${ANA}@s.whatsapp.net`, DAY = 86_400;
const settle = (ms = 30) => new Promise((r) => setTimeout(r, ms));
let wa: FakeWhatsApp, manager: LineManager, ana: FakeUser;
const open = async () => {
  manager = new LineManager({ ...wa.options(), sendGuard: new SendGuard({ limits: { reconnectWarmupMs: 0, warmupMs: 0, minGapMs: 0 } as any, sleep: async () => {} }) });
  const line = manager.add('bot');
  await line.start();
  await line.waitForState('open');
  return line;
};
beforeEach(() => { wa = createFakeWhatsApp(); ana = wa.user(ANA); });
afterEach(async () => { await manager.stopAll(); wa.close(); });

test('the bot follows the time of the chat, also after a restart, until it is turned off', async () => {
  let line = await open();
  await ana.send('hi');
  await line.send(ANA, 'before');
  await ana.setDisappearing(7 * DAY);
  await line.send(ANA, 'after');
  await line.stop();
  line = await open();
  await line.send(ANA, 'restarted');
  await line.send(ANA, 'keep it', { sendOptions: { ephemeralExpiration: 0 } });
  await ana.setDisappearing(0);
  await line.send(ANA, 'off');
  await settle();
  expect(ana.inbox.map((m) => [m.content.text, m.disappearsAfter])).toEqual([
    ['before', undefined], ['after', 7 * DAY], ['restarted', 7 * DAY], ['keep it', undefined], ['off', undefined]
  ]);
});

test('it learns from any message of the chat, under both of its names, and an old one changes nothing', async () => {
  const line = await open();
  const get = (chat: string): number => (line as any)._disappearing.of(chat);
  const say = (contextInfo: any, key: any = {}, at = 1000) => (line as any)._onMessages({ type: 'append', messages: [{ key: { id: `${Math.random()}`, remoteJid: '100@lid', remoteJidAlt: JID, fromMe: false, ...key }, messageTimestamp: at, message: { extendedTextMessage: { text: 'x', contextInfo } } }] });
  say({ stanzaId: 'a plain reply' });
  expect(get(JID)).toBe(0);
  say({ expiration: DAY });
  expect([get(JID), get('100@lid')]).toEqual([DAY, DAY]);
  say({ expiration: 7 * DAY }, {}, 900); // sent before, delivered after
  expect(get(JID)).toBe(DAY);
  say({ stanzaId: 'a plain reply' }, {}, 1100);
  expect(get(JID)).toBe(DAY);
  say({ expiration: 0, ephemeralSettingTimestamp: 1200 }, {}, 1250);
  expect(get(JID)).toBe(0);
  say({ expiration: DAY }, { fromMe: true }, 1300); // ours, on its way when it was turned off
  expect(get(JID)).toBe(0);
  say({ expiration: 90 * DAY, ephemeralSettingTimestamp: 1400 }, { fromMe: true }, 1400); // from the phone
  expect(get(JID)).toBe(90 * DAY);
  say({ expiration: DAY }, { remoteJid: '1203@g.us', remoteJidAlt: undefined, participant: JID }, 1500);
  expect(get('1203@g.us')).toBe(0); // groups: from their data
});

test('setDisappearing() changes the chat, and the bot follows', async () => {
  const line = await open();
  await ana.send('hi');
  await line.setDisappearing(ANA, '24h');
  await line.send(ANA, 'x');
  await line.setDisappearing(ANA, 'off');
  await line.send(ANA, 'y');
  await settle();
  expect(ana.inbox.map((m) => m.message!.protocolMessage?.ephemeralExpiration ?? [m.content.text, m.disappearsAfter])).toEqual([DAY, ['x', DAY], 0, ['y', undefined]]);
  await expect(line.setDisappearing(ANA, '3h' as any)).rejects.toThrow(/off, 24h, 7d, 90d/);
});

test('what the other phone decrypts has the time, and a reaction does not', async () => {
  const bot = account('5491100000009', '900', 5), other = account(ANA, '100');
  const { sock: net, sent, acks } = stubSocket(bot, [account('5491100000009', '900'), other]) as any;
  state.sock = net;
  const sock = makeMessagesSocket({ ...DEFAULT_CONNECTION_CONFIG, logger }, acks);
  const read = async (stanza: any, by: Account) => {
    const mine = stanza.content.find((n: any) => n.tag === 'participants').content.find((n: any) => [by.phone, by.lid].includes(n.attrs.jid.split('@')[0]));
    const { fullMessage, decrypt } = decryptMessageNode({ tag: 'message', attrs: { from: bot.pn, sender_lid: '900@lid', id: stanza.attrs.id, t: '1766400000', type: stanza.attrs.type }, content: mine.content }, by.creds.me.id, by.creds.me.lid, by.repo, logger);
    await decrypt();
    return fullMessage.message;
  };
  const msg = await sock.sendMessage(other.pn, { text: 'hi' }, { ephemeralExpiration: DAY });
  expect((await read(sent.at(-1), other)).extendedTextMessage).toMatchObject({ text: 'hi', contextInfo: { expiration: DAY } });
  const reaction = await sock.sendMessage(other.pn, { react: { text: '👍', key: msg.key } }, { ephemeralExpiration: DAY });
  expect((reaction.message.reactionMessage as any).contextInfo).toBeUndefined();
});

test('groups: asked once, asked again when something changes, and what goes there disappears with the rest', async () => {
  const GROUP = '1203@g.us', sent: any[] = [];
  let timer: number | undefined = DAY;
  const groupMetadata = vi.fn(async (id: string) => ({ id, participants: [], ephemeralDuration: timer }));
  state.native = {
    ev: new EventEmitter(), ws: new EventEmitter(), user: { id: '1:1@s.whatsapp.net' }, groupMetadata,
    // the engine asks for the group's data to encrypt
    sendMessage: async (jid: string, content: any, opts: any) => { if (jid === GROUP) await state.config.cachedGroupMetadata(jid); sent.push([content.text, opts?.ephemeralExpiration]); }
  };
  const conn: any = await createNativeTransport().connect({
    auth: { creds: {}, keys: { get: async () => ({}), set: async () => {} } }, identity: { browser: ['a', 'b', 'c'], country: 'AR', language: 'es' }, agent: null,
    getMessage: async () => undefined, retryCache: {}, hardTimeoutMs: 90_000, logger: noopLogger
  } as any);
  for (const text of ['1', '2', '3']) await conn.send(GROUP, { text });
  await conn.send(GROUP, { text: 'keep' }, { ephemeralExpiration: 0 });
  await conn.send(JID, { text: 'private' });
  expect(groupMetadata).toHaveBeenCalledTimes(1);
  timer = undefined;
  state.native.ws.emit('CB:notification,type:w:gp2', { tag: 'notification', attrs: { from: GROUP, type: 'w:gp2' } });
  await conn.send(GROUP, { text: '4' });
  expect(groupMetadata).toHaveBeenCalledTimes(2);
  state.native.ws.emit('CB:ack,class:message', { tag: 'ack', attrs: { id: 'A', from: GROUP, error: '421' } }); // it did not like who we thought was there
  await conn.send(GROUP, { text: '5' });
  expect(groupMetadata).toHaveBeenCalledTimes(3);
  expect(sent).toEqual([['1', DAY], ['2', DAY], ['3', DAY], ['keep', 0], ['private', undefined], ['4', undefined], ['5', undefined]]);
});

test('the group cache: one question for those who ask at once, none kept from a failure or from before a change', async () => {
  const answers: Array<{ resolve(v: number): void; reject(e: Error): void }> = [];
  const cache = new GroupCache<number>(() => new Promise((resolve, reject) => answers.push({ resolve, reject })));
  const both = Promise.all([cache.get('g'), cache.get('g')]);
  answers[0]!.resolve(1);
  expect(await both).toEqual([1, 1]);
  cache.forget('g');
  const failing = cache.get('g');
  answers[1]!.reject(new Error('rate-overlimit'));
  await expect(failing).rejects.toThrow('rate-overlimit');
  const old = cache.get('g');
  cache.forget('g'); // changed while the answer was on its way
  const fresh = cache.get('g');
  answers[2]!.resolve(2);
  answers[3]!.resolve(3);
  expect([await old, await fresh, await cache.get('g')]).toEqual([2, 3, 3]);
  expect(answers).toHaveLength(4);
});
