/**
 * The media side of a 1:1 call: connect to the relay, allocate, keep the
 * allocation and consent alive (allocate + WhatsApp ping every second), send
 * one audio frame every 60 ms (silence until there is something to say: the
 * relay only bridges once it has seen our stream), report over SRTCP, answer
 * the relay's consent checks and decode what arrives.
 *
 * Ported from meowcaller (MIT, Rajeh Taher), engine_media.go (runMedia,
 * connectAndAllocate).
 */
import { randomBytes } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { AUDIO_FRAME_MS, AUDIO_FRAME_SAMPLES, AUDIO_SAMPLE_RATE, type AudioCodec } from './codec';
import { formatParticipantId } from './participant';
import { MediaPipeline } from './pipeline';
import { RelayMediaChannel } from './relay-channel';
import {
  buildCallReport, classifyRelayPacket, deriveParticipantSsrc, deriveRelayStreamSsrcs, isDtxPayload, isPrimingPayload, isWhatsappAudioPayloadType,
  parseSenderReport, ReceptionStats, rtcpSenderSsrc, whatsappRtcpCname
} from './rtp';
import { deriveE2eSrtcpKeys, protectSrtcp, unprotectSrtcp, type SrtpKeys } from './srtp';
import { pickRelayEndpoint, type RelayData, type RelayEndpoint } from './signaling';
import {
  buildBindingSuccess, buildWebAllocateRequest, buildWhatsappPing, encodeXorRelayEndpoint, isAllocateError, isAllocateOrBindingSuccess,
  isWhatsappPong, parseStunErrorCode
} from './stun';

/** The app-data stream's SSRC slot. */
export const APP_DATA_SLOT_WORD = 6;

/** How often the Sender Report goes out. */
const REPORT_INTERVAL_MS = 1500;

/** What the media session needs from a relay connection. */
export interface MediaChannelLike {
  send(packet: Uint8Array): void;
  close(): void;
  on(event: 'packet', fn: (packet: Buffer) => void): unknown;
  on(event: 'close', fn: (err?: Error) => void): unknown;
}

export interface CallMediaOptions {
  callId: string;
  callKey: Uint8Array;
  selfJid: string;
  peerJid: string;
  relay: RelayData;
  /** an incoming call allocates on the FNA relay */
  inbound: boolean;
  codec: AudioCodec;
  /** opens the channel to a relay endpoint (default: UDP/DTLS/SCTP) */
  connect?: (endpoint: RelayEndpoint) => Promise<MediaChannelLike>;
  keepaliveMs?: number;
}

export interface CallMediaStats {
  packetsSent: number;
  packetsReceived: number;
  audioFramesDecoded: number;
  rejected: number;
  /** audio that arrived after a newer packet, or twice */
  late: number;
  /** consent checks from the relay, all answered */
  bindingRequests: number;
  reportsSent: number;
  reportsReceived: number;
  lastPongAt: number | null;
}

export interface AudioFrameInfo { ssrc: number; sequenceNumber: number; timestamp: number }

export class CallMediaError extends Error {
  constructor(readonly code: 'NO_RELAY_ENDPOINT' | 'NO_RELAY_TOKEN' | 'NO_RELAY_KEY' | 'BAD_RELAY_ADDRESS', message: string) {
    super(message);
    this.name = 'CallMediaError';
  }
}

/**
 * The 9 relay-stream SSRCs with the three auxiliary video slots (6-8) filled
 * with random values distinct from the others and from the app-data SSRC.
 */
export function relayStreamSsrcs(callId: string, selfJid: string): { streams: number[]; audio: number; appData: number } {
  const participant = formatParticipantId(selfJid);
  const streams = deriveRelayStreamSsrcs(callId, participant);
  const appData = deriveParticipantSsrc(callId, participant, APP_DATA_SLOT_WORD);
  const used = new Set<number>([...streams.slice(0, 6).filter(Boolean), appData]);
  for (let i = 6; i < streams.length; i++) {
    let v = 0;
    while (!v || used.has(v)) v = randomBytes(4).readUInt32LE();
    streams[i] = v;
    used.add(v);
  }
  return { streams, audio: deriveParticipantSsrc(callId, participant, 0), appData };
}

/**
 * Events: `allocated` (relay accepted the allocate), `audio` (Int16Array,
 * AudioFrameInfo), `flowing` (first authenticated audio from the peer),
 * `warn` ({ code, ... }), `close` (Error | undefined).
 */
