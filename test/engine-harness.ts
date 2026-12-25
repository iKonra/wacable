/**
 * Devices and a stubbed server for the engine tests. The test file mocks
 * `socket.js` (the network) and hands the stub it built with `stubSocket`.
 */
import { EventEmitter } from 'node:events';
// @ts-ignore engine JS module
import { makeSignalRepository } from '../src/engine/Signal/repository.js';
// @ts-ignore engine JS module
import { addTransactionCapability, initAuthCreds } from '../src/engine/Utils/auth-utils.js';
// @ts-ignore engine JS module
import { Curve, encodeBigEndian, generateSignalPubKey } from '../src/engine/Utils/index.js';

export const logger: any = { trace() {}, debug() {}, info() {}, warn() {}, error() {}, child() { return logger; } };

export function memoryKeys() {
  const data: Record<string, Record<string, any>> = {};
  const keys = {
    get: async (type: string, ids: string[]) => Object.fromEntries(ids.filter((id) => data[type]?.[id] != null).map((id) => [id, data[type]![id]])),
    set: async (update: Record<string, Record<string, any>>) => {
      for (const [type, items] of Object.entries(update)) for (const [id, v] of Object.entries(items)) (data[type] ??= {})[id] = v;
    }
  };
  return Object.assign(addTransactionCapability(keys, logger, { maxCommitRetries: 1, delayBetweenTriesMs: 0 }), { data });
}

/** One device: its engine-side keys and the bundle the server hands out for it. */
export function account(phone: string, lid: string, device = 0) {
  const creds: any = initAuthCreds();
  const suffix = device ? `:${device}` : '';
  creds.me = { id: `${phone}${suffix}@s.whatsapp.net`, lid: `${lid}${suffix}@lid` };
  creds.account = { details: Buffer.from('d'), accountSignatureKey: Buffer.alloc(32), accountSignature: Buffer.alloc(64), deviceSignature: Buffer.alloc(64) };
  const keys = memoryKeys();
  const preKey = Curve.generateKeyPair();
  void keys.set({ 'pre-key': { 1: preKey } });
  const node = (tag: string, content: unknown) => ({ tag, attrs: {}, content });
  const bundle = (jid: string) => ({
    tag: 'user', attrs: { jid }, content: [
      node('registration', encodeBigEndian(creds.registrationId)),
      node('identity', creds.signedIdentityKey.public),
      node('skey', [node('id', encodeBigEndian(creds.signedPreKey.keyId, 3)), node('value', creds.signedPreKey.keyPair.public), node('signature', creds.signedPreKey.signature)]),
      node('key', [node('id', encodeBigEndian(1, 3)), node('value', preKey.public)])
    ]
  });
  /** the same bundle, as the engine's repository takes it */
  const session = () => ({
    registrationId: creds.registrationId,
    identityKey: generateSignalPubKey(creds.signedIdentityKey.public),
    signedPreKey: { keyId: creds.signedPreKey.keyId, publicKey: generateSignalPubKey(creds.signedPreKey.keyPair.public), signature: creds.signedPreKey.signature },
    preKey: { keyId: 1, publicKey: generateSignalPubKey(preKey.public) }
  });
  return { phone, lid, pn: `${phone}@s.whatsapp.net`, creds, keys, bundle, session, repo: makeSignalRepository({ creds, keys }, logger) };
}
export type Account = ReturnType<typeof account>;

/** The network layer of `me`, where `others` are the accounts the server knows. */
export function stubSocket(me: Account, others: Account[], over: Record<string, unknown> = {}) {
  const sent: any[] = [], queries: any[] = [];
  const answers: Record<string, any> = {};
  const acks = new Map<string, { finish(ack: unknown): void }>(); // sends waiting for the server
  const byUser = new Map(others.flatMap((o) => [[o.phone, o], [o.lid, o]] as const));
  const sock = {
    ev: Object.assign(new EventEmitter(), { createBufferedFunction: (fn: unknown) => fn }),
    ws: Object.assign(new EventEmitter(), { isOpen: true }),
    authState: { creds: me.creds, keys: me.keys },
    signalRepository: me.repo,
    user: me.creds.me,
    serverProps: {},
    registerSocketEndHandler: () => {},
    registerConnectionEndHandler: () => {},
    onUnexpectedError: (err: unknown) => { throw err; },
    generateMessageTag: () => 'tag',
    sendNode: async (n: any) => {
      sent.push(n);
      for (const send of acks.values()) send.finish({ tag: 'ack', attrs: { id: n.attrs.id, from: n.attrs.to, class: 'message' } });
    },
    executeUSyncQuery: async (q: any) => ({
      list: q.users.map((u: any) => byUser.get(u.id.split('@')[0])).filter(Boolean)
        .map((o: any) => ({ id: o.pn, lid: `${o.lid}@lid`, devices: { deviceList: [{ id: 0 }] } }))
    }),
    query: async (n: any) => {
      queries.push(n);
      if (n.attrs.xmlns === 'encrypt') {
        return { tag: 'iq', attrs: {}, content: [{ tag: 'list', attrs: {}, content: n.content[0].content.map(({ attrs }: any) => byUser.get(attrs.jid.split('@')[0])!.bundle(attrs.jid)) }] };
      }
      return answers[n.content?.[0]?.tag];
    },
    ...over
  };
  return { sock, sent, queries, answers, acks };
}
