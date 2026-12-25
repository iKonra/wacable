/**
 * Linking an account that has a passkey. After the QR (or the code) WhatsApp
 * asks this device to prove that the owner is here: it sends a WebAuthn
 * challenge, which only a browser on whatsapp.com can hand to the passkey.
 *
 *   server  notification passkey_prologue_request   the challenge
 *   here    iq passkey_prologue                     the passkey's answer, and a
 *                                                   commitment to a fresh key pair
 *   phone   notification crsc_continuation          its half of the key exchange
 *   here    iq companion_nonce                      opens the commitment
 *   here    iq encrypted_pairing_request            our keys, for the phone only
 *   server  pair-success                            as in any other link
 *
 * The code both sides can compare comes from the commitment. The phone skips
 * it when the link started from the QR it has just scanned (the handoff proof).
 */
import { createHash, createHmac, randomBytes } from 'node:crypto';
import { aesEncryptGCM, bytesToCrockford, Curve, hkdf } from '../engine/Utils/index.js';
import { getBinaryNodeChild, S_WHATSAPP_NET, type BinaryNode } from '../engine/WABinary/index.js';
import { proto } from '../engine/WAProto/index.js';
import { failure, fromUrl, passkeySnippet, readPasskeyAnswer, type PasskeyOptions, type PasskeyRequest } from './passkey-answer';

export interface PasskeyLinkOptions {
  creds: { advSecretKey: string; noiseKey: { public: Uint8Array }; signedIdentityKey: { public: Uint8Array } };
  /** `DeviceProps.PlatformType`, the one this device registered with */
  deviceType: number;
  query: (node: BinaryNode) => Promise<BinaryNode>;
  onCreds: () => void;
  onRequest: (request: PasskeyRequest) => void;
  onCode: (info: { code: string }) => void;
}

const DEFAULT_TIMEOUT_MS = 10 * 60 * 1000;
/** How long the proof that this is the device that showed the QR is good for. */
const HANDOFF_MS = 5 * 60 * 1000;

/** The bytes of a child, empty if it is not there. */
const contentOf = (node: BinaryNode, tag: string): Buffer => {
  const content = getBinaryNodeChild(node, tag)?.content;
  return typeof content === 'string' ? Buffer.from(content) : content instanceof Uint8Array ? Buffer.from(content) : Buffer.alloc(0);
};
const sha256 = (...parts: Uint8Array[]): Buffer => { const h = createHash('sha256'); for (const p of parts) h.update(p); return h.digest(); };

export class PasskeyLink {
  private _request: { options: PasskeyOptions; handoffKey: Uint8Array; at: number } | null = null;
  private _exchange: { keyPair: { private: Uint8Array; public: Uint8Array }; nonce: Buffer; ref: string; handoff: boolean; key: Uint8Array | null } | null = null;

  constructor(private readonly o: PasskeyLinkOptions) {}

  /** The server asks for the passkey. */
  async requested(notification: BinaryNode): Promise<void> {
    if (notification.attrs.from !== S_WHATSAPP_NET) return;
    const options = this._options(notification) ?? this._options(await this._iq('get', { tag: 'passkey_request_options', attrs: {} }));
    if (!options) throw new Error('WhatsApp asked for a passkey without saying which');
    const { creds } = this.o;
    // The secret of the QR proves that this is the device the phone scanned. It
    // was on a screen, so the link goes on with a new one.
    this._request = { options, handoffKey: hkdf(Buffer.from(creds.advSecretKey, 'base64'), 32, { info: 'shortcake-passkey-handoff-v1' }), at: Date.now() };
    this._exchange = null;
    creds.advSecretKey = randomBytes(32).toString('base64');
    this.o.onCreds();
    this.o.onRequest({ options, snippet: passkeySnippet(options), expiresAt: Date.now() + (options.timeout || DEFAULT_TIMEOUT_MS) });
  }

