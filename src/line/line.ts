/**
 * One WhatsApp line (one linked device) with a proper lifecycle.
 *
 * States: idle -> connecting -> open -> (reconnecting | held | logged_out | banned) ... stopped
 *
 * Events:
 *   'state'      (state, prev)
 *   'qr'         (qr)
 *   'open'       ({ me, linkedNow })
 *   'close'      ({ reason, info, retryInMs })
 *   'message'    (msg, { done(part?), replay, offline })   incoming message (journaled if a journal is set)
 *   'messages'   (upsert)                          raw upsert from the transport
 *   'statusPosted'  (StatusUpdate)                 a contact posted a status
 *   'statusDeleted' ({ id, from })                 a contact deleted one
 *   'rejected'   ({ id, code })                    the server rejected an outgoing message
 *   'held'       ({ reason, until })               not reconnecting for a while
 *   'logged_out' ({ cause, verified })
 *   'banned'     (info)
 *   'restricted' ({ active, until?, reason? })     WhatsApp restricted the account, or said it is not
 *   'warn'       ({ code, ...details })            keepalive failures, deaf socket, offline drain
 *   'call'       (CallEvent)                       call offers and state changes, as the server reports them
 *   'incomingCall' (VoiceCall)                     an incoming 1:1 voice call you can answer()
 */
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';

import { CloseReason, classifyClose, describeClose, logoutCause, logoutVerdict, tempBanHoldMs, isProxyFailure, type CloseInfo, type LogoutCause, type LogoutVerdict } from '../core/close';
import { reconnectDelay, ConflictTracker, StableTimer } from '../core/backoff';
import { startKeepAlive, HARD_TIMEOUT_MS, type KeepAlive } from '../core/keepalive';
import { startAckWatch, allowDeafReconnect, type AckWatch } from '../core/ack-watch';
import { startOfflineDrain, type OfflineDrain } from '../core/offline-drain';
import { TtlCache } from '../core/ttl-cache';
import type { VersionStore } from '../core/version';
import { useFileAuthState, type FileAuthState } from '../auth/file-auth-state';
import { identityForPhone } from '../identity/fingerprint';
import { createProxyAgent, proxyLabel } from '../net/proxy-agent';
import { MessageStore } from '../store/message-store';
import { NaturalnessError, type NaturalnessChecker } from '../send/naturalness';
import { SendBlockedError, type GuardedAction, type SendGuard, type SendCheckContext } from '../send/send-guard';
import { GuardStore, GUARD_FILE } from '../send/guard-store';
import type { InboundJournal } from '../journal/inbound-journal';
import type { ConnectionLog } from '../telemetry/conn-log';
import { assertTransport, timestampMs, toJid, type BlocklistUpdate, type CallEvent, type Connection, type CreatedGroup, type MessageKey, type MessagesUpsert, type Receipt, type RestrictionUpdate, type StatusStyle, type Transport, type WaMessage } from '../transport/transport';
import { AckTracker, Chat, matches, waitFor, type MessageMatcher, type WaitOptions } from './automation';
import { STATUS_JID, STATUS_TTL_MS, StatusStore, toStatus, toStatusDeleted, type StatusDeleted, type StatusUpdate } from './statuses';
import { noopLogger, type Logger } from '../util/logger';
import type { TraceBus } from '../trace/bus';
import { createNativeTransport } from '../transport/native';
import { CallController, type VoiceCall } from '../voip/calls';
import { createMlowCodec, type AudioCodec } from '../voip/codec';

const META_FILE = 'wacable.json';

let sharedTransport: Transport | null = null;
/** One engine transport per process, created on first use. */
export function defaultTransport(): Transport {
  if (!sharedTransport) sharedTransport = createNativeTransport();
  return sharedTransport;
}
const MEDIA_KINDS = ['image', 'video', 'audio', 'sticker', 'document'] as const;

export type ContentKind = typeof MEDIA_KINDS[number] | 'text';
export type LineState = 'idle' | 'connecting' | 'open' | 'reconnecting' | 'held' | 'logged_out' | 'banned' | 'stopped';

export function kindOf(content: unknown): ContentKind {
  if (!content || typeof content !== 'object') return 'text';
  const c = content as Record<string, unknown>;
  return MEDIA_KINDS.find((k) => c[k]) || 'text';
}

const sleep = (ms: number) => new Promise<void>((r) => { const t = setTimeout(r, ms); if (t.unref) t.unref(); });

export interface LineOptions {
  /** unique line id (also the session folder name) */
  id: string;
  /** defaults to wacable's own engine */
  transport?: Transport;
  /** session folder */
  authDir: string;
  /** phone number, used for a coherent identity */
  phone?: string | null;
  /** socks5:// or http(s):// URL */
  proxy?: string | null;
  logger?: Logger;
  versionStore?: VersionStore | null;
  connLog?: ConnectionLog | null;
  journal?: InboundJournal | null;
  sendGuard?: SendGuard | null;
  /**
   * Keep this line's send limits (daily cap, unanswered counters, restriction)
   * in `<authDir>/send-guard.json` across restarts. Default true.
   */
  persistSendGuard?: boolean;
  naturalness?: NaturalnessChecker | null;
  /** records every protocol node and derived spans (see TraceBus) */
  trace?: TraceBus | null;
  /** delete the session after a CONFIRMED logout (default true) */
  clearAuthOnLogout?: boolean;
  /**
   * Messages sent while the line was disconnected reach `message` when it is
   * back, with `offline: true` in the context, unless they are older than this
   * (default 24 h; 0 for none, Infinity for all). The skipped ones are counted
   * in an `OFFLINE_SKIPPED` warning.
   */
  offlineMaxAgeMs?: number;
  /** journal entries younger than this are left to the live flow (default 30 s) */
  replayMinAgeMs?: number;
  /**
   * Declines incoming calls automatically: `true` for every call, or a
   * function that decides per call (return true to decline). Default: never.
   */
  rejectCalls?: boolean | ((call: CallEvent) => boolean | Promise<boolean>);
  /** voice calls (`line.call()`, `incomingCall`) */
  calls?: CallOptions;
}

