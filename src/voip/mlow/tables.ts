/**
 * MLow probability models and codebooks, expanded once from the packed seeds.
 * Ported from meowcaller (MIT).
 */
import zlib from 'node:zlib';
import { CC_SEED, LSF_SEED, PITCH_SEED } from './seeds';
import { ACBG_LR_DCMF, ACBG_LR_Q14, NRGRES_GAIN2_DCMF, NRGRES_SHAPE2_DCMF } from './constants';
import { RangeDecoder } from './range-coder';

export const LPC_ORDER = 16;
const CENTROIDS = 16;

const lazy = <T>(make: () => T): (() => T) => {
  let v: T | undefined;
  return () => (v === undefined ? (v = make()) : v);
};

// --- seed parsing (protobuf wire format) ---------------------------------

interface Field { value: number; bytes: Uint8Array }

function parseSeed(b64: string): (id: number) => Field {
  const b = zlib.inflateSync(Buffer.from(b64, 'base64'));
  const fields = new Map<number, Field>();
  let i = 0;
  const varint = () => {
    let v = 0;
    for (let mul = 1; i < b.length; mul *= 128) {
      const c = b[i++];
      v += (c & 0x7f) * mul;
      if (!(c & 0x80)) break;
    }
    return v;
  };
  while (i < b.length) {
    const key = varint();
    const value = varint();
    let bytes = new Uint8Array(0);
    if ((key & 7) === 2) { bytes = new Uint8Array(b.subarray(i, i + value)); i += value; }
    fields.set(key >>> 3, { value, bytes });
  }
  return (id) => {
    const f = fields.get(id);
    if (!f) throw new Error(`mlow: table seed is missing field ${id}`);
    return f;
  };
}

function varints(b: Uint8Array): number[] {
  const out: number[] = [];
  let v = 0;
  let mul = 1;
  for (const c of b) {
    v += (c & 0x7f) * mul;
    mul *= 128;
    if (!(c & 0x80)) { out.push(v); v = 0; mul = 1; }
  }
  return out;
}

const zigzag = (n: number) => (n % 2 ? -(n + 1) / 2 : n / 2);

function floats(b: Uint8Array): Float32Array {
  const view = new DataView(b.buffer, b.byteOffset, b.byteLength);
  return Float32Array.from({ length: b.length >> 2 }, (_, i) => view.getFloat32(i * 4, true));
}

/** Expands a byte-packed distribution (square roots of the weights) to a 15-bit cumulative one. */
export function dcmfToCmf(dcmf: Uint8Array): Uint16Array {
  const n = dcmf.length;
  const weights = Array.from(dcmf, (x) => Math.min((x + 1) * (x + 1), 65535));
  const sum = weights.reduce((a, x) => a + x, 0);
  const cmf = new Uint16Array(n + 1);
  for (let i = 0; i < n; i++) cmf[i + 1] = cmf[i] + Math.floor((weights[i] * (32767 - n)) / sum) + 1;
  return cmf;
}

function chunks(b: Uint8Array, step: number): Uint16Array[] {
  const out: Uint16Array[] = [];
  for (let i = 0; i + step <= b.length; i += step) out.push(dcmfToCmf(b.subarray(i, i + step)));
  return out;
}

/** Cost in bits of each symbol of a cumulative distribution. */
export function cmfToBits(cmf: ArrayLike<number>): Float32Array {
  const n = cmf.length - 1;
  return Float32Array.from({ length: n }, (_, i) => -Math.log2((cmf[i + 1] - cmf[i]) / cmf[n]));
}

// --- fixed-point helpers (SILK) -------------------------------------------

const smlawb = (a: number, b: number, c: number) => a + Math.floor((b * ((c << 16) >> 16)) / 65536);

function lin2log(x: number): number {
  const lz = Math.clz32(x);
  const rot = (24 - lz) & 31;
  const u = x >>> 0;
  const frac = (rot === 0 ? u : (u >>> rot) | (u << (32 - rot))) & 0x7f;
  return smlawb(frac, frac * (128 - frac), 179) + ((31 - lz) << 7);
}

function log2lin(x: number): number {
  if (x < 0) return 0;
  if (x >= 3967) return 0x7fffffff;
  const out = Math.pow(2, x >> 7);
  const frac = x & 0x7f;
  const inner = smlawb(frac, frac * (128 - frac), -174);
  return x < 2048 ? out + ((out * inner) >> 7) : out + Math.floor(out / 128) * inner;
}

