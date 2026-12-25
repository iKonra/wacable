/**
 * Checks a `SessionStore` you wrote against what the lines expect of it. Throws
 * with what is wrong. It works on a line of its own and deletes it at the end.
 *
 *   import { checkSessionStore } from '@ikonra/wacable/testing';
 *   test('my store', () => checkSessionStore(myStore));
 */
import { deepStrictEqual } from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import type { SessionStore } from '../auth/session-store';

export async function checkSessionStore(store: SessionStore): Promise<void> {
  const line = `check-${randomBytes(6).toString('hex')}`, other = `${line}-2`;
  const durable = { durable: false };
  const check = async (what: string, actual: unknown, expected: unknown) => {
    try { deepStrictEqual(await actual, expected); } catch (err) { throw new Error(`SessionStore: ${what}\n${(err as Error).message}`, { cause: err }); }
  };
  const get = async (id: string, names: string[]) => [...await store.get(id, names)].map((text) => text ?? null);
  const names = async (id: string, prefix: string) => [...await store.names(id, prefix)].sort();
  try {
    await check('get() of a line that does not exist must give null for each name', get(line, ['creds.json', 'x']), [null, null]);
    await check('names() of a line that does not exist must be empty', names(line, ''), []);
    // what a line really stores: accents, quotes, line breaks, odd names, something big
    const odd = 'sender-key-1203@g.us--5491100000001_1--0.json', big = 'ñ'.repeat(400_000);
    await store.set(line, { 'creds.json': '{"a":"ñ \' \\" \\n 🙂"}', [odd]: '%_\u2028', 'outbox/1-A.json': big, 'outbox/2-B.json': '' }, { durable: true });
    await check('get() must answer in the order of the names, null where there is none', get(line, ['outbox/1-A.json', 'nope', odd, 'creds.json', 'outbox/2-B.json']), [big, null, '%_\u2028', '{"a":"ñ \' \\" \\n 🙂"}', '']);
    await store.set(line, { 'creds.json': 'new', [odd]: null, nope: null }, durable);
    await check('set() must replace, and null must delete (even what is not there)', get(line, ['creds.json', odd]), ['new', null]);
    await store.set(line, { 'session-1.0.json': '1', 'session-1.0_status.json': '2', 'sessions.json': '3', 'SESSION-9.json': '4', 'outbox%.json': '5' }, durable);
    await check('names() must give those that start with the prefix, exactly as written', names(line, 'session-'), ['session-1.0.json', 'session-1.0_status.json']);
    await check('names(line, "outbox/") must give the queue', names(line, 'outbox/'), ['outbox/1-A.json', 'outbox/2-B.json']);
    await store.set(other, { 'creds.json': 'other' }, durable);
    await check('lines() must give every line with something saved', (async () => (await store.lines()).filter((id) => id.startsWith(line)).sort())(), [line, other]);
    await Promise.all(Array.from({ length: 50 }, (_, i) => store.set(line, { [`many-${i}`]: String(i) }, durable)));
    await check('changes made at the same time must all be there', (async () => (await names(line, 'many-')).length)(), 50);
    await store.delete(line);
    await check('delete() must forget the line', (async () => [await names(line, ''), await get(line, ['creds.json']), (await store.lines()).includes(line)])(), [[], [null], false]);
    await check('delete() must leave the other lines alone', get(other, ['creds.json']), ['other']);
  } finally {
    await store.delete(line);
    await store.delete(other);
  }
}
