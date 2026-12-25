// Linking an account that has a passkey: this device against a server and a
// phone that do their half of the protocol.
import { createHash, createHmac, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { LineManager } from '../src';
import { aesDecryptGCM, Curve, hkdf } from '../src/engine/Utils/index.js';
import { proto } from '../src/engine/WAProto/index.js';
import { createFakeWhatsApp } from '../src/testing';
import { PasskeyLink } from '../src/transport/passkey';

// the answer a real Chromium gave to the snippet, on a page at web.whatsapp.com, with a virtual passkey
const { options, answer } = JSON.parse(fs.readFileSync(new URL('./fixtures/passkey-answer.json', import.meta.url), 'utf8'));
const FROM = { from: '@s.whatsapp.net' }; // as the engine decodes it
const DEVICE = proto.DeviceProps.PlatformType.CHROME;
const node = (tag: string, content?: unknown, attrs = {}): any => ({ tag, attrs, content });
const sha256 = (...parts: Uint8Array[]) => { const h = createHash('sha256'); for (const p of parts) h.update(p); return h.digest(); };

let link: PasskeyLink, creds: any, sent: Record<string, any>, requests: any[], codes: string[], refuse: string | null;
beforeEach(() => {
  creds = { advSecretKey: randomBytes(32).toString('base64'), noiseKey: Curve.generateKeyPair(), signedIdentityKey: Curve.generateKeyPair() };
  sent = {}; requests = []; codes = []; refuse = null;
  link = new PasskeyLink({
    creds, deviceType: DEVICE, onCreds: () => {}, onRequest: (r) => requests.push(r), onCode: ({ code }) => codes.push(code),
    query: async (iq: any) => {
      expect(iq).toMatchObject({ tag: 'iq', attrs: { to: '@s.whatsapp.net', xmlns: 'md' } });
      const [child] = iq.content;
      if (child.tag === refuse) throw new Error('not-authorized');
      sent[child.tag] = child.content ?? true;
      if (child.tag === 'ref') return node('iq', [node('ref', Buffer.from('2@the-ref'))]);
      if (child.tag === 'passkey_request_options') return node('iq', [node('passkey_request_options', Buffer.from(JSON.stringify(options)))]);
      return node('iq');
    }
  });
});
afterEach(() => { vi.useRealTimers(); });

const ask = (content: unknown = Buffer.from(JSON.stringify(options))) => link.requested(node('notification', [node('passkey_request_options', content)], FROM));
const field = (tag: string) => sent.passkey_prologue?.find((c: any) => c.tag === tag)?.content;

/** The phone's half: checks what it is told, as WhatsApp does, and answers. */
function phone() {
  const prologue = proto.ProloguePayload.decode(field('prologue_payload'));
  const identity = proto.CompanionEphemeralIdentity.decode(prologue.companionEphemeralIdentity!);
  expect(identity).toMatchObject({ ref: '2@the-ref', deviceType: DEVICE });
  const keyPair = Curve.generateKeyPair(), nonce = randomBytes(32);
  return {
    hello: () => link.continued(node('notification', [node('primary_ephemeral_identity', proto.PrimaryEphemeralIdentity.encode({ publicKey: keyPair.public, nonce }).finish())], FROM)),
    /** the code on the phone's screen, once the commitment is opened */
    code: () => {
      expect(sha256(prologue.companionEphemeralIdentity!, sent.companion_nonce)).toEqual(Buffer.from(prologue.commitment!.hash!));
      const digest = sha256(sent.companion_nonce, keyPair.public);
      const bits = [...nonce.subarray(0, 5)].map((b, i) => (b ^ digest[i]!).toString(2).padStart(8, '0')).join('');
      return bits.match(/.{5}/g)!.map((five) => '123456789ABCDEFGHJKLMNPQRSTVWXYZ'[parseInt(five, 2)]).join('').replace(/^(.{4})/, '$1-');
    },
    pairingRequest: () => {
      const shared = Curve.sharedKey(keyPair.private, identity.publicKey!);
      const key = hkdf(shared, 32, { salt: Buffer.from(`Companion Pairing ${DEVICE} with ref 2@the-ref`), info: 'Pairing Information Encryption Key' });
      const { encryptedPayload, iv } = proto.EncryptedPairingRequest.decode(sent.encrypted_pairing_request);
      return proto.PairingRequest.decode(aesDecryptGCM(encryptedPayload!, key, iv!, Buffer.alloc(0)));
    }
  };
}

test('links with the answer of the passkey, without a code when the phone scanned this QR', async () => {
  const qrSecret = creds.advSecretKey;
  await ask();
  expect(requests[0].options).toEqual(options);
  expect(requests[0].snippet).toContain(options.challenge);
  expect(requests[0].expiresAt - Date.now()).toBeGreaterThan(9 * 60_000);
  expect(creds.advSecretKey).not.toBe(qrSecret); // it was on a screen

  await link.answer(JSON.stringify(answer));
  expect(field('credential_id')).toEqual(Buffer.from(answer.rawId, 'base64url'));
  expect(JSON.parse(field('webauthn_assertion').toString())).toEqual({ id: answer.id, rawId: answer.rawId, type: 'public-key', response: answer.response });
  const handoffKey = hkdf(Buffer.from(qrSecret, 'base64'), 32, { info: 'shortcake-passkey-handoff-v1' });
  expect(field('pairing_handoff_proof')).toEqual(createHmac('sha256', handoffKey).update(field('prologue_payload')).digest());

  const theirs = phone();
  await theirs.hello();
  expect(codes).toEqual([]);
  const keys = theirs.pairingRequest();
  expect(Buffer.from(keys.companionPublicKey!)).toEqual(Buffer.from(creds.noiseKey.public));
  expect(Buffer.from(keys.companionIdentityKey!)).toEqual(Buffer.from(creds.signedIdentityKey.public));
  expect(Buffer.from(keys.advSecret!).toString('base64')).toBe(creds.advSecretKey);
  await expect(link.answer(answer)).rejects.toMatchObject({ code: 'NO_PASSKEY_REQUEST' });
});

test('after five minutes both sides show a code, and nothing goes out before it is confirmed', async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  await ask();
  vi.setSystemTime(Date.now() + 6 * 60_000);
  await link.answer(answer);
  expect(field('pairing_handoff_proof')).toBeUndefined();
  const theirs = phone();
  await theirs.hello();
  expect(codes).toEqual([theirs.code()]);
  expect(sent.encrypted_pairing_request).toBeUndefined();
  await link.confirm();
  expect(Buffer.from(theirs.pairingRequest().advSecret!).toString('base64')).toBe(creds.advSecretKey);
});

