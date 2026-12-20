/**
 * WhatsApp RTP / RTCP framing for call audio.
 *
 *  - RTP: 16-byte speech header and 20-byte DTX header, both with the 0xdebe
 *    extension profile; payload classifiers (DTX, priming, MLow speech); the
 *    send-side sequencer.
 *  - RTCP: compact reports (PT 208/209), the Sender Report (PT 200) and the
 *    periodic 1:1 call report with its reception statistics.
 *  - SSRCs: derived from the call id and participant LID.
 *  - Relay demux: STUN vs RTP vs RTCP on the relay channel.
 *
 * Ported from meowcaller (MIT, Rajeh Taher), rtp/rtp.go, rtp/rtcp.go,
 * rtp/ssrc.go and relay/relay.go, and checked against its vectors.
 */
import { randomBytes } from 'node:crypto';
import { WARP_PIGGYBACK_START_PACKET, audioPiggybackExtension, hkdfSha256 } from './srtp';

export const RTP_PT_OPUS = 120;
export const RTP_PT_APP_DATA = 119;
export const RTP_PT_H264 = 97;
export const RTP_EXTENSION_PROFILE = 0xdebe;
export const RTP_HEADER_SIZE = 16;
export const RTP_HEADER_DTX_SIZE = 20;
export const RTP_EXTENSION_DTX_WORD = 0x30010000;

const RTP_VERSION = 2;
const SRTP_AUTH_TAG_LEN = 10;
const SRTP_AUTH_TAG_LEN_SHORT = 4;

/** Android first priming frame (18 bytes). */
export const OPUS_PRIMING_FRAME_1 = Buffer.from('1236262b4ac82b09c91f34c2d67a01731b2e', 'hex');
/** Web caller first priming frame (24 bytes). */
export const OPUS_PRIMING_FRAME_1_WEB = Buffer.from('3236262b4acb1b5fba91687eb8509358e6d0a3a9d71d818c', 'hex');
/** Second priming frame (5 bytes). */
export const OPUS_PRIMING_FRAME_2 = Buffer.from('90b81414c4', 'hex');

export interface RtpHeader {
  marker: boolean;
  payloadType: number;
  sequenceNumber: number;
  timestamp: number;
  ssrc: number;
  /** audio extension word (DTX or piggyback); null = none */
  extensionWord?: number | null;
}

/** WhatsApp audio payload types (120, and 121 on some clients). */
export function isWhatsappAudioPayloadType(pt: number): boolean { return pt === RTP_PT_OPUS || pt === 121; }

/** DTX / comfort-noise frames. */
export function isDtxPayload(p: Uint8Array): boolean {
  if (p.length === 0) return false;
  if (p.length === 1) return p[0] === 0x10 || p[0] === 0x88 || p[0] === 0x90;
  if (p.length > 15) return false;
  const b0 = p[0];
  if ((b0 & 0xf8) === 0x08 || b0 === 0x0a) return true;
  return (b0 & 0xf0) === 0x30 && p.length <= 6;
}

/** MLow speech frames (20 ms 0x48..0x4f, 60 ms 0x50..0x57). */
export function isMlowSpeechPayload(p: Uint8Array): boolean {
  if (p.length < 18) return false;
  return (p[0] & 0xf8) === 0x48 || (p[0] & 0xf8) === 0x50;
}

export function isPrimingPayload(p: Uint8Array): boolean {
  return Buffer.compare(Buffer.from(p), OPUS_PRIMING_FRAME_1) === 0 || Buffer.compare(Buffer.from(p), OPUS_PRIMING_FRAME_2) === 0;
}

/** On-wire SRTP size (header + payload + tag) of an audio frame. */
export function estimateSrtpWireBytes(payload: Uint8Array): number {
  const dtx = isDtxPayload(payload);
  const headerSize = dtx ? RTP_HEADER_DTX_SIZE : RTP_HEADER_SIZE;
  const shortTag = dtx || isPrimingPayload(payload) || payload.length <= 18;
  return headerSize + payload.length + (shortTag ? SRTP_AUTH_TAG_LEN_SHORT : SRTP_AUTH_TAG_LEN);
}

/** Full header length (12 + CSRCs + extension), or -1 when malformed. */
export function rtpHeaderLength(data: Uint8Array): number {
  if (data.length < 12 || (data[0] >> 6) !== RTP_VERSION) return -1;
  let len = 12 + (data[0] & 0x0f) * 4;
  if (data.length < len) return -1;
  if ((data[0] >> 4) & 1) {
    if (data.length < len + 4) return -1;
    len += 4 + ((data[len + 2] << 8) | data[len + 3]) * 4;
    if (data.length < len) return -1;
  }
  return len;
}