export class CallMedia extends EventEmitter {
  muted = false;
  private readonly pipeline: MediaPipeline;
  private queue: Int16Array[] = [];
  private queued = 0;
  private readonly silence = new Int16Array(AUDIO_FRAME_SAMPLES);
  private frameTimer: NodeJS.Timeout | null = null;
  private keepaliveTimer: NodeJS.Timeout | null = null;
  private reportTimer: NodeJS.Timeout | null = null;
  private readonly reception = new ReceptionStats(AUDIO_SAMPLE_RATE);
  private readonly cname = whatsappRtcpCname();
  private readonly rtcpSendKeys: SrtpKeys;
  private rtcpRecvKeys: SrtpKeys;
  private rtcpIndex = 1;
  private nextFrameAt = 0;
  private allocated = false;
  private flowing = false;
  private closed = false;
  private readonly statsData: CallMediaStats = { packetsSent: 0, packetsReceived: 0, audioFramesDecoded: 0, rejected: 0, late: 0, bindingRequests: 0, reportsSent: 0, reportsReceived: 0, lastPongAt: null };

  private constructor(
    private readonly opts: CallMediaOptions,
    private readonly channel: MediaChannelLike,
    private readonly allocate: Buffer,
    private readonly audioSsrc: number
  ) {
    super();
    this.pipeline = new MediaPipeline({
      callKey: opts.callKey, selfJid: opts.selfJid, peerJid: opts.peerJid, ssrc: audioSsrc, samplesPerPacket: AUDIO_FRAME_SAMPLES
    });
    this.rtcpSendKeys = deriveE2eSrtcpKeys(opts.callKey, formatParticipantId(opts.selfJid));
    this.rtcpRecvKeys = deriveE2eSrtcpKeys(opts.callKey, formatParticipantId(opts.peerJid));
  }

  static async start(opts: CallMediaOptions): Promise<CallMedia> {
    const ep = pickRelayEndpoint(opts.relay, opts.inbound);
    if (!ep) throw new CallMediaError('NO_RELAY_ENDPOINT', 'the relay data has no usable IPv4 endpoint');
    const token = opts.relay.tokens[ep.tokenId];
    if (!token) throw new CallMediaError('NO_RELAY_TOKEN', `no relay token #${ep.tokenId}`);
    if (!opts.relay.key || !opts.relay.key.length) throw new CallMediaError('NO_RELAY_KEY', 'the relay data has no <key>');
    const endpointXor = encodeXorRelayEndpoint(ep.ipv4, ep.port);
    if (!endpointXor) throw new CallMediaError('BAD_RELAY_ADDRESS', `bad relay address ${ep.ipv4}:${ep.port}`);
    const ssrcs = relayStreamSsrcs(opts.callId, opts.selfJid);
    const allocate = buildWebAllocateRequest(randomBytes(12), token, endpointXor, opts.relay.key, ssrcs.streams);
    const connect = opts.connect || ((e: RelayEndpoint) => RelayMediaChannel.connect({ host: e.ipv4, port: e.port }));
    const channel = await connect(ep);
    const media = new CallMedia(opts, channel, allocate, ssrcs.audio);
    media.run();
    return media;
  }

  /** Queues PCM (16 kHz mono) to send; it is cut into 60 ms frames. Keeps at most 5 s. */
  pushAudio(pcm: Int16Array): void {
    if (this.closed || !pcm.length) return;
    this.queue.push(pcm);
    this.queued += pcm.length;
    while (this.queued > AUDIO_SAMPLE_RATE * 5 && this.queue.length > 1) this.queued -= this.queue.shift()!.length;
  }

  /** Drops audio queued but not sent yet. */
  clearAudio(): void { this.queue = []; this.queued = 0; }

  /** The answering device differs from the one we keyed for: re-key the receive side. */
  rekeyPeer(peerJid: string): void {
    this.pipeline.rekeyRecv(this.opts.callKey, peerJid);
    this.rtcpRecvKeys = deriveE2eSrtcpKeys(this.opts.callKey, formatParticipantId(peerJid));
  }

  stats(): CallMediaStats { return { ...this.statsData }; }

  close(err?: Error): void {
    if (this.closed) return;
    this.closed = true;
    if (this.frameTimer) clearTimeout(this.frameTimer);
    if (this.keepaliveTimer) clearInterval(this.keepaliveTimer);
    if (this.reportTimer) clearInterval(this.reportTimer);
    this.frameTimer = this.keepaliveTimer = this.reportTimer = null;
    try { this.channel.close(); } catch { /* already closed */ }
    try { this.opts.codec.close?.(); } catch { /* ignore */ }
    this.emit('close', err);
  }

  // ---- loops ---------------------------------------------------------------------

