/**
 * Audio codecs for calls. The default is MLow, WhatsApp's own codec, in plain
 * TypeScript (see mlow/). Plain Opus is available for peers that accept 8 kHz
 * audio; it comes from an optional package, loaded on first use:
 *
 *   npm install opusscript        # WebAssembly, no build step
 *   npm install @discordjs/opus   # native, faster
 *
 * PCM everywhere is 16 kHz mono signed 16-bit, in 60 ms frames (960 samples).
 */
import { MlowDecoder } from './mlow/decoder';
import { MlowEncoder } from './mlow/encoder';

export const AUDIO_SAMPLE_RATE = 16_000;
export const AUDIO_FRAME_MS = 60;
export const AUDIO_FRAME_SAMPLES = (AUDIO_SAMPLE_RATE * AUDIO_FRAME_MS) / 1000;

export interface AudioCodec {
  readonly name: string;
  /** one frame of AUDIO_FRAME_SAMPLES samples → one payload */
  encode(pcm: Int16Array): Uint8Array;
  /** one payload → PCM (any length; usually one frame) */
  decode(payload: Uint8Array): Int16Array;
  close?(): void;
}

export class CodecUnavailableError extends Error {
  readonly code = 'CODEC_UNAVAILABLE';
  constructor(message: string) {
    super(message);
    this.name = 'CodecUnavailableError';
  }
}

/** A new MLow codec instance (each call needs its own: the codec keeps state). */
export function createMlowCodec(): AudioCodec {
  const encoder = new MlowEncoder();
  const decoder = new MlowDecoder();
  return {
    name: 'mlow',
    encode: (pcm) => encoder.encode(Float32Array.from(pcm, (s) => s / 32768)),
    decode: (payload) => {
      const before = decoder.unsupported;
      const pcm = Int16Array.from(decoder.decode(payload), (s) => Math.max(-32768, Math.min(32767, Math.round(s * 32768))));
      // Say so once; later frames of the same kind just play as silence.
      if (!before && decoder.unsupported) throw new Error(`the peer sends audio MLow cannot decode here (first byte 0x${payload[0].toString(16)})`);
      return pcm;
    }
  };
}

const toBuffer = (pcm: Int16Array) => Buffer.from(pcm.buffer, pcm.byteOffset, pcm.byteLength);
const toPcm = (b: Uint8Array): Int16Array => {
  const copy = Buffer.from(b); // aligned copy
  return new Int16Array(copy.buffer, copy.byteOffset, copy.byteLength >> 1);
};

async function optionalImport(name: string): Promise<any | null> {
  try {
    const mod = await import(name);
    return mod && mod.default ? mod.default : mod;
  } catch {
    return null;
  }
}

/**
 * A new Opus codec instance (each call needs its own: Opus keeps state).
 * Tries `@discordjs/opus`, then `opusscript`.
 */
export async function loadOpusCodec(bitrate = 24_000): Promise<AudioCodec> {
  const discord = await optionalImport('@discordjs/opus');
  if (discord && discord.OpusEncoder) {
    const enc = new discord.OpusEncoder(AUDIO_SAMPLE_RATE, 1);
    try { enc.setBitrate(bitrate); } catch { /* older versions */ }
    return {
      name: 'opus (@discordjs/opus)',
      encode: (pcm) => enc.encode(toBuffer(pcm)),
      decode: (payload) => toPcm(enc.decode(Buffer.from(payload)))
    };
  }
  const OpusScript = await optionalImport('opusscript');
  if (OpusScript) {
    const app = OpusScript.Application ? OpusScript.Application.VOIP : 2048;
    const enc = new OpusScript(AUDIO_SAMPLE_RATE, 1, app, { wasm: true });
    try { enc.setBitrate(bitrate); } catch { /* optional */ }
    return {
      name: 'opus (opusscript)',
      encode: (pcm) => enc.encode(toBuffer(pcm), pcm.length),
      decode: (payload) => toPcm(enc.decode(Buffer.from(payload))),
      close: () => { try { enc.delete(); } catch { /* already freed */ } }
    };
  }
  throw new CodecUnavailableError('no Opus codec installed: run `npm install opusscript` (or @discordjs/opus)');
}