export interface CallOptions {
  /** a fresh codec per call (default: MLow, WhatsApp's own codec, built in) */
  codec?: () => AudioCodec | Promise<AudioCodec>;
  /** offered / accepted audio rates (defaults suit MLow; for an Opus codec use ['8000']) */
  audioRates?: string[];
  /** stop ringing an unanswered call after this long (default 60 s) */
  ringTimeoutMs?: number;
}

export interface SendOptions {
  /** skip naturalness warnings ("send anyway") */
  force?: boolean;
  /** show typing/recording before sending (default true) */
  typing?: boolean;
  /**
   * When SendGuard blocks with a `retryInMs` (warm-up, rate, pacing), wait for
   * it and try again instead of throwing, for up to this many ms in total.
   * `true` waits as long as it takes. Default: throw at once.
   */
  wait?: number | boolean;
  /** extra SendGuard context (solo, dailyBonus, lastDirection…) */
  guard?: Partial<SendCheckContext>;
  /** passed to the transport as is */
  sendOptions?: Record<string, any>;
}

export interface PostStatusOptions extends StatusStyle {
  /**
   * Who can see it: phone numbers or JIDs. WhatsApp encrypts a status for each
   * person, so the list is needed. Those who do not have this number among
   * their contacts will not see it.
   */
  to: string[];
  /** wait out SendGuard's temporary blocks, as in `send()` */
  wait?: number | boolean;
}

export interface CreateGroupOptions {
  description?: string;
  /** wait out SendGuard's temporary blocks, as in `send()` */
  wait?: number | boolean;
}

export interface MessageContext {
  /** it comes from the journal: an earlier attempt did not finish */
  replay: boolean;
  /** it was sent while the line was disconnected; `msg.messageTimestamp` says when */
  offline: boolean;
  /** finished with it: it leaves the journal */
  done: (part?: string) => void;
}

export interface LineInfo {
  id: string;
  state: LineState;
  me: { id: string; name?: string } | null;
  phone: string | null;
  connectedAt: number | null;
  linkedAt: number | null;
  attempts: number;
  proxy: string;
  restrictedUntil: number;
}

export interface LineEvents {
  state: [state: LineState, prev: LineState];
  qr: [qr: string];
  open: [info: { me: LineInfo['me']; linkedNow: boolean }];
  close: [info: { reason: CloseReason; info: CloseInfo; retryInMs: number | null }];
  message: [msg: WaMessage, ctx: MessageContext];
  messages: [upsert: MessagesUpsert];
  /** a contact posted a status (they do not arrive as `message`) */
  statusPosted: [status: StatusUpdate];
  /** a contact deleted a status before it expired */
  statusDeleted: [info: StatusDeleted];
  rejected: [info: { id: string; code: string }];
  held: [info: { reason: CloseReason; until: number }];
  logged_out: [info: { cause: LogoutCause; verified: boolean }];
  banned: [info: CloseInfo];
  warn: [info: { code: string; [k: string]: unknown }];
  /** server ack of a message this line sent (error = rejected) */
  ack: [info: { id: string; error?: string }];
  /** delivered / read / played receipt of a message this line sent */
  receipt: [receipt: Receipt];
  /** incoming call offer, or a state change of a call (accept, reject, timeout, terminate…) */
  call: [call: CallEvent & { rejected?: boolean }];
  /** someone was blocked or unblocked (here or on another device) */
  blocklist: [update: BlocklistUpdate];
  /** WhatsApp restricted the account (no new chats), changed or lifted it, or answered after a 463 that it is not restricted */
  restricted: [update: RestrictionUpdate];
  /** an incoming 1:1 voice call: `answer()`, `reject()`, listen for `audio` (only emitted while someone listens) */
  incomingCall: [call: VoiceCall];
}

type LineError = Error & { code?: string };
type OptionalMethod = 'updateBlock' | 'fetchBlocklist' | 'rejectCall' | 'downloadMedia' | 'postStatus' | 'deleteStatus' | 'createGroup' | 'setGroupDescription' | 'groupInviteCode';

/** WhatsApp's limit for a group name. */
const MAX_SUBJECT = 100;
/** How many handled messages are remembered, not to hand one over twice. */
const MAX_SEEN = 5000;
const STATUS_CONTENT = ['text', 'image', 'video', 'audio'] as const;

/**
 * Turns a rejected listener into a `HANDLER_FAILED` warning. With nobody
 * listening to `warn` it stays an uncaught error: failures are never silent.
 */
export function reportHandlerFailure(emitter: EventEmitter<any>, error: Error, event: string, warn: (w: { code: string; event: string; error: Error }) => void): void {
  if (event === 'warn' || emitter.listenerCount('warn') === 0) process.nextTick(() => { throw error; });
  else warn({ code: 'HANDLER_FAILED', event, error });
}

export class Line extends EventEmitter<LineEvents> {
  id: string;
  transport: Transport;
  authDir: string;
  phone: string | null;
  proxy: string | null;
  logger: Logger;
  versionStore: VersionStore | null;
  connLog: ConnectionLog | null;
  journal: InboundJournal | null;
  sendGuard: SendGuard | null;
  naturalness: NaturalnessChecker | null;
  trace: TraceBus | null;
  clearAuthOnLogout: boolean;
  replayMinAgeMs: number;
  offlineMaxAgeMs: number;
  rejectCalls: LineOptions['rejectCalls'];
  callOptions: CallOptions;
  private _calls: CallController | null = null;
  private _callDecisions = new Map<string, Promise<boolean>>();
  state: LineState = 'idle';
  /** delivery progress of what this line sent (bounded) */
  readonly acks = new AckTracker();
  me: LineInfo['me'] = null;
  connectedAt = 0;
  closedAt = 0;
  attempts = 0;
  messageStore = new MessageStore();
  retryCache = new TtlCache();

