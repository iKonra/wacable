/**
 * Messages waiting to be sent, one file each in `<authDir>/outbox/`, so that
 * nothing `line.queue()` accepted is lost in a restart or a disconnection.
 *
 * - Each file is on disk (fsync) before `queue()` resolves, and goes away once
 *   the message is sent, cancelled or given up. Only its data stays in memory:
 *   the content is read when its turn comes.
 * - The message id is chosen when it is queued. If the process dies between
 *   WhatsApp accepting a message and the file going away, it is sent again with
 *   the same id, which is how WhatsApp tells messages apart.
 * - In order within a chat; a chat that must wait does not hold up the others.
 */
import { randomBytes } from 'node:crypto';
import fs, { promises as fsp } from 'node:fs';
import path from 'node:path';
import { _internals } from '../auth/file-auth-state';
import { SendBlockedError } from '../send/send-guard';
import { NaturalnessError } from '../send/naturalness';
import { errorCode, errorMessage, type Logger } from '../util/logger';
import type { ProtoCodec, WaMessage } from '../transport/transport';

export const OUTBOX_DIR = 'outbox';
const MAX_QUEUED = 1000;
/** Unexplained failures in a row on the same connection before giving up. */
const MAX_TRIES = 3;
const MAX_TIMER_MS = 2 ** 31 - 1;
const FILE = /^(\d+)-([0-9A-Za-z]+)\.json$/;

export interface QueuedMessage {
  /** the id the message will have: receipts and acks carry it */
  id: string;
  /** JID, or `@username` */
  chat: string;
  /** ms since epoch */
  queuedAt: number;
  /** given up if it is still here by then (ms since epoch; Infinity: never) */
  expiresAt: number;
}

interface Item extends QueuedMessage { file: string; tries: number; session: number }
export interface OutboxBody { content: Record<string, any>; options: Record<string, any> }

export interface OutboxOptions {
  dir: string;
  codec?: ProtoCodec | null | undefined;
  logger: Pick<Logger, 'warn'>;
  /** which connection is open now; 0 when none is */
  session: () => number;
  send: (item: QueuedMessage, body: OutboxBody) => Promise<WaMessage | undefined>;
  onSent: (item: QueuedMessage, message: WaMessage | undefined) => void;
  onFailed: (item: QueuedMessage, error: Error) => void;
  /** pause after an unexplained failure, longer each time (default 5 s) */
  retryMs?: number;
}

/** An id like the ones WhatsApp Web gives its messages. */
export const newMessageId = (): string => '3EB0' + randomBytes(9).toString('hex').toUpperCase();

const failure = (code: string, message: string): Error => Object.assign(new Error(message), { code });

/** To JSON, keeping binary data and dates. What cannot wait in a file is refused. */
function pack(value: any, at: string): unknown {
  if (value === null || typeof value !== 'object') {
    if (typeof value === 'function' || typeof value === 'symbol' || typeof value === 'bigint') throw new TypeError(`queue: ${at} is a ${typeof value}, which cannot be saved`);
    return value;
  }
  if (value instanceof Uint8Array) return { $bytes: Buffer.from(value.buffer, value.byteOffset, value.byteLength).toString('base64') };
  if (value instanceof Date) return { $date: value.getTime() };
  if (value instanceof URL) return value.href;
  if (typeof value.pipe === 'function' || typeof value.getReader === 'function' || typeof value[Symbol.asyncIterator] === 'function') {
    throw new TypeError(`queue: ${at} is a stream, which cannot be saved; use a Buffer or { url: 'file' }`);
  }
  if (Array.isArray(value)) return value.map((v, i) => pack(v, `${at}[${i}]`));
  return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, pack(v, `${at}.${k}`)]));
}

function unpack(_key: string, value: any): unknown {
  if (value && typeof value === 'object') {
    if (typeof value.$bytes === 'string') return Buffer.from(value.$bytes, 'base64');
    if (typeof value.$date === 'number') return new Date(value.$date);
  }
  return value;
}

export class Outbox {
  private _items: Item[] = [];
  /** chats that must wait, and until when */
  private _waits = new Map<string, number>();
  private _timer: ReturnType<typeof setTimeout> | null = null;
  private _running = false;
  private _sending: Item | null = null;
  private _lastAt = 0;
  /** files being written, so that deleting the session waits for them */
  private _writes = new Set<Promise<unknown>>();

