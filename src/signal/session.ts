/**
 * 1:1 sessions: X3DH to start them and the Double Ratchet to run them,
 * Signal protocol version 3 as WhatsApp uses it.
 *
 * Specs: https://signal.org/docs/specifications/x3dh/ and
 * https://signal.org/docs/specifications/doubleratchet/
 *
 * Differences from the legacy JS library, on purpose:
 * - The signed pre-key signature of a bundle is verified (it was skipped).
 * - A decryption attempt runs on a copy of each candidate session, so a
 *   failed attempt never leaves a half-advanced ratchet behind.
 * - MACs are compared in constant time; nothing is written to the console.
 */

import { ProtocolAddress, queueJob } from './address.js';
import { calculateAgreement, generateKeyPair, serializePublicKey, verifySignature, type KeyPair } from './curve.js';
import { calculateMAC, decrypt, deriveSecrets, encrypt, verifyMAC } from './crypto.js';
import { MessageCounterError, PreKeyError, SessionError, UntrustedIdentityKeyError } from './errors.js';
import {
  decodePreKeyWhisperMessage,
  decodeWhisperMessage,
  encodePreKeyWhisperMessage,
  encodeWhisperMessage,
  type PreKeyWhisperMessage,
} from './proto.js';
import { BaseKeyType, ChainType, SessionRecord, type Chain, type SessionEntry } from './record.js';

export const VERSION = 3;
const VERSION_BYTE = (VERSION << 4) | VERSION;
const MAC_LENGTH = 8;
/** How far ahead of the chain a message may be before we refuse to derive keys. */
const MAX_SKIP = 2000;
/**
 * Skipped message keys kept per chain (oldest evicted), and receiving chains
 * kept per session (oldest dropped): the same bounds as Signal's libsignal.
 * Without them every ratchet turn added a chain forever, and every decryption
 * cloned the whole, ever-growing record.
 */
export const MAX_MESSAGE_KEYS = 2000;
export const MAX_RECEIVING_CHAINS = 5;

const INFO_TEXT = Buffer.from('WhisperText');
const INFO_RATCHET = Buffer.from('WhisperRatchet');
const INFO_MESSAGE_KEYS = Buffer.from('WhisperMessageKeys');
const ZERO_SALT = Buffer.alloc(32);
const CHAIN_SEED_MESSAGE = Buffer.of(1);
const CHAIN_SEED_NEXT = Buffer.of(2);

type MaybePromise<T> = T | Promise<T>;

/** What the session layer needs from a key store. */
export interface SignalStorage {
  loadSession(id: string): MaybePromise<SessionRecord | null | undefined>;
  storeSession(id: string, record: SessionRecord): MaybePromise<void>;
  isTrustedIdentity(id: string, identityKey: Buffer): MaybePromise<boolean>;
  loadPreKey(id: number): MaybePromise<KeyPair | null | undefined>;
  removePreKey(id: number): MaybePromise<unknown>;
  loadSignedPreKey(id: number): MaybePromise<KeyPair | null | undefined>;
  getOurRegistrationId(): MaybePromise<number>;
  getOurIdentity(): MaybePromise<KeyPair>;
}

/** A peer's pre-key bundle, as fetched from the server. */
export interface PreKeyBundle {
  identityKey: Buffer;
  registrationId: number;
  signedPreKey: { keyId: number; publicKey: Buffer; signature: Buffer };
  preKey?: { keyId: number; publicKey: Buffer };
}

export interface EncryptResult {
  /** 3 = PreKeyWhisperMessage (`pkmsg`), 1 = WhisperMessage (`msg`). */
  type: 1 | 3;
  body: Buffer;
  registrationId?: number;
}

function assertVersion(byte: number | undefined, what: string): void {
  if (byte === undefined) throw new Error(`Empty ${what}`);
  const max = byte & 0xf;
  const min = byte >> 4;
  if (max > VERSION || min < VERSION) throw new Error(`Incompatible version number on ${what}`);
}

// ---- Key schedule -------------------------------------------------------