  private _health: { _logoutSuspectAt?: number; _deafAt?: number | null } = {};
  private _conflicts = new ConflictTracker();
  private _stable: StableTimer;
  private _conn: Connection | null = null;
  private _auth: FileAuthState | null = null;
  private _gen = 0;
  private _timer: ReturnType<typeof setTimeout> | null = null;
  private _pairing = false;
  private _manualLogout = false;
  private _meta: { linkedAt?: number; phone?: string | null };
  private _keepalive: KeepAlive | null = null;
  private _ack: AckWatch | null = null;
  private _drain: OfflineDrain | null = null;
  private _ownIds = new Set<string>();
  private _guardStore: GuardStore | null = null;
  private _restriction: RestrictionUpdate | null = null;
  private _statuses = new StatusStore();
  /** messages already handed over: a drop before our receipt got out makes WhatsApp deliver them again */
  private _seen = new Set<string>();
  private _skipped = { count: 0, oldestAt: 0, timer: null as NodeJS.Timeout | null };
  /** who can see each status this line posted: deleting it needs the same list */
  private _audiences = new Map<string, { to: string[]; at: number }>();

  constructor({
    id, transport, authDir, phone = null, proxy = null, logger = noopLogger,
    versionStore = null, connLog = null, journal = null, sendGuard = null, persistSendGuard = true, naturalness = null, trace = null,
    clearAuthOnLogout = true, replayMinAgeMs = 30000, offlineMaxAgeMs = 24 * 60 * 60 * 1000, rejectCalls = false, calls = {}
  }: LineOptions) {
    super({ captureRejections: true });
    if (!id) throw new TypeError('Line: id is required');
    if (!authDir) throw new TypeError('Line: authDir is required');
    this.id = String(id);
    this.transport = assertTransport(transport ?? defaultTransport());
    this.authDir = authDir;
    this.phone = phone;
    this.proxy = proxy;
    this.logger = logger;
    this.versionStore = versionStore;
    this.connLog = connLog;
    this.journal = journal;
    this.sendGuard = sendGuard;
    this.naturalness = naturalness;
    this.trace = trace;
    this.clearAuthOnLogout = clearAuthOnLogout;
    this.replayMinAgeMs = replayMinAgeMs;
    this.offlineMaxAgeMs = offlineMaxAgeMs;
    this.rejectCalls = rejectCalls;
    this.callOptions = calls;
    this._stable = new StableTimer({ onStable: () => { this.attempts = 0; } });
    this._meta = this._readMeta();
    if (sendGuard && persistSendGuard) {
      this._guardStore = new GuardStore({ file: path.join(authDir, GUARD_FILE), lineId: this.id, guard: sendGuard, logger });
      this._guardStore.load();
    }
  }

  /** An async listener rejected: report it instead of taking the process (and every other line) down. */
  override [EventEmitter.captureRejectionSymbol](error: Error, name: unknown, ..._args: any[]): void {
    const event = String(name);
    this.logger.error({ err: error, lineId: this.id, event }, 'an event listener failed');
    reportHandlerFailure(this, error, event, (w) => this.emit('warn', w));
  }

  // ---- metadata kept next to the session (linkedAt, phone) ----
  private _readMeta(): { linkedAt?: number; phone?: string | null } {
    try { return JSON.parse(fs.readFileSync(path.join(this.authDir, META_FILE), 'utf8')) || {}; } catch { return {}; }
  }

  private _writeMeta(patch: { linkedAt?: number; phone?: string | null }): void {
    this._meta = { ...this._meta, ...patch };
    try {
      fs.mkdirSync(this.authDir, { recursive: true });
      fs.writeFileSync(path.join(this.authDir, META_FILE), JSON.stringify(this._meta, null, 2));
    } catch { /* best effort */ }
  }

  get linkedAt(): number { return this._meta.linkedAt || 0; }

  private _setState(next: LineState): void {
    if (next === this.state) return;
    const prev = this.state;
    this.state = next;
    if (this.trace) this.trace.line(this.id, 'state', { state: next, prev });
    this.emit('state', next, prev);
  }

  private _clearTimer(): void { if (this._timer) clearTimeout(this._timer); this._timer = null; }

  private _schedule(ms: number, state: LineState = 'reconnecting'): void {
    this._clearTimer();
    this._setState(state);
    // Not unref'd: between sockets this timer is all that keeps the process
    // alive (after pairing, the server always closes with 515). stop() clears it.
    this._timer = setTimeout(() => { this._timer = null; void this._connect(); }, ms);
  }

  /**
   * Connects (or reconnects). Resolves once the connection attempt started.
   * Resumes a stopped line; a banned line stays banned.
   */
  async start(): Promise<void> {
    if (this.state === 'connecting' || this.state === 'open' || this.state === 'banned') return;
    this._manualLogout = false;
    // _connect() refuses to run while 'stopped' (so a late timer cannot revive
    // a stopped line): an explicit start() is what lifts that.
    if (this.state === 'stopped') this._setState('idle');
    await this._connect();
  }

  private async _connect(): Promise<void> {
    if (this.state === 'stopped' || this.state === 'banned') return;
    this._clearTimer();
    this._setState('connecting');
    const gen = ++this._gen;
    try {
      const auth = await useFileAuthState(this.authDir, {
        createCreds: this.transport.createCreds,
        reviveKey: this.transport.reviveKey,
        logger: this.logger
      });
      if (gen !== this._gen) return;
      this._auth = auth;
      if (auth.credsSource === 'fresh_after_corrupt') this.emit('warn', { code: 'CREDS_CORRUPT' });
      const version = this.versionStore ? await this.versionStore.get() : undefined;
      if (gen !== this._gen) return;
      const conn = await this.transport.connect({
        lineId: this.id,
        auth: auth.state,
        identity: identityForPhone(this.phone || this._meta.phone || this.id),
        agent: createProxyAgent(this.proxy),
        version: version || undefined,
        getMessage: this.messageStore.getMessage,
        retryCache: this.retryCache as TtlCache,
        hardTimeoutMs: HARD_TIMEOUT_MS,
        logger: this.logger,
        ...(this.trace ? { trace: this.trace.hookFor(this.id) } : {})
      });
      if (gen !== this._gen) { conn.end(); return; }
      this._conn = conn;
      this._wire(conn, gen);
    } catch (err) {
      if (gen !== this._gen) return;
      this.logger.error({ err, lineId: this.id }, 'connect failed');
      void this._onClose(null, err, gen);
    }
  }

