import { test } from 'vitest';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { InboundJournal } from '../src/journal/inbound-journal';
import { tmpDir } from './helpers';

const msg = (id) => ({ key: { id, remoteJid: '5491100000001@s.whatsapp.net', fromMe: false }, messageTimestamp: 100, message: { conversation: 'hi ' + id } });

test('unfinished messages survive a restart and are replayed', () => {
  const dir = tmpDir();
  const a = new InboundJournal({ dir, parts: ['store', 'webhook'] });
  a.start();
  assert.equal(a.add('L1', msg('A')), true);
  a.add('L1', msg('B'));
  a.done('L1', 'A', 'store');
  a.done('L1', 'A', 'webhook');
  a.done('L1', 'B', 'store');

  const b = new InboundJournal({ dir, parts: ['store', 'webhook'] });
  assert.equal(b.start().pending, 1);
  const [entry] = b.pendingFor('L1');
  assert.equal(entry.key.id, 'B');
  assert.equal(entry.parts.store, true);
  assert.equal(b.toMessage(entry).message.conversation, 'hi B');
});

test('a message that keeps failing is dropped after maxTries', () => {
  const dir = tmpDir();
  const a = new InboundJournal({ dir, maxTries: 2 });
  a.start();
  a.add('L1', msg('X'));
  for (let i = 0; i < 2; i++) {
    const j = new InboundJournal({ dir, maxTries: 2 });
    j.start();
    j.noteTry(j.pendingFor('L1')[0]);
  }
  const last = new InboundJournal({ dir, maxTries: 2 });
  assert.equal(last.start().pending, 0);
});

test('encrypts the body when asked', () => {
  const dir = tmpDir();
  const enc = (s) => Buffer.from(s).toString('hex');
  const dec = (s) => Buffer.from(s, 'hex').toString();
  const j = new InboundJournal({ dir, encrypt: enc, decrypt: dec });
  j.start();
  j.add('L1', msg('E'));
  const raw = fs.readFileSync(j.file, 'utf8');
  assert.ok(!raw.includes('hi E'));
  assert.equal(j.toMessage(j.pendingFor('L1')[0]).message.conversation, 'hi E');
});

test('without start() it does nothing', () => {
  const j = new InboundJournal({ dir: tmpDir() });
  assert.equal(j.add('L1', msg('A')), false);
});

test('a line torn by a crash mid-append does not swallow what is written after the restart', () => {
  const dir = tmpDir();
  const a = new InboundJournal({ dir });
  a.start();
  a.add('L1', msg('A'));
  // crash in the middle of the next append: half a JSON line, no newline
  fs.appendFileSync(a.file!, '{"t":"in","k":"L1|B","lineId":"L1","at":1,"key":{"id":"B"},"bo');
  const b = new InboundJournal({ dir });
  assert.equal(b.start().pending, 1);
  b.add('L1', msg('C'));
  const c = new InboundJournal({ dir });
  c.start();
  assert.deepEqual(c.pendingFor('L1').map((e) => e.key.id).sort(), ['A', 'C']);
});

test('a duplicate delivery is recorded once, and a finished message is not recorded again', () => {
  const dir = tmpDir();
  const j = new InboundJournal({ dir });
  j.start();
  assert.equal(j.add('L1', msg('A')), true);
  assert.equal(j.add('L1', msg('A')), true, 'already pending: idempotent');
  assert.equal(j.stats().pending, 1);
  j.done('L1', 'A');
  assert.equal(j.add('L1', msg('A')), false, 'recently finished: not journaled again');
  assert.equal(j.stats().pending, 0);
});

test('same message id on two lines are two entries', () => {
  const j = new InboundJournal({ dir: tmpDir() });
  j.start();
  j.add('L1', msg('A'));
  j.add('L2', msg('A'));
  j.done('L1', 'A');
  assert.deepEqual(j.pendingFor('L2').map((e) => e.lineId), ['L2']);
  assert.equal(j.pendingFor('L1').length, 0);
});
