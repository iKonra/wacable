/**
 * CELP synthesis of one 20 ms frame: pulses + long-term prediction + noise,
 * through the LPC filter and the high-pass postfilter.
 * Ported from meowcaller (MIT).
 */
import { LTP_KERNEL } from './constants';
import { ccTables, LPC_ORDER } from './tables';
import { FRAME_LEN } from './frame-params';
import { lsfToLpc } from './lsf-synth';
import { NoiseGenerator, normalizedBitrate } from './noise';
import { HighPassPostfilter } from './postfilter';

export const LAG_BLOCK = 40;
export const MAX_LAG = 320;
export const LTP_DELAY = 8;
/** pitch sharpening applied to pulses at the low rate */
export const SHARPEN = 0.9881;

export const FCB_GAIN_UV = Float32Array.from({ length: 91 }, (_, i) => Math.pow(10, 0.05 * (i - 90)));
export const FCB_GAIN_V = Float32Array.from({ length: 34 }, (_, i) => Math.pow(10, 0.05 * (i * 3 - 100)));

const INTERPOL_4 = [[0.55, 0.88, 1, 1], [0.3, 0.65, 0.95, 1]];
const INTERPOL_2 = [[0.75, 1], [0.4, 0.95]];
export const lsfInterpolation = (numSubframes: number, idx: number): number[] =>
  (numSubframes === 2 ? INTERPOL_2 : INTERPOL_4)[Math.min(idx, 1)];

function interpolateAt(s: Float32Array, base: number): number {
  let acc = 0;
  for (let i = 0; i < 2 * LTP_DELAY; i++) acc += s[base + i] * LTP_KERNEL[i];
  return acc;
}

/**
 * Long-term prediction basis. Writes the prediction into the tail of `state`
 * block by block (short lags feed on their own output) and returns two rows:
 * the prediction, and the sum of its neighbours one sample either side.
 */
export function ltpBasis(lags: ArrayLike<number>, state: Float32Array, stateLen: number): Float32Array {
  const len = lags.length * LAG_BLOCK;
  const basis = new Float32Array(2 * len);
  for (let b = 0, p = stateLen - len; b < lags.length; b++, p += LAG_BLOCK) {
    const il = Math.floor(lags[b]);
    const row0 = b * LAG_BLOCK;
    const row1 = len + row0;
    if (il === lags[b]) {
      for (let i = 0; i < LAG_BLOCK; i++) state[p + i] = state[p + i - il];
      for (let i = 0; i < LAG_BLOCK; i++) {
        basis[row0 + i] = state[p + i];
        basis[row1 + i] = state[p + i - il - 1] + state[p + i - il + 1];
      }
    } else {
      const src = p - il - LTP_DELAY;
      const first = interpolateAt(state, src - 1);
      for (let i = 0; i < LAG_BLOCK; i++) state[p + i] = interpolateAt(state, src + i);
      const last = interpolateAt(state, src + LAG_BLOCK);
      for (let i = 0; i < LAG_BLOCK; i++) {
        basis[row0 + i] = state[p + i];
        basis[row1 + i] = (i === 0 ? first : state[p + i - 1]) + (i === LAG_BLOCK - 1 ? last : state[p + i + 1]);
      }
    }
  }
  return basis;
}

export function sharpenPitch(x: Float32Array, lag: number): void {
  for (let i = lag; i < x.length; i++) x[i] += x[i - lag] * SHARPEN;
}

export interface CelpParams {
  voiced: boolean;
  perSubframe: ArrayLike<number>;
  totalPulses: number;
  fcbIdx: ArrayLike<number>;
  nrgDbQ14: ArrayLike<number>;
  acbIdx: ArrayLike<number>;
  /** per 40-sample block, in samples; 0 when unvoiced */
  lags: Float32Array;
}

export class CelpDecoder {
  /** test hook: excitation before noise is added */
  onExcitation: ((subframe: number, exc: Float32Array) => void) | null = null;
  private noise = new NoiseGenerator();
  private acb = new Float32Array(160 + 2 * MAX_LAG + LTP_DELAY);
  private synth = new Float32Array(LPC_ORDER);
  private prevLsf: Float32Array | null = null;
  private uvShape = [0, 0];
  private tilt = 0;
  private highPass = new HighPassPostfilter();

