/** Messages sent while the line was disconnected. */
import { afterEach, expect, test } from 'vitest';
import { InboundJournal, LineManager, SendGuard, type LineOverrides, type LineManagerOptions } from '../src/index';
import { createFakeWhatsApp } from '../src/testing/index';
import { boom, fakeTransport, tmpDir } from './helpers';

const ANA = '5491100000001@s.whatsapp.net';
const HOUR = 3600_000;
let manager: LineManager;
afterEach(() => manager.stopAll());

async function open(lineDefaults: LineOverrides = {}, opts: Partial<LineManagerOptions> = {}) {
  const transport = fakeTransport();
  manager = new LineManager({ transport, authRoot: tmpDir(), versionStore: null, lineDefaults, ...opts });
  const line = manager.add('bot');
  await line.start();
  const conn = transport.conns[0]!;
  const got: Array<[string, boolean, boolean]> = [], warnings: any[] = [];
  line.on('message', (m, ctx) => { got.push([m.key.id!, ctx.offline, ctx.replay]); });
  line.on('warn', (w) => { warnings.push(w); });
  conn.open();
  return { transport, line, conn, got, warnings };
}
const msg = (id: string, { ago = 0, ...extra }: Record<string, any> = {}) => ({
  key: { remoteJid: ANA, id, fromMe: false }, message: { conversation: id }, messageTimestamp: Math.floor((Date.now() - ago) / 1000), offline: true, ...extra
});
const late = (...messages: any[]) => ({ type: 'append' as const, messages });

test('they reach the handler, marked, and nothing else that is not live does', async () => {
  const { conn, got } = await open();
  conn.emit('messages', late(
    msg('A', { ago: HOUR }),
    msg('NOTICE', { offline: undefined }),          // group notices, channels, missed calls
    msg('UNREADABLE', { message: null }),           // its content comes later, on its own
    msg('MINE', { key: { remoteJid: ANA, id: 'MINE', fromMe: true } })
  ));
  conn.emit('messages', { type: 'notify', messages: [msg('B', { offline: undefined })] });
  expect(got).toEqual([['A', true, false], ['B', false, false]]);
});

test('a message WhatsApp delivers again after a drop is handled once', async () => {
  const { conn, got } = await open();
  conn.emit('messages', { type: 'notify', messages: [msg('A', { offline: undefined })] });
  conn.emit('messages', late(msg('A'), msg('B')));
  conn.emit('messages', late(msg('B')));
  // the same id from somebody else is another message
  conn.emit('messages', late(msg('A', { key: { remoteJid: 'x@s.whatsapp.net', id: 'A', fromMe: false } })));
  expect(got.map(([id]) => id)).toEqual(['A', 'B', 'A']);
});

test('unreadable at first, readable after the retry: both events, content once', async () => {
  const { conn, got } = await open();
  conn.emit('messages', { type: 'notify', messages: [msg('A', { message: null, offline: undefined })] });
  conn.emit('messages', { type: 'notify', messages: [msg('A', { offline: undefined })] });
  conn.emit('messages', { type: 'notify', messages: [msg('A', { offline: undefined })] });
  expect(got).toHaveLength(2);
});

test('the old ones are skipped, with one warning that counts them', async () => {
  const { conn, got, warnings } = await open({ offlineMaxAgeMs: 2 * HOUR });
  conn.emit('messages', late(msg('OLD', { ago: 5 * HOUR })));
  conn.emit('messages', late(msg('OLDER', { ago: 9 * HOUR }), msg('FINE', { ago: HOUR })));
  expect(got.map(([id]) => id)).toEqual(['FINE']);
  await new Promise((r) => setTimeout(r, 1100));
  expect(warnings).toEqual([{ code: 'OFFLINE_SKIPPED', count: 2, oldestAt: expect.any(Number) }]);
  expect(Date.now() - warnings[0].oldestAt).toBeGreaterThan(8.9 * HOUR);
});

test('0 hands over none and Infinity all', async () => {
  const none = await open({ offlineMaxAgeMs: 0 });
  none.conn.emit('messages', late(msg('A')));
  expect(none.got).toEqual([]);
  await manager.stopAll();
  const all = await open({ offlineMaxAgeMs: Infinity });
  all.conn.emit('messages', late(msg('A', { ago: 900 * HOUR })));
  expect(all.got).toHaveLength(1);
});

test('they are journaled, and a replay and a new delivery do not add up', async () => {
  const dir = tmpDir();
  const first = new InboundJournal({ dir });
  first.start();
  first.add('bot', msg('A'));
  first.close();
  const journal = new InboundJournal({ dir });
  journal.start();
  const { conn, got } = await open({}, { journal });
  conn.emit('messages', late(msg('A'), msg('B')));
  expect(got).toEqual([['A', false, true], ['B', true, false]]);
  expect(journal.stats().pending).toBe(2);
});

test('SendGuard counts the reply window from when they were sent', () => {
  const guard = new SendGuard();
  const now = Date.now();
  guard.recordIncoming('L', ANA, now);
  guard.recordIncoming('L', ANA, now - 5 * HOUR); // arrives later, was sent before
  expect(guard.snapshot().lines.L!.lastIn[ANA]).toBe(now);
});

test('ask() gets an answer sent during a drop, but not one from before the question', async () => {
  const { transport, line, conn } = await open();
  const answer = line.waitForMessage(undefined, { chat: ANA, timeout: 5000 });
  conn.close(boom(515));
  await expect.poll(() => transport.conns.length, { timeout: 3000 }).toBe(2);
  transport.conns[1]!.open();
  transport.conns[1]!.emit('messages', late(msg('BEFORE', { ago: HOUR }), msg('ANSWER')));
  expect((await answer).key.id).toBe('ANSWER');
});

test('the fake WhatsApp behaves the same way', async () => {
  const wa = createFakeWhatsApp();
  manager = new LineManager({ ...wa.options() });
  const line = manager.add('bot');
  await manager.startAll();
  await line.waitForState('open');
  const flags: boolean[] = [];
  manager.on('message', async (l, m, { offline }) => { flags.push(offline); await l.reply(m, 'pong'); });
  const ana = wa.user('5491100000001');
  await ana.ask('ping', 'pong');
  wa.disconnect(515);
  await ana.send('ping', { timeout: 10_000 });
  await ana.waitForReply('pong');
  expect(flags).toEqual([false, true]);
  wa.close();
});
