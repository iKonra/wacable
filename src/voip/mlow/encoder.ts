/**
 * MLow encoder: 60 ms of 16 kHz mono PCM in, one RTP payload out.
 *
 * The bitstream is MLow's; the analysis is wacable's own. It is a classic
 * analysis-by-synthesis CELP search that mirrors the decoder's excitation
 * (including its gain boost) so both sides stay in step.
 */
import { LTP_KERNEL } from './constants';
import { ccTables, pitchTables, LPC_ORDER } from './tables';
import { FRAME_LEN, reconstructNrg } from './frame-params';
import { writePacket } from './frame-writer';
import type { FrameParams } from './frame-writer';
import { lpcFromSignal, lpcToLsf, quantizeLsf } from './lsf-quant';
import { lsfToLpc } from './lsf-synth';
import { FCB_GAIN_UV, FCB_GAIN_V, LAG_BLOCK, LTP_DELAY, lsfInterpolation, ltpBasis, MAX_LAG } from './celp-decoder';
import { normalizedBitrate } from './noise';
import { arma2, cornerHighPass } from './postfilter';
import { PACKET_SAMPLES } from './decoder';

const SUB = 80;
const N = LPC_ORDER;
const TOC_ACTIVE = 0x50;
/** samples the encoder looks past the frame it is coding (5 ms) */
export const LOOKAHEAD = 80;
const HISTORY = 480;
const STATE_LEN = SUB + 2 * MAX_LAG + LTP_DELAY;

const PULSES_VOICED = 44;
const PULSES_UNVOICED = 24;
const VOICED_THRESHOLD = 0.4;
/** mean square below which a frame is sent as bare comfort noise (about -66 dBFS) */
const QUIET = 2.5e-7;

const expand = (a: ArrayLike<number>, g: number) => Float64Array.from({ length: N + 1 }, (_, k) => a[k] * g ** k);

interface Pitch { strength: number; contour: number; blockLags: Int32Array }

export class MlowEncoder {
  private hpState = new Float32Array(4);
  private readonly hp = cornerHighPass(35);
  /** high-passed input: history, then the packet being coded, then the lookahead */
  private input = new Float32Array(HISTORY + PACKET_SAMPLES + LOOKAHEAD);
  private prevLsf: Float32Array | null = null;
  /** excitation history, exactly as the decoder keeps it */
  private acb = new Float32Array(STATE_LEN);
  /** last outputs of the (noise-free) synthesis filter, oldest first */
  private synth = new Float64Array(N);
  /** weighting filter memories, oldest first: coding error and weighted error */
  private errMem = new Float64Array(N);
  private werrMem = new Float64Array(N);
  private wasVoiced = false;

  /** `pcm` holds 960 samples in [-1, 1]. */
  encode(pcm: ArrayLike<number>): Uint8Array {
    if (pcm.length !== PACKET_SAMPLES) throw new RangeError(`MLow codes ${PACKET_SAMPLES} samples at a time, got ${pcm.length}`);
    const clean = Float32Array.from(pcm, (s) => Math.max(-1, Math.min(1, s)) || 0);
    this.input.copyWithin(0, PACKET_SAMPLES);
    arma2(clean, PACKET_SAMPLES, this.hp, this.hpState, this.input.subarray(HISTORY + LOOKAHEAD));
    const frames: FrameParams[] = [];
    for (let f = 0; f < PACKET_SAMPLES / FRAME_LEN; f++) frames.push(this.frame(f, frames[f - 1]));
    const out = writePacket(TOC_ACTIVE, frames);
    if (!out) throw new Error('mlow: frame parameters out of range');
    return out;
  }

