/**
 * STUN framing for WhatsApp call relays: RFC 5389 TLVs with WhatsApp's
 * MESSAGE-INTEGRITY (HMAC-SHA1) and FINGERPRINT (CRC-32), the Allocate request
 * a Web client sends, the consent ping, and response parsers.
 *
 * Ported from meowcaller (MIT, Rajeh Taher), stun/stun.go, and checked
 * against its vectors.
 */
import { createHmac } from 'node:crypto';

const MAGIC = 0x2112a442;
const FINGERPRINT_XOR = 0x5354554e;
const XOR_PORT = 0x2112;
const XOR_ADDR = [0x21, 0x12, 0xa4, 0x42] as const;

export const STUN_ATTR = {
  messageIntegrity: 0x0008,
  errorCode: 0x0009,
  wasmRelayEndpoint: 0x0016,
  relayToken: 0x4000,
  receiverSubscriptions: 0x4021,
  streamDescriptors: 0x4024,
  senderSubscriptionsV2: 0x4025,
  fingerprint: 0x8028,
  participantCount: 0x805a
} as const;

export const STUN_MSG = {
  bindingRequest: 0x0001,
  allocateRequest: 0x0003,
  bindingSuccess: 0x0101,
  allocateSuccess: 0x0103,
  allocateError: 0x0113,
  whatsappPing: 0x0801,
  whatsappPong: 0x0802
} as const;

const pad4 = (n: number) => (4 - (n % 4)) % 4;

/** One TLV (type, length, value, padding to 4 bytes). */
export function stunAttr(type: number, value: Uint8Array): Buffer {
  const out = Buffer.alloc(4 + value.length + pad4(value.length));
  out.writeUInt16BE(type, 0);
  out.writeUInt16BE(value.length, 2);
  out.set(value, 4);
  return out;
}

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();