function ratchetStep(session: SessionEntry, remoteKey: Buffer, sending: boolean): void {
  const ratchet = session.currentRatchet;
  const shared = calculateAgreement(remoteKey, ratchet.ephemeralKeyPair.privKey);
  const [rootKey, chainKey] = deriveSecrets(shared, ratchet.rootKey, INFO_RATCHET, 2) as [Buffer, Buffer];
  session.addChain(sending ? ratchet.ephemeralKeyPair.pubKey : remoteKey, {
    messageKeys: {},
    chainKey: { counter: -1, key: chainKey },
    chainType: sending ? ChainType.SENDING : ChainType.RECEIVING,
  });
  ratchet.rootKey = rootKey;
}

/** Derives message keys up to and including `counter`. */
function fillMessageKeys(chain: Chain, counter: number): void {
  if (chain.chainKey.counter >= counter) return;
  if (counter - chain.chainKey.counter > MAX_SKIP) {
    throw new SessionError(`Over ${MAX_SKIP} messages into the future!`);
  }
  let key = chain.chainKey.key;
  if (key === undefined) throw new SessionError('Chain closed');
  while (chain.chainKey.counter < counter) {
    chain.messageKeys[chain.chainKey.counter + 1] = calculateMAC(key, CHAIN_SEED_MESSAGE);
    key = calculateMAC(key, CHAIN_SEED_NEXT);
    chain.chainKey.counter += 1;
  }
  chain.chainKey.key = key;
  // Integer-like keys iterate in ascending order: the first ones are the oldest.
  const stored = Object.keys(chain.messageKeys);
  for (let i = 0; i < stored.length - MAX_MESSAGE_KEYS; i++) delete chain.messageKeys[stored[i]!];
}

function maybeStepRatchet(session: SessionEntry, remoteKey: Buffer, previousCounter: number): void {
  if (session.getChain(remoteKey)) return;
  const ratchet = session.currentRatchet;
  const previous = session.getChain(ratchet.lastRemoteEphemeralKey);
  if (previous) {
    fillMessageKeys(previous, previousCounter);
    delete previous.chainKey.key; // close the old receiving chain, keeping its skipped keys
  }
  ratchetStep(session, remoteKey, false);
  session.pruneReceivingChains(MAX_RECEIVING_CHAINS);
  const ourChain = session.getChain(ratchet.ephemeralKeyPair.pubKey);
  if (ourChain) {
    ratchet.previousCounter = ourChain.chainKey.counter;
    session.deleteChain(ratchet.ephemeralKeyPair.pubKey);
  }
  ratchet.ephemeralKeyPair = generateKeyPair();
  ratchetStep(session, remoteKey, true);
  ratchet.lastRemoteEphemeralKey = remoteKey;
}

function messageKeys(seed: Buffer): { cipherKey: Buffer; macKey: Buffer; iv: Buffer } {
  const [cipherKey, macKey, ivSeed] = deriveSecrets(seed, ZERO_SALT, INFO_MESSAGE_KEYS) as [Buffer, Buffer, Buffer];
  return { cipherKey, macKey, iv: ivSeed.subarray(0, 16) };
}

function macInput(senderIdentity: Buffer, receiverIdentity: Buffer, body: Buffer): Buffer {
  return Buffer.concat([serializePublicKey(senderIdentity), serializePublicKey(receiverIdentity), Buffer.of(VERSION_BYTE), body]);
}

// ---- Session setup (X3DH) ----------------------------------------------

export class SessionBuilder {
  constructor(private readonly storage: SignalStorage, readonly addr: ProtocolAddress) {}

