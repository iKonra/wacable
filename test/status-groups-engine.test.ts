/**
 * Statuses and groups through the real engine, with a stubbed server: what
 * goes on the wire, and whether another account's engine can read it.
 */
import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { expect, test, vi } from 'vitest';
import vectors from './fixtures/sealed-baileys-7.3.0.json';

const state = vi.hoisted(() => ({ sock: null as any }));
vi.mock('../src/engine/Socket/socket.js', () => ({ makeSocket: () => state.sock }));

// @ts-ignore engine JS module
const { makeMessagesSocket } = await import('../src/engine/Socket/messages-send.js');
// @ts-ignore engine JS module
const { makeSignalRepository } = await import('../src/engine/Signal/repository.js');
// @ts-ignore engine JS module
const { initAuthCreds } = await import('../src/engine/Utils/auth-utils.js');
// @ts-ignore engine JS module
const { Curve, generateSignalPubKey, encodeBigEndian } = await import('../src/engine/Utils/index.js');
// @ts-ignore engine JS module
const { decryptMessageNode } = await import('../src/engine/Utils/decode-wa-message.js');
// @ts-ignore engine JS module
const { processHistoryMessage } = await import('../src/engine/Utils/history.js');
const { proto, DEFAULT_CONNECTION_CONFIG } = await import('../src/engine/index.js');
const { openAnswer, toCreatedGroup } = await import('../src/transport/native');
// @ts-ignore engine JS module
const { openScheduledMessage } = await import('../src/engine/Utils/scheduled-messages.js');
const { toStatus, toStatusDeleted } = await import('../src/line/statuses');

const logger: any = { trace() {}, debug() {}, info() {}, warn() {}, error() {}, child() { return logger; } };
const STATUS = 'status@broadcast';

function memoryKeys() {
  const data: Record<string, Record<string, any>> = {};
  return {
    get: async (type: string, ids: string[]) => Object.fromEntries(ids.filter((id) => data[type]?.[id] != null).map((id) => [id, data[type]![id]])),
    set: async (update: Record<string, Record<string, any>>) => {
      for (const [type, items] of Object.entries(update)) for (const [id, v] of Object.entries(items)) (data[type] ??= {})[id] = v;
    },
    transaction: async (fn: () => Promise<any>) => fn()
  };
}

/** One device: its engine-side keys and the bundle the server hands out for it. */
function account(phone: string, lid: string, device = 0) {
  const creds: any = initAuthCreds();
  const suffix = device ? `:${device}` : '';
  creds.me = { id: `${phone}${suffix}@s.whatsapp.net`, lid: `${lid}${suffix}@lid` };
  creds.account = { details: Buffer.from('d'), accountSignatureKey: Buffer.alloc(32), accountSignature: Buffer.alloc(64), deviceSignature: Buffer.alloc(64) };
  const keys = memoryKeys();
  const preKey = Curve.generateKeyPair();
  void keys.set({ 'pre-key': { 1: preKey } });
  const node = (tag: string, content: unknown) => ({ tag, attrs: {}, content });
  const bundle = (jid: string) => ({
    tag: 'user', attrs: { jid }, content: [
      node('registration', encodeBigEndian(creds.registrationId)),
      node('identity', creds.signedIdentityKey.public),
      node('skey', [node('id', encodeBigEndian(creds.signedPreKey.keyId, 3)), node('value', creds.signedPreKey.keyPair.public), node('signature', creds.signedPreKey.signature)]),
      node('key', [node('id', encodeBigEndian(1, 3)), node('value', preKey.public)])
    ]
  });
  return { phone, lid, pn: `${phone}@s.whatsapp.net`, creds, keys, bundle, repo: makeSignalRepository({ creds, keys }, logger) };
}

function server(me: ReturnType<typeof account>, others: ReturnType<typeof account>[]) {
  const sent: any[] = [], queries: any[] = [];
  const answers: Record<string, any> = {};
  const byUser = new Map(others.flatMap((o) => [[o.phone, o], [o.lid, o]] as const));
  state.sock = {
    ev: Object.assign(new EventEmitter(), { createBufferedFunction: (fn: unknown) => fn }),
    ws: new EventEmitter(),
    authState: { creds: me.creds, keys: me.keys },
    signalRepository: me.repo,
    user: me.creds.me,
    serverProps: {},
    registerSocketEndHandler: () => {},
    generateMessageTag: () => 'tag',
    sendNode: async (n: any) => { sent.push(n); },
    executeUSyncQuery: async (q: any) => ({
      list: q.users.map((u: any) => byUser.get(u.id.split('@')[0])).filter(Boolean)
        .map((o: any) => ({ id: o.pn, lid: `${o.lid}@lid`, devices: { deviceList: [{ id: 0 }] } }))
    }),
    query: async (n: any) => {
      queries.push(n);
      if (n.attrs.xmlns === 'encrypt') {
        return { tag: 'iq', attrs: {}, content: [{ tag: 'list', attrs: {}, content: n.content[0].content.map(({ attrs }: any) => byUser.get(attrs.jid.split('@')[0])!.bundle(attrs.jid)) }] };
      }
      return answers[n.content[0].tag];
    }
  };
  const sock = makeMessagesSocket({ ...DEFAULT_CONNECTION_CONFIG, logger });
  return { sock, sent, queries, answers };
}

