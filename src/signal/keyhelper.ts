import { randomBytes } from 'node:crypto';
import { calculateSignature, generateKeyPair, type KeyPair } from './curve.js';

export const generateIdentityKeyPair = generateKeyPair;

/** 14-bit registration id, as every Signal client uses. */
export function generateRegistrationId(): number {
  return randomBytes(2).readUInt16LE(0) & 0x3fff;
}

export interface SignedPreKey {
  keyId: number;
  keyPair: KeyPair;
  signature: Buffer;
}

export function generateSignedPreKey(identityKeyPair: KeyPair, signedKeyId: number): SignedPreKey {
  if (identityKeyPair?.privKey?.length !== 32 || identityKeyPair?.pubKey?.length !== 33) {
    throw new TypeError('Invalid argument for identityKeyPair');
  }
  if (!Number.isInteger(signedKeyId) || signedKeyId < 0) throw new TypeError(`Invalid argument for signedKeyId: ${signedKeyId}`);
  const keyPair = generateKeyPair();
  return { keyId: signedKeyId, keyPair, signature: calculateSignature(identityKeyPair.privKey, keyPair.pubKey) };
}

export function generatePreKey(keyId: number): { keyId: number; keyPair: KeyPair } {
  if (!Number.isInteger(keyId) || keyId < 0) throw new TypeError(`Invalid argument for keyId: ${keyId}`);
  return { keyId, keyPair: generateKeyPair() };
}
