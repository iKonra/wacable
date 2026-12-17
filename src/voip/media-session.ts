/**
 * The media side of a 1:1 call: connect to the relay, allocate, keep the
 * allocation and consent alive (allocate + WhatsApp ping every second), send
 * one audio frame every 60 ms (silence until there is something to say: the
 * relay only bridges once it has seen our stream) and decode what arrives.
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
import { classifyRelayPacket, deriveParticipantSsrc, deriveRelayStreamSsrcs, isDtxPayload, isPrimingPayload, isWhatsappAudioPayloadType } from './rtp';
import { pickRelayEndpoint, type RelayData, type RelayEndpoint } from './signaling';
import {
  buildWebAllocateRequest, buildWhatsappPing, encodeXorRelayEndpoint, isAllocateError, isAllocateOrBindingSuccess,
  isWhatsappPong, parseStunErrorCode
} from './stun';

/** The app-data stream's SSRC slot. */
export const APP_DATA_SLOT_WORD = 6;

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
  private nextFrameAt = 0;
  private allocated = false;
  private flowing = false;
  private closed = false;
  private readonly statsData: CallMediaStats = { packetsSent: 0, packetsReceived: 0, audioFramesDecoded: 0, rejected: 0, lastPongAt: null };

  private constructor(
    private readonly opts: CallMediaOptions,
    private readonly channel: MediaChannelLike,
    private readonly allocate: Buffer,
    audioSsrc: number
  ) {
    super();
    this.pipeline = new MediaPipeline({
      callKey: opts.callKey, selfJid: opts.selfJid, peerJid: opts.peerJid, ssrc: audioSsrc, samplesPerPacket: AUDIO_FRAME_SAMPLES
    });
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
  rekeyPeer(peerJid: string): void { this.pipeline.rekeyRecv(this.opts.callKey, peerJid); }

  stats(): CallMediaStats { return { ...this.statsData }; }

  close(err?: Error): void {
    if (this.closed) return;
    this.closed = true;
    if (this.frameTimer) clearTimeout(this.frameTimer);
    if (this.keepaliveTimer) clearInterval(this.keepaliveTimer);
    this.frameTimer = this.keepaliveTimer = null;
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
      case 'stun':
        if (isWhatsappPong(p)) this.statsData.lastPongAt = Date.now();
        else if (isAllocateOrBindingSuccess(p)) {
          if (!this.allocated) { this.allocated = true; this.emit('allocated'); }
        } else if (isAllocateError(p)) this.emit('warn', { code: 'ALLOCATE_ERROR', status: parseStunErrorCode(p) });
        return;
      case 'rtp': {
        const pkt = this.pipeline.unprotectAudio(p);
        if (!pkt) { this.statsData.rejected++; return; }
        if (!isWhatsappAudioPayloadType(pkt.header.payloadType) || isDtxPayload(pkt.payload) || isPrimingPayload(pkt.payload)) return;
        let pcm: Int16Array;
        try {
          pcm = this.opts.codec.decode(pkt.payload);
        } catch (err) {
          this.emit('warn', { code: 'AUDIO_DECODE_FAILED', error: err });
          return;
        }
        this.statsData.audioFramesDecoded++;
        if (!this.flowing) { this.flowing = true; this.emit('flowing'); }
        this.emit('audio', pcm, { ssrc: pkt.header.ssrc, sequenceNumber: pkt.header.sequenceNumber, timestamp: pkt.header.timestamp });
        return;
      }
      default:
        return; // RTCP and anything else: not needed to hear the call
    }
  }
}
