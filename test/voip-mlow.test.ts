// MLow: the decoder against frames sent by real phones and the reference
// decoder's output, the bitstream writer byte for byte, and the encoder by
// decoding what it produces.
import { test } from 'vitest';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createMlowCodec, AUDIO_FRAME_SAMPLES, MlowDecoder, MlowEncoder } from '../src/voip';
import { parseToc, splitContainer } from '../src/voip/mlow/decoder';
import { Predictor, readGains, readLsf, readPitch, readPulses } from '../src/voip/mlow/frame-params';
import { writePacket, type FrameParams } from '../src/voip/mlow/frame-writer';
import { RangeDecoder } from '../src/voip/mlow/range-coder';

const fixture = (name: string) => fs.readFileSync(new URL(`./fixtures/voip/${name}`, import.meta.url));
const kat = JSON.parse(fixture('mlow.json').toString('utf8'));
const frames: Buffer[] = kat.frames.map((h: string) => Buffer.from(h, 'hex'));
const speech = frames.filter((f) => !(f[0] & 0x80) && f[0] & 0x42);

function correlation(a: ArrayLike<number>, b: ArrayLike<number>, delay = 0): number {
  let ab = 0, aa = 0, bb = 0;
  for (let i = delay; i < a.length; i++) { ab += a[i] * b[i - delay]; aa += a[i] ** 2; bb += b[i - delay] ** 2; }
  return ab / Math.sqrt(aa * bb + 1e-20);
}
const bestCorrelation = (out: ArrayLike<number>, input: ArrayLike<number>) =>
  Math.max(...Array.from({ length: 260 }, (_, d) => correlation(out, input, d)));
const rms = (x: ArrayLike<number>) => Math.sqrt(Array.from(x).reduce((s, v) => s + v * v, 0) / x.length);

function roundTrip(pcm: Float32Array): Float32Array {
  const enc = new MlowEncoder(), dec = new MlowDecoder();
  const out = new Float32Array(pcm.length);
  for (let at = 0; at < pcm.length; at += 960) out.set(dec.decode(enc.encode(pcm.subarray(at, at + 960))), at);
  assert.equal(dec.corrupt, 0);
  return out;
}

/** A voice-like signal: a gliding glottal pulse train through three formants. */
function voice(packets: number): Float32Array {
  const out = new Float32Array(packets * 960);
  const formants = [[700, 80], [1220, 90], [2600, 120]].map(([hz, bw]) => {
    const r = Math.exp((-Math.PI * bw) / 16000);
    return { b: 2 * r * Math.cos((2 * Math.PI * hz) / 16000), c: -r * r, y1: 0, y2: 0 };
  });
  let phase = 0;
  for (let i = 0; i < out.length; i++) {
    phase += (120 + 30 * Math.sin((2 * Math.PI * i) / 16000)) / 16000;
    let x = 0;
    if (phase >= 1) { phase -= 1; x = 1; }
    for (const f of formants) { const y = x + f.b * f.y1 + f.c * f.y2; f.y2 = f.y1; f.y1 = y; out[i] += y; }
  }
  const scale = 0.1 / rms(out);
  return out.map((v) => v * scale);
}

test('first byte: rate, duration, activity and plain Opus', () => {
  const pick = (b: number) => { const t = parseToc(b); return [t.stdOpus, t.sid, t.active, t.frameMs, t.lowRate]; };
  assert.deepEqual(pick(0x50), [false, false, true, 60, false]);
  assert.deepEqual(pick(0x54), [false, false, true, 60, true]);
  assert.deepEqual(pick(0x90), [false, true, false, 60, false]);
  assert.equal(parseToc(0xc8).stdOpus, true);
  assert.deepEqual(splitContainer(Buffer.from([0x92, 2, 1, 0x90, 0x10]))!.map((f) => [...f]), [[0x90], [0x10]]);
  assert.equal(splitContainer(Buffer.from([0x92, 2, 9, 0x90])), null);
});

test('frame parameters match the reference decoder', () => {
  const open = (h: string) => {
    const dec = new RangeDecoder(Buffer.from(h, 'hex').subarray(1));
    const st = new Predictor();
    return { dec, st, lsf: readLsf(dec, st, 0, 0) };
  };
  for (const r of kat.lsf) {
    const { lsf } = open(r.frame);
    assert.deepEqual([lsf.voiced, lsf.grid, [...lsf.stage2], lsf.interpol], [r.stage1, r.grid, r.stage2, r.extra]);
  }
  for (const r of kat.pulses) {
    const { dec, lsf } = open(r.frame);
    const p = readPulses(dec, 0, lsf.voiced, 4);
    const want = new Int32Array(320);
    for (const x of r.pulses) want[x.pos] = x.val;
    assert.deepEqual([[...p.perSubframe], [...p.pulses]], [r.subfr, [...want]]);
  }
  for (const r of kat.gains) {
    const { dec, lsf } = open(r.frame);
    const g = readGains(dec, 4, readPulses(dec, 0, lsf.voiced, 4).perSubframe);
    assert.deepEqual([[...g.nrgDbQ14], [...g.fcbIdx]], [r.gain_q, r.nrg_res]);
  }
  for (const r of kat.pitch) {
    const { dec, st, lsf } = open(r.frame);
    const g = readPitch(dec, st, 0, 4, readPulses(dec, 0, lsf.voiced, 4).perSubframe);
    assert.deepEqual([g.lag, g.contour, [...g.acbIdx], [...g.fcbIdx], [...g.blockLags.slice(0, 4)]], [r.lag, r.contour, r.gain_idx, r.filt_idx, r.int_lag_q6]);
  }
});