  private frame(f: number, before: FrameParams | undefined): FrameParams {
    const start = HISTORY + f * FRAME_LEN;
    const sig = this.input;
    let power = 0;
    for (let i = 0; i < FRAME_LEN; i++) power += sig[start + i] ** 2 / FRAME_LEN;

    const a = lpcFromSignal(sig.subarray(start - LOOKAHEAD, start + FRAME_LEN + LOOKAHEAD));
    const pitch = power > QUIET ? this.findPitch(start, a) : null;
    const voiced = pitch && pitch.strength > VOICED_THRESHOLD - (this.wasVoiced ? 0.08 : 0) ? 1 : 0;
    this.wasVoiced = !!voiced;

    const target = lpcToLsf(a) || lpcToLsf(expand(a, 0.98)) || this.prevLsf || Float32Array.from({ length: N }, (_, i) => ((i + 1) * Math.PI) / (N + 1));
    const q = quantizeLsf(target, voiced, this.prevLsf, !!before && before.voiced === voiced);
    const { interpol, filters } = this.interpolate(q.lsf, start);
    this.prevLsf = Float32Array.from(filters[filters.length - 1].lsf);

    const params: FrameParams = {
      voiced, grid: q.grid, stage2: q.stage2, interpol, pulses: new Int32Array(FRAME_LEN), fcbIdx: new Int32Array(4)
    };
    const energy = this.residualEnergy(filters.map((x) => x.a), start);
    const budget = this.allocate(energy, power <= QUIET ? 0 : voiced ? PULSES_VOICED : PULSES_UNVOICED);
    const acbIdx = new Int32Array(4);
    let lags: Float32Array | null = null;
    if (voiced) {
      lags = Float32Array.from(pitch!.blockLags, (l) => Math.min(l * 0.5 + 32, MAX_LAG));
      params.pitch = { acbIdx, contour: pitch!.contour, blockLags: pitch!.blockLags };
    } else {
      params.nrg = quantizeEnergy(energy);
    }
    const bitrate = normalizedBitrate(budget.reduce((s, n) => s + n, 0), FRAME_LEN);
    const weight = { num: expand(a, 0.94), den: expand(a, 0.6) };
    for (let sf = 0; sf < 4; sf++) {
      const r = this.subframe(start + sf * SUB, filters[sf].a, weight, budget[sf], bitrate, lags && lags.subarray(sf * 2, sf * 2 + 2));
      params.pulses.set(r.pulses, sf * SUB);
      (params.fcbIdx as Int32Array)[sf] = r.fcbIdx;
      acbIdx[sf] = r.acbIdx;
    }
    return params;
  }

  /** Picks the LSF interpolation that predicts the input best. */
  private interpolate(lsf: Float32Array, start: number) {
    const prev = this.prevLsf || lsf;
    const options = [0, 1].map((interpol) => {
      const filters = lsfInterpolation(4, interpol).map((w) => {
        const l = w === 1 ? lsf : lsf.map((v, k) => prev[k] * (1 - w) + v * w);
        return { lsf: l, a: lsfToLpc(l) };
      });
      const cost = this.residualEnergy(filters.map((x) => x.a), start).reduce((s, e) => s + Math.log(e + 1e-10), 0);
      return { interpol, filters, cost };
    });
    return options[1].cost < options[0].cost ? options[1] : options[0];
  }

  /** Mean square of the prediction residual in each subframe. */
  private residualEnergy(filters: ArrayLike<number>[], start: number): number[] {
    return filters.map((a, sf) => {
      let e = 0;
      for (let n = start + sf * SUB; n < start + (sf + 1) * SUB; n++) {
        let r = 0;
        for (let k = 0; k <= N; k++) r += a[k] * this.input[n - k];
        e += r * r;
      }
      return e / SUB;
    });
  }

  /** Shares the frame's pulses between subframes by residual level. */
  private allocate(energy: number[], total: number): number[] {
    const w = energy.map((e) => Math.sqrt(Math.sqrt(e) + 1e-9));
    const sum = w.reduce((s, x) => s + x, 0);
    return w.map((x) => Math.min(40, Math.round((total * x) / sum)));
  }

