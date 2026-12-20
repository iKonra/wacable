/**
 * Reads the parameters of one 20 ms MLow internal frame from the range-coded
 * stream: line spectral frequencies, excitation pulses, then pitch (voiced) or
 * gains (unvoiced). Ported from meowcaller (MIT).
 */
import type { RangeDecoder } from './range-coder';
import { ccTables, lsfTables, pitchTables, MAX_PULSES_PER_SF } from './tables';
import type { CcTables } from './tables';

export const FRAME_LEN = 320; // 20 ms at 16 kHz

/** What one frame leaves behind for the next one's conditional models. */
export class Predictor {
  voiced = 0;
  acbGain = -1;
  fcbGain = -1;
  lagBlock = -1;
  lagIdx = -1;

  /** Conditional coding only spans frames of the same packet with the same voicing. */
  advance(frame: number, voiced: number): boolean {
    const same = frame !== 0 && voiced === this.voiced;
    if (!same) this.acbGain = this.fcbGain = this.lagBlock = this.lagIdx = -1;
    this.voiced = voiced;
    return same;
  }
}

/** Which "voiced?" model applies: first frame of a packet, after unvoiced, after voiced. */
export const voicingModel = (frame: number, prevVoiced: number): number => (frame === 0 ? 0 : prevVoiced ? 2 : 1);

export interface LsfIndices {
  voiced: number;
  grid: number;
  stage2: Int32Array;
  interpol: number;
}

export function readLsf(dec: RangeDecoder, st: Predictor, lowRate: number, frame: number): LsfIndices {
  const t = lsfTables();
  const voiced = dec.cdf(t.select[voicingModel(frame, st.voiced)]);
  const same = st.advance(frame, voiced);
  const grid = dec.cdf((same ? t.gridCond : t.grid)[voiced]);
  const stage2 = Int32Array.from(t.stage2[voiced][lowRate][grid], (cdf) => dec.cdf(cdf));
  return { voiced, grid, stage2, interpol: dec.cdf(t.extra) };
}

// --- pulses ---------------------------------------------------------------

export interface PulseFrame {
  pulses: Int32Array;
  perSubframe: Int32Array;
  total: number;
}

/** Most pulses a frame may carry, by rate. */
export const maxPulses = (lowRate: number): number => (lowRate ? 32 : 160);

/** First count covered by the split model of `total` pulses. */
export const splitBase = (total: number): number => Math.max(0, total - MAX_PULSES_PER_SF * 2);

/** High-rate pulse total: linearly decreasing probabilities over 0..max. */
export const pulseTotalCum = (k: number, max: number): number => (k + 2) * (max + 1) - ((k - 1) * (k - 2)) / 2;

function readPulseTotal(dec: RangeDecoder, lowRate: number, voiced: number): number {
  if (lowRate) return dec.cdf(ccTables().nPulses[1 + voiced]);
  const max = maxPulses(lowRate);
  const ft = pulseTotalCum(max, max);
  const val = dec.decode(ft);
  let prev = 0;
  for (let k = 0; k <= max; k++) {
    const cum = pulseTotalCum(k, max);
    if (val < cum) { dec.update(prev, cum, ft); return k; }
    prev = cum;
  }
  return 0;
}

function splitPulses(dec: RangeDecoder, cc: CcTables, count: number, max: number): number {
  const hi = Math.min(count, max);
  const lo = Math.max(count - max, 0);
  if (hi < lo) return -1;
  return lo === hi ? lo : dec.cdf(cc.split(count), lo - splitBase(count), hi - lo + 2) + lo;
}

export function readSubframeCounts(dec: RangeDecoder, total: number, max: number, numSubframes: number): Int32Array | null {
  const out = new Int32Array(4);
  const cc = ccTables();
  if (total === 0) return out;
  if (numSubframes === 2) {
    out[0] = splitPulses(dec, cc, total, max);
    out[1] = total - out[0];
    return out[0] < 0 ? null : out;
  }
  const half = splitPulses(dec, cc, total, max * 2);
  if (half < 0) return null;
  if (half > 0) { out[0] = splitPulses(dec, cc, half, max); out[1] = half - out[0]; }
  if (half < total) { out[2] = splitPulses(dec, cc, total - half, max); out[3] = total - half - out[2]; }
  return out[0] < 0 || out[2] < 0 ? null : out;
}

export function readPulses(dec: RangeDecoder, lowRate: number, voiced: number, numSubframes: number): PulseFrame {
  const cc = ccTables();
  const pulses = new Int32Array(FRAME_LEN);
  const none = { pulses, perSubframe: new Int32Array(4), total: 0 };
  const total = readPulseTotal(dec, lowRate, voiced);
  const counts = readSubframeCounts(dec, total, maxPulses(lowRate) / numSubframes, numSubframes);
  if (!counts) return none;

  const subLen = FRAME_LEN / numSubframes;
  const pos: number[] = [];
  const mag: number[] = [];
  for (let sf = 0; sf < numSubframes; sf++) {
    let at = sf * subLen;
    let left = subLen;
    for (let k = 0; k < counts[sf] && left >= 0; k++) {
      const octet = (left + 7) >> 3;
      const run = dec.cdf(cc.runlen(octet, counts[sf] - k), octet * 8 - left, left + 1);
      if (run > 0 || k === 0) {
        at += run;
        left -= run;
        pos.push(at);
        mag.push(1);
      } else {
        mag[mag.length - 1]++;
      }
    }
  }
  for (let p = 0; p < pos.length; p += 15) {
    const n = Math.min(15, pos.length - p);
    const signs = dec.rawSymbol(n);
    for (let q = 0; q < n; q++) {
      const value = (signs >> (n - 1 - q)) & 1 ? mag[p + q] : -mag[p + q];
      if (pos[p + q] < FRAME_LEN) pulses[pos[p + q]] = value;
    }
  }
  return { pulses, perSubframe: counts, total: counts.reduce((a, x) => a + x, 0) };
}

