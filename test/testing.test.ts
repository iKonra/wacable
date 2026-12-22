// The fake WhatsApp users test their bots with, driving real lines.
import { afterEach, expect, test } from 'vitest';
import { LineManager, SendGuard, InboundJournal, textOf, type LineManagerOptions } from '../src';
import { createFakeWhatsApp, type FakeWhatsApp, type FakeWhatsAppOptions } from '../src/testing';
import { tmpDir } from './helpers';

let cleanup: Array<() => unknown> = [];
afterEach(async () => { for (const fn of cleanup.reverse()) await fn(); cleanup = []; });

async function start(opts: { fake?: FakeWhatsAppOptions; manager?: Partial<LineManagerOptions>; lines?: string[] } = {}): Promise<{ wa: FakeWhatsApp; bot: LineManager }> {
  const wa = createFakeWhatsApp(opts.fake);
  const bot = new LineManager({ ...wa.options(), ...opts.manager });
  cleanup.push(() => wa.close(), () => bot.stopAll());
  for (const id of opts.lines ?? ['bot']) bot.add(id);
  await bot.startAll({ gapMs: 0 });
  return { wa, bot };
}

const echo = (bot: LineManager) => bot.on('message', async (line, msg) => { await line.reply(msg, `echo ${textOf(msg)}`); });

test('a user talks to the bot and gets a quoted reply, fast', async () => {
  const { wa, bot } = await start();
  echo(bot);
  const ana = wa.user('+54 9 11 0000-0001', { name: 'Ana' });
  const t = Date.now();
  const sent = await ana.send('hola');
  const got = await ana.waitForReply(/^echo hola$/);
  expect(Date.now() - t).toBeLessThan(500); // no typing pauses
  expect(sent.pushName).toBe('Ana');
  expect(got.content).toEqual({ text: 'echo hola' });
  expect(got.quoted?.key.id).toBe(sent.key.id);
});

test('replies are consumed in order, and a timeout says what the bot did send', async () => {
  const { wa, bot } = await start();
  bot.on('message', async (line, msg) => { await line.reply(msg, 'uno'); await line.reply(msg, 'dos'); });
  const ana = wa.user('5491100000001');
  await ana.send('x');
  expect(textOf(await ana.waitForReply())).toBe('uno');
  expect(textOf(await ana.waitForReply())).toBe('dos');
  await ana.expectSilence(20);
  await ana.send('y');
  await expect(ana.waitForReply('tres', { timeout: 50 })).rejects.toThrow(/matching tres. The bot sent: "uno", "dos"/);
  await expect(ana.expectSilence(20)).rejects.toThrow(/the bot sent "uno"/);
});

test('messages sent while the bot is down arrive when it reconnects', async () => {
  const { wa, bot } = await start();
  echo(bot);
  const states: string[] = [];
  bot.on('state', (_l, s) => states.push(s));
  wa.disconnect(515); // restart required: reconnects in 0.5 s
  const ana = wa.user('5491100000001');
  await ana.ask('sigo acá', 'echo sigo acá');
  expect(states).toEqual(['reconnecting', 'connecting', 'open']);
});

test('pairing: the QR shows until it is scanned; a ban is final', async () => {
  const { wa, bot } = await start({ fake: { pairing: true } });
  const line = bot.get('bot')!;
  await new Promise<void>((r) => line.once('qr', () => r()));
  const opened = new Promise<boolean>((r) => line.once('open', (i) => r(i.linkedNow)));
  await wa.scan();
  expect(await opened).toBe(true);
  wa.disconnect(403);
  expect(await line.waitForState('banned', { timeout: 500 })).toBe('banned');
});

test('groups, receipts, rejections and several lines', async () => {
  const { wa, bot } = await start({ lines: ['a', 'b'] });
  echo(bot);
  const ana = wa.user('5491100000001');
  await expect(ana.send('hola')).rejects.toThrow(/several lines \(a, b\)/);
  const got = await ana.ask('hola', 'echo hola', { group: '12036300', line: 'b' });
  expect(got.key.remoteJid).toBe('12036300@g.us');

  const sent = await bot.get('a')!.chat(ana.phone).send('leeme');
  expect(await sent.waitForAck('delivered', { timeout: 500 })).toBe('delivered');
  ana.read();
  expect(await sent.waitForAck('read', { timeout: 500 })).toBe('read');

  wa.rejectNext('463');
  const refused = await bot.get('a')!.chat(ana.phone).send('no llega');
  await expect(refused.waitForAck('delivered', { timeout: 500 })).rejects.toMatchObject({ serverError: '463' });
  expect(wa.sent.map((m) => textOf(m))).toEqual(['echo hola', 'leeme']);
});

test('the real SendGuard and journal run on top of it', async () => {
  const journal = new InboundJournal({ dir: tmpDir() });
  const { wa, bot } = await start({ manager: { sendGuard: new SendGuard({ limits: { reconnectWarmupMs: 0 } }), journal } });
  await bot.get('bot')!.waitForState('open');
  await expect(bot.get('bot')!.send('5491100000009', 'hola, te ofrezco…')).rejects.toMatchObject({ code: 'NOT_A_REPLY' });
  bot.on('message', async (line, msg, { done }) => { await line.reply(msg, 'ok'); done(); });
  await wa.user('5491100000001').ask('hola', 'ok');
  await new Promise((r) => setTimeout(r, 20));
  expect(journal.pendingFor('bot', { minAgeMs: 0 })).toHaveLength(0);
});
