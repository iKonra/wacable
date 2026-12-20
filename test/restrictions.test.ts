/** Account restrictions (463) and send limits that survive a restart. */
import { test } from 'vitest';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { Line, LineManager, SendGuard, type RestrictionUpdate } from '../src';
import { toRestriction } from '../src/transport/native';
import { boom, fakeTransport, tmpDir, tick } from './helpers';

const HOUR = 3600_000;
const CHAT = '5491100000002@s.whatsapp.net';
const incoming = (id: string, remoteJid = CHAT) => ({ type: 'notify', messages: [{ key: { id, remoteJid, fromMe: false }, message: { conversation: 'hi' } }] });

async function openLine(dir = tmpDir(), opts = {}) {
  const transport = fakeTransport();
  const guard = new SendGuard({ limits: { reconnectWarmupMs: 0, warmupMs: 0 }, sleep: async () => {} });
  const line = new Line({ id: 'L1', transport, authDir: dir + '/L1', versionStore: null, sendGuard: guard, ...opts });
  await line.start();
  const conn = transport.conns[0]!;
  conn.open();
  return { line, conn, guard, dir, file: path.join(dir, 'L1', 'send-guard.json') };
}

test('guard: the server answer replaces the assumed hour', () => {
  const g = new SendGuard();
  const now = 1e12;
  g.noteServerRejection('L', '463', now);
  assert.equal(g.restrictedUntil('L', now), now + HOUR);
  g.setRestriction('L', { active: true, until: now + 5 * HOUR }, now);
  assert.equal(g.restrictedUntil('L', now), now + 5 * HOUR);
  g.setRestriction('L', { active: true, until: now + 60_000 }, now); // shorter is respected too
  assert.equal(g.restrictedUntil('L', now), now + 60_000);
  g.setRestriction('L', { active: true }, now); // no end given
  assert.equal(g.restrictedUntil('L', now), now + HOUR);
  g.setRestriction('L', { active: true, until: now - 1 }, now); // already over
  assert.equal(g.restrictedUntil('L', now), 0);
  g.noteServerRejection('L', '463', now);
  g.setRestriction('L', { active: false }, now);
  assert.equal(g.restrictedUntil('L', now), 0);
});

test('guard: LINE_RESTRICTED says when to retry', () => {
  const g = new SendGuard();
  const now = 1e12;
  g.setRestriction('L', { active: true, until: now + 2 * HOUR }, now);
  assert.throws(
    () => g.check({ lineId: 'L', chat: 'c', connectedAt: now - HOUR, lastInAt: now - 48 * HOUR, now }),
    { code: 'LINE_RESTRICTED', retryInMs: 2 * HOUR }
  );
});

test('engine state is translated, with unusable dates left out', () => {
  assert.deepEqual(toRestriction({ isActive: true, timeEnforcementEnds: new Date(5000), enforcementType: 'BIZ_QUALITY' }), { active: true, until: 5000, reason: 'BIZ_QUALITY' });
  assert.deepEqual(toRestriction({ isActive: true, timeEnforcementEnds: new Date(NaN) }), { active: true });
  assert.deepEqual(toRestriction({ isActive: false, enforcementType: 'DEFAULT' }), { active: false });
});

test('line: a 463 that is not a restriction stops limiting the line', async () => {
  const { line, conn } = await openLine();
  const seen: RestrictionUpdate[] = [];
  line.on('restricted', (r) => seen.push(r));
  conn.emit('ack', { id: 'X', error: '463' });
  assert.ok(line.info().restrictedUntil > Date.now());
  conn.emit('restriction', { active: false });
  assert.equal(line.info().restrictedUntil, 0);
  const until = Date.now() + 9 * HOUR;
  conn.emit('restriction', { active: true, until, reason: 'DEFAULT' });
  conn.emit('restriction', { active: true, until, reason: 'DEFAULT' }); // repeated: one event
  assert.equal(line.info().restrictedUntil, until);
  assert.deepEqual(seen, [{ active: false }, { active: true, until, reason: 'DEFAULT' }]);
  await line.stop();
});

