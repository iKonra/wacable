/**
 * One WhatsApp line (one linked device) with a proper lifecycle.
 *
 * States: idle -> connecting -> open -> (reconnecting | held | logged_out | banned) ... stopped
 *
 * Events:
 *   'state'      (state, prev)
 *   'qr'         (qr)
 *   'passkey'    ({ options, snippet, expiresAt })  linking needs the account's passkey: answerPasskey()
 *   'passkeyCode' ({ code })  the phone shows this code: confirmPasskey()
 *   'open'       ({ me, linkedNow })
 *   'close'      ({ reason, info, retryInMs })
 *   'message'    (msg, { done(part?), replay, offline })   incoming message (journaled if a journal is set)
 *   'messages'   (upsert)                          raw upsert from the transport
 *   'statusPosted'  (StatusUpdate)                 a contact posted a status
 *   'statusDeleted' ({ id, from })                 a contact deleted one
 *   'rejected'   ({ id, code })                    the server rejected an outgoing message
 *   'queuedSent' / 'queuedFailed'                  how a message given to `queue()` ended
 *   'held'       ({ reason, until })               not reconnecting for a while
 *   'logged_out' ({ cause, verified })
 *   'banned'     (info)
 *   'restricted' ({ active, until?, reason? })     WhatsApp restricted the account, or said it is not
 *   'warn'       ({ code, ...details })            keepalive failures, deaf socket, offline drain
 *   'call'       (CallEvent)                       call offers and state changes, as the server reports them
 *   'incomingCall' (VoiceCall)                     an incoming 1:1 voice call you can answer()
 */
import { EventEmitter } from 'node:events';

import { CloseReason, classifyClose, describeClose, logoutCause, logoutVerdict, tempBanHoldMs, isProxyFailure, type CloseInfo, type LogoutCause, type LogoutVerdict } from '../core/close';
import { reconnectDelay, ConflictTracker, StableTimer } from '../core/backoff';
import { startKeepAlive, HARD_TIMEOUT_MS, type KeepAlive } from '../core/keepalive';
import { startAckWatch, allowDeafReconnect, type AckWatch } from '../core/ack-watch';
import { startOfflineDrain, type OfflineDrain } from '../core/offline-drain';
import { TtlCache } from '../core/ttl-cache';
import type { VersionStore } from '../core/version';
import type { FileAuthState } from '../auth/file-auth-state';
import { folderStorage, storeStorage, type LineStorage } from '../auth/line-storage';
import { andThen, type MaybePromise, type SessionStore } from '../auth/session-store';
import { identityForPhone } from '../identity/fingerprint';
import { createProxyAgent, proxyLabel } from '../net/proxy-agent';
import { MessageStore } from '../store/message-store';
import { NaturalnessError, type NaturalnessChecker } from '../send/naturalness';
import { SendBlockedError, type GuardedAction, type SendGuard, type SendCheckContext } from '../send/send-guard';
import { GuardStore, GUARD_FILE } from '../send/guard-store';
import type { InboundJournal } from '../journal/inbound-journal';
import type { ConnectionLog } from '../telemetry/conn-log';
import type { PasskeyRequest } from '../transport/passkey-answer';
import { assertTransport, timestampMs, toJid, type BlocklistUpdate, type CallEvent, type Connection, type CreatedGroup, type GroupInfo, type GroupMembersUpdate, type MessageKey, type MessagesUpsert, type Receipt, type RestrictionUpdate, type StatusStyle, type Transport, type WaMessage } from '../transport/transport';
import { AckError, AckTracker, Chat, SentMessage, TimeoutError, contentOf, matches, textOf, waitFor, type MessageMatcher, type WaitOptions } from './automation';
import { STATUS_JID, STATUS_TTL_MS, StatusStore, toStatus, toStatusDeleted, type StatusDeleted, type StatusUpdate } from './statuses';
import { Interactions, INTERACTIONS_FILE, optionHash, type EventAnswer, type EventState, type Original, type Person, type PollState, type ScheduledMessage } from './interactions';
import { Disappearing, DISAPPEARING, DISAPPEARING_FILE, type DisappearingTime } from './disappearing';
import { newMessageId, Outbox, OUTBOX_DIR, type QueuedMessage } from './outbox';
import { JsonFile } from '../util/json-file';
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
  /** session folder. Required without a `store` */
  authDir?: string | null;
  /** keeps the session somewhere else than a folder, with everything the line saves (see `sqliteStore`) */
  store?: SessionStore | null;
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
   * next to its session (`send-guard.json`) across restarts. Default true.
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