  private _wire(conn: Connection, gen: number): void {
    const live = <A extends unknown[]>(fn: (...args: A) => void) => (...args: A) => { if (gen === this._gen) fn(...args); };
    conn.on('creds', live(() => { this._auth?.saveCreds().catch((err) => this.logger.warn({ err, lineId: this.id }, 'could not save creds')); }));
    conn.on('qr', live((qr: string) => { this._pairing = true; this.emit('qr', qr); }));
    conn.on('open', live((info?: { me?: LineInfo['me'] }) => this._onOpen(conn, info)));
    conn.on('close', live((err: unknown) => { void this._onClose(conn, err, gen); }));
    conn.on('messages', live((up: MessagesUpsert) => this._onMessages(up)));
    conn.on('statuses', live((messages: WaMessage[]) => {
      for (const msg of messages) {
        const status = msg?.key && !msg.key.fromMe ? toStatus(msg) : null;
        if (status) this._statuses.add(status);
      }
    }));
    conn.on('ack', live(({ id, error }: { id: string; error?: string }) => {
      if (this._ack) this._ack.acked(id);
      if (id) this.acks.note(id, error ? null : 'server_ack', error);
      if (error) {
        if (this.sendGuard) this.sendGuard.noteServerRejection(this.id, error);
        this._guardStore?.touch();
        this.emit('rejected', { id, code: error });
      }
      this.emit('ack', error ? { id, error } : { id });
    }));
    conn.on('receipt', live((receipt: Receipt) => {
      if (!receipt || !receipt.id) return;
      this.acks.note(receipt.id, receipt.status);
      this.emit('receipt', receipt);
    }));
    conn.on('call', live((call: CallEvent) => { void this._onCall(call); }));
    this._wireCalls(conn);
    conn.on('blocklist', live((update: BlocklistUpdate) => {
      if (update && Array.isArray(update.jids) && update.jids.length) this.emit('blocklist', update);
    }));
    conn.on('restriction', live((update: RestrictionUpdate) => this._onRestriction(update)));
    conn.on('offline:preview', live(() => this._drain && this._drain.preview()));
    conn.on('offline:activity', live(() => this._drain && this._drain.activity()));
    conn.on('offline:complete', live(() => this._drain && this._drain.complete()));
  }

  private _onOpen(conn: Connection, { me }: { me?: LineInfo['me'] } = {}): void {
    const now = Date.now();
    const downMs = this.closedAt ? now - this.closedAt : null;
    const linkedNow = this._pairing;
    this._pairing = false;
    this.me = me || null;
    this.connectedAt = now;
    this._health._logoutSuspectAt = 0;
    if (linkedNow) this._writeMeta({ linkedAt: now, phone: this.phone || (me && me.id ? String(me.id).split(/[:@]/)[0] : null) });
    this._setState('open');
    this._stable.arm();

    this._keepalive = startKeepAlive({
      ping: (ms) => conn.ping(ms),
      status: () => conn.status(),
      onFail: (i) => this.emit('warn', { code: 'KEEPALIVE_FAIL', ...i }),
      onRestore: (i) => this.emit('warn', { code: 'KEEPALIVE_RESTORED', ...i })
    });
    this._ack = startAckWatch({
      isOpen: () => conn.status() === 'open',
      onDeaf: (i) => {
        this.emit('warn', { code: 'DEAF_SOCKET', ...i });
        if (allowDeafReconnect(this._health)) conn.end(new Error('deaf socket'));
      }
    });
    this._drain = startOfflineDrain({
      requestBatch: () => conn.requestOfflineBatch(),
      onRequest: (i) => this.emit('warn', { code: 'OFFLINE_BATCH_REQUESTED', ...i }),
      onFail: (i) => this.emit('warn', { code: 'OFFLINE_BATCH_FAILED', ...i })
    });

    if (this.connLog) this.connLog.record({ t: 'open', lineId: this.id, downMs, proxy: proxyLabel(this.proxy) });
    this.emit('open', { me: this.me, linkedNow });
    this._replayJournal();
  }

  private _teardown(): void {
    this._stable.disarm();
    if (this._calls) this._calls.dispose();
    this._calls = null;
    if (this._keepalive) this._keepalive.stop();
    if (this._ack) this._ack.stop();
    if (this._drain) this._drain.stop();
    this._keepalive = null;
    this._ack = null;
    this._drain = null;
  }

  private async _onClose(conn: Connection | null, err: unknown, gen: number): Promise<void> {
    if (gen !== this._gen && conn) return;
    this._teardown();
    this._conn = null;
    const wasOpen = this.state === 'open';
    const upMs = wasOpen && this.connectedAt ? Date.now() - this.connectedAt : null;
    this.connectedAt = 0;
    this.closedAt = Date.now();
    const info = describeClose(err);
    const reason = classifyClose(info);
    if (this.connLog) {
      this.connLog.record({
        t: 'close', lineId: this.id, code: info.statusCode, reason: info.conflictType || info.failureReason || info.message,
        kind: reason, upMs, established: wasOpen, proxy: proxyLabel(this.proxy),
        proxyFault: isProxyFailure({ reason: info.message, statusCode: info.statusCode, pairing: this._pairing, hasProxy: !!this.proxy, established: wasOpen, source: info.source })
      });
    }
    if (this.state === 'stopped') return;

    let retryInMs: number | null = null;
    switch (reason) {
      case CloseReason.BANNED:
        this._setState('banned');
        this.emit('banned', info);
        break;
      case CloseReason.TEMP_BANNED:
        retryInMs = tempBanHoldMs(info.expireSec);
        this.emit('held', { reason, until: Date.now() + retryInMs });
        this._schedule(retryInMs, 'held');
        break;
      case CloseReason.LOGGED_OUT:
      case CloseReason.MULTIDEVICE_MISMATCH: {
        const verdict: LogoutVerdict = reason === CloseReason.MULTIDEVICE_MISMATCH
          ? { action: 'confirm', verified: false }
          : logoutVerdict(this._health, { manual: this._manualLogout });
        if (verdict.action === 'verify') {
          retryInMs = verdict.delayMs;
          this._schedule(retryInMs);
          break;
        }
        this._setState('logged_out');
        if (this.clearAuthOnLogout && this._auth) {
          await this._guardStore?.discard();
          await this._auth.clear().catch(() => {});
        }
        this._meta = {};
        this.emit('logged_out', { cause: logoutCause(info), verified: verdict.verified });
        break;
      }
      case CloseReason.REPLACED: {
        const c = this._conflicts.note();
        retryInMs = c.hold ? c.holdMs : reconnectDelay(this.attempts++);
        if (c.hold) this.emit('held', { reason, until: Date.now() + retryInMs });
        this._schedule(retryInMs, c.hold ? 'held' : 'reconnecting');
        break;
      }
      case CloseReason.RESTART_REQUIRED:
        retryInMs = 500;
        this._schedule(retryInMs);
        break;
      case CloseReason.BAD_VERSION:
        if (this.versionStore) this.versionStore.invalidate();
        retryInMs = reconnectDelay(this.attempts++);
        this._schedule(retryInMs);
        break;
      default:
        retryInMs = reconnectDelay(this.attempts++);
        this._schedule(retryInMs);
    }
    this.emit('close', { reason, info, retryInMs });
  }

