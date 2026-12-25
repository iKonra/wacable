/**
 * npm run bench [-- 7.3.0]: the same work done by this engine and by Baileys,
 * and messages between the two. Baileys is downloaded for this, into
 * node_modules/.cache. Each one runs in its own process, in turns; the number
 * is the median. It measures the work of the computer: no network, and
 * nothing is sent to WhatsApp.
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import { cpus } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const dir = path.join(root, 'node_modules/.cache/bench');
const log = { level: 'silent', trace() {}, debug() {}, info() {}, warn() {}, error() {}, child: () => log };
const GROUP = '120363000000000000@g.us', TEXT = Buffer.alloc(120, 7);

async function load(which) {
  if (which === 'wacable') return import(pathToFileURL(path.join(dir, 'wacable.mjs')).href);
  const lib = path.join(dir, 'node_modules/@whiskeysockets/baileys/lib');
  const parts = await Promise.all(['Utils/auth-utils.js', 'Utils/crypto.js', 'WABinary/index.js', 'Signal/libsignal.js'].map((p) => import(pathToFileURL(path.join(lib, p)).href)));
  const all = Object.assign({}, ...parts);
  return { ...all, makeSignalRepository: all.makeLibSignalRepository };
}

/** A phone or a computer, with its keys in memory. */
function device(lib, user) {
  const creds = lib.initAuthCreds(), preKey = lib.Curve.generateKeyPair(), signed = creds.signedPreKey;
  creds.me = { id: `${user}:1@s.whatsapp.net` };
  const data = { 'pre-key': { 1: preKey } };
  const keys = {
    get: async (type, ids) => Object.fromEntries(ids.filter((id) => data[type]?.[id] != null).map((id) => [id, data[type][id]])),
    set: async (update) => { for (const type in update) for (const id in update[type]) (data[type] ??= {})[id] = update[type][id]; }
  };
  return {
    jid: `${user}@s.whatsapp.net`,
    repo: lib.makeSignalRepository({ creds, keys: lib.addTransactionCapability(keys, log, { maxCommitRetries: 1, delayBetweenTriesMs: 0 }) }, log),
    bundle: {
      registrationId: creds.registrationId,
      identityKey: lib.generateSignalPubKey(creds.signedIdentityKey.public),
      signedPreKey: { keyId: signed.keyId, publicKey: lib.generateSignalPubKey(signed.keyPair.public), signature: signed.signature },
      preKey: { keyId: 1, publicKey: lib.generateSignalPubKey(preKey.public) }
    }
  };
}

const privately = async (from, to, data = TEXT) => to.repo.decryptMessage({ jid: from.jid, ...await from.repo.encryptMessage({ jid: to.jid, data }) });
const toGroup = (from, data = TEXT) => from.repo.encryptGroupMessage({ group: GROUP, meId: from.jid, data });
const inGroup = (to, from, msg) => to.repo.decryptGroupMessage({ group: GROUP, authorJid: from.jid, msg });
const shareKey = (to, from, m) => to.repo.processSenderKeyDistributionMessage({ authorJid: from.jid, item: { groupId: GROUP, axolotlSenderKeyDistributionMessage: m.senderKeyDistributionMessage } });

async function measure(which) {
  const lib = await load(which), out = {};
  const bench = async (name, n, work) => {
    for (let i = 0; i < n / 2; i++) await work(i); // warm up
    const runs = [];
    for (let r = 0; r < 5; r++) {
      const start = performance.now();
      for (let i = 0; i < n; i++) await work(i);
      runs.push(n / (performance.now() - start) * 1000);
    }
    out[name] = runs.sort((a, b) => a - b)[2];
  };
  const bot = device(lib, '5491100000001'), ana = device(lib, '5491100000002');
  await bot.repo.injectE2ESession({ jid: ana.jid, session: ana.bundle });
  await privately(bot, ana);
  await privately(ana, bot);
  await bench('A private message and its answer, encrypted and decrypted', 250, async () => { await privately(bot, ana); await privately(ana, bot); });
  await bench('Encrypting private messages, one after another', 1500, () => bot.repo.encryptMessage({ jid: ana.jid, data: TEXT }));
  await shareKey(ana, bot, await toGroup(bot));
  await bench('A group message, encrypted and decrypted', 300, async () => inGroup(ana, bot, (await toGroup(bot)).ciphertext));
  const people = Array.from({ length: 60 }, (_, i) => device(lib, `54911${1e7 + i}`));
  await bench('Opening a session with somebody new', 60, (i) => bot.repo.injectE2ESession({ jid: people[i].jid, session: people[i].bundle }));
  const stanza = {
    tag: 'message', attrs: { id: '3EB0AABBCCDDEEFF00', to: GROUP, t: '1766400000', type: 'text' }, content: [
      { tag: 'enc', attrs: { v: '2', type: 'skmsg' }, content: Buffer.alloc(300, 9) },
      { tag: 'participants', attrs: {}, content: people.slice(0, 50).map((p, i) => ({ tag: 'to', attrs: { jid: p.jid.replace('@', ':2@') }, content: [{ tag: 'enc', attrs: { v: '2', type: 'msg' }, content: Buffer.alloc(180, i) }] })) }
    ]
  };
  const bytes = lib.encodeBinaryNode(stanza);
  await bench('Writing the packet of a message for 50 devices', 3000, () => lib.encodeBinaryNode(stanza));
  await bench('Reading it', 3000, () => lib.decodeBinaryNode(bytes));
  return out;
}

