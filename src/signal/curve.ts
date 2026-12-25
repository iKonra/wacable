/**
 * Curve25519 for the Signal protocol: X25519 key agreement and XEdDSA
 * signatures (https://signal.org/docs/specifications/xeddsa/).
 *
 * - Key generation and agreement use node:crypto (native, constant time).
 * - Verification converts the Montgomery key to its Edwards form and uses
 *   node:crypto's Ed25519 verifier (native, fast: it runs for every group
 *   message).
 * - Signing needs a scalar multiplication with our own scalar, which
 *   node:crypto does not expose, so it uses @noble/curves (MIT, audited).
 *   Signing is rare: signed pre-keys and device pairing.
 *
 * Public keys travel in Signal's serialized form: 33 bytes, a 0x05 type byte
 * followed by the 32-byte Montgomery u coordinate. 32-byte keys are accepted.
 */

import {
  createHash,
  createPrivateKey,
  createPublicKey,
  diffieHellman,
  generateKeyPairSync,
  randomBytes,
  verify as nodeVerify,
  type KeyObject,
} from 'node:crypto';
import { ed25519 } from '@noble/curves/ed25519.js';

export const KEY_TYPE = 0x05;

export interface KeyPair {
  /** 33 bytes: 0x05 followed by the X25519 public key. */
  pubKey: Buffer;
  /** 32 bytes: X25519 private key. */
  privKey: Buffer;
}

const X25519_PKCS8_PREFIX = Buffer.from('302e020100300506032b656e04220420', 'hex');
const X25519_SPKI_PREFIX = Buffer.from('302a300506032b656e032100', 'hex');
const ED25519_SPKI_PREFIX = Buffer.from('302a300506032b6570032100', 'hex');

const P = 2n ** 255n - 19n;
const Q = ed25519.Point.Fn.ORDER;

function toBuffer(value: Uint8Array): Buffer {
  return Buffer.isBuffer(value) ? value : Buffer.from(value.buffer, value.byteOffset, value.byteLength);
}

/** Serialized (33-byte) form of a 32- or 33-byte public key. */
export function serializePublicKey(pubKey: Uint8Array): Buffer {
  if (pubKey.length === 33 && pubKey[0] === KEY_TYPE) return toBuffer(pubKey);
  if (pubKey.length === 32) return Buffer.concat([Buffer.of(KEY_TYPE), pubKey]);
  throw new Error('Invalid public key');
}

/** The raw 32-byte u coordinate of a 32- or 33-byte public key. */
export function rawPublicKey(pubKey: Uint8Array): Buffer {
  if (!(pubKey instanceof Uint8Array)) throw new Error('Invalid public key type');
  if (pubKey.length === 33 && pubKey[0] === KEY_TYPE) return toBuffer(pubKey).subarray(1);
  if (pubKey.length === 32) return toBuffer(pubKey);
  throw new Error('Invalid public key');
}

function assertPrivateKey(privKey: Uint8Array): void {
  if (!(privKey instanceof Uint8Array)) throw new Error('Invalid private key type');
  if (privKey.length !== 32) throw new Error(`Incorrect private key length: ${privKey.length}`);
}

function privateKeyObject(privKey: Uint8Array): KeyObject {
  return createPrivateKey({ key: Buffer.concat([X25519_PKCS8_PREFIX, privKey]), format: 'der', type: 'pkcs8' });
}

export function generateKeyPair(): KeyPair {
  const { publicKey, privateKey } = generateKeyPairSync('x25519');
  const pub = publicKey.export({ format: 'der', type: 'spki' }).subarray(X25519_SPKI_PREFIX.length);
  const priv = privateKey.export({ format: 'der', type: 'pkcs8' }).subarray(X25519_PKCS8_PREFIX.length);
  return { pubKey: serializePublicKey(Buffer.from(pub)), privKey: Buffer.from(priv) };
}

/** Serialized public key for an X25519 private key. */
export function getPublicFromPrivateKey(privKey: Uint8Array): Buffer {
  assertPrivateKey(privKey);
  const spki = createPublicKey(privateKeyObject(privKey)).export({ format: 'der', type: 'spki' });
  return serializePublicKey(Buffer.from(spki.subarray(X25519_SPKI_PREFIX.length)));
}

/** X25519 shared secret (32 bytes). */
export function calculateAgreement(pubKey: Uint8Array, privKey: Uint8Array): Buffer {
  const raw = rawPublicKey(pubKey);
  assertPrivateKey(privKey);
  const publicKey = createPublicKey({ key: Buffer.concat([X25519_SPKI_PREFIX, raw]), format: 'der', type: 'spki' });
  return diffieHellman({ privateKey: privateKeyObject(privKey), publicKey });
}

// ---- XEdDSA ------------------------------------------------------------

function bytesToNumberLE(bytes: Uint8Array): bigint {
  let n = 0n;
  for (let i = bytes.length - 1; i >= 0; i--) n = (n << 8n) | BigInt(bytes[i]!);
  return n;
}