test('manager forwards restricted', async () => {
  const transport = fakeTransport();
  const mgr = new LineManager({ transport, authRoot: tmpDir(), versionStore: null });
  const line = mgr.add('A');
  await line.start();
  transport.conns[0]!.open();
  const seen: unknown[] = [];
  mgr.on('restricted', (l, r) => seen.push([l.id, r.active]));
  transport.conns[0]!.emit('restriction', { active: true });
  assert.deepEqual(seen, [['A', true]]);
  await mgr.stopAll();
});

test('limits survive a restart: sends, unanswered, reply window, restriction', async () => {
  const a = await openLine();
  a.conn.emit('messages', incoming('IN1'));
  await a.line.send(CHAT, { text: 'hello there' }, { typing: false });
  const until = Date.now() + 3 * HOUR;
  a.conn.emit('restriction', { active: true, until });
  await a.line.stop();

  const b = await openLine(a.dir);
  const saved = b.guard.snapshot().lines.L1!;
  assert.equal(saved.sends.length, 1);
  assert.equal(saved.unanswered[CHAT], 1);
  assert.equal(b.line.info().restrictedUntil, until);
  // the contact wrote before the restart: still a reply
  await b.line.send(CHAT, { text: 'second message' }, { typing: false });
  assert.equal(b.conn.sent.length, 1);
  await b.line.stop();
});

test('a restriction is on disk at once, without waiting for stop()', async () => {
  const { line, conn, file, guard } = await openLine();
  const until = Date.now() + HOUR;
  conn.emit('restriction', { active: true, until });
  for (let i = 0; i < 100 && !fs.existsSync(file); i++) await new Promise((r) => setTimeout(r, 10));
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).lines.L1.restrictedUntil, until);
  assert.ok(guard.has('L1'));
  await line.stop();
});

test('only its own line is written; a guard that already knows the line wins; damage is tolerated', async () => {
  const dir = tmpDir();
  const guard = new SendGuard();
  guard.recordIncoming('OTHER', 'c');
  const a = await openLine(dir, { sendGuard: guard });
  a.conn.emit('messages', incoming('IN1'));
  await a.line.stop();
  assert.deepEqual(Object.keys(JSON.parse(fs.readFileSync(a.file, 'utf8')).lines), ['L1']);

  const known = new SendGuard();
  known.recordIncoming('L1', 'mine');
  new Line({ id: 'L1', transport: fakeTransport(), authDir: dir + '/L1', sendGuard: known });
  assert.deepEqual(Object.keys(known.snapshot().lines.L1!.lastIn), ['mine']);

  for (const bad of ['{"v":1,"lines":', 'null', '{"v":1,"lines":{"L1":{"sends":5}}}', '[]']) {
    fs.writeFileSync(a.file, bad);
    const g = new SendGuard();
    new Line({ id: 'L1', transport: fakeTransport(), authDir: dir + '/L1', sendGuard: g });
    g.recordIncoming('L1', 'c'); // still usable
    g.check({ lineId: 'L1', chat: 'c', connectedAt: Date.now() - HOUR });
  }
});

test('persistSendGuard: false writes nothing', async () => {
  const { line, conn, file } = await openLine(tmpDir(), { persistSendGuard: false });
  conn.emit('messages', incoming('IN1'));
  conn.emit('restriction', { active: true });
  await line.stop();
  assert.equal(fs.existsSync(file), false);
});

test('logging out deletes the state with the session and nothing recreates it', async () => {
  const a = await openLine();
  a.conn.emit('messages', incoming('IN1'));
  await a.line.logout();
  await a.line.stop();
  assert.equal(fs.existsSync(path.dirname(a.file)), false);

  const b = await openLine();
  b.conn.emit('messages', incoming('IN1'));
  (b.line as any)._health._logoutSuspectAt = Date.now(); // the 401 was already verified
  const out = new Promise((r) => b.line.once('logged_out', r));
  b.conn.close(boom(401));
  await out;
  await b.line.stop();
  await tick();
  assert.equal(fs.existsSync(path.dirname(b.file)), false);
});
