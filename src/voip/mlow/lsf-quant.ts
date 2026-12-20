/** LPC analysis, LPC → LSF, and the two-stage LSF quantizer (encoder side). */
import { lsfTables, matTransMul, LPC_ORDER } from './tables';
import { reconstructLsf } from './lsf-synth';

const N = LPC_ORDER;

/** Levinson-Durbin on a windowed, lag-smoothed autocorrelation; a[0] = 1. */
export function lpcFromSignal(x: ArrayLike<number>): Float64Array {
  const len = x.length;
  const w = Float64Array.from({ length: len }, (_, i) => x[i] * Math.sin((Math.PI * (i + 0.5)) / len));
  const r = new Float64Array(N + 1);
  for (let k = 0; k <= N; k++) {
    for (let i = k; i < len; i++) r[k] += w[i] * w[i - k];
    r[k] *= Math.exp(-0.5 * ((2 * Math.PI * 40 * k) / 16000) ** 2); // 40 Hz bandwidth expansion
  }
  r[0] = r[0] * 1.0001 + 1e-9;
  let a = new Float64Array(N + 1);
  a[0] = 1;
  let err = r[0];
  for (let i = 1; i <= N; i++) {
    let acc = r[i];
    for (let j = 1; j < i; j++) acc += a[j] * r[i - j];
    const k = -acc / err;
    const next = Float64Array.from(a);
    for (let j = 1; j < i; j++) next[j] = a[j] + k * a[i - j];
    next[i] = k;
    a = next;
    err *= 1 - k * k;
  }
  return a;
}

/** Line spectral frequencies in radians, ascending; null if the filter has no clean set of roots. */
export function lpcToLsf(a: ArrayLike<number>): Float64Array | null {
  const half = N / 2;
  // Sum and difference polynomials with their trivial roots divided out.
  const p = new Float64Array(half + 1);
  const q = new Float64Array(half + 1);
  p[0] = q[0] = 1;
  for (let i = 1; i <= half; i++) {
    p[i] = a[i] + a[N + 1 - i] - p[i - 1];
    q[i] = a[i] - a[N + 1 - i] + q[i - 1];
  }
  const at = (c: Float64Array, w: number) => {
    let s = c[half] / 2;
    for (let i = 0; i < half; i++) s += c[i] * Math.cos((half - i) * w);
    return s;
  };
  const roots: number[] = [];
  const GRID = 512;
  for (const c of [p, q]) {
    let prev = at(c, 0);
    for (let g = 1; g <= GRID; g++) {
      const w = (g * Math.PI) / GRID;
      const cur = at(c, w);
      if (prev * cur < 0) {
        let lo = w - Math.PI / GRID;
        let hi = w;
        for (let it = 0; it < 20; it++) {
          const mid = (lo + hi) / 2;
          if (at(c, mid) * prev > 0) lo = mid; else hi = mid;
        }
        roots.push((lo + hi) / 2);
      }
      prev = cur;
    }
  }
  return roots.length === N ? Float64Array.from(roots).sort() : null;
}

function sqrtWeights(lsf: ArrayLike<number>): Float64Array {
  const gap = (a: number, b: number) => 1 / Math.max(b - a, 0.001);
  return Float64Array.from({ length: N }, (_, i) =>
    Math.sqrt(gap(i ? lsf[i - 1] : 0, lsf[i]) + gap(lsf[i], i < N - 1 ? lsf[i + 1] : Math.PI)));
}

export interface QuantizedLsf { grid: number; stage2: Int32Array; lsf: Float32Array }

/**
 * Rate-distortion search over the 16 centroids, plus prediction from `prev`
 * when the stream allows it.
 */
export function quantizeLsf(lsf: ArrayLike<number>, voiced: number, prev: Float32Array | null, conditional: boolean): QuantizedLsf {
  const t = lsfTables();
  const step = t.qstep[voiced][0];
  const lambda = 0.1155 * step * step; // slope of the uniform quantizer's D(R)
  const gridBits = (conditional ? t.bitsCond : t.bits)[voiced];
  let best: { grid: number; stage2: Int32Array } | null = null;
  let bestCost = Infinity;
  for (let grid = 0; grid < (conditional && prev ? 17 : 16); grid++) {
    let target: Float32Array;
    if (grid === 16) {
      const base = Float64Array.from({ length: N }, (_, k) => prev![k] + t.regCond[voiced] * (t.mean[voiced][k] - prev![k]));
      const w = sqrtWeights(base);
      const rot = t.rotCond[voiced][0];
      target = new Float32Array(N);
      for (let j = 0; j < N; j++) {
        let acc = 0;
        for (let i = 0; i < N; i++) acc += rot[j * N + i] * (lsf[i] - base[i]) * w[i];
        target[j] = acc;
      }
    } else {
      const half = t.cbHalf[voiced][grid];
      target = matTransMul(t.wie[voiced][grid], Float32Array.from({ length: N }, (_, i) => lsf[i] - 2 * half[i]));
    }
    const levels = t.stage2Levels[voiced][0][grid];
    const bits = t.stage2Bits[voiced][0][grid];
    const stage2 = new Int32Array(N);
    let cost = lambda * gridBits[grid];
    for (let k = 0; k < N && cost < bestCost; k++) {
      let c = Infinity;
      for (let q = 0; q < levels[k].length; q++) {
        const d = target[k] - levels[k][q];
        const cq = d * d + lambda * bits[k][q];
        if (cq < c) { c = cq; stage2[k] = q; }
      }
      cost += c;
    }
    if (cost < bestCost) { bestCost = cost; best = { grid, stage2 }; }
  }
  const b = best!;
  return { ...b, lsf: reconstructLsf(voiced, 0, b.grid, b.stage2, prev) };
}
