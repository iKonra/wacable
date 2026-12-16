/** Symmetric primitives of the Signal protocol, all on node:crypto. */

import { createCipheriv, createDecipheriv, createHash, createHmac, hkdfSync, timingSafeEqual } from 'node:crypto';

/** AES-256-CBC with PKCS#7 padding. */
export function encrypt(key: Uint8Array, data: Uint8Array, iv: Uint8Array): Buffer {
  const cipher = createCipheriv('aes-256-cbc', key, iv);
  return Buffer.concat([cipher.update(data), cipher.final()]);
}

export function decrypt(key: Uint8Array, data: Uint8Array, iv: Uint8Array): Buffer {
  const decipher = createDecipheriv('aes-256-cbc', key, iv);
  return Buffer.concat([decipher.update(data), decipher.final()]);
}

/** HMAC-SHA256. */
export function calculateMAC(key: Uint8Array, data: Uint8Array): Buffer {
  return createHmac('sha256', key).update(data).digest();
}

/** SHA-512. */
export function hash(data: Uint8Array): Buffer {
  return createHash('sha512').update(data).digest();
}

/**
 * HKDF-SHA256 split into `chunks` (1–3) 32-byte secrets. Signal always uses a
 * 32-byte salt.
 */
export function deriveSecrets(input: Uint8Array, salt: Uint8Array, info: Uint8Array, chunks = 3): Buffer[] {
  if (salt.length !== 32) throw new Error('Got salt of incorrect length');
  if (!(chunks >= 1 && chunks <= 3)) throw new Error('chunks must be 1, 2 or 3');
  const okm = Buffer.from(hkdfSync('sha256', input, salt, info, 32 * chunks));
  const out: Buffer[] = [];
  for (let i = 0; i < chunks; i++) out.push(okm.subarray(i * 32, (i + 1) * 32));
  return out;
}

/** Constant-time check of a (truncated) HMAC-SHA256. Throws on mismatch. */
export function verifyMAC(data: Uint8Array, key: Uint8Array, mac: Uint8Array, length: number): void {
  const calculated = calculateMAC(key, data).subarray(0, length);
  if (mac.length !== length || calculated.length !== length) throw new Error('Bad MAC length');
  if (!timingSafeEqual(mac, calculated)) throw new Error('Bad MAC');
}
