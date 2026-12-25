/**
 * Where lines keep everything: the session, the send limits, polls, and the
 * messages waiting in the queue. By default that is a folder per line
 * (`authRoot`). A `SessionStore` puts it somewhere else: one SQLite file for
 * all of them (`sqliteStore`), Redis, Postgres…
 *
 * A store holds named texts per line, and nothing else: encoding, caches and
 * locks are not its job. The names are those of the files the folder would
 * have (`creds.json`, `session-549110000.0.json`, `outbox/….json`).
 */
import fs from 'node:fs';
import path from 'node:path';
import { errorCode } from '../util/logger';
import { isSession, _internals } from './file-auth-state';

export type MaybePromise<T> = T | Promise<T>;

export interface SessionStore {
  /** the lines with something saved */
  lines(): MaybePromise<string[]>;
  /** the texts saved under these names, in the same order; null (or undefined) where there is none */
  get(line: string, names: string[]): MaybePromise<Array<string | null | undefined>>;
  /**
   * Saves all the entries, or none if it fails; null deletes one. `durable`
   * asks that they outlive a power cut, not just the process.
   */
  set(line: string, entries: Record<string, string | null>, opts: { durable: boolean }): MaybePromise<unknown>;
  /** the names that start with `prefix` */
  names(line: string, prefix: string): MaybePromise<string[]>;
  /** forgets the line */
  delete(line: string): MaybePromise<unknown>;
}

/** What `sqliteStore` uses of a database: `node:sqlite`, `better-sqlite3` and `bun:sqlite` all have it. */
export interface SqliteDatabase {
  exec(sql: string): unknown;
  prepare(sql: string): { all(...params: any[]): any[]; get(...params: any[]): any; run(...params: any[]): unknown };
  close(): void;
}

function openSqlite(file: string): SqliteDatabase {
  const { DatabaseSync } = (process.getBuiltinModule?.('node:sqlite' as any) as any) ?? {};
  if (!DatabaseSync) throw new Error(`sqliteStore: this Node.js (${process.version}) has no SQLite built in. Use Node 22.13 or later, or pass a database: sqliteStore(new Database(${JSON.stringify(file)})) with better-sqlite3`);
  return new DatabaseSync(file);
}

/**
 * Every line in one SQLite file (or in a database you opened, whose lifetime is
 * then yours). Each change is one transaction: a crash never leaves half of it.
 */
export function sqliteStore(database: string | SqliteDatabase): SessionStore & { close(): void } {
  if (typeof database === 'string' && database !== ':memory:') fs.mkdirSync(path.dirname(path.resolve(database)), { recursive: true });
  const db = typeof database === 'string' ? openSqlite(database) : database;
  db.exec('PRAGMA busy_timeout = 5000');
  db.exec('PRAGMA journal_mode = WAL');
  db.exec('PRAGMA synchronous = NORMAL');
  db.exec('CREATE TABLE IF NOT EXISTS wacable (line TEXT NOT NULL, name TEXT NOT NULL, value TEXT NOT NULL, PRIMARY KEY (line, name)) WITHOUT ROWID');
  const one = db.prepare('SELECT value FROM wacable WHERE line = ? AND name = ?');
  const put = db.prepare('INSERT INTO wacable (line, name, value) VALUES (?, ?, ?) ON CONFLICT (line, name) DO UPDATE SET value = excluded.value');
  const drop = db.prepare('DELETE FROM wacable WHERE line = ? AND name = ?');
  const range = db.prepare('SELECT name FROM wacable WHERE line = ? AND name >= ? AND name < ?');
  return {
    lines: () => db.prepare('SELECT DISTINCT line FROM wacable').all().map((row) => row.line),
    get: (line, names) => names.map((name) => one.get(line, name)?.value),
    set(line, entries, { durable }) {
      if (durable) db.exec('PRAGMA synchronous = FULL');
      try {
        db.exec('BEGIN IMMEDIATE');
        try {
          for (const [name, value] of Object.entries(entries)) {
            if (value === null) drop.run(line, name); else put.run(line, name, value);
          }
          db.exec('COMMIT');
        } catch (err) {
          try { db.exec('ROLLBACK'); } catch { /* SQLite may have done it already */ }
          throw err;
        }
      } finally {
        if (durable) db.exec('PRAGMA synchronous = NORMAL');
      }
    },
    names: (line, prefix) => range.all(line, prefix, `${prefix}\u{10ffff}`).map((row) => row.name),
    delete: (line) => { db.prepare('DELETE FROM wacable WHERE line = ?').run(line); },
    close: () => db.close(),
  };
}

/** The files of a session folder: ours, or one written by `useMultiFileAuthState`. */
function readFolder(folder: string): Record<string, string> {
  const files: Record<string, string> = {};
  for (const entry of fs.readdirSync(folder, { withFileTypes: true, recursive: true })) {
    if (!entry.isFile() || !entry.name.endsWith('.json')) continue;
    const file = path.join(entry.parentPath ?? entry.path, entry.name);
    files[path.relative(folder, file).split(path.sep).join('/')] = fs.readFileSync(file, 'utf8');
  }
  return files;
}

/** The rows of a database written by Baileys' `useSqliteAuthState`. */
function readBaileysSqlite(file: string): Record<string, string> {
  const db = openSqlite(file);
  try {
    const files: Record<string, string> = {};
    for (const { type, id, value } of db.prepare('SELECT type, id, value FROM signal_keys').all()) files[_internals.fixFileName(`${type}-${id}.json`)] = value;
    const creds = db.prepare('SELECT value FROM creds').get();
    if (creds) files['creds.json'] = creds.value;
    return files;
  } finally {
    db.close();
  }
}

/**
 * Copies a session into a store, so that the line opens without a new QR. From
 * a session folder (ours or Baileys') or the SQLite file of Baileys. Stop
 * whoever is using it first, and do not use the old copy again.
 */
export async function importSession(source: string, store: SessionStore, line: string): Promise<void> {
  const files = fs.statSync(source).isDirectory() ? readFolder(source) : readBaileysSqlite(source);
  if (!isSession(files['creds.json'])) throw new Error(`importSession: there is no session in ${source}`);
  if ((await store.get(line, ['creds.json']))[0]) throw Object.assign(new Error(`importSession: the line "${line}" already has a session in the store`), { code: 'ALREADY_EXISTS' });
  await store.set(line, files, { durable: true });
}

/** `then` for values that may already be here. */
export const andThen = <T, R>(value: MaybePromise<T>, use: (value: T) => MaybePromise<R>): MaybePromise<R> => (typeof (value as any)?.then === 'function' ? Promise.resolve(value).then(use) : use(value as T));

export const isMissing = (err: unknown): boolean => errorCode(err) === 'ENOENT';
