/**
 * Call media encryption.
 *
 *  - E2E SRTP: the 1:1 media key schedule. Both directions derive from the
 *    32-byte call key, with the sender's participant id as HKDF info.
 *  - WARP MI tag: the short HMAC-SHA1 tag WhatsApp appends to protected RTP
 *    (covers the packet and its rollover counter).
 *  - Hop-by-hop SRTP: the relay leg (libsrtp AES-ICM).
 *  - ROC trackers: RFC 3711 rollover counters for send and receive.
 *
 * Ported from meowcaller (MIT, Rajeh Taher), srtp/e2e.go, srtp/warp.go and
 * srtp/hbh.go, and checked against its known-answer vectors.
 */
import { createCipheriv, createHmac, hkdfSync, timingSafeEqual } from 'node:crypto';

export interface SrtpKeys {
  /** AES-128 key */
  cipherKey: Buffer;
  /** 14-byte salt */
  salt: Buffer;
  /** HMAC-SHA1 key (20 bytes) */
  authKey: Buffer;
}

export const WARP_MI_TAG_LEN = 4;
export const WARP_PIGGYBACK_START_PACKET = 2;
export const WARP_AUDIO_PIGGYBACK_WORD = 0x30010000;
export const SRTCP_AUTH_TAG_LEN = 10;
export const SRTCP_TRAILER_LEN = 4 + SRTCP_AUTH_TAG_LEN;
const RTCP_HEADER_LEN = 8;
const ZERO32 = Buffer.alloc(32);

/** HKDF-SHA256 (RFC 5869). */
export function hkdfSha256(salt: Uint8Array, ikm: Uint8Array, info: Uint8Array | string, length: number): Buffer {
  const infoBuf = typeof info === 'string' ? Buffer.from(info, 'utf8') : info;
  return Buffer.from(hkdfSync('sha256', ikm, salt, infoBuf, length));
}

/** AES-128 in CTR mode (128-bit big-endian counter): symmetric. */
function aesCtr(key: Uint8Array, iv: Uint8Array, data: Uint8Array): Buffer {
  const c = createCipheriv('aes-128-ctr', key, iv);
  return Buffer.concat([c.update(data), c.final()]);
}

/** libsrtp AES-CM PRF: IV = salt with `label` XORed into byte 7. */
function aesCmKdf(masterKey: Uint8Array, masterSalt: Uint8Array, label: number, length: number): Buffer {
  const iv = Buffer.alloc(16);
  iv.set(masterSalt.subarray(0, 14));
  iv[7] ^= label;
  return aesCtr(masterKey, iv, Buffer.alloc(length));
}

function sessionKeysFromMaster(master: Buffer, cipherLabel: number, authLabel: number, saltLabel: number): SrtpKeys {
  const masterKey = master.subarray(0, 16);
  const masterSalt = master.subarray(16, 30);
  return {
    cipherKey: aesCmKdf(masterKey, masterSalt, cipherLabel, 16),
    authKey: aesCmKdf(masterKey, masterSalt, authLabel, 20),
    salt: aesCmKdf(masterKey, masterSalt, saltLabel, 14)
  };
}

function master46(root: Uint8Array, participantId: string): Buffer {
  if (root.length < 32) throw new RangeError('srtp: key material shorter than 32 bytes');
  return hkdfSha256(ZERO32, root.subarray(0, 32), participantId, 46);
}

/**
 * E2E SRTP keys of one participant: HKDF(zero salt, callKey[0:32], id) gives
 * a 46-byte master, expanded with the AES-CM PRF (labels 0/1/2). Pass the
 * formatted participant id (see `formatParticipantId`). Works the same for a
 * keygen-v2 `<raw_e2e>` root.
 */
export function deriveE2eKeys(callKey: Uint8Array, participantId: string): SrtpKeys {
  return sessionKeysFromMaster(master46(callKey, participantId), 0x00, 0x01, 0x02);
}

/** SRTCP keys of one participant (RFC 3711 labels 3/4/5). */
export function deriveE2eSrtcpKeys(callKey: Uint8Array, participantId: string): SrtpKeys {
  return sessionKeysFromMaster(master46(callKey, participantId), 0x03, 0x04, 0x05);
}

/**
 * E2E RTP IV: salt right-aligned into 16 bytes, SSRC XORed into bytes 4-7 and
 * the 48-bit packet index (roc << 16 | seq) into bytes 8-13.
 */
export function buildE2eRtpIv(salt: Uint8Array, ssrc: number, roc: number, seq: number): Buffer {
  const iv = Buffer.alloc(16);
  iv.set(salt, 14 - salt.length);
  iv[4] ^= (ssrc >>> 24) & 0xff;
  iv[5] ^= (ssrc >>> 16) & 0xff;
  iv[6] ^= (ssrc >>> 8) & 0xff;
  iv[7] ^= ssrc & 0xff;
  const index = (roc >>> 0) * 0x10000 + (seq & 0xffff);
  const hi16 = Math.floor(index / 0x100000000) & 0xffff;
  const lo32 = index >>> 0;
  iv[8] ^= hi16 >>> 8;
  iv[9] ^= hi16 & 0xff;
  iv[10] ^= lo32 >>> 24;
  iv[11] ^= (lo32 >>> 16) & 0xff;
  iv[12] ^= (lo32 >>> 8) & 0xff;
  iv[13] ^= lo32 & 0xff;
  return iv;
}