const SIGM_SLOPE = [237, 153, 73, 30, 12, 7];
const SIGM_POS = [16384, 23955, 28861, 31213, 32178, 32548];
const SIGM_NEG = [16384, 8812, 3906, 1554, 589, 219];

function sigmQ15(x: number): number {
  if (x < 0) {
    const v = -x;
    return v >= 192 ? 0 : SIGM_NEG[v >> 5] - SIGM_SLOPE[v >> 5] * (v & 31);
  }
  return x >= 192 ? 32767 : SIGM_POS[x >> 5] + SIGM_SLOPE[x >> 5] * (x & 31);
}

const ONE_Q31 = 0x80000000;
/** floor(a * b / 2^31) for 0 <= a, b <= 2^31, without losing bits */
function mulQ31(a: number, b: number): number {
  const ah = Math.floor(a / 65536);
  const al = a - ah * 65536;
  return Math.floor((ah * b + Math.floor((al * b) / 65536)) / 32768);
}

function pdfToCmf(pdf: number[]): Uint16Array {
  const n = pdf.length;
  const sum = pdf.reduce((a, x) => a + x, 0);
  const cmf = new Uint16Array(n + 1);
  for (let i = 0; i < n; i++) cmf[i + 1] = cmf[i] + Math.floor((pdf[i] * (32767 - n)) / sum) + 1;
  return cmf;
}

// --- gains and pulses -----------------------------------------------------

export const MAX_PULSES_PER_SF = 40;
const RUNLEN_STEP = 8;
const NUM_RUNLEN = 20;

const stirling = (n: number) =>
  n === 0 ? 0 : ((n << 1) + 1) * (lin2log(n) << 7) - 47274 * n + 43442 + Math.trunc(47274 / (12 * n));

function splitProb(k: number, n: number): number {
  const tmp = stirling(n) - stirling(k) - stirling(n - k) - n * 32768;
  return tmp === 0 ? 1 << 30 : Math.floor((1 << 30) / log2lin(-tmp >> 8));
}

function splitCmf(numPulses: number): Uint16Array {
  const min = Math.max(0, numPulses - MAX_PULSES_PER_SF * 2);
  const p: number[] = [];
  for (let k = min; k <= numPulses - min; k++) p.push(splitProb(k, numPulses));
  return pdfToCmf(p);
}

function runlenCmf(ms: number, nump: number): Uint16Array {
  const CAP = 2147376274;
  const logOut = nump > ms
    ? lin2log(Math.floor((nump << 10) / ms)) - 1280
    : -(lin2log(Math.floor((ms << 10) / nump)) - 1280);
  const scale = 36000 - ((10000 * sigmQ15((logOut >> 2) + 146)) >> 15);
  let longer = ONE_Q31;
  const p: number[] = [];
  for (let s = 1; s <= ms; s++) {
    const tmp = ONE_Q31 - Math.floor(ONE_Q31 / (ms - s + 1));
    let p1 = tmp;
    for (let r = 0; r < nump - 1; r++) p1 = mulQ31(p1, tmp);
    p1 = Math.min(ONE_Q31 - p1, CAP);
    p1 = ONE_Q31 - log2lin(((scale * (lin2log(ONE_Q31 - p1) - 3968)) >> 15) + 3968);
    p1 = Math.min(p1, CAP);
    p.push(mulQ31(longer, p1));
    longer = mulQ31(longer, ONE_Q31 - p1);
  }
  return pdfToCmf(p);
}

/** A window into a shared cumulative table: pass to RangeDecoder.cdf / RangeEncoder.cdf. */
export type CdfWindow = [cdf: Uint16Array, start: number, n: number];

export interface CcTables {
  nrgresGain(numSubframes: number): Uint16Array;
  nrgresShape(numSubframes: number): Uint16Array;
  fcbgOffset(table: number, bucket: number, minOffset: number): CdfWindow;
  /** adaptive-codebook gain model, conditioned on the previous index (-1 = none) */
  acbGain(lowRate: boolean, prev: number): Uint16Array;
  acbWeights(lowRate: boolean, idx: number): [number, number];
  fcbGainV: Uint16Array;
  fcbGainVDelta(prev: number): CdfWindow;
  nrgStep(cfg: number): number;
  gainRecon(fourSubframes: boolean, idx: number): number;
  nPulses: Uint16Array[];
  split(total: number): Uint16Array;
  /** run-length model for `octet` * 8 remaining positions and `count` remaining pulses */
  runlen(octet: number, count: number): Uint16Array;
}