export function isRtpV2(data: Uint8Array): boolean { return data.length >= 12 && (data[0] >> 6) === RTP_VERSION; }

/** Parses the fixed header fields; null when malformed. */
export function parseRtpHeader(data: Uint8Array): RtpHeader | null {
  if (rtpHeaderLength(data) < 0) return null;
  const v = Buffer.from(data.buffer, data.byteOffset, data.length);
  return {
    marker: (data[1] & 0x80) !== 0,
    payloadType: data[1] & 0x7f,
    sequenceNumber: v.readUInt16BE(2),
    timestamp: v.readUInt32BE(4),
    ssrc: v.readUInt32BE(8),
    extensionWord: null
  };
}

/** Encodes the header with the WhatsApp extension (16 bytes, 20 with an extension word). */
export function encodeRtpHeader(h: RtpHeader): Buffer {
  const hasWord = h.extensionWord != null;
  const buf = Buffer.alloc(hasWord ? RTP_HEADER_DTX_SIZE : RTP_HEADER_SIZE);
  buf[0] = (RTP_VERSION << 6) | 0x10;
  buf[1] = (h.payloadType & 0x7f) | (h.marker ? 0x80 : 0);
  buf.writeUInt16BE(h.sequenceNumber & 0xffff, 2);
  buf.writeUInt32BE(h.timestamp >>> 0, 4);
  buf.writeUInt32BE(h.ssrc >>> 0, 8);
  buf.writeUInt16BE(RTP_EXTENSION_PROFILE, 12);
  buf.writeUInt16BE(hasWord ? 1 : 0, 14);
  if (hasWord) buf.writeUInt32BE(h.extensionWord! >>> 0, 16);
  return buf;
}

/** Send-side audio sequencer: seq starts at 1; the first speech frame sets the marker. */
export class RtpStream {
  private seq = 1;
  private timestamp = 0;
  private speechStarted = false;
  private audioIndex = 0;

  constructor(readonly ssrc: number, readonly samplesPerPacket: number, readonly warpPiggyback = false) {}

  private extensionFor(dtx: boolean): number | null {
    if (dtx) return RTP_EXTENSION_DTX_WORD;
    if (!this.warpPiggyback) return null;
    return audioPiggybackExtension(this.audioIndex++, true, WARP_PIGGYBACK_START_PACKET);
  }

  nextPacket(payload: Uint8Array, marker = false): RtpHeader {
    const dtx = isDtxPayload(payload);
    const speech = !dtx && !isPrimingPayload(payload);
    const header: RtpHeader = {
      marker: marker || (speech && !this.speechStarted),
      payloadType: RTP_PT_OPUS,
      sequenceNumber: this.seq,
      timestamp: this.timestamp,
      ssrc: this.ssrc,
      extensionWord: this.extensionFor(dtx)
    };
    if (speech) this.speechStarted = true;
    this.seq = (this.seq + 1) & 0xffff;
    this.timestamp = (this.timestamp + this.samplesPerPacket) >>> 0;
    return header;
  }

  /** A pre-speech ladder packet: advances seq and timestamp, no marker. */
  nextPreSpeechPacket(): RtpHeader {
    const header: RtpHeader = {
      marker: false,
      payloadType: RTP_PT_OPUS,
      sequenceNumber: this.seq,
      timestamp: this.timestamp,
      ssrc: this.ssrc,
      extensionWord: this.extensionFor(false)
    };
    this.seq = (this.seq + 1) & 0xffff;
    this.timestamp = (this.timestamp + this.samplesPerPacket) >>> 0;
    return header;
  }
}

// ---- RTCP ---------------------------------------------------------------------

export const RTCP_PT_SR = 200;
export const RTCP_PT_SDES = 202;
export const RTCP_PT_COMPACT = 208;
export const RTCP_PT_COMPACT_2 = 209;
const NTP_UNIX_OFFSET_SECS = 2208988800;

export interface RtcpSenderStats { packetsSent: number; octetsSent: number; rtpTimestamp: number }

export function isRtcpPacket(data: Uint8Array): boolean {
  return data.length >= 8 && (data[0] >> 6) === 2 && data[1] >= 192 && data[1] <= 223;
}

/** Sender SSRC of an RTCP packet (bytes 4-7), or -1. */
export function rtcpSenderSsrc(data: Uint8Array): number {
  if (data.length < 8 || (data[0] >> 6) !== 2) return -1;
  return Buffer.from(data.buffer, data.byteOffset, data.length).readUInt32BE(4);
}

