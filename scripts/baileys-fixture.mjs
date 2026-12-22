// Writes test/fixtures/baileys-session.json: a session folder made by the published
// Baileys, plus what its peer sends next. Re-run it when Baileys changes its storage:
//   (cd some-empty-folder && npm init -y && npm i @whiskeysockets/baileys)
//   node scripts/baileys-fixture.mjs some-empty-folder

import fs from 'node:fs'; import os from 'node:os'; import path from 'node:path'; import { pathToFileURL } from 'node:url';
const base = pathToFileURL(path.resolve(process.argv[2], 'node_modules/@whiskeysockets/baileys') + path.sep);
const { useMultiFileAuthState, addTransactionCapability, Curve, generateSignalPubKey, proto } = await import(new URL('lib/index.js', base));
const { makeLibSignalRepository } = await import(new URL('lib/Signal/libsignal.js', base));
const version = JSON.parse(fs.readFileSync(new URL('package.json', base))).version;
const log = { trace() {}, debug() {}, info() {}, warn() {}, error: console.error, child() { return log; } };
async function device(user) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bf-'));
  const { state, saveCreds } = await useMultiFileAuthState(dir);
  state.creds.me = { id: `${user}:1@s.whatsapp.net` }; await saveCreds();
  const pk = Curve.generateKeyPair(); await state.keys.set({ 'pre-key': { 1: pk } });
  const c = state.creds, spk = c.signedPreKey;
  const repo = makeLibSignalRepository({ creds: c, keys: addTransactionCapability(state.keys, log, { maxCommitRetries: 1, delayBetweenTriesMs: 10 }) }, log);
  return { dir, state, jid: `${user}@s.whatsapp.net`, repo, bundle: { registrationId: c.registrationId, identityKey: generateSignalPubKey(c.signedIdentityKey.public), signedPreKey: { keyId: spk.keyId, publicKey: generateSignalPubKey(spk.keyPair.public), signature: spk.signature }, preKey: { keyId: 1, publicKey: generateSignalPubKey(pk.public) } } };
}
const A = await device('5490000000001'), B = await device('5490000000002'), group = '120363000000000000@g.us';
await A.repo.injectE2ESession({ jid: B.jid, session: B.bundle });
await B.repo.decryptMessage({ jid: A.jid, ...await A.repo.encryptMessage({ jid: B.jid, data: Buffer.from('1') }) });
await A.repo.decryptMessage({ jid: B.jid, ...await B.repo.encryptMessage({ jid: A.jid, data: Buffer.from('2') }) });
const g = async (t) => B.repo.encryptGroupMessage({ group, meId: B.jid, data: Buffer.from(t) });
const g1 = await g('g1');
await A.repo.processSenderKeyDistributionMessage({ authorJid: B.jid, item: { groupId: group, axolotlSenderKeyDistributionMessage: g1.senderKeyDistributionMessage } });
await A.repo.decryptGroupMessage({ group, authorJid: B.jid, msg: g1.ciphertext });
await A.state.keys.set({ 'app-state-sync-key': { 'AAAA/w==': proto.Message.AppStateSyncKeyData.fromObject({ keyData: Buffer.alloc(32, 7), timestamp: 5 }) } });
await new Promise(r => setTimeout(r, 200));
const next = await B.repo.encryptMessage({ jid: A.jid, data: Buffer.from('escrito después de migrar') });
const nextGroup = await g('grupo después de migrar');
const files = {}; for (const f of fs.readdirSync(A.dir).sort()) if (!f.endsWith('.bak')) files[f] = JSON.parse(fs.readFileSync(path.join(A.dir, f), 'utf8'));
fs.writeFileSync(new URL('../test/fixtures/baileys-session.json', import.meta.url), JSON.stringify({ note: 'Throwaway identities, never registered.', baileys: version, peer: B.jid, group, next: { type: next.type, ciphertext: Buffer.from(next.ciphertext).toString('base64') }, nextGroup: Buffer.from(nextGroup.ciphertext).toString('base64'), files }, null, 1) + '\n');