  private _onRestriction(update: RestrictionUpdate): void {
    if (!update) return;
    if (this.sendGuard) {
      this.sendGuard.setRestriction(this.id, update);
      this._guardStore?.touch();
      void this._guardStore?.flush(); // worth not losing in a crash
    }
    const prev = this._restriction;
    this._restriction = update;
    if (prev && prev.active === update.active && prev.until === update.until && prev.reason === update.reason) return;
    this.emit('restricted', update);
  }

  private _onMessages(up: MessagesUpsert): void {
    this.emit('messages', up);
    const live = up && up.type === 'notify';
    for (const msg of (up && up.messages) || []) {
      if (!msg || !msg.key) continue;
      if (msg.key.remoteJid === STATUS_JID) { this._onStatus(msg); continue; }
      this.messageStore.put(msg);
      const chat = msg.key.remoteJid || '';
      if (msg.key.fromMe) {
        // Sent from the phone or another client: counts for the line's caps too.
        if (live && this.sendGuard && !this._ownIds.has(msg.key.id || '')) {
          this.sendGuard.recordSend({ lineId: this.id, chat, kind: kindOf(msg.message), external: true });
          this._guardStore?.touch();
        }
        continue;
      }
      const offline = !live && !!msg.offline && !!msg.message;
      if (!live && !offline) continue;
      if (msg.message && !this._firstTime(msg)) continue;
      const sentAt = timestampMs(msg.messageTimestamp) || Date.now();
      if (this.sendGuard) this.sendGuard.recordIncoming(this.id, chat, offline ? sentAt : Date.now());
      this._guardStore?.touch();
      if (this.naturalness) this.naturalness.recordIncoming(this.id, chat);
      if (offline && Date.now() - sentAt >= this.offlineMaxAgeMs) { this._noteSkipped(sentAt); continue; }
      if (this.journal) this.journal.add(this.id, msg);
      this.emit('message', msg, { replay: false, offline, done: (part) => this.journal && this.journal.done(this.id, msg.key.id, part) });
    }
  }

  private _firstTime(msg: WaMessage): boolean {
    if (!msg.key.id) return true;
    const k = `${msg.key.remoteJid}|${msg.key.participant || ''}|${msg.key.id}`;
    if (this._seen.has(k)) return false;
    if (this._seen.size >= MAX_SEEN) this._seen.delete(this._seen.values().next().value as string);
    this._seen.add(k);
    return true;
  }

  /** They arrive one by one: a single warning when they stop coming. */
  private _noteSkipped(sentAt: number): void {
    const s = this._skipped;
    s.count++;
    s.oldestAt = s.oldestAt ? Math.min(s.oldestAt, sentAt) : sentAt;
    if (s.timer) clearTimeout(s.timer);
    s.timer = setTimeout(() => {
      const { count, oldestAt } = s;
      this._skipped = { count: 0, oldestAt: 0, timer: null };
      this.emit('warn', { code: 'OFFLINE_SKIPPED', count, oldestAt });
    }, 1000);
    s.timer.unref?.();
  }

  /** Statuses are not messages to the bot: answering them as such would post to everybody. */
  private _onStatus(msg: WaMessage): void {
    if (msg.key.fromMe) { this.messageStore.put(msg); return; }
    const deleted = toStatusDeleted(msg);
    if (deleted) {
      if (this._statuses.remove(deleted)) this.emit('statusDeleted', deleted);
      return;
    }
    const status = toStatus(msg);
    if (status && this._statuses.add(status)) this.emit('statusPosted', status);
  }

  /** Re-emits unfinished journal entries of this line (no-op unless open). */
  replayJournal(): void {
    if (this.state === 'open') this._replayJournal();
  }

  private _replayJournal(): void {
    const journal = this.journal;
    if (!journal) return;
    for (const entry of journal.pendingFor(this.id, { minAgeMs: this.replayMinAgeMs })) {
      // every replay counts, so a message that never finishes is not re-emitted forever
      if (!journal.noteTry(entry)) continue;
      const msg = journal.toMessage(entry);
      // statuses were journaled as messages up to 0.3.5
      if (!msg || msg.key.remoteJid === STATUS_JID) { journal.discard(entry); continue; }
      this._firstTime(msg);
      this.emit('message', msg, { replay: true, offline: false, done: (part) => journal.done(this.id, entry.key.id, part) });
    }
  }

  /**
   * Sends a message through the guards.
   * @param chat phone number or JID
   * @param content a text, or transport message content, e.g. { text: 'hi' }
   */
  async send(chat: string, content: string | Record<string, any>, { wait = false, ...opts }: SendOptions = {}): Promise<WaMessage | undefined> {
    if (chat === STATUS_JID && !opts.sendOptions?.statusJidList) throw new TypeError('send: use postStatus() to post a status, or reply() to answer one');
    const body = typeof content === 'string' ? { text: content } : content;
    return this._waitingOut(wait, () => this._send(chat, body, opts));
  }