  /** Starts a session from a peer's pre-key bundle (we send first). */
  async initOutgoing(device: PreKeyBundle): Promise<void> {
    const fqAddr = this.addr.toString();
    return queueJob(fqAddr, async () => {
      if (!(await this.storage.isTrustedIdentity(fqAddr, device.identityKey))) {
        throw new UntrustedIdentityKeyError(fqAddr, device.identityKey);
      }
      const signedKey = serializePublicKey(device.signedPreKey.publicKey);
      if (!verifySignature(device.identityKey, signedKey, device.signedPreKey.signature)) {
        throw new PreKeyError('Invalid signed pre-key signature');
      }
      const baseKey = generateKeyPair();
      const session = await this.initSession(true, baseKey, undefined, device.identityKey, device.preKey?.publicKey, signedKey, device.registrationId);
      session.pendingPreKey = { signedKeyId: device.signedPreKey.keyId, baseKey: baseKey.pubKey };
      if (device.preKey) session.pendingPreKey.preKeyId = device.preKey.keyId;
      let record = await this.storage.loadSession(fqAddr);
      if (!record) {
        record = new SessionRecord();
      } else {
        const open = record.getOpenSession();
        if (open) record.closeSession(open);
      }
      record.setSession(session);
      await this.storage.storeSession(fqAddr, record);
    });
  }

  /**
   * Sets up the session a PreKeyWhisperMessage asks for (they sent first).
   * Returns the one-time pre-key id it consumed, if any.
   */
  async initIncoming(record: SessionRecord, message: PreKeyWhisperMessage): Promise<number | undefined> {
    const fqAddr = this.addr.toString();
    if (!(await this.storage.isTrustedIdentity(fqAddr, message.identityKey))) {
      throw new UntrustedIdentityKeyError(fqAddr, message.identityKey);
    }
    if (record.getSession(message.baseKey)) return undefined; // we simply have not replied yet
    const preKeyPair = message.preKeyId !== undefined ? await this.storage.loadPreKey(message.preKeyId) : undefined;
    if (message.preKeyId !== undefined && !preKeyPair) throw new PreKeyError('Invalid PreKey ID');
    const signedPreKeyPair = await this.storage.loadSignedPreKey(message.signedPreKeyId);
    if (!signedPreKeyPair) throw new PreKeyError('Missing SignedPreKey');
    const open = record.getOpenSession();
    if (open) record.closeSession(open);
    record.setSession(
      await this.initSession(false, preKeyPair ?? undefined, signedPreKeyPair, message.identityKey, message.baseKey, undefined, message.registrationId),
    );
    return message.preKeyId;
  }

  private async initSession(
    isInitiator: boolean,
    ourEphemeralKey: KeyPair | undefined,
    ourSignedKey: KeyPair | undefined,
    theirIdentityKey: Buffer,
    theirEphemeralKey: Buffer | undefined,
    theirSignedKey: Buffer | undefined,
    registrationId: number | undefined,
  ): Promise<SessionEntry> {
    let signedPair: KeyPair;
    let theirSigned: Buffer;
    if (isInitiator) {
      if (ourSignedKey || !ourEphemeralKey) throw new Error('Invalid call to initSession');
      signedPair = ourEphemeralKey; // our base key plays both roles
      if (!theirSignedKey) throw new Error('Invalid call to initSession');
      theirSigned = theirSignedKey;
    } else {
      if (theirSignedKey || !theirEphemeralKey || !ourSignedKey) throw new Error('Invalid call to initSession');
      signedPair = ourSignedKey;
      theirSigned = theirEphemeralKey; // their base key plays both roles
    }
    const ourIdentity = await this.storage.getOurIdentity();
    const dhIdentitySigned = calculateAgreement(theirSigned, ourIdentity.privKey);
    const dhSignedIdentity = calculateAgreement(theirIdentityKey, signedPair.privKey);
    const dhSignedSigned = calculateAgreement(theirSigned, signedPair.privKey);
    const parts: Uint8Array[] = [Buffer.alloc(32, 0xff)];
    // X3DH order: DH(IKa, SPKb) || DH(EKa, IKb) || DH(EKa, SPKb) [|| DH(EKa, OPKb)]
    if (isInitiator) parts.push(dhIdentitySigned, dhSignedIdentity);
    else parts.push(dhSignedIdentity, dhIdentitySigned);
    parts.push(dhSignedSigned);
    if (ourEphemeralKey && theirEphemeralKey) {
      parts.push(calculateAgreement(theirEphemeralKey, ourEphemeralKey.privKey));
    }
    const [rootKey] = deriveSecrets(Buffer.concat(parts), ZERO_SALT, INFO_TEXT) as [Buffer];
    const session = SessionRecord.createEntry();
    const now = Date.now();
    session.registrationId = registrationId;
    session.currentRatchet = {
      rootKey,
      ephemeralKeyPair: isInitiator ? generateKeyPair() : signedPair,
      lastRemoteEphemeralKey: theirSigned,
      previousCounter: 0,
    };
    session.indexInfo = {
      created: now,
      used: now,
      remoteIdentityKey: theirIdentityKey,
      baseKey: isInitiator ? signedPair.pubKey : theirSigned,
      baseKeyType: isInitiator ? BaseKeyType.OURS : BaseKeyType.THEIRS,
      closed: -1,
    };
    // The initiator can send right away; the responder builds its sending
    // chain when the first message's ratchet key arrives.
    if (isInitiator) ratchetStep(session, theirSigned, true);
    return session;
  }
}

