import { createRequire } from 'node:module';
import { randomBytes } from 'node:crypto';
import { expect, test } from 'vitest';
import * as curve from '../../src/signal/curve';
import * as rust from 'whatsapp-rust-bridge';

const require = createRequire(import.meta.url);
// Reference implementations, dev-only: libsignal-node (curve25519-js) and the
// Rust libsignal port shipped in whatsapp-rust-bridge.
const ref = require('libsignal/src/curve.js');

test('key pairs and agreement match libsignal', () => {
  for (let i = 0; i < 20; i++) {
    const a = curve.generateKeyPair();
    const b = ref.generateKeyPair();
    expect(a.pubKey.length).toBe(33);
    expect(a.pubKey[0]).toBe(5);
    expect(curve.getPublicFromPrivateKey(a.privKey)).toEqual(a.pubKey);
    expect(curve.getPublicFromPrivateKey(b.privKey)).toEqual(b.pubKey);
    expect(curve.calculateAgreement(b.pubKey, a.privKey)).toEqual(ref.calculateAgreement(a.pubKey, b.privKey));
    expect(curve.calculateAgreement(b.pubKey.subarray(1), a.privKey)).toEqual(curve.calculateAgreement(b.pubKey, a.privKey));
  }
});

test('our XEdDSA signatures verify in libsignal and in the Rust port', () => {
  for (let i = 0; i < 50; i++) {
    const kp = curve.generateKeyPair();
    const msg = randomBytes(1 + (i * 7) % 200);
    const sig = curve.calculateSignature(kp.privKey, msg);
    expect(sig.length).toBe(64);
    expect(curve.verifySignature(kp.pubKey, msg, sig)).toBe(true);
    expect(ref.verifySignature(kp.pubKey, msg, sig)).toBe(true);
    expect(rust.verifySignature(kp.pubKey, msg, sig)).toBe(true);
    const bad = Buffer.from(msg); bad[0] ^= 1;
    expect(curve.verifySignature(kp.pubKey, bad, sig)).toBe(false);
  }
});

test('libsignal and Rust signatures verify with ours', () => {
  for (let i = 0; i < 50; i++) {
    const kp = ref.generateKeyPair();
    const msg = randomBytes(33);
    expect(curve.verifySignature(kp.pubKey, msg, ref.calculateSignature(kp.privKey, msg))).toBe(true);
    const rk = rust.generateKeyPair();
    const rsig = Buffer.from(rust.calculateSignature(rk.privKey, msg));
    expect(curve.verifySignature(Buffer.from(rk.pubKey), msg, rsig)).toBe(true);
    const tampered = Buffer.from(rsig); tampered[10] ^= 4;
    expect(curve.verifySignature(Buffer.from(rk.pubKey), msg, tampered)).toBe(false);
  }
});

test('malformed input', () => {
  const kp = curve.generateKeyPair();
  expect(() => curve.verifySignature(kp.pubKey, Buffer.alloc(1), Buffer.alloc(10))).toThrow(/signature/);
  expect(() => curve.calculateAgreement(Buffer.alloc(31), kp.privKey)).toThrow(/public key/);
  expect(curve.verifySignature(kp.pubKey, Buffer.alloc(1), Buffer.alloc(64))).toBe(false);
});
