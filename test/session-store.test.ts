// Sessions outside a folder: SQLite, and a store like the ones people write.
import fs from 'node:fs';
import path from 'node:path';
import { expect, test } from 'vitest';
import { importSession, LineManager, SendGuard, sqliteStore, type SessionStore } from '../src';
import { storeStorage } from '../src/auth/line-storage';
import { checkSessionStore, createFakeWhatsApp } from '../src/testing';
import { tmpDir } from './helpers';

const ANA = '5491100000001';
const hasSqlite = !!process.getBuiltinModule?.('node:sqlite' as any);
const settle = () => sleep(40);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Answers later, as anything on a network does. */
function slowStore() {
  const data = new Map<string, Map<string, string>>();
  const later = async <T>(fn: () => T): Promise<T> => { await sleep(Math.random() * 3); return fn(); };
  const store: SessionStore = {
    lines: () => later(() => [...data.keys()]),
    get: (line, names) => later(() => names.map((n) => data.get(line)?.get(n))),
    names: (line, prefix) => later(() => [...(data.get(line)?.keys() ?? [])].filter((n) => n.startsWith(prefix))),
    set: (line, entries) => later(() => {
      const row = data.get(line) ?? new Map();
      for (const [n, text] of Object.entries(entries)) if (text === null) row.delete(n); else row.set(n, text);
      data.set(line, row);
    }),
    delete: (line) => later(() => { data.delete(line); })
  };
  return Object.assign(store, { data });
}

test('checkSessionStore() accepts a good store and says what is wrong with a bad one', async () => {
  await checkSessionStore(slowStore());
  const unordered = slowStore(), get = unordered.get;
  unordered.get = async (line, names) => (await get(line, names)).filter((text) => text != null);
  await expect(checkSessionStore(unordered)).rejects.toThrow(/null for each name/);
  const loose = slowStore(), names = loose.names;
  loose.names = async (line, prefix) => (await names(line, '')).filter((n) => n.toLowerCase().startsWith(prefix.toLowerCase()));
  await expect(checkSessionStore(loose)).rejects.toThrow(/start with the prefix/);
});

test.skipIf(!hasSqlite)('sqliteStore() is a good store, also when the file is opened again', async () => {
  const file = path.join(tmpDir(), 'new', 'folder', 'bots.db');
  const store = sqliteStore(file);
  await checkSessionStore(store);
  await store.set('bot', { 'creds.json': 'x' }, { durable: true });
  expect(() => store.set('bot', { a: '1', b: { no: 1 } as any }, { durable: false })).toThrow();
  store.close();
  const again = sqliteStore(file);
  expect(await again.get('bot', ['creds.json', 'a'])).toEqual(['x', undefined]); // half a change was not kept
  again.close();
});

const stores: Array<[string, () => { store: SessionStore; reopen: () => SessionStore; count: (line: string) => Promise<number> }]> = [
  ['a store that answers later', () => { const store = slowStore(); return { store, reopen: () => store, count: async (line) => store.data.get(line)?.size ?? 0 }; }]
];
if (hasSqlite) stores.push(['sqliteStore()', () => {
  const file = path.join(tmpDir(), 'bots.db');
  let store = sqliteStore(file);
  return { store, reopen: () => { store.close(); return (store = sqliteStore(file)); }, count: async (line) => (await store.names(line, '')).length };
}]);

test.each(stores)('%s: the queue, the polls, the limits and the link survive a restart', async (_name, make) => {
  const { store, reopen, count } = make();
  const wa = createFakeWhatsApp(), ana = wa.user(ANA);
  const { transport } = wa.options();
  const guard = () => new SendGuard({ limits: { reconnectWarmupMs: 0, warmupMs: 0 }, sleep: async () => {} });
  let manager = new LineManager({ transport, store, sendGuard: guard() });
  let bot = manager.add('bot');
  await expect(bot.queue(ANA, 'too soon')).rejects.toMatchObject({ code: 'LINE_OFFLINE' });
  await manager.startAll();
  await bot.waitForState('open');
  await ana.send('hi');
  const poll = await bot.sendPoll(ANA, 'Pizza?', ['Yes', 'No']);
  await settle();
  await ana.vote(ana.inbox.at(-1)!, 'Yes');
  await settle();
  const used = manager.sendGuard!.snapshot().lines.bot;
  await manager.stopAll();
  const queued = await bot.queue(ANA, { text: 'later', image: Buffer.from([1, 2, 3]) });

  manager = new LineManager({ transport, store: reopen(), sendGuard: guard() });
  expect(await manager.sessions()).toEqual(['bot']);
  bot = manager.add('bot');
  expect(await bot.unqueue('nothing')).toBe(false); // whoever asks before the store answers waits for it
  expect(bot.queued.map((q) => q.id)).toEqual([queued.id]);
  expect(bot.poll(poll!)?.options[0]).toMatchObject({ name: 'Yes', votes: 1 });
  expect(manager.sendGuard!.snapshot().lines.bot).toEqual(used);
  await manager.startAll();
  const got = await ana.waitForReply((m) => m.key.id === queued.id);
  expect((got as any).content.image).toEqual(Buffer.from([1, 2, 3]));
  await settle();
  expect(bot.queued).toEqual([]);

  await bot.logout();
  await sleep(20);
  expect(await count('bot')).toBe(0);
  expect(await manager.sessions()).toEqual([]);
  await manager.stopAll();
});