/** What the server delivers to one recipient of a broadcast stanza. */
function deliver(stanza: any, from: ReturnType<typeof account>, to: ReturnType<typeof account>) {
  const mine = stanza.content.find((n: any) => n.tag === 'participants').content.find((n: any) => n.attrs.jid === to.pn);
  return {
    tag: 'message',
    attrs: { from: STATUS, participant: from.pn, participant_lid: `${from.lid}@lid`, id: stanza.attrs.id, t: String(Math.floor(Date.now() / 1000)), type: stanza.attrs.type, notify: 'Bot' },
    content: [...(mine ? mine.content : []), ...stanza.content.filter((n: any) => n.tag === 'enc')]
  };
}

async function read(node: any, by: ReturnType<typeof account>): Promise<any> {
  const { fullMessage, decrypt } = decryptMessageNode(node, by.creds.me.id, by.creds.me.lid, by.repo, logger);
  await decrypt();
  return fullMessage;
}

/** What the server delivers to one person in a private chat. */
function deliverPrivate(stanza: any, from: ReturnType<typeof account>, to: ReturnType<typeof account>) {
  const mine = stanza.content.find((n: any) => n.tag === 'participants').content.find((n: any) => n.attrs.jid.split('@')[0] === to.phone || n.attrs.jid.split('@')[0] === to.lid);
  return { tag: 'message', attrs: { from: from.pn, sender_lid: `${from.lid}@lid`, id: stanza.attrs.id, t: '1766400000', type: stanza.attrs.type, notify: 'Bot' }, content: mine.content };
}

test('a status posted by one engine is read by another, and so is its deletion', async () => {
  const bot = account('5491100000009', '900', 5);
  const phone = account('5491100000009', '900'); // the bot's own phone
  const ana = account('5491100000001', '100');
  const { sock, sent } = server(bot, [phone, ana]);
  const audience = { statusJidList: [ana.pn, phone.pn] };

  const msg = await sock.sendMessage(STATUS, { text: 'open until 8' }, { ...audience, backgroundColor: '#1f7a5c', font: 2 });
  const stanza = sent.at(-1);
  expect(stanza.attrs).toMatchObject({ to: STATUS, id: msg.key.id, type: 'text' });
  expect(stanza.content.find((n: any) => n.tag === 'participants').content.map((n: any) => n.attrs.jid).sort()).toEqual([ana.pn, phone.pn].sort());

  for (const reader of [ana, phone]) {
    const got = await read(deliver(stanza, bot, reader), reader);
    expect(got.messageStubParameters ?? []).toEqual([]);
    expect(got.message.extendedTextMessage).toMatchObject({ text: 'open until 8', backgroundArgb: 0xff1f7a5c, font: 2 });
  }
  const second = await sock.sendMessage(STATUS, { text: 'closed' }, audience);
  const got = await read(deliver(sent.at(-1), bot, ana), ana);
  expect(toStatus(got)).toMatchObject({ id: second.key.id, kind: 'text', text: 'closed', name: 'Bot', phone: bot.phone });

  await sock.sendMessage(STATUS, { delete: { remoteJid: STATUS, fromMe: true, id: second.key.id } }, audience);
  expect(sent.at(-1).attrs.edit).toBe('7');
  expect(toStatusDeleted(await read(deliver(sent.at(-1), bot, ana), ana))).toEqual({ id: second.key.id, from: got.key.participant });
});

test('the engine marks what was sent while the device was away', async () => {
  const bot = account('5491100000009', '900', 5);
  const ana = account('5491100000001', '100');
  const { sock, sent } = server(bot, [ana]);
  await sock.sendMessage(STATUS, { text: 'hi' }, { statusJidList: [ana.pn] });
  const node: any = deliver(sent.at(-1), bot, ana);
  expect((await read(structuredClone(node), ana)).offline).toBeUndefined();
  await sock.sendMessage(STATUS, { text: 'again' }, { statusJidList: [ana.pn] });
  const late: any = deliver(sent.at(-1), bot, ana);
  late.attrs.offline = '0'; // the server numbers them from 0
  const got = await read(late, ana);
  expect(got).toMatchObject({ offline: true, message: { extendedTextMessage: { text: 'again' } } });
});

