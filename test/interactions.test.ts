/** Polls, events, scheduled messages, usernames, reactions and group changes, through the public API. */
import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { LineManager, SendGuard, textOf, type LineManagerOptions } from '../src/index';
import { createFakeWhatsApp, type FakeWhatsApp } from '../src/testing/index';
// @ts-ignore engine JS module
import { openScheduledMessage, sealScheduledMessage } from '../src/engine/Utils/scheduled-messages.js';
import { fakeTransport, tmpDir } from './helpers';

const ANA = '5491100000001', LUIS = '5491100000002';
let wa: FakeWhatsApp, manager: LineManager;
beforeEach(() => { wa = createFakeWhatsApp(); });
afterEach(async () => { await manager?.stopAll(); wa.close(); });
const settle = (ms = 30) => new Promise((r) => setTimeout(r, ms));

async function start(opts: Partial<LineManagerOptions> = {}) {
  manager = new LineManager({ ...wa.options(), ...opts });
  const line = manager.add('bot');
  await manager.startAll({ gapMs: 0 });
  await line.waitForState('open');
  return line;
}

test('a poll: votes arrive read and counted, changed and taken back', async () => {
  const line = await start();
  const votes: any[] = [], messages = vi.fn();
  manager.on('pollVote', (_l, v) => { votes.push([v.voter.name, v.options, v.poll.options.map((o) => o.votes)]); });
  manager.on('message', messages);
  const ana = wa.user(ANA, { name: 'Ana' }), luis = wa.user(LUIS, { name: 'Luis' });
  const { id } = await line.createGroup('Team', [ANA, LUIS]);
  await line.sendPoll(id, 'Lunch?', ['Pizza', 'Sushi']);
  const poll = await ana.waitForReply();
  await ana.vote(poll, 'Sushi');
  await luis.vote(poll, 'Sushi');
  await ana.vote(poll, 'Pizza');
  await luis.vote(poll);
  await settle();
  expect(votes).toEqual([['Ana', ['Sushi'], [0, 1]], ['Luis', ['Sushi'], [0, 2]], ['Ana', ['Pizza'], [1, 1]], ['Luis', [], [1, 0]]]);
  expect(line.poll(poll)).toMatchObject({ question: 'Lunch?', multiple: false, voters: 1, options: [{ name: 'Pizza', votes: 1, voters: [{ phone: ANA, name: 'Ana' }] }, { name: 'Sushi', votes: 0 }] });
  expect(messages).not.toHaveBeenCalled();
  await expect(ana.vote(poll, 'Tacos')).rejects.toThrow(/Tacos/);
  for (const bad of [['one'], ['a', 'a'], ['a', ' '], Array.from({ length: 13 }, (_, i) => `${i}`)]) expect(() => line.sendPoll(id, 'x', bad)).toThrow(TypeError);
});

test('the count survives a restart, and a damaged file does not stop the line', async () => {
  const authRoot = tmpDir();
  let line = await start({ authRoot });
  await line.sendPoll(ANA, 'When?', ['Today', 'Tomorrow'], { multiple: true });
  const poll = await wa.user(ANA).waitForReply();
  await wa.user(ANA).vote(poll, 'Today', 'Tomorrow');
  await settle();
  await manager.stopAll();
  line = await start({ authRoot });
  expect(line.poll(poll)?.options.map((o) => o.votes)).toEqual([1, 1]);
  await wa.user(ANA).vote(poll, 'Tomorrow'); // the secret was saved too
  await settle();
  expect(line.poll(poll)?.options.map((o) => o.votes)).toEqual([0, 1]);
  await manager.stopAll();
  for (const junk of ['{"v":1,"originals":7}', '{"v":1,"held":[3]}', 'nope']) {
    writeFileSync(path.join(authRoot, 'bot', 'interactions.json'), junk);
    line = await start({ authRoot });
    expect(line.poll(poll)).toBeUndefined();
    await manager.stopAll();
  }
});

test('an event and who comes', async () => {
  const line = await start();
  const answers: any[] = [];
  line.on('eventAnswer', (a) => { answers.push([a.response, a.event.going.length]); });
  const startsAt = new Date(Date.now() + 86_400_000);
  await line.sendEvent(ANA, { name: 'Party', start: startsAt, location: { name: 'Home', latitude: 1, longitude: 2 }, remindMinutes: 60 });
  const event = await wa.user(ANA).waitForReply();
  expect(event.content.event).toMatchObject({ location: { degreesLatitude: 1 }, reminderOffsetSec: 3600 });
  await wa.user(ANA).answerEvent(event, 'going');
  await wa.user(ANA).answerEvent(event, 'maybe');
  await settle();
  expect(answers).toEqual([['going', 1], ['maybe', 0]]);
  expect(line.event(event)).toMatchObject({ name: 'Party', startsAt: Math.floor(startsAt.getTime() / 1000) * 1000, going: [], maybe: [{ phone: ANA }] });
  expect(line.poll(event)).toBeUndefined();
  expect(() => line.sendEvent(ANA, { name: 'x', start: startsAt, end: new Date(0) })).toThrow(/ends before/);
});