export const ccTables = lazy((): CcTables => {
  const f = parseSeed(CC_SEED);
  const gain2 = dcmfToCmf(NRGRES_GAIN2_DCMF);
  const shape2 = dcmfToCmf(NRGRES_SHAPE2_DCMF);
  const gain4 = dcmfToCmf(f(1).bytes);
  const shape4 = dcmfToCmf(f(2).bytes);
  const offsets = chunks(f(3).bytes, 176);
  const acbHr = chunks(f(4).bytes, 16);
  const acbLr = chunks(ACBG_LR_DCMF, 16);
  const vDelta = dcmfToCmf(f(6).bytes);
  const hrQ14 = varints(f(7).bytes).map(zigzag);
  const reconBase = f(8).value;
  const rb = f(9).bytes;
  const recon = new DataView(rb.buffer, rb.byteOffset, rb.byteLength);
  const reconAt = (addr: number) => {
    const off = addr - reconBase;
    return off >= 0 && off % 2 === 0 && off + 1 < rb.length ? recon.getInt16(off, true) : 0;
  };
  const splits = new Map<number, Uint16Array>();
  const runs = new Map<number, Uint16Array>();
  const memo = (m: Map<number, Uint16Array>, key: number, make: () => Uint16Array) => {
    let v = m.get(key);
    if (!v) m.set(key, (v = make()));
    return v;
  };
  const EMPTY = new Uint16Array(0);
  return {
    nrgresGain: (n) => (n === 2 ? gain2 : gain4),
    nrgresShape: (n) => (n === 2 ? shape2 : shape4),
    fcbgOffset: (table, bucket, min) => [offsets[table * 4 + bucket], min, 92],
    acbGain: (low, prev) => (low ? acbLr : acbHr)[prev + 1],
    acbWeights: (low, i) => (low ? [ACBG_LR_Q14[i * 2], ACBG_LR_Q14[i * 2 + 1]] : [hrQ14[i * 2], hrQ14[i * 2 + 1]]),
    fcbGainV: dcmfToCmf(f(5).bytes),
    fcbGainVDelta: (prev) => [vDelta, 33 - prev, 35],
    nrgStep: (cfg) => reconAt(reconBase + cfg * 2),
    gainRecon: (four, idx) => reconAt((four ? 0xf35f0 : 0xf3970) + idx * 2),
    nPulses: [dcmfToCmf(f(10).bytes), dcmfToCmf(f(11).bytes), dcmfToCmf(f(12).bytes)],
    split: (n) => (n < 1 || n >= MAX_PULSES_PER_SF * 4 ? EMPTY : memo(splits, n, () => splitCmf(n))),
    runlen: (o, c) => (o < 1 || o > NUM_RUNLEN || c < 1 || c > MAX_PULSES_PER_SF
      ? EMPTY
      : memo(runs, o * 64 + c, () => runlenCmf(o * RUNLEN_STEP, c)))
  };
});

// --- pitch ----------------------------------------------------------------

export interface BlockSeg { blocks: number[]; seglens: number[] }

export interface PitchTables {
  blocksegs: BlockSeg[];
  /** contour index → 1-based position in the lag distribution */
  blocksegs2idx: Uint8Array;
  blocksegIdxCmf: Uint16Array;
  deltaLagCmfs: Uint16Array[];
  blocksegsIx: Array<[number, number]>;
  firstblockRange: Array<[number, number]>;
  blockTransitionCmf: Uint16Array[];
}

const pairs = (b: Uint8Array) =>
  Array.from({ length: b.length >> 1 }, (_, i): [number, number] => [b[2 * i], b[2 * i + 1]]);

export const pitchTables = lazy((): PitchTables => {
  const f = parseSeed(PITCH_SEED);
  const dec = new RangeDecoder(f(1).bytes);
  const blocksegs = Array.from({ length: 217 }, () => {
    const seg: BlockSeg = { blocks: [], seglens: [] };
    const len = dec.uniform(6) + 1;
    for (let j = 0; j < len; j++) {
      seg.blocks.push(dec.uniform(9));
      seg.seglens.push(dec.uniform(4) + 1);
    }
    return seg;
  });
  return {
    blocksegs,
    blocksegs2idx: f(2).bytes,
    blocksegsIx: pairs(f(3).bytes),
    firstblockRange: pairs(f(4).bytes),
    blocksegIdxCmf: dcmfToCmf(f(5).bytes),
    deltaLagCmfs: chunks(f(6).bytes, 319),
    blockTransitionCmf: chunks(f(7).bytes, 9)
  };
});

