// End to end through the engine's Signal repository (the code the socket
// calls), now running on wacable's own Signal implementation.
import { expect, test } from 'vitest';
// @ts-ignore engine JS module
import { makeSignalRepository } from '../../src/engine/Signal/repository.js';
// @ts-ignore engine JS module
import { addTransactionCapability, initAuthCreds } from '../../src/engine/Utils/auth-utils.js';
// @ts-ignore engine JS module
import { Curve, generateSignalPubKey } from '../../src/engine/Utils/crypto.js';

const logger: any = { trace() {}, debug() {}, info() {}, warn() {}, error() {}, child() { return logger; } };

function memoryKeys() {
  const data: Record<string, Record<string, any>> = {};
  return {
    data,
    get: async (type: string, ids: string[]) => {
      const out: Record<string, any> = {};
      for (const id of ids) if (data[type]?.[id] != null) out[id] = data[type]![id];
      return out;
    },
    set: async (update: Record<string, Record<string, any>>) => {
      for (const [type, items] of Object.entries(update)) {
        data[type] ??= {};
        for (const [id, value] of Object.entries(items)) {
          if (value == null) delete data[type]![id];
          else data[type]![id] = value;
        }
      }
    },
  };
}

/** The same transactions the engine puts on top of a session's storage. */
const transactional = (keys: any) => addTransactionCapability(keys, logger, { maxCommitRetries: 1, delayBetweenTriesMs: 0 });

function device(user: string) {
  const creds = initAuthCreds();
  const keys = memoryKeys();
  const preKey = Curve.generateKeyPair();
  keys.data['pre-key'] = { '1': preKey };
  const repo = makeSignalRepository({ creds, keys: transactional(keys) }, logger);
  const bundle = () => ({
    registrationId: creds.registrationId,
    identityKey: generateSignalPubKey(creds.signedIdentityKey.public),
    signedPreKey: {
      keyId: creds.signedPreKey.keyId,
      publicKey: generateSignalPubKey(creds.signedPreKey.keyPair.public),
      signature: creds.signedPreKey.signature,
    },
    preKey: { keyId: 1, publicKey: generateSignalPubKey(preKey.public) },
  });
  return { jid: `${user}@s.whatsapp.net`, creds, keys, repo, bundle };
}

test('1:1: our own signed pre-key verifies, pkmsg then msg both ways', async () => {
  const alice = device('5491100000001');
  const bob = device('5491100000002');
  await alice.repo.injectE2ESession({ jid: bob.jid, session: bob.bundle() });
  const first = await alice.repo.encryptMessage({ jid: bob.jid, data: Buffer.from('hola bob') });
  expect(first.type).toBe('pkmsg');
  const got = await bob.repo.decryptMessage({ jid: alice.jid, type: first.type, ciphertext: first.ciphertext });
  expect(Buffer.from(got).toString()).toBe('hola bob');
  expect(bob.keys.data['pre-key']?.['1']).toBeUndefined(); // one-time pre-key consumed
  const reply = await bob.repo.encryptMessage({ jid: alice.jid, data: Buffer.from('hola alice') });
  expect(reply.type).toBe('msg');
  expect(Buffer.from(await alice.repo.decryptMessage({ jid: bob.jid, type: 'msg', ciphertext: reply.ciphertext })).toString()).toBe('hola alice');
  const next = await alice.repo.encryptMessage({ jid: bob.jid, data: Buffer.from('ya sin prekey') });
  expect(next.type).toBe('msg');
  expect(Buffer.from(await bob.repo.decryptMessage({ jid: alice.jid, type: 'msg', ciphertext: next.ciphertext })).toString()).toBe('ya sin prekey');
  expect(await alice.repo.validateSession(bob.jid)).toEqual({ exists: true });
});

test('groups: sender keys distribute and decrypt', async () => {
  const alice = device('5491100000001');
  const bob = device('5491100000002');
  const group = '120363000000000000@g.us';
  for (const text of ['primer mensaje', 'segundo', 'tercero']) {
    const { ciphertext, senderKeyDistributionMessage } = await alice.repo.encryptGroupMessage({ group, meId: alice.jid, data: Buffer.from(text) });
    await bob.repo.processSenderKeyDistributionMessage({
      authorJid: alice.jid,
      item: { groupId: group, axolotlSenderKeyDistributionMessage: senderKeyDistributionMessage },
    });
    const plain = await bob.repo.decryptGroupMessage({ group, authorJid: alice.jid, msg: ciphertext });
    expect(Buffer.from(plain).toString()).toBe(text);
  }
});

test('Curve.verify reports bad signatures (it used to always say true)', () => {
  const kp = Curve.generateKeyPair();
  const msg = Buffer.from('details');
  const sig = Curve.sign(kp.private, msg);
  expect(Curve.verify(kp.public, msg, sig)).toBe(true);
  expect(Curve.verify(kp.public, Buffer.from('other'), sig)).toBe(false);
});

test('a corrupt session record is logged and treated as no session', async () => {
  const alice = device('5491100000001');
  const bob = device('5491100000002');
  const warnings: unknown[][] = [];
  const watched: any = { ...logger, warn: (...args: unknown[]) => warnings.push(args), child: () => watched };
  const repo = makeSignalRepository({ creds: alice.creds, keys: transactional(alice.keys) }, watched);
  await repo.injectE2ESession({ jid: bob.jid, session: bob.bundle() });
  expect((await repo.validateSession(bob.jid)).exists).toBe(true);

  // a record cut short: the entry lost its ratchet state
  for (const record of Object.values(alice.keys.data.session!) as any[]) {
    for (const entry of Object.values(record._sessions) as any[]) delete entry.currentRatchet;
  }

  expect(await repo.validateSession(bob.jid)).toEqual({ exists: false, reason: 'no session' });
  const corrupt = warnings.filter((args) => /corrupt Signal session/.test(String(args[1])));
  expect(corrupt).toHaveLength(1);
  expect((corrupt[0]![0] as any).err).toBeInstanceOf(Error);
});

test('a failing session read propagates instead of looking like "no session"', async () => {
  const alice = device('5491100000001');
  const bob = device('5491100000002');
  await alice.repo.injectE2ESession({ jid: bob.jid, session: bob.bundle() });
  const get = alice.keys.get;
  alice.keys.get = async (type: string, ids: string[]) => {
    if (type === 'session') throw new Error('EIO: disk read failed');
    return get(type, ids);
  };
  await expect(alice.repo.getSessionInfo(bob.jid)).rejects.toThrow('EIO');
  expect(alice.keys.data.session).toBeDefined();
  expect(Object.keys(alice.keys.data.session!)).toHaveLength(1);
});