  /** Open-loop pitch: the lag contour that best predicts the weighted signal. */
  private findPitch(start: number, a: Float64Array): Pitch | null {
    const t = pitchTables();
    const from = start - HISTORY + N + LTP_DELAY;
    const len = FRAME_LEN + LOOKAHEAD + start - from;
    const num = expand(a, 0.9);
    const s = new Float32Array(len); // residual of a softened predictor, low-passed
    let mem = 0;
    for (let i = 0; i < len; i++) {
      let r = 0;
      for (let k = 0; k <= N; k++) r += num[k] * this.input[from + i - k];
      s[i] = mem = r + 0.7 * mem;
    }
    const half = new Float32Array(len); // the same signal half a sample earlier
    for (let i = LTP_DELAY; i < len - LTP_DELAY; i++) {
      for (let k = 0; k < 2 * LTP_DELAY; k++) half[i] += s[i - LTP_DELAY + k] * LTP_KERNEL[k];
    }

    const LAGS = 2 * (MAX_LAG - 32);
    const WIN = 96;
    const score: Float32Array[] = [];
    let total = 1e-12;
    for (let b = 0; b < 8; b++) {
      const c0 = Math.min(start - from + b * LAG_BLOCK + LAG_BLOCK / 2 - WIN / 2, len - WIN);
      let e0 = 0;
      for (let i = 0; i < WIN; i++) e0 += s[c0 + i] ** 2;
      total += e0;
      const row = new Float32Array(LAGS);
      for (let l = 0; l < LAGS; l++) {
        const lag = 32 + (l >> 1);
        const src = l & 1 ? half : s;
        const off = c0 - lag;
        if (off < 0) break;
        let c = 0;
        let e = 1e-12;
        for (let i = 0; i < WIN; i++) { const y = src[off + i]; c += s[c0 + i] * y; e += y * y; }
        row[l] = c > 0 ? (c * c) / e : 0;
      }
      score.push(row);
    }

    const sums = new Map<number, Float32Array>();
    const spanScore = (b: number, n: number) => {
      let v = sums.get(b * 16 + n);
      if (!v) {
        v = new Float32Array(LAGS);
        for (let k = b; k < b + n; k++) for (let l = 0; l < LAGS; l++) v[l] += score[k][l];
        sums.set(b * 16 + n, v);
      }
      return v;
    };
    let best: Pitch | null = null;
    t.blocksegs.forEach(({ blocks, seglens }, contour) => {
      let sum = 0;
      let prev = -1;
      let at = 0;
      const lagIdx: number[] = [];
      blocks.forEach((block, seg) => {
        const v = spanScore(at, seglens[seg]);
        let top = -Infinity;
        let pick = block * 64;
        for (let l = block * 64; l < (block + 1) * 64; l++) {
          // Favour short lags (multiples score as well) and steady contours.
          const x = v[l] * (1 - 0.0002 * l) - (prev < 0 ? 0 : total * 0.0004 * Math.min(Math.abs(l - prev), 40));
          if (x > top) { top = x; pick = l; }
        }
        sum += top;
        prev = pick;
        lagIdx.push(pick);
        at += seglens[seg];
      });
      const strength = sum / total - 0.004 * blocks.length;
      if (at === 8 && (!best || strength > best.strength)) {
        best = { strength, contour, blockLags: Int32Array.from(lagIdx.flatMap((l, seg) => Array<number>(seglens[seg]).fill(l))) };
      }
    });
    return best;
  }