  /** Runs `fn` again when SendGuard says how long its block lasts, while `wait` allows it. */
  private async _waitingOut<T>(wait: number | boolean, fn: () => Promise<T>): Promise<T> {
    const deadline = wait === true ? Infinity : Date.now() + (wait || 0);
    for (;;) {
      try {
        return await fn();
      } catch (err) {
        const retryInMs = err instanceof SendBlockedError ? err.retryInMs : undefined;
        if (!retryInMs || Date.now() + retryInMs > deadline) throw err;
        await new Promise<void>((r) => setTimeout(r, retryInMs));
      }
    }
  }

  /**
   * Answers a message, quoting it, in the chat it came from. A status
   * (`status.message`) is answered in its author's private chat.
   */
  async reply(msg: WaMessage, content: string | Record<string, any>, opts: SendOptions = {}): Promise<WaMessage | undefined> {
    const chat = msg?.key?.remoteJid === STATUS_JID ? msg.key.participant : msg?.key?.remoteJid;
    if (!chat) throw new TypeError('reply: the message has no key.remoteJid');
    return this.send(chat, content, { ...opts, sendOptions: { quoted: msg, ...opts.sendOptions } });
  }

  private async _send(chat: string, content: Record<string, any>, { force = false, typing = true, guard = {}, sendOptions }: Omit<SendOptions, 'wait'>): Promise<WaMessage | undefined> {
    if (!this._conn || this.state !== 'open') {
      const err: LineError = new Error('The line is not connected');
      err.code = 'LINE_OFFLINE';
      throw err;
    }
    const jid = toJid(chat);
    const kind = kindOf(content);
    const text: string | undefined = content.text != null ? content.text : content.caption;

    if (this.naturalness && !force && kind !== 'sticker') {
      const warnings = this.naturalness.check({ lineId: this.id, chat: jid, kind, text });
      const blocking = warnings.filter((w) => w.level === 'warn');
      if (blocking.length) throw new NaturalnessError(blocking);
    }
    if (this.sendGuard) {
      this.sendGuard.check({ lineId: this.id, chat: jid, connectedAt: this.connectedAt, linkedAt: this.linkedAt, text, kind, ...guard });
    }

    const run = async () => {
      const conn = this._conn;
      if (!conn || conn.status() !== 'open') throw Object.assign(new Error('The line disconnected'), { code: 'LINE_OFFLINE' });
      if (typing) {
        const ms = this.sendGuard ? this.sendGuard.typingDurationMs(kind, text) : 1200;
        await conn.presence(jid, kind === 'audio' ? 'recording' : 'composing').catch(() => {});
        if (!this.transport.simulated) await sleep(ms);
        await conn.presence(jid, 'paused').catch(() => {});
      }
      const msg = await conn.send(jid, content, sendOptions);
      this._noteSent(msg);
      if (this.sendGuard) this.sendGuard.recordSend({ lineId: this.id, chat: jid, text, kind });
      this._guardStore?.touch();
      if (this.naturalness) this.naturalness.record({ lineId: this.id, chat: jid, kind, text });
      return msg;
    };
    return this.sendGuard ? this.sendGuard.enqueue(this.id, run) : run();
  }

  private _noteSent(msg: WaMessage | undefined): void {
    const id = msg && msg.key && msg.key.id;
    if (id) {
      this._ownIds.add(id);
      if (this._ownIds.size > 2000) this._ownIds.delete(this._ownIds.values().next().value as string);
      if (this._ack) this._ack.sent(id);
    }
    if (msg) this.messageStore.put(msg);
  }

  /** Runs something SendGuard caps by day, in the line's queue. It counts only if it worked. */
  private _act<T>(action: GuardedAction, method: OptionalMethod, wait: number | boolean, fn: (conn: Connection) => Promise<T>): Promise<T> {
    const run = async () => {
      const conn = this._openConn(method);
      this.sendGuard?.checkAction({ lineId: this.id, action, connectedAt: this.connectedAt, linkedAt: this.linkedAt });
      const result = await fn(conn);
      this.sendGuard?.recordAction(this.id, action);
      this._guardStore?.touch();
      return result;
    };
    return this._waitingOut(wait, async () => (this.sendGuard ? this.sendGuard.enqueue(this.id, run) : run()));
  }

  // ---- statuses ---------------------------------------------------------