// ---- Messages (Double Ratchet) -----------------------------------------

export class SessionCipher {
  constructor(private readonly storage: SignalStorage, readonly addr: ProtocolAddress) {
    if (!(addr instanceof ProtocolAddress)) throw new TypeError('protocolAddress must be a ProtocolAddress');
  }

  toString(): string {
    return `<SessionCipher(${this.addr.toString()})>`;
  }

  private async getRecord(): Promise<SessionRecord | null | undefined> {
    const record = await this.storage.loadSession(this.addr.toString());
    if (record && !(record instanceof SessionRecord)) throw new TypeError('SessionRecord type expected from loadSession');
    return record;
  }

  private async storeRecord(record: SessionRecord): Promise<void> {
    record.removeOldSessions();
    await this.storage.storeSession(this.addr.toString(), record);
  }

  private queue<T>(job: () => Promise<T>): Promise<T> {
    return queueJob(this.addr.toString(), job);
  }

  async encrypt(data: Uint8Array): Promise<EncryptResult> {
    const ourIdentity = await this.storage.getOurIdentity();
    return this.queue(async () => {
      const record = await this.getRecord();
      if (!record) throw new SessionError('No sessions');
      const session = record.getOpenSession();
      if (!session) throw new SessionError('No open session');
      const remoteIdentityKey = session.indexInfo.remoteIdentityKey;
      if (!(await this.storage.isTrustedIdentity(this.addr.toString(), remoteIdentityKey))) {
        throw new UntrustedIdentityKeyError(this.addr.toString(), remoteIdentityKey);
      }
      const chain = session.getChain(session.currentRatchet.ephemeralKeyPair.pubKey);
      if (!chain || chain.chainType === ChainType.RECEIVING) throw new SessionError('Tried to encrypt on a receiving chain');
      fillMessageKeys(chain, chain.chainKey.counter + 1);
      const counter = chain.chainKey.counter;
      const keys = messageKeys(chain.messageKeys[counter]!);
      delete chain.messageKeys[counter];
      const proto = encodeWhisperMessage({
        ephemeralKey: session.currentRatchet.ephemeralKeyPair.pubKey,
        counter,
        previousCounter: session.currentRatchet.previousCounter,
        ciphertext: encrypt(keys.cipherKey, data, keys.iv),
      });
      const mac = calculateMAC(keys.macKey, macInput(ourIdentity.pubKey, remoteIdentityKey, proto)).subarray(0, MAC_LENGTH);
      const message = Buffer.concat([Buffer.of(VERSION_BYTE), proto, mac]);
      await this.storeRecord(record);
      if (!session.pendingPreKey) return { type: 1, body: message, registrationId: session.registrationId };
      const preKeyMessage = encodePreKeyWhisperMessage({
        preKeyId: session.pendingPreKey.preKeyId,
        baseKey: session.pendingPreKey.baseKey,
        identityKey: ourIdentity.pubKey,
        message,
        registrationId: await this.storage.getOurRegistrationId(),
        signedPreKeyId: session.pendingPreKey.signedKeyId,
      });
      return { type: 3, body: Buffer.concat([Buffer.of(VERSION_BYTE), preKeyMessage]), registrationId: session.registrationId };
    });
  }