test('creating a group: the request, and who the server left out', async () => {
  const bot = account('5491100000009', '900', 5);
  const { sock, queries, answers } = server(bot, []);
  answers.create = { tag: 'iq', attrs: {}, content: [{
    tag: 'group', attrs: { id: '120363001', subject: 'Team', creation: '1', s_t: '1', creator: '900@lid', addressing_mode: 'lid' },
    content: [
      { tag: 'participant', attrs: { jid: '900@lid', phone_number: bot.pn, type: 'superadmin' } },
      { tag: 'participant', attrs: { jid: '100@lid', phone_number: '5491100000001@s.whatsapp.net' } },
      { tag: 'participant', attrs: { jid: '200@lid', error: '403' }, content: [{ tag: 'add_request', attrs: { code: 'abc', expiration: '1' } }] }
    ]
  }] };
  const group = toCreatedGroup(await sock.groupCreate('Team', ['5491100000001@s.whatsapp.net', '5491100000002@s.whatsapp.net']));
  expect(queries[0].attrs).toMatchObject({ type: 'set', xmlns: 'w:g2', to: '@g.us' });
  expect(queries[0].content[0]).toMatchObject({ tag: 'create', attrs: { subject: 'Team' }, content: [{ attrs: { jid: '5491100000001@s.whatsapp.net' } }, { attrs: { jid: '5491100000002@s.whatsapp.net' } }] });
  expect(group).toEqual({
    id: '120363001@g.us', subject: 'Team',
    members: [{ id: '900@lid', phone: '5491100000009', admin: true }, { id: '100@lid', phone: '5491100000001', admin: false }],
    notAdded: [{ id: '200@lid', code: '403' }]
  });
});

test('the statuses in the history sync are kept', () => {
  const H = (proto as any).HistorySync;
  const bytes = H.encode(H.fromObject({
    syncType: H.HistorySyncType.INITIAL_STATUS_V3,
    statusV3Messages: [
      { key: { remoteJid: STATUS, fromMe: false, id: 'A' }, participant: '100@lid', messageTimestamp: 1766400000, message: { extendedTextMessage: { text: 'hi' } } },
      { key: { remoteJid: STATUS, fromMe: false, id: 'EMPTY' }, participant: '100@lid' }
    ]
  })).finish();
  const { messages } = processHistoryMessage(H.decode(bytes), logger);
  expect(messages).toHaveLength(1);
  expect(toStatus(messages[0] as any)).toMatchObject({ id: 'A', from: '100@lid', text: 'hi', postedAt: 1766400000_000 });
});

test('a scheduled message: what the server gets, and the recipient opens it only with the key', async () => {
  const bot = account('5491100000009', '900', 5);
  const ana = account('5491100000001', '100');
  const { sock, sent } = server(bot, [ana]);
  const at = 1800000000;
  const msg = await sock.sendMessage(ana.pn, { text: 'happy birthday' }, { scheduledTimestamp: at });
  const stanza = sent.at(-1);
  expect(stanza.attrs.type).toBe('text');
  const meta = stanza.content.find((n: any) => n.tag === 'meta');
  expect(meta.attrs).toEqual({ type: 'scheduled_message', st: String(at) });
  const [key] = meta.content;
  expect(key.attrs.rkid).toBe(msg.revealKeyId);
  expect(key.content).toHaveLength(32);

  const got = await read(deliverPrivate(stanza, bot, ana), ana);
  const sealed = got.message.conditionalRevealMessage;
  expect(JSON.stringify(got.message)).not.toContain('happy');
  expect(sealed.revealKeyId).toBe(msg.revealKeyId);
  expect(() => openScheduledMessage(sealed, Buffer.alloc(32))).toThrow();
  const inner: any = openScheduledMessage(sealed, key.content, got.message.messageContextInfo.messageSecret);
  expect(inner.extendedTextMessage.text).toBe('happy birthday');
  expect(Buffer.from(inner.messageContextInfo.messageSecret)).toEqual(Buffer.from(got.message.messageContextInfo.messageSecret));

  await sock.unscheduleMessage(ana.pn, { id: msg.key.id }, msg.revealKeyId);
  const cancel = sent.at(-1);
  expect(cancel.attrs.edit).toBe('7');
  expect(cancel.content.find((n: any) => n.tag === 'meta')).toEqual({ tag: 'meta', attrs: { type: 'scheduled_message' }, content: [{ tag: 'key', attrs: { rkid: msg.revealKeyId } }] });
  expect((await read(deliverPrivate(cancel, bot, ana), ana)).message.protocolMessage).toMatchObject({ type: 32, key: { id: msg.key.id } });

  await expect(sock.sendMessage(ana.pn, { poll: { name: 'x', values: ['a', 'b'] } }, { scheduledTimestamp: at })).rejects.toThrow(/can be scheduled/);
});

