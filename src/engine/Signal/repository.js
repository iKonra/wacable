
import * as signal from '../../signal/index.js';
import { generateSignalPubKey } from '../Utils/crypto.js';
import { isHostedLidUser, isHostedPnUser, isLidUser, isPnUser, jidDecode, jidEncode, WAJIDDomains } from '../WABinary/index.js';
import { SenderKeyName } from './Group/sender-key-name.js';
import { SenderKeyRecord } from './Group/sender-key-record.js';
import { GroupCipher, GroupSessionBuilder, SenderKeyDistributionMessage } from './Group/index.js';
import { LIDMappingStore } from './lid-mapping.js';
/** The sender's identity key and the base key of a PreKeyWhisperMessage, or undefined when it is not one. */
function readPkmsg(ciphertext) {
    try {
        // the low bits of the first byte are the version
        if (!ciphertext || ciphertext.length < 2 || (ciphertext[0] & 0xf) !== 3) {
            return undefined;
        }
        const { identityKey, baseKey } = signal.decodePreKeyWhisperMessage(ciphertext.subarray(1));
        return { baseKey, identityKey: identityKey?.length === 33 ? new Uint8Array(identityKey) : undefined };
    }
    catch {
        return undefined;
    }
}
/** Group (`123-456@g.us`, `120363...@g.us`) and broadcast (`status@broadcast`, `123@broadcast`) JIDs. */
const SENDER_KEY_GROUP_ID = /^(?:\d+(?:-\d+)?@g\.us|(?:status|\d+)@broadcast)$/;
/** Statuses may use a ratchet of their own with the same person, kept next to the chat's. */
const statusRow = (id) => `${id}_status`;
const chatRow = (id) => id;
const hasOpenSession = (row) => {
    try {
        return !!row && signal.SessionRecord.deserialize(row).haveOpenSession();
    }
    catch {
        return false;
    }
};
export function makeSignalRepository(auth, logger, pnToLIDFunc) {
    const lidMapping = new LIDMappingStore(auth.keys, logger, pnToLIDFunc);
    const storage = signalStorage(auth, logger, chatRow);
    const statusStorage = signalStorage(auth, logger, statusRow);
    const parsedKeys = auth.keys;
    /**
     * The address a person's sessions are stored under: their LID once it is
     * known. Resolved before locking, so an operation on the phone number and
     * one on the LID wait for each other instead of overwriting the same session.
     */
    const addressOf = async (jid) => signal.ProtocolAddress.from(await resolveLIDSignalAddress(jidToSignalProtocolAddress(jid).toString(), lidMapping));
    const withSession = (addr, work) => {
        const id = addr.toString();
        return parsedKeys.transactWith({ records: [{ type: 'session', id }, { type: 'session', id: statusRow(id) }, { type: 'identity-key', id }] }, work);
    };
    const withSenderKey = (senderName, work) => parsedKeys.transactWith({ records: [{ type: 'sender-key', id: senderName.toString() }] }, work);
    // Sessions stored before device lists were kept: the session ids are the only
    // record of which devices we talk to. Read once, on the first migration that needs it.
    let devicesByPhone;
    const devicesFromSessionIds = async (user) => {
        if (!parsedKeys.listIds) {
            return undefined;
        }
        devicesByPhone ?? (devicesByPhone = (async () => {
            const index = new Map();
            for await (const id of parsedKeys.listIds('session')) {
                const match = /^(\d+)\.(\d+)$/.exec(id);
                if (match) {
                    index.set(match[1], [...(index.get(match[1]) ?? []), match[2]]);
                }
            }
            return index;
        })().catch(error => {
            devicesByPhone = undefined;
            throw error;
        }));
        return (await devicesByPhone).get(user);
    };
    const ensureSenderKeyAndCreateSkdm = async (group, meId) => {
        const senderName = jidToSignalSenderKeyName(group, meId);
        const senderNameStr = senderName.toString();
        const { [senderNameStr]: senderKey } = await auth.keys.get('sender-key', [senderNameStr]);
        if (!senderKey) {
            await storage.storeSenderKey(senderName, new SenderKeyRecord());
        }
        const skdm = await new GroupSessionBuilder(storage).create(senderName);
        return { senderName, skdm };
    };
    const repository = {
        decryptGroupMessage({ group, authorJid, msg }) {
            const senderName = jidToSignalSenderKeyName(group, authorJid);
            const cipher = new GroupCipher(storage, senderName);
            return withSenderKey(senderName, () => cipher.decrypt(msg));
        },
        async processSenderKeyDistributionMessage({ item, authorJid }) {
            const builder = new GroupSessionBuilder(storage);
            if (!item.groupId) {
                throw new Error('Group ID is required for sender key distribution message');
            }
            // the id comes from the sender and becomes part of a stored key's name
            if (!SENDER_KEY_GROUP_ID.test(item.groupId)) {
                throw new Error('Invalid group ID in sender key distribution message');
            }
            const senderName = jidToSignalSenderKeyName(item.groupId, authorJid);
            const senderMsg = new SenderKeyDistributionMessage(null, null, null, null, item.axolotlSenderKeyDistributionMessage);
            return withSenderKey(senderName, () => builder.process(senderName, senderMsg));
        },
        /** Statuses can come on a ratchet of their own (`sessionScope: 'status'`). */
        supportsStatusSessions: true,
        async decryptMessage({ jid, type, ciphertext, sessionScope }) {
            if (sessionScope !== undefined && sessionScope !== 'status') {
                throw new Error('Unsupported session scope');
            }
            if (type !== 'pkmsg' && type !== 'msg') {
                throw new Error(`Unknown message type: ${type}`);
            }
            const addr = await addressOf(jid);
            const id = addr.toString();
            const open = (from) => {
                const cipher = new signal.SessionCipher(from, addr);
                return type === 'pkmsg' ? cipher.decryptPreKeyWhisperMessage(ciphertext) : cipher.decryptWhisperMessage(ciphertext);
            };
            // One transaction: a message that turns out to be forged leaves neither
            // its identity key nor a reset session behind.
            return withSession(addr, async () => {
                const incoming = type === 'pkmsg' ? readPkmsg(ciphertext) : undefined;
                if (incoming?.identityKey && (await storage.saveIdentity(id, incoming.identityKey))) {
                    logger.info({ jid, addr: id }, 'identity key changed or new contact, session will be re-established');
                }
                if (sessionScope !== 'status') {
                    return open(storage);
                }
                try {
                    return await open(statusStorage);
                }
                catch (error) {
                    // Marked as a status, but built on the chat session we already share:
                    // its one-time pre-key went when that session began.
                    if (error instanceof signal.PreKeyError && incoming?.baseKey && (await storage.loadSession(id))?.getSession(incoming.baseKey)) {
                        logger.debug({ addr: id }, 'status decrypted with the chat session');
                        return open(storage);
                    }
                    throw error;
                }
            });
        },
        async encryptMessage({ jid, data }) {
            const addr = await addressOf(jid);
            return withSession(addr, async () => {
                const { type: sigType, body } = await new signal.SessionCipher(storage, addr).encrypt(data);
                return { type: sigType === 3 ? 'pkmsg' : 'msg', ciphertext: Buffer.from(body) };
            });
        },
        async encryptGroupMessage({ group, meId, data }) {
            return withSenderKey(jidToSignalSenderKeyName(group, meId), async () => {
                const { senderName, skdm } = await ensureSenderKeyAndCreateSkdm(group, meId);
                const ciphertext = await new GroupCipher(storage, senderName).encrypt(data);
                return { ciphertext, senderKeyDistributionMessage: skdm.serialize() };
            });
        },
        async getSenderKeyDistributionMessage({ group, meId }) {
            return withSenderKey(jidToSignalSenderKeyName(group, meId), async () => {
                const { skdm } = await ensureSenderKeyAndCreateSkdm(group, meId);
                return skdm.serialize();
            });
        },
        async hasSenderKey({ group, meId }) {
            const senderName = jidToSignalSenderKeyName(group, meId).toString();
            const { [senderName]: key } = await auth.keys.get('sender-key', [senderName]);
            return !!key;
        },
        async getSessionInfo(jid) {
            const session = await storage.loadSession((await addressOf(jid)).toString());
            if (!session) {
                return null;
            }
            const open = session.getOpenSession?.();
            const baseKey = open?.indexInfo?.baseKey;
            const registrationId = open?.registrationId;
            if (!baseKey || typeof registrationId !== 'number') {
                return null;
            }
            return { baseKey: new Uint8Array(baseKey), registrationId };
        },
        async injectE2ESession({ jid, session }) {
            logger.trace({ jid }, 'injecting E2EE session');
            const addr = await addressOf(jid);
            // a bundle without a one-time pre-key is valid (X3DH without DH4)
            return withSession(addr, () => new signal.SessionBuilder(storage, addr).initOutgoing(session));
        },
        jidToSignalProtocolAddress(jid) {
            return jidToSignalProtocolAddress(jid).toString();
        },
        // Optimized direct access to LID mapping store
        lidMapping,
        async validateSession(jid, sessionScope) {
            try {
                const session = await (sessionScope === 'status' ? statusStorage : storage).loadSession((await addressOf(jid)).toString());
                if (!session) {
                    return { exists: false, reason: 'no session' };
                }
                if (!session.haveOpenSession()) {
                    return { exists: false, reason: 'no open session' };
                }
                return { exists: true };
            }
            catch (error) {
                return { exists: false, reason: 'validation error' };
            }
        },
        /** Without a scope both ratchets go: the device starts over. */
        async deleteSession(jids, sessionScope) {
            const ids = await Promise.all(jids.map(async (jid) => (await addressOf(jid)).toString()));
            const rows = ids.flatMap(id => [...(sessionScope === 'status' ? [] : [id]), ...(sessionScope === 'default' ? [] : [statusRow(id)])]);
            if (rows.length) {
                await parsedKeys.transactWith({ records: rows.map(id => ({ type: 'session', id })) }, () => parsedKeys.set({ session: Object.fromEntries(rows.map(id => [id, null])) }));
            }
        },
        close() {
            lidMapping.close();
        },
        /** Moves the sessions of a phone number, all its devices, to its LID. */
        async migrateSession(fromJid, toJid) {
            if (!fromJid || (!isLidUser(toJid) && !isHostedLidUser(toJid))) {
                return { migrated: 0, skipped: 0, total: 0 };
            }
            if (!isPnUser(fromJid) && !isHostedPnUser(fromJid)) {
                return { migrated: 0, skipped: 0, total: 1 };
            }
            const pn = jidDecode(fromJid);
            const lid = jidDecode(toJid);
            const { [pn.user]: userDevices } = await parsedKeys.get('device-list', [pn.user]);
            const devices = new Set((userDevices ?? (await devicesFromSessionIds(pn.user)) ?? ['0']).map(String));
            devices.add(String(pn.device ?? 0));
            const routes = [];
            for (const device of devices) {
                if (!/^\d+$/.test(device)) {
                    continue;
                }
                const target = jidToSignalProtocolAddress(jidEncode(lid.user, device === '99' ? 'hosted.lid' : 'lid', Number(device))).toString();
                // device 99 was stored both as a plain and as a hosted address; a live hosted one wins
                const sources = [...(device === '99' ? [`${pn.user}_${WAJIDDomains.HOSTED}.99`] : []), `${pn.user}.${device}`];
                for (const row of [chatRow, statusRow]) {
                    routes.push({ device, target: row(target), sources: sources.map(row) });
                }
            }
            const ids = [...new Set(routes.flatMap(r => [r.target, ...r.sources]))];
            return parsedKeys.transactWith({ records: ids.map(id => ({ type: 'session', id })) }, async () => {
                const sessions = await parsedKeys.get('session', ids);
                const updates = {};
                const seen = new Set();
                const migrated = new Set();
                for (const { device, target, sources } of routes) {
                    if (sources.some(id => sessions[id])) {
                        seen.add(device);
                    }
                    const source = sources.find(id => hasOpenSession(sessions[id]));
                    // a session that already lives under the LID is the current one
                    if (source && !hasOpenSession(sessions[target])) {
                        updates[target] = sessions[source];
                        updates[source] = null;
                        migrated.add(device);
                    }
                }
                if (migrated.size) {
                    await parsedKeys.set({ session: updates });
                    logger.debug({ fromJid, migratedSessions: migrated.size }, 'sessions moved to the LID');
                }
                return { migrated: migrated.size, skipped: seen.size - migrated.size, total: seen.size };
            });
        }
    };
    return repository;
}
const jidToSignalProtocolAddress = (jid) => {
    const decoded = jidDecode(jid);
    const { user, device, server, domainType } = decoded;
    if (!user) {
        throw new Error(`JID decoded but user is empty: "${jid}" -> user: "${user}", server: "${server}", device: ${device}`);
    }
    const signalUser = domainType !== WAJIDDomains.WHATSAPP ? `${user}_${domainType}` : user;
    const finalDevice = device || 0;
    if (device === 99 && decoded.server !== 'hosted' && decoded.server !== 'hosted.lid') {
        throw new Error('Unexpected non-hosted device JID with device 99. This ID seems invalid. ID:' + jid);
    }
    return new signal.ProtocolAddress(signalUser, finalDevice);
};
const jidToSignalSenderKeyName = (group, user) => {
    return new SenderKeyName(group, jidToSignalProtocolAddress(user));
};
/** The LID address of a phone number address, when the mapping is known. */
async function resolveLIDSignalAddress(id, lidMapping) {
    const [deviceId, device] = id.split('.');
    const [user, domainType_] = deviceId.split('_');
    const domainType = parseInt(domainType_ || '0');
    if (domainType === WAJIDDomains.LID || domainType === WAJIDDomains.HOSTED_LID) {
        return id;
    }
    const pnJid = `${user}${device !== '0' ? `:${device}` : ''}@${domainType === WAJIDDomains.HOSTED ? 'hosted' : 's.whatsapp.net'}`;
    const lidForPN = await lidMapping.getLIDForPN(pnJid);
    return lidForPN ? jidToSignalProtocolAddress(lidForPN).toString() : id;
}
/** Signal's storage over the session's keys. Ids are resolved addresses; `row` says which ratchet. */
function signalStorage({ creds, keys }, logger, row) {
    return {
        loadSession: async (id) => {
            // A read failure propagates: treating it as "no session" would
            // re-negotiate and overwrite a session that is still valid on disk.
            const { [row(id)]: sess } = await keys.get('session', [row(id)]);
            if (!sess) {
                return null;
            }
            try {
                return signal.SessionRecord.deserialize(sess);
            }
            catch (err) {
                // Corrupt record: start over, but leave a trace of it.
                logger?.warn({ err, jid: row(id) }, 'corrupt Signal session record discarded; a new session will be negotiated');
                return null;
            }
        },
        storeSession: async (id, session) => {
            await keys.set({ session: { [row(id)]: session.serialize() } });
        },
        isTrustedIdentity: () => {
            return true; // TOFU - Trust on First Use (same as WhatsApp Web)
        },
        loadIdentityKey: async (id) => {
            const { [id]: key } = await keys.get('identity-key', [id]);
            return key || undefined;
        },
        saveIdentity: async (id, identityKey) => {
            const { [id]: existingKey } = await keys.get('identity-key', [id]);
            const keysMatch = existingKey?.length === identityKey.length && existingKey.every((byte, i) => byte === identityKey[i]);
            if (existingKey && !keysMatch) {
                // Identity changed - clear both ratchets and update key
                await keys.set({
                    session: { [id]: null, [statusRow(id)]: null },
                    'identity-key': { [id]: identityKey }
                });
                return true;
            }
            if (!existingKey) {
                // New contact - Trust on First Use (TOFU)
                await keys.set({ 'identity-key': { [id]: identityKey } });
                return true;
            }
            return false;
        },
        loadPreKey: async (id) => {
            const keyId = id.toString();
            const { [keyId]: key } = await keys.get('pre-key', [keyId]);
            if (key) {
                return {
                    privKey: Buffer.from(key.private),
                    pubKey: Buffer.from(key.public)
                };
            }
        },
        removePreKey: (id) => keys.set({ 'pre-key': { [id]: null } }),
        loadSignedPreKey: () => {
            const key = creds.signedPreKey;
            return {
                privKey: Buffer.from(key.keyPair.private),
                pubKey: Buffer.from(key.keyPair.public)
            };
        },
        loadSenderKey: async (senderKeyName) => {
            const keyId = senderKeyName.toString();
            const { [keyId]: key } = await keys.get('sender-key', [keyId]);
            if (key) {
                return SenderKeyRecord.deserialize(key);
            }
            return new SenderKeyRecord();
        },
        storeSenderKey: async (senderKeyName, key) => {
            const keyId = senderKeyName.toString();
            const serialized = JSON.stringify(key.serialize());
            await keys.set({ 'sender-key': { [keyId]: Buffer.from(serialized, 'utf-8') } });
        },
        getOurRegistrationId: () => creds.registrationId,
        getOurIdentity: () => {
            const { signedIdentityKey } = creds;
            return {
                privKey: Buffer.from(signedIdentityKey.private),
                pubKey: Buffer.from(generateSignalPubKey(signedIdentityKey.public))
            };
        }
    };
}
