/**
 * Write-ahead journal for incoming messages.
 *
 * The transport acknowledges a message to WhatsApp as soon as it arrives;
 * your processing (saving it, calling a webhook, OCR…) takes seconds. If the
 * process dies in between (restart, OOM, deploy) WhatsApp will NOT deliver it
 * again and the message only exists on the phone.
 *
 * Here every message is written to disk BEFORE it is handed to your code, and
 * crossed out once every configured "part" of your pipeline reported done.
 * Whatever is left at boot is replayed when the line connects.
 *
 * Files: each process owns its own `journal-<instance>.ndjson` in `dir`, so two
 * processes sharing the folder (an overlapping deploy) never rewrite each
 * other's entries. A live owner keeps its file's mtime fresh; a file nobody
 * refreshed for `staleMs` (a dead process, or one closed cleanly with work
 * left) is adopted by the next process that looks: claimed with an atomic
 * rename, merged into its own file, then deleted. A `journal.ndjson` left by
 * an older version is adopted the same way.
 *
 * Format: one event per line:
 *   {t:'in', k, lineId, at, key, pushName, ts, body}   message recorded
 *   {t:'part', k, p}                                   one part finished
 *   {t:'try', k}                                       replayed
 *   {t:'done', k}                                      message finished
 *
 * Writes: the file stays open. An `in` event is written synchronously before
 * the message reaches your code (that is the guarantee); `part` / `try` /
 * `done` are batched and flushed on the next tick or with the next `in`
 * (losing one only means a message is replayed). Compaction writes the new
 * file in the background. `durable: true` adds an fsync per `in` so the entry
 * also survives a power cut, not only a process crash.
 *
 * Delivery is at-least-once: handlers must tolerate a replay.
 * Never throws: if the disk fails, the app keeps working without a journal.
 */
import fs from 'node:fs';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import * as BufferJSON from '../auth/buffer-json';
import { noopLogger, type Logger } from '../util/logger';
import type { MessageKey, ProtoCodec, WaMessage } from '../transport/transport';

function toSeconds(ts: WaMessage['messageTimestamp']): number {
  if (ts == null) return 0;
  if (typeof ts === 'number') return ts;
  if (typeof ts === 'object' && typeof ts.toNumber === 'function') return ts.toNumber();
  const n = Number(ts);
  return Number.isFinite(n) ? n : 0;
}

/** Default codec: JSON with binary support. Transports can supply a protobuf codec. */
function jsonCodec(): ProtoCodec {
  return { encode: (m) => BufferJSON.stringify(m), decode: (s) => BufferJSON.parse(s) };
}

export interface JournalEntry {
  k: string;
  lineId: string;
  at: number;
  key: MessageKey;
  pushName: string | null;
  ts: number;
  body: string;
  parts: Record<string, boolean>;
  tries: number;
  fromDisk: boolean;
}

export interface InboundJournalOptions {
  /** folder for the journal files */
  dir: string;
  /** pipeline parts that must all report done (default ['handler']) */
  parts?: string[];
  codec?: ProtoCodec;
  /** optional at-rest encryption of the body */
  encrypt?: (plain: string) => string;
  decrypt?: (cipher: string) => string;
  logger?: Pick<Logger, 'warn' | 'error'>;
  ttlMs?: number;
  /** replays before a message is given up (default 3) */
  maxTries?: number;
  maxPending?: number;
  compactEvery?: number;
  /** a journal file not refreshed for this long belongs to nobody (default 60 s) */
  staleMs?: number;
  /** fsync every recorded message: survives a power cut, costs a disk flush (default false) */
  durable?: boolean;
  /** entries of another process were adopted while running; replay these lines */
  onAdopt?: (lineIds: string[]) => void;
}

const KEY_FIELDS = ['id', 'remoteJid', 'remoteJidAlt', 'participant', 'participantAlt', 'fromMe', 'addressingMode'] as const;
const LEGACY_FILE = 'journal.ndjson';
const OWN_FILE = /^journal-[0-9a-f]+\.ndjson(\.claimed-[0-9a-f]+)*$/;

