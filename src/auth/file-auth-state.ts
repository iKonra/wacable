/**
 * Crash-safe session storage on disk.
 *
 * Folder layout: `creds.json` plus one `<type>-<id>.json` per Signal key, the
 * de-facto standard layout for WhatsApp Web session folders (existing
 * sessions load unchanged). What a plain multi-file store gets wrong:
 *
 *  1. Writing with a plain `writeFile`: if the process dies mid-write,
 *     `creds.json` is left truncated.
 *  2. Silently starting a brand new identity when `creds.json` cannot be
 *     read. The line "loses" its pairing and nobody knows why (shows up as a
 *     401 or a new QR).
 *
 * Here:
 *  - every write is atomic (temp file + rename) and `creds.json` is fsync'ed;
 *  - `creds.json.bak` keeps the last good copy;
 *  - a broken `creds.json` is recovered from the backup; only with no backup
 *    is it moved aside (`creds.json.corrupt-<ts>`) and a fresh identity
 *    created, and that is reported (`credsSource = 'fresh_after_corrupt'`);
 *  - unreadable keys are logged instead of swallowed;
 *  - operations on the same file are serialized.
 */
import fs from 'node:fs';
import path from 'node:path';
import * as BufferJSON from './buffer-json';
import { errorCode, errorMessage, noopLogger, type Logger } from '../util/logger';
import type { AuthState } from '../transport/transport';

const fsp = fs.promises;
const CREDS_FILE = 'creds.json';
const BACKUP_FILE = 'creds.json.bak';
const RENAME_RETRIES = 5;

const locks = new Map<string, Promise<void>>();
function withLock<T>(file: string, fn: () => Promise<T>): Promise<T> {
  const prev = locks.get(file) || Promise.resolve();
  const run = prev.then(fn, fn);
  const tail = run.then(() => {}, () => {});
  locks.set(file, tail);
  void tail.then(() => { if (locks.get(file) === tail) locks.delete(file); });
  return run;
}

// Key ids come from protocol data (JIDs, group ids, server-sent key ids):
// neither separator may survive, on any platform.
const fixFileName = (file: string): string => String(file).replace(/[/\\]/g, '__').replace(/:/g, '-');
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
let tmpSeq = 0;

// On Windows, rename can fail for an instant while another process
// (antivirus, OneDrive, indexer) holds the file open.
async function renameWithRetry(from: string, to: string): Promise<void> {
  for (let i = 0; ; i++) {
    try {
      await fsp.rename(from, to);
      return;
    } catch (err) {
      if (i >= RENAME_RETRIES || !['EPERM', 'EBUSY', 'EACCES'].includes(errorCode(err) || '')) throw err;
      await sleep(20 * (i + 1));
    }
  }
}

async function writeAtomic(file: string, data: string, { durable = false } = {}): Promise<void> {
  const tmp = `${file}.${process.pid}.${++tmpSeq}.tmp`;
  const fh = await fsp.open(tmp, 'w');
  try {
    await fh.writeFile(data, 'utf8');
    if (durable) await fh.sync();
  } finally {
    await fh.close();
  }
  try {
    await renameWithRetry(tmp, file);
  } catch (err) {
    await fsp.unlink(tmp).catch(() => {});
    throw err;
  }
}

type ReadResult = { status: 'ok'; value: any } | { status: 'missing' } | { status: 'corrupt'; error: Error };

async function readJson(file: string): Promise<ReadResult> {
  let raw: string;
  try {
    raw = await fsp.readFile(file, 'utf8');
  } catch (err) {
    if (errorCode(err) === 'ENOENT') return { status: 'missing' };
    return { status: 'corrupt', error: err as Error };
  }
  if (!raw || !raw.trim()) return { status: 'corrupt', error: new Error('empty file') };
  try {
    return { status: 'ok', value: BufferJSON.parse(raw) };
  } catch (err) {
    return { status: 'corrupt', error: err as Error };
  }
}

/** Minimally usable credentials (not just any object that parses). */
function looksLikeCreds(c: any): boolean {
  return !!(c && typeof c === 'object' && c.noiseKey && c.signedIdentityKey && c.registrationId != null);
}

async function removeTmpLeftovers(folder: string): Promise<void> {
  try {
    const names = await fsp.readdir(folder);
    await Promise.all(names.filter((n) => n.endsWith('.tmp')).map((n) => fsp.unlink(path.join(folder, n)).catch(() => {})));
  } catch { /* folder vanished */ }
}

export type CredsSource = 'file' | 'backup' | 'new' | 'fresh_after_corrupt';

export interface FileAuthStateOptions {
  /** factory for a brand new identity (the transport provides it) */
  createCreds: () => Record<string, any>;
  /** post-process a key after reading it (e.g. JSON -> protobuf) */
  reviveKey?: (type: string, value: any) => any;
  logger?: Pick<Logger, 'warn' | 'error'>;
}

export interface FileAuthState {
  state: AuthState;
  saveCreds: () => Promise<void>;
  credsSource: CredsSource;
  /** Deletes the whole session folder (after a confirmed logout). */
  clear: () => Promise<void>;
  /** waits for the writes in progress */
  settle?(): Promise<void>;
}

