/**
 * Comfort noise added to the decoded excitation: shaped against the voiced
 * spectrum, and filling the gaps between pulses when unvoiced.
 * Ported from meowcaller (MIT).
 */
const MAX_SF = 160;
const CORR = 3;
const DCT = 16;
const V_GAIN = 0.35;
const UV_GAIN = 0.8;
const COEF_MA_V = [0.25, -0.496, 0.25];

export const sigmoid = (x: number): number => (x > 80 ? 1 : x < -80 ? 0 : 1 / (1 + Math.exp(-x)));

/** 0..1 measure of how many pulses the frame spends (more pulses, less postprocessing). */
export const normalizedBitrate = (pulses: number, frameLen: number): number =>
  sigmoid(1.4 * Math.log2((pulses * frameLen) / 320 + 1) - 6.5);

const dct = Array.from({ length: CORR }, (_, j) =>
  Float64Array.from({ length: DCT }, (_, i) => Math.cos((j * (0.5 + i) * Math.PI) / DCT) / 4));

const energy = (x: Float32Array, l: number) => { let s = 0; for (let i = 0; i < l; i++) s += x[i] * x[i]; return s; };

function shapingFilter(c: Float64Array): number[] {
  const c0 = c[0] + 1e-30;
  const inv = 1 / c0;
  let r2 = c[2] * inv;
  let r1 = c[1] / (c0 * (1 + r2));
  for (let iter = 0; iter < 2; iter++) {
    const v0 = 1 + r1 * r1 + r2 * r2;
    const v1 = r1 + r1 * r2;
    const d0 = (-2 / v0) * r1;
    const d1 = (-2 / v0) * r2;
    const e1 = v0 * inv * c[1] - v1;
    const e2 = v0 * inv * c[2] - r2;
    const a0 = 2 * r1 + v0 * d0;
    const a1 = 2 * r2 + v0 * d1;
    const b0 = 1 + r2 + v1 * d0;
    const b1 = r1 + v1 * d1;
    const c_0 = r2 * d0;
    const c_1 = 1 + r2 * d1;
    const rr00 = a0 * a0 + b0 * b0 + c_0 * c_0;
    const rr01 = a0 * a1 + b0 * b1 + c_0 * c_1;
    const rr11 = a1 * a1 + b1 * b1 + c_1 * c_1;
    const re0 = b0 * e1 + c_0 * e2;
    const re1 = b1 * e1 + c_1 * e2;
    const det = rr00 * rr11 - rr01 * rr01;
    if (det < 1e-4) break;
    r1 += (rr11 * re0 - rr01 * re1) / det;
    r2 += (rr00 * re1 - rr01 * re0) / det;
  }
  const sc = Math.sqrt(c0 / (1 + r1 * r1 + r2 * r2));
  return [sc, sc * r1, sc * r2];
}

/** 3-tap FIR; `st` holds the last two inputs, newest first. */
function ma2(x: Float32Array, l: number, b: ArrayLike<number>, st: Float32Array, y: Float32Array): void {
  let x1 = st[0];
  let x2 = st[1];
  for (let i = 0; i < l; i++) {
    const v = x[i];
    y[i] = b[0] * v + b[1] * x1 + b[2] * x2;
    x2 = x1;
    x1 = v;
  }
  st[0] = x1;
  st[1] = x2;
}

export interface NoiseInput {
  exc: Float32Array;
  len: number;
  voiced: boolean;
  pulses: number;
  residualEnergy: number;
  fcbGain: number;
  lsf: ArrayLike<number>;
  bitrate: number;
}

export class NoiseGenerator {
  envSmooth = 0;
  envLast = 0;
  outUv = new Float32Array(2);
  outV = new Float32Array(2);
  corr = new Float32Array(CORR);
  shape = new Float32Array(2);
  prevVoiced = false;
  sinceUnvoiced = 0;
  seed = 0;

  private random(noise: Float32Array, l: number): void {
    const sc = 8.1e-10;
    for (let i = 0; i < l; i += 4) {
      this.seed = (907633515 + Math.imul(this.seed, 196314165)) | 0;
      for (let k = 0; k < 4; k++) noise[i + k] = sc * (this.seed << (8 * k));
    }
  }

  private envelope(x: Float32Array, l: number, coef: number, env: Float32Array): void {
    const c = coef * coef;
    let state = (this.envSmooth + 1e-8) ** 2;
    for (let i = 0; i < l; i += 2) {
      state = c * state + (1 - c) * (x[i] * x[i] + x[i + 1] * x[i + 1]);
      env[i] = env[i + 1] = Math.sqrt(state);
    }
    this.envSmooth = env[l - 1];
  }

  private decayingEnvelope(l: number, coef: number, env: Float32Array): void {
    let v = this.envSmooth + 1e-8;
    for (let i = 0; i < l; i += 2) {
      v *= coef;
      env[i] = env[i + 1] = v;
    }
    this.envSmooth = env[l - 1];
  }

