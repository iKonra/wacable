/**
 * Writes MLow frame parameters to the range-coded stream: the exact inverse of
 * frame-params.ts. Models ported from meowcaller (MIT).
 */
import { RangeEncoder } from './range-coder';
import { ccTables, lsfTables, pitchTables } from './tables';
import { fcbGainModel, FRAME_LEN, lagDeltaModel, maxPulses, Predictor, pulseTotalCum, splitBase, voicingModel } from './frame-params';

export interface FrameParams {
  voiced: number;
  grid: number;
  stage2: ArrayLike<number>;
  interpol: number;
  /** signed pulse count at each of the 320 positions */
  pulses: Int32Array;
  fcbIdx: ArrayLike<number>;
  /** unvoiced: residual energy indices */
  nrg?: { main: number; shape: number; dbQ14: ArrayLike<number> };
  /** voiced: adaptive codebook and lags */
  pitch?: { acbIdx: ArrayLike<number>; contour: number; blockLags: ArrayLike<number> };
}

function writeLsf(enc: RangeEncoder, st: Predictor, rate: number, frame: number, p: FrameParams): void {
  const t = lsfTables();
  enc.cdf(p.voiced, t.select[voicingModel(frame, st.voiced)]);
  const same = st.advance(frame, p.voiced);
  enc.cdf(p.grid, (same ? t.gridCond : t.grid)[p.voiced]);
  t.stage2[p.voiced][rate][p.grid].forEach((cdf, k) => enc.cdf(p.stage2[k], cdf));
  enc.cdf(p.interpol, t.extra);
}

function writeSplit(enc: RangeEncoder, count: number, max: number, first: number): void {
  const hi = Math.min(count, max);
  const lo = Math.max(count - max, 0);
  if (lo !== hi) enc.cdf(first - lo, ccTables().split(count), lo - splitBase(count), hi - lo + 2);
}

function writePulses(enc: RangeEncoder, rate: number, numSub: number, p: FrameParams): number[] {
  const cc = ccTables();
  const len = FRAME_LEN / numSub;
  const max = maxPulses(rate);
  const counts = Array.from({ length: numSub }, (_, sf) =>
    p.pulses.subarray(sf * len, (sf + 1) * len).reduce((a, x) => a + Math.abs(x), 0));
  const total = counts.reduce((a, x) => a + x, 0);

  if (rate) enc.cdf(total, cc.nPulses[1 + p.voiced]);
  else enc.encode(total ? pulseTotalCum(total - 1, max) : 0, pulseTotalCum(total, max), pulseTotalCum(max, max));
  if (total === 0) return counts;

  const perSf = max / numSub;
  if (numSub === 2) {
    writeSplit(enc, total, perSf, counts[0]);
  } else {
    const half = counts[0] + counts[1];
    writeSplit(enc, total, perSf * 2, half);
    if (half > 0) writeSplit(enc, half, perSf, counts[0]);
    if (half < total) writeSplit(enc, total - half, perSf, counts[2]);
  }

  const signs: number[] = [];
  for (let sf = 0; sf < numSub; sf++) {
    let left = len;
    let remaining = counts[sf];
    let at = 0;
    for (let i = 0; i < len; i++) {
      const v = p.pulses[sf * len + i];
      for (let k = 0; k < Math.abs(v); k++) {
        const octet = (left + 7) >> 3;
        const run = k === 0 ? i - at : 0;
        enc.cdf(run, cc.runlen(octet, remaining--), octet * 8 - left, left + 1);
        left -= run;
        at = i;
      }
      if (v) signs.push(v > 0 ? 1 : 0);
    }
  }
  for (let i = 0; i < signs.length; i += 15) {
    const chunk = signs.slice(i, i + 15);
    enc.rawSymbol(chunk.reduce((a, b) => a * 2 + b, 0), chunk.length);
  }
  return counts;
}

function writeGains(enc: RangeEncoder, numSub: number, counts: number[], p: FrameParams): void {
  const cc = ccTables();
  const nrg = p.nrg!;
  enc.cdf(nrg.main, cc.nrgresGain(numSub));
  enc.cdf(nrg.shape, cc.nrgresShape(numSub));
  counts.forEach((n, sf) => { if (n > 0) enc.cdf(p.fcbIdx[sf], ...fcbGainModel(numSub, n, nrg.dbQ14[sf])); });
}

function writePitch(enc: RangeEncoder, st: Predictor, rate: number, numSub: number, counts: number[], p: FrameParams): void {
  const cc = ccTables();
  const t = pitchTables();
  const { acbIdx, contour, blockLags } = p.pitch!;
  let gain = 0;
  counts.forEach((n, sf) => {
    enc.cdf(acbIdx[sf], cc.acbGain(!!rate, st.acbGain));
    st.acbGain = acbIdx[sf];
    const [w0, w1] = cc.acbWeights(!!rate, acbIdx[sf]);
    gain += w0 + 2 * w1;
    if (n === 0) return;
    if (st.fcbGain < 0) enc.cdf(p.fcbIdx[sf], cc.fcbGainV);
    else enc.cdf(p.fcbIdx[sf], ...cc.fcbGainVDelta(st.fcbGain));
    st.fcbGain = p.fcbIdx[sf];
  });

  const { blocks, seglens } = t.blocksegs[contour];
  const sym = t.blocksegs2idx[contour] - 1;
  if (st.lagBlock < 0) {
    enc.cdf(sym, t.blocksegIdxCmf);
  } else {
    const [lo, hi] = t.firstblockRange[blocks[0]];
    enc.cdf(blocks[0], t.blockTransitionCmf[st.lagBlock]);
    enc.cdf(sym - lo, t.blocksegIdxCmf, lo, hi - lo + 2);
  }
  const deltaCmf = t.deltaLagCmfs[lagDeltaModel(Math.trunc(gain / numSub))];
  let b = 0;
  blocks.forEach((block, seg) => {
    const lag = blockLags[b];
    const jump = block - st.lagBlock;
    if (seg === 0 && (st.lagBlock < 0 || jump < -1 || jump > 2)) {
      enc.encode(lag - block * 64, lag - block * 64 + 1, 64);
    } else {
      const base = block * 64 - st.lagIdx;
      enc.cdf(lag - st.lagIdx - base, deltaCmf, base + 127, 65);
    }
    st.lagIdx = lag;
    st.lagBlock = block;
    b += seglens[seg];
  });
}

/** One 60 ms payload from its three frames; null when the parameters cannot be coded. */
export function writePacket(toc: number, frames: FrameParams[]): Uint8Array | null {
  const rate = (toc >> 2) & 1;
  const numSub = rate ? 2 : 4;
  const enc = new RangeEncoder(1024);
  const st = new Predictor();
  frames.forEach((p, f) => {
    writeLsf(enc, st, rate, f, p);
    const counts = writePulses(enc, rate, numSub, p);
    if (p.voiced) writePitch(enc, st, rate, numSub, counts, p);
    else writeGains(enc, numSub, counts, p);
  });
  enc.done();
  if (enc.error) return null;
  const out = new Uint8Array(1 + enc.length);
  out[0] = toc;
  out.set(enc.bytes().subarray(0, enc.length), 1);
  return out;
}