// --- LSF ------------------------------------------------------------------

type PerVoicing<T> = T[]; // [unvoiced, voiced]

export interface LsfTables {
  select: Uint16Array[];
  /** grid CDFs, [unvoiced, voiced]; `cond` when the previous frame had the same voicing */
  grid: PerVoicing<Uint16Array>;
  gridCond: PerVoicing<Uint16Array>;
  extra: Uint16Array;
  /** [voiced][lowRate][grid][coef] */
  stage2: Uint16Array[][][][];
  stage2Bits: Float32Array[][][][];
  stage2Levels: Float32Array[][][][];
  minQi: Int8Array[][][];
  maxQi: Int8Array[][][];
  qstep: Float32Array[];
  mean: PerVoicing<Float32Array>;
  minDist: PerVoicing<Float32Array>;
  regCond: Float32Array;
  /** half of each first-stage centroid */
  cbHalf: Float32Array[][];
  cInv: PerVoicing<Float32Array>;
  cbCinv: Float32Array[][];
  /** 16×16, row-major; `we` maps stage-2 residuals to LSFs, `wie` back */
  we: Float32Array[][];
  wie: Float32Array[][];
  rotCond: Float32Array[][];
  bits: PerVoicing<Float32Array>;
  bitsCond: PerVoicing<Float32Array>;
}

const CB_MIN = [-0.5873778, -0.24721986];
const CB_SCALE = [1.3145164e-5, 7.226229e-6];
const CINV_MIN = [-3.5960955e-5, -2.778548e-5];
const CINV_SCALE = [1.8589316e-9, 1.2180106e-9];
const ROT_MIN = [-0.9124832, -0.8455929];
const ROT_SCALE = [0.006554049, 0.0069253775];
const ROT_COND_MIN = [-0.67291605, -0.8248211];
const ROT_COND_SCALE = [0.0052386564, 0.0064186584];
/** stage-2 step multiplier for frames predicted from the previous one */
export const QSTEP_COND_MULT = 0.9;

/** y = cᵀ·x for a row-major 16×16 matrix */
export function matTransMul(c: ArrayLike<number>, x: ArrayLike<number>): Float32Array {
  const y = new Float64Array(LPC_ORDER);
  for (let j = 0; j < LPC_ORDER; j++) for (let i = 0; i < LPC_ORDER; i++) y[i] += c[j * LPC_ORDER + i] * x[j];
  return Float32Array.from(y);
}

function laroia(lsf: Float32Array): Float64Array {
  const inv = new Float64Array(LPC_ORDER + 1);
  inv[0] = 1 / Math.max(lsf[0], 1e-3);
  for (let i = 1; i < LPC_ORDER; i++) inv[i] = 1 / Math.max(lsf[i] - lsf[i - 1], 1e-3);
  inv[LPC_ORDER] = 1 / Math.max(Math.PI - lsf[LPC_ORDER - 1], 1e-3);
  return Float64Array.from({ length: LPC_ORDER }, (_, i) => inv[i] + inv[i + 1]);
}

