/**
 * Line spectral frequencies: dequantization, stabilization and conversion to a
 * prediction filter. Ported from meowcaller (MIT).
 */
import { lsfTables, matTransMul, LPC_ORDER } from './tables';

const N = LPC_ORDER;

/** Pushes neighbouring LSFs apart until every gap is at least `minDist`, in place. */
export function stabilizeLsf(lsf: Float32Array, minDist: ArrayLike<number>): void {
  const gap = new Float64Array(N + 1);
  gap[0] = lsf[0] - minDist[0];
  for (let i = 1; i < N; i++) gap[i] = lsf[i] - lsf[i - 1] - minDist[i];
  gap[N] = Math.PI - lsf[N - 1] - minDist[N];
  for (let loop = 0; loop < 1000; loop++) {
    let sel = 0;
    for (let i = 1; i <= N; i++) if (gap[i] < gap[sel]) sel = i;
    if (gap[sel] >= 0) break;
    const d = loop * 9.5367431640625e-7 - gap[sel];
    gap[sel] += d;
    if (sel === 0) gap[1] -= d;
    else if (sel === N) gap[N - 1] -= d;
    else { gap[sel - 1] -= d / 2; gap[sel + 1] -= d / 2; }
  }
  let run = 0;
  for (let i = 0; i < N; i++) {
    run += gap[i] + minDist[i];
    lsf[i] = run;
  }
}

function weights(lsf: ArrayLike<number>): Float64Array {
  const inv = (g: number) => (g > 0.0009999999 ? 1 / g : 999.9999);
  const gaps = Array.from({ length: N + 1 }, (_, k) =>
    inv((k === N ? Math.PI : lsf[k]) - (k === 0 ? 0 : lsf[k - 1])));
  return Float64Array.from({ length: N }, (_, k) => gaps[k] + gaps[k + 1]);
}

/** The frame's LSFs from its quantization indices; grid 16 predicts from `prev`. */
export function reconstructLsf(voiced: number, lowRate: number, grid: number, stage2: ArrayLike<number>, prev: Float32Array | null): Float32Array {
  const t = lsfTables();
  const levels = t.stage2Levels[voiced][lowRate][grid];
  const resid = Float32Array.from({ length: N }, (_, k) => levels[k][stage2[k]] || 0);
  const out = new Float32Array(N);
  if (grid === 16) {
    const mean = t.mean[voiced];
    const base = Float32Array.from({ length: N }, (_, k) => {
      const p = prev ? prev[k] : 0;
      return p + t.regCond[voiced] * (mean[k] - p);
    });
    const w = weights(base);
    const d = matTransMul(t.rotCond[voiced][lowRate], resid);
    for (let k = 0; k < N; k++) out[k] = base[k] + d[k] / Math.sqrt(w[k]);
  } else {
    const d = matTransMul(t.we[voiced][grid], resid);
    for (let k = 0; k < N; k++) out[k] = 2 * t.cbHalf[voiced][grid][k] + d[k];
  }
  stabilizeLsf(out, t.minDist[1 - voiced]);
  return out;
}

/** Prediction filter A(z), a[0] = 1, from LSFs in radians. */
export function lsfToLpc(lsf: ArrayLike<number>): Float32Array {
  const half = N / 2;
  const poly = (parity: number) => {
    const out = new Float64Array(half + 1);
    out[0] = 1;
    out[1] = -2 * Math.cos(lsf[parity]);
    for (let k = 1; k < half; k++) {
      const c = -2 * Math.cos(lsf[2 * k + parity]);
      out[k + 1] = 2 * out[k - 1] + c * out[k];
      for (let n = k; n > 1; n--) out[n] += out[n - 2] + c * out[n - 1];
      out[1] += c;
    }
    return out;
  };
  const p = poly(0);
  const q = poly(1);
  const a = new Float32Array(N + 1);
  a[0] = 1;
  for (let k = 0; k < half; k++) {
    const pt = p[k + 1] + p[k];
    const qt = q[k + 1] - q[k];
    a[k + 1] = 0.5 * (pt + qt);
    a[N - k] = 0.5 * (pt - qt);
  }
  return a;
}
