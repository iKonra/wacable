/** `line.queue()`: what it accepted is sent once, in order, whatever happens in between. */
import fs from 'node:fs';
import path from 'node:path';
import { Readable } from 'node:stream';
import { afterEach, beforeEach, expect, test } from 'vitest';
import { LineManager, SendGuard, type LineManagerOptions } from '../src/index';
import { folderStorage } from '../src/auth/line-storage';
import { Outbox } from '../src/line/outbox';
import { noopLogger } from '../src/util/logger';
import { createFakeWhatsApp, type FakeWhatsApp } from '../src/testing/index';
import { fakeTransport, tmpDir } from './helpers';

const ANA = '5491100000001', LUIS = '5491100000002';
let wa: FakeWhatsApp, manager: LineManager;
let ended: Array<[string, string]>;
beforeEach(() => { wa = createFakeWhatsApp(); ended = []; });
afterEach(async () => { await manager?.stopAll(); wa.close(); });
const settle = (ms = 40) => new Promise((r) => setTimeout(r, ms));
const files = () => { try { return fs.readdirSync(path.join(wa.options().authRoot, 'bot', 'outbox')); } catch { return []; } };
const texts = (phone: string) => wa.user(phone).inbox.map((m) => m.content.text);

function add(opts: Partial<LineManagerOptions> = {}) {
  manager = new LineManager({ ...wa.options(), ...opts });
  manager.on('queuedSent', (_l, { queued, message }) => { ended.push(['sent', queued.id]); expect(message?.key.id).toBe(queued.id); });
  manager.on('queuedFailed', (_l, { queued, error }) => { ended.push([error.code ?? error.message, queued.id]); });
  return manager.add('bot');
}
async function start(opts: Partial<LineManagerOptions> = {}) {
  const line = add(opts);
  await manager.startAll({ gapMs: 0 });
  await line.waitForState('open');
  return line;
}

test('queued while disconnected, sent in order after a restart, with everything it carried', async () => {
  const line = await start();
  await line.stop();
  const quoted = { key: { remoteJid: `${ANA}@s.whatsapp.net`, id: 'Q1', fromMe: false }, message: { conversation: 'how much?' } };
  const first = await line.queue(ANA, 'one');
  const photo = await line.queue(`${ANA}@s.whatsapp.net`, { image: Buffer.from([0, 1, 255]), caption: 'two' }, { sendOptions: { quoted } });
  const third = await line.queue(LUIS, { event: { name: 'three', startDate: new Date(1766400000000) } });
  expect(line.queued.map((q) => q.id)).toEqual([first.id, photo.id, third.id]);
  expect(files()).toHaveLength(3);
  expect(wa.user(ANA).inbox).toEqual([]);

  // another process
  const again = add();
  expect(again.queued).toEqual([first, photo, third]);
  await again.start();
  await wa.user(LUIS).waitForReply();
  await settle();
  const [one, two] = wa.user(ANA).inbox;
  expect([one!.key.id, two!.key.id]).toEqual([first.id, photo.id]);
  expect(two!.content).toEqual({ image: Buffer.from([0, 1, 255]), caption: 'two' });
  expect(two!.quoted).toMatchObject(quoted);
  expect(wa.user(LUIS).inbox[0]!.content.event.startDate).toEqual(new Date(1766400000000));
  expect(ended).toEqual([['sent', first.id], ['sent', photo.id], ['sent', third.id]]);
  expect(again.queued).toEqual([]);
  expect(files()).toEqual([]);
});

test('a process that died right after sending repeats the message with the same id', async () => {
  const line = await start();
  await line.stop();
  const { id } = await line.queue(ANA, 'only once');
  const dir = path.join(wa.options().authRoot, 'bot', 'outbox'), [name] = files();
  const copy = fs.readFileSync(path.join(dir, name!));
  await line.start();
  await wa.user(ANA).waitForReply('only once');
  await expect.poll(files).toEqual([]);
  await line.stop();
  fs.writeFileSync(path.join(dir, name!), copy); // it never got to delete it
  fs.writeFileSync(path.join(dir, `${name}.1.1.tmp`), '{'); // nor to finish writing another
  await add().start();
  expect((await wa.user(ANA).waitForReply('only once')).key.id).toBe(id); // the phone shows one message per id
  await settle();
  expect(files()).toEqual([]);
});

