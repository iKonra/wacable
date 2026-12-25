/**
 * Group messages (Signal sender keys): each member encrypts once for the whole
 * group with a chain of its own, which it hands to the others beforehand.
 *
 * A record holds the last few chains of one member in one group, as JSON in
 * the layout session folders already use. Binary values stay encoded until
 * they are needed: a chain can keep up to 2000 keys of messages not seen yet,
 * and turning all of them into Buffers for every message is what makes a busy
 * group slow.
 */
import { randomBytes, randomInt } from 'node:crypto';
import { reviver } from '../auth/buffer-json.js';
import { calculateMAC, decrypt, deriveSecrets, encrypt } from './crypto.js';
import { calculateSignature, generateKeyPair, serializePublicKey, verifySignature } from './curve.js';
import { MessageCounterError, SessionError } from './errors.js';
import { decodeSenderKeyDistributionMessage, decodeSenderKeyMessage, encodeSenderKeyDistributionMessage, encodeSenderKeyMessage } from './proto.js';

const VERSION_BYTE = 0x33;
const SIGNATURE_LENGTH = 64;
const MAX_CHAINS = 5;
/** Keys kept for messages that were skipped, and how far ahead a message may jump. */
const MAX_SKIPPED = 2000;
const NO_SALT = Buffer.alloc(32);
const INFO = Buffer.from('WhisperGroup');
const MESSAGE_SEED = Buffer.of(1);
const CHAIN_SEED = Buffer.of(2);

/** A Buffer, or one as JSON holds it. */
type Stored = Uint8Array | { type: 'Buffer'; data: unknown };

interface Chain {
  senderKeyId: number;
  senderChainKey: { iteration: number; seed: Stored };
  senderSigningKey: { public: Stored; private?: Stored };
  senderMessageKeys: { iteration: number; seed: Stored }[];
}

const bytes = (value: Stored | undefined): Buffer => {
  const data = value instanceof Uint8Array ? value : reviver('', value);
  return data instanceof Uint8Array ? Buffer.from(data) : Buffer.alloc(0);
};
const stored = (value: Uint8Array): Stored => ({ type: 'Buffer', data: Buffer.from(value).toString('base64') });

function messageKey(seed: Buffer): { iv: Buffer; key: Buffer } {
  const okm = Buffer.concat(deriveSecrets(seed, NO_SALT, INFO, 2));
  return { iv: okm.subarray(0, 16), key: okm.subarray(16, 48) };
}

export class SenderKeyRecord {
  private constructor(private readonly chains: Chain[]) {}

  /** From what is stored, or empty. */
  static deserialize(data?: Uint8Array | string | null): SenderKeyRecord {
    if (!data) return new SenderKeyRecord([]);
    const chains = JSON.parse(typeof data === 'string' ? data : Buffer.from(data).toString('utf8'));
    if (!Array.isArray(chains)) throw new Error('Invalid sender key record');
    for (const chain of chains) if (!Array.isArray(chain.senderMessageKeys)) chain.senderMessageKeys = [];
    return new SenderKeyRecord(chains);
  }

  serialize(): Buffer { return Buffer.from(JSON.stringify(this.chains)); }

  get isEmpty(): boolean { return this.chains.length === 0; }

  /** Our own chain, created the first time: what a member needs to read our next messages. */
  distribute(): Buffer {
    if (this.isEmpty) {
      const { pubKey, privKey } = generateKeyPair();
      this.chains.push({
        senderKeyId: randomInt(2147483647),
        senderChainKey: { iteration: 0, seed: stored(randomBytes(32)) },
        senderSigningKey: { public: stored(pubKey), private: stored(privKey) },
        senderMessageKeys: [],
      });
    }
    const { senderKeyId: id, senderChainKey: { iteration, seed }, senderSigningKey } = this.chains.at(-1)!;
    const message = encodeSenderKeyDistributionMessage({ id, iteration, chainKey: bytes(seed), signingKey: serializePublicKey(bytes(senderSigningKey.public)) });
    return Buffer.concat([Buffer.of(VERSION_BYTE), message]);
  }

