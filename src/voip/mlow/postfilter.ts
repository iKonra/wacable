/**
 * Decoder postfilters: a pitch-tracking high-pass per 20 ms frame and a
 * harmonic comb per packet. Ported from meowcaller (MIT).
 */
import { FRAME_LEN } from './frame-params';

// --- high-pass ------------------------------------------------------------

const EMPH = 0.995;

function highPassCoefs(maf: number, arf: number[], arr: number[], f: number): { ma: number[]; ar: number[] } {
  const cosApprox = (x: number) => 1 - 0.5 * x * x;
  const ma1 = -2 * cosApprox(2 * Math.PI * maf * f);
  const far = arf[0] * f + arf[1] * f * f;
  const rar = arr[0] * f + arr[1] * f * f;
  const ar1 = -2 * cosApprox(2 * Math.PI * far) * (1 + rar);
  const ar2 = 1 + 2 * rar + rar * rar;
  const sc = (1 - ar1 + ar2) / (2 - ma1);
  return { ma: [sc, ma1 * sc, sc], ar: [1, ar1, ar2] };
}

/** Fixed-corner high-pass; the encoder uses it on its input too. */
export const cornerHighPass = (hz: number) =>
  highPassCoefs(0.1, [0.728508218, 0.476039848], [-4.363803713, 8.441854006], Math.min(Math.max(hz, 5), 1500) / 16000);

/** Second-order filter; state is [x1, x2, y1, y2]. */
export function arma2(x: ArrayLike<number>, n: number, c: { ma: ArrayLike<number>; ar: ArrayLike<number> }, st: Float32Array, out: Float32Array): void {
  let [x1, x2, y1, y2] = st;
  for (let i = 0; i < n; i++) {
    const v = x[i];
    const y = c.ma[0] * v + c.ma[1] * x1 + c.ma[2] * x2 - c.ar[1] * y1 - c.ar[2] * y2;
    x2 = x1; x1 = v;
    y2 = y1; y1 = y;
    out[i] = y;
  }
  st.set([x1, x2, y1, y2]);
}

const ramp = Float32Array.from({ length: FRAME_LEN }, (_, i) => Math.cos(((i + 1) * Math.PI) / (2 * (FRAME_LEN + 1))) ** 2);

export class HighPassPostfilter {
  emph1 = 0;
  emph2 = 0;
  state = new Float32Array(4);
  lag = -1;
  prevX = new Float32Array(FRAME_LEN);
  coefs: { ma: ArrayLike<number>; ar: ArrayLike<number> } = { ma: [0, 0, 0], ar: [0, 0, 0] };

  private setLag(lag: number): void {
    this.lag = lag;
    this.coefs = lag > 0
      ? highPassCoefs(0.1, [0.608057355, 0.070939485], [-2.187380512, 2.291030664], 1 / lag)
      : cornerHighPass(50);
  }

  /** Filters `sig` in place. `lag` is the frame's mean pitch lag, 0 when unvoiced. */
  process(sig: Float32Array, lag: number): void {
    const n = sig.length;
    const x = new Float32Array(n);
    let y = this.emph1;
    for (let i = 0; i < n; i++) x[i] = y = sig[i] + EMPH * y;
    this.emph1 = y;

    let old: Float32Array | null = null;
    if (this.lag < 0) {
      this.setLag(lag);
    } else if (lag > 1.25 * this.lag || 1.25 * lag < this.lag) {
      old = new Float32Array(n);
      arma2(x, n, this.coefs, this.state, old);
      this.setLag(lag);
      arma2(this.prevX, n, this.coefs, this.state, new Float32Array(n)); // settle the new filter
    } else if (lag !== this.lag) {
      this.setLag(lag);
    }
    this.prevX.set(x);
    const out = new Float32Array(n);
    arma2(x, n, this.coefs, this.state, out);
    if (old) for (let i = 0; i < n; i++) out[i] += (old[i] - out[i]) * ramp[i];

    let prev = this.emph2;
    for (let i = 0; i < n; i++) { sig[i] = out[i] - EMPH * prev; prev = out[i]; }
    this.emph2 = prev;
  }
}

// --- harmonic comb --------------------------------------------------------