test('speech from real phones decodes to the reference audio', () => {
  const raw = fixture('mlow-reference.s16le'); // packets 100 and on
  const want = Float32Array.from({ length: raw.length >> 1 }, (_, i) => raw.readInt16LE(i * 2) / 32768);
  const dec = new MlowDecoder();
  const out: number[] = [];
  frames.forEach((f, i) => { const pcm = dec.decode(f); if (i >= 100) out.push(...pcm); });
  assert.equal(out.length, want.length);
  assert.ok(rms(want) > 0.005, 'the reference has speech in it');
  assert.ok(correlation(out, want) > 0.95, `correlation ${correlation(out, want)}`);
  assert.deepEqual([dec.corrupt, dec.unsupported], [0, 0]);
});

test('re-encoding the parameters of real frames gives the same bytes', () => {
  assert.ok(speech.length > 20);
  for (const f of speech) {
    const rate = (f[0] >> 2) & 1;
    const numSub = rate ? 2 : 4;
    const dec = new RangeDecoder(f.subarray(1));
    const st = new Predictor();
    const params: FrameParams[] = [];
    for (let i = 0; i < 3; i++) {
      const lsf = readLsf(dec, st, rate, i);
      const p = readPulses(dec, rate, lsf.voiced, numSub);
      if (lsf.voiced) {
        const pitch = readPitch(dec, st, rate, numSub, p.perSubframe);
        params.push({ ...lsf, pulses: p.pulses, fcbIdx: pitch.fcbIdx, pitch });
      } else {
        const g = readGains(dec, numSub, p.perSubframe);
        params.push({ ...lsf, pulses: p.pulses, fcbIdx: g.fcbIdx, nrg: { main: g.main, shape: g.shape, dbQ14: g.nrgDbQ14 } });
      }
    }
    const got = Buffer.from(writePacket(f[0], params)!);
    assert.deepEqual(got.subarray(0, f.length), f); // the coder may leave trailing zero bytes
    assert.ok(got.subarray(f.length).every((b) => b === 0));
  }
});

test('encoder: voice and tones survive the round trip at a phone-like bitrate', () => {
  const input = voice(25);
  const enc = new MlowEncoder();
  let bytes = 0;
  for (let at = 0; at < input.length; at += 960) bytes += enc.encode(input.subarray(at, at + 960)).length;
  assert.ok(bytes / 25 < 160, `${bytes / 25} bytes per packet`);
  const out = roundTrip(input);
  assert.ok(bestCorrelation(out, input) > 0.8, `voice ${bestCorrelation(out, input)}`);
  const level = rms(out) / rms(input);
  assert.ok(level > 0.7 && level < 1.4, `level ${level}`);

  const tone = Float32Array.from({ length: 15 * 960 }, (_, i) => 0.3 * Math.sin((2 * Math.PI * 440 * i) / 16000));
  assert.ok(bestCorrelation(roundTrip(tone), tone) > 0.98);
});

test('encoder: silence stays quiet and small; any input gives a decodable packet', () => {
  const enc = new MlowEncoder();
  assert.ok(enc.encode(new Float32Array(960)).length < 24);
  assert.ok(rms(roundTrip(new Float32Array(960 * 5))) < 1e-3);
  assert.throws(() => enc.encode(new Float32Array(100)), RangeError);

  let seed = 7;
  const rnd = () => ((seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff) * 2 - 1;
  const n = 960 * 8;
  const make = (f: (i: number) => number) => Float32Array.from({ length: n }, (_, i) => f(i));
  const inputs = {
    noise: make(rnd),
    'full-scale square': make((i) => (i % 50 < 25 ? 1 : -1)),
    clicks: make((i) => (i % 701 === 0 ? 1 : 0)),
    dc: make(() => 0.9),
    'on and off': make((i) => (i % 1500 < 400 ? rnd() : 0)),
    'out of range': make((i) => [NaN, Infinity, -Infinity, 5][i % 4]),
    'high tone': make((i) => Math.sin(i * 3.1))
  };
  for (const [name, pcm] of Object.entries(inputs)) assert.ok(roundTrip(pcm).every(Number.isFinite), name);
});

test('decoder: damaged and truncated packets never throw', () => {
  const dec = new MlowDecoder();
  let seed = 3;
  const rnd = (n: number) => (seed = (seed * 1103515245 + 12345) & 0x7fffffff) % n;
  for (let round = 0; round < 300; round++) {
    const f = Buffer.from(speech[rnd(speech.length)].subarray(0, 1 + rnd(140)));
    if (f.length > 1) f[1 + rnd(f.length - 1)] ^= 1 << rnd(8);
    if (round % 10 === 0) for (let i = 1; i < f.length; i++) f[i] = rnd(256);
    if (round % 7 === 0) f[0] = 0x54;
    assert.ok(dec.decode(f).every((v) => Math.abs(v) <= 1));
  }
});

test('codec: 16-bit frames both ways; plain Opus is reported once', () => {
  const codec = createMlowCodec();
  const pcm = Int16Array.from({ length: AUDIO_FRAME_SAMPLES }, (_, i) => Math.round(9000 * Math.sin(i / 6)));
  assert.equal(codec.decode(codec.encode(pcm)).length, AUDIO_FRAME_SAMPLES);
  const opus = Buffer.from([0xc8, 1, 2, 3]);
  assert.throws(() => codec.decode(opus), /cannot decode/);
  assert.ok(codec.decode(opus).every((s) => s === 0));
});
