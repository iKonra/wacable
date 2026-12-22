/** Statuses and groups as a bot uses them: real Line and SendGuard, fake WhatsApp. */
import { afterEach, beforeEach, expect, test } from 'vitest';
import { LineManager, SendGuard, type Line, type StatusUpdate } from '../src/index';
import { createFakeWhatsApp, type FakeWhatsApp } from '../src/testing/index';
import { StatusStore, toStatus, STATUS_TTL_MS } from '../src/line/statuses';
import { fakeTransport, tick, tmpDir } from './helpers';

const ANA = '5491100000001';
const LUIS = '5491100000002';

let wa: FakeWhatsApp;
let manager: LineManager;
let line: Line;

async function start(opts: { sendGuard?: SendGuard } = {}): Promise<void> {
  manager = new LineManager({ ...wa.options(), ...opts });
  line = manager.add('bot');
  await manager.startAll();
  await line.waitForState('open');
}

beforeEach(() => { wa = createFakeWhatsApp(); });
afterEach(async () => { await manager?.stopAll(); wa.close(); });

const settle = () => new Promise((r) => setTimeout(r, 20));

// ---- seeing statuses ----

test('a status is not a message: a bot that answers everything stays silent', async () => {
  await start();
  const seen: StatusUpdate[] = [];
  manager.on('message', (l, msg) => l.reply(msg, 'hi, I am a bot'));
  manager.on('statusPosted', (_l, s) => { seen.push(s); });
  const ana = wa.user(ANA, { name: 'Ana' });
  await ana.postStatus('at the beach');
  await ana.expectSilence(50);
  expect(wa.sent).toEqual([]);
  expect(seen).toMatchObject([{ from: `${ANA}@s.whatsapp.net`, phone: ANA, name: 'Ana', kind: 'text', text: 'at the beach', viewed: false }]);
});

test('lists, downloads, views and answers statuses', async () => {
  await start();
  const ana = wa.user(ANA);
  const photo = Buffer.from('jpeg');
  const posted = await ana.postStatus({ image: photo, caption: 'sunset' });
  await wa.user(LUIS).postStatus('hello');
  expect(line.statuses().map((s) => s.text)).toEqual(['sunset', 'hello']);
  const [status] = line.statuses({ from: '+54 9 11 0000-0001' });
  expect(status).toMatchObject({ kind: 'image', text: 'sunset', phone: ANA });
  expect(await line.downloadMedia(status!.message)).toEqual(photo);

  expect(ana.sawStatus(posted)).toBe(false);
  await line.viewStatus(status!);
  expect(ana.sawStatus(posted)).toBe(true);
  expect(line.statuses({ from: ANA })[0]!.viewed).toBe(true);
  expect(wa.reads[0]).toMatchObject({ remoteJid: 'status@broadcast', participant: ana.jid });

  // the answer goes to the author in private, never to the status feed
  await line.reply(status!.message, 'lovely');
  const answer = await ana.waitForReply('lovely');
  expect(answer.key.remoteJid).toBe(ana.jid);
  expect(answer.quoted?.key.id).toBe(posted.key.id);
});

test('a deleted status leaves the list; nobody can delete someone else’s', async () => {
  await start();
  const deleted: unknown[] = [];
  line.on('statusDeleted', (d) => { deleted.push(d); });
  const ana = wa.user(ANA);
  const posted = await ana.postStatus('oops');
  await wa.user(LUIS).deleteStatus(posted);
  expect(line.statuses()).toHaveLength(1);
  await ana.deleteStatus(posted);
  expect(line.statuses()).toEqual([]);
  expect(deleted).toEqual([{ id: posted.key.id, from: ana.jid }]);
});

test('statuses that were up when linking are listed without events; repeats and offline ones are handled', async () => {
  const transport = fakeTransport();
  manager = new LineManager({ transport, authRoot: tmpDir(), versionStore: null });
  line = manager.add('bot');
  await line.start();
  const conn = transport.conns[0]!;
  conn.open();
  const events: string[] = [];
  line.on('statusPosted', (s) => { events.push(s.id); });
  const now = Math.floor(Date.now() / 1000);
  const post = (id: string, extra: object = {}) => ({ key: { remoteJid: 'status@broadcast', id, fromMe: false, participant: '99@lid', remoteJidAlt: `${ANA}@s.whatsapp.net` }, message: { conversation: id }, messageTimestamp: now, ...extra });
  conn.emit('statuses', [
    { key: { remoteJid: 'status@broadcast', id: 'OLD', fromMe: false }, participant: '99@lid', message: { conversation: 'OLD' }, messageTimestamp: { toNumber: () => now - 60 } },
    post('MINE', { key: { remoteJid: 'status@broadcast', id: 'MINE', fromMe: true } }),
    post('EXPIRED', { messageTimestamp: now - 90_000 })
  ]);
  conn.emit('messages', { type: 'append', messages: [post('OFFLINE')] });
  conn.emit('messages', { type: 'notify', messages: [post('LIVE')] });
  conn.emit('messages', { type: 'notify', messages: [post('LIVE')] });
  conn.emit('messages', { type: 'notify', messages: [post('KEY', { message: { senderKeyDistributionMessage: {} } }), post('LIKE', { message: { reactionMessage: { text: '❤' } } })] });
  await tick();
  expect(line.statuses().map((s) => s.id)).toEqual(['OLD', 'OFFLINE', 'LIVE']);
  expect(events).toEqual(['OFFLINE', 'LIVE']);
  expect(line.statuses({ from: ANA }).map((s) => s.id)).toEqual(['OFFLINE', 'LIVE']); // found by phone behind the LID
  // history keeps the author outside the key; receipts need it inside
  expect(line.statuses()[0]!.message.key.participant).toBe('99@lid');
});

