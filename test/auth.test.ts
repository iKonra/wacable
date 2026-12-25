import { expect, test } from 'vitest';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { useFileAuthState, hasSession } from '../src/auth/file-auth-state';
import * as BufferJSON from '../src/auth/buffer-json';
import { tmpDir } from './helpers';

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

test('key ids never escape the session folder', async () => {
  const root = tmpDir();
  const dir = path.join(root, 'line');
  const a = await useFileAuthState(dir, { createCreds });
  for (const id of ['../../evil', '..\\..\\evil', 'a/b', 'x\\y']) {
    await a.state.keys.set({ session: { [id]: { v: 1 } } });
    assert.deepEqual((await a.state.keys.get('session', [id]))[id], { v: 1 });
  }
  // every file landed inside the session folder, none next to it
  assert.deepEqual(fs.readdirSync(root), ['line']);
  await assert.rejects(a.state.keys.get('session', ['a\0b']), /invalid key file name/);
});

test('crash between temp write and rename: the old value stays and the leftover is cleaned', async () => {
  const dir = tmpDir();
  const a = await useFileAuthState(dir, { createCreds });
  await a.saveCreds();
  // what a crash mid-write leaves behind: a partial temp file, the real file untouched
  fs.writeFileSync(path.join(dir, 'creds.json.999.1.tmp'), '{"noiseKey":');
  const b = await useFileAuthState(dir, { createCreds });
  assert.equal(b.credsSource, 'file');
  assert.equal(fs.readdirSync(dir).some((n) => n.endsWith('.tmp')), false);
});

test('concurrent writes of one key are serialized: the last write wins, the file is never torn', async () => {
  const dir = tmpDir();
  const a = await useFileAuthState(dir, { createCreds });
  await Promise.all(Array.from({ length: 50 }, (_, i) => a.state.keys.set({ session: { s: { i, pad: 'x'.repeat(5000) } } })));
  const raw = fs.readFileSync(path.join(dir, 'session-s.json'), 'utf8');
  assert.equal(BufferJSON.parse(raw).i, 49);
});

test('deleting a session waits for the writes in progress, and nothing comes back', async () => {
  for (let i = 0; i < 30; i++) {
    const folder = path.join(tmpDir(), 's');
    const auth = await useFileAuthState(folder, { createCreds: () => ({ noiseKey: {}, signedIdentityKey: {}, registrationId: 1 }) });
    const pending = [auth.saveCreds(), ...Array.from({ length: i }, (_, k) => auth.state.keys.set({ session: { [k]: { a: 1 } } }))].map((p) => Promise.resolve(p).catch((e) => e.code));
    if (i % 2) await new Promise((r) => setImmediate(r));
    await auth.clear();
    expect(new Set(await Promise.all(pending)).size).toBeLessThanOrEqual(2); // done, or ENOENT
    await expect(auth.saveCreds()).rejects.toMatchObject({ code: 'ENOENT' });
    expect(fs.existsSync(folder)).toBe(false);
  }
});

test('stop() waits for the session to be written', async () => {
  const folder = path.join(tmpDir(), 's');
  const auth = await useFileAuthState(folder, { createCreds });
  void auth.saveCreds();
  void auth.state.keys.set({ session: { a: { a: 1 } } });
  await auth.settle!();
  expect(fs.readdirSync(folder).filter((n) => !n.endsWith('.bak')).sort()).toEqual(expect.arrayContaining(['creds.json', 'session-a.json']));
  expect(fs.readdirSync(folder).some((n) => n.endsWith('.tmp'))).toBe(false);
});
