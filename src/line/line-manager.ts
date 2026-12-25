/**
 * Many lines in one process.
 *
 * - One session folder per line under `authRoot`.
 * - Shared services (version store, connection log, journal, send guard).
 * - Staggered boot: lines reconnect one by one with a random gap instead of
 *   all at once (dozens of simultaneous handshakes from one IP look like a bot
 *   farm and overload the proxy).
 * - Orderly shutdown.
 *
 * Every line event is re-emitted on the manager with the line first:
 *   manager.on('message', (line, msg, ctx) => …)
 */
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import { Line, defaultTransport, reportHandlerFailure, type LineEvents, type LineInfo, type LineOptions } from './line';
import { MiddlewareChain, type Middleware } from './middleware';
import type { MessageMatcher } from './automation';
import { hasSession, isSession } from '../auth/file-auth-state';
import type { SessionStore } from '../auth/session-store';
import { VersionStore } from '../core/version';
import type { ConnectionLog } from '../telemetry/conn-log';
import type { InboundJournal } from '../journal/inbound-journal';
import type { SendGuard } from '../send/send-guard';
import type { NaturalnessChecker } from '../send/naturalness';
import type { Transport } from '../transport/transport';
import { errorMessage, type Logger } from '../util/logger';
import type { TraceBus } from '../trace/bus';

const FORWARDED = ['state', 'qr', 'passkey', 'passkeyCode', 'open', 'close', 'message', 'messages', 'reaction', 'messageEdited', 'messageDeleted', 'pollVote', 'eventAnswer', 'groupMembers', 'statusPosted', 'statusDeleted', 'rejected', 'held', 'logged_out', 'banned', 'warn', 'ack', 'receipt', 'call', 'blocklist', 'restricted', 'incomingCall', 'queuedSent', 'queuedFailed'] as const;
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/** Line events, with the line prepended. */
export type LineManagerEvents = { [K in keyof LineEvents]: [line: Line, ...args: LineEvents[K]] };

export type LineOverrides = Partial<Omit<LineOptions, 'id' | 'transport' | 'authDir' | 'store'>>;

export interface LineManagerOptions {
  /** defaults to wacable's own engine */
  transport?: Transport;
  /** folder holding one session folder per line. Required without a `store` */
  authRoot?: string | null;
  /** keeps the sessions somewhere else than in folders, with everything the lines save: `sqliteStore('bots.db')`, or your own */
  store?: SessionStore | null;
  /** defaults to a VersionStore, persisted in authRoot */
  versionStore?: VersionStore | null;
  connLog?: ConnectionLog | null;
  journal?: InboundJournal | null;
  sendGuard?: SendGuard | null;
  naturalness?: NaturalnessChecker | null;
  /** shared trace bus: every line's protocol traffic on one timeline */
  trace?: TraceBus | null;
  logger?: Logger;
  /** extra options for every Line */
  lineDefaults?: LineOverrides;
}

export class LineManager extends EventEmitter<LineManagerEvents> {
  transport: Transport;
  authRoot: string | null;
  store: SessionStore | null;
  versionStore: VersionStore | null;
  connLog: ConnectionLog | null;
  journal: InboundJournal | null;
  sendGuard: SendGuard | null;
  naturalness: NaturalnessChecker | null;
  trace: TraceBus | null;
  logger: Logger | undefined;
  lineDefaults: LineOverrides;
  lines = new Map<string, Line>();
  private _chain: MiddlewareChain | null = null;

  constructor({ transport, authRoot = null, store = null, versionStore, connLog = null, journal = null, sendGuard = null, naturalness = null, trace = null, logger, lineDefaults = {} }: LineManagerOptions) {
    super({ captureRejections: true });
    if (!authRoot && !store) throw new TypeError('LineManager: authRoot or store is required');
    this.transport = transport ?? defaultTransport();
    this.authRoot = store ? null : authRoot;
    this.store = store;
    this.versionStore = versionStore !== undefined ? versionStore
      : this.transport.simulated ? null
      : new VersionStore({ file: this.authRoot && path.join(this.authRoot, '.wa-version.json'), bundled: this.transport.bundledVersion });
    this.connLog = connLog;
    this.journal = journal;
    if (journal && !journal.onAdopt) {
      // entries taken over from a dead process are replayed on lines already open
      journal.onAdopt = (lineIds) => { for (const id of lineIds) this.lines.get(id)?.replayJournal(); };
    }
    this.sendGuard = sendGuard;
    this.naturalness = naturalness;
    this.trace = trace;
    this.logger = logger;
    this.lineDefaults = lineDefaults;
  }

  /** An async listener rejected: report it instead of taking every line down. */
  override [EventEmitter.captureRejectionSymbol](error: Error, name: unknown, ...args: any[]): void {
    const event = String(name);
    const line = args[0] as Line;
    this.logger?.error({ err: error, lineId: line?.id, event }, 'an event listener failed');
    reportHandlerFailure(this, error, event, (w) => this.emit('warn', line, w));
  }

