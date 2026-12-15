'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { useFileAuthState, hasSession } = require('../src/auth/file-auth-state');
const BufferJSON = require('../src/auth/buffer-json');
const { tmpDir } = require('./helpers');

const createCreds = () => ({ noiseKey: { private: Buffer.from([1, 2, 3]) }, signedIdentityKey: { k: Buffer.from('x') }, registrationId: 7 });

test('BufferJSON round-trips buffers and reads Baileys format', () => {
  const obj = { a: Buffer.from('hello'), b: new Uint8Array([1, 2]), c: 1 };
  const back = BufferJSON.parse(BufferJSON.stringify(obj));
  assert.ok(Buffer.isBuffer(back.a));
  assert.equal(back.a.toString(), 'hello');
  assert.deepEqual([...back.b], [1, 2]);
  assert.equal(BufferJSON.parse('{"x":{"type":"Buffer","data":"aGk="}}').x.toString(), 'hi');
});

test('new session, save, reload', async () => {
  const dir = tmpDir();
  const a = await useFileAuthState(dir, { createCreds });
  assert.equal(a.credsSource, 'new');
  await a.saveCreds();
  await a.state.keys.set({ 'pre-key': { 1: { k: Buffer.from('p') } } });
  assert.ok(hasSession(dir));
  const b = await useFileAuthState(dir, { createCreds });
  assert.equal(b.credsSource, 'file');
  assert.equal(b.state.creds.registrationId, 7);
  const keys = await b.state.keys.get('pre-key', ['1', '2']);
  assert.equal(keys['1'].k.toString(), 'p');
  assert.equal(keys['2'], null);
  await b.state.keys.set({ 'pre-key': { 1: null } });
  assert.equal((await b.state.keys.get('pre-key', ['1']))['1'], null);
});

test('truncated creds.json is recovered from the backup', async () => {
  const dir = tmpDir();
  const a = await useFileAuthState(dir, { createCreds });
  await a.saveCreds();
  fs.writeFileSync(path.join(dir, 'creds.json'), '{"noiseKey":');
  const b = await useFileAuthState(dir, { createCreds: () => { throw new Error('must not create'); } });
  assert.equal(b.credsSource, 'backup');
  assert.equal(b.state.creds.registrationId, 7);
});

test('corrupt creds without backup is moved aside, not silently replaced', async () => {
  const dir = tmpDir();
  fs.writeFileSync(path.join(dir, 'creds.json'), 'garbage');
  const errors = [];
  const b = await useFileAuthState(dir, { createCreds, logger: { warn() {}, error: (o) => errors.push(o) } });
  assert.equal(b.credsSource, 'fresh_after_corrupt');
  assert.equal(errors.length, 1);
  assert.ok(fs.readdirSync(dir).some((n) => n.startsWith('creds.json.corrupt-')));
});

test('clear() removes the session', async () => {
  const dir = tmpDir();
  const a = await useFileAuthState(dir, { createCreds });
  await a.saveCreds();
  await a.clear();
  assert.equal(fs.existsSync(dir), false);
  await assert.rejects(a.saveCreds(), /ENOENT/);
});