function numberToBytesLE(n: bigint, length = 32): Buffer {
  const out = Buffer.alloc(length);
  for (let i = 0; i < length; i++) {
    out[i] = Number(n & 0xffn);
    n >>= 8n;
  }
  return out;
}

function mod(a: bigint, m: bigint): bigint {
  const r = a % m;
  return r >= 0n ? r : r + m;
}

function sha512(...parts: Uint8Array[]): Buffer {
  const h = createHash('sha512');
  for (const part of parts) h.update(part);
  return h.digest();
}

const HASH1_PREFIX = Buffer.concat([Buffer.of(0xfe), Buffer.alloc(31, 0xff)]);

/** The scalar and Edwards public key a private key signs with: the slow half of a signature, and a group signs every message with the same one. */
const signingKeys = new Map<string, { a: bigint; A: Buffer }>();
const SIGNING_KEYS_MAX = 64;

function signingKey(privKey: Uint8Array): { a: bigint; A: Buffer } {
  const id = toBuffer(privKey).toString('base64');
  let key = signingKeys.get(id);
  if (key) signingKeys.delete(id); // back in as the newest
  else {
    const clamped = Buffer.from(privKey);
    clamped[0]! &= 248;
    clamped[31]! &= 127;
    clamped[31]! |= 64;
    const k = mod(bytesToNumberLE(clamped), Q);
    const A = Buffer.from(ed25519.Point.BASE.multiply(k).toBytes());
    // XEdDSA: the public Edwards key always has sign bit 0, so negate the
    // scalar when the computed point has it set.
    key = { a: A[31]! & 0x80 ? mod(-k, Q) : k, A };
    A[31]! &= 0x7f;
  }
  signingKeys.set(id, key);
  if (signingKeys.size > SIGNING_KEYS_MAX) signingKeys.delete(signingKeys.keys().next().value!);
  return key;
}

/**
 * XEdDSA signature (64 bytes) of `message` with an X25519 private key.
 * `random` (64 bytes) is only for deterministic tests; leave it out.
 */
export function calculateSignature(privKey: Uint8Array, message: Uint8Array, random?: Uint8Array): Buffer {
  assertPrivateKey(privKey);
  if (!(message instanceof Uint8Array)) throw new Error('Invalid message');
  const { a, A } = signingKey(privKey);
  const Z = random ?? randomBytes(64);
  if (Z.length !== 64) throw new Error('XEdDSA random must be 64 bytes');
  const r = mod(bytesToNumberLE(sha512(HASH1_PREFIX, numberToBytesLE(a), message, Z)), Q);
  const R = Buffer.from(ed25519.Point.BASE.multiply(r === 0n ? 1n : r).toBytes());
  const h = mod(bytesToNumberLE(sha512(R, A, message)), Q);
  const s = mod((r === 0n ? 1n : r) + h * a, Q);
  return Buffer.concat([R, numberToBytesLE(s)]);
}

const edKeyCache = new Map<string, KeyObject | null>();
const ED_KEY_CACHE_MAX = 512;

/** Edwards public key (as a node KeyObject) for a Montgomery u and sign bit. */
function edwardsKey(u: Buffer, signBit: number): KeyObject | null {
  const cacheKey = u.toString('base64') + signBit;
  const hit = edKeyCache.get(cacheKey);
  if (hit !== undefined) {
    edKeyCache.delete(cacheKey);
    edKeyCache.set(cacheKey, hit);
    return hit;
  }
  let key: KeyObject | null = null;
  const uNum = bytesToNumberLE(u) & ((1n << 255n) - 1n);
  if (uNum < P && uNum !== P - 1n) {
    const y = mod((uNum - 1n) * ed25519.Point.Fp.inv(uNum + 1n), P);
    const A = numberToBytesLE(y);
    A[31]! |= signBit;
    try {
      key = createPublicKey({ key: Buffer.concat([ED25519_SPKI_PREFIX, A]), format: 'der', type: 'spki' });
    } catch {
      key = null;
    }
  }
  edKeyCache.set(cacheKey, key);
  if (edKeyCache.size > ED_KEY_CACHE_MAX) edKeyCache.delete(edKeyCache.keys().next().value!);
  return key;
}

/** Verifies an XEdDSA signature. Returns false for a bad signature; throws on malformed input. */
export function verifySignature(pubKey: Uint8Array, message: Uint8Array, signature: Uint8Array): boolean {
  const u = rawPublicKey(pubKey);
  if (!(message instanceof Uint8Array)) throw new Error('Invalid message');
  if (!(signature instanceof Uint8Array) || signature.length !== 64) throw new Error('Invalid signature');
  // Same convention as every libsignal: the Edwards sign bit travels in the
  // top bit of the signature (always 0 for XEdDSA signers).
  const signBit = signature[63]! & 0x80;
  const key = edwardsKey(u, signBit);
  if (!key) return false;
  const sig = Buffer.from(signature);
  sig[63]! &= 0x7f;
  try {
    return nodeVerify(null, message, key, sig);
  } catch {
    return false;
  }
}