/** 12-byte compact report (PT 208). */
export function buildCompactRtcp208(localSsrc: number, remoteSsrc: number): Buffer {
  const b = Buffer.alloc(12);
  b[0] = 0x81; b[1] = RTCP_PT_COMPACT; b[3] = 2;
  b.writeUInt32BE(localSsrc >>> 0, 4);
  b.writeUInt32BE(remoteSsrc >>> 0, 8);
  return b;
}

/** 8-byte compact report (PT 209). */
export function buildCompactRtcp209(localSsrc: number): Buffer {
  const b = Buffer.alloc(8);
  b[0] = 0x81; b[1] = RTCP_PT_COMPACT_2; b[3] = 1;
  b.writeUInt32BE(localSsrc >>> 0, 4);
  return b;
}

/** 28-byte Sender Report; `nowMs` is wall-clock milliseconds. */
export function buildSenderReport(localSsrc: number, stats: RtcpSenderStats, nowMs: number): Buffer {
  const b = Buffer.alloc(28);
  b[0] = 0x80; b[1] = RTCP_PT_SR; b[3] = 6;
  b.writeUInt32BE(localSsrc >>> 0, 4);
  b.writeUInt32BE((Math.floor(nowMs / 1000) + NTP_UNIX_OFFSET_SECS) >>> 0, 8);
  b.writeUInt32BE(Math.floor(((nowMs % 1000) / 1000) * 4294967296) >>> 0, 12);
  b.writeUInt32BE(stats.rtpTimestamp >>> 0, 16);
  b.writeUInt32BE(stats.packetsSent >>> 0, 20);
  b.writeUInt32BE(stats.octetsSent >>> 0, 24);
  return b;
}

/** A random CNAME in the shape native clients use: `xxxxx@pjxxxxxx.org`. */
export function whatsappRtcpCname(entropy: Uint8Array = randomBytes(6)): string {
  const hex = Buffer.from(entropy).toString('hex');
  return `${hex.slice(0, 5)}@pj${hex.slice(5, 11)}.org`;
}

export interface RtcpReceptionReport {
  ssrc: number;
  /** lost since the previous report, in 1/256 */
  fractionLost: number;
  cumulativeLost: number;
  extendedHighestSequence: number;
  jitter: number;
  lastSenderReport: number;
  delaySinceLastSenderReport: number;
}

/**
 * The periodic report of a 1:1 call: Sender Report (with a reception block and
 * 24 zeroed transport bytes once the peer is heard) followed by SDES.
 */
export function buildCallReport(localSsrc: number, stats: RtcpSenderStats, nowMs: number, cname: string, report: RtcpReceptionReport | null): Buffer {
  const sr = Buffer.concat([buildSenderReport(localSsrc, stats, nowMs), Buffer.alloc(report ? 48 : 0)]);
  if (report) {
    sr[0] |= 1;
    sr.writeUInt16BE(sr.length / 4 - 1, 2);
    sr.writeUInt32BE(report.ssrc >>> 0, 28);
    sr.writeUInt32BE(((report.fractionLost << 24) | (report.cumulativeLost & 0xffffff)) >>> 0, 32);
    sr.writeUInt32BE(report.extendedHighestSequence >>> 0, 36);
    sr.writeUInt32BE(report.jitter >>> 0, 40);
    sr.writeUInt32BE(report.lastSenderReport >>> 0, 44);
    sr.writeUInt32BE(report.delaySinceLastSenderReport >>> 0, 48);
  }
  const sdes = Buffer.alloc(32);
  sdes[0] = 0x81; sdes[1] = RTCP_PT_SDES; sdes[3] = 7;
  sdes.writeUInt32BE(localSsrc >>> 0, 4);
  sdes[8] = 1; sdes[9] = 18;
  sdes.write(cname, 10, 18, 'latin1');
  return Buffer.concat([sr, sdes]);
}

/** Sender SSRC and compact NTP time of the first Sender Report in a compound packet. */
export function parseSenderReport(data: Uint8Array): { ssrc: number; compactNtp: number } | null {
  const b = Buffer.from(data.buffer, data.byteOffset, data.length);
  for (let at = 0; at + 4 <= b.length;) {
    const len = (b.readUInt16BE(at + 2) + 1) * 4;
    if (at + len > b.length) return null;
    if (b[at + 1] === RTCP_PT_SR && len >= 28) return { ssrc: b.readUInt32BE(at + 4), compactNtp: b.readUInt32BE(at + 10) };
    at += len;
  }
  return null;
}