  private voicedNoise(p: NoiseInput, env: Float32Array, uv: Float32Array): Float32Array {
    const { exc, len: l } = p;
    const c = new Float64Array(CORR);
    const coef = l === MAX_SF ? 0.4 : 0.16;
    let corr0 = 0;
    for (let i = 0; i < CORR; i++) {
      let acc = i === 0 ? 1e-12 : 0;
      for (let k = 0; k < l - i; k++) acc += exc[k] * exc[k + i];
      if (i === 0) corr0 = acc;
      this.corr[i] += coef * (acc - this.corr[i]);
    }
    const scale = (V_GAIN * V_GAIN * corr0) / this.corr[0];
    for (let i = 0; i < CORR; i++) c[i] = this.corr[i] * scale * (i ? 2 : 1);

    // Target spectrum: the mirror image of the excitation's.
    const spec = Float64Array.from({ length: DCT }, (_, i) => c[0] * dct[0][i] + c[1] * dct[1][i] + c[2] * dct[2][i]);
    const top = Math.max(...spec) * 1.5;
    const tgt = new Float64Array(CORR);
    for (let j = 0; j < CORR; j++) for (let i = 0; i < DCT; i++) tgt[j] += dct[j][i] * (top - spec[i]);

    const noise = new Float32Array(MAX_SF);
    this.random(noise, l);
    if (!this.prevVoiced) this.envSmooth = this.envLast;
    this.envelope(exc, l, 0.95, env);
    for (let i = 0; i < l; i++) noise[i] *= env[i];
    const inv = 1 / (energy(noise, l) + 1e-12);
    for (let j = 0; j < CORR; j++) tgt[j] *= inv;
    const shaped = new Float32Array(MAX_SF);
    ma2(noise, l, shapingFilter(tgt), this.shape, shaped);

    if (!this.prevVoiced) {
      this.random(uv, l);
      let v = this.envLast;
      for (let i = 0; i < l; i++) uv[i] *= v *= 0.99;
    }
    this.envLast = env[l - 1];
    return shaped;
  }

  /** Fills `uv`; returns the pulse-to-residual energy ratio. */
  private unvoicedNoise(p: NoiseInput, env: Float32Array, uv: Float32Array): number {
    const { exc, len: l } = p;
    this.corr.fill(0);
    this.shape.fill(0);
    let ratio = 0;
    let tgt = p.residualEnergy;
    if (p.pulses > 0) {
      ratio = energy(exc, l) / (p.residualEnergy + 1e-20);
      const hard = 10 + 20 * p.bitrate;
      tgt = (p.residualEnergy * Math.log(Math.exp(hard * (1 - ratio)) + 1)) / hard;
      this.envelope(exc, l, 0.995, env);
    } else {
      this.decayingEnvelope(l, 0.995, env);
    }
    tgt = tgt / l + 1e-30;

    // Level = f + g·env[i], continuous with the previous subframe where possible.
    const nrgEnv = energy(env, l) / l;
    let f = Math.sqrt(tgt);
    let g = Math.sqrt(tgt / nrgEnv);
    const ge = g * env[0];
    const last = this.envLast;
    if (last < Math.min(f, ge)) {
      if (f < ge) g = 0; else f = 0;
    } else if (last > Math.max(f, ge)) {
      if (f > ge) g = 0; else f = 0;
    } else {
      let mean = 0;
      for (let i = 0; i < l; i++) mean += env[i];
      mean /= l;
      const a = nrgEnv + env[0] * env[0] - 2 * mean * env[0];
      const b = 2 * last * (mean - env[0]);
      const disc = b * b - 4 * a * (last * last - tgt);
      if (disc < 1e-35 || a < 1e-25) {
        f = g = 0;
      } else {
        const root = Math.sqrt(disc);
        g = (-b + root) / (2 * a);
        f = last - env[0] * g;
        if (f < 0) { g = (-b - root) / (2 * a); f = last - env[0] * g; }
      }
    }

    this.random(uv, l);
    const cap = p.pulses > 0 ? p.fcbGain * 0.5 : Infinity;
    for (let i = 0; i < l; i++) uv[i] = p.pulses > 0 && exc[i] !== 0 ? 0 : uv[i] * Math.min(f + g * env[i], cap);
    this.envLast = Math.min(f + g * env[l - 1], cap);
    return ratio;
  }

  /** One-pole high-pass on the unvoiced part, added to `out`. */
  private addUnvoiced(uv: Float32Array, l: number, lsf: ArrayLike<number>, ratio: number, out: Float32Array): void {
    const lsfHz = (16000 * (lsf[0] + lsf[1])) / (4 * Math.PI);
    const minHz = lsfHz * 3 * sigmoid(0.2 / (lsf[1] - lsf[0] + 1e-30) - 3);
    const hz = Math.min(Math.max(800 * Math.min(0.6 + 0.4 * ratio, 1), minHz), 1500);
    const c = (6 * hz) / 16000;
    const g = (1 - 0.5 * c) * UV_GAIN;
    let x1 = this.outUv[0];
    let y = this.outUv[1];
    for (let i = 0; i < l; i++) {
      y = g * (uv[i] - x1) + (1 - c) * y;
      x1 = uv[i];
      out[i] += y;
    }
    this.outUv[0] = x1;
    this.outUv[1] = y;
  }

  generate(p: NoiseInput): Float32Array {
    const l = p.len;
    const env = new Float32Array(MAX_SF);
    const uv = new Float32Array(MAX_SF);
    const out = new Float32Array(MAX_SF);
    let ratio = 1;
    let v = new Float32Array(MAX_SF);
    if (p.voiced) v = this.voicedNoise(p, env, uv) as Float32Array<ArrayBuffer>;
    else ratio = this.unvoicedNoise(p, env, uv);
    if (this.prevVoiced || p.voiced) ma2(v, l, COEF_MA_V, this.outV, out);
    if (this.sinceUnvoiced < 2 || !p.voiced) this.addUnvoiced(uv, l, p.lsf, ratio, out);
    else this.outUv.fill(0);
    this.prevVoiced = p.voiced;
    this.sinceUnvoiced = p.voiced ? this.sinceUnvoiced + 1 : 0;
    return out;
  }
}
