'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { InboundJournal } = require('../src/journal/inbound-journal');
const { tmpDir } = require('./helpers');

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
  const raw = require('fs').readFileSync(j.file, 'utf8');
  assert.ok(!raw.includes('hi E'));
  assert.equal(j.toMessage(j.pendingFor('L1')[0]).message.conversation, 'hi E');
});

test('without start() it does nothing', () => {
  const j = new InboundJournal({ dir: tmpDir() });
  assert.equal(j.add('L1', msg('A')), false);
});
