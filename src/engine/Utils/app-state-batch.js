/**
 * One step of the app-state sync (chats, contacts, labels, settings): checks a
 * snapshot or a patch, decrypts its records and moves the collection's hash
 * forward. Same contract as the compiled core Baileys uses, checked against it
 * (test/app-state.test.ts).
 */
import { timingSafeEqual } from 'node:crypto';
import { expandAppStateKeys, generateContentMac, generateIndexMac, generatePatchMac, generateSnapshotMac } from '../../crypto/primitives.js';
import { proto } from '../WAProto/index.js';
import { aesDecrypt } from './crypto.js';
import { LT_HASH_ANTI_TAMPERING } from './lt-hash.js';
const { SET, REMOVE } = proto.SyncdMutation.SyncdOperation;
const VALUE_MAC_LENGTH = 32;
const named = (name, message) => Object.assign(new Error(message), { name });
const invalid = (message) => named('AppStateProcessingError', message);
const equal = (a, b) => !!b && a.length === b.length && timingSafeEqual(a, b);
const b64 = (bytes) => Buffer.from(bytes).toString('base64');
const toNumber = (value) => (typeof value === 'object' && value ? value.toNumber() : Number(value ?? 0));
/** The keys of each key id, derived once per batch. */
const makeKeyring = (keys) => {
    const derived = new Map();
    return (keyId) => {
        const id = b64(keyId?.id ?? []);
        let key = derived.get(id);
        if (!key) {
            const data = keys.get(id);
            if (!data) {
                throw named('AppStateKeyNotFound', `no app-state key ${id}`);
            }
            derived.set(id, key = expandAppStateKeys(data));
        }
        return key;
    };
};
const indexOf = (record) => {
    if (!record.index?.blob?.length) {
        throw invalid('missing index MAC in record');
    }
    return b64(record.index.blob);
};
const openRecord = (record, operation, keyOf, validate) => {
    const blob = record.value?.blob;
    if (!blob || blob.length < VALUE_MAC_LENGTH) {
        throw invalid('record value too short');
    }
    const key = keyOf(record.keyId);
    const encrypted = blob.subarray(0, -VALUE_MAC_LENGTH);
    const valueMac = blob.subarray(-VALUE_MAC_LENGTH);
    if (validate && !equal(generateContentMac(operation === REMOVE ? 2 : 1, encrypted, record.keyId.id, key.valueMacKey), valueMac)) {
        throw invalid('mismatching content MAC');
    }
    let action;
    try {
        action = aesDecrypt(encrypted, key.valueEncryptionKey);
    }
    catch {
        throw invalid('decryption failed');
    }
    let index;
    try {
        ({ index } = proto.SyncActionData.decode(action));
    }
    catch {
        throw invalid('unreadable action');
    }
    if (validate && !equal(generateIndexMac(index ?? new Uint8Array(0), key.indexKey), record.index.blob)) {
        throw invalid('mismatching index MAC');
    }
    return { valueMac: Buffer.from(valueMac), action };
};
/** `{ version, hash, actions, added: Map<index, valueMac>, removed: index[] }` */
export const processAppStateSnapshot = (name, snapshot, keys, validate) => {
    const keyOf = makeKeyring(keys);
    const version = toNumber(snapshot.version?.version);
    // the last record of an index is the one that counts
    const records = new Map((snapshot.records ?? []).map(record => [indexOf(record), record]));
    const added = new Map();
    for (const [index, { value }] of records) {
        if (value?.blob?.length >= VALUE_MAC_LENGTH) {
            added.set(index, Buffer.from(value.blob.subarray(-VALUE_MAC_LENGTH)));
        }
    }
    const hash = LT_HASH_ANTI_TAMPERING.add(new Uint8Array(128), [...added.values()]);
    if (validate && !equal(generateSnapshotMac(hash, version, name, keyOf(snapshot.keyId).snapshotMacKey), snapshot.mac)) {
        throw named('LTHashMismatchError', 'snapshot MAC mismatch');
    }
    const actions = [...records.values()].map(record => openRecord(record, SET, keyOf, validate).action);
    return { version, hash: Buffer.from(hash), actions, added, removed: [] };
};
/** `previousMacs`: the value MAC each index of the patch had before it. */
export const processAppStatePatch = (name, patch, state, keys, previousMacs, validate) => {
    const keyOf = makeKeyring(keys);
    const version = toNumber(patch.version?.version);
    const blank = state.version === 0 && !state.hash.some(Boolean);
    if (!blank && version !== state.version + 1) {
        throw invalid(`patch version mismatch: expected ${state.version + 1}, got ${version}`);
    }
    const mutations = (patch.mutations ?? []).filter(m => m.record);
    if (validate) {
        const valueMacs = mutations.map(m => m.record.value?.blob?.subarray(-VALUE_MAC_LENGTH) ?? new Uint8Array(0));
        if (!equal(generatePatchMac(patch.snapshotMac ?? new Uint8Array(0), valueMacs, version, name, keyOf(patch.keyId).patchMacKey), patch.patchMac)) {
            throw invalid('patch MAC mismatch');
        }
    }
    const added = new Map();
    const removed = new Set();
    const actions = [];
    for (const { record, operation } of mutations) {
        const set = (operation ?? SET) !== REMOVE;
        const index = indexOf(record);
        if (validate && (set ? added : removed).has(index)) {
            throw invalid('duplicate index within a single patch');
        }
        const { valueMac, action } = openRecord(record, set ? SET : REMOVE, keyOf, validate);
        if (set) {
            added.set(index, valueMac);
        }
        else {
            removed.add(index);
        }
        actions.push(action);
    }
    // what an index had before goes out of the hash once, set or removed
    const previous = [...new Set([...added.keys(), ...removed])].map(index => previousMacs.get(index)).filter(Boolean);
    const hash = LT_HASH_ANTI_TAMPERING.subtractThenAdd(state.hash, previous, [...added.values()]);
    if (validate && !equal(generateSnapshotMac(hash, version, name, keyOf(patch.keyId).snapshotMacKey), patch.snapshotMac)) {
        throw named('LTHashMismatchError', 'mismatching LTHash');
    }
    return { version, hash: Buffer.from(hash), actions, added, removed: [...removed] };
};