test('reactions, edits and deletions have their own events: a bot that answers everything does not answer them', async () => {
  const line = await start();
  const log: any[] = [];
  line.on('reaction', (r) => { log.push(['reaction', r.emoji, r.to.id]); });
  line.on('messageEdited', (e) => { log.push(['edited', e.text, e.id]); });
  line.on('messageDeleted', (d) => { log.push(['deleted', d.original && textOf(d.original), d.id]); });
  manager.use((ctx) => ctx.reply(`you said ${ctx.text}`));
  const ana = wa.user(ANA);
  const msg = await ana.send('hi');
  const reply = await ana.waitForReply('you said hi');
  await ana.react(reply, '👍');
  await ana.react(reply, '');
  await ana.edit(msg, 'hi!');
  await ana.delete(msg);
  await ana.expectSilence(40);
  expect(log).toEqual([['reaction', '👍', reply.key.id], ['reaction', null, reply.key.id], ['edited', 'hi!', msg.key.id], ['deleted', 'hi', msg.key.id]]);
});

test('acting on a message', async () => {
  const line = await start();
  const ana = wa.user(ANA);
  const theirs = await ana.send('hi');
  await line.react(theirs, '❤️');
  expect((await ana.waitForReply()).content.react).toMatchObject({ text: '❤️', key: { id: theirs.key.id, fromMe: false } });
  const mine = (await line.send(ANA, 'helo'))!;
  await line.edit(mine, 'hello');
  await line.pin(mine, { days: 30 });
  await line.unpin(mine);
  await line.delete(mine);
  await settle();
  expect(wa.sent.slice(-4).map((m) => m.content)).toEqual([
    { text: 'hello', edit: expect.objectContaining({ id: mine.key.id }) },
    { pin: expect.objectContaining({ id: mine.key.id }), type: 1, time: 2_592_000 },
    { pin: expect.objectContaining({ id: mine.key.id }), type: 2 },
    { delete: expect.objectContaining({ id: mine.key.id }) }
  ]);
  expect(wa.sent.find((m) => m.key.id === mine.key.id)?.deleted).toBe(true);
  await expect(line.edit(theirs, 'x')).rejects.toThrow(/this account/);
  await expect(line.delete(theirs)).rejects.toThrow(/private chat/);
  await line.stop();
  await expect(line.react(theirs, 'x')).rejects.toMatchObject({ code: 'LINE_OFFLINE' });
});

test('schedule, list, cancel, and it survives a restart', async () => {
  const authRoot = tmpDir();
  let line = await start({ authRoot });
  const later = (h: number) => new Date(Date.now() + h * 3_600_000);
  const b = await line.schedule(ANA, 'second', later(2));
  const a = await line.schedule(ANA, 'first', later(1));
  expect(a.confirmed).toBe(true);
  expect(line.scheduled().map((s) => s.text)).toEqual(['first', 'second']);
  await wa.user(ANA).expectSilence(20);
  await manager.stopAll();
  line = await start({ authRoot });
  expect(line.scheduled().map((s) => s.id)).toEqual([a.id, b.id]);
  await line.unschedule(b);
  await expect(line.unschedule(b)).rejects.toMatchObject({ code: 'NOT_SCHEDULED' });
  expect(wa.scheduled.map((m) => m.key.id)).toEqual([a.id]);
  wa.postScheduled();
  await wa.user(ANA).waitForReply('first');
  await expect(line.schedule(ANA, 'x', new Date(0))).rejects.toThrow(/future/);
  await expect(line.schedule(ANA, { poll: {} }, later(1))).rejects.toThrow(/can be scheduled/);
  wa.rejectNext('419');
  await expect(line.schedule(ANA, 'one more', later(3))).rejects.toMatchObject({ code: 'SCHEDULE_LIMIT' });
  expect(line.scheduled()).toEqual([]); // the first was posted, the last refused
});

