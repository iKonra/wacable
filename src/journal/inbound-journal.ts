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
 * Format: one NDJSON file, one event per line:
 *   {t:'in', k, lineId, at, key, pushName, ts, body}   message recorded
 *   {t:'part', k, p}                                   one part finished
 *   {t:'try', k}                                       replayed after a restart
 *   {t:'done', k}                                      message finished
 *
 * Never throws: if the disk fails, the app keeps working without a journal.
 */
import fs from 'node:fs';
import path from 'node:path';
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
  /** folder for journal.ndjson */
  dir: string;
  /** pipeline parts that must all report done (default ['handler']) */
  parts?: string[];
  codec?: ProtoCodec;
  /** optional at-rest encryption of the body */
  encrypt?: (plain: string) => string;
  decrypt?: (cipher: string) => string;
  logger?: Pick<Logger, 'warn' | 'error'>;
  ttlMs?: number;
  maxTries?: number;
  maxPending?: number;
  compactEvery?: number;
}

const KEY_FIELDS = ['id', 'remoteJid', 'remoteJidAlt', 'participant', 'participantAlt', 'fromMe', 'addressingMode'] as const;

export class InboundJournal {
  dir: string;
  parts: string[];
  logger: Pick<Logger, 'warn' | 'error'>;
  ttlMs: number;
  maxTries: number;
  maxPending: number;
  compactEvery: number;
  codec: ProtoCodec;
  file: string | null = null;
  started = false;
  private _appended = 0;
  private _pending = new Map<string, JournalEntry>();
  private _recentDone = new Map<string, number>();

  constructor({
    dir, parts = ['handler'], codec, encrypt, decrypt, logger = noopLogger,
    ttlMs = 24 * 60 * 60 * 1000, maxTries = 3, maxPending = 5000, compactEvery = 1000
  }: InboundJournalOptions) {
    if (!dir) throw new TypeError('InboundJournal: opts.dir is required');
    this.dir = dir;
    this.parts = parts;
    this.logger = logger;
    this.ttlMs = ttlMs;
    this.maxTries = maxTries;
    this.maxPending = maxPending;
    this.compactEvery = compactEvery;
    const base = codec || jsonCodec();
    this.codec = {
      encode: (m) => (encrypt ? encrypt(base.encode(m)) : base.encode(m)),
      decode: (s) => base.decode(decrypt ? decrypt(s) : s)
    };
  }

  static keyOf(lineId: string, id: string): string { return String(lineId) + '|' + String(id); }

  private _append(obj: Record<string, unknown>): boolean {
    if (!this.file) return false;
    try {
      fs.appendFileSync(this.file, JSON.stringify(obj) + '\n', 'utf8');
      this._appended++;
      return true;
    } catch (err) {
      this.logger.warn({ err }, 'inbound journal: write failed');
      return false;
    }
  }

  private _serialize(e: JournalEntry) {
    return { t: 'in', k: e.k, lineId: e.lineId, at: e.at, key: e.key, pushName: e.pushName, ts: e.ts, body: e.body };
  }

  private _newParts(): Record<string, boolean> { return Object.fromEntries(this.parts.map((p) => [p, false])); }

  /** Rewrites the file with only what is pending (atomic). */
  compact(): void {
    if (!this.file) return;
    try {
      const lines: string[] = [];
      for (const e of this._pending.values()) {
        lines.push(JSON.stringify(this._serialize(e)));
        for (const p of this.parts) if (e.parts[p]) lines.push(JSON.stringify({ t: 'part', k: e.k, p }));
        for (let i = 0; i < e.tries; i++) lines.push(JSON.stringify({ t: 'try', k: e.k }));
      }
      const tmp = this.file + '.tmp';
      fs.writeFileSync(tmp, lines.length ? lines.join('\n') + '\n' : '', 'utf8');
      fs.renameSync(tmp, this.file);
      this._appended = 0;
    } catch (err) {
      this.logger.warn({ err }, 'inbound journal: compaction failed');
    }
  }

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

  /** Loads what the previous process left. Call once at boot. */
  start(): { file: string | null; pending: number } {
    try {
      fs.mkdirSync(this.dir, { recursive: true });
      this.file = path.join(this.dir, 'journal.ndjson');
      this._pending.clear();
      this._recentDone.clear();
      if (fs.existsSync(this.file)) {
        for (const line of fs.readFileSync(this.file, 'utf8').split('\n')) {
          if (!line) continue;
          let row: any;
          try { row = JSON.parse(line); } catch { continue; } // line cut by a crash
          if (!row || !row.k) continue;
          const e = this._pending.get(row.k);
          if (row.t === 'done') { this._pending.delete(row.k); continue; }
          if (row.t === 'part') { if (e && this.parts.includes(row.p)) e.parts[row.p] = true; continue; }
          if (row.t === 'try') { if (e) e.tries++; continue; }
          if (row.t !== 'in' || !row.key || !row.key.id || !row.body) continue;
          this._pending.set(row.k, {
            k: row.k, lineId: row.lineId, at: Number(row.at) || Date.now(), key: row.key,
            pushName: row.pushName || null, ts: Number(row.ts) || 0, body: row.body,
            parts: this._newParts(), tries: 0, fromDisk: true
          });
        }
      }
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
      return { file: this.file, pending: this._pending.size };
    } catch (err) {
      this.logger.error({ err }, 'inbound journal: could not start, continuing without it');
      this.started = false;
      this.file = null;
      return { file: null, pending: 0 };
    }
  }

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
    if (!this._append(this._serialize(e))) return false;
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
    if (!this.parts.every((p) => e.parts[p])) { this._append({ t: 'part', k, p: part }); return; }
    this._pending.delete(k);
    this._recentDone.set(k, Date.now());
    if (this._recentDone.size > 5000) this._recentDone.delete(this._recentDone.keys().next().value as string);
    this._append({ t: 'done', k });
    if (this._appended >= this.compactEvery) this.compact();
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

  /** About to replay an entry left by a previous process. */
  noteTry(e: JournalEntry): void {
    if (!this.started || !e || !this._pending.has(e.k)) return;
    e.tries++;
    e.fromDisk = false;
    this._append({ t: 'try', k: e.k });
  }

  discard(e: JournalEntry): void {
    if (!this.started || !e || !this._pending.delete(e.k)) return;
    this._append({ t: 'done', k: e.k });
  }

  stats(): { started: boolean; pending: number } { return { started: this.started, pending: this._pending.size }; }
}