  /** Sends the passkey's answer. If it is refused, another one can be sent. */
  async answer(answer: string | object): Promise<void> {
    const request = this._request;
    if (!request) throw failure('NO_PASSKEY_REQUEST', 'WhatsApp is not waiting for a passkey');
    const assertion = readPasskeyAnswer(answer, request.options);
    const ref = contentOf(await this._iq('get', { tag: 'ref', attrs: {} }), 'ref').toString('utf8');
    if (!ref) throw new Error('WhatsApp gave no reference to link with');

    const keyPair = Curve.generateKeyPair();
    const nonce = randomBytes(32);
    const identity = proto.CompanionEphemeralIdentity.encode({ publicKey: keyPair.public, deviceType: this.o.deviceType, ref }).finish();
    const prologue = proto.ProloguePayload.encode({ companionEphemeralIdentity: identity, commitment: { hash: sha256(identity, nonce) } }).finish();
    const handoff = Date.now() - request.at < HANDOFF_MS;
    this._exchange = { keyPair, nonce, ref, handoff, key: null };
    await this._iq('set', {
      tag: 'passkey_prologue', attrs: {}, content: [
        { tag: 'credential_id', attrs: {}, content: fromUrl(assertion.rawId) },
        { tag: 'webauthn_assertion', attrs: {}, content: Buffer.from(JSON.stringify(assertion)) },
        { tag: 'prologue_payload', attrs: {}, content: prologue },
        ...(handoff ? [{ tag: 'pairing_handoff_proof', attrs: {}, content: createHmac('sha256', request.handoffKey).update(prologue).digest() }] : []),
      ],
    });
    this._request = null;
  }

  /** The phone answered with its half of the exchange. */
  async continued(notification: BinaryNode): Promise<void> {
    if (notification.attrs.from !== S_WHATSAPP_NET) return;
    const exchange = this._exchange;
    if (!exchange) throw new Error('The phone went on with a passkey link that this device did not start');
    const { publicKey, nonce } = proto.PrimaryEphemeralIdentity.decode(contentOf(notification, 'primary_ephemeral_identity'));
    if (publicKey?.length !== 32 || nonce?.length !== 32) throw new Error('The phone sent an incomplete key');
    const shared = Curve.sharedKey(exchange.keyPair.private, publicKey);
    await this._iq('set', { tag: 'companion_nonce', attrs: {}, content: exchange.nonce });
    exchange.key = hkdf(shared, 32, { salt: Buffer.from(`Companion Pairing ${this.o.deviceType} with ref ${exchange.ref}`), info: 'Pairing Information Encryption Key' });
    if (exchange.handoff) return this.confirm();
    const digest = sha256(exchange.nonce, publicKey);
    const code: string = bytesToCrockford(Buffer.from(nonce.subarray(0, 5).map((byte: number, i: number) => byte ^ digest[i]!)));
    this.o.onCode({ code: `${code.slice(0, 4)}-${code.slice(4)}` });
  }

  /** The phone shows the same code (or does not need to): hands it our keys. */
  async confirm(): Promise<void> {
    const exchange = this._exchange;
    if (!exchange?.key) throw failure('NO_PASSKEY_REQUEST', 'There is no code to confirm');
    const { noiseKey, signedIdentityKey, advSecretKey } = this.o.creds;
    const request = proto.PairingRequest.encode({ companionPublicKey: noiseKey.public, companionIdentityKey: signedIdentityKey.public, advSecret: Buffer.from(advSecretKey, 'base64') }).finish();
    const iv = randomBytes(12);
    const sealed = proto.EncryptedPairingRequest.encode({ encryptedPayload: aesEncryptGCM(request, exchange.key, iv, Buffer.alloc(0)), iv }).finish();
    await this._iq('set', { tag: 'encrypted_pairing_request', attrs: {}, content: sealed });
    this._exchange = null;
  }

  private _iq(type: 'get' | 'set', content: BinaryNode): Promise<BinaryNode> {
    return this.o.query({ tag: 'iq', attrs: { to: S_WHATSAPP_NET, type, xmlns: 'md' }, content: [content] });
  }

  private _options(node: BinaryNode): PasskeyOptions | null {
    try {
      const data = JSON.parse(contentOf(node, 'passkey_request_options').toString('utf8'));
      const options = data?.publicKey ?? data;
      return typeof options?.challenge === 'string' ? options : null;
    } catch {
      return null;
    }
  }
}