export interface QueueOptions extends Omit<SendOptions, 'wait'> {
  /** give it up if it could not be sent in this time (default 24 h; Infinity: never) */
  expiresInMs?: number;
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

/** What `sendPoll()`, `sendEvent()` and `schedule()` share with `send()`. */
export type ExtraSendOptions = Pick<SendOptions, 'wait' | 'force' | 'guard' | 'sendOptions'>;

export interface PollOptions extends ExtraSendOptions {
  /** people can choose more than one option (default false) */
  multiple?: boolean;
}

export interface EventDetails {
  name: string;
  start: Date;
  end?: Date;
  description?: string;
  /** a place name, or a point on the map */
  location?: string | { name?: string; address?: string; latitude: number; longitude: number };
  /** adds a WhatsApp call link */
  call?: 'audio' | 'video';
  /** people may bring guests */
  guests?: boolean;
  /** remind those invited this many minutes before */
  remindMinutes?: number;
}

/** Someone reacted to a message; `emoji` null means they took the reaction back. */
export interface ReactionEvent { chat: string; from: Person; emoji: string | null; to: MessageKey; msg: WaMessage }
/** Someone edited a message. `message` has its key and the new content. */
export interface EditEvent { chat: string; from: Person; id: string; text: string | undefined; message: WaMessage }
/** Someone deleted a message for everybody. `original` is there if this process saw it in the last 24 h. */
export interface DeleteEvent { chat: string; by: Person; id: string; original?: WaMessage }
/** Someone voted; `options` is their whole current choice, empty when they took it back. */
export interface PollVoteEvent { poll: PollState; voter: Person; options: string[]; msg: WaMessage }
export interface EventAnswerEvent { event: EventState; from: Person; response: EventAnswer; msg: WaMessage }

/** Who was added, and who was not and why (usually `403`, their privacy settings). */
export interface AddedMembers { added: string[]; notAdded: Array<{ id: string; code: string }> }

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
  /** the account has a passkey: linking waits for `answerPasskey()` */
  passkey: [request: PasskeyRequest];
  /** the phone shows a code to finish linking: `confirmPasskey()` if it is this one */
  passkeyCode: [info: { code: string }];
  open: [info: { me: LineInfo['me']; linkedNow: boolean }];
  close: [info: { reason: CloseReason; info: CloseInfo; retryInMs: number | null }];
  message: [msg: WaMessage, ctx: MessageContext];
  messages: [upsert: MessagesUpsert];
  /** these do not arrive as `message` */
  reaction: [info: ReactionEvent];
  messageEdited: [info: EditEvent];
  messageDeleted: [info: DeleteEvent];
  pollVote: [info: PollVoteEvent];
  eventAnswer: [info: EventAnswerEvent];
  /** people joined, left or changed role in a group */
  groupMembers: [update: GroupMembersUpdate];
  /** a contact posted a status (they do not arrive as `message`) */
  statusPosted: [status: StatusUpdate];
  /** a contact deleted a status before it expired */
  statusDeleted: [info: StatusDeleted];
  rejected: [info: { id: string; code: string }];
  /** a message given to `queue()` went out */
  queuedSent: [info: { queued: QueuedMessage; message: WaMessage | undefined }];
  /** a message given to `queue()` will not be sent: `error` says why (a SendGuard rule that does not lift by itself, `EXPIRED`, `LOGGED_OUT`…) */
  queuedFailed: [info: { queued: QueuedMessage; error: Error & { code?: string } }];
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
type OptionalMethod = 'updateBlock' | 'fetchBlocklist' | 'rejectCall' | 'downloadMedia' | 'postStatus' | 'deleteStatus' | 'createGroup' | 'setGroupDescription' | 'groupInviteCode'
  | 'groups' | 'groupInfo' | 'updateGroupMembers' | 'renameGroup' | 'leaveGroup' | 'joinGroup' | 'unschedule' | 'findUsername';

/** Content that is about another message or the chat, not something said to the bot. */
const NOT_A_MESSAGE = ['protocolMessage', 'pinInChatMessage', 'keepInChatMessage', 'albumMessage', 'secretEncryptedMessage', 'encReactionMessage', 'messageHistoryBundle', 'messageHistoryNotice', 'groupStatusMessage', 'groupStatusMessageV2'] as const;
const PROTOCOL = { revoke: 0, edit: 14, unschedule: 32 };
/** The server's answer when a chat has too many scheduled messages. */
const SCHEDULE_LIMIT = '419';
const POLL_OPTIONS = { min: 2, max: 12 };
const lineError = (code: string, message: string): Error => Object.assign(new Error(message), { code });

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

const idOf = (msg: string | WaMessage | undefined): string => (typeof msg === 'string' ? msg : msg?.key?.id ?? '');

export class Line extends EventEmitter<LineEvents> {
  id: string;
  transport: Transport;
  authDir: string | null;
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
  private _meta: { linkedAt?: number; phone?: string | null } = {};
  private _keepalive: KeepAlive | null = null;
  private _ack: AckWatch | null = null;
  private _drain: OfflineDrain | null = null;
  private _ownIds = new Set<string>();
  private _guardStore: GuardStore | null = null;
  private _restriction: RestrictionUpdate | null = null;
  private _statuses = new StatusStore();
  /** polls, events and scheduled messages, saved next to the session */
  private _interactions: Interactions;
  private _interactionsFile: JsonFile;
  private _disappearing = new Disappearing(() => this._disappearingFile.touch());
  private _disappearingFile: JsonFile;
  private _metaFile: JsonFile;
  private _storage: LineStorage;
  private _restored: boolean | Promise<void> = false;
  private _outbox: Outbox;
  private _usernames = new Map<string, { id: string; at: number }>();
  /** messages already handed over: a drop before our receipt got out makes WhatsApp deliver them again */
  private _seen = new Set<string>();
  private _skipped = { count: 0, oldestAt: 0, timer: null as NodeJS.Timeout | null };
  /** who can see each status this line posted: deleting it needs the same list */
  private _audiences = new Map<string, { to: string[]; at: number }>();