  constructor(private readonly o: OutboxOptions) {
    let names: string[] = [];
    try {
      names = fs.readdirSync(o.dir);
    } catch (err) {
      if (errorCode(err) !== 'ENOENT') o.logger.warn({ dir: o.dir, err: errorMessage(err) }, 'queued messages unreadable, starting without them');
    }
    for (const name of names.sort()) {
      const file = path.join(o.dir, name), m = FILE.exec(name);
      if (!m) {
        // a write cut short: `queue()` never said it was accepted
        if (name.endsWith('.tmp')) fs.rmSync(file, { force: true });
        continue;
      }
      try {
        const { chat, expiresAt } = JSON.parse(fs.readFileSync(file, 'utf8'));
        if (typeof chat !== 'string') throw new Error('it has no chat');
        this._items.push({ id: m[2]!, chat, queuedAt: Number(m[1]), expiresAt: expiresAt ?? Infinity, file, tries: 0, session: 0 });
      } catch (err) {
        o.logger.warn({ file, err: errorMessage(err) }, 'queued message unreadable, skipped');
      }
    }
    this._lastAt = this._items.at(-1)?.queuedAt ?? 0;
  }

  get list(): QueuedMessage[] { return this._items.map(({ id, chat, queuedAt, expiresAt }) => ({ id, chat, queuedAt, expiresAt })); }

  async add(chat: string, { content, options }: OutboxBody, ttlMs: number): Promise<QueuedMessage> {
    if (this._items.length + this._writes.size >= MAX_QUEUED) throw failure('QUEUE_FULL', `There are already ${MAX_QUEUED} messages waiting on this line`);
    const { quoted, ...rest } = options.sendOptions ?? {};
    // file names sort in the order the messages were queued
    const queuedAt = this._lastAt = Math.max(Date.now(), this._lastAt + 1);
    const id = newMessageId();
    const item: Item = { id, chat, queuedAt, expiresAt: queuedAt + ttlMs, file: path.join(this.o.dir, `${String(queuedAt).padStart(14, '0')}-${id}.json`), tries: 0, session: 0 };
    const body = JSON.stringify({
      v: 1, chat, expiresAt: Number.isFinite(item.expiresAt) ? item.expiresAt : null,
      content: pack(content, 'content'),
      options: pack({ ...options, sendOptions: rest }, 'options'),
      ...(quoted ? { quoted: this._packMessage(quoted) } : {})
    });
    const write = (async () => {
      await fsp.mkdir(this.o.dir).catch((err) => {
        if (errorCode(err) === 'ENOENT') throw failure('LINE_OFFLINE', 'The line has no session yet: link it before queueing messages');
        if (errorCode(err) !== 'EEXIST') throw err;
      });
      await _internals.writeAtomic(item.file, body, { durable: true });
    })();
    this._writes.add(write);
    try { await write; } finally { this._writes.delete(write); }
    // two messages queued at once may finish writing in any order
    const next = this._items.findIndex((i) => i.queuedAt > queuedAt);
    this._items.splice(next < 0 ? this._items.length : next, 0, item);
    this.wake();
    return { id, chat, queuedAt, expiresAt: item.expiresAt };
  }

  /** False if it is not waiting any more, or is going out right now. */
  async cancel(id: string): Promise<boolean> {
    const item = this._items.find((i) => i.id === id);
    if (!item || item === this._sending) return false;
    await this._remove(item);
    this.wake();
    return true;
  }

  /** Something changed (the line opened, a message was queued): send what can go. */
  wake(): void { void this._run(); }

  /** Stops sending; what is waiting stays on disk and in memory. */
  pause(): void { if (this._timer) clearTimeout(this._timer); this._timer = null; }

  /** The session is over: gives up everything, before its folder is deleted. */
  async clear(error: Error): Promise<void> {
    this.pause();
    const items = this._items;
    this._items = [];
    this._waits.clear();
    await Promise.allSettled([...this._writes]);
    for (const item of items) this.o.onFailed(this._public(item), error);
  }

  private _public({ id, chat, queuedAt, expiresAt }: Item): QueuedMessage { return { id, chat, queuedAt, expiresAt }; }