test('statuses expire and the store is bounded', () => {
  const store = new StatusStore(2);
  const at = Date.now();
  const make = (id: string, ms: number) => toStatus({ key: { remoteJid: 'status@broadcast', id, participant: '1@lid' }, message: { conversation: id }, messageTimestamp: Math.floor(ms / 1000) })!;
  expect(store.add(make('A', at - 1000), at)).toBe(true);
  expect(store.add(make('B', at), at)).toBe(true);
  expect(store.add(make('C', at), at)).toBe(true);
  expect(store.list(undefined, at).map((s) => s.id)).toEqual(['B', 'C']);
  expect(store.list(undefined, at + STATUS_TTL_MS)).toEqual([]);
});

// ---- posting statuses ----

test('posts to the people listed, tells who saw it, and deletes it', async () => {
  await start();
  const ana = wa.user(ANA), luis = wa.user(LUIS);
  const msg = (await line.postStatus('open until 8', { to: [ANA, `${ANA}@s.whatsapp.net`], backgroundColor: '#1f7a5c' }))!;
  await settle();
  expect(ana.statuses.map((s) => s.content.text)).toEqual(['open until 8']);
  expect(luis.statuses).toEqual([]);

  const seen: unknown[] = [];
  line.on('receipt', (r) => { seen.push(r); });
  ana.read();
  expect(seen).toEqual([{ id: msg.key.id, remoteJid: 'status@broadcast', status: 'read', participant: ana.jid }]);

  await line.deleteStatus(msg);
  expect(ana.statuses).toEqual([]);
  await expect(line.deleteStatus(msg)).rejects.toThrow(/to: \[phones\]/);
});

test('a status deleted right after posting it is gone', async () => {
  await start();
  await line.deleteStatus((await line.postStatus('typo', { to: [ANA] }))!);
  await settle();
  expect(wa.user(ANA).statuses).toEqual([]);
});

test('what the transport gets: voice notes, a background for texts, deletion with the same audience', async () => {
  const calls: any[] = [];
  const transport = fakeTransport({
    extend: (c) => Object.assign(c, {
      postStatus: async (...args: any[]) => { calls.push(args); return { key: { remoteJid: 'status@broadcast', id: `S${calls.length}`, fromMe: true } }; },
      deleteStatus: async (...args: any[]) => { calls.push(args); }
    })
  });
  manager = new LineManager({ transport, authRoot: tmpDir(), versionStore: null });
  line = manager.add('bot');
  await line.start();
  transport.conns[0]!.open({ id: `${LUIS}:3@s.whatsapp.net` });
  const audio = Buffer.from('ogg');
  const jid = `${ANA}@s.whatsapp.net`;
  const first = await line.postStatus('hi', { to: [ANA, LUIS] });
  await line.postStatus({ audio }, { to: [ANA] });
  await line.deleteStatus(first!);
  expect(calls).toEqual([
    [{ text: 'hi' }, [jid], { backgroundColor: '#1f3a5f' }],
    [{ ptt: true, audio }, [jid], {}],
    [{ remoteJid: 'status@broadcast', fromMe: true, id: 'S1' }, [jid]]
  ]);
  expect(transport.conns[0]!.presences).toEqual([]);
});