  /**
   * Adds a middleware for the incoming messages of every line. They run in the
   * order they were added; each decides whether the next one runs. With a
   * matcher, only for the messages that match it (text contains / RegExp /
   * predicate).
   *
   *   manager.use(async (ctx, next) => { if (ctx.isPrivate) await next(); });
   *   manager.use(/^ping$/i, (ctx) => ctx.reply('pong'));
   */
  use(middleware: Middleware): this;
  use(matcher: MessageMatcher, middleware: Middleware): this;
  use(first: Middleware | MessageMatcher, middleware?: Middleware): this {
    const chain = this._chain ?? new MiddlewareChain();
    chain.add(first, middleware);
    if (!this._chain) {
      this._chain = chain;
      // a rejection becomes a HANDLER_FAILED warning, as with any listener
      this.on('message', (line, msg, ctx) => chain.handle(line, msg, ctx));
    }
    return this;
  }

  /** The lines with a saved session, wherever it is. */
  async sessions(): Promise<string[]> {
    const { store } = this;
    if (!store) return this.savedSessions();
    const ids = await store.lines();
    const saved = await Promise.all(ids.map(async (id) => (await store.get(id, ['creds.json']))[0]));
    return ids.filter((_, i) => isSession(saved[i])).sort();
  }

  /** Line ids with a saved session in authRoot. With a `store`, use `sessions()`. */
  savedSessions(): string[] {
    const root = this.authRoot;
    if (!root) throw new TypeError('savedSessions() looks in authRoot: with a store, use `await manager.sessions()`');
    try {
      return fs.readdirSync(root, { withFileTypes: true })
        .filter((d) => d.isDirectory() && hasSession(path.join(root, d.name)))
        .map((d) => d.name);
    } catch {
      return [];
    }
  }

  /** Creates (or returns) a line. Does not connect it. */
  add(id: string, opts: LineOverrides = {}): Line {
    const existing = this.lines.get(id);
    if (existing) return existing;
    const line = new Line({
      transport: this.transport,
      ...(this.store ? { store: this.store } : { authDir: path.join(this.authRoot!, String(id)) }),
      versionStore: this.versionStore,
      connLog: this.connLog,
      journal: this.journal,
      sendGuard: this.sendGuard,
      naturalness: this.naturalness,
      trace: this.trace,
      ...(this.logger ? { logger: this.logger } : {}),
      ...this.lineDefaults,
      ...opts,
      id
    });
    for (const ev of FORWARDED) {
      (line as EventEmitter).on(ev, (...args: unknown[]) => {
        const warning = args[0] as { code?: string; error?: Error } | undefined;
        // a listener set on the line failed and nobody hears the manager's warnings either
        if (ev === 'warn' && warning?.code === 'HANDLER_FAILED' && line.listenerCount('warn') === 1 && this.listenerCount('warn') === 0) {
          process.nextTick(() => { throw warning.error; });
          return;
        }
        // without an answer the link just hangs: say why
        if (ev === 'passkey' && line.listenerCount(ev) === 1 && this.listenerCount(ev) === 0) line.emit('warn', { code: 'PASSKEY_NEEDED' });
        (this as EventEmitter).emit(ev, line, ...args);
      });
    }
    this.lines.set(id, line);
    return line;
  }

  get(id: string): Line | undefined { return this.lines.get(id); }

  /** Stops a line and forgets it (the session stays on disk). */
  async remove(id: string): Promise<void> {
    const line = this.lines.get(id);
    if (!line) return;
    await line.stop();
    line.removeAllListeners();
    this.lines.delete(id);
  }

  /**
   * Starts every known line (and every saved session), one by one.
   * @param opts.gapMs base pause between lines (plus up to 100% jitter)
   * @param opts.optionsFor per-line options for saved sessions (phone, proxy…)
   */
  async startAll({ gapMs = 2500, optionsFor = () => ({}) }: { gapMs?: number; optionsFor?: (id: string) => LineOverrides } = {}): Promise<void> {
    if (this.journal && !this.journal.started) this.journal.start();
    if (this.connLog && !this.connLog.enabled) this.connLog.start();
    for (const id of await this.sessions()) this.add(id, optionsFor(id));
    let first = true;
    for (const line of this.lines.values()) {
      if (!first) await sleep(gapMs + Math.floor(Math.random() * gapMs));
      first = false;
      await line.start().catch((err) => this.emit('warn', line, { code: 'START_FAILED', error: errorMessage(err) }));
    }
  }

  /** Disconnects every line without touching sessions. */
  async stopAll(): Promise<void> {
    await Promise.all([...this.lines.values()].map((l) => l.stop()));
    if (this.connLog) this.connLog.stop();
    if (this.journal) this.journal.close();
  }

  info(): LineInfo[] { return [...this.lines.values()].map((l) => l.info()); }
}
