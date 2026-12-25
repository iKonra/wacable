// Sender keys: the record on its own, without the engine around it.
import { expect, test } from 'vitest';
import { MessageCounterError, SenderKeyRecord, SessionError } from '../../src/signal';

const text = (s: string) => Buffer.from(s);
const reload = (r: SenderKeyRecord) => SenderKeyRecord.deserialize(r.serialize());
const chains = (r: SenderKeyRecord) => JSON.parse(r.serialize().toString());
function pair() {
  const ana = SenderKeyRecord.deserialize(), bob = SenderKeyRecord.deserialize();
  bob.accept(ana.distribute());
  return { ana, bob };
}

test('messages are numbered one by one and nothing piles up on either side', () => {
  let { ana, bob } = pair();
  for (let i = 0; i < 20; i++) {
    expect(bob.decrypt(ana.encrypt(text(`m${i}`))).toString()).toBe(`m${i}`);
    ana = reload(ana); bob = reload(bob);
  }
  for (const record of [ana, bob]) {
    expect(chains(record)[0].senderChainKey.iteration).toBe(20);
    expect(chains(record)[0].senderMessageKeys).toEqual([]);
  }
});

test('out of order, repeated and lost messages', () => {
  let { ana, bob } = pair();
  const sent = Array.from({ length: 6 }, (_, i) => ana.encrypt(text(`m${i}`)));
  expect(bob.decrypt(sent[4]!).toString()).toBe('m4');
  bob = reload(bob);
  for (const i of [2, 0, 3, 5, 1]) expect(bob.decrypt(sent[i]!).toString()).toBe(`m${i}`);
  for (const again of sent) expect(() => bob.decrypt(again)).toThrow(MessageCounterError);
  expect(chains(bob)[0].senderMessageKeys).toEqual([]);
  for (let i = 0; i < 2001; i++) ana.encrypt(text('lost'));
  expect(() => bob.decrypt(ana.encrypt(text('far')))).toThrow(/into the future/);
  // the member sends its key again, as it does after our retry receipt
  bob.accept(ana.distribute());
  expect(bob.decrypt(ana.encrypt(text('back'))).toString()).toBe('back');
  expect(chains(bob)).toHaveLength(1);
});

test('a key sent again does not lose what came before it', () => {
  const { ana, bob } = pair();
  const first = ana.encrypt(text('one')), second = ana.encrypt(text('two'));
  bob.accept(ana.distribute());
  expect(bob.decrypt(second).toString()).toBe('two');
  expect(bob.decrypt(first).toString()).toBe('one');
});

test('a forged or damaged message changes nothing', () => {
  const { ana, bob } = pair();
  const good = ana.encrypt(text('good'));
  const before = bob.serialize();
  for (const at of [0, 3, good.length - 70, good.length - 5]) {
    const bad = Buffer.from(good);
    bad[at]! ^= 0x40;
    expect(() => bob.decrypt(bad)).toThrow();
  }
  expect(() => bob.decrypt(good.subarray(0, 40))).toThrow(/InvalidMessageException/);
  expect(() => bob.accept(Buffer.of(0x33, 8, 1))).toThrow();
  const stranger = SenderKeyRecord.deserialize();
  stranger.distribute();
  expect(() => bob.decrypt(stranger.encrypt(text('hi')))).toThrow(SessionError);
  expect(bob.serialize()).toEqual(before);
  expect(bob.decrypt(good).toString()).toBe('good');
});

test('our record from an older version is slimmed down on the next message, and still understood', () => {
  const { ana, bob } = pair();
  const saved = chains(ana);
  // what 0.7.0 and before left: a key for every other message, binary as number lists
  saved[0].senderMessageKeys = Array.from({ length: 2000 }, (_, i) => ({ iteration: i * 2 + 1, seed: { type: 'Buffer', data: [...Buffer.alloc(32, i)] } }));
  saved[0].senderChainKey.seed = { type: 'Buffer', data: [...Buffer.from(saved[0].senderChainKey.seed.data, 'base64')] };
  const old = SenderKeyRecord.deserialize(JSON.stringify(saved));
  expect(bob.decrypt(old.encrypt(text('still me'))).toString()).toBe('still me');
  expect(old.serialize().length).toBeLessThan(500);
});