test('postStatus refuses what WhatsApp would drop in silence', async () => {
  await start();
  await expect(line.postStatus('hi', { to: [] })).rejects.toThrow(/who can see it/);
  await expect(line.postStatus('hi', {} as any)).rejects.toThrow(/list of phone numbers/);
  await expect(line.postStatus({ sticker: Buffer.from('x') }, { to: [ANA] })).rejects.toThrow(/a text, an image/);
  await expect(line.postStatus('hi', { to: ['123@g.us'] })).rejects.toThrow(/not a person/);
  await expect(line.postStatus('hi', { to: [ANA], backgroundColor: 'red' })).rejects.toThrow(/#1f7a5c/);
  await expect(line.send('status@broadcast', 'hi')).rejects.toThrow(/postStatus/);
  expect(wa.sent).toEqual([]);
});

// ---- groups ----

test('creates a group, says who could not be added, and talks in it', async () => {
  await start();
  const ana = wa.user(ANA);
  wa.user(LUIS, { addable: false });
  const group = await line.createGroup('  Team  ', [ANA, LUIS], { description: 'The team' });
  expect(group).toMatchObject({ subject: 'Team', notAdded: [{ phone: LUIS, code: '403' }] });
  expect(group.id).toMatch(/@g\.us$/);
  expect(group.members.map((m) => [m.phone, m.admin])).toEqual([['5490000000000', true], [ANA, false]]);
  expect(await line.groupInviteLink(group.id)).toMatch(/^https:\/\/chat\.whatsapp\.com\/.+/);
  await line.send(group.id, 'welcome');
  expect((await ana.waitForReply('welcome')).key.remoteJid).toBe(group.id);
});

test('createGroup checks its arguments and survives a failed description', async () => {
  await start();
  await expect(line.createGroup(' ', [ANA])).rejects.toThrow(/needs a name/);
  await expect(line.createGroup('x'.repeat(101), [ANA])).rejects.toThrow(/100 characters/);
  await expect(line.createGroup('Team', [])).rejects.toThrow(/at least one/);
  await expect(line.createGroup('Team', ANA as any)).rejects.toThrow(/list of phone numbers/);
  (line as any)._conn.setGroupDescription = async () => { throw new Error('refused'); };
  const warnings: any[] = [];
  line.on('warn', (w) => { warnings.push(w); });
  const group = await line.createGroup('Team', [ANA], { description: 'x' });
  expect(warnings).toMatchObject([{ code: 'GROUP_DESCRIPTION_FAILED', group: group.id }]);
});

test('offline, or on a transport without them, the error says so', async () => {
  const transport = fakeTransport();
  manager = new LineManager({ transport, authRoot: tmpDir(), versionStore: null });
  line = manager.add('bot');
  await expect(line.createGroup('Team', [ANA])).rejects.toMatchObject({ code: 'LINE_OFFLINE' });
  await line.start();
  transport.conns[0]!.open();
  await expect(line.createGroup('Team', [ANA])).rejects.toMatchObject({ code: 'NOT_SUPPORTED' });
  await expect(line.postStatus('hi', { to: [ANA] })).rejects.toMatchObject({ code: 'NOT_SUPPORTED' });
});

// ---- SendGuard ----

const guard = (limits = {}) => new SendGuard({ limits: { warmupMs: 0, reconnectWarmupMs: 0, ...limits }, sleep: async () => {} });

test('with SendGuard: daily caps, and a new group can be written in at once', async () => {
  await start({ sendGuard: guard({ statusesPerDay: 2, groupsPerDay: 1 }) });
  // all at once: the cap holds for concurrent calls too
  const posts = await Promise.allSettled([1, 2, 3].map((n) => line.postStatus(`n${n}`, { to: [ANA] })));
  expect(posts.map((p) => p.status)).toEqual(['fulfilled', 'fulfilled', 'rejected']);
  expect((posts[2] as PromiseRejectedResult).reason).toMatchObject({ code: 'DAILY_LIMIT' });
  const group = await line.createGroup('Team', [ANA]);
  await line.send(group.id, 'welcome');
  const err: any = await line.createGroup('Another', [ANA]).catch((e) => e);
  expect(err.code).toBe('DAILY_LIMIT');
  expect(err.retryInMs).toBeGreaterThan(23 * 3600_000);
});

test('the caps survive a restart; a failed attempt does not count; restrictions stop new groups only', () => {
  const a = guard({ groupsPerDay: 1 });
  const ctx = { lineId: 'L', connectedAt: 1 } as const;
  a.recordAction('L', 'group');
  const b = guard({ groupsPerDay: 1 });
  b.restore(JSON.parse(JSON.stringify(a.snapshot())));
  expect(() => b.checkAction({ ...ctx, action: 'group' })).toThrow(/limit of 1 new groups/);
  expect(b.checkAction({ ...ctx, action: 'group', now: Date.now() + 25 * 3600_000 })).toBe(true);
  const c = guard();
  c.setRestriction('L', { active: true, until: Date.now() + 60_000 });
  expect(() => c.checkAction({ ...ctx, action: 'group' })).toThrow(/restricted/);
  expect(c.checkAction({ ...ctx, action: 'status' })).toBe(true);
  // state written by 0.3.5 has no caps in it
  expect(guard().restore({ v: 1, at: 0, lines: { L: { sends: [], unanswered: {}, lastIn: {}, restrictedUntil: 0, cooldownUntil: 0 } } })).toBe(1);
});

test('a status posted from the phone does not use up the line’s message limits', async () => {
  const sendGuard = guard();
  const transport = fakeTransport();
  manager = new LineManager({ transport, authRoot: tmpDir(), versionStore: null, sendGuard });
  line = manager.add('bot');
  await line.start();
  transport.conns[0]!.open();
  transport.conns[0]!.emit('messages', { type: 'notify', messages: [{ key: { remoteJid: 'status@broadcast', id: 'X', fromMe: true }, message: { conversation: 'x' } }] });
  await tick();
  expect(sendGuard.snapshot().lines.bot?.sends ?? []).toEqual([]);
  expect(line.statuses()).toEqual([]);
});
