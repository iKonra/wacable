/**
 * Server authentication in the Noise handshake.
 *
 * Fixture: the certificate chain and static key a real WhatsApp server sent
 * during a live handshake (public data: every client receives it).
 */
import { describe, expect, test } from 'vitest';
import fs from 'node:fs';
import { makeNoiseHandler } from '../src/engine/Utils/noise-handler.js';
import { aesEncryptGCM, Curve, hkdf } from '../src/engine/Utils/crypto.js';
import { proto } from '../src/engine/WAProto/index.js';
import { NOISE_MODE, NOISE_WA_HEADER, WA_CERT_DETAILS } from '../src/engine/Defaults/index.js';
import { encodeBinaryNode } from '../src/engine/WABinary/encode.js';
import { noopLogger } from '../src/util/logger';

type Pair = { private: Buffer; public: Buffer };
const keyPair = (): Pair => Curve.generateKeyPair() as unknown as Pair;

const fixture = JSON.parse(fs.readFileSync(new URL('./fixtures/wa-noise-cert-chain.json', import.meta.url), 'utf8'));
const genuineChain = Buffer.from(fixture.cert, 'base64');
const genuineStatic = Buffer.from(fixture.static, 'base64');

/** Plays the server half of Noise XX, mirroring the client's symmetric state. */
function serverHello(clientEphemeral: Pair, serverStatic: Pair, payload: Uint8Array) {
  const server = makeNoiseHandler({ keyPair: { private: Buffer.alloc(32), public: clientEphemeral.public }, NOISE_HEADER: NOISE_WA_HEADER, logger: noopLogger } as any);
  const ephemeral = keyPair();
  server.authenticate(ephemeral.public);
  server.mixIntoKey(Curve.sharedKey(ephemeral.private, clientEphemeral.public));
  const encStatic = server.encrypt(serverStatic.public);
  server.mixIntoKey(Curve.sharedKey(serverStatic.private, clientEphemeral.public));
  return { ephemeral: ephemeral.public, static: encStatic, payload: server.encrypt(payload) };
}

function handshake(serverStatic: Pair, chain: Uint8Array) {
  const ephemeral = keyPair();
  const client = makeNoiseHandler({ keyPair: ephemeral, NOISE_HEADER: NOISE_WA_HEADER, logger: noopLogger } as any);
  const hello = serverHello(ephemeral, serverStatic, chain);
  return () => client.processHandshake({ serverHello: hello } as any, Curve.generateKeyPair());
}

describe('noise server authentication', () => {
  test('the genuine chain certifies the static key the server sent', () => {
    const { leaf } = proto.CertChain.decode(genuineChain);
    const details = proto.CertChain.NoiseCertificate.Details.decode(leaf!.details!);
    expect(Buffer.from(details.key!)).toEqual(genuineStatic);
  });

  test('a replayed genuine chain next to an attacker static key is refused (MITM)', () => {
    // Every signature in the chain is valid: only the key binding can catch this.
    expect(handshake(keyPair(), genuineChain)).toThrow('does not match the server static key');
  });

  test('a chain with a tampered leaf signature is refused', () => {
    const chain = proto.CertChain.decode(genuineChain);
    chain.leaf!.signature = Buffer.from(chain.leaf!.signature!);
    chain.leaf!.signature[3] ^= 1;
    expect(handshake(keyPair(), proto.CertChain.encode(chain).finish())).toThrow('noise certificate signature invalid');
  });

  test('a chain without a leaf is refused', () => {
    const chain = proto.CertChain.decode(genuineChain);
    chain.leaf = null;
    expect(handshake(keyPair(), proto.CertChain.encode(chain).finish())).toThrow('invalid noise leaf certificate');
  });
});

test('an incomplete server hello is refused before touching any key', () => {
  const client = makeNoiseHandler({ keyPair: keyPair(), NOISE_HEADER: NOISE_WA_HEADER, logger: noopLogger } as any);
  for (const hello of [undefined, {}, { ephemeral: Buffer.alloc(32), static: Buffer.alloc(48) }]) {
    expect(() => client.processHandshake({ serverHello: hello } as any, Curve.generateKeyPair())).toThrow('invalid noise server hello');
  }
});

test('what the server says before our handshake is reported as sent waits, and is read in order', async () => {
  // a chain of our own, trusted for this test only
  const root = keyPair(), middle = keyPair(), server = keyPair(), login = keyPair(), ephemeral = keyPair();
  const { Details } = proto.CertChain.NoiseCertificate;
  const cert = (by: Pair, details: object) => { const d = Details.encode(details).finish(); return { details: d, signature: Curve.sign(by.private, d) }; };
  const chain = proto.CertChain.encode({
    intermediate: cert(root, { serial: 1, issuerSerial: WA_CERT_DETAILS.SERIAL, key: middle.public }),
    leaf: cert(middle, { serial: 2, issuerSerial: 1, key: server.public })
  }).finish();
  const genuine = WA_CERT_DETAILS.PUBLIC_KEY;
  (WA_CERT_DETAILS as any).PUBLIC_KEY = root.public;
  try {
    const client = makeNoiseHandler({ keyPair: ephemeral, NOISE_HEADER: NOISE_WA_HEADER, logger: noopLogger } as any);
    const hello = serverHello(ephemeral, server, chain);
    client.processHandshake({ serverHello: hello } as any, login as any);

    // the key the server writes with: the same three secrets, in the same order
    let salt: Uint8Array = Buffer.from(NOISE_MODE), read: Uint8Array = salt;
    const secrets = [hello.ephemeral, server.public].map((pub) => Curve.sharedKey(ephemeral.private, pub));
    for (const secret of [...secrets, Curve.sharedKey(login.private, hello.ephemeral), Buffer.alloc(0)]) {
      const out = hkdf(secret, 64, { salt: Buffer.from(salt), info: '' });
      [salt, read] = [out.subarray(0, 32), out.subarray(32)];
    }
    const sealed = ['1', '2'].map((id, counter) => {
      const iv = Buffer.alloc(12);
      iv.writeUInt32BE(counter, 8);
      const body = aesEncryptGCM(encodeBinaryNode({ tag: 'success', attrs: { id } }), read, iv, Buffer.alloc(0));
      return Buffer.concat([Buffer.from([0, body.length >> 8, body.length & 0xff]), body]);
    });
    const seen: string[] = [];
    await client.decodeFrame(sealed[0]!, (f: any) => seen.push(f.attrs.id));
    await client.decodeFrame(sealed[1]!, (f: any) => seen.push(f.attrs.id));
    expect(seen).toEqual([]); // held: there are no transport keys yet
    await client.finishInit();
    expect(seen).toEqual(['1', '2']);
  } finally {
    (WA_CERT_DETAILS as any).PUBLIC_KEY = genuine;
  }
});
