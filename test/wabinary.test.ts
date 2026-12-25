// The binary node codec (WABinary): fixed vectors, round trips and a fuzzer.
//
// test/fixtures/wabinary-vectors.json pins the bytes the current encoder
// produces for realistic stanzas. A rewrite of the codec (roadmap F3) must
// produce the same bytes and decode them back to the same nodes.
import { describe, expect, test } from 'vitest';
import fs from 'node:fs';
// @ts-ignore engine JS module
import { encodeBinaryNode } from '../src/engine/WABinary/encode.js';
// @ts-ignore engine JS module
import { decodeBinaryNode, decodeDecompressedBinaryNode } from '../src/engine/WABinary/decode.js';
// @ts-ignore engine JS module
import * as constants from '../src/engine/WABinary/constants.js';

type Node = { tag: string; attrs: Record<string, string>; content?: Node[] | Buffer | string };

const { TAGS, SINGLE_BYTE_TOKENS, DOUBLE_BYTE_TOKENS } = constants as any;
const encode = (node: unknown): Buffer => encodeBinaryNode(node as any).subarray(1); // drop the uncompressed-frame flag
const decode = (bytes: Buffer): Node => decodeDecompressedBinaryNode(bytes, constants) as Node;
const b = (hex: string) => Buffer.from(hex, 'hex');

/**
 * Compares nodes in a stable form. Content that is not a list is compared as
 * bytes: the wire does not say whether raw content was text, so a string
 * written raw comes back as a Buffer (tokens and packed digits come back as
 * strings). Callers decode text content themselves.
 */
function normalize(node: Node): unknown {
  const content = node.content;
  return {
    tag: node.tag,
    attrs: node.attrs,
    ...(content === undefined ? {} : {
      content: Array.isArray(content) ? content.map(normalize) : Buffer.from(content as string | Uint8Array).toString('hex')
    })
  };
}

describe('hand-checked vectors', () => {
  const token = (s: string) => SINGLE_BYTE_TOKENS.indexOf(s);

  test('a bare tag is a 1-item list holding its token', () => {
    expect([...encode({ tag: 'iq', attrs: {} })]).toEqual([TAGS.LIST_8, 1, token('iq')]);
  });

  test('attributes follow the tag as key/value pairs', () => {
    expect([...encode({ tag: 'iq', attrs: { type: 'get' } })]).toEqual([TAGS.LIST_8, 3, token('iq'), token('type'), token('get')]);
  });

  test('a phone JID is a pair of a nibble-packed user and the server token', () => {
    const bytes = encode({ tag: 'iq', attrs: { to: '5491100000001@s.whatsapp.net' } });
    expect([...bytes]).toEqual([
      TAGS.LIST_8, 3, token('iq'), token('to'),
      TAGS.JID_PAIR, TAGS.NIBBLE_8, 0x80 | 7, 0x54, 0x91, 0x10, 0x00, 0x00, 0x00, 0x1f, token('s.whatsapp.net')
    ]);
  });

  test('text that only looks like a JID comes back exactly as it was', () => {
    for (const id of ['a@b@c', '1:2:3@s.whatsapp.net', '5491100000001:07@s.whatsapp.net', '5491100000001:300@s.whatsapp.net', '@s.whatsapp.net', 'x_1:2@lid']) {
      expect(decode(encode({ tag: 'iq', attrs: { id } })).attrs.id).toBe(id);
    }
  });

  test('a device JID is an AD_JID with domain and device bytes', () => {
    const bytes = encode({ tag: 'iq', attrs: { to: '5491100000001:2@s.whatsapp.net' } });
    expect([...bytes.subarray(4, 7)]).toEqual([TAGS.AD_JID, 0, 2]);
    expect(decode(bytes).attrs.to).toBe('5491100000001:2@s.whatsapp.net');
  });

  test('a double-byte token is a dictionary byte plus an index', () => {
    const word = DOUBLE_BYTE_TOKENS[1][42];
    const bytes = encode({ tag: 'iq', attrs: { x: word } });
    expect([...bytes.subarray(-2)]).toEqual([TAGS.DICTIONARY_1, 42]);
    expect(decode(bytes).attrs.x).toBe(word);
  });

  test('binary content picks the shortest length prefix', () => {
    expect(encode({ tag: 'iq', attrs: {}, content: Buffer.alloc(255) })[3]).toBe(TAGS.BINARY_8);
    expect(encode({ tag: 'iq', attrs: {}, content: Buffer.alloc(256) })[3]).toBe(TAGS.BINARY_20);
    expect(encode({ tag: 'iq', attrs: {}, content: Buffer.alloc(1 << 20) })[3]).toBe(TAGS.BINARY_32);
  });

  test('a compressed frame is inflated before decoding', async () => {
    const zlib = await import('node:zlib');
    const plain = encode({ tag: 'iq', attrs: { type: 'result' } });
    const frame = Buffer.concat([Buffer.from([2]), zlib.deflateSync(plain)]);
    expect(normalize((await decodeBinaryNode(frame)) as Node)).toEqual({ tag: 'iq', attrs: { type: 'result' } });
  });
});