  async decryptWhisperMessage(data: Uint8Array): Promise<Buffer> {
    const message = Buffer.from(data);
    return this.queue(async () => {
      const record = await this.getRecord();
      if (!record) throw new SessionError('No session record');
      const sessions = record.getSessions();
      if (!sessions.length) throw new SessionError('No sessions available');
      let firstError: unknown;
      for (const candidate of sessions) {
        const attempt = candidate.clone();
        let plaintext: Buffer;
        try {
          plaintext = await this.decryptWithSession(message, attempt);
        } catch (error) {
          // A used key on the right session is the most useful error to surface.
          if (error instanceof MessageCounterError) firstError = error;
          firstError ??= error;
          continue;
        }
        attempt.indexInfo.used = Date.now();
        record.setSession(attempt);
        const remoteIdentityKey = attempt.indexInfo.remoteIdentityKey;
        if (!(await this.storage.isTrustedIdentity(this.addr.toString(), remoteIdentityKey))) {
          throw new UntrustedIdentityKeyError(this.addr.toString(), remoteIdentityKey);
        }
        await this.storeRecord(record);
        return plaintext;
      }
      if (firstError instanceof MessageCounterError) throw firstError;
      const err = new SessionError('No matching sessions found for message');
      (err as { cause?: unknown }).cause = firstError;
      throw err;
    });
  }

  async decryptPreKeyWhisperMessage(data: Uint8Array): Promise<Buffer> {
    const buffer = Buffer.from(data);
    assertVersion(buffer[0], 'PreKeyWhisperMessage');
    return this.queue(async () => {
      let record = await this.getRecord();
      const preKeyProto = decodePreKeyWhisperMessage(buffer.subarray(1));
      if (!record) {
        if (preKeyProto.registrationId === undefined) throw new Error('No registrationId');
        record = new SessionRecord();
      }
      const builder = new SessionBuilder(this.storage, this.addr);
      const preKeyId = await builder.initIncoming(record, preKeyProto);
      const session = record.getSession(preKeyProto.baseKey);
      if (!session) throw new SessionError('No session for PreKeyWhisperMessage');
      const plaintext = await this.decryptWithSession(preKeyProto.message, session);
      await this.storeRecord(record);
      if (preKeyId !== undefined) await this.storage.removePreKey(preKeyId);
      return plaintext;
    });
  }

  private async decryptWithSession(messageBuffer: Buffer, session: SessionEntry): Promise<Buffer> {
    assertVersion(messageBuffer[0], 'WhisperMessage');
    if (messageBuffer.length < 1 + MAC_LENGTH) throw new SessionError('WhisperMessage too short');
    const proto = messageBuffer.subarray(1, -MAC_LENGTH);
    const message = decodeWhisperMessage(proto);
    maybeStepRatchet(session, message.ephemeralKey, message.previousCounter);
    const chain = session.getChain(message.ephemeralKey);
    if (!chain || chain.chainType === ChainType.SENDING) throw new SessionError('Tried to decrypt on a sending chain');
    fillMessageKeys(chain, message.counter);
    const seed = chain.messageKeys[message.counter];
    if (!seed) {
      // Most likely a duplicate: the server redelivered a message we already decrypted.
      throw new MessageCounterError('Key used already or never filled');
    }
    delete chain.messageKeys[message.counter];
    const keys = messageKeys(seed);
    const ourIdentity = await this.storage.getOurIdentity();
    // A MAC failure here usually means "wrong session", not corruption.
    verifyMAC(macInput(session.indexInfo.remoteIdentityKey, ourIdentity.pubKey, proto), keys.macKey, messageBuffer.subarray(-MAC_LENGTH), MAC_LENGTH);
    const plaintext = decrypt(keys.cipherKey, message.ciphertext, keys.iv);
    delete session.pendingPreKey;
    return plaintext;
  }

  async hasOpenSession(): Promise<boolean> {
    return this.queue(async () => !!(await this.getRecord())?.haveOpenSession());
  }

  async closeOpenSession(): Promise<void> {
    return this.queue(async () => {
      const record = await this.getRecord();
      const open = record?.getOpenSession();
      if (record && open) {
        record.closeSession(open);
        await this.storeRecord(record);
      }
    });
  }
}