  private subframe(
    at: number, a: Float32Array, w: { num: Float64Array; den: Float64Array }, count: number, bitrate: number, lags: Float32Array | null
  ): { pulses: Int32Array; fcbIdx: number; acbIdx: number } {
    // Impulse response of weighting / synthesis.
    const h = new Float64Array(SUB);
    {
      const y = new Float64Array(N + SUB);
      const z = new Float64Array(N + SUB);
      for (let n = 0; n < SUB; n++) {
        let v = n === 0 ? 1 : 0;
        for (let k = 1; k <= N; k++) v -= a[k] * y[N + n - k];
        y[N + n] = v;
        for (let k = 1; k <= N; k++) v += w.num[k] * y[N + n - k] - w.den[k] * z[N + n - k];
        z[N + n] = h[n] = v;
      }
    }
    const through = (x: ArrayLike<number>, off = 0) => {
      const y = new Float64Array(SUB);
      for (let i = 0; i < SUB; i++) {
        const v = x[off + i];
        if (v) for (let n = i; n < SUB; n++) y[n] += v * h[n - i];
      }
      return y;
    };
    // Target: weighted input minus what the filters would ring out on their own.
    const target = this.weightedError(at, a, w, null);

    const sc = 1 / 16384;
    const cc = ccTables();
    let basis: Float32Array | null = null;
    let y0 = new Float64Array(SUB);
    let y1 = y0;
    let gains: Array<[number, number]> = [];
    let acbIdx = 0;
    if (lags) {
      basis = ltpBasis(lags, Float32Array.from(this.acb), STATE_LEN);
      y0 = through(basis);
      y1 = through(basis, SUB);
      const boost = 0.35 + (0.18 - 0.35) * bitrate; // as the decoder applies it
      gains = Array.from({ length: 16 }, (_, i): [number, number] => {
        const [q0, q1] = cc.acbWeights(false, i);
        const f0 = (q0 + 2 * q1) * sc;
        const d = (q0 - q1) * sc;
        const f1 = (d * Math.min(Math.abs(d) + boost, Math.abs(f0))) / (Math.abs(d) + 1e-12);
        return [(f0 + 2 * f1) / 3, (f0 - f1) / 3];
      });
      const d0 = dot(target, y0);
      const d1 = dot(target, y1);
      const [p00, p01, p11] = [dot(y0, y0), dot(y0, y1), dot(y1, y1)];
      let best = Infinity;
      gains.forEach(([g0, g1], i) => {
        const e = g0 * g0 * p00 + 2 * g0 * g1 * p01 + g1 * g1 * p11 - 2 * (g0 * d0 + g1 * d1);
        if (e < best) { best = e; acbIdx = i; }
      });
    }

    const pulses = new Int32Array(SUB);
    let fcbIdx = 0;
    if (count > 0) {
      const [g0, g1] = gains[acbIdx] || [0, 0];
      const x2 = target.map((v, i) => v - g0 * y0[i] - g1 * y1[i]);
      const gain = searchPulses(x2, h, count, pulses);
      if (lags) {
        // Re-pick both gains together now that the pulses are known.
        const yc = through(pulses);
        const g = [y0, y1, yc];
        const d = g.map((v) => dot(target, v));
        const p = g.map((u) => g.map((v) => dot(u, v)));
        const near = Math.round((20 * Math.log10(Math.max(gain, 1e-9)) + 100) / 3);
        let best = Infinity;
        for (let i = 0; i < gains.length; i++) {
          for (let k = Math.max(0, near - 1); k <= Math.min(33, near + 1); k++) {
            const v = [gains[i][0], gains[i][1], FCB_GAIN_V[k]];
            let e = 0;
            for (let m = 0; m < 3; m++) { e -= 2 * v[m] * d[m]; for (let n = 0; n < 3; n++) e += v[m] * v[n] * p[m][n]; }
            if (e < best) { best = e; acbIdx = i; fcbIdx = k; }
          }
        }
      } else {
        fcbIdx = Math.max(0, Math.min(90, Math.round(20 * Math.log10(Math.max(gain, 1e-9)) + 90)));
      }
    }

    const exc = new Float32Array(SUB);
    const g = (lags ? FCB_GAIN_V : FCB_GAIN_UV)[fcbIdx];
    for (let i = 0; i < SUB; i++) {
      exc[i] = pulses[i] * g;
      if (basis) exc[i] += gains[acbIdx][0] * basis[i] + gains[acbIdx][1] * basis[SUB + i];
    }
    this.acb.copyWithin(0, SUB, STATE_LEN - SUB);
    this.acb.set(exc, STATE_LEN - 2 * SUB);
    this.weightedError(at, a, w, exc);
    return { pulses, fcbIdx, acbIdx };
  }

