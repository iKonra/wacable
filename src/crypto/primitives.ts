/**
 * Small crypto primitives of the WhatsApp protocol, on `node:crypto` only.
 */
import { createHash, hkdfSync } from 'node:crypto';

export interface HkdfInfo {
  salt?: Uint8Array | null;
  info?: string | Uint8Array | null;
}

/** HKDF-SHA256 (RFC 5869). An absent salt means HashLen zero bytes. */
export function hkdf(buffer: Uint8Array, expandedLength: number, { salt, info }: HkdfInfo = {}): Buffer {
  const out = hkdfSync('sha256', buffer, salt || Buffer.alloc(0), info == null ? Buffer.alloc(0) : typeof info === 'string' ? Buffer.from(info, 'utf8') : info, expandedLength);
  return Buffer.from(out);
}

export function md5(buffer: Uint8Array): Buffer {
  return createHash('md5').update(buffer).digest();
}

export interface AppStateKeys {
  indexKey: Buffer;
  valueEncryptionKey: Buffer;
  valueMacKey: Buffer;
  snapshotMacKey: Buffer;
  patchMacKey: Buffer;
}

/** The five app-state (syncd) keys derived from one app-state sync key. */
export function expandAppStateKeys(keyData: Uint8Array): AppStateKeys {
  const expanded = hkdf(keyData, 160, { info: 'WhatsApp Mutation Keys' });
  return {
    indexKey: expanded.subarray(0, 32),
    valueEncryptionKey: expanded.subarray(32, 64),
    valueMacKey: expanded.subarray(64, 96),
    snapshotMacKey: expanded.subarray(96, 128),
    patchMacKey: expanded.subarray(128, 160)
  };
}

/**
 * LT-hash: a summation hash over a set. Adding and removing items in any order
 * gives the same result, so app-state patches can be verified incrementally.
 * Each item is expanded to 128 bytes with HKDF and added/subtracted as 64
 * little-endian uint16 lanes, wrapping on overflow.
 */
export class LTHashAntiTampering {
  readonly info: string;
  readonly size: number;

  constructor(info = 'WhatsApp Patch Integrity', size = 128) {
    this.info = info;
    this.size = size;
  }

  subtractThenAdd(base: Uint8Array, subtract: Uint8Array[], add: Uint8Array[]): Uint8Array {
    const out = Buffer.from(base); // copy, never mutate the caller's hash
    for (const item of subtract) this._apply(out, item, -1);
    for (const item of add) this._apply(out, item, 1);
    return new Uint8Array(out.buffer, out.byteOffset, out.byteLength);
  }

  add(base: Uint8Array, items: Uint8Array[]): Uint8Array { return this.subtractThenAdd(base, [], items); }
  subtract(base: Uint8Array, items: Uint8Array[]): Uint8Array { return this.subtractThenAdd(base, items, []); }

  private _apply(acc: Buffer, item: Uint8Array, sign: 1 | -1): void {
    const expanded = hkdf(item, this.size, { info: this.info });
    for (let i = 0; i < acc.length; i += 2) {
      acc.writeUInt16LE((acc.readUInt16LE(i) + sign * expanded.readUInt16LE(i)) & 0xffff, i);
    }
  }
}