/** Encrypts or decrypts an RTP payload (AES-128-CTR, symmetric). */
export function cryptPayload(keys: SrtpKeys, ssrc: number, seq: number, roc: number, payload: Uint8Array): Buffer {
  return aesCtr(keys.cipherKey, buildE2eRtpIv(keys.salt, ssrc, roc, seq), payload);
}

/** Encrypts and authenticates one RTCP packet (E2E SRTCP). */
export function protectSrtcp(keys: SrtpKeys, senderSsrc: number, index: number, rtcp: Uint8Array): Buffer {
  const split = Math.min(rtcp.length, RTCP_HEADER_LEN);
  const body = cryptPayload(keys, senderSsrc, index & 0xffff, index >>> 16, rtcp.subarray(split));
  const word = Buffer.alloc(4);
  word.writeUInt32BE((0x80000000 | index) >>> 0);
  const out = Buffer.concat([rtcp.subarray(0, split), body, word]);
  const tag = createHmac('sha1', keys.authKey).update(out).digest().subarray(0, SRTCP_AUTH_TAG_LEN);
  return Buffer.concat([out, tag]);
}

/** Authenticates and decrypts one SRTCP packet; null when it does not verify. */
export function unprotectSrtcp(keys: SrtpKeys, senderSsrc: number, packet: Uint8Array): { rtcp: Buffer; index: number } | null {
  if (packet.length < RTCP_HEADER_LEN + SRTCP_TRAILER_LEN) return null;
  const tagStart = packet.length - SRTCP_AUTH_TAG_LEN;
  const expected = createHmac('sha1', keys.authKey).update(packet.subarray(0, tagStart)).digest().subarray(0, SRTCP_AUTH_TAG_LEN);
  if (!timingSafeEqual(expected, packet.subarray(tagStart))) return null;
  const indexStart = tagStart - 4;
  const index = Buffer.from(packet.buffer, packet.byteOffset + indexStart, 4).readUInt32BE() & 0x7fffffff;
  const body = cryptPayload(keys, senderSsrc, index & 0xffff, index >>> 16, packet.subarray(RTCP_HEADER_LEN, indexStart));
  return { rtcp: Buffer.concat([packet.subarray(0, RTCP_HEADER_LEN), body]), index };
}

// ---- WARP message-integrity tag --------------------------------------------

/** First `tagLen` bytes of HMAC-SHA1(authKey, packet || roc_be32). */
export function computeWarpMiTag(authKey: Uint8Array, packet: Uint8Array, roc: number, tagLen = WARP_MI_TAG_LEN): Buffer {
  const rocBe = Buffer.alloc(4);
  rocBe.writeUInt32BE(roc >>> 0);
  return createHmac('sha1', authKey).update(packet).update(rocBe).digest().subarray(0, tagLen);
}

export function appendWarpMiTag(authKey: Uint8Array, packet: Uint8Array, roc: number, tagLen = WARP_MI_TAG_LEN): Buffer {
  return Buffer.concat([packet, computeWarpMiTag(authKey, packet, roc, tagLen)]);
}

/** Constant-time check of a WARP tag (rejects empty, truncated or oversized tags). */
export function verifyWarpMiTag(authKey: Uint8Array, packet: Uint8Array, roc: number, tag: Uint8Array, tagLen = WARP_MI_TAG_LEN): boolean {
  if (tagLen <= 0 || tagLen > 20 || tag.length !== tagLen) return false;
  return timingSafeEqual(computeWarpMiTag(authKey, packet, roc, tagLen), tag);
}

/** The audio piggyback extension word for a packet, or null (first packets / disabled). */
export function audioPiggybackExtension(packetIndex: number, enabled: boolean, startPacket = WARP_PIGGYBACK_START_PACKET): number | null {
  return enabled && packetIndex >= startPacket ? WARP_AUDIO_PIGGYBACK_WORD : null;
}

// ---- rollover counters -------------------------------------------------------

/** Send side: bumps the ROC when the 16-bit sequence wraps. */
export class RocTracker {
  private roc = 0;
  private lastSeq = 0;
  private started = false;

  advance(seq: number): number {
    if (!this.started) {
      this.lastSeq = seq;
      this.started = true;
      return this.roc;
    }
    if (seq - this.lastSeq < -32768) this.roc = (this.roc + 1) >>> 0;
    this.lastSeq = seq;
    return this.roc;
  }
}

/**
 * Receive side (RFC 3711 guess-index). Estimate first, authenticate, then
 * commit: an unauthenticated packet must never move the counter.
 */
export class RecvRocTracker {
  private roc = 0;
  private sL = 0;
  private started = false;

  estimate(seq: number): number {
    if (!this.started) return this.roc;
    if (this.sL < 0x8000) return seq - this.sL > 0x8000 ? (this.roc - 1) >>> 0 : this.roc;
    return this.sL - seq > 0x8000 ? (this.roc + 1) >>> 0 : this.roc;
  }