test('polls and events go out complete, and answers from another library open whatever JID it used', async () => {
  const bot = account('5491100000009', '900', 5);
  const ana = account('5491100000001', '100');
  const { sock, sent } = server(bot, [ana]);
  await sock.sendMessage(ana.pn, { poll: { name: 'Lunch?', values: ['Pizza', 'Sushi'], selectableCount: 1 } });
  expect(sent.at(-1).attrs.type).toBe('poll');
  const poll = (await read(deliverPrivate(sent.at(-1), bot, ana), ana)).message;
  expect(poll.messageContextInfo.messageSecret).toHaveLength(32);
  expect(poll.pollCreationMessageV3).toMatchObject({ name: 'Lunch?', selectableOptionsCount: 1 });

  await sock.sendMessage(ana.pn, { event: { name: 'Party', startDate: new Date(1766400000_500), endDate: new Date(1766403600_500), location: { name: 'Home' }, extraGuestsAllowed: true, reminderOffsetSec: 3600 } });
  const event = (await read(deliverPrivate(sent.at(-1), bot, ana), ana)).message.eventMessage;
  expect(event).toMatchObject({ name: 'Party', location: { name: 'Home' }, hasReminder: true, extraGuestsAllowed: true });
  expect([event.startTime, event.endTime, event.reminderOffsetSec].map(Number)).toEqual([1766400000, 1766403600, 3600]);

  const original = { id: vectors.id, secret: Buffer.from(vectors.secret, 'hex'), author: null };
  const engine = { authState: { creds: bot.creds }, signalRepository: { lidMapping: { getPNForLID: async (j: string) => (j === '100@lid' ? ana.pn : null), getLIDForPN: async (j: string) => (j === ana.pn ? '100@lid' : null) } } };
  const from = (remoteJid: string) => ({ remoteJid, fromMe: false, id: 'ANSWER' });
  const sealed = (v: { encPayload: string }) => ({ encPayload: Buffer.from(v.encPayload, 'hex'), encIv: Buffer.from(vectors.iv, 'hex') });
  const sushi = createHash('sha256').update('Sushi').digest('hex');
  for (const v of [vectors.voteLid, vectors.votePn, vectors.voteMixed]) {
    for (const jid of ['100@lid', ana.pn]) {
      expect(await openAnswer(engine, { key: from(jid), message: { pollUpdateMessage: { vote: sealed(v) } } }, original)).toEqual({ options: [sushi] });
    }
  }
  expect(await openAnswer(engine, { key: from('100@lid'), message: { encEventResponseMessage: sealed(vectors.event) } }, original)).toEqual({ response: 'maybe', at: 1766400000123 });
  const edit = { key: from('100@lid'), message: { secretEncryptedMessage: sealed(vectors.edit) } };
  expect(await openAnswer(engine, edit, { ...original, author: from('100@lid') })).toMatchObject({ edited: { conversation: 'fixed' } });
  // somebody else cannot edit it, and a damaged vote is null, not an exception
  expect(await openAnswer(engine, edit, original)).toBeNull();
  const broken = sealed(vectors.voteLid);
  broken.encPayload[0]! ^= 1;
  expect(await openAnswer(engine, { key: from('100@lid'), message: { pollUpdateMessage: { vote: broken } } }, original)).toBeNull();
});

test('username lookup: found, needs a key, nobody', async () => {
  const { sock, queries, answers } = server(account('5491100000009', '900', 5), []);
  const user = (attrs: any, contact: any) => ({ tag: 'iq', attrs: {}, content: [{ tag: 'usync', attrs: {}, content: [{ tag: 'list', attrs: {}, content: [{ tag: 'user', attrs, content: [{ tag: 'contact', attrs: contact }] }] }] }] });
  answers.usync = user({ jid: '100@lid' }, { type: 'in' });
  expect(await sock.resolveUsername('ana', '1234')).toEqual({ lid: '100@lid' });
  const [query, list] = queries.at(-1).content[0].content;
  expect(query.content).toEqual([{ tag: 'contact', attrs: { addressing_mode: 'lid' } }]);
  expect(list.content[0].content).toEqual([{ tag: 'contact', attrs: { username: 'ana', pin: '1234' } }]);
  answers.usync = user({}, { type: 'in' });
  expect(await sock.resolveUsername('ana')).toEqual({ keyRequired: true });
  answers.usync = user({}, { type: 'out' });
  expect(await sock.resolveUsername('nobody')).toBeNull();
});