// --- gains (unvoiced) -----------------------------------------------------

export interface GainParams {
  main: number;
  shape: number;
  /** residual energy per subframe, dB in Q14 */
  nrgDbQ14: Int32Array;
  /** fixed-codebook gain index per subframe */
  fcbIdx: Int32Array;
}

/** Energy per subframe (dB, Q14) from its two indices. */
export function reconstructNrg(main: number, shape: number, numSubframes: number): Int32Array {
  const cc = ccTables();
  const cfg = numSubframes === 2 ? 1 : 2;
  return Int32Array.from({ length: 4 }, (_, sf) => (sf < numSubframes
    ? main * cc.nrgStep(cfg) - 85 * 16384 + (cc.gainRecon(numSubframes === 4, sf + numSubframes * shape) << 4)
    : 0));
}

/** Model for the fixed-codebook gain, offset by the subframe's energy. */
export function fcbGainModel(numSubframes: number, count: number, nrgDbQ14: number) {
  const bucket = count >= 30 ? 3 : Math.floor(count / 10);
  const db = Math.max((nrgDbQ14 + 8192) >> 14, -85);
  return ccTables().fcbgOffset(numSubframes === 2 ? 1 : 2, bucket, db < 0 ? -db : 0);
}

export function readGains(dec: RangeDecoder, numSubframes: number, counts: Int32Array): GainParams {
  const cc = ccTables();
  const main = dec.cdf(cc.nrgresGain(numSubframes));
  const shape = dec.cdf(cc.nrgresShape(numSubframes));
  const nrgDbQ14 = reconstructNrg(main, shape, numSubframes);
  const fcbIdx = new Int32Array(4);
  for (let sf = 0; sf < numSubframes; sf++) {
    if (counts[sf] > 0) fcbIdx[sf] = dec.cdf(...fcbGainModel(numSubframes, counts[sf], nrgDbQ14[sf]));
  }
  return { main, shape, nrgDbQ14, fcbIdx };
}

// --- pitch (voiced) -------------------------------------------------------

export interface PitchParams {
  acbIdx: Int32Array;
  /** -1 where the subframe has no pulses */
  fcbIdx: Int32Array;
  lag: number;
  contour: number;
  /** lag index of each 40-sample block; samples = index / 2 + 32 */
  blockLags: Int32Array;
}

/** Which of the three lag-delta models applies, from the mean codebook gain (Q14). */
export const lagDeltaModel = (avgGain: number): number => (avgGain >= 14085 ? 2 : avgGain >= 10007 ? 1 : 0);

export function readPitch(dec: RangeDecoder, st: Predictor, lowRate: number, numSubframes: number, counts: Int32Array): PitchParams {
  const cc = ccTables();
  const t = pitchTables();
  const res: PitchParams = {
    acbIdx: new Int32Array(4), fcbIdx: new Int32Array(4).fill(-1), lag: -1, contour: -1, blockLags: new Int32Array(8)
  };
  let gain = 0;
  for (let sf = 0; sf < numSubframes; sf++) {
    const gi = dec.cdf(cc.acbGain(!!lowRate, st.acbGain));
    res.acbIdx[sf] = st.acbGain = gi;
    const [w0, w1] = cc.acbWeights(!!lowRate, gi);
    gain += w0 + 2 * w1;
    if (counts[sf] > 0) {
      const fi = st.fcbGain < 0 ? dec.cdf(cc.fcbGainV) : dec.cdf(...cc.fcbGainVDelta(st.fcbGain));
      res.fcbIdx[sf] = st.fcbGain = fi;
    }
  }
  const deltaCmf = t.deltaLagCmfs[lagDeltaModel(Math.trunc(gain / numSubframes))];

  if (st.lagBlock < 0) {
    res.lag = dec.cdf(t.blocksegIdxCmf);
  } else {
    const [lo, hi] = t.firstblockRange[dec.cdf(t.blockTransitionCmf[st.lagBlock])] || [0, 0];
    if (hi < lo) return res; // malformed
    res.lag = dec.cdf(t.blocksegIdxCmf, lo, hi - lo + 2) + lo;
  }
  const contour = t.blocksegs2idx.indexOf(res.lag + 1);
  res.contour = contour;
  if (contour < 0 || contour >= t.blocksegs.length) return res;

  const { blocks, seglens } = t.blocksegs[contour];
  let w = 0;
  const put = (lag: number, n: number) => { for (let i = 0; i < n; i++) if (w < 8) res.blockLags[w++] = lag; };
  let seg = 0;
  const delta = blocks[0] - st.lagBlock;
  if (st.lagBlock < 0 || delta < -1 || delta > 2) {
    const lag = blocks[0] * 64 + dec.fine64();
    st.lagIdx = lag;
    st.lagBlock = blocks[0];
    put(lag, seglens[0]);
    seg = 1;
  }
  for (; seg < blocks.length; seg++) {
    const base = blocks[seg] * 64 - st.lagIdx; // smallest delta that lands in this block
    const lag = dec.cdf(deltaCmf, base + 127, 65) + st.lagIdx + base;
    put(lag, seglens[seg]);
    st.lagIdx = lag;
    st.lagBlock = blocks[seg];
  }
  return res;
}
