/**
 * The 1:1 call media path: frames in, protected packets out, and back.
 *
 * Send keys derive from this account's own participant id and receive keys
 * from the peer's (the convention the other side expects). Each packet is an
 * RTP header, the E2E-SRTP-encrypted payload and a 4-byte WARP tag.
 *
 * Ported from meowcaller (MIT, Rajeh Taher), session.go (MediaPipeline).
 */
import { formatParticipantId } from './participant';
import { encodeRtpHeader, parseRtpHeader, rtpHeaderLength, RtpStream, type RtcpSenderStats, type RtpHeader } from './rtp';
import { appendWarpMiTag, cryptPayload, deriveE2eKeys, RecvRocTracker, RocTracker, verifyWarpMiTag, WARP_MI_TAG_LEN, type SrtpKeys } from './srtp';

export interface MediaPipelineOptions {
  /** 32-byte call key (or keygen-v2 raw E2E root) */
  callKey: Uint8Array;
  /** this account's JID / LID */
  selfJid: string;
  /** the other side's JID / LID */
  peerJid: string;
  /** our audio SSRC */
  ssrc: number;
  /** RTP timestamp step per packet (16 kHz × 60 ms = 960) */
  samplesPerPacket: number;
  /** WARP audio piggyback extension (off unless voip settings enable it) */
  warpPiggyback?: boolean;
}

export interface UnprotectedPacket {
  header: RtpHeader;
  payload: Buffer;
}

export class MediaPipeline {
  private sendKeys: SrtpKeys;
  private recvKeys: SrtpKeys;
  private readonly stream: RtpStream;
  private readonly sendRoc = new RocTracker();
  private recvRoc = new RecvRocTracker();
  private stats: RtcpSenderStats = { packetsSent: 0, octetsSent: 0, rtpTimestamp: 0 };

  constructor(opts: MediaPipelineOptions) {
    this.sendKeys = deriveE2eKeys(opts.callKey, formatParticipantId(opts.selfJid));
    this.recvKeys = deriveE2eKeys(opts.callKey, formatParticipantId(opts.peerJid));
    this.stream = new RtpStream(opts.ssrc, opts.samplesPerPacket, !!opts.warpPiggyback);
  }

  /** Re-keys the receive side (another device of the peer answered). Resets the receive ROC. */
  rekeyRecv(callKey: Uint8Array, peerJid: string): void {
    this.recvKeys = deriveE2eKeys(callKey, formatParticipantId(peerJid));
    this.recvRoc = new RecvRocTracker();
  }

  /** Re-keys the send side from a new key epoch. */
  rekeySend(callKey: Uint8Array, selfJid: string): void {
    this.sendKeys = deriveE2eKeys(callKey, formatParticipantId(selfJid));
  }

  /** Wraps one encoded audio frame into a protected RTP packet. */
  protectAudio(frame: Uint8Array): Buffer {
    const header = this.stream.nextPacket(frame);
    return this.protect(header, frame);
  }

  /** Protects a payload under a caller-built header (pre-speech ladder, other streams). */
  protect(header: RtpHeader, payload: Uint8Array): Buffer {
    const roc = this.sendRoc.advance(header.sequenceNumber);
    const packet = Buffer.concat([encodeRtpHeader(header), cryptPayload(this.sendKeys, header.ssrc, header.sequenceNumber, roc, payload)]);
    this.stats.packetsSent = (this.stats.packetsSent + 1) >>> 0;
    this.stats.octetsSent = (this.stats.octetsSent + payload.length) >>> 0;
    this.stats.rtpTimestamp = header.timestamp >>> 0;
    return appendWarpMiTag(this.sendKeys.authKey, packet, roc, WARP_MI_TAG_LEN);
  }

  /** The header the next pre-speech packet will use. */
  nextPreSpeechHeader(): RtpHeader { return this.stream.nextPreSpeechPacket(); }

  /**
   * Verifies, then decrypts a received packet. Null when it is malformed or
   * does not authenticate; a rejected packet never moves the rollover counter.
   */
  unprotectAudio(packet: Uint8Array): UnprotectedPacket | null {
    if (packet.length < 12 + WARP_MI_TAG_LEN) return null;
    const body = packet.subarray(0, packet.length - WARP_MI_TAG_LEN);
    const header = parseRtpHeader(body);
    const headerLen = rtpHeaderLength(body);
    if (!header || headerLen < 0 || body.length <= headerLen) return null;
    const roc = this.recvRoc.estimate(header.sequenceNumber);
    if (!verifyWarpMiTag(this.recvKeys.authKey, body, roc, packet.subarray(body.length))) return null;
    this.recvRoc.commit(roc, header.sequenceNumber);
    return { header, payload: cryptPayload(this.recvKeys, header.ssrc, header.sequenceNumber, roc, body.subarray(headerLen)) };
  }

  /** Counters for the RTCP Sender Report. */
  senderStats(): RtcpSenderStats { return { ...this.stats }; }
}