export async function useFileAuthState(folder: string, { createCreds, reviveKey = (_t, v) => v, logger = noopLogger }: FileAuthStateOptions): Promise<FileAuthState> {
  if (typeof createCreds !== 'function') throw new TypeError('useFileAuthState: opts.createCreds is required');

  const stat = await fsp.stat(folder).catch(() => null);
  if (stat && !stat.isDirectory()) throw new Error(`Not a directory: ${folder}`);
  if (!stat) await fsp.mkdir(folder, { recursive: true });
  await removeTmpLeftovers(folder);

  const root = path.resolve(folder);
  const fileOf = (name: string) => {
    const file = path.join(root, fixFileName(name));
    // defence in depth: a key file always sits directly in the session folder
    if (path.dirname(file) !== root || name.includes('\0')) throw new Error(`wacable: invalid key file name ${JSON.stringify(name)}`);
    return file;
  };
  const credsPath = fileOf(CREDS_FILE);
  const backupPath = fileOf(BACKUP_FILE);

  let creds: Record<string, any>;
  let credsSource: CredsSource = 'file';
  const main = await withLock(credsPath, () => readJson(credsPath));
  if (main.status === 'ok' && looksLikeCreds(main.value)) {
    creds = main.value;
  } else {
    const backup = await withLock(backupPath, () => readJson(backupPath));
    const backupOk = backup.status === 'ok' && looksLikeCreds(backup.value);
    const mainError = main.status === 'corrupt' ? main.error.message : undefined;
    if (main.status === 'missing' && !backupOk) {
      creds = createCreds();
      credsSource = 'new';
    } else if (backupOk) {
      creds = (backup as { value: Record<string, any> }).value;
      credsSource = 'backup';
      logger.warn({ folder, status: main.status, err: mainError }, 'creds.json unreadable, session recovered from backup');
      await withLock(credsPath, () => writeAtomic(credsPath, BufferJSON.stringify(creds), { durable: true }));
    } else {
      const aside = `${credsPath}.corrupt-${Date.now()}`;
      await withLock(credsPath, () => fsp.rename(credsPath, aside).catch(() => {}));
      creds = createCreds();
      credsSource = 'fresh_after_corrupt';
      logger.error({ folder, err: mainError, aside }, 'creds.json corrupt and no backup, the line must be paired again');
    }
  }

  const readKey = async (name: string): Promise<any> => {
    const file = fileOf(name);
    const res = await withLock(file, () => readJson(file));
    if (res.status === 'ok') return res.value;
    if (res.status === 'corrupt') logger.warn({ folder, file: path.basename(file), err: errorMessage(res.error) }, 'unreadable session key ignored');
    return null;
  };
  // Deleting the folder waits for the writes in progress, or one of them could
  // put a file in it halfway and leave it there.
  let deleted = false;
  const writes = new Set<Promise<void>>();
  const track = async (done: Promise<void>): Promise<void> => {
    writes.add(done);
    try { await done; } finally { writes.delete(done); }
  };
  const write = async (file: string, value: unknown, opts?: { durable: boolean }): Promise<void> => {
    if (deleted) throw Object.assign(new Error('ENOENT: the session was deleted'), { code: 'ENOENT' });
    const text = BufferJSON.stringify(value);
    await track(withLock(file, () => writeAtomic(file, text, opts)));
  };
  const writeKey = (name: string, value: unknown) => write(fileOf(name), value);
  const removeKey = (name: string) => {
    const file = fileOf(name);
    return withLock(file, () => fsp.unlink(file).catch(() => {}));
  };

  const state: AuthState = {
    creds,
    keys: {
      async get(type, ids) {
        const data: Record<string, any> = {};
        await Promise.all(ids.map(async (id) => {
          const value = await readKey(`${type}-${id}.json`);
          data[id] = value == null ? value : reviveKey(type, value);
        }));
        return data;
      },
      async set(data) {
        const tasks: Promise<void>[] = [];
        for (const category in data) {
          for (const id in data[category]) {
            const value = data[category]![id];
            const name = `${category}-${id}.json`;
            tasks.push(value ? writeKey(name, value) : removeKey(name));
          }
        }
        await Promise.all(tasks);
      },
      // Ids as they are in the file names: exact for Signal sessions (digits,
      // dot, underscore), the only ones the engine lists.
      async *listIds(type) {
        const prefix = `${type}-`;
        for (const name of await fsp.readdir(root)) {
          if (name.startsWith(prefix) && name.endsWith('.json')) yield name.slice(prefix.length, -'.json'.length);
        }
      }
    }
  };

  // creds.json to disk (fsync), then the backup. If the folder was deleted
  // (confirmed logout) this fails with ENOENT and does NOT recreate it.
  // both writes count as one, or the folder could be deleted between them
  const saveCreds = () => track((async () => {
    await write(credsPath, state.creds, { durable: true });
    await write(backupPath, state.creds);
  })());

  const settle = async () => { while (writes.size) await Promise.allSettled([...writes]); };
  const clear = async () => {
    deleted = true;
    await settle();
    await fsp.rm(folder, { recursive: true, force: true });
  };

  return { settle, state, saveCreds, credsSource, clear };
}

/** Does `folder` contain a usable session? (sync, cheap; for boot-time listing) */
export function hasSession(folder: string): boolean {
  for (const name of [CREDS_FILE, BACKUP_FILE]) {
    try {
      if (isSession(fs.readFileSync(path.join(folder, name), 'utf8'))) return true;
    } catch { /* try the next one */ }
  }
  return false;
}

/** Is this text a usable `creds.json`? */
export function isSession(text: string | null | undefined): boolean {
  try { return !!text && looksLikeCreds(BufferJSON.parse(text)); } catch { return false; }
}

export const _internals = { readJson, writeAtomic, looksLikeCreds, fixFileName };