  /**
   * Posts a status, visible for 24 hours.
   * @param content a text, `{ text }`, `{ image, caption }`, `{ video, caption }` or `{ audio }` (a voice note)
   * @returns the message: `receipt` events with its id say who has seen it
   */
  async postStatus(content: string | Record<string, any>, { to, wait = false, backgroundColor, font }: PostStatusOptions): Promise<WaMessage | undefined> {
    const body = typeof content === 'string' ? { text: content } : content;
    const kind = STATUS_CONTENT.find((k) => body?.[k]);
    if (!kind) throw new TypeError('postStatus: a status is a text, an image, a video or an audio');
    if (backgroundColor !== undefined && !/^#[0-9a-f]{6}$/i.test(backgroundColor)) throw new TypeError(`postStatus: backgroundColor must look like #1f7a5c, not "${backgroundColor}"`);
    const audience = this._people(to, 'postStatus');
    if (!audience.length) throw new TypeError('postStatus: say who can see it with { to: [phones] }');
    const background = backgroundColor ?? (kind === 'text' ? '#1f3a5f' : undefined);
    const style: StatusStyle = { ...(background ? { backgroundColor: background } : {}), ...(font !== undefined ? { font } : {}) };
    return this._act('status', 'postStatus', wait, async (conn) => {
      const msg = await conn.postStatus!(kind === 'audio' ? { ptt: true, ...body } : body, audience, style);
      this._noteSent(msg);
      const now = Date.now();
      for (const [id, a] of this._audiences) if (now - a.at > STATUS_TTL_MS) this._audiences.delete(id);
      if (msg?.key.id) this._audiences.set(msg.key.id, { to: audience, at: now });
      return msg;
    });
  }

  /**
   * Deletes a status of this line for everybody.
   * @param opts.to who could see it; only needed if the process restarted since it was posted
   */
  async deleteStatus(msg: Pick<WaMessage, 'key'>, { to }: { to?: string[] } = {}): Promise<void> {
    const id = msg?.key?.id;
    if (!id) throw new TypeError('deleteStatus: pass the message postStatus() returned');
    const audience = to ? this._people(to, 'deleteStatus') : this._audiences.get(id)?.to;
    if (!audience?.length) throw new TypeError('deleteStatus: this process did not post it; say who could see it with { to: [phones] }');
    await this._openConn('deleteStatus').deleteStatus!({ remoteJid: STATUS_JID, fromMe: true, id }, audience);
    this._audiences.delete(id);
  }

  /**
   * Contacts' statuses that have not expired, oldest first; `from` narrows it
   * to one person (phone number or JID). WhatsApp delivers each status once:
   * the list starts with what was up when the device was linked and is kept in
   * memory, so it is empty after a restart.
   */
  statuses({ from }: { from?: string } = {}): StatusUpdate[] { return this._statuses.list(from); }

  /**
   * Marks a status as seen: its author gets this line among the viewers, unless
   * the account has read receipts turned off.
   */
  async viewStatus(status: StatusUpdate): Promise<void> {
    if (!status?.message?.key) throw new TypeError('viewStatus: pass a status from statuses() or the statusPosted event');
    if (!this._conn || this.state !== 'open') throw Object.assign(new Error('The line is not connected'), { code: 'LINE_OFFLINE' });
    await this._conn.read([status.message.key]);
    status.viewed = true;
  }

  // ---- groups -----------------------------------------------------------

  /**
   * Creates a group with these people (phone numbers or JIDs); this account is
   * its admin. Look at `notAdded`: privacy settings keep some people out.
   */
  async createGroup(subject: string, members: string[], { description, wait = false }: CreateGroupOptions = {}): Promise<CreatedGroup> {
    const name = String(subject ?? '').trim();
    if (!name) throw new TypeError('createGroup: the group needs a name');
    if ([...name].length > MAX_SUBJECT) throw new TypeError(`createGroup: the name can have up to ${MAX_SUBJECT} characters`);
    const people = this._people(members, 'createGroup');
    if (!people.length) throw new TypeError('createGroup: add at least one person');
    return this._act('group', 'createGroup', wait, async (conn) => {
      const group = await conn.createGroup!(name, people);
      // the bot may speak first in its own group
      this.sendGuard?.recordIncoming(this.id, group.id);
      if (description) {
        // the group exists by now: losing its id over this would be worse
        await this._openConn('setGroupDescription').setGroupDescription!(group.id, description)
          .catch((error: unknown) => this.emit('warn', { code: 'GROUP_DESCRIPTION_FAILED', group: group.id, error }));
      }
      return group;
    });
  }

  /** The invite link of a group this account administers. */
  async groupInviteLink(id: string): Promise<string> {
    return `https://chat.whatsapp.com/${await this._openConn('groupInviteCode').groupInviteCode!(id)}`;
  }

  /** Phones or JIDs to unique user JIDs, without this account. */
  private _people(list: string[], method: string): string[] {
    if (!Array.isArray(list)) throw new TypeError(`${method}: expected a list of phone numbers`);
    const me = this.me?.id?.split(/[:@]/)[0];
    const jids = [...new Set(list.map(toJid))];
    const wrong = jids.find((j) => !/@(s\.whatsapp\.net|lid)$/.test(j));
    if (wrong) throw new TypeError(`${method}: "${wrong}" is not a person`);
    return jids.filter((j) => j !== `${me}@s.whatsapp.net`);
  }

  /**
   * Downloads and decrypts the image, video, audio, sticker or document of a
   * message, through the line's proxy. The whole file is held in memory.
   */
  async downloadMedia(msg: WaMessage): Promise<Buffer> {
    const conn = this._openConn('downloadMedia');
    return conn.downloadMedia!(msg);
  }

  /**
   * The engine's socket, for what `Line` does not cover yet (managing groups, profiles,
   * privacy…): `line.socket?.groupMetadata(jid)`. Null while disconnected, and
   * a new object after every reconnect. Sending through it skips SendGuard, and
   * its methods may change in a minor version.
   */
  get socket(): any { return this.state === 'open' ? this._conn?.raw ?? null : null; }

  /** Marks messages as read. */
  read(keys: MessageKey[]): Promise<void> { return this._conn ? this._conn.read(keys) : Promise.resolve(); }

  // ---- contacts: blocking ---------------------------------------------

  /** Blocks a user (phone number or JID). They can no longer message or call this line. */
  async block(chat: string): Promise<void> {
    const conn = this._openConn('updateBlock');
    await conn.updateBlock!(toJid(chat), 'block');
  }

  /** Unblocks a user (phone number or JID). */
  async unblock(chat: string): Promise<void> {
    const conn = this._openConn('updateBlock');
    await conn.updateBlock!(toJid(chat), 'unblock');
  }

  /**
   * JIDs this account has blocked, as WhatsApp reports them. Recent accounts
   * report `…@lid` ids rather than phone numbers.
   */
  async blocklist(): Promise<string[]> {
    const conn = this._openConn('fetchBlocklist');
    return conn.fetchBlocklist!();
  }

  // ---- calls ----------------------------------------------------------

  /** Declines an incoming call (the `call` event with status `offer`). */
  async rejectCall(call: Pick<CallEvent, 'id' | 'from'>): Promise<void> {
    if (!call || !call.id || !call.from) throw new TypeError('rejectCall: call.id and call.from are required');
    const conn = this._openConn('rejectCall');
    await conn.rejectCall!(call.id, call.from);
  }

  /**
   * Rings a user (phone number or JID). Resolves once the offer is out; follow
   * the call with its `state` event, hear it with `audio`, talk with `sendAudio()`.
   */
  async call(chat: string): Promise<VoiceCall> {
    if (!this._conn || this.state !== 'open') throw Object.assign(new Error('The line is not connected'), { code: 'LINE_OFFLINE' });
    if (!this._calls) throw Object.assign(new Error(`The transport "${this.transport.name}" does not support calls`), { code: 'NOT_SUPPORTED' });
    return this._calls.place(chat);
  }

  /** Voice calls in progress on this line. */
  activeCalls(): VoiceCall[] { return this._calls ? this._calls.active() : []; }

  private _wireCalls(conn: Connection): void {
    if (this._calls) this._calls.dispose();
    this._calls = null;
    if (!conn.callAdapter) return;
    const opts = this.callOptions || {};
    const ctl = new CallController(conn.callAdapter, {
      codec: opts.codec || createMlowCodec,
      audioRates: opts.audioRates,
      ringTimeoutMs: opts.ringTimeoutMs,
      acceptIncoming: async ({ callId, creator }) => {
        if (this.listenerCount('incomingCall') === 0) return false;
        const event: CallEvent = { id: callId, from: creator, chatId: creator, status: 'offer', isVideo: false, isGroup: false, offline: false, at: Date.now() };
        return !(await this._shouldDecline(event));
      }
    });
    ctl.on('incoming', (call: VoiceCall) => this.emit('incomingCall', call));
    ctl.on('warn', (w: { code: string }) => this.emit('warn', { ...w, code: w.code }));
    this._calls = ctl;
  }

  /** The `rejectCalls` verdict for one call, asked once even when two paths need it. */
  private _shouldDecline(call: CallEvent): Promise<boolean> {
    const policy = this.rejectCalls;
    if (!policy) return Promise.resolve(false);
    let verdict = this._callDecisions.get(call.id);
    if (!verdict) {
      verdict = Promise.resolve().then(() => (typeof policy === 'function' ? policy(call) : true)).then((v) => !!v, () => false);
      this._callDecisions.set(call.id, verdict);
      setTimeout(() => this._callDecisions.delete(call.id), 120_000).unref?.();
    }
    return verdict;
  }

  private async _onCall(call: CallEvent): Promise<void> {
    if (!call || !call.id) return;
    let rejected = false;
    if (call.status === 'offer' && !call.offline && this.rejectCalls && this._conn && typeof this._conn.rejectCall === 'function') {
      try {
        const decline = await this._shouldDecline(call);
        if (decline) {
          await this._conn.rejectCall(call.id, call.from);
          rejected = true;
        }
      } catch (err) {
        this.logger.warn({ err, lineId: this.id, callId: call.id }, 'could not decline call');
        this.emit('warn', { code: 'CALL_REJECT_FAILED', callId: call.id });
      }
    }
    this.emit('call', rejected ? { ...call, rejected } : call);
  }

  /** The live connection, if it is open and the transport implements `method`. */
  private _openConn(method: OptionalMethod): Connection {
    if (!this._conn || this.state !== 'open') {
      const err: LineError = new Error('The line is not connected');
      err.code = 'LINE_OFFLINE';
      throw err;
    }
    if (typeof this._conn[method] !== 'function') {
      const err: LineError = new Error(`The transport "${this.transport.name}" does not support ${method}()`);
      err.code = 'NOT_SUPPORTED';
      throw err;
    }
    return this._conn;
  }

  // ---- automation (Playwright-style) ----------------------------------

  /** One conversation: `send()` returns a handle with `waitForAck()`; `waitForMessage()`, `ask()`. */
  chat(chat: string): Chat {
    return new Chat(this, toJid(chat));
  }

  /**
   * Next incoming message that matches (one sent while the line was reconnecting counts): text contains a string, matches
   * a RegExp, or satisfies a predicate. `chat` narrows it to one conversation.
   */
  waitForMessage(matcher?: MessageMatcher, { chat, ...opts }: WaitOptions & { chat?: string } = {}): Promise<WaMessage> {
    const jid = chat ? toJid(chat) : undefined;
    let found: WaMessage | undefined;
    const since = Math.floor(Date.now() / 1000) * 1000; // timestamps have no ms
    return waitFor<WaMessage>(
      () => found,
      (recheck) => {
        const listener = (msg: WaMessage, ctx: MessageContext) => {
          if (found || ctx.replay || (ctx.offline && timestampMs(msg.messageTimestamp) < since)) return;
          if (jid && msg.key.remoteJid !== jid && msg.key.remoteJidAlt !== jid) return;
          if (!matches(msg, matcher)) return;
          found = msg;
          recheck();
        };
        this.on('message', listener);
        return () => this.off('message', listener);
      },
      opts,
      `a message${jid ? ` in ${jid}` : ''}${matcher !== undefined ? ` matching ${String(matcher)}` : ''}`,
    );
  }

  /** Resolves when the line reaches one of `states` (immediately if it is already there). */
  waitForState(states: LineState | LineState[], opts: WaitOptions = {}): Promise<LineState> {
    const wanted = Array.isArray(states) ? states : [states];
    return waitFor<LineState>(
      () => (wanted.includes(this.state) ? this.state : undefined),
      (recheck) => {
        this.on('state', recheck);
        return () => this.off('state', recheck);
      },
      opts,
      `state ${wanted.join(' | ')}`,
    );
  }

  /** Pairing by code instead of QR. Call after start(), before the QR is scanned. */
  async requestPairingCode(phone: string | null = this.phone): Promise<string> {
    if (!this._conn) throw new Error('Call start() first');
    if (!phone) throw new Error('A phone number is required to pair by code');
    this._pairing = true;
    return this._conn.requestPairingCode(phone);
  }

  /** Disconnects without touching the session (it can be resumed with start()). */
  async stop(): Promise<void> {
    this._clearTimer();
    this._gen++;
    this._setState('stopped');
    this._teardown();
    const conn = this._conn;
    this._conn = null;
    if (conn) conn.end();
    await this._guardStore?.flush();
  }

  /** Unlinks the device and deletes the session. */
  async logout(): Promise<void> {
    this._manualLogout = true;
    if (this._conn) await this._conn.logout().catch(() => {});
    this._clearTimer();
    this._gen++;
    this._teardown();
    this._conn = null;
    await this._guardStore?.discard();
    if (this._auth) await this._auth.clear().catch(() => {});
    this._meta = {};
    this._setState('logged_out');
  }

  /** Snapshot for dashboards. */
  info(): LineInfo {
    return {
      id: this.id, state: this.state, me: this.me, phone: this.phone || this._meta.phone || null,
      connectedAt: this.connectedAt || null, linkedAt: this.linkedAt || null, attempts: this.attempts,
      proxy: proxyLabel(this.proxy), restrictedUntil: this.sendGuard ? this.sendGuard.restrictedUntil(this.id) : 0
    };
  }
}