describe('pinned stanzas', () => {
  const nodes: Record<string, Node> = {
    'iq ping': { tag: 'iq', attrs: { id: '1A2B.3C4D-1', to: 's.whatsapp.net', type: 'get', xmlns: 'w:p' }, content: [{ tag: 'ping', attrs: {} }] },
    'ack receipt': { tag: 'ack', attrs: { class: 'receipt', id: '3EB0C431C26A1916F0D1', to: '5491100000001@s.whatsapp.net' } },
    'receipt read': { tag: 'receipt', attrs: { id: '3EB0C431C26A1916F0D1', to: '5491100000001:3@s.whatsapp.net', type: 'read', t: '1765900000' } },
    'presence': { tag: 'presence', attrs: { name: 'Bot', type: 'available' } },
    'chatstate composing': { tag: 'chatstate', attrs: { to: '5491100000001@s.whatsapp.net' }, content: [{ tag: 'composing', attrs: {} }] },
    'message enc': { tag: 'message', attrs: { id: '3EB0AABBCCDDEEFF0011', to: '5491100000001@s.whatsapp.net', type: 'text' }, content: [{ tag: 'enc', attrs: { v: '2', type: 'pkmsg' }, content: b('33089e0112210512') }] },
    'lid participant': { tag: 'message', attrs: { from: '120363000000000001@g.us', participant: '123456789012345:2@lid', id: 'ABCDEF0123', t: '1765900001' } },
    'usync query': { tag: 'iq', attrs: { id: 'q1', to: 's.whatsapp.net', type: 'get', xmlns: 'usync' }, content: [{ tag: 'usync', attrs: { context: 'interactive', index: '0', last: 'true', mode: 'query', sid: 'sid-1' }, content: [{ tag: 'query', attrs: {}, content: [{ tag: 'devices', attrs: { version: '2' } }] }, { tag: 'list', attrs: {}, content: [{ tag: 'user', attrs: { jid: '5491100000001@s.whatsapp.net' } }] }] }] },
    'binary 20 content': { tag: 'iq', attrs: { type: 'set' }, content: Buffer.alloc(300, 7) },
    'raw text': { tag: 'iq', attrs: { note: 'hola, ¿qué tal? ✓' }, content: 'texto libre' },
    'odd nibble': { tag: 'iq', attrs: { id: '12345' } },
    'hex': { tag: 'iq', attrs: { id: 'ABCDEF0' } },
    'empty attr': { tag: 'iq', attrs: { id: '' } },
    'empty list content': { tag: 'iq', attrs: {}, content: [] },
  };
  const vectors: { name: string; hex: string }[] = JSON.parse(fs.readFileSync(new URL('./fixtures/wabinary-vectors.json', import.meta.url), 'utf8'));

  test('every stanza has a vector', () => {
    expect(vectors.map((v) => v.name).sort()).toEqual(Object.keys(nodes).sort());
  });

  for (const { name, hex } of vectors) {
    test(name, async () => {
      const node = nodes[name]!;
      expect(encodeBinaryNode(node).toString('hex')).toBe(hex);
      expect(normalize((await decodeBinaryNode(b(hex))) as Node)).toEqual(normalize(node));
    });
  }
});

// ── generated nodes ────────────────────────────────────────────────────────

/** Small deterministic PRNG (mulberry32), so a failure is reproducible from its seed. */
function rng(seed: number) {
  let a = seed >>> 0;
  const next = () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const int = (n: number) => Math.floor(next() * n);
  const pick = <T>(xs: readonly T[]): T => xs[int(xs.length)]!;
  return { next, int, pick };
}

type Rng = ReturnType<typeof rng>;

/** Strings the encoder maps back to themselves: tokens, packed digits/hex, canonical JIDs, free text. */
function genString(r: Rng): string {
  const digits = (n: number) => Array.from({ length: n }, () => r.int(10)).join('');
  switch (r.int(7)) {
    case 0: return r.pick(SINGLE_BYTE_TOKENS.filter((t: string) => t));
    case 1: return r.pick(r.pick(DOUBLE_BYTE_TOKENS) as string[]);
    case 2: return digits(1 + r.int(40));
    case 3: return Array.from({ length: 1 + r.int(30) }, () => '0123456789ABCDEF'[r.int(16)]).join('');
    case 4: return `${digits(13)}@s.whatsapp.net`;
    case 5: return `${digits(15)}:${1 + r.int(30)}@lid`;
    default: return Array.from({ length: r.int(300) }, () => String.fromCharCode(0x20 + r.int(0x5e))).join('').replace(/@/g, '_') || 'x';
  }
}

