import { createRequire } from 'node:module';
import { randomBytes } from 'node:crypto';
import { describe, expect, test } from 'vitest';
import * as ours from '../../src/signal';

const require = createRequire(import.meta.url);
// The legacy library (GPL, dev-only): the reference our wire and storage
// formats must match, since it is what existing auth folders were written by.
const legacy = require('libsignal');

type Impl = 'ours' | 'legacy';
const lib = (impl: Impl) => (impl === 'ours' ? ours : legacy);

interface Party {
  name: string;
  impl: Impl;
  identity: { pubKey: Buffer; privKey: Buffer };
  registrationId: number;
  signedPreKey: { keyId: number; keyPair: { pubKey: Buffer; privKey: Buffer }; signature: Buffer };
  preKeys: Map<number, { pubKey: Buffer; privKey: Buffer }>;
  /** Sessions stored as JSON, like an auth folder: any implementation can load them. */
  sessions: Map<string, string>;
  removed: number[];
}

function party(name: string, impl: Impl): Party {
  const identity = ours.curve.generateKeyPair();
  const signed = ours.keyhelper.generateSignedPreKey(identity, 7);
  const preKeys = new Map<number, { pubKey: Buffer; privKey: Buffer }>();
  for (let id = 1; id <= 5; id++) preKeys.set(id, ours.curve.generateKeyPair());
  return { name, impl, identity, registrationId: ours.keyhelper.generateRegistrationId(), signedPreKey: signed, preKeys, sessions: new Map(), removed: [] };
}

function storage(p: Party) {
  const L = lib(p.impl);
  return {
    loadSession: async (id: string) => {
      const json = p.sessions.get(id);
      return json ? L.SessionRecord.deserialize(JSON.parse(json)) : undefined;
    },
    storeSession: async (id: string, record: any) => {
      p.sessions.set(id, JSON.stringify(record.serialize()));
    },
    isTrustedIdentity: () => true,
    loadPreKey: async (id: number) => p.preKeys.get(Number(id)),
    removePreKey: async (id: number) => {
      p.removed.push(id);
      p.preKeys.delete(id);
    },
    loadSignedPreKey: async () => p.signedPreKey.keyPair,
    getOurRegistrationId: () => p.registrationId,
    getOurIdentity: () => p.identity,
  };
}

function bundle(p: Party, preKeyId = 1) {
  return {
    identityKey: p.identity.pubKey,
    registrationId: p.registrationId,
    signedPreKey: { keyId: p.signedPreKey.keyId, publicKey: p.signedPreKey.keyPair.pubKey, signature: p.signedPreKey.signature },
    preKey: preKeyId ? { keyId: preKeyId, publicKey: p.preKeys.get(preKeyId)!.pubKey } : undefined,
  };
}

const cipher = (from: Party, to: Party) => {
  const L = lib(from.impl);
  return new L.SessionCipher(storage(from), new L.ProtocolAddress(to.name, 1));
};

async function send(from: Party, to: Party, text: string) {
  return cipher(from, to).encrypt(Buffer.from(text));
}

async function receive(to: Party, from: Party, msg: { type: number; body: Buffer | string }) {
  const body = Buffer.from(msg.body as any, typeof msg.body === 'string' ? 'binary' : undefined);
  const c = cipher(to, from);
  const out = msg.type === 3 ? await c.decryptPreKeyWhisperMessage(body) : await c.decryptWhisperMessage(body);
  return Buffer.from(out).toString();
}

async function start(a: Party, b: Party, preKeyId = 1) {
  const L = lib(a.impl);
  await new L.SessionBuilder(storage(a), new L.ProtocolAddress(b.name, 1)).initOutgoing(bundle(b, preKeyId));
}