  /**
   * Weighted difference between the input and the synthesis of `exc`. With an
   * excitation it also advances the filter memories.
   */
  private weightedError(at: number, a: Float32Array, w: { num: Float64Array; den: Float64Array }, exc: Float32Array | null): Float64Array {
    const y = new Float64Array(N + SUB);
    const e = new Float64Array(N + SUB);
    const z = new Float64Array(N + SUB);
    y.set(this.synth);
    e.set(this.errMem);
    z.set(this.werrMem);
    for (let n = N; n < N + SUB; n++) {
      let v = exc ? exc[n - N] : 0;
      for (let k = 1; k <= N; k++) v -= a[k] * y[n - k];
      y[n] = v;
      e[n] = this.input[at + n - N] - v;
      let r = e[n];
      for (let k = 1; k <= N; k++) r += w.num[k] * e[n - k] - w.den[k] * z[n - k];
      z[n] = r;
    }
    if (exc) {
      this.synth.set(y.subarray(SUB));
      this.errMem.set(e.subarray(SUB));
      this.werrMem.set(z.subarray(SUB));
    }
    return z.slice(N);
  }
}

function dot(a: ArrayLike<number>, b: ArrayLike<number>): number {
  let s = 0;
  for (let i = 0; i < a.length; i++) s += a[i] * b[i];
  return s;
}

/**
 * Places `count` unit pulses to match `x` through the response `h`, writing
 * them to `out`; returns the best common gain.
 */
function searchPulses(x: Float64Array, h: Float64Array, count: number, out: Int32Array): number {
  const phi = new Float64Array(SUB * SUB);
  for (let d = 0; d < SUB; d++) {
    let acc = 0;
    for (let j = SUB - 1, n = 0; j >= d; j--, n++) {
      acc += h[n] * h[n + d];
      phi[j * SUB + j - d] = phi[(j - d) * SUB + j] = acc;
    }
  }
  const d = new Float64Array(SUB);
  for (let i = 0; i < SUB; i++) for (let n = i; n < SUB; n++) d[i] += x[n] * h[n - i];
  const sign = Float64Array.from(d, (v) => (v < 0 ? -1 : 1));
  const cross = new Float64Array(SUB); // correlation of each position with the pulses so far
  let num = 0;
  let den = 1e-20;
  const add = () => {
    let best = -1;
    let pos = 0;
    for (let i = 0; i < SUB; i++) {
      const c = num + Math.abs(d[i]);
      const q = (c * c) / (den + phi[i * SUB + i] + 2 * sign[i] * cross[i]);
      if (q > best) { best = q; pos = i; }
    }
    move(pos, 1);
    return pos;
  };
  const move = (pos: number, dir: 1 | -1) => {
    const s = sign[pos] * dir;
    den += phi[pos * SUB + pos] + 2 * s * cross[pos];
    num += dir * Math.abs(d[pos]);
    for (let i = 0; i < SUB; i++) cross[i] += s * phi[pos * SUB + i];
    out[pos] += s;
  };
  const placed: number[] = [];
  for (let k = 0; k < count; k++) placed.push(add());
  // Give every pulse one chance to move now that the others are in place.
  if (count > 1) for (let k = 0; k < count; k++) { move(placed[k], -1); placed[k] = add(); }
  return num / den;
}

/** Nearest frame level and shape for four subframe energies (mean squares). */
function quantizeEnergy(energy: number[]): NonNullable<FrameParams['nrg']> {
  const cc = ccTables();
  const db = energy.map((e) => Math.min(0, 10 * Math.log10(e + 3.1622776e-9)) * 16384);
  const mean = db.reduce((s, x) => s + x, 0) / 4;
  const top = cc.nrgresGain(4).length - 2;
  const main = Math.max(0, Math.min(top, Math.round((mean + 85 * 16384) / cc.nrgStep(2))));
  let shape = 0;
  let best = Infinity;
  for (let s = 0; s < cc.nrgresShape(4).length - 1; s++) {
    const r = reconstructNrg(main, s, 4);
    const e = db.reduce((acc, x, i) => acc + (x - r[i]) ** 2, 0);
    if (e < best) { best = e; shape = s; }
  }
  return { main, shape, dbQ14: reconstructNrg(main, shape, 4) };
}