test('a message somebody scheduled arrives when its key does, in any order and across a restart', async () => {
  const authRoot = tmpDir();
  const t = fakeTransport({ extend: (c: any) => { c.openScheduled = ({ encIv, encPayload, secret }: any, key: Buffer) => openScheduledMessage({ encIv, encPayload }, key, secret); } });
  const boot = async () => {
    manager = new LineManager({ transport: t, authRoot, sendGuard: null });
    const line = manager.add('bot');
    const got: any[] = [];
    line.on('message', (m) => { got.push([textOf(m), m.pushName, m.messageTimestamp]); });
    await manager.startAll({ gapMs: 0 });
    const conn = t.conns.at(-1)!;
    conn.open();
    return { got, conn };
  };
  const from = { remoteJid: `${ANA}@s.whatsapp.net`, fromMe: false };
  const seal = (id: string, text: string) => {
    const { wrapped, revealKey, revealKeyId } = sealScheduledMessage({ conversation: text });
    return { msg: { key: { ...from, id }, pushName: 'Ana', messageTimestamp: 1, message: wrapped }, reveal: { keyId: revealKeyId, key: revealKey.toString('base64'), at: 1_800_000_000_000 } };
  };
  const a = seal('A', 'late key'), b = seal('B', 'early key'), c = seal('C', 'cancelled');
  let { got, conn } = await boot();
  conn.emit('messages', { type: 'notify', messages: [a.msg, c.msg, { key: { ...from, id: 'X' }, message: { protocolMessage: { type: 32, key: { id: 'C' } } } }] });
  await settle();
  expect(got).toEqual([]);
  await manager.stopAll();
  ({ got, conn } = await boot());
  conn.emit('reveal', a.reveal);
  conn.emit('reveal', a.reveal); // twice
  conn.emit('reveal', c.reveal);
  conn.emit('reveal', b.reveal); // before its message
  conn.emit('messages', { type: 'notify', messages: [b.msg] });
  await settle();
  expect(got).toEqual([['late key', 'Ana', 1_800_000_000], ['early key', 'Ana', expect.any(Number)]]);
});

test('usernames', async () => {
  const line = await start();
  const ana = wa.user(ANA, { username: 'ana.p' });
  wa.user(LUIS, { username: 'luis', usernameKey: '1234' });
  await line.send('@Ana.P', 'hi');
  await ana.waitForReply('hi');
  await expect(line.send('@nobody', 'hi')).rejects.toMatchObject({ code: 'USERNAME_NOT_FOUND' });
  await expect(line.send('@luis', 'hi')).rejects.toMatchObject({ code: 'USERNAME_KEY' });
  expect(await line.findUser('luis', { key: '1234' })).toEqual({ id: `${LUIS}@s.whatsapp.net`, username: 'luis' });
  await line.send('@luis', 'hi'); // known from now on
  await wa.user(LUIS).waitForReply('hi');
  await expect(line.findUser('a b')).rejects.toThrow(/not a username/);
  expect(() => line.chat('@ana.p')).toThrow(/findUser/);
});

test('welcoming whoever joins, and running a group', async () => {
  const line = await start({ sendGuard: new SendGuard({ limits: { warmupMs: 0, reconnectWarmupMs: 0, groupAddsPerDay: 2 }, sleep: async () => {} }) });
  line.on('groupMembers', async (u) => { if (u.action === 'add' && u.by === u.members[0]?.id) await line.send(u.group, `welcome ${u.members[0]!.phone}`); });
  const { id } = await line.createGroup('Team', ['5491100000009']);
  await wa.user(ANA).joinGroup(id);
  await wa.user(ANA).waitForReply(`welcome ${ANA}`);
  wa.user(LUIS, { addable: false });
  expect(await line.addToGroup(id, [LUIS, '5491100000003'])).toEqual({ added: ['5491100000003@s.whatsapp.net'], notAdded: [{ id: `${LUIS}@s.whatsapp.net`, code: '403' }] });
  await expect(line.addToGroup(id, ['5491100000004'])).rejects.toMatchObject({ code: 'DAILY_LIMIT' });
  await line.makeAdmin(id, [ANA]);
  await line.renameGroup(id, 'The team');
  expect(await line.groupInfo(id)).toMatchObject({ subject: 'The team', members: [{}, {}, { phone: ANA, admin: true }, {}] });
  await line.removeFromGroup(id, [ANA]);
  await expect(line.removeFromGroup(id, [ANA])).rejects.toMatchObject({ code: 'GROUP_CHANGE_FAILED' });
  expect((await line.groups()).map((g) => g.members.length)).toEqual([3]);
  expect(await line.joinGroup('https://chat.whatsapp.com/FAKE12036300001?mode=x')).toBe('12036300001@g.us');
  expect(() => line.joinGroup('https://example.com')).toThrow(/invite link/);
});