export class InboundJournal {
  dir: string;
  parts: string[];
  logger: Pick<Logger, 'warn' | 'error'>;
  ttlMs: number;
  maxTries: number;
  maxPending: number;
  compactEvery: number;
  staleMs: number;
  durable: boolean;
  onAdopt: ((lineIds: string[]) => void) | null;
  codec: ProtoCodec;
  /** this process's journal file (null until start() or after a disk failure) */
  file: string | null = null;
  started = false;
  readonly instance = randomBytes(6).toString('hex');
  private _fd: number | null = null;
  private _appended = 0;
  private _queue: string[] = [];
  private _flushScheduled = false;
  /** events written while a background compaction runs, replayed into its output */
  private _delta: string[] | null = null;
  /** bumped by every synchronous compaction: a background one in flight gives up */
  private _gen = 0;
  private _heartbeat: NodeJS.Timeout | null = null;
  private _pending = new Map<string, JournalEntry>();
  private _recentDone = new Map<string, number>();

  constructor({
    dir, parts = ['handler'], codec, encrypt, decrypt, logger = noopLogger,
    ttlMs = 24 * 60 * 60 * 1000, maxTries = 3, maxPending = 5000, compactEvery = 1000,
    staleMs = 60_000, durable = false, onAdopt
  }: InboundJournalOptions) {
    if (!dir) throw new TypeError('InboundJournal: opts.dir is required');
    this.dir = dir;
    this.parts = parts;
    this.logger = logger;
    this.ttlMs = ttlMs;
    this.maxTries = maxTries;
    this.maxPending = maxPending;
    this.compactEvery = compactEvery;
    this.staleMs = staleMs;
    this.durable = durable;
    this.onAdopt = onAdopt ?? null;
    const base = codec || jsonCodec();
    this.codec = {
      encode: (m) => (encrypt ? encrypt(base.encode(m)) : base.encode(m)),
      decode: (s) => base.decode(decrypt ? decrypt(s) : s)
    };
  }

  static keyOf(lineId: string, id: string): string { return String(lineId) + '|' + String(id); }

  // ── writing ──────────────────────────────────────────────────────────────

  private _write(text: string, sync: boolean): boolean {
    if (this._fd === null) return false;
    try {
      fs.writeSync(this._fd, text);
      if (sync && this.durable) fs.fsyncSync(this._fd);
      return true;
    } catch (err) {
      this.logger.warn({ err }, 'inbound journal: write failed');
      return false;
    }
  }

  /** Writes now (with whatever is queued, in order). For `in` events. */
  private _appendNow(obj: Record<string, unknown>): boolean {
    const line = JSON.stringify(obj) + '\n';
    const text = this._queue.join('') + line;
    if (!this._write(text, true)) return false;
    if (this._delta) this._delta.push(...this._queue, line);
    this._appended += this._queue.length + 1;
    this._queue = [];
    return true;
  }

  /** Queues an acknowledgement; flushed on the next tick or with the next `in`. */
  private _appendLater(obj: Record<string, unknown>): void {
    if (this._fd === null) return;
    this._queue.push(JSON.stringify(obj) + '\n');
    if (this._flushScheduled) return;
    this._flushScheduled = true;
    setImmediate(() => { this._flushScheduled = false; this.flush(); });
  }

  /** Writes the queued acknowledgements. */
  flush(): void {
    if (!this._queue.length || this._fd === null) return;
    const batch = this._queue;
    this._queue = [];
    if (!this._write(batch.join(''), false)) return;
    if (this._delta) this._delta.push(...batch);
    this._appended += batch.length;
    if (this._appended >= this.compactEvery && !this._delta) void this.compactInBackground();
  }

  private _serialize(e: JournalEntry) {
    return { t: 'in', k: e.k, lineId: e.lineId, at: e.at, key: e.key, pushName: e.pushName, ts: e.ts, body: e.body };
  }

  private _snapshot(): string {
    const lines: string[] = [];
    for (const e of this._pending.values()) {
      lines.push(JSON.stringify(this._serialize(e)));
      for (const p of this.parts) if (e.parts[p]) lines.push(JSON.stringify({ t: 'part', k: e.k, p }));
      for (let i = 0; i < e.tries; i++) lines.push(JSON.stringify({ t: 'try', k: e.k }));
    }
    return lines.length ? lines.join('\n') + '\n' : '';
  }

  private _open(): void {
    this._fd = fs.openSync(this.file!, 'a');
  }

  private _closeFd(): void {
    if (this._fd === null) return;
    try { fs.closeSync(this._fd); } catch { /* already gone */ }
    this._fd = null;
  }

