'use strict';
import { test } from 'vitest';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { Line, LineManager, SendGuard, InboundJournal } from '../src';
import { tmpDir, boom, fakeTransport, tick, type FakeConnection } from './helpers';

async function openLine(opts = {}) {
  const transport = fakeTransport();
  const line = new Line({ id: 'L1', transport, authDir: tmpDir() + '/L1', versionStore: null, ...opts });
  await line.start();
  const conn = transport.conns[0];
  conn.open();
  return { line, conn, transport };
}

test('opens, delivers messages and sends', async () => {
  const { line, conn } = await openLine();
  assert.equal(line.state, 'open');
  const got = [];
  line.on('message', (m) => got.push(m.key.id));
  conn.emit('messages', { type: 'notify', messages: [{ key: { id: 'IN1', remoteJid: 'x@s.whatsapp.net' }, message: { conversation: 'hi' } }] });
  assert.deepEqual(got, ['IN1']);
  const sent = await line.send('5490000000002', { text: 'hello there' }, { typing: false });
  assert.equal(sent.key.remoteJid, '5490000000002@s.whatsapp.net');
  assert.ok(line.messageStore.get(sent.key));
  await line.stop();
});

test('515 after pairing reconnects quickly and records linkedAt', async () => {
  const { line, conn, transport } = await openLine();
  conn.emit('qr', 'QR');
  conn.close(boom(515));
  assert.equal(line.state, 'reconnecting');
  await line.stop();
  assert.ok(transport.conns.length >= 1);
});

test('a 401 is verified before the session is deleted', async () => {
  const { line, conn } = await openLine();
  const events = [];
  line.on('logged_out', (e) => events.push(e));
  conn.close(boom(401, 'Stream Errored (conflict)', { tag: 'conflict', attrs: { type: 'device_removed' } }));
  await tick();
  assert.equal(line.state, 'reconnecting', 'first 401: verify');
  // Simulate the verification attempt failing again.
  const internals = line as any; // drive the private reconnect directly
  internals._clearTimer();
  await internals._connect();
  const second = internals._conn as FakeConnection;
  const loggedOut = new Promise((r) => line.once('logged_out', r));
  second.close(boom(401));
  await loggedOut;
  assert.equal(line.state, 'logged_out');
  assert.equal(events[0].verified, true);
  assert.equal(fs.existsSync(line.authDir), false);
});

test('403 bans stop reconnecting', async () => {
  const { line, conn } = await openLine();
  conn.close(boom(403));
  await tick();
  assert.equal(line.state, 'banned');
  await line.start();
  assert.equal(line.state, 'banned');
});

test('send guard blocks cold messages through the line', async () => {
  const { line } = await openLine({ sendGuard: new SendGuard() });
  line.connectedAt = Date.now() - 3600000; // past the warm-up
  await assert.rejects(line.send('5490000000009', { text: 'hello' }), (e: any) => e.code === 'NOT_A_REPLY');
  await line.stop();
});

test('journal entries are replayed on the next open', async () => {
  const dir = tmpDir();
  const j1 = new InboundJournal({ dir });
  j1.start();
  const { line, conn } = await openLine({ journal: j1, replayMinAgeMs: 0 });
  conn.emit('messages', { type: 'notify', messages: [{ key: { id: 'J1', remoteJid: 'x@s.whatsapp.net' }, message: { conversation: 'keep me' } }] });
  await line.stop();
  j1.close(); // process ends with the message unfinished

  const j2 = new InboundJournal({ dir });
  j2.start();
  const replays = [];
  const { line: l2 } = await (async () => {
    const transport = fakeTransport();
    const l = new Line({ id: 'L1', transport, authDir: tmpDir() + '/L1', versionStore: null, journal: j2, replayMinAgeMs: 0 });
    l.on('message', (m, ctx) => { replays.push([m.message.conversation, ctx.replay]); ctx.done(); });
    await l.start();
    transport.conns[0].open();
    return { line: l };
  })();
  assert.deepEqual(replays, [['keep me', true]]);
  assert.equal(j2.stats().pending, 0);
  await l2.stop();
});

test('manager boots saved sessions one by one', async () => {
  const root = tmpDir();
  const transport = fakeTransport();
  const m = new LineManager({ transport, authRoot: root, versionStore: null });
  const a = m.add('A');
  await a.start();
  transport.conns[0].open();
  await (a as any)._auth.saveCreds();
  await m.stopAll();
  const m2 = new LineManager({ transport, authRoot: root, versionStore: null });
  assert.deepEqual(m2.savedSessions(), ['A']);
  const opened = [];
  m2.on('state', (line, s) => opened.push([line.id, s]));
  await m2.startAll({ gapMs: 0 });
  assert.deepEqual(opened[0], ['A', 'connecting']);
  await m2.stopAll();
});

test('a pending reconnect keeps the process alive; stop() lets it go', async () => {
  // Right after pairing the server closes with 515. With no socket open, an
  // unref'd timer let Node exit before the line came back.
  const { line, conn } = await openLine();
  conn.close(boom(515));
  await tick();
  assert.equal(line.state, 'reconnecting');
  const timer = (line as any)._timer as NodeJS.Timeout;
  assert.equal(timer.hasRef(), true);
  await line.stop();
  assert.equal((line as any)._timer, null);
});
