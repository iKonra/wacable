/**
 * Server authentication in the Noise handshake.
 *
 * Fixture: the certificate chain and static key a real WhatsApp server sent
 * during a live handshake (public data: every client receives it).
 */
import { describe, expect, test } from 'vitest';
import fs from 'node:fs';
import { makeNoiseHandler } from '../src/engine/Utils/noise-handler.js';
import { Curve } from '../src/engine/Utils/crypto.js';
import { proto } from '../src/engine/WAProto/index.js';
import { NOISE_WA_HEADER } from '../src/engine/Defaults/index.js';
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