  commit(roc: number, seq: number): void {
    if (!this.started) {
      this.sL = seq;
      this.started = true;
      return;
    }
    if (roc === this.roc) {
      if (seq > this.sL) this.sL = seq;
    } else if (roc === ((this.roc + 1) >>> 0)) {
      this.roc = roc;
      this.sL = seq;
    }
  }

  guess(seq: number): number {
    const roc = this.estimate(seq);
    this.commit(roc, seq);
    return roc;
  }
}

// ---- hop-by-hop SRTP (relay leg) --------------------------------------------

export interface SrtpKeying {
  masterKey: Buffer;
  masterSalt: Buffer;
}

export interface LibsrtpSessionKeys {
  sessionKey: Buffer;
  sessionSalt: Buffer;
  authKey: Buffer;
}

function hbhKey(hbh: Uint8Array, saltLabel: string, keyLabel: string): Buffer {
  if (hbh.length !== 30) throw new RangeError('srtp: hbh key must be exactly 30 bytes');
  const srtcpSalt = hkdfSha256(ZERO32, hbh.subarray(16, 30), saltLabel, 32);
  return hkdfSha256(srtcpSalt, hbh.subarray(0, 16), keyLabel, 30);
}

const splitKeying = (k: Buffer): SrtpKeying => ({ masterKey: k.subarray(0, 16), masterSalt: k.subarray(16, 30) });

/** 30-byte uplink key from the relay's 30-byte hbh key. */
export function deriveHbhUplinkKey(hbh: Uint8Array): Buffer { return hbhKey(hbh, 'uplink hbh srtcp salt', 'uplink hbh srtcp key'); }
/** 30-byte downlink key from the relay's 30-byte hbh key. */
export function deriveHbhDownlinkKey(hbh: Uint8Array): Buffer { return hbhKey(hbh, 'downlink hbh srtcp salt', 'downlink hbh srtcp key'); }
export function hbhUplinkKeying(hbh: Uint8Array): SrtpKeying { return splitKeying(deriveHbhUplinkKey(hbh)); }
export function hbhDownlinkKeying(hbh: Uint8Array): SrtpKeying { return splitKeying(deriveHbhDownlinkKey(hbh)); }

/**
 * libsrtp AES-ICM: counter = (salt padded to 16) XOR iv; the counter only
 * increments its last two bytes (byte 15, carry into 14, no further carry).
 * That differs from a 128-bit CTR and is load-bearing.
 */
function aesIcm(key: Uint8Array, salt: Uint8Array, iv: Uint8Array, data: Uint8Array): Buffer {
  const blocks = Math.ceil(data.length / 16);
  if (!blocks) return Buffer.alloc(0);
  const counters = Buffer.alloc(blocks * 16);
  const counter = Buffer.alloc(16);
  counter.set(salt.subarray(0, 14));
  for (let i = 0; i < 16; i++) counter[i] ^= iv[i];
  for (let b = 0; b < blocks; b++) {
    counter.copy(counters, b * 16);
    counter[15] = (counter[15] + 1) & 0xff;
    if (counter[15] === 0) counter[14] = (counter[14] + 1) & 0xff;
  }
  const ecb = createCipheriv('aes-128-ecb', key, null);
  ecb.setAutoPadding(false);
  const ks = Buffer.concat([ecb.update(counters), ecb.final()]);
  const out = Buffer.allocUnsafe(data.length);
  for (let i = 0; i < data.length; i++) out[i] = data[i] ^ ks[i];
  return out;
}

function kdfBytes(k: SrtpKeying, label: number, length: number): Buffer {
  const iv = Buffer.alloc(16);
  iv[7] = label;
  return aesIcm(k.masterKey, k.masterSalt, iv, Buffer.alloc(length));
}

/** libsrtp session-key expansion (AES_CM_128_HMAC_SHA1_80). */
export function expandLibsrtpSessionKeys(k: SrtpKeying): LibsrtpSessionKeys {
  return { sessionKey: kdfBytes(k, 0x00, 16), sessionSalt: kdfBytes(k, 0x02, 14), authKey: kdfBytes(k, 0x01, 20) };
}

/** RTP AES-ICM nonce: SSRC at bytes 4-7, packetIndex << 16 at bytes 8-15 (big-endian). */
export function buildRtpIcmNonce(ssrc: number, packetIndex: bigint | number): Buffer {
  const iv = Buffer.alloc(16);
  iv.writeUInt32BE(ssrc >>> 0, 4);
  iv.writeBigUInt64BE((BigInt(packetIndex) << 16n) & 0xffffffffffffffffn, 8);
  return iv;
}

/** Encrypts or decrypts an RTP payload on the relay leg (symmetric). */
export function cryptHbhRtpPayload(session: LibsrtpSessionKeys, ssrc: number, packetIndex: bigint | number, payload: Uint8Array): Buffer {
  return aesIcm(session.sessionKey, session.sessionSalt, buildRtpIcmNonce(ssrc, packetIndex), payload);
}