  /** Another member's chain, as `distribute()` gave it. */
  accept(distribution: Uint8Array): void {
    const { id, iteration, chainKey, signingKey } = decodeSenderKeyDistributionMessage(distribution.subarray(1));
    if (chainKey.length !== 32) throw new Error('Invalid sender key distribution message');
    const chain: Chain = {
      senderKeyId: id,
      senderChainKey: { iteration, seed: stored(chainKey) },
      senderSigningKey: { public: stored(serializePublicKey(signingKey)), private: stored(Buffer.alloc(0)) },
      senderMessageKeys: [],
    };
    const known = this.chains.findIndex((c) => c.senderKeyId === id);
    if (known >= 0) {
      const [old] = this.chains.splice(known, 1);
      if (serializePublicKey(bytes(old!.senderSigningKey.public)).equals(serializePublicKey(signingKey))) {
        // The same chain again: ours can still reach every message from where it
        // is, unless the new one is too far ahead. Earlier messages stay readable.
        chain.senderMessageKeys = old!.senderMessageKeys;
        if (iteration - old!.senderChainKey.iteration <= MAX_SKIPPED) chain.senderChainKey = old!.senderChainKey;
      }
    }
    this.chains.push(chain);
    if (this.chains.length > MAX_CHAINS) this.chains.shift();
  }

  /** Encrypts with our own chain (`distribute()` must have been called once). */
  encrypt(plaintext: Uint8Array): Buffer {
    const chain = this.chains.at(-1);
    if (!chain) throw new Error('No session to encrypt message');
    const { iteration } = chain.senderChainKey;
    const chainKey = bytes(chain.senderChainKey.seed);
    const { iv, key } = messageKey(calculateMAC(chainKey, MESSAGE_SEED));
    const message = encodeSenderKeyMessage({ id: chain.senderKeyId, iteration, ciphertext: encrypt(key, plaintext, iv) });
    const signed = Buffer.concat([Buffer.of(VERSION_BYTE), message]);
    const signature = calculateSignature(bytes(chain.senderSigningKey.private), signed);
    chain.senderChainKey = { iteration: iteration + 1, seed: stored(calculateMAC(chainKey, CHAIN_SEED)) };
    // Nobody reads our own messages with this record. Older versions skipped
    // every other key when sending and left them here, up to 2000.
    chain.senderMessageKeys = [];
    return Buffer.concat([signed, signature]);
  }

  /** Decrypts another member's message. The record only changes if it can be read. */
  decrypt(data: Uint8Array): Buffer {
    if (data.length <= SIGNATURE_LENGTH + 1 || data[0]! >> 4 !== VERSION_BYTE >> 4) throw new Error('InvalidMessageException: not a sender key message');
    const signed = data.subarray(0, data.length - SIGNATURE_LENGTH);
    const { id, iteration, ciphertext } = decodeSenderKeyMessage(signed.subarray(1));
    const chain = this.chains.find((c) => c.senderKeyId === id);
    if (!chain) throw new SessionError('No session found to decrypt message');
    if (!verifySignature(bytes(chain.senderSigningKey.public), signed, data.subarray(-SIGNATURE_LENGTH))) throw new Error('Invalid signature!');

    const open = (seed: Buffer): Buffer => {
      const { iv, key } = messageKey(seed);
      try { return decrypt(key, ciphertext, iv); } catch { throw new Error('InvalidMessageException'); }
    };
    const at = chain.senderChainKey.iteration;
    if (iteration < at) {
      const index = chain.senderMessageKeys.findIndex((k) => k.iteration === iteration);
      // a redelivery of a message already read: acknowledged, not asked for again
      if (index < 0) throw new MessageCounterError('Key used already or never filled');
      const plaintext = open(bytes(chain.senderMessageKeys[index]!.seed));
      chain.senderMessageKeys.splice(index, 1);
      return plaintext;
    }
    if (iteration - at > MAX_SKIPPED) throw new Error('Over 2000 messages into the future!');
    let chainKey = bytes(chain.senderChainKey.seed);
    const skipped: Chain['senderMessageKeys'] = [];
    for (let i = at; i < iteration; i++) {
      skipped.push({ iteration: i, seed: stored(calculateMAC(chainKey, MESSAGE_SEED)) });
      chainKey = calculateMAC(chainKey, CHAIN_SEED);
    }
    const plaintext = open(calculateMAC(chainKey, MESSAGE_SEED));
    if (skipped.length) chain.senderMessageKeys = [...chain.senderMessageKeys, ...skipped].slice(-MAX_SKIPPED);
    chain.senderChainKey = { iteration: iteration + 1, seed: stored(calculateMAC(chainKey, CHAIN_SEED)) };
    return plaintext;
  }
}

/** Where one member's chains for one group are stored. */
export const senderKeyName = (groupId: string, sender: { id: string; deviceId: number }): string => `${groupId}::${sender.id}::${sender.deviceId}`;