  constructor({
    id, transport, authDir = null, store = null, phone = null, proxy = null, logger = noopLogger,
    versionStore = null, connLog = null, journal = null, sendGuard = null, persistSendGuard = true, naturalness = null, trace = null,
    clearAuthOnLogout = true, replayMinAgeMs = 30000, offlineMaxAgeMs = 24 * 60 * 60 * 1000, rejectCalls = false, calls = {}
  }: LineOptions) {
    super({ captureRejections: true });
    if (!id) throw new TypeError('Line: id is required');
    if (!authDir && !store) throw new TypeError('Line: authDir or store is required');
    this.id = String(id);
    this.transport = assertTransport(transport ?? defaultTransport());
    this.authDir = store ? null : authDir;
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
    this._storage = store ? storeStorage(store, this.id) : folderStorage(authDir!, logger);
    this._metaFile = new JsonFile({ storage: this._storage, name: META_FILE, delayMs: 0, snapshot: () => this._meta, logger });
    this._interactions = new Interactions(() => this._interactionsFile.touch());
    this._interactionsFile = new JsonFile({ storage: this._storage, name: INTERACTIONS_FILE, delayMs: 1000, snapshot: () => this._interactions.snapshot(), logger: this.logger });
    this._disappearingFile = new JsonFile({ storage: this._storage, name: DISAPPEARING_FILE, delayMs: 1000, snapshot: () => this._disappearing.snapshot(), logger: this.logger });
    this._outbox = new Outbox({
      storage: this._storage, codec: this.transport.protoCodec, logger,
      session: () => (this.state === 'open' ? this.connectedAt : 0),
      send: ({ chat }, { content, options }) => this._send(chat, content, options),
      onSent: (queued, message) => this._report('queuedSent', { queued, message }),
      onFailed: (queued, error) => {
        this.logger.warn({ lineId: this.id, id: queued.id, err: error.message }, 'a queued message was not sent');
        this._report('queuedFailed', { queued, error });
      }
    });
    if (sendGuard && persistSendGuard) {
      this._guardStore = new GuardStore({ storage: this._storage, lineId: this.id, guard: sendGuard, logger });
    }
    // a store that answers right away (a folder, SQLite) leaves the line complete
    try {
      const restoring = this._restore();
      if (restoring) restoring.catch(() => {}); // `start()` tries again, and tells
    } catch { /* the same */ }
  }

  /** Brings back what the line had saved. Done once; if it fails, the next call tries again. */
  private _restore(): Promise<void> | void {
    if (this._restored) return this._restored === true ? undefined : this._restored;
    const { _storage: storage } = this;
    const done: MaybePromise<void> = andThen(storage.load([META_FILE, INTERACTIONS_FILE, DISAPPEARING_FILE, GUARD_FILE]), ([meta, interactions, disappearing, guard]) =>
      andThen(storage.list(OUTBOX_DIR), (names) => andThen(storage.load(names), (texts) => {
        this._metaFile.restore(meta, (data) => { this._meta = { ...data, ...this._meta }; });
        this._interactionsFile.restore(interactions, (data) => this._interactions.restore(data));
        this._disappearingFile.restore(disappearing, (data) => this._disappearing.restore(data));
        this._guardStore?.restore(guard);
        this._outbox.restore(names, texts);
        this._restored = true;
      })));
    if (!(done instanceof Promise)) return;
    this._restored = done;
    void done.catch(() => { this._restored = false; });
    return done;
  }

  /** An async listener rejected: report it instead of taking the process (and every other line) down. */
  override [EventEmitter.captureRejectionSymbol](error: Error, name: unknown, ..._args: any[]): void {
    const event = String(name);
    this.logger.error({ err: error, lineId: this.id, event }, 'an event listener failed');
    reportHandlerFailure(this, error, event, (w) => this.emit('warn', w));
  }

  // ---- metadata kept next to the session (linkedAt, phone) ----
  /** Emits from a background task: a listener that throws is a HANDLER_FAILED warning too. */
  private _report<E extends 'queuedSent' | 'queuedFailed'>(event: E, info: LineEvents[E][0]): void {
    try {
      (this as EventEmitter).emit(event, info);
    } catch (err) {
      this[EventEmitter.captureRejectionSymbol](err as Error, event);
    }
  }