/** Each one reads what the other wrote, also out of order. */
async function together() {
  const ours = await load('wacable'), theirs = await load('baileys');
  let count = 0;
  const check = (data, text) => { if (Buffer.from(data).toString() !== text) throw new Error(`"${text}" was not read`); count++; };
  for (const [a, b] of [[ours, theirs], [theirs, ours]]) {
    const from = device(a, '5491100000003'), to = device(b, '5491100000004');
    await from.repo.injectE2ESession({ jid: to.jid, session: to.bundle });
    for (let i = 0; i < 50; i++) { check(await privately(from, to, Buffer.from(`p${i}`)), `p${i}`); check(await privately(to, from, Buffer.from(`r${i}`)), `r${i}`); }
    const sent = [];
    for (let i = 0; i < 200; i++) sent.push(await toGroup(from, Buffer.from(`g${i}`)));
    await shareKey(to, from, sent[0]);
    for (let i = 0; i < 200; i++) { const k = i - i % 10 + (i % 10) * 7 % 10; check(await inGroup(to, from, sent[k].ciphertext), `g${k}`); }
  }
  return count;
}

const [mode, which] = process.argv.slice(2);
if (mode === '--run') {
  console.log(JSON.stringify(which === 'together' ? await together() : await measure(which)));
} else {
  const version = mode ?? '7.3.0';
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'package.json'), '{"private":true,"type":"module"}');
  execFileSync('npm', ['install', '--no-audit', '--no-fund', '--no-save', '--ignore-scripts', `@whiskeysockets/baileys@${version}`], { cwd: dir, stdio: ['ignore', 'ignore', 'inherit'], shell: process.platform === 'win32' });
  const { build } = await import('esbuild');
  await build({
    stdin: { resolveDir: root, contents: ['Utils/auth-utils.js', 'Utils/crypto.js', 'WABinary/index.js', 'Signal/repository.js'].map((p) => `export * from './src/engine/${p}';`).join('\n') },
    bundle: true, platform: 'node', format: 'esm', packages: 'external', outfile: path.join(dir, 'wacable.mjs'), logLevel: 'error'
  });
  const run = (what) => JSON.parse(execFileSync(process.execPath, [fileURLToPath(import.meta.url), '--run', what], { encoding: 'utf8' }));
  const read = run('together');
  const rounds = { wacable: [], baileys: [] };
  for (let i = 0; i < 3; i++) for (const name of i % 2 ? ['baileys', 'wacable'] : ['wacable', 'baileys']) rounds[name].push(run(name));
  const median = (name, test) => rounds[name].map((r) => r[test]).sort((a, b) => a - b)[1];
  const { version: ours } = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
  console.log(`Node ${process.version}, ${cpus()[0].model}. Per second, more is better.\n`);
  console.log(`| | wacable ${ours} | Baileys ${version} | |\n|---|--:|--:|--:|`);
  for (const test of Object.keys(rounds.wacable[0])) {
    const [a, b] = [median('wacable', test), median('baileys', test)];
    console.log(`| ${test} | ${Math.round(a).toLocaleString('en')} | ${Math.round(b).toLocaleString('en')} | ${(a / b).toFixed(1)}x |`);
  }
  console.log(`\n${read} messages from one to the other, private and in groups, out of order: all read.`);
}