  private run(): void {
    this.channel.on('packet', (p) => this.onPacket(p));
    this.channel.on('close', (err) => this.close(err || new Error('relay channel closed')));
    // Allocate and a consent ping before any RTP: the relay drops media until ping → pong.
    this.keepalive();
    this.keepaliveTimer = setInterval(() => this.keepalive(), this.opts.keepaliveMs ?? 1000);
    this.reportTimer = setInterval(() => this.sendReport(), REPORT_INTERVAL_MS);
    this.nextFrameAt = Date.now();
    this.sendFrame();
  }

  private send(packet: Uint8Array): void {
    if (this.closed) return;
    try {
      this.channel.send(packet);
      this.statsData.packetsSent++;
    } catch (err) {
      this.close(err instanceof Error ? err : new Error(String(err)));
    }
  }

  private keepalive(): void {
    this.send(this.allocate);
    this.send(buildWhatsappPing(randomBytes(12)));
  }

  private sendReport(): void {
    const now = Date.now();
    const plain = buildCallReport(this.audioSsrc, this.pipeline.senderStats(), now, this.cname, this.reception.report(now));
    this.send(protectSrtcp(this.rtcpSendKeys, this.audioSsrc, this.rtcpIndex++, plain));
    this.statsData.reportsSent++;
  }

  private nextFrame(): Int16Array {
    const out = new Int16Array(AUDIO_FRAME_SAMPLES);
    let filled = 0;
    while (filled < out.length && this.queue.length) {
      const head = this.queue[0];
      const take = Math.min(head.length, out.length - filled);
      out.set(head.subarray(0, take), filled);
      filled += take;
      if (take === head.length) this.queue.shift();
      else this.queue[0] = head.subarray(take);
      this.queued -= take;
    }
    return filled ? out : this.silence;
  }

  /** One frame now, the next one scheduled against the clock (no drift). */
  private sendFrame(): void {
    if (this.closed) return;
    const frame = this.nextFrame();
    try {
      const payload = this.opts.codec.encode(this.muted ? this.silence : frame);
      this.send(this.pipeline.protectAudio(payload));
    } catch (err) {
      this.emit('warn', { code: 'AUDIO_ENCODE_FAILED', error: err });
    }
    this.nextFrameAt += AUDIO_FRAME_MS;
    const now = Date.now();
    if (this.nextFrameAt < now - 4 * AUDIO_FRAME_MS) this.nextFrameAt = now; // stalled: don't burst
    this.frameTimer = setTimeout(() => this.sendFrame(), Math.max(0, this.nextFrameAt - now));
  }

  private onPacket(p: Buffer): void {
    if (this.closed) return;
    this.statsData.packetsReceived++;
    switch (classifyRelayPacket(p)) {
      case 'stun': {
        // Consent check: unanswered, the relay drops the binding and the peer's call fails.
        const answer = buildBindingSuccess(p, this.opts.relay.key!);
        if (answer) { this.statsData.bindingRequests++; this.send(answer); return; }
        if (isWhatsappPong(p)) this.statsData.lastPongAt = Date.now();
        else if (isAllocateOrBindingSuccess(p)) {
          if (!this.allocated) { this.allocated = true; this.emit('allocated'); }
        } else if (isAllocateError(p)) this.emit('warn', { code: 'ALLOCATE_ERROR', status: parseStunErrorCode(p) });
        return;
      }
      case 'rtcp': {
        const open = unprotectSrtcp(this.rtcpRecvKeys, rtcpSenderSsrc(p), p);
        if (!open) return;
        this.statsData.reportsReceived++;
        const sr = parseSenderReport(open.rtcp);
        if (sr) this.reception.observeSenderReport(sr.ssrc, sr.compactNtp, Date.now());
        return;
      }
      case 'rtp': {
        const pkt = this.pipeline.unprotectAudio(p);
        if (!pkt) { this.statsData.rejected++; return; }
        if (!isWhatsappAudioPayloadType(pkt.header.payloadType)) return;
        // The channel is unordered; an old packet would run the decoder backwards.
        const { ssrc, sequenceNumber, timestamp } = pkt.header;
        if (this.reception.isLate(ssrc, sequenceNumber)) { this.statsData.late++; return; }
        this.reception.observe(ssrc, sequenceNumber, timestamp, Date.now());
        if (isDtxPayload(pkt.payload) || isPrimingPayload(pkt.payload)) return;
        let pcm: Int16Array;
        try {
          pcm = this.opts.codec.decode(pkt.payload);
        } catch (err) {
          this.emit('warn', { code: 'AUDIO_DECODE_FAILED', error: err });
          return;
        }
        this.statsData.audioFramesDecoded++;
        if (!this.flowing) { this.flowing = true; this.emit('flowing'); }
        this.emit('audio', pcm, { ssrc, sequenceNumber, timestamp });
        return;
      }
      default:
        return; // nothing a voice call needs
    }
  }
}
