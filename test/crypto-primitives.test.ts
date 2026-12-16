/**
 * Cross-checks wacable's own crypto primitives against the reference WASM
 * implementation (dev-only dependency, never shipped).
 */
import { test } from 'vitest';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import * as ref from 'whatsapp-rust-bridge';
import { hkdf, md5, expandAppStateKeys, LTHashAntiTampering } from '../src/crypto/primitives';

const eq = (a: Uint8Array, b: Uint8Array, msg?: string) => assert.equal(Buffer.from(a).toString('hex'), Buffer.from(b).toString('hex'), msg);

test('hkdf matches the reference for every call shape the engine uses', () => {
  for (let i = 0; i < 50; i++) {
    const ikm = randomBytes(1 + (i % 64));
    eq(hkdf(ikm, 32, { info: 'adv_secret' }), ref.hkdf(ikm, 32, { info: 'adv_secret' }));
    eq(hkdf(ikm, 112, { info: 'WhatsApp Image Keys' }), ref.hkdf(ikm, 112, { info: 'WhatsApp Image Keys' }));
    const salt = randomBytes(32);
    eq(hkdf(ikm, 64, { salt, info: '' }), ref.hkdf(ikm, 64, { salt, info: '' }));
  }
});

test('md5 matches', () => {
  const b = randomBytes(1000);
  eq(md5(b), ref.md5(b));
});

test('app-state keys match', () => {
  for (let i = 0; i < 20; i++) {
    const key = randomBytes(32);
    const ours = expandAppStateKeys(key);
    const theirs = ref.expandAppStateKeys(key);
    for (const k of ['indexKey', 'valueEncryptionKey', 'valueMacKey', 'snapshotMacKey', 'patchMacKey'] as const) eq(ours[k], theirs[k], k);
  }
});

test('lt-hash matches and is order independent', () => {
  const ours = new LTHashAntiTampering();
  const theirs = new ref.LTHashAntiTampering();
  let a: Uint8Array = new Uint8Array(128);
  let b: Uint8Array = new Uint8Array(128);
  const items = Array.from({ length: 30 }, () => randomBytes(32 + Math.floor(Math.random() * 64)));
  for (let i = 0; i < 10; i++) {
    const add = items.slice(i * 3, i * 3 + 3);
    const sub = i > 2 ? items.slice((i - 2) * 3, (i - 2) * 3 + 1) : [];
    a = ours.subtractThenAdd(a, sub, add);
    b = theirs.subtractThenAdd(b, sub, add);
    eq(a, b, `round ${i}`);
  }
  const base = new Uint8Array(128);
  const x = ours.add(ours.add(base, [items[0]!]), [items[1]!]);
  const y = ours.add(ours.add(base, [items[1]!]), [items[0]!]);
  eq(x, y);
  eq(ours.subtract(x, [items[0]!, items[1]!]), base);
});