  /** Replaces the file with `content` atomically and reopens it for appending. */
  private _swap(tmp: string, content: string | null): void {
    if (content !== null) fs.writeFileSync(tmp, content, 'utf8');
    if (this.durable) syncFile(tmp);
    this._closeFd();
    fs.renameSync(tmp, this.file!);
    if (this.durable) syncDir(this.dir);
    this._open();
    this._appended = 0;
  }

  private _newParts(): Record<string, boolean> { return Object.fromEntries(this.parts.map((p) => [p, false])); }

  /** Rewrites the file with only what is pending (atomic, synchronous). */
  compact(): void {
    if (!this.file) return;
    this._gen++; // supersedes a background compaction in flight
    this._delta = null;
    try {
      this._queue = []; // their effect is already in the snapshot
      this._swap(this.file + '.tmp', this._snapshot());
    } catch (err) {
      this.logger.warn({ err }, 'inbound journal: compaction failed');
      this._reopenOrDisable();
    }
  }

  /**
   * Same as compact(), but the bulk of the file is written off the event loop.
   * Events recorded meanwhile go to the current file and are appended to the
   * new one right before the swap, so nothing written in between is lost.
   */
  async compactInBackground(): Promise<void> {
    if (!this.file || this._delta) return;
    const file = this.file;
    const tmp = file + '.bg.tmp';
    this.flush(); // queued events go to the current file first
    if (this._delta || this.file !== file) return;
    const gen = ++this._gen;
    const delta: string[] = [];
    this._delta = delta;
    const current = () => this._gen === gen && this.file === file && this._delta === delta;
    try {
      await fs.promises.writeFile(tmp, this._snapshot(), 'utf8');
      if (!current()) { tryUnlink(tmp); return; }
      this.flush();
      if (delta.length) fs.appendFileSync(tmp, delta.join(''), 'utf8');
      this._delta = null;
      this._swap(tmp, null);
    } catch (err) {
      if (!current() && this._fd !== null) { tryUnlink(tmp); return; }
      this._delta = null;
      this.logger.warn({ err }, 'inbound journal: compaction failed');
      this._reopenOrDisable();
    }
  }

  private _reopenOrDisable(): void {
    if (this._fd !== null || !this.file) return;
    try { this._open(); } catch (err) {
      this.logger.error({ err }, 'inbound journal: file lost, continuing without it');
      this._disable();
    }
  }

  private _disable(): void {
    this._stopHeartbeat();
    this._closeFd();
    this.started = false;
    this.file = null;
  }

  // ── lifecycle ────────────────────────────────────────────────────────────

  private _dropExpired(now = Date.now()): number {
    let dropped = 0;
    for (const [k, e] of this._pending) {
      if (now - e.at > this.ttlMs) {
        this._pending.delete(k);
        dropped++;
        this.logger.warn({ lineId: e.lineId, msgId: e.key && e.key.id }, 'inbound journal: message expired unprocessed');
      }
    }
    return dropped;
  }

  /** Applies a journal's events to `into`; entries that were not ours are marked fromDisk. */
  private _load(text: string, into: Map<string, JournalEntry>): void {
    for (const line of text.split('\n')) {
      if (!line) continue;
      let row: any;
      try { row = JSON.parse(line); } catch { continue; } // line cut by a crash
      if (!row || !row.k) continue;
      const e = into.get(row.k);
      if (row.t === 'done') { into.delete(row.k); continue; }
      if (row.t === 'part') { if (e && this.parts.includes(row.p)) e.parts[row.p] = true; continue; }
      if (row.t === 'try') { if (e) e.tries++; continue; }
      if (row.t !== 'in' || !row.key || !row.key.id || !row.body) continue;
      into.set(row.k, {
        k: row.k, lineId: row.lineId, at: Number(row.at) || Date.now(), key: row.key,
        pushName: row.pushName || null, ts: Number(row.ts) || 0, body: row.body,
        parts: this._newParts(), tries: 0, fromDisk: true
      });
    }
  }