test('a store that is down when the line starts is tried again', async () => {
  const store = slowStore(), get = store.get;
  let down = true;
  store.get = (...args) => (down ? Promise.reject(new Error('ECONNREFUSED')) : get(...args));
  const wa = createFakeWhatsApp();
  const manager = new LineManager({ transport: wa.options().transport, store });
  const bot = manager.add('bot');
  const closed = new Promise<any>((resolve) => bot.once('close', resolve));
  await bot.start();
  expect(await closed).toMatchObject({ info: { message: 'ECONNREFUSED' }, retryInMs: expect.any(Number) });
  down = false;
  await bot.waitForState('open', { timeout: 10_000 });
  await manager.stopAll();
});

test('keys: one change is one set(), and nothing comes back after the session is deleted', async () => {
  const store = slowStore();
  const sets: string[][] = [], set = store.set;
  store.set = (line, entries, opts) => { sets.push(Object.keys(entries)); return set(line, entries, opts); };
  const storage = storeStorage(store, 'bot');
  const creds = { noiseKey: 1, signedIdentityKey: Buffer.from('k'), registrationId: 7 };
  const auth = await storage.auth({ createCreds: () => ({ ...creds }) });
  expect(auth.credsSource).toBe('new');
  await auth.state.keys.set({ session: { '549:1': { a: Buffer.from('é') }, x: null }, 'sender-key': { 'g@g.us::1/2': Buffer.from([0, 255]) } });
  expect(sets).toEqual([['session-549-1.json', 'session-x.json', 'sender-key-g@g.us--1__2.json']]); // the names a folder would have
  expect(await auth.state.keys.get('session', ['549:1', 'x'])).toEqual({ '549:1': { a: Buffer.from('é') }, x: null });
  expect(await auth.state.keys.get('sender-key', ['g@g.us::1/2'])).toEqual({ 'g@g.us::1/2': Buffer.from([0, 255]) });
  const ids: string[] = [];
  for await (const id of auth.state.keys.listIds!('session')) ids.push(id);
  expect(ids).toEqual(['549-1']);
  // the last one saved is the last one written, however long each takes
  for (let i = 0; i < 10; i++) { auth.state.creds.registrationId = i; void auth.saveCreds(); }
  await storage.settle();
  const again = await storeStorage(store, 'bot').auth({ createCreds: () => { throw new Error('there is one'); } });
  expect(again).toMatchObject({ credsSource: 'file', state: { creds: { registrationId: 9 } } });

  const late = auth.state.keys.set({ session: { late: { b: 1 } } }).catch(() => {});
  await auth.clear();
  await late;
  await expect(auth.saveCreds()).rejects.toMatchObject({ code: 'ENOENT' });
  await expect(auth.state.keys.set({ session: { later: { b: 1 } } })).rejects.toMatchObject({ code: 'ENOENT' });
  expect(store.data.size).toBe(0);
});

test('damaged credentials are kept aside and reported, as in a folder', async () => {
  const store = slowStore();
  await store.set('bot', { 'creds.json': '{"noiseKey":' }, { durable: true });
  const { credsSource } = await storeStorage(store, 'bot').auth({ createCreds: () => ({}) });
  expect(credsSource).toBe('fresh_after_corrupt');
  expect([...store.data.get('bot')!.keys()].some((n) => n.startsWith('creds.json.corrupt-'))).toBe(true);
});

test('importSession() moves a folder into a store, and does not step on a session', async () => {
  const { files } = JSON.parse(fs.readFileSync(new URL('./fixtures/baileys-session.json', import.meta.url), 'utf8'));
  const dir = tmpDir(), store = slowStore();
  for (const [name, value] of Object.entries(files)) fs.writeFileSync(path.join(dir, name), JSON.stringify(value));
  await importSession(dir, store, 'main');
  const { state, credsSource } = await storeStorage(store, 'main').auth({ createCreds: () => ({}) });
  expect(credsSource).toBe('file');
  expect(state.creds.registrationId).toBe((files as any)['creds.json'].registrationId);
  expect(store.data.get('main')!.size).toBe(Object.keys(files).length);
  await expect(importSession(dir, store, 'main')).rejects.toMatchObject({ code: 'ALREADY_EXISTS' });
  await expect(importSession(tmpDir(), store, 'other')).rejects.toThrow(/no session/);
});
