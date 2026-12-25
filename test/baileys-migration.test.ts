// "Point authRoot at your Baileys folder and keep going": a session folder
// written by the published Baileys (see the fixture's `baileys` version), then
// what its contacts send next, read by wacable.
import { expect, test } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { createNativeTransport, useFileAuthState } from '../src';
// @ts-ignore engine JS module
import { makeSignalRepository } from '../src/engine/Signal/repository.js';
// @ts-ignore engine JS module
import { addTransactionCapability } from '../src/engine/Utils/auth-utils.js';
import fixture from './fixtures/baileys-session.json';
import { tmpDir } from './helpers';

const logger: any = { trace() {}, debug() {}, info() {}, warn() {}, error() {}, child() { return logger; } };

test('a Baileys session folder keeps its identity and its conversations', async () => {
  const dir = path.join(tmpDir(), 'line');
  fs.mkdirSync(dir);
  for (const [name, value] of Object.entries(fixture.files)) fs.writeFileSync(path.join(dir, name), JSON.stringify(value));

  const t = createNativeTransport();
  const { state, credsSource } = await useFileAuthState(dir, { createCreds: t.createCreds, ...(t.reviveKey ? { reviveKey: t.reviveKey } : {}) });
  expect(credsSource).toBe('file');
  expect(state.creds.me.id).toBe('5490000000001:1@s.whatsapp.net');
  const syncKey = (await state.keys.get('app-state-sync-key', ['AAAA/w==']))['AAAA/w=='];
  expect(Buffer.from(syncKey.keyData)).toEqual(Buffer.alloc(32, 7));

  const repo = makeSignalRepository({ creds: state.creds, keys: addTransactionCapability(state.keys as any, logger, { maxCommitRetries: 1, delayBetweenTriesMs: 0 }) } as any, logger);
  const text = await repo.decryptMessage({ jid: fixture.peer, type: fixture.next.type as 'msg', ciphertext: Buffer.from(fixture.next.ciphertext, 'base64') });
  expect(Buffer.from(text).toString()).toBe('escrito después de migrar');
  const inGroup = await repo.decryptGroupMessage({ group: fixture.group, authorJid: fixture.peer, msg: Buffer.from(fixture.nextGroup, 'base64') });
  expect(Buffer.from(inGroup).toString()).toBe('grupo después de migrar');
});