  /**
   * Takes over journal files nobody refreshed for `staleMs`. Returns the lines
   * with adopted entries. The claim is an atomic rename, so two processes
   * never adopt the same file.
   */
  private _adoptOrphans(now = Date.now()): string[] {
    const own = path.basename(this.file!);
    const lineIds = new Set<string>();
    let names: string[];
    try { names = fs.readdirSync(this.dir); } catch { return []; }
    for (const name of names) {
      if (name === own || name.startsWith(own + '.')) continue; // ours, or our temp files
      const full = path.join(this.dir, name);
      if (name.endsWith('.tmp')) {
        if (isStale(full, now, this.staleMs)) tryUnlink(full); // compaction cut by a crash
        continue;
      }
      if (name !== LEGACY_FILE && !OWN_FILE.test(name)) continue;
      if (!isStale(full, now, this.staleMs)) continue; // a live process owns it
      const claimed = `${full}.claimed-${this.instance}`;
      try { fs.renameSync(full, claimed); } catch { continue; } // someone else got it
      let text: string;
      try { text = fs.readFileSync(claimed, 'utf8'); } catch { continue; }
      const found = new Map<string, JournalEntry>();
      this._load(text, found);
      for (const [k, e] of found) {
        if (this._pending.has(k) || this._recentDone.has(k)) continue;
        this._pending.set(k, e);
        lineIds.add(e.lineId);
      }
      // persisted in our own file before the claimed one disappears
      this.compact();
      if (this.file) tryUnlink(claimed);
    }
    return [...lineIds];
  }

  private _startHeartbeat(): void {
    const every = Math.max(1000, Math.floor(this.staleMs / 4));
    this._heartbeat = setInterval(() => this._beat(), every);
    this._heartbeat.unref?.();
  }

  private _stopHeartbeat(): void {
    if (this._heartbeat) clearInterval(this._heartbeat);
    this._heartbeat = null;
  }

  /** Keeps our file fresh, recovers it if someone adopted it, adopts orphans. */
  private _beat(now = Date.now()): void {
    if (!this.started || !this.file) return;
    if (!fs.existsSync(this.file)) {
      // Taken by another process (this one stalled past staleMs): write what is
      // pending again. The worst case is a replay, never a loss.
      this.logger.warn({ file: this.file }, 'inbound journal: own file was adopted by another process, rewriting it');
      this._closeFd();
      this.compact();
      if (this._fd === null) this._reopenOrDisable();
    } else {
      try { fs.utimesSync(this.file, now / 1000, now / 1000); } catch { /* next beat */ }
    }
    if (!this.file) return;
    const adopted = this._adoptOrphans(now);
    if (adopted.length && this.onAdopt) this.onAdopt(adopted);
  }

  /** Opens this process's journal and adopts what dead processes left. Call once at boot. */
  start(): { file: string | null; pending: number } {
    try {
      fs.mkdirSync(this.dir, { recursive: true });
      this.file = path.join(this.dir, `journal-${this.instance}.ndjson`);
      this._pending.clear();
      this._recentDone.clear();
      this._queue = [];
      // our own file exists if this journal was closed and started again
      if (fs.existsSync(this.file)) this._load(fs.readFileSync(this.file, 'utf8'), this._pending);
      this._open();
      this._adoptOrphans();
      this._dropExpired();
      // A message replayed several times without finishing is dropped: if it is
      // what crashes the process, it would crash it on every boot.
      for (const [k, e] of this._pending) {
        if (e.tries >= this.maxTries) {
          this._pending.delete(k);
          this.logger.error({ lineId: e.lineId, msgId: e.key.id, tries: e.tries }, 'inbound journal: message dropped after repeated failed replays');
        }
      }
      this.started = true;
      this.compact();
      this._startHeartbeat();
      return { file: this.file, pending: this._pending.size };
    } catch (err) {
      this.logger.error({ err }, 'inbound journal: could not start, continuing without it');
      this._disable();
      return { file: null, pending: 0 };
    }
  }

  /**
   * Flushes and releases the file. With nothing pending it is deleted;
   * otherwise it is marked stale at once, so the next process adopts it
   * without waiting `staleMs`.
   */
  close(): void {
    if (!this.started || !this.file) return;
    this._stopHeartbeat();
    this.flush();
    const file = this.file;
    if (this._pending.size === 0) {
      this._closeFd();
      tryUnlink(file);
    } else {
      this.compact();
      this._closeFd();
      try { fs.utimesSync(file, 0, 0); } catch { /* adopted after staleMs instead */ }
    }
    this.started = false;
    this.file = null;
  }

  // ── messages ─────────────────────────────────────────────────────────────