function genNode(r: Rng, depth = 0): Node {
  const attrs: Record<string, string> = {};
  for (let i = r.int(5); i > 0; i--) attrs[`a${i}`] = genString(r);
  const node: Node = { tag: r.pick(['iq', 'message', 'receipt', 'enc', 'user', 'list']), attrs };
  const kind = depth > 3 ? r.int(3) : r.int(4);
  if (kind === 1) node.content = Buffer.from(Array.from({ length: r.pick([0, 1, 255, 256, 2000]) }, () => r.int(256)));
  else if (kind === 2) node.content = genString(r);
  else if (kind === 3) node.content = Array.from({ length: r.int(4) }, () => genNode(r, depth + 1));
  return node;
}

test('decode(encode(node)) gives the node back (2 000 generated nodes)', () => {
  const r = rng(0x5eed);
  for (let i = 0; i < 2000; i++) {
    const node = genNode(r);
    expect(normalize(decode(encode(node))), `node #${i}`).toEqual(normalize(node));
  }
});

// ── fuzzing the decoder ────────────────────────────────────────────────────

/** Contract for hostile input: returns a node or throws an Error; never hangs, never reads backwards. */
function decodeOrThrow(bytes: Buffer): void {
  const ref = { index: 0 };
  try {
    decodeDecompressedBinaryNode(bytes, constants, ref);
    expect(ref.index).toBeLessThanOrEqual(bytes.length);
  } catch (err) {
    expect(err).toBeInstanceOf(Error);
  }
}

test('mutated frames are rejected cleanly (20 000 cases)', () => {
  const r = rng(0xf022);
  const seeds = Array.from({ length: 50 }, () => encode(genNode(r)));
  for (let i = 0; i < 20000; i++) {
    const bytes = Buffer.from(r.pick(seeds));
    switch (r.int(4)) {
      case 0: for (let n = 1 + r.int(4); n > 0; n--) bytes[r.int(bytes.length)] = r.int(256); break; // byte flips
      case 1: decodeOrThrow(bytes.subarray(0, r.int(bytes.length))); continue; // truncation
      case 2: bytes[r.int(bytes.length)] = r.pick([TAGS.BINARY_32, TAGS.LIST_16, TAGS.BINARY_20, TAGS.AD_JID, TAGS.INTEROP_JID, 0xff]); break; // length/tag bytes
      default: decodeOrThrow(Buffer.from(Array.from({ length: r.int(64) }, () => r.int(256)))); continue; // noise
    }
    decodeOrThrow(bytes);
  }
});

test('a length with the top bit set is end of stream, not a negative read', () => {
  // <iq> whose binary content claims 0xFFFFFFFF bytes
  const bytes = Buffer.from([TAGS.LIST_8, 2, SINGLE_BYTE_TOKENS.indexOf('iq'), TAGS.BINARY_32, 0xff, 0xff, 0xff, 0xff]);
  expect(() => decode(bytes)).toThrow('end of stream');
});

test('hostile nesting is refused before it exhausts the stack', () => {
  const level = [TAGS.LIST_8, 2, SINGLE_BYTE_TOKENS.indexOf('iq'), TAGS.LIST_8, 1];
  const bytes = Buffer.from([...Array.from({ length: 20000 }, () => level).flat(), TAGS.LIST_8, 1, SINGLE_BYTE_TOKENS.indexOf('iq')]);
  expect(() => decode(bytes)).toThrow('node nesting too deep');
});

// ── encoder edge cases ─────────────────────────────────────────────────────

test('numeric attributes are sent as strings instead of corrupting the frame', () => {
  const node = decode(encode({ tag: 'iq', attrs: { id: 'abc', count: 5, big: 10n, type: 'get' } }));
  expect(node.attrs).toEqual({ id: 'abc', count: '5', big: '10', type: 'get' });
});

test('null, undefined and non-scalar attributes are left out consistently', () => {
  const node = decode(encode({ tag: 'iq', attrs: { a: null, b: undefined, c: true, d: { x: 1 }, e: NaN, f: 'kept' }, content: 'body' }));
  expect(node.attrs).toEqual({ f: 'kept' });
  expect(Buffer.from(node.content as Buffer).toString()).toBe('body');
});

test('strings named like Object.prototype members are written, not taken for tokens', () => {
  for (const s of ['constructor', '__proto__', 'toString', 'hasOwnProperty']) {
    const node = decode(encode({ tag: 'iq', attrs: { id: s }, content: s }));
    expect(node.attrs.id, s).toBe(s);
    expect(Buffer.from(node.content as Buffer).toString(), s).toBe(s);
  }
});

test('large binary content and long strings survive the growable writer', () => {
  const blob = Buffer.alloc((1 << 20) + 7, 0xab);
  const text = 'ñ😀'.repeat(40000);
  const node = decode(encode({ tag: 'iq', attrs: { id: text }, content: [{ tag: 'media', attrs: {}, content: blob }] }));
  expect(node.attrs.id).toBe(text);
  expect(Buffer.compare((node.content as Node[])[0].content as Buffer, blob)).toBe(0);
});