test('an answer that cannot work is explained, and another one can be sent', async () => {
  await expect(link.answer(answer)).rejects.toMatchObject({ code: 'NO_PASSKEY_REQUEST' });
  await ask();
  const client = (over: object) => ({ ...answer, response: { ...answer.response, clientDataJSON: Buffer.from(JSON.stringify({ type: 'webauthn.get', challenge: options.challenge, origin: 'https://web.whatsapp.com', ...over })).toString('base64url') } });
  for (const [bad, why] of [
    ['{"id":', /not JSON/], [{}, /not the answer of a passkey/], [client({ challenge: 'b3Rybw' }), /another request/],
    [client({ origin: 'https://whatsapp.com.evil.example' }), /has to be used on/], [client({ origin: 'http://localhost:3000' }), /localhost/]
  ] as const) await expect(link.answer(bad)).rejects.toThrow(why);
  expect(sent.passkey_prologue).toBeUndefined();
  refuse = 'passkey_prologue';
  await expect(link.answer(answer)).rejects.toThrow('not-authorized');
  refuse = null;
  await link.answer(answer);
  await phone().hello();
  expect(sent.encrypted_pairing_request).toBeDefined();
});

test('asks for the challenge when the notification has none, and ignores what the server did not send', async () => {
  await link.requested(node('notification', [], { from: '5491100000001@s.whatsapp.net' }));
  expect(requests).toEqual([]);
  await ask(Buffer.from('{'));
  expect(requests[0].options).toEqual(options);
  await expect(link.continued(node('notification', [], FROM))).rejects.toThrow(/did not start/);
  await link.continued(node('notification', [], { from: 'x@s.whatsapp.net' }));
});

test('line: `passkey`, answerPasskey(), and the line opens', async () => {
  const wa = createFakeWhatsApp({ pairing: true });
  const manager = new LineManager(wa.options()), line = manager.add('bot');
  const asked: any[] = [], warnings: string[] = [];
  line.on('warn', (w) => warnings.push(w.code));
  await expect(line.answerPasskey('{}')).rejects.toMatchObject({ code: 'NO_PASSKEY_REQUEST' });
  await manager.startAll();
  await wa.scan('bot', { passkey: true });
  expect(warnings).toEqual(['PASSKEY_NEEDED']); // nobody listens: it would look like a link that hangs
  manager.on('passkey', (l, r) => asked.push([l.id, r.snippet]));
  await wa.scan('bot', { passkey: true });
  expect(asked).toEqual([['bot', expect.stringContaining('navigator.credentials.get')]]);
  expect(line.state).toBe('connecting');
  await line.answerPasskey('{}');
  await line.waitForState('open');
  await manager.stopAll();
  wa.close();
});