export const lsfTables = lazy((): LsfTables => {
  const f = parseSeed(LSF_SEED);
  const N = LPC_ORDER;
  const slices = (a: number[], n: number) =>
    Array.from({ length: a.length / n }, (_, i) => Uint16Array.from(a.slice(i * n, (i + 1) * n)));
  const fslices = (a: Float32Array, n: number) =>
    Array.from({ length: a.length / n }, (_, i) => a.slice(i * n, (i + 1) * n));

  const grid = slices(varints(f(9).bytes), 17);
  const gridCond = slices(varints(f(10).bytes), 18);
  const mean = fslices(floats(f(13).bytes), N);
  const qstep = fslices(floats(f(16).bytes), 2);
  const rot8 = f(1).bytes;
  const rotCond8 = f(2).bytes;
  const cb16 = varints(f(7).bytes);
  const cinv16 = varints(f(8).bytes);

  const t: LsfTables = {
    select: slices(varints(f(11).bytes), 3),
    grid, gridCond,
    extra: Uint16Array.from(varints(f(12).bytes).slice(0, 3)),
    stage2: [], stage2Bits: [], stage2Levels: [], minQi: [], maxQi: [],
    qstep, mean,
    minDist: fslices(floats(f(14).bytes), 17),
    regCond: floats(f(15).bytes),
    cbHalf: [], cInv: [], cbCinv: [], we: [], wie: [], rotCond: [],
    bits: grid.map(cmfToBits), bitsCond: gridCond.map(cmfToBits)
  };

  for (let v = 0; v < 2; v++) {
    const cInv = new Float32Array(N * N);
    for (let i = 0, p = v * 136; i < N; i++) {
      for (let j = 0; j <= i; j++) cInv[i * N + j] = cInv[j * N + i] = CINV_MIN[v] + CINV_SCALE[v] * cinv16[p++];
    }
    t.cInv.push(cInv);
    const cbHalf: Float32Array[] = [];
    const cbCinv: Float32Array[] = [];
    const we: Float32Array[] = [];
    const wie: Float32Array[] = [];
    for (let c = 0; c < CENTROIDS; c++) {
      const lsf = Float32Array.from({ length: N }, (_, i) => CB_MIN[v] + cb16[(v * CENTROIDS + c) * N + i] * CB_SCALE[v] + mean[v][i]);
      cbHalf.push(lsf.map((x) => x * 0.5));
      cbCinv.push(matTransMul(cInv, lsf));
      const w = laroia(lsf).map(Math.sqrt);
      const a = new Float32Array(N * N);
      const b = new Float32Array(N * N);
      for (let i = 0; i < N; i++) {
        for (let j = 0; j < N; j++) {
          const r = ROT_MIN[v] + rot8[((v * CENTROIDS + c) * N + i) * N + j] * ROT_SCALE[v];
          a[i * N + j] = r / w[j];
          b[j * N + i] = r * w[j];
        }
      }
      we.push(a);
      wie.push(b);
    }
    t.cbHalf.push(cbHalf);
    t.cbCinv.push(cbCinv);
    t.we.push(we);
    t.wie.push(wie);
    t.rotCond.push([0, 1].map((lr) =>
      Float32Array.from({ length: N * N }, (_, i) => ROT_COND_MIN[v] + rotCond8[(v * 2 + lr) * N * N + i] * ROT_COND_SCALE[v])));
  }

  const levels8 = f(3).bytes;
  const dcmfs = f(4).bytes;
  const minQi = new Int8Array(f(5).bytes);
  const maxQi = new Int8Array(f(6).bytes);
  let ptr = 0;
  for (let v = 0, p = 0; v < 2; v++) {
    const cdf: Uint16Array[][][] = [];
    const bits: Float32Array[][][] = [];
    const lev: Float32Array[][][] = [];
    const lo: Int8Array[][] = [];
    const hi: Int8Array[][] = [];
    for (let lr = 0; lr < 2; lr++) {
      cdf.push([]); bits.push([]); lev.push([]); lo.push([]); hi.push([]);
      for (let c = 0; c <= CENTROIDS; c++, p += N) {
        const step = qstep[v][lr] * (c === CENTROIDS ? QSTEP_COND_MULT : 1);
        const mins = minQi.slice(p, p + N);
        const maxs = maxQi.slice(p, p + N);
        const rows = Array.from(mins, (min, i) => {
          const n = maxs[i] - min + 1;
          const cmf = dcmfToCmf(dcmfs.subarray(ptr, ptr + n));
          const l = Float32Array.from({ length: n }, (_, q) => (-0.45 + 0.0034478905 * levels8[ptr + q] + q + min) * step);
          ptr += n;
          return { cmf, l };
        });
        cdf[lr].push(rows.map((r) => r.cmf));
        bits[lr].push(rows.map((r) => cmfToBits(r.cmf)));
        lev[lr].push(rows.map((r) => r.l));
        lo[lr].push(mins);
        hi[lr].push(maxs);
      }
    }
    t.stage2.push(cdf);
    t.stage2Bits.push(bits);
    t.stage2Levels.push(lev);
    t.minQi.push(lo);
    t.maxQi.push(hi);
  }
  if (ptr !== levels8.length || ptr !== dcmfs.length) throw new Error('mlow: corrupt LSF table seed');
  return t;
});