  private async _remove(item: Item): Promise<void> {
    this._items = this._items.filter((i) => i !== item);
    if (!this._items.some((i) => i.chat === item.chat)) this._waits.delete(item.chat);
    await fsp.unlink(item.file).catch((err) => {
      if (errorCode(err) !== 'ENOENT') this.o.logger.warn({ file: item.file, err: errorMessage(err) }, 'could not delete a queued message');
    });
  }

  private async _run(): Promise<void> {
    if (this._running) return; // the loop looks at the queue again after every step
    this._running = true;
    try {
      for (;;) {
        this.pause();
        const now = Date.now();
        const old = this._items.find((i) => i.expiresAt <= now);
        if (old) {
          await this._remove(old);
          this.o.onFailed(this._public(old), failure('EXPIRED', 'The message waited too long and was not sent'));
          continue;
        }
        const heads = new Map<string, Item>();
        for (const item of this._items) if (!heads.has(item.chat)) heads.set(item.chat, item);
        const open = this.o.session() > 0;
        const ready = open ? [...heads.values()].find((i) => (this._waits.get(i.chat) ?? 0) <= now) : undefined;
        if (!ready) {
          const next = Math.min(...this._items.map((i) => i.expiresAt), ...(open ? [...heads.keys()].map((chat) => this._waits.get(chat)!) : []));
          if (Number.isFinite(next)) {
            this._timer = setTimeout(() => this.wake(), Math.min(next - now, MAX_TIMER_MS));
            this._timer.unref?.();
          }
          return;
        }
        this._sending = ready;
        try { await this._attempt(ready); } finally { this._sending = null; }
      }
    } finally {
      this._running = false;
    }
  }

  private async _attempt(item: Item): Promise<void> {
    const session = this.o.session();
    let message: WaMessage | undefined;
    try {
      const data = JSON.parse(await fsp.readFile(item.file, 'utf8'), unpack);
      const sendOptions = { ...data.options?.sendOptions, messageId: item.id, ...(data.quoted ? { quoted: this._unpackMessage(data.quoted) } : {}) };
      message = await this.o.send(this._public(item), { content: data.content, options: { ...data.options, sendOptions } });
    } catch (err) {
      return this._failed(item, err as Error & { code?: string }, session);
    }
    if (!this._items.includes(item)) return; // the session ended meanwhile, and it was reported then
    this._waits.delete(item.chat);
    await this._remove(item);
    this.o.onSent(this._public(item), message);
  }

  private async _failed(item: Item, err: Error & { code?: string }, session: number): Promise<void> {
    if (!this._items.includes(item)) return;
    const waitMs = err instanceof SendBlockedError ? err.retryInMs : undefined;
    if (waitMs) { this._waits.set(item.chat, Date.now() + waitMs); return; }
    if (err.code === 'LINE_OFFLINE') {
      // the state may take a moment to say so; when it is back, `wake()`
      if (this.o.session()) this._waits.set(item.chat, Date.now() + 1000);
      return;
    }
    // What does not lift by itself, or is wrong with the message, is final. The
    // rest (a timeout, a drop halfway) is tried again.
    const final = err instanceof SendBlockedError || err instanceof NaturalnessError || err instanceof SyntaxError || ['ENOENT', 'USERNAME_NOT_FOUND', 'USERNAME_KEY'].includes(err.code ?? '');
    item.tries = item.session === session ? item.tries + 1 : 1;
    item.session = session;
    if (!final && item.tries < MAX_TRIES) { this._waits.set(item.chat, Date.now() + (this.o.retryMs ?? 5000) * item.tries); return; }
    await this._remove(item);
    this.o.onFailed(this._public(item), err);
  }

  /** A quoted message, whose protobuf objects plain JSON would spoil. */
  private _packMessage(msg: WaMessage): unknown {
    const { codec } = this.o;
    const { key, message, pushName, messageTimestamp } = msg;
    return { key: pack({ ...key }, 'quoted.key'), pushName, messageTimestamp: Number(messageTimestamp ?? 0), ...(codec && message ? { proto: codec.encode(message) } : { message: pack(message ?? null, 'quoted.message') }) };
  }

  private _unpackMessage({ proto, ...rest }: any): WaMessage {
    return { ...rest, ...(proto !== undefined && this.o.codec ? { message: this.o.codec.decode(proto) } : {}) };
  }
}