  private addLongTerm(exc: Float32Array, stateLen: number, lags: Float32Array, acbIdx: number, lowRate: boolean, bitrate: number): void {
    const n = exc.length;
    if (lowRate) sharpenPitch(exc, Math.trunc(lags[lags.length - 1]));
    const basis = ltpBasis(lags, this.acb, stateLen);
    const [q0, q1] = ccTables().acbWeights(lowRate, acbIdx);
    let g0 = q0 / 16384;
    let g1 = q1 / 16384;
    // Lift the high-frequency response of the predictor, up to its DC gain.
    const boost = 0.35 + (0.18 - 0.35) * bitrate;
    const f0 = g0 + 2 * g1;
    let f1 = g0 - g1;
    f1 *= Math.min(Math.abs(f1) + boost, Math.abs(f0)) / (Math.abs(f1) + 1e-12);
    g0 = (f0 + 2 * f1) / 3;
    g1 = (f0 - f1) / 3;
    for (let i = 0; i < n; i++) exc[i] += g0 * basis[i] + g1 * basis[n + i];
  }

  private shapeExcitation(exc: Float32Array, lowRate: boolean, voiced: boolean, pulses: number): void {
    if (!(lowRate && !voiced && pulses > 0)) { this.uvShape = [0, 0]; return; }
    let [x1, y] = this.uvShape;
    for (let i = 0; i < exc.length; i++) {
      const x = exc[i];
      y = 0.5 * x + 0.1665 * x1 + 0.333 * y;
      x1 = x;
      exc[i] = y;
    }
    this.uvShape = [x1, y];
  }

  synthesize(lsf: Float32Array, interpol: number, pulses: Int32Array, p: CelpParams, lowRate: boolean): Float32Array {
    const numSub = lowRate ? 2 : 4;
    const len = FRAME_LEN / numSub;
    const stateLen = len + 2 * MAX_LAG + LTP_DELAY;
    const bitrate = normalizedBitrate(p.totalPulses, FRAME_LEN);
    const gains = p.voiced ? FCB_GAIN_V : FCB_GAIN_UV;
    const prevLsf = this.prevLsf && this.prevLsf[LPC_ORDER - 1] !== 0 ? this.prevLsf : lsf;
    const factors = lsfInterpolation(numSub, interpol);
    const y = new Float32Array(LPC_ORDER + FRAME_LEN);
    y.set(this.synth);

    let sfLsf = lsf;
    for (let sf = 0; sf < numSub; sf++) {
      const base = sf * len;
      const w = factors[sf];
      sfLsf = w === 1 ? lsf : lsf.map((v, k) => prevLsf[k] * (1 - w) + v * w);
      const a = lsfToLpc(sfLsf);

      const exc = new Float32Array(len);
      for (let i = 0; i < len; i++) if (pulses[base + i]) exc[i] = pulses[base + i] * gains[p.fcbIdx[sf]];
      if (p.voiced) {
        const blocks = len / LAG_BLOCK;
        this.addLongTerm(exc, stateLen, p.lags.subarray(sf * blocks, (sf + 1) * blocks), p.acbIdx[sf], lowRate, bitrate);
      }
      this.acb.copyWithin(0, len, stateLen - len);
      this.acb.set(exc, stateLen - 2 * len);
      if (this.onExcitation) this.onExcitation(sf, exc);

      this.shapeExcitation(exc, lowRate, p.voiced, p.perSubframe[sf]);
      const noise = this.noise.generate({
        exc, len, voiced: p.voiced, pulses: p.perSubframe[sf], lsf: sfLsf, bitrate,
        residualEnergy: Math.max(0, Math.pow(10, (0.1 * p.nrgDbQ14[sf]) / 16384) - 3.1622776e-9) * len,
        fcbGain: FCB_GAIN_UV[p.fcbIdx[sf]]
      });
      for (let i = 0; i < len; i++) exc[i] += noise[i];
      if (lowRate && p.voiced) {
        for (let i = 0; i < len; i++) { const x = exc[i]; exc[i] = 0.84 * x + 0.16 * this.tilt; this.tilt = x; }
      } else {
        this.tilt = exc[len - 1];
      }
      for (let i = 0; i < len; i++) {
        const at = LPC_ORDER + base + i;
        let acc = exc[i];
        for (let k = 1; k <= LPC_ORDER; k++) acc -= a[k] * y[at - k];
        y[at] = acc;
      }
    }
    this.prevLsf = Float32Array.from(sfLsf);
    this.synth.set(y.subarray(FRAME_LEN));

    let lag = 0;
    if (p.voiced) {
      let sum = 0;
      let sq = 0;
      for (const l of p.lags) { sum += l; sq += l * l; }
      if (sum > 0) lag = sq / sum;
    }
    const out = y.slice(LPC_ORDER);
    this.highPass.process(out, lag);
    return out;
  }
}