/** CRC-32 (IEEE, reflected). */
export function crc32(data: Uint8Array): number {
  let c = 0xffffffff;
  for (let i = 0; i < data.length; i++) c = CRC_TABLE[(c ^ data[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function header(type: number, length: number, tx: Uint8Array): Buffer {
  const h = Buffer.alloc(20);
  h.writeUInt16BE(type, 0);
  h.writeUInt16BE(length, 2);
  h.writeUInt32BE(MAGIC, 4);
  h.set(tx.subarray(0, 12), 8);
  return h;
}

/**
 * A STUN request: header and attributes, then MESSAGE-INTEGRITY when
 * `integrityKey` is given and FINGERPRINT when asked for.
 */
export function encodeStunRequest(type: number, tx: Uint8Array, attrs: Uint8Array, integrityKey: Uint8Array | null, fingerprint = false): Buffer {
  if (tx.length !== 12) throw new RangeError('stun: transaction id must be 12 bytes');
  let body = Buffer.from(attrs);
  if (integrityKey) {
    const mac = createHmac('sha1', integrityKey).update(header(type, body.length + 24, tx)).update(body).digest();
    body = Buffer.concat([body, stunAttr(STUN_ATTR.messageIntegrity, mac)]);
  }
  if (fingerprint) {
    const fp = Buffer.alloc(4);
    fp.writeUInt32BE((crc32(Buffer.concat([header(type, body.length + 8, tx), body])) ^ FINGERPRINT_XOR) >>> 0);
    body = Buffer.concat([body, stunAttr(STUN_ATTR.fingerprint, fp)]);
  }
  return Buffer.concat([header(type, body.length, tx), body]);
}

/** Native sender subscription: count (1) + SSRC (big-endian). */
export function nativeSenderSubscription(ssrc: number): Buffer {
  const b = Buffer.alloc(5);
  b[0] = 1;
  b.writeUInt32BE(ssrc >>> 0, 1);
  return b;
}

/** IPv4:port XOR-encoded into 6 bytes; null when `ipv4` is not 4 dotted octets. */
export function encodeXorRelayEndpoint(ipv4: string, port: number): Buffer | null {
  const octets = ipv4.split('.').map((p) => (/^\d{1,3}$/.test(p) ? Number(p) : NaN)).filter((n) => n >= 0 && n <= 255);
  if (octets.length !== 4) return null;
  const b = Buffer.alloc(6);
  b.writeUInt16BE((port ^ XOR_PORT) & 0xffff, 0);
  for (let i = 0; i < 4; i++) b[2 + i] = octets[i] ^ XOR_ADDR[i];
  return b;
}

// ---- minimal protobuf writer (stream descriptors) --------------------------------

function varint(n: number | bigint): number[] {
  let v = BigInt(n);
  const out: number[] = [];
  while (v >= 0x80n) { out.push(Number(v & 0x7fn) | 0x80); v >>= 7n; }
  out.push(Number(v));
  return out;
}
const pbTag = (field: number, wire: number) => varint((field << 3) | wire);
const pbLenDelim = (field: number, b: number[] | Uint8Array) => [...pbTag(field, 2), ...varint(b.length), ...b];

/** Static stream-descriptor blob a Web client sends (shape reference). */
export const WEB_STREAM_DESCRIPTORS_TEMPLATE = Buffer.from(
  '0a0618cabc85ae040a08100118a5acafae0a0a08100218d6a4e6f90f0a08080118f7dd9eb60a0a0a0801100118abccb1f30d0a0a0801100218dadaef8a050a08080218c5e9ec8e0b0a0a0802100118fdc2b1b60f0a0a0802100218b097f7b209',
  'hex'
);

/** (participant, layer) of each of the nine relay streams. */
const STREAM_PLAN: ReadonlyArray<readonly [number, number]> = [[0, 0], [0, 1], [0, 2], [1, 0], [1, 1], [1, 2], [2, 0], [2, 1], [2, 2]];

/** Attribute 0x4024 for the nine relay-stream SSRCs (zero SSRCs are skipped). */
export function webStreamDescriptors(ssrcs: readonly number[]): Buffer {
  const out: number[] = [];
  ssrcs.slice(0, 9).forEach((ssrc, i) => {
    if (!ssrc) return;
    const [participant, layer] = STREAM_PLAN[i];
    const inner: number[] = [];
    if (participant) inner.push(...pbTag(1, 0), ...varint(participant));
    if (layer) inner.push(...pbTag(2, 0), ...varint(layer));
    inner.push(...pbTag(3, 0), ...varint(ssrc >>> 0));
    out.push(...pbLenDelim(1, inner));
  });
  return Buffer.from(out);
}

/**
 * The Allocate a Web client sends on the relay DataChannel: relay token,
 * stream descriptors, relay endpoint, MESSAGE-INTEGRITY, no FINGERPRINT.
 * Pass the call's derived `ssrcs` (see `deriveRelayStreamSsrcs`); without
 * them the static template is used.
 */
export function buildWebAllocateRequest(tx: Uint8Array, relayToken: Uint8Array, endpointXor: Uint8Array, integrityKey: Uint8Array, ssrcs?: readonly number[]): Buffer {
  const endpoint = Buffer.alloc(8);
  endpoint.writeUInt16BE(1, 0);
  endpoint.set(endpointXor.subarray(0, 6), 2);
  const attrs = Buffer.concat([
    stunAttr(STUN_ATTR.relayToken, relayToken),
    stunAttr(STUN_ATTR.streamDescriptors, ssrcs ? webStreamDescriptors(ssrcs) : WEB_STREAM_DESCRIPTORS_TEMPLATE),
    stunAttr(STUN_ATTR.wasmRelayEndpoint, endpoint)
  ]);
  return encodeStunRequest(STUN_MSG.allocateRequest, tx, attrs, integrityKey, false);
}

/** WhatsApp consent ping (type 0x0801, empty body). */
export function buildWhatsappPing(tx: Uint8Array): Buffer {
  return header(STUN_MSG.whatsappPing, 0, tx);
}

/** Answer to a relay's Binding Request (ICE consent); null for any other packet. */
export function buildBindingSuccess(request: Uint8Array, integrityKey: Uint8Array): Buffer | null {
  if (!isStunPacket(request) || stunMessageType(request) !== STUN_MSG.bindingRequest) return null;
  const tx = stunTransactionId(request);
  return tx && encodeStunRequest(STUN_MSG.bindingSuccess, tx, Buffer.alloc(0), integrityKey, true);
}

export function isStunPacket(data: Uint8Array): boolean { return data.length >= 2 && (data[0] & 0xc0) === 0; }

export function stunMessageType(data: Uint8Array): number {
  return data.length < 2 ? -1 : ((data[0] & 0x3f) << 8) | data[1];
}

export function stunTransactionId(data: Uint8Array): Buffer | null {
  return data.length < 20 ? null : Buffer.from(data.subarray(8, 20));
}

export function isAllocateOrBindingSuccess(data: Uint8Array): boolean {
  if (!isStunPacket(data) || data.length < 20) return false;
  const t = stunMessageType(data);
  return t === STUN_MSG.allocateSuccess || t === STUN_MSG.bindingSuccess;
}

export function isAllocateError(data: Uint8Array): boolean {
  return isStunPacket(data) && stunMessageType(data) === STUN_MSG.allocateError;
}

/** A pong; with `tx` it must also carry that transaction id. */
export function isWhatsappPong(data: Uint8Array, tx?: Uint8Array): boolean {
  if (!isStunPacket(data) || stunMessageType(data) !== STUN_MSG.whatsappPong) return false;
  if (!tx || !tx.length) return true;
  const got = stunTransactionId(data);
  return !!got && Buffer.compare(got, Buffer.from(tx)) === 0;
}

export interface StunAttribute { type: number; value: Buffer }

/** Attributes after the 20-byte header (stops at a truncated one). */
export function parseStunAttributes(data: Uint8Array): StunAttribute[] {
  if (!isStunPacket(data) || data.length < 20) return [];
  const out: StunAttribute[] = [];
  let off = 20;
  while (off + 4 <= data.length) {
    const type = (data[off] << 8) | data[off + 1];
    const len = (data[off + 2] << 8) | data[off + 3];
    off += 4;
    if (off + len > data.length) break;
    out.push({ type, value: Buffer.from(data.subarray(off, off + len)) });
    off += len + pad4(len);
  }
  return out;
}

/** Error code (class * 100 + number) of an error response, or -1. */
export function parseStunErrorCode(data: Uint8Array): number {
  if (data.length < 20) return -1;
  const t = stunMessageType(data);
  if (t !== STUN_MSG.allocateError && t !== 0x0111) return -1;
  const end = Math.min(20 + ((data[2] << 8) | data[3]), data.length);
  let off = 20;
  while (off + 4 <= end) {
    const type = (data[off] << 8) | data[off + 1];
    const len = (data[off + 2] << 8) | data[off + 3];
    if (type === STUN_ATTR.errorCode && len >= 4 && off + 8 <= data.length) return data[off + 6] * 100 + data[off + 7];
    off += 4 + len + pad4(len);
  }
  return -1;
}