test('an unreadable answer says so instead of getting lost', async () => {
  const line = await start();
  const warnings: any[] = [];
  line.on('warn', (w) => { warnings.push(w); });
  await wa.user(ANA).vote({ key: { remoteJid: `${ANA}@s.whatsapp.net`, id: 'OLD', fromMe: true }, message: { pollCreationMessage: { options: [{ optionName: 'a' }] } } }, 'a');
  await settle();
  expect(warnings).toEqual([expect.objectContaining({ code: 'ANSWER_UNREADABLE', id: 'OLD', reason: 'unknown' })]);
});

test('the examples in the guide', async () => {
  const line = await start();
  const guide = readFileSync('docs/GUIDE.md', 'utf8');
  const log = vi.fn();
  const run = async (section: string, vars: Record<string, unknown>) => {
    const part = guide.split(`\n## ${section}\n`)[1]!.split('\n## ')[0]!;
    const code = [...part.matchAll(/```js\n([\s\S]*?)```/g)].map((m) => `{${m[1]}}`).join('\n');
    await new Function(...Object.keys(vars), `return (async () => {${code}})()`)(...Object.values(vars));
  };
  const ana = wa.user(ANA, { name: 'Ana', username: 'ana.perez' });
  await run('Groups', { line });
  const [team] = await line.groups();
  await ana.waitForReply('Welcome!');
  await wa.user('5491100000005').joinGroup(team!.id);
  await ana.waitForReply('Welcome, 1 new!');
  await run('Polls and events', { line, group: team!.id, console: { log } });
  await ana.vote(await ana.waitForReply((m: any) => !!m.content.poll), 'Sushi');
  await ana.answerEvent(await ana.waitForReply((m: any) => !!m.content.event), 'going');
  await settle();
  expect(log.mock.calls).toEqual([['Ana', ['Sushi']], ['Pizza', 0], ['Sushi', 1], ['Tacos', 0], ['Ana', 'going', 1]]);
  await run('Reacting, editing, deleting, pinning', { line, chat: ANA, msg: await ana.send('hi') });
  await run('Scheduled messages', { line, chat: ANA });
  expect(wa.scheduled).toEqual([]);
  await run('Usernames', { line });
  await ana.waitForReply('Hi!');
});

test('the bot votes and answers events, somebody else\'s and its own', async () => {
  const line = await start();
  const ana = wa.user(ANA, { name: 'Ana' });
  const { id: group } = await line.createGroup('Team', [ANA]);
  const poll = await ana.send({ poll: { name: 'Lunch?', values: ['Pizza', 'Sushi'], selectableCount: 1 } }, { group });
  const party = await ana.send({ event: { name: 'Party', startDate: new Date(Date.now() + 1e6) } }, { group });
  await line.vote(poll, 'Sushi');
  expect((await ana.waitForReply()).content.pollVote).toMatchObject({ key: { id: poll.key.id, remoteJid: group }, selectedOptions: ['Sushi'] });
  expect(line.poll(poll)!.options.map((o) => o.votes)).toEqual([0, 1]);
  await line.vote(poll.key.id!, []);
  expect((await ana.waitForReply()).content.pollVote.selectedOptions).toEqual([]);
  expect(line.poll(poll)!.voters).toBe(0);
  await line.answerEvent(party, 'maybe');
  expect((await ana.waitForReply()).content.eventResponse).toMatchObject({ key: { id: party.key.id }, response: 'maybe' });
  expect(line.event(party)!.maybe).toHaveLength(1);
  const mine = await line.sendPoll(group, 'When?', ['Mon', 'Tue'], { multiple: true });
  await line.vote(mine!, ['Mon', 'Tue']);
  expect(line.poll(mine!)!.options.map((o) => o.votes)).toEqual([1, 1]);

  await expect(line.vote(poll, 'Tacos')).rejects.toThrow(/"Tacos" is not in the poll/);
  await expect(line.vote(poll, ['Pizza', 'Sushi'])).rejects.toThrow(/takes one option/);
  await expect(line.vote(party, 'x')).rejects.toThrow(/not a poll/);
  await expect(line.answerEvent(poll, 'going')).rejects.toThrow(/is a poll/);
  await expect(line.answerEvent(party, 'yes' as any)).rejects.toThrow(TypeError);
  await expect(line.vote('nope', 'x')).rejects.toMatchObject({ code: 'NOT_FOUND' });
});

test('a status somebody posts to a group is not a message to the bot', async () => {
  await start();
  const messages = vi.fn();
  manager.on('message', messages);
  await wa.user(ANA).send({ groupStatusMessageV2: { message: { extendedTextMessage: { text: 'hi all' } } } }, { group: '1' });
  await settle();
  expect(messages).not.toHaveBeenCalled();
});
