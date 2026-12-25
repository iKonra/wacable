/**
 * The Signal wire messages, encoded by hand (a few dozen lines instead of
 * a protobuf runtime). Fields are written in field-number order, exactly as
 * protobuf encoders do, so the bytes match other implementations.
 *
 *   WhisperMessage        { 1 ephemeralKey, 2 counter, 3 previousCounter, 4 ciphertext }
 *   PreKeyWhisperMessage  { 1 preKeyId, 2 baseKey, 3 identityKey, 4 message,
 *                           5 registrationId, 6 signedPreKeyId }
 *   SenderKeyMessage     { 1 id, 2 iteration, 3 ciphertext }
 *   SenderKeyDistributionMessage { 1 id, 2 iteration, 3 chainKey, 4 signingKey }
 */

export interface WhisperMessage {
  ephemeralKey: Buffer;
  counter: number;
  previousCounter: number;
  ciphertext: Buffer;
}

export interface PreKeyWhisperMessage {
  preKeyId?: number;
  baseKey: Buffer;
  identityKey: Buffer;
  message: Buffer;
  registrationId?: number;
  signedPreKeyId: number;
}

export interface SenderKeyMessage {
  id: number;
  iteration: number;
  ciphertext: Buffer;
}

export interface SenderKeyDistributionMessage {
  id: number;
  iteration: number;
  chainKey: Buffer;
  signingKey: Buffer;
}

class Writer {
  private readonly parts: number[] = [];
  private readonly chunks: Buffer[] = [];

  private flush(): void {
    if (this.parts.length) {
      this.chunks.push(Buffer.from(this.parts));
      this.parts.length = 0;
    }
  }

  varint(value: number): this {
    if (!Number.isInteger(value) || value < 0 || value > 0xffffffff) throw new RangeError(`invalid uint32: ${value}`);
    while (value > 0x7f) {
      this.parts.push((value % 0x80) | 0x80);
      value = Math.floor(value / 0x80);
    }
    this.parts.push(value);
    return this;
  }

  uint32(field: number, value: number | undefined): this {
    if (value === undefined || value === null) return this;
    return this.varint(field << 3).varint(value);
  }

  bytes(field: number, value: Uint8Array | undefined): this {
    if (value === undefined || value === null) return this;
    this.varint((field << 3) | 2).varint(value.length);
    this.flush();
    this.chunks.push(Buffer.from(value));
    return this;
  }

  finish(): Buffer {
    this.flush();
    return Buffer.concat(this.chunks);
  }
}

type Field = number | Buffer;

function decodeFields(buf: Uint8Array): Map<number, Field> {
  const fields = new Map<number, Field>();
  let pos = 0;
  const varint = (): number => {
    let result = 0;
    let mul = 1;
    for (let i = 0; i < 10; i++) {
      if (pos >= buf.length) throw new Error('truncated protobuf varint');
      const byte = buf[pos++]!;
      // values above 2^53 cannot come from a valid Signal message; keep the low bits sane
      if (i < 8) result += (byte & 0x7f) * mul;
      mul *= 0x80;
      if (!(byte & 0x80)) return result;
    }
    throw new Error('invalid protobuf varint');
  };
  while (pos < buf.length) {
    const tag = varint();
    const field = Math.floor(tag / 8);
    const wire = tag & 7;
    switch (wire) {
      case 0:
        fields.set(field, varint() % 0x100000000);
        break;
      case 1:
        pos += 8;
        break;
      case 2: {
        const len = varint();
        if (pos + len > buf.length) throw new Error('truncated protobuf field');
        fields.set(field, Buffer.from(buf.subarray(pos, pos + len)));
        pos += len;
        break;
      }
      case 5:
        pos += 4;
        break;
      default:
        throw new Error(`unsupported protobuf wire type ${wire}`);
    }
  }
  if (pos > buf.length) throw new Error('truncated protobuf message');
  return fields;
}

const num = (f: Map<number, Field>, n: number): number | undefined => {
  const v = f.get(n);
  return typeof v === 'number' ? v : undefined;
};
const bin = (f: Map<number, Field>, n: number): Buffer | undefined => {
  const v = f.get(n);
  return Buffer.isBuffer(v) ? v : undefined;
};

export function encodeWhisperMessage(m: WhisperMessage): Buffer {
  return new Writer()
    .bytes(1, m.ephemeralKey)
    .uint32(2, m.counter)
    .uint32(3, m.previousCounter)
    .bytes(4, m.ciphertext)
    .finish();
}

export function decodeWhisperMessage(buf: Uint8Array): WhisperMessage {
  const f = decodeFields(buf);
  return {
    ephemeralKey: bin(f, 1) ?? Buffer.alloc(0),
    counter: num(f, 2) ?? 0,
    previousCounter: num(f, 3) ?? 0,
    ciphertext: bin(f, 4) ?? Buffer.alloc(0),
  };
}

export function encodePreKeyWhisperMessage(m: PreKeyWhisperMessage): Buffer {
  return new Writer()
    .uint32(1, m.preKeyId)
    .bytes(2, m.baseKey)
    .bytes(3, m.identityKey)
    .bytes(4, m.message)
    .uint32(5, m.registrationId)
    .uint32(6, m.signedPreKeyId)
    .finish();
}

export function decodePreKeyWhisperMessage(buf: Uint8Array): PreKeyWhisperMessage {
  const f = decodeFields(buf);
  return {
    preKeyId: num(f, 1),
    baseKey: bin(f, 2) ?? Buffer.alloc(0),
    identityKey: bin(f, 3) ?? Buffer.alloc(0),
    message: bin(f, 4) ?? Buffer.alloc(0),
    registrationId: num(f, 5),
    signedPreKeyId: num(f, 6) ?? 0,
  };
}

export function encodeSenderKeyMessage(m: SenderKeyMessage): Buffer {
  return new Writer().uint32(1, m.id).uint32(2, m.iteration).bytes(3, m.ciphertext).finish();
}

export function decodeSenderKeyMessage(buf: Uint8Array): SenderKeyMessage {
  const f = decodeFields(buf);
  return { id: num(f, 1) ?? 0, iteration: num(f, 2) ?? 0, ciphertext: bin(f, 3) ?? Buffer.alloc(0) };
}

export function encodeSenderKeyDistributionMessage(m: SenderKeyDistributionMessage): Buffer {
  return new Writer().uint32(1, m.id).uint32(2, m.iteration).bytes(3, m.chainKey).bytes(4, m.signingKey).finish();
}

export function decodeSenderKeyDistributionMessage(buf: Uint8Array): SenderKeyDistributionMessage {
  const f = decodeFields(buf);
  return { id: num(f, 1) ?? 0, iteration: num(f, 2) ?? 0, chainKey: bin(f, 3) ?? Buffer.alloc(0), signingKey: bin(f, 4) ?? Buffer.alloc(0) };
}