const BLOCK = 40;
const TAPS = 8; // each side of the low-pass
const MAX_LAG = 320;
const MIN_LAG = 32;
/** output delay of the comb filter, samples */
export const COMB_DELAY = BLOCK + TAPS;

const filterIndex = (lag: number) => Math.floor(2500 / Math.max(lag + 30, 80)) - Math.floor(2500 / MAX_LAG);

const lowPass: Float64Array[] = [];
for (let lag = MIN_LAG; lag <= MAX_LAG; lag++) {
  const ix = filterIndex(lag);
  if (lowPass[ix]) continue;
  const wc = Math.min(((2 * Math.PI) / lag) * 6.3, Math.PI / 4);
  const h = new Float64Array(2 * TAPS + 1);
  h[TAPS] = wc;
  for (let i = 1; i <= TAPS; i++) {
    h[TAPS + i] = h[TAPS - i] = (Math.cos((i * 0.5 * Math.PI) / (TAPS + 1)) / i) * Math.sin(wc * i);
  }
  const sum = h.reduce((a, b) => a + b, 0);
  lowPass[ix] = h.map((v) => v / sum);
}

export class HarmonicPostfilter {
  /** last 360 samples of the previous packets, then the current one */
  private comb = new Float32Array(MAX_LAG + BLOCK + FRAME_LEN * 6);
  /** comb-minus-input signal, with 16 samples of history in front */
  private diff = new Float32Array(2 * TAPS + BLOCK);
  private kernel = new Float64Array(2 * TAPS + 1);
  private lag = 0;
  private active = false;

  private filtered(n: number, i: number): number {
    const c = 2 * TAPS + i;
    if (i >= n) return 0;
    let acc = 0;
    for (let k = 0; k <= 2 * TAPS; k++) acc += this.kernel[k] * this.diff[c - k];
    return acc;
  }

  private block(x: Float32Array, at: number, ahead: number, lag: number, strengthScale: number): void {
    const { comb, diff } = this;
    const cx = MAX_LAG + at;
    const both = new Float64Array(BLOCK);
    let xy = 0;
    if (lag > 0) {
      // Samples one period ahead, as far as the packet reaches; the current one beyond.
      const have = Math.min(BLOCK, Math.max(0, ahead - lag));
      for (let i = 0; i < BLOCK; i++) {
        both[i] = comb[cx + i - lag] + comb[cx + i + (i < have ? lag : 0)];
        xy += comb[cx + i] * both[i];
      }
    }
    let n = 0;
    if (xy > 0) {
      let xx = 0;
      let yy = 0;
      for (let i = 0; i < BLOCK; i++) { xx += comb[cx + i] ** 2; yy += both[i] ** 2; }
      let s = (0.5 * xy) / Math.max(xx, yy / 4);
      s *= (1 - 0.0579 * ((lag - MIN_LAG) / (MAX_LAG - MIN_LAG))) * 0.6438;
      for (let i = 0; i < BLOCK; i++) diff[2 * TAPS + i] = s * (0.5 * both[i] - comb[cx + i]);
      const h = lowPass[filterIndex(lag)];
      for (let k = 0; k < h.length; k++) this.kernel[k] = h[k] * strengthScale;
      n = BLOCK;
    } else {
      diff.fill(0, 2 * TAPS);
      if (this.active) n = 2 * TAPS; // ring out the last kernel
    }
    for (let i = 0; i < BLOCK; i++) x[at + i] = this.filtered(n, i) + comb[cx - TAPS + i];
    this.active = xy > 0;
    diff.copyWithin(0, BLOCK);
  }

  /** Filters a whole packet in place; `lags` has one entry per 40 samples. */
  process(x: Float32Array, lags: ArrayLike<number>, bitrate: number): void {
    const n = x.length;
    const hist = MAX_LAG + BLOCK;
    this.comb.set(x, hist);
    for (let b = 0; b < lags.length; b++) {
      this.block(x, b * BLOCK, BLOCK + n - b * BLOCK, this.lag, 1 - 0.4734 * bitrate);
      this.lag = Math.round(lags[b]);
    }
    this.comb.copyWithin(0, n, n + hist);
  }
}
