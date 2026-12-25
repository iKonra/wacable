// App state (pins, mutes, archived chats, labels, contacts): our TypeScript
// against what Baileys' compiled core made of the same snapshot and patch.
import { expect, test } from 'vitest';
import fixture from './fixtures/app-state-baileys-core.json';
// @ts-ignore engine JS module
import { applyAppStatePage } from '../src/engine/Utils/app-state.js';
// @ts-ignore engine JS module
import { encodeSyncdPatch, newLTHashState } from '../src/engine/Utils/chat-utils.js';
import { proto } from '../src/engine/index.js';

const bytes = (s: string) => Buffer.from(s, 'base64');
const keys = async () => ({ [fixture.keyId]: { keyData: bytes(fixture.key) } });
const snapshot = () => proto.SyncdSnapshot.decode(bytes(fixture.snapshot));
const patch = () => proto.SyncdPatch.decode(bytes(fixture.patch));
const all = { snapshot: true, patch: true };
const apply = (page: object, state = newLTHashState(), getKeys: () => Promise<any> = keys, verify = all) =>
  applyAppStatePage('regular_low', { patches: [], ...page }, state, getKeys, {}, undefined, verify, 0);
const macs = (state: any) => Object.fromEntries(Object.entries<any>(state.indexValueMap).map(([i, { valueMac }]) => [i, Buffer.from(valueMac).toString('base64')]));
const actions = (mutations: any) => Object.values<any>(mutations).map((m) => ({ index: JSON.stringify(m.index), value: JSON.parse(JSON.stringify(m.syncAction.value)) }));

test('a snapshot and the patch after it give the same state, hash and changes', async () => {
  const first = await apply({ snapshot: snapshot() });
  expect(first.state.version).toBe(7);
  expect(first.state.hash.toString('base64')).toBe(fixture.afterSnapshot.hash);
  expect(macs(first.state)).toEqual(fixture.afterSnapshot.added);
  expect(actions(first.mutations)).toEqual(fixture.afterSnapshot.actions);

  const second = await apply({ patches: [patch()] }, first.state);
  expect(second.state.version).toBe(8);
  expect(second.state.hash.toString('base64')).toBe(fixture.afterPatch.hash);
  expect(macs(second.state)).toEqual(fixture.afterPatch.added); // the pin changed, the mute is gone, the archive is new
  expect(actions(second.mutations)).toEqual(fixture.afterPatch.actions);
  const removed = Object.values<any>(second.mutations).filter((m) => m.operation === proto.SyncdMutation.SyncdOperation.REMOVE);
  expect(removed.map((m) => m.index[0])).toEqual(['mute']);
});

test('what does not add up is refused, and a missing key is told apart from it', async () => {
  const { state } = await apply({ snapshot: snapshot() });
  const forged = snapshot();
  forged.records!.pop(); // the server hides a record
  await expect(apply({ snapshot: forged })).rejects.toMatchObject({ name: 'LTHashMismatchError' });
  await expect(apply({ patches: [patch()] }, { ...state, version: 9 })).rejects.toThrow(/version mismatch: expected 10, got 8/);
  const reordered = patch();
  reordered.mutations!.reverse();
  await expect(apply({ patches: [reordered] }, state)).rejects.toThrow(/patch MAC mismatch/);
  const edited = patch();
  edited.mutations![0]!.record!.value!.blob![20]! ^= 1;
  await expect(apply({ patches: [edited] }, state)).rejects.toThrow(/content MAC/);
  await expect(apply({ snapshot: snapshot() }, undefined, async () => ({}))).rejects.toMatchObject({ data: { isMissingKey: true } });
});

test('a change made here is one the same rules accept', async () => {
  const { state } = await apply({ snapshot: snapshot() });
  const made = await encodeSyncdPatch(
    { type: 'regular_low', index: ['pin_v1', '5491100000009@s.whatsapp.net'], syncAction: { timestamp: 1766400010, pinAction: { pinned: true } }, apiVersion: 5, operation: proto.SyncdMutation.SyncdOperation.SET },
    fixture.keyId, state, async () => ({ keyData: bytes(fixture.key) })
  );
  const read = await apply({ patches: [{ ...made.patch, version: { version: 8 } }] }, state);
  expect(read.state.hash.equals(made.state.hash)).toBe(true);
  expect(actions(read.mutations)[0]).toMatchObject({ value: { pinAction: { pinned: true } } });
});