  private _writeMeta(patch: { linkedAt?: number; phone?: string | null }): void {
    this._meta = { ...this._meta, ...patch };
    this._metaFile.touch();
    void this._metaFile.flush();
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
      await this._restore();
      const auth = await this._storage.auth({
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
    conn.on('passkey', live((request: PasskeyRequest) => {
      this._pairing = true;
      if (!this.listenerCount('passkey')) this.emit('warn', { code: 'PASSKEY_NEEDED' });
      this.emit('passkey', request);
    }));
    conn.on('passkeyCode', live((info: { code: string }) => this.emit('passkeyCode', info)));
    conn.on('passkeyFailed', live((error: Error) => this.emit('warn', { code: 'PASSKEY_FAILED', error })));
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
        if (this.sendGuard && error !== SCHEDULE_LIMIT) this.sendGuard.noteServerRejection(this.id, error);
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
    conn.on('groupMembers', live((update: GroupMembersUpdate) => {
      // whoever joins expects a welcome: the bot may write in that group
      if (update.action === 'add') this.sendGuard?.recordIncoming(this.id, update.group);
      this.emit('groupMembers', update);
    }));
    conn.on('reveal', live(({ keyId, key, at }: { keyId: string; key: string; at?: number }) => {
      const held = this._interactions.release(keyId, key);
      if (held) this._reveal(held, key, at);
    }));
    conn.on('scheduledPost', live(({ keyId, ok, status }: { keyId: string; ok: boolean; status: string }) => {
      const s = this._interactions.scheduledByKey(keyId);
      if (!s) return;
      this._interactions.dropScheduled(s.id);
      if (!ok) this.emit('warn', { code: 'SCHEDULED_FAILED', id: s.id, chat: s.chat, status });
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
    this._outbox.wake();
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
          await this._discardState();
          this._interactions.restore({ v: 1 });
          await this._outbox.clear(lineError('LOGGED_OUT', 'The line was unlinked before sending it'));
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
      const c = contentOf(msg);
      const sealed = c?.conditionalRevealMessage;
      if (sealed) {
        // scheduled by its author: it can be read when its time comes
        if (!msg.key.fromMe) this._hold(msg, sealed);
        continue;
      }
      const deleted = c?.protocolMessage?.type === PROTOCOL.revoke ? this.messageStore.get({ ...msg.key, id: c.protocolMessage.key?.id }) : undefined;
      this.messageStore.put(msg);
      this._interactions.remember(msg);
      this._disappearing.note(msg);
      const chat = msg.key.remoteJid || '';
      if (msg.key.fromMe) {
        if ((c?.pollUpdateMessage || c?.encEventResponseMessage) && !this._ownIds.has(msg.key.id || '')) void this._onAnswer(msg);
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
      if (this._onInteraction(msg, deleted)) continue;
      if (offline && Date.now() - sentAt >= this.offlineMaxAgeMs) { this._noteSkipped(sentAt); continue; }
      if (this.journal) this.journal.add(this.id, msg);
      this.emit('message', msg, { replay: false, offline, done: (part) => this.journal && this.journal.done(this.id, msg.key.id, part) });
    }
  }

  private _person(msg: WaMessage): Person {
    const { fromMe, participant, participantAlt, remoteJid, remoteJidAlt } = msg.key;
    const jids = fromMe ? [this.me?.id] : participant ? [participant, participantAlt] : [remoteJid, remoteJidAlt];
    const pn = jids.find((j) => j?.endsWith('@s.whatsapp.net'));
    return { id: jids[0] ?? '', ...(pn ? { phone: pn.split(/[:@]/)[0]! } : {}), ...(msg.pushName ? { name: msg.pushName } : {}) };
  }

  /** Votes, reactions, edits, deletions… True if the message was one of those. */
  private _onInteraction(msg: WaMessage, deleted?: Record<string, any>): boolean {
    const c = contentOf(msg);
    if (!c) return false;
    const chat = msg.key.remoteJid ?? '';
    if (c.pollUpdateMessage || c.encEventResponseMessage) {
      void this._onAnswer(msg);
      return true;
    }
    if (c.reactionMessage) {
      this.emit('reaction', { chat, from: this._person(msg), emoji: c.reactionMessage.text || null, to: c.reactionMessage.key ?? {}, msg });
      return true;
    }
    const p = c.protocolMessage;
    const id: string | undefined = p?.key?.id;
    if (id && p.type === PROTOCOL.revoke) {
      this.emit('messageDeleted', { chat, by: this._person(msg), id, ...(deleted ? { original: { key: { ...msg.key, ...p.key, remoteJid: chat }, message: deleted } } : {}) });
    } else if (id && p.type === PROTOCOL.edit) {
      this._onEdit(msg, id, p.editedMessage);
    } else if (id && p.type === PROTOCOL.unschedule) {
      this._interactions.dropHeld(id, msg.key);
    } else if (c.secretEncryptedMessage) {
      void this._onSealedEdit(msg, c.secretEncryptedMessage.targetMessageKey?.id);
    }
    return NOT_A_MESSAGE.some((k) => c[k]);
  }

  private _onEdit(msg: WaMessage, id: string, content: Record<string, any> | null | undefined): void {
    const message: WaMessage = { ...msg, key: { ...msg.key, id }, message: content ?? null };
    this.emit('messageEdited', { chat: msg.key.remoteJid ?? '', from: this._person(msg), id, text: textOf(message), message });
  }

  private async _onSealedEdit(msg: WaMessage, id: string | undefined): Promise<void> {
    const secret = this.messageStore.get({ ...msg.key, id })?.messageContextInfo?.messageSecret;
    if (!id || !secret || !this._conn?.openAnswer) return;
    const opened = await this._conn.openAnswer(msg, { id, secret: Buffer.from(secret), author: msg.key }).catch(() => null);
    if (opened?.edited) this._onEdit(msg, id, opened.edited);
  }

  private async _onAnswer(msg: WaMessage): Promise<void> {
    const c = contentOf(msg)!;
    const vote = c.pollUpdateMessage;
    const id: string | undefined = (vote?.pollCreationMessageKey ?? c.encEventResponseMessage?.eventCreationMessageKey)?.id;
    const chat = msg.key.remoteJid ?? '';
    const o = this._interactions.original(id);
    // an answer to something sent before the device was linked cannot be read
    if (!id || !o || (o.chat.endsWith('@g.us') && o.chat !== chat) || !this._conn?.openAnswer) {
      this.emit('warn', { code: 'ANSWER_UNREADABLE', chat, id, reason: 'unknown' });
      return;
    }
    let opened: Awaited<ReturnType<NonNullable<Connection['openAnswer']>>> = null;
    try { opened = await this._conn.openAnswer(msg, { id, secret: Buffer.from(o.secret, 'base64'), author: o.author }); } catch (err) { this.logger.warn({ err, lineId: this.id }, 'could not open an answer'); }
    if (!opened || !(vote ? opened.options : opened.response)) {
      this.emit('warn', { code: 'ANSWER_UNREADABLE', chat, id, reason: 'decrypt' });
      return;
    }
    const who = this._person(msg);
    const at = Number(vote?.senderTimestampMs ?? 0) || opened.at || timestampMs(msg.messageTimestamp) || Date.now();
    if (!this._interactions.answer(o, who, at, vote ? { hashes: opened.options! } : { response: opened.response! })) return;
    if (vote) {
      const poll = this._interactions.poll(id);
      if (poll) this.emit('pollVote', { poll, voter: who, options: poll.options.filter((x) => x.voters.some((v) => (v.phone ?? v.id) === (who.phone ?? who.id))).map((x) => x.name), msg });
    } else {
      const event = this._interactions.event(id);
      if (event) this.emit('eventAnswer', { event, from: who, response: opened.response!, msg });
    }
  }

  private _hold(msg: WaMessage, sealed: Record<string, any>): void {
    const { revealKeyId, encIv, encPayload } = sealed;
    if (!revealKeyId || !encIv?.length || !encPayload?.length) return;
    const secret = msg.message?.messageContextInfo?.messageSecret;
    const b64 = (b: Uint8Array) => Buffer.from(b).toString('base64');
    const held = { key: msg.key, pushName: msg.pushName ?? null, encIv: b64(encIv), encPayload: b64(encPayload), ...(secret?.length ? { secret: b64(secret) } : {}), at: Date.now() };
    const key = this._interactions.hold(revealKeyId, held);
    void this._interactionsFile.flush(); // WhatsApp will not deliver it again
    if (key) this._reveal(held, key);
  }

  /** The time of a message somebody scheduled came: from here on it is a message like any other. */
  private _reveal(held: { key: MessageKey; pushName?: string | null; encIv: string; encPayload: string; secret?: string }, key: string, at = Date.now()): void {
    const bytes = (s: string) => Buffer.from(s, 'base64');
    let message: Record<string, any> | undefined;
    try {
      message = this._conn?.openScheduled?.({ encIv: bytes(held.encIv), encPayload: bytes(held.encPayload), ...(held.secret ? { secret: bytes(held.secret) } : {}) }, bytes(key));
    } catch (err) {
      this.logger.warn({ err, lineId: this.id }, 'could not open a scheduled message');
    }
    if (!message) { this.emit('warn', { code: 'SCHEDULED_UNREADABLE', id: held.key.id, chat: held.key.remoteJid }); return; }
    this._onMessages({ type: 'notify', messages: [{ key: held.key, message, messageTimestamp: Math.floor(at / 1000), ...(held.pushName ? { pushName: held.pushName } : {}) }] });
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

  /**
   * Leaves a message to be sent as soon as it can: when the line is connected
   * and SendGuard allows it, also after a restart. Resolves once it is saved,
   * not once it is sent: `queuedSent` or `queuedFailed` says how it ended. In
   * order within each chat.
   *
   * The content is saved as it is (a Buffer included; a stream cannot be), and
   * `{ url: 'file' }` is read when it is sent.
   */
  async queue(chat: string, content: string | Record<string, any>, { expiresInMs = 24 * 60 * 60 * 1000, ...options }: QueueOptions = {}): Promise<QueuedMessage> {
    if (chat === STATUS_JID) throw new TypeError('queue: statuses cannot be queued; postStatus() has { wait }');
    if (!(expiresInMs > 0)) throw new TypeError('queue: expiresInMs must be a positive number');
    const jid = chat.startsWith('@') ? chat : toJid(chat); // a bad number is reported here, not hours later
    if (this.state === 'logged_out' || this.state === 'banned') throw lineError('LINE_OFFLINE', `The line is ${this.state === 'banned' ? 'banned' : 'logged out'}`);
    await this._restore();
    return this._outbox.add(jid, { content: typeof content === 'string' ? { text: content } : content, options }, expiresInMs);
  }

  /** What `queue()` accepted and has not been sent yet, oldest first. */
  get queued(): QueuedMessage[] { return this._outbox.list; }

  /** Takes a message out of the queue. False if it is too late. */
  async unqueue(queued: string | Pick<QueuedMessage, 'id'>): Promise<boolean> {
    await this._restore();
    return this._outbox.cancel(typeof queued === 'string' ? queued : queued.id);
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
    const jid = chat.startsWith('@') ? await this._byUsername(chat) : toJid(chat);
    const kind = kindOf(content);
    const text: string | undefined = content.text ?? content.caption ?? content.poll?.name ?? content.event?.name;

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
      const timer = this._disappearing.of(jid);
      const msg = await conn.send(jid, content, timer ? { ephemeralExpiration: timer, ...sendOptions } : sendOptions);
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
    if (msg) { this.messageStore.put(msg); this._interactions.remember(msg); this._disappearing.note(msg); }
  }

  /** Runs something SendGuard caps by day, in the line's queue. It counts only if it worked. */
  private _act<T>(action: GuardedAction, method: OptionalMethod, wait: number | boolean, fn: (conn: Connection) => Promise<T>, count = 1): Promise<T> {
    const run = async () => {
      const conn = this._openConn(method);
      this.sendGuard?.checkAction({ lineId: this.id, action, count, connectedAt: this.connectedAt, linkedAt: this.linkedAt });
      const result = await fn(conn);
      this.sendGuard?.recordAction(this.id, action, count);
      this._guardStore?.touch();
      return result;
    };
    return this._waitingOut(wait, async () => (this.sendGuard ? this.sendGuard.enqueue(this.id, run) : run()));
  }

  // ---- polls and events ---------------------------------------------------

  /**
   * Sends a poll. Votes arrive decrypted in `pollVote`, and `poll(id)` has the
   * count at any time, also after a restart.
   */
  sendPoll(chat: string, question: string, options: string[], { multiple = false, ...opts }: PollOptions = {}): Promise<WaMessage | undefined> {
    const name = String(question ?? '').trim();
    if (!name) throw new TypeError('sendPoll: the poll needs a question');
    if (!Array.isArray(options)) throw new TypeError('sendPoll: options must be a list of texts');
    const values = options.map((o) => String(o).trim());
    if (values.length < POLL_OPTIONS.min || values.length > POLL_OPTIONS.max) throw new TypeError(`sendPoll: a poll has ${POLL_OPTIONS.min} to ${POLL_OPTIONS.max} options`);
    if (values.some((v) => !v) || new Set(values).size !== values.length) throw new TypeError('sendPoll: options must be different and not empty');
    return this.send(chat, { poll: { name, values, selectableCount: multiple ? 0 : 1 } }, opts);
  }

  /** The count of a poll this line sent or received (its message or id). The last 500 polls and events are kept. */
  poll(poll: string | WaMessage | undefined): PollState | undefined { return this._interactions.poll(idOf(poll)); }

  /** Invites to an event. Answers arrive in `eventAnswer`; `event(id)` has who goes. */
  sendEvent(chat: string, details: EventDetails, opts: ExtraSendOptions = {}): Promise<WaMessage | undefined> {
    const { name, start, end, description, location, call, guests, remindMinutes } = details ?? {};
    if (!name?.trim()) throw new TypeError('sendEvent: the event needs a name');
    const valid = (d: unknown): d is Date => d instanceof Date && !Number.isNaN(d.getTime());
    if (!valid(start) || (end !== undefined && !valid(end))) throw new TypeError('sendEvent: start and end are Date objects');
    if (end && end <= start) throw new TypeError('sendEvent: the event ends before it starts');
    if (remindMinutes !== undefined && !(remindMinutes >= 0)) throw new TypeError('sendEvent: remindMinutes is 0 or more');
    const place = typeof location === 'string' ? { name: location }
      : location && { name: location.name, address: location.address, degreesLatitude: location.latitude, degreesLongitude: location.longitude };
    return this.send(chat, {
      event: {
        name: name.trim(), startDate: start, ...(end ? { endDate: end } : {}), ...(description ? { description } : {}), ...(place ? { location: place } : {}),
        ...(call ? { call } : {}), extraGuestsAllowed: !!guests, ...(remindMinutes !== undefined ? { reminderOffsetSec: Math.round(remindMinutes * 60) } : {})
      }
    }, opts);
  }

  /** Who answered an event this line sent or received. */
  event(event: string | WaMessage | undefined): EventState | undefined { return this._interactions.event(idOf(event)); }

  // ---- scheduled messages -------------------------------------------------

  /**
   * Leaves a text, an image or a video with WhatsApp, to be posted at `when`
   * even if this process is not running then.
   */
  async schedule(chat: string, content: string | Record<string, any>, when: Date, { sendOptions, ...opts }: ExtraSendOptions = {}): Promise<ScheduledMessage> {
    if (!(when instanceof Date) || !(when.getTime() > Date.now())) throw new TypeError('schedule: when must be a Date in the future');
    const body = typeof content === 'string' ? { text: content } : content;
    if (!['text', 'image', 'video'].some((k) => body?.[k]) || body.viewOnce) throw new TypeError('schedule: only a text, an image or a video can be scheduled');
    this._openConn('unschedule'); // a transport that cannot schedule would send it now
    const seconds = Math.floor(when.getTime() / 1000);
    const msg = await this.send(chat, body, { ...opts, typing: false, sendOptions: { ...sendOptions, scheduledTimestamp: seconds } });
    const id = msg?.key.id;
    if (!id) throw new Error('The transport returned no message');
    const text = body.text ?? body.caption;
    this._interactions.addScheduled({ id, chat: msg.key.remoteJid ?? toJid(chat), at: seconds * 1000, confirmed: false, revealKeyId: String(msg.revealKeyId), participant: msg.key.participant ?? null, ...(text != null ? { text: String(text) } : {}) });
    try {
      await new SentMessage(this, msg).waitForAck('server_ack', { timeout: 20_000 });
      this._interactions.confirmScheduled(id);
    } catch (err) {
      if (!(err instanceof TimeoutError)) {
        this._interactions.dropScheduled(id);
        throw err instanceof AckError && err.serverError === SCHEDULE_LIMIT ? lineError('SCHEDULE_LIMIT', 'This chat already has as many scheduled messages as WhatsApp allows') : err;
      }
    }
    const { revealKeyId: _key, participant: _p, ...scheduled } = this._interactions.getScheduled(id) ?? { id, chat, at: seconds * 1000, confirmed: true, revealKeyId: '' };
    return scheduled;
  }

  /** What this line scheduled and has not been posted yet, soonest first. Not what was scheduled from the phone. */
  scheduled(): ScheduledMessage[] { return this._interactions.listScheduled(); }

  /** Cancels a message scheduled with `schedule()`. */
  async unschedule(scheduled: string | Pick<ScheduledMessage, 'id'>): Promise<void> {
    const id = typeof scheduled === 'string' ? scheduled : scheduled?.id;
    const s = this._interactions.getScheduled(id);
    if (!s || s.at <= Date.now()) throw lineError('NOT_SCHEDULED', 'This line has no pending scheduled message with that id');
    await this._openConn('unschedule').unschedule!(s.chat, { id, ...(s.participant ? { participant: s.participant } : {}) }, s.revealKeyId);
    this._interactions.dropScheduled(id);
  }

  // ---- acting on a message --------------------------------------------------

  /** Reacts to a message; an empty emoji takes the reaction back. */
  async react(msg: Pick<WaMessage, 'key'>, emoji: string): Promise<void> { await this._about(msg, 'react', (key) => ({ react: { text: emoji, key } })); }

  /**
   * Makes the messages of a chat (or a group, if this account may) disappear
   * after a while. What the line sends follows the chat's time by itself,
   * whoever set it.
   */
  async setDisappearing(chat: string, time: DisappearingTime, opts: SendOptions = {}): Promise<void> {
    if (!Object.hasOwn(DISAPPEARING, time)) throw new TypeError(`setDisappearing: time must be ${Object.keys(DISAPPEARING).join(', ')}`);
    await this.send(chat, { disappearingMessagesInChat: DISAPPEARING[time] }, { typing: false, ...opts });
  }

  /** Changes the text of a message this account sent. WhatsApp allows it for 15 minutes. */
  async edit(msg: Pick<WaMessage, 'key'>, text: string): Promise<void> {
    if (!msg?.key?.fromMe) throw new TypeError('edit: only messages of this account can be edited');
    if (!text) throw new TypeError('edit: write the new text');
    await this._about(msg, 'edit', (key) => ({ text, edit: key }));
  }

  /** Deletes a message for everybody: one of this account, or anybody's in a group it administers. */
  async delete(msg: Pick<WaMessage, 'key'>): Promise<void> {
    if (!msg?.key?.fromMe && !msg?.key?.remoteJid?.endsWith('@g.us')) throw new TypeError('delete: in a private chat only messages of this account can be deleted for everybody');
    await this._about(msg, 'delete', (key) => ({ delete: key }));
  }

  /** Pins a message for everybody in the chat, for 1, 7 or 30 days. */
  async pin(msg: Pick<WaMessage, 'key'>, { days = 7 }: { days?: 1 | 7 | 30 } = {}): Promise<void> {
    if (![1, 7, 30].includes(days)) throw new TypeError('pin: days is 1, 7 or 30');
    await this._about(msg, 'pin', (key) => ({ pin: key, type: 1, time: days * 86400 }));
  }

  async unpin(msg: Pick<WaMessage, 'key'>): Promise<void> { await this._about(msg, 'unpin', (key) => ({ pin: key, type: 2 })); }

  /** Acts on a message that is already in the chat: SendGuard has nothing to say. */
  private async _about(msg: Pick<WaMessage, 'key'>, method: string, content: (key: MessageKey) => Record<string, any>): Promise<void> {
    const { remoteJid, id, fromMe, participant } = msg?.key ?? {};
    if (!remoteJid || !id) throw new TypeError(`${method}: pass a message, from the message event or returned by send()`);
    if (remoteJid === STATUS_JID) throw new TypeError(`${method}: not available for statuses`);
    if (!this._conn || this.state !== 'open') throw lineError('LINE_OFFLINE', 'The line is not connected');
    this._noteSent(await this._conn.send(remoteJid, content({ remoteJid, id, fromMe: !!fromMe, ...(participant ? { participant } : {}) })));
  }

  /**
   * Votes in a poll, somebody else's or its own. `options` is the whole choice:
   * it replaces the previous vote, and an empty list takes it back.
   * @param poll the message with the poll, or its id
   */
  async vote(poll: string | WaMessage, options: string | string[]): Promise<void> {
    const chosen = [...new Set(typeof options === 'string' ? [options] : options)];
    const o = this._answerable(poll, 'vote');
    if (!o.options) throw new TypeError('vote: that message is not a poll');
    const wrong = chosen.find((name) => !o.options!.includes(name));
    if (wrong !== undefined) throw new TypeError(`vote: "${wrong}" is not in the poll (${o.options.join(', ')})`);
    if (chosen.length > 1 && !o.multiple) throw new TypeError('vote: the poll takes one option');
    await this._answer(o, (key, messageSecret) => ({ pollVote: { key, selectedOptions: chosen, messageSecret } }), { hashes: chosen.map(optionHash) });
  }

  /**
   * Says whether this account goes to an event.
   * @param event the message with the event, or its id
   */
  async answerEvent(event: string | WaMessage, response: EventAnswer): Promise<void> {
    if (!['going', 'notGoing', 'maybe'].includes(response)) throw new TypeError("answerEvent: the answer is 'going', 'notGoing' or 'maybe'");
    const o = this._answerable(event, 'answerEvent');
    if (o.options) throw new TypeError('answerEvent: that message is a poll');
    await this._answer(o, (key, messageSecret) => ({ eventResponse: { key, response, messageSecret } }), { response });
  }

  private _answerable(msg: string | WaMessage, method: string): Original {
    const o = this._interactions.original(idOf(msg));
    if (!o) throw lineError('NOT_FOUND', `${method}: this line has not seen that message, or it was too long ago`);
    return o;
  }

  /** An answer travels sealed with the secret of the original, in its chat. It is counted once sent. */
  private async _answer(o: Original, content: (key: MessageKey, secret: Buffer) => Record<string, any>, value: { hashes?: string[]; response?: EventAnswer }): Promise<void> {
    if (!this._conn || this.state !== 'open') throw lineError('LINE_OFFLINE', 'The line is not connected');
    const key: MessageKey = { ...o.author, remoteJid: o.chat, id: o.id, fromMe: !o.author };
    const messageId = newMessageId();
    this._ownIds.add(messageId); // the engine echoes it: it is not a vote from the phone
    this._noteSent(await this._conn.send(o.chat, content(key, Buffer.from(o.secret, 'base64')), { messageId }));
    const me = this._person({ key: { fromMe: true } });
    this._interactions.answer(o, me, Math.max(Date.now(), (o.answers[me.phone ?? me.id]?.at ?? 0) + 1), value);
  }

  // ---- usernames ------------------------------------------------------------

  /**
   * The JID behind a username, or null if nobody has it. `send('@ana', …)`
   * does this for you. Fails with `USERNAME_KEY` if the account asks for a key
   * and `key` is missing or wrong.
   */
  async findUser(username: string, { key }: { key?: string } = {}): Promise<{ id: string; username: string } | null> {
    const name = String(username ?? '').replace(/^@/, '').toLowerCase();
    if (!/^[a-z0-9_.]{3,35}$/.test(name)) throw new TypeError(`findUser: "${username}" is not a username`);
    const known = this._usernames.get(name);
    if (known && Date.now() - known.at < 60 * 60 * 1000) return { id: known.id, username: name };
    const found = await this._openConn('findUsername').findUsername!(name, key);
    if (!found) return null;
    if ('keyRequired' in found) throw lineError('USERNAME_KEY', `@${name} asks for a key: findUser('@${name}', { key })`);
    if (this._usernames.size >= 1000) this._usernames.delete(this._usernames.keys().next().value as string);
    this._usernames.set(name, { id: found.id, at: Date.now() });
    return { id: found.id, username: name };
  }

  private async _byUsername(username: string): Promise<string> {
    const user = await this.findUser(username);
    if (!user) throw lineError('USERNAME_NOT_FOUND', `Nobody has the username ${username}`);
    return user.id;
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

  /** The groups this account is in. */
  groups(): Promise<GroupInfo[]> { return this._withGroup('groups', (c) => c.groups!()); }
  groupInfo(id: string): Promise<GroupInfo> { return this._withGroup('groupInfo', (c) => c.groupInfo!(id)); }
  renameGroup(id: string, subject: string): Promise<void> { return this._withGroup('renameGroup', (c) => c.renameGroup!(id, subject)); }
  describeGroup(id: string, description: string): Promise<void> { return this._withGroup('setGroupDescription', (c) => c.setGroupDescription!(id, description)); }
  leaveGroup(id: string): Promise<void> { return this._withGroup('leaveGroup', (c) => c.leaveGroup!(id)); }

  /** Joins with an invite link or code. Undefined: an admin has to approve it first. */
  joinGroup(link: string): Promise<string | undefined> {
    const code = String(link ?? '').trim().replace(/^(https?:\/\/)?chat\.whatsapp\.com\/(invite\/)?/i, '').split(/[?#/]/)[0]!;
    if (!/^[\w-]{10,}$/.test(code)) throw new TypeError(`joinGroup: "${link}" is not an invite link`);
    return this._withGroup('joinGroup', (c) => c.joinGroup!(code));
  }

  /** Adds people to a group this account administers. Look at `notAdded`. */
  async addToGroup(id: string, people: string[], { wait = false }: { wait?: number | boolean } = {}): Promise<AddedMembers> {
    const jids = this._people(people, 'addToGroup');
    if (!jids.length) throw new TypeError('addToGroup: add at least one person');
    return this._act('member', 'updateGroupMembers', wait, async (conn) => {
      const results = await conn.updateGroupMembers!(id, jids, 'add');
      return { added: results.filter((r) => r.code === '200').map((r) => r.id), notAdded: results.filter((r) => r.code !== '200') };
    }, jids.length);
  }

  removeFromGroup(id: string, people: string[]): Promise<void> { return this._changeMembers(id, people, 'remove', 'removeFromGroup'); }
  makeAdmin(id: string, people: string[]): Promise<void> { return this._changeMembers(id, people, 'promote', 'makeAdmin'); }
  removeAdmin(id: string, people: string[]): Promise<void> { return this._changeMembers(id, people, 'demote', 'removeAdmin'); }

  private async _changeMembers(id: string, people: string[], action: 'remove' | 'promote' | 'demote', method: string): Promise<void> {
    const jids = this._people(people, method);
    if (!jids.length) throw new TypeError(`${method}: say who`);
    const failed = (await this._openConn('updateGroupMembers').updateGroupMembers!(id, jids, action)).filter((r) => r.code !== '200');
    if (failed.length) throw Object.assign(lineError('GROUP_CHANGE_FAILED', `${method}: WhatsApp refused ${failed.map((f) => `${f.id} (${f.code})`).join(', ')}`), { failed });
  }

  private async _withGroup<T>(method: OptionalMethod, fn: (conn: Connection) => Promise<T>): Promise<T> { return fn(this._openConn(method)); }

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
    if (chat.startsWith('@')) throw new TypeError(`chat: look the username up first: line.chat((await line.findUser('${chat}')).id)`);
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

  /**
   * Goes on linking an account that has a passkey, with what the browser gave
   * for the `passkey` event (its JSON, as text or parsed). Throws
   * `INVALID_PASSKEY` if it is not a good answer; another one can be sent.
   */
  async answerPasskey(answer: string | object): Promise<void> { await this._linking('answerPasskey').answerPasskey!(answer); }

  /** The phone shows the code of `passkeyCode`: finishes linking. */
  async confirmPasskey(): Promise<void> { await this._linking('confirmPasskey').confirmPasskey!(); }

  private _linking(method: 'answerPasskey' | 'confirmPasskey'): Connection {
    if (!this._conn) throw lineError('NO_PASSKEY_REQUEST', 'WhatsApp is not waiting for a passkey: the link was dropped, start again');
    if (!this._conn[method]) throw lineError('NOT_SUPPORTED', `The transport "${this.transport.name}" does not support passkeys`);
    return this._conn;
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
    this._outbox.pause();
    await Promise.all([this._guardStore?.flush(), this._interactionsFile.flush(), this._disappearingFile.flush(), this._metaFile.flush()]);
    await this._storage.settle();
  }

  /** Forgets what was about to be saved, before the session is deleted. */
  private async _discardState(): Promise<void> {
    await Promise.all([this._guardStore?.discard(), this._interactionsFile.discard(), this._disappearingFile.discard(), this._metaFile.discard()]);
  }

  /** Unlinks the device and deletes the session. */
  async logout(): Promise<void> {
    this._manualLogout = true;
    if (this._conn) await this._conn.logout().catch(() => {});
    this._clearTimer();
    this._gen++;
    this._teardown();
    this._conn = null;
    await this._discardState();
    this._interactions.restore({ v: 1 });
    await this._outbox.clear(lineError('LOGGED_OUT', 'The line was unlinked before sending it'));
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