  /** Records a message before processing. Synchronous on purpose. */
  add(lineId: string, msg: WaMessage | null | undefined): boolean {
    if (!this.started || !lineId || !msg || !msg.key || !msg.key.id || !msg.message) return false;
    const k = InboundJournal.keyOf(lineId, msg.key.id);
    if (this._pending.has(k)) return true;
    if (this._recentDone.has(k)) return false;
    if (this._pending.size >= this.maxPending) return false;
    let body: string;
    try {
      body = this.codec.encode(msg.message);
      if (!body) throw new Error('empty body');
    } catch (err) {
      this.logger.warn({ err, lineId, msgId: msg.key.id }, 'inbound journal: could not encode message');
      return false;
    }
    const key: Record<string, unknown> = {};
    for (const name of KEY_FIELDS) {
      if (msg.key[name] != null) key[name] = msg.key[name];
    }
    const e: JournalEntry = {
      k, lineId, at: Date.now(), key: key as MessageKey, pushName: msg.pushName || null, ts: toSeconds(msg.messageTimestamp),
      body, parts: this._newParts(), tries: 0, fromDisk: false
    };
    if (!this._appendNow(this._serialize(e))) return false;
    this._pending.set(k, e);
    return true;
  }

  /** Marks one part done. When all parts are done the message leaves the journal. */
  done(lineId: string, id: string | null | undefined, part: string = this.parts[0]!): void {
    if (!this.started || !id) return;
    const k = InboundJournal.keyOf(lineId, id);
    const e = this._pending.get(k);
    if (!e || !this.parts.includes(part) || e.parts[part]) return;
    e.parts[part] = true;
    if (!this.parts.every((p) => e.parts[p])) { this._appendLater({ t: 'part', k, p: part }); return; }
    this._pending.delete(k);
    this._recentDone.set(k, Date.now());
    if (this._recentDone.size > 5000) this._recentDone.delete(this._recentDone.keys().next().value as string);
    this._appendLater({ t: 'done', k });
  }

  /** Rebuilds the message as the transport delivered it (null if unreadable). */
  toMessage(e: JournalEntry): WaMessage | null {
    try {
      return { key: { ...e.key }, pushName: e.pushName || undefined, messageTimestamp: e.ts || Math.floor(e.at / 1000), message: this.codec.decode(e.body) };
    } catch (err) {
      this.logger.warn({ err, lineId: e.lineId, msgId: e.key.id }, 'inbound journal: unreadable entry dropped');
      return null;
    }
  }

  /** Entries of a line ready to retry. `minAgeMs` skips what the live flow may still be handling. */
  pendingFor(lineId: string, { minAgeMs = 0, now = Date.now() } = {}): JournalEntry[] {
    if (!this.started) return [];
    if (this._dropExpired(now) > 0) this.compact();
    return [...this._pending.values()].filter((e) => e.lineId === lineId && (e.fromDisk || now - e.at >= minAgeMs));
  }

  /**
   * About to replay an entry (left by a previous process, or still unfinished
   * in this one). Returns false, and drops the entry, once it was replayed
   * `maxTries` times: a message that never finishes is not replayed forever.
   */
  noteTry(e: JournalEntry): boolean {
    if (!this.started || !e || !this._pending.has(e.k)) return false;
    if (e.tries >= this.maxTries) {
      this.logger.error({ lineId: e.lineId, msgId: e.key.id, tries: e.tries }, 'inbound journal: message dropped after repeated failed replays');
      this.discard(e);
      return false;
    }
    e.tries++;
    e.fromDisk = false;
    this._appendLater({ t: 'try', k: e.k });
    return true;
  }

  discard(e: JournalEntry): void {
    if (!this.started || !e || !this._pending.delete(e.k)) return;
    this._appendLater({ t: 'done', k: e.k });
  }

  stats(): { started: boolean; pending: number; file: string | null } {
    return { started: this.started, pending: this._pending.size, file: this.file };
  }
}

function isStale(file: string, now: number, staleMs: number): boolean {
  try { return now - fs.statSync(file).mtimeMs >= staleMs; } catch { return false; }
}

function tryUnlink(file: string): void {
  try { fs.unlinkSync(file); } catch { /* gone already */ }
}

function syncFile(file: string): void {
  const fd = fs.openSync(file, 'r+');
  try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
}

/** Makes a rename durable. Not supported on Windows, where it is skipped. */
function syncDir(dir: string): void {
  let fd: number | null = null;
  try { fd = fs.openSync(dir, 'r'); fs.fsyncSync(fd); } catch { /* unsupported */ } finally { if (fd !== null) fs.closeSync(fd); }
}