test('waits as long as SendGuard says, without holding up other chats', async () => {
  const guard = new SendGuard({ limits: { reconnectWarmupMs: 0, warmupMs: 0, perChatBurst: 1, perChatBurstWindowMs: 60 }, sleep: async () => {} });
  const line = await start({ sendGuard: guard });
  await wa.user(ANA).send('hi');
  await wa.user(LUIS).send('hi');
  for (const [chat, text] of [[ANA, 'a1'], [ANA, 'a2'], [LUIS, 'l1']] as const) await line.queue(chat, text);
  await wa.user(LUIS).waitForReply('l1');
  expect(texts(ANA)).toEqual(['a1']);
  await wa.user(ANA).waitForReply('a2', { timeout: 3000 });
  expect(texts(ANA)).toEqual(['a1', 'a2']);
});

test('what will not lift by itself is given up and reported, and the rest goes on', async () => {
  const line = await start({ sendGuard: new SendGuard({ limits: { reconnectWarmupMs: 0, warmupMs: 0 }, sleep: async () => {} }) });
  await wa.user(LUIS).send('hi');
  const cold = await line.queue(ANA, 'hello, stranger');
  const ok = await line.queue(LUIS, 'hello');
  await wa.user(LUIS).waitForReply('hello');
  await settle();
  expect(ended).toEqual([['NOT_A_REPLY', cold.id], ['sent', ok.id]]);
  expect(files()).toEqual([]);
});

test('expires, can be cancelled, and refuses what cannot wait', async () => {
  const line = add();
  await expect(line.queue(ANA, 'x')).rejects.toMatchObject({ code: 'LINE_OFFLINE' }); // never linked: nowhere to keep it
  await line.start();
  await line.waitForState('open');
  await line.stop();
  const old = await line.queue(ANA, 'late', { expiresInMs: 30 });
  const cancelled = await line.queue(ANA, 'no');
  expect(await line.unqueue(cancelled)).toBe(true);
  expect(await line.unqueue(cancelled.id)).toBe(false);
  await settle(80);
  expect(ended).toEqual([['EXPIRED', old.id]]);
  expect(files()).toEqual([]);
  await expect(line.queue(ANA, { video: { stream: Readable.from(['x']) } })).rejects.toThrow(/content.video.stream is a stream/);
  await expect(line.queue('nobody', 'x')).rejects.toThrow(TypeError);
  await expect(line.queue('status@broadcast', 'x')).rejects.toThrow(/postStatus/);
  await expect(line.queue(ANA, 'x', { expiresInMs: 0 })).rejects.toThrow(/expiresInMs/);
  expect(line.queued).toEqual([]);
});

test('unlinking the line gives up what was waiting, and leaves no folder behind', async () => {
  const line = await start();
  await line.stop();
  const { id } = await line.queue(ANA, 'x');
  await line.logout();
  expect(ended).toEqual([['LOGGED_OUT', id]]);
  expect(fs.existsSync(path.join(wa.options().authRoot, 'bot'))).toBe(false);
  await expect(line.queue(ANA, 'y')).rejects.toThrow(/logged out/);
});

test('a drop halfway keeps the message', async () => {
  const t = fakeTransport();
  const authRoot = tmpDir();
  manager = new LineManager({ transport: t, authRoot });
  const failed: any[] = [], sent: any[] = [];
  manager.on('queuedFailed', (_l, i) => failed.push(i));
  manager.on('queuedSent', (_l, i) => sent.push(i));
  const line = manager.add('bot');
  await line.start();
  await settle(5);
  const conn: any = t.conns[0];
  const ids: string[] = [];
  const original = conn.send;
  conn.send = async (jid: string, content: any, opts: any) => {
    ids.push(opts.messageId);
    if (ids.length === 1) { conn.status = () => 'closed'; throw Object.assign(new Error('Connection Closed'), { output: { statusCode: 428 } }); }
    return original.call(conn, jid, content, opts);
  };
  conn.open();
  const { id } = await line.queue(ANA, 'x', { typing: false });
  await settle();
  expect(ids).toEqual([id]);
  expect(failed).toEqual([]);
  expect(line.queued).toHaveLength(1);
  expect(sent).toEqual([]);
});

test('an unexplained failure is tried again, and given up after three on the same connection', async () => {
  let session = 1, calls = 0;
  const failed: string[] = [], logger = { warn() {} };
  const box = new Outbox({
    storage: folderStorage(tmpDir(), noopLogger), logger, retryMs: 5, session: () => session,
    send: async () => { if (++calls === 2) session = 2; throw new Error('timed out'); }, // it reconnects after the second
    onSent: () => {}, onFailed: (_i, e) => failed.push(e.message)
  });
  await box.add('1@s.whatsapp.net', { content: { text: 'x' }, options: {} }, Infinity);
  await settle(150);
  expect(failed).toEqual(['timed out']);
  expect(calls).toBe(5); // two on the first connection, three on the next
  expect(box.list).toEqual([]);
});
