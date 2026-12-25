/**
 * What one line saves, in its folder or in a `SessionStore`. Both behave the
 * same: nothing is written before the line has a session, nor after it is
 * deleted (writes fail with ENOENT), so a logout leaves nothing behind.
 */
import fs, { promises as fsp } from 'node:fs';
import path from 'node:path';
import * as BufferJSON from './buffer-json';
import { useFileAuthState, _internals, type CredsSource, type FileAuthState, type FileAuthStateOptions } from './file-auth-state';
import { andThen, isMissing, type MaybePromise, type SessionStore } from './session-store';
import { errorMessage, type Logger } from '../util/logger';

export interface LineStorage {
  /** the credentials and keys the engine works with */
  auth(options: FileAuthStateOptions): Promise<FileAuthState>;
  /** several texts at once, null where there is none (right away, if the storage can) */
  load(names: string[]): MaybePromise<Array<string | null>>;
  /** one text; rejects with ENOENT if there is none */
  read(name: string): Promise<string>;
  write(name: string, text: string, opts?: { durable?: boolean }): Promise<void>;
  remove(name: string): Promise<void>;
  /** the names inside a folder, with it: `outbox/…` */
  list(folder: string): MaybePromise<string[]>;
  /** waits for the writes in progress, so that the store can be closed */
  settle(): Promise<void>;
}

const CREDS = 'creds.json';
const missing = (name: string): Error => Object.assign(new Error(`There is no ${name}: the line has no session`), { code: 'ENOENT' });

export function folderStorage(dir: string, logger: Pick<Logger, 'warn' | 'error'>): LineStorage {
  const fileOf = (name: string) => path.join(dir, name);
  let auth: FileAuthState | null = null;
  return {
    auth: async (options) => (auth = await useFileAuthState(dir, options)),
    load: (names) => names.map((name) => {
      try {
        return fs.readFileSync(fileOf(name), 'utf8');
      } catch (err) {
        if (!isMissing(err)) logger.warn({ file: fileOf(name), err: errorMessage(err) }, 'saved state unreadable, starting without it');
        return null;
      }
    }),
    read: (name) => fsp.readFile(fileOf(name), 'utf8'),
    async write(name, text, opts) {
      if (name.includes('/')) await fsp.mkdir(path.dirname(fileOf(name))).catch((err) => { if (err.code !== 'EEXIST') throw err; });
      await _internals.writeAtomic(fileOf(name), text, opts);
    },
    remove: (name) => fsp.unlink(fileOf(name)).catch((err) => { if (!isMissing(err)) throw err; }),
    list(folder) {
      let names: string[] = [];
      try {
        names = fs.readdirSync(fileOf(folder));
      } catch (err) {
        if (!isMissing(err)) logger.warn({ dir: fileOf(folder), err: errorMessage(err) }, 'saved state unreadable, starting without it');
      }
      // a write cut short: whoever asked for it was never told it was done
      for (const name of names) if (name.endsWith('.tmp')) fs.rmSync(path.join(dir, folder, name), { force: true });
      return names.filter((name) => !name.endsWith('.tmp')).map((name) => `${folder}/${name}`);
    },
    settle: async () => { await auth?.settle?.(); },
  };
}

export function storeStorage(store: SessionStore, line: string): LineStorage {
  /** undefined until we look: a session may be there from another run */
  let alive: boolean | undefined;
  const writes = new Set<Promise<unknown>>();
  const track = async <T>(write: Promise<T>): Promise<void> => {
    writes.add(write);
    try { await write; } finally { writes.delete(write); }
  };
  const get = (names: string[]): MaybePromise<Array<string | null>> => (names.length ? andThen(store.get(line, names), (texts) => names.map((_, i) => texts[i] ?? null)) : []);
  const set = async (entries: Record<string, string | null>, durable = false): Promise<void> => {
    if (alive === undefined) {
      const [creds] = await get([CREDS]);
      alive ??= creds !== null;
    }
    if (!alive) throw missing(Object.keys(entries)[0]!);
    await track(Promise.resolve(store.set(line, entries, { durable })));
  };
  const nameOf = (type: string, id: string) => _internals.fixFileName(`${type}-${id}.json`);

  return {
    async auth({ createCreds, reviveKey = (_t, v) => v, logger }) {
      const [text] = await get([CREDS]);
      let creds: Record<string, any> | null = null, credsSource: CredsSource = 'new';
      if (text !== null) {
        try { creds = BufferJSON.parse(text!); } catch { /* reported below */ }
        if (_internals.looksLikeCreds(creds)) credsSource = 'file';
        else {
          creds = null;
          credsSource = 'fresh_after_corrupt';
          logger?.error({ line }, 'credentials corrupt in the store, the line must be paired again');
        }
      }
      alive = true;
      if (credsSource === 'fresh_after_corrupt') await set({ [`${CREDS}.corrupt-${Date.now()}`]: text! });
      const state: FileAuthState['state'] = {
        creds: creds ?? createCreds(),
        keys: {
          async get(type, ids) {
            const texts = await get(ids.map((id) => nameOf(type, id)));
            return Object.fromEntries(ids.map((id, i) => {
              if (texts[i] === null) return [id, null];
              try {
                return [id, reviveKey(type, BufferJSON.parse(texts[i]!))];
              } catch (err) {
                logger?.warn({ line, key: nameOf(type, id), err: errorMessage(err) }, 'unreadable session key ignored');
                return [id, null];
              }
            }));
          },
          async set(data) {
            const entries: Record<string, string | null> = {};
            for (const type in data) for (const id in data[type]) {
              const value = data[type]![id];
              entries[nameOf(type, id)] = value ? BufferJSON.stringify(value) : null;
            }
            if (Object.keys(entries).length) await set(entries);
          },
          async *listIds(type) {
            for (const name of await store.names(line, `${type}-`)) if (name.endsWith('.json')) yield name.slice(type.length + 1, -'.json'.length);
          },
        },
      };
      // one at a time: an older copy must not arrive last
      let saving: Promise<void> = Promise.resolve();
      const saveCreds = () => {
        const save = saving.then(() => set({ [CREDS]: BufferJSON.stringify(state.creds) }, true));
        saving = save.catch(() => {});
        return track(save);
      };
      const clear = async () => {
        alive = false;
        await Promise.allSettled([...writes]);
        await store.delete(line);
      };
      return { state, saveCreds, credsSource, clear };
    },
    load: get,
    async read(name) {
      const [text] = await get([name]);
      if (text === null || text === undefined) throw missing(name);
      return text;
    },
    write: (name, text, { durable = false } = {}) => set({ [name]: text }, durable),
    async remove(name) { if (alive !== false) await set({ [name]: null }).catch((err) => { if (!isMissing(err)) throw err; }); },
    list: (folder) => store.names(line, `${folder}/`),
    async settle() { while (writes.size) await Promise.allSettled([...writes]); },
  };
}