/** A conversation with ratchet turns, bursts and out-of-order delivery. */
async function converse(a: Party, b: Party) {
  const first = await send(a, b, 'hola 0');
  const second = await send(a, b, 'hola 1');
  expect(first.type).toBe(3);
  // out of order: the second pre-key message arrives first
  expect(await receive(b, a, second)).toBe('hola 1');
  expect(await receive(b, a, first)).toBe('hola 0');
  for (let turn = 0; turn < 6; turn++) {
    const [x, y] = turn % 2 === 0 ? [b, a] : [a, b];
    const burst = [];
    for (let i = 0; i < 3; i++) burst.push(await send(x, y, `${x.name}-${turn}-${i}`));
    expect(burst.every((m) => m.type === 1)).toBe(true);
    for (const i of [2, 0, 1]) expect(await receive(y, x, burst[i]!)).toBe(`${x.name}-${turn}-${i}`);
  }
}

describe('interop with the legacy library', () => {
  for (const [ia, ib] of [['ours', 'legacy'], ['legacy', 'ours'], ['ours', 'ours']] as [Impl, Impl][]) {
    test(`${ia} starts, ${ib} answers`, async () => {
      const a = party('alice', ia);
      const b = party('bob', ib);
      await start(a, b);
      await converse(a, b);
      expect(b.removed).toEqual([1]);
    });
  }

  test('without a one-time pre-key', async () => {
    const a = party('alice', 'ours');
    const b = party('bob', 'legacy');
    await start(a, b, 0);
    await converse(a, b);
    expect(b.removed).toEqual([]);
  });

  test('a session written by the legacy library continues with ours (existing auth folders)', async () => {
    const a = party('alice', 'legacy');
    const b = party('bob', 'legacy');
    await start(a, b);
    await converse(a, b);
    a.impl = 'ours';
    await converse2(a, b);
    b.impl = 'ours';
    a.impl = 'legacy';
    await converse2(a, b);
  });

  test('serialized records are identical', async () => {
    const a = party('alice', 'ours');
    const b = party('bob', 'legacy');
    await start(a, b);
    await converse(a, b);
    for (const json of [...a.sessions.values(), ...b.sessions.values()]) {
      const data = JSON.parse(json);
      expect(ours.SessionRecord.deserialize(data).serialize()).toEqual(legacy.SessionRecord.deserialize(JSON.parse(json)).serialize());
    }
  });
});

async function converse2(a: Party, b: Party) {
  for (let turn = 0; turn < 4; turn++) {
    const [x, y] = turn % 2 === 0 ? [a, b] : [b, a];
    const m1 = await send(x, y, `c2-${turn}-a`);
    const m2 = await send(x, y, `c2-${turn}-b`);
    expect(await receive(y, x, m2)).toBe(`c2-${turn}-b`);
    expect(await receive(y, x, m1)).toBe(`c2-${turn}-a`);
  }
}

