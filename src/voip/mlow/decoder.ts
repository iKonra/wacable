/**
 * MLow decoder: one RTP payload in, 16 kHz mono float PCM out.
 * Ported from meowcaller (MIT).
 */
import { RangeDecoder } from './range-coder';
import { FRAME_LEN, Predictor, readGains, readLsf, readPitch, readPulses } from './frame-params';
import { reconstructLsf } from './lsf-synth';
import { CelpDecoder } from './celp-decoder';
import { HarmonicPostfilter } from './postfilter';
import { normalizedBitrate } from './noise';

export const PACKET_SAMPLES = 960; // 60 ms at 16 kHz
const FRAMES_PER_PACKET = 3;

export interface Toc {
  /** a plain Opus packet rather than MLow */
  stdOpus: boolean;
  /** comfort-noise descriptor */
  sid: boolean;
  vad: boolean;
  voiced: boolean;
  active: boolean;
  sampleRate: number;
  frameMs: number;
  lowRate: boolean;
}

function opusFrameMs(b: number): number {
  const config = b >> 3;
  if (config < 12) return [10, 20, 40, 60][config & 3];
  if (config < 16) return [10, 20][config & 1];
  return [3, 5, 10, 20][config & 3];
}

/** Reads the first byte of a frame. */
export function parseToc(b: number): Toc {
  if ((b & 0xc0) === 0xc0) {
    return { stdOpus: true, sid: false, vad: false, voiced: false, active: false, sampleRate: 16000, frameMs: opusFrameMs(b), lowRate: false };
  }
  const vad = !!(b & 0x40);
  const bit1 = !!(b & 2);
  return {
    stdOpus: false, sid: !!(b & 0x80), vad, voiced: vad && bit1, active: vad || bit1,
    sampleRate: b & 0x20 ? 32000 : 16000, frameMs: [10, 20, 60, 120][(b >> 3) & 3], lowRate: !!(b & 4)
  };
}

/** Splits a `0x92 <count>` container of length-prefixed frames; null when it is a bare frame. */
export function splitContainer(p: Uint8Array): Uint8Array[] | null {
  if (p.length < 3 || p[0] !== 0x92 || p[1] < 2 || p[1] > 8) return null;
  const frames: Uint8Array[] = [];
  let off = 2;
  for (let i = 0; i < p[1] - 1; i++) {
    if (off >= p.length || off + 1 + p[off] > p.length) return null;
    frames.push(p.subarray(off + 1, off + 1 + p[off]));
    off += 1 + p[off];
  }
  if (off >= p.length) return null;
  frames.push(p.subarray(off));
  return frames;
}

export class MlowDecoder {
  /** frames played as silence: plain Opus, or a rate or duration not supported */
  unsupported = 0;
  /** active frames whose bitstream was malformed */
  corrupt = 0;
  readonly celp = new CelpDecoder();
  private predictor = new Predictor();
  private prevLsf: Float32Array | null = null;
  private harmonic = new HarmonicPostfilter();

  decode(payload: Uint8Array): Float32Array {
    const frames = splitContainer(payload);
    if (!frames) return this.frame(payload);
    const parts = frames.map((f) => this.frame(f));
    const out = new Float32Array(parts.reduce((n, p) => n + p.length, 0));
    let at = 0;
    for (const p of parts) { out.set(p, at); at += p.length; }
    return out;
  }

  private frame(frame: Uint8Array): Float32Array {
    if (!frame.length) return new Float32Array(PACKET_SAMPLES);
    const toc = parseToc(frame[0]);
    const silence = () => new Float32Array(16 * toc.frameMs);
    if (toc.stdOpus) { this.unsupported++; return silence(); }
    if (toc.sid || !toc.active) return silence();
    if (toc.sampleRate !== 16000 || toc.frameMs !== 60) { this.unsupported++; return silence(); }
    return this.active(frame, toc.lowRate);
  }

  private active(frame: Uint8Array, lowRate: boolean): Float32Array {
    const dec = new RangeDecoder(frame.subarray(1));
    const rate = lowRate ? 1 : 0;
    const numSub = lowRate ? 2 : 4;
    const out = new Float32Array(PACKET_SAMPLES);
    const lags = new Float32Array(FRAMES_PER_PACKET * 8);
    let bitrate = 0;
    for (let f = 0; f < FRAMES_PER_PACKET; f++) {
      const lsf = readLsf(dec, this.predictor, rate, f);
      const pulses = readPulses(dec, rate, lsf.voiced, numSub);
      const frameLags = lags.subarray(f * 8, (f + 1) * 8);
      let acbIdx: ArrayLike<number> = [0, 0, 0, 0];
      let nrgDbQ14: ArrayLike<number> = [0, 0, 0, 0];
      let fcbIdx: Int32Array;
      if (lsf.voiced) {
        const p = readPitch(dec, this.predictor, rate, numSub, pulses.perSubframe);
        for (let b = 0; b < 8; b++) frameLags[b] = Math.min(p.blockLags[b] * 0.5 + 32, 320);
        acbIdx = p.acbIdx;
        fcbIdx = p.fcbIdx.map((i) => Math.max(i, 0));
      } else {
        const g = readGains(dec, numSub, pulses.perSubframe);
        nrgDbQ14 = g.nrgDbQ14;
        fcbIdx = g.fcbIdx;
      }
      bitrate += normalizedBitrate(pulses.total, FRAME_LEN);
      const q = reconstructLsf(lsf.voiced, rate, lsf.grid, lsf.stage2, this.prevLsf);
      out.set(this.celp.synthesize(q, lsf.interpol, pulses.pulses, {
        voiced: !!lsf.voiced, perSubframe: pulses.perSubframe, totalPulses: pulses.total, fcbIdx, nrgDbQ14, acbIdx, lags: frameLags
      }, lowRate), f * FRAME_LEN);
      this.prevLsf = q;
    }
    if (dec.error) this.corrupt++;
    this.harmonic.process(out, lags, bitrate / FRAMES_PER_PACKET);
    for (let i = 0; i < out.length; i++) out[i] = Math.max(-1, Math.min(1, out[i])) || 0;
    return out;
  }
}
