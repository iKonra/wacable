import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { InboundJournal, LineManager, type LineManagerOptions } from '../src/index';
import { MiddlewareChain } from '../src/line/middleware';
import { createFakeWhatsApp, type FakeWhatsApp } from '../src/testing/index';
import { tmpDir } from './helpers';

const ANA = '5491100000001', LUIS = '5491100000002';
let wa: FakeWhatsApp, manager: LineManager, warnings: any[];
beforeEach(() => { wa = createFakeWhatsApp(); });
afterEach(async () => { await manager?.stopAll(); wa.close(); });

async function start(opts: Partial<LineManagerOptions> = {}) {
  manager = new LineManager({ ...wa.options(), ...opts });
  warnings = [];
  manager.on('warn', (_l, w) => { warnings.push(w); });
  const line = manager.add('bot');
  await manager.startAll();
  await line.waitForState('open');
  return line;
}
const gate = () => { let open!: () => void; const wait = new Promise<void>((r) => { open = r; }); return { open, wait }; };
const settle = () => new Promise((r) => setTimeout(r, 30));

test('steps run in order, around each other, and share state', async () => {
  await start();
  const log: string[] = [];
  manager
    .use(async (ctx, next) => { ctx.state.user = 'Ana'; log.push('a'); await next(); log.push('z'); })
    .use(async (ctx, next) => { log.push(`${ctx.state.user}:${ctx.text}`); await next(); })
    .use(/^ping$/i, (ctx) => ctx.reply('pong'))
    .use((ctx) => ctx.reply('what?'));
  await wa.user(ANA).ask('ping', 'pong');
  await wa.user(ANA).ask('other', 'what?');
  await settle();
  expect(log).toEqual(['a', 'Ana:ping', 'z', 'a', 'Ana:other', 'z']);
});

test('a step that does not call next() ends it', async () => {
  await start();
  const seen = vi.fn();
  manager.use((ctx, next) => (ctx.isGroup ? undefined : next())).use((ctx) => seen(ctx.sender === ctx.chat, ctx.isPrivate));
  await wa.user(ANA).send('in a group', { group: '123@g.us' });
  await wa.user(ANA).send('in private');
  await settle();
  expect(seen.mock.calls).toEqual([[true, true]]);
});

test('one at a time per chat, in order; other chats do not wait', async () => {
  await start();
  const first = gate();
  const log: string[] = [];
  manager.use(async (ctx) => { log.push(`start ${ctx.text}`); if (ctx.text === 'a1') await first.wait; log.push(`end ${ctx.text}`); });
  await wa.user(ANA).send('a1');
  await wa.user(ANA).send('a2');
  await wa.user(LUIS).send('l1');
  await settle();
  expect(log).toEqual(['start a1', 'start l1', 'end l1']);
  first.open();
  await settle();
  expect(log.slice(3)).toEqual(['end a1', 'start a2', 'end a2']);
});

test('a failure is a warning, stays in the journal, and does not hold up the chat', async () => {
  const journal = new InboundJournal({ dir: tmpDir() });
  await start({ journal });
  const boom = new Error('boom');
  manager.use(async (ctx) => { if (ctx.text === 'bad') throw boom; await ctx.reply('ok'); });
  await wa.user(ANA).send('bad');
  await wa.user(ANA).ask('good', 'ok');
  await settle();
  expect(warnings).toEqual([{ code: 'HANDLER_FAILED', event: 'message', error: boom }]);
  expect(journal.stats().pending).toBe(1);
});

test('a reconnect does not answer twice a message still in progress, and replays a failed one', async () => {
  const journal = new InboundJournal({ dir: tmpDir() });
  const line = await start({ journal, lineDefaults: { replayMinAgeMs: 0 } });
  const slow = gate();
  const runs: string[] = [];
  let fail = true;
  manager.use(async (ctx) => {
    runs.push(`${ctx.text}${ctx.replay ? ' again' : ''}`);
    if (ctx.text === 'slow') await slow.wait;
    else if (fail) { fail = false; throw new Error('once'); }
  });
  await wa.user(ANA).send('slow');
  await wa.user(LUIS).send('flaky');
  await settle();
  line.replayJournal(); // what a reconnect does
  await settle();
  expect(runs).toEqual(['slow', 'flaky', 'flaky again']);
  slow.open();
  await settle();
  expect(journal.stats().pending).toBe(0);
});

test('a journal with several parts is left to the bot', async () => {
  const journal = new InboundJournal({ dir: tmpDir(), parts: ['save', 'answer'] });
  await start({ journal });
  manager.use((ctx) => { ctx.done('answer'); });
  await wa.user(ANA).send('hi');
  await settle();
  expect(journal.stats().pending).toBe(1);
});

test('calling next() twice fails', async () => {
  await start();
  const last = vi.fn();
  manager.use(async (_ctx, next) => { await next(); await next(); }).use(last);
  await wa.user(ANA).send('hi');
  await settle();
  expect(last).toHaveBeenCalledTimes(1);
  expect(warnings[0].error.message).toMatch(/twice/);
  expect(() => manager.use('text' as any)).toThrow(TypeError);
});

test('what cannot be read is skipped, and a stuck step is reported', async () => {
  const line = await start();
  const chain = new MiddlewareChain(20);
  const step = vi.fn(() => settle().then(settle));
  chain.add(step);
  const ctx = { replay: false, offline: false, done() {} };
  const key = { remoteJid: `${ANA}@s.whatsapp.net`, id: 'X', fromMe: false };
  await chain.handle(line, { key, message: null }, ctx);
  expect(step).not.toHaveBeenCalled();
  await chain.handle(line, { key, message: { conversation: 'x' } }, ctx);
  expect(warnings).toEqual([{ code: 'MIDDLEWARE_SLOW', chat: key.remoteJid, id: 'X', ms: 20 }]);
});

test('a RegExp with /g matches every time', async () => {
  await start();
  manager.use(/ping/g, (ctx) => ctx.reply('pong'));
  for (let i = 0; i < 3; i++) await wa.user(ANA).ask('ping', 'pong');
});

test('the example in the guide', async () => {
  await start();
  const code = readFileSync('docs/GUIDE.md', 'utf8').split('## Middleware\n')[1]!.match(/```js\n([\s\S]*?)```/)![1]!;
  new Function('manager', code)(manager);
  const ana = wa.user(ANA);
  await ana.ask('Menu', '1. Opening hours');
  await ana.ask('1', /9 to 18/);
  await ana.ask('eh', /Write "menu"/);
});