describe('hardening', () => {
  test('a duplicate message is a MessageCounterError', async () => {
    const a = party('alice', 'legacy');
    const b = party('bob', 'ours');
    await start(a, b);
    await converse(a, b);
    const m = await send(a, b, 'once');
    expect(await receive(b, a, m)).toBe('once');
    await expect(receive(b, a, m)).rejects.toBeInstanceOf(ours.MessageCounterError);
  });

  test('a forged message leaves the session untouched', async () => {
    const a = party('alice', 'legacy');
    const b = party('bob', 'ours');
    await start(a, b);
    await converse(a, b);
    const before = b.sessions.get('alice.1');
    const m = await send(a, b, 'real');
    const forged = Buffer.from(m.body as any, 'binary');
    forged[forged.length - 1] ^= 0xff;
    await expect(receive(b, a, { type: 1, body: forged })).rejects.toBeInstanceOf(ours.SessionError);
    expect(b.sessions.get('alice.1')).toBe(before);
    expect(await receive(b, a, m)).toBe('real');
  });

  test('a bundle with a bad signed pre-key signature is refused', async () => {
    const a = party('alice', 'ours');
    const b = party('bob', 'ours');
    const bad = bundle(b);
    bad.signedPreKey.signature = Buffer.from(bad.signedPreKey.signature);
    bad.signedPreKey.signature[5] ^= 1;
    await expect(new ours.SessionBuilder(storage(a) as any, new ours.ProtocolAddress('bob', 1)).initOutgoing(bad)).rejects.toBeInstanceOf(ours.PreKeyError);
  });

  test('messages are byte-compatible with the legacy protobuf', () => {
    const { WhisperMessage, PreKeyWhisperMessage } = require('libsignal/src/protobufs.js');
    const wm = { ephemeralKey: randomBytes(33), counter: 300, previousCounter: 0, ciphertext: randomBytes(48) };
    expect(ours.encodeWhisperMessage(wm)).toEqual(Buffer.from(WhisperMessage.encode(WhisperMessage.create(wm)).finish()));
    const pk = { preKeyId: 70000, baseKey: randomBytes(33), identityKey: randomBytes(33), message: randomBytes(90), registrationId: 12345, signedPreKeyId: 1 };
    const legacyBytes = Buffer.from(PreKeyWhisperMessage.encode(PreKeyWhisperMessage.create(pk)).finish());
    expect(ours.encodePreKeyWhisperMessage(pk)).toEqual(legacyBytes);
    expect(ours.decodePreKeyWhisperMessage(legacyBytes)).toEqual(pk);
  });

  test('a long conversation keeps the session record bounded', async () => {
    const a = party('alice', 'ours');
    const b = party('bob', 'ours');
    await start(a, b);
    await converse(a, b);
    for (let turn = 0; turn < 200; turn++) {
      const [x, y] = turn % 2 === 0 ? [a, b] : [b, a];
      expect(await receive(y, x, await send(x, y, `t${turn}`))).toBe(`t${turn}`);
    }
    for (const p of [a, b]) {
      const record = ours.SessionRecord.deserialize(JSON.parse([...p.sessions.values()][0]!));
      const chains = [...record.getOpenSession()!.chains()];
      // one sending chain plus at most MAX_RECEIVING_CHAINS receiving chains, like libsignal
      expect(chains.length).toBeLessThanOrEqual(1 + ours.MAX_RECEIVING_CHAINS);
    }
  });

  test('skipped message keys are capped per chain (oldest evicted)', async () => {
    const a = party('alice', 'ours');
    const b = party('bob', 'ours');
    await start(a, b);
    await converse(a, b);
    // Two long bursts on the same chain; only the last message of each reaches Bob.
    const all = [];
    for (let round = 0; round < 2; round++) {
      const burst = [];
      for (let i = 0; i < 1500; i++) burst.push(await send(a, b, `r${round}-${i}`));
      expect(await receive(b, a, burst[burst.length - 1]!)).toBe(`r${round}-1499`);
      all.push(...burst);
    }
    const record = ours.SessionRecord.deserialize(JSON.parse(b.sessions.get('alice.1')!));
    for (const [, chain] of record.getOpenSession()!.chains()) {
      expect(Object.keys(chain.messageKeys).length).toBeLessThanOrEqual(ours.MAX_MESSAGE_KEYS);
    }
    // the most recent skipped keys are kept, the oldest are gone
    expect(await receive(b, a, all[all.length - 2]!)).toBe('r1-1498');
    await expect(receive(b, a, all[0]!)).rejects.toBeInstanceOf(ours.MessageCounterError);
  }, 30_000);

  test('records never print keys', async () => {
    const { inspect } = await import('node:util');
    const a = party('alice', 'ours');
    const b = party('bob', 'ours');
    await start(a, b);
    const record = ours.SessionRecord.deserialize(JSON.parse(a.sessions.get('bob.1')!));
    expect(inspect(record)).not.toContain(a.identity.privKey.toString('base64'));
    expect(inspect(record.getOpenSession())).toMatch(/^<SessionEntry/);
  });
});