/** Sequence numbers this far behind the newest mean a restarted stream, not a late packet. */
const LATE_WINDOW = 256;

/** Reception state of the peer's audio stream: ordering, loss and jitter (RFC 3550). */
export class ReceptionStats {
  private s: {
    ssrc: number; base: number; max: number; cycles: number; received: number; expectedPrior: number; receivedPrior: number;
    transit: number; jitter: number; sr: number; srAt: number;
  } | null = null;

  constructor(private readonly clockRate: number) {}

  /** Whether `seq` is a duplicate or arrived after a newer packet of the same stream. */
  isLate(ssrc: number, seq: number): boolean {
    if (!this.s || this.s.ssrc !== ssrc) return false;
    const behind = (this.s.max - seq) & 0xffff;
    return behind < LATE_WINDOW;
  }

  observe(ssrc: number, seq: number, timestamp: number, nowMs: number): void {
    const transit = (Math.floor((nowMs * this.clockRate) / 1000) - timestamp) | 0;
    const s = this.s;
    const ahead = s ? (seq - s.max) & 0xffff : 0;
    if (!s || s.ssrc !== ssrc || ahead >= 0x8000) { // first packet, or the stream restarted
      this.s = { ssrc, base: seq, max: seq, cycles: 0, received: 1, expectedPrior: 0, receivedPrior: 0, transit, jitter: 0, sr: 0, srAt: 0 };
      return;
    }
    if (seq < s.max) s.cycles += 0x10000;
    s.max = seq;
    s.received++;
    s.jitter += (Math.abs((transit - s.transit) | 0) - s.jitter) / 16;
    s.transit = transit;
  }

  observeSenderReport(ssrc: number, compactNtp: number, nowMs: number): void {
    if (this.s && this.s.ssrc === ssrc) { this.s.sr = compactNtp; this.s.srAt = nowMs; }
  }

  /** The block for the next report; null until something was received. */
  report(nowMs: number): RtcpReceptionReport | null {
    const s = this.s;
    if (!s) return null;
    const expected = s.cycles + s.max - s.base + 1;
    const interval = expected - s.expectedPrior;
    const lost = interval - (s.received - s.receivedPrior);
    s.expectedPrior = expected;
    s.receivedPrior = s.received;
    return {
      ssrc: s.ssrc,
      fractionLost: interval > 0 && lost > 0 ? Math.min(255, Math.floor((lost * 256) / interval)) : 0,
      cumulativeLost: Math.max(-0x800000, Math.min(0x7fffff, expected - s.received)),
      extendedHighestSequence: s.cycles + s.max,
      jitter: Math.round(s.jitter),
      lastSenderReport: s.sr,
      delaySinceLastSenderReport: s.srAt ? Math.floor((Math.max(0, nowMs - s.srAt) * 65536) / 1000) : 0
    };
  }
}

// ---- SSRCs ----------------------------------------------------------------------

/** Slot words of the 9-stream relay allocate plan, in order. */
export const RELAY_STREAM_SLOT_WORDS = [0, 1, 4, 2, 3, 5, 7, 8, 6] as const;

/** SSRC of one stream: HKDF(salt = slot LE32, ikm = callId, info = lid, 4) read as LE u32. */
export function deriveParticipantSsrc(callId: string, lid: string, slotWord: number): number {
  const salt = Buffer.alloc(4);
  salt.writeUInt32LE(slotWord >>> 0);
  return hkdfSha256(salt, Buffer.from(callId, 'utf8'), lid, 4).readUInt32LE(0);
}

/** The 9 relay-stream SSRCs, in `RELAY_STREAM_SLOT_WORDS` order. */
export function deriveRelayStreamSsrcs(callId: string, lid: string): number[] {
  return RELAY_STREAM_SLOT_WORDS.map((slot) => deriveParticipantSsrc(callId, lid, slot));
}

// ---- relay demux ----------------------------------------------------------------

export type RelayPacketKind = 'stun' | 'rtcp' | 'rtp' | 'other';

/** Tells STUN from RTP / RTCP on the relay channel (first two bytes). */
export function classifyRelayPacket(data: Uint8Array): RelayPacketKind {
  if (data.length < 2) return 'other';
  const first = data[0];
  if ((first & 0xc0) === 0) return 'stun';
  if (data[1] >= 192 && data[1] <= 223) return 'rtcp';
  if (first >> 6 === 2) return 'rtp';
  return 'other';
}
