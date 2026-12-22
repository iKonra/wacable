/**
 * Outgoing-message guard: rules that make a line send like a person.
 *
 * Sending behaviour is what WhatsApp watches most in an unofficial client.
 * Every send passes `check()` before touching the socket:
 *
 *  - Replies only: no writing to someone who has not written to the line in
 *    the last 7 days (no cold messages, no lists).
 *  - Human pace: one send at a time per line, random pause between sends,
 *    "typing…" proportional to the text length (`enqueue`, `typingDurationMs`).
 *  - Caps: per chat (bursts), per line per minute and per day.
 *  - Unanswered: after several messages with no reply, stop until the contact
 *    writes back (insisting is what generates reports).
 *  - Broadcast: the same text or file to many chats in minutes is blocked.
 *  - Warm-up: no sending right after connecting (longer after a new QR).
 *  - New-link ramp: lower caps the first days after pairing.
 *  - Server rejections: a restriction code (463) puts the line in reduced
 *    mode, for as long as the server says once it answers (`setRestriction`);
 *    several rejections in a row pause it. Insisting after a rejection
 *    is what turns a warning into a ban.
 *  - Past the daily cap the line keeps answering, one message every few
 *    seconds, so nobody is left waiting (`LINE_PACED` with `retryInMs`).
 *
 *  - Statuses and new groups have a daily cap of their own (`checkAction`).
 *
 * Blocks that lift by themselves carry `retryInMs`, so callers can queue the
 * message and send it later automatically.
 *
 * What lasts hours or days (daily cap, unanswered counters, restrictions) is
 * kept by each Line next to its session (guard-store.ts). `snapshot()` /
 * `restore()` are there to keep it somewhere else.
 */
import crypto from 'node:crypto';

export interface SendLimits {
  replyWindowMs: number;
  perLinePerMinute: number;
  perLinePerDay: number;
  perChatBurst: number;
  perChatBurstWindowMs: number;
  maxUnanswered: number;
  broadcastChats: number;
  broadcastWindowMs: number;
  broadcastMinLength: number;
  mediaBroadcastChats: number;
  stickerBroadcastChats: number;
  /** after a NEW pairing */
  warmupMs: number;
  /** after a reconnect of an existing session */
  reconnectWarmupMs: number;
  freshLinkMs: number;
  maxTextLength: number;
  /** [days since pairing, per day, per minute] */
  newLinkRamp: ReadonlyArray<readonly [number, number, number]>;
  restrictedReplyWindowMs: number;
  restrictedPerDay: number;
  restrictedPerMinute: number;
  overflowGapMs: { waiting: number; followUp: number };
  overflowRestrictedGapMs: { waiting: number; followUp: number };
  overflowBusyChats: number;
  overflowSlotTtlMs: number;
  restrictedHoldMs: number;
  rejectionWindowMs: number;
  rejectionMax: number;
  rejectionCooldownMs: number;
  restrictionCodes: string[];
  /** statuses posted per day */
  statusesPerDay: number;
  /** groups created per day */
  groupsPerDay: number;
  /** people added to existing groups per line per day: adding strangers gets a number reported */
  groupAddsPerDay: number;
}

/** What is limited by day and not by contact. */
export type GuardedAction = 'status' | 'group' | 'member';

export const DEFAULT_LIMITS: Readonly<SendLimits> = Object.freeze<SendLimits>({
  replyWindowMs: 7 * 24 * 60 * 60 * 1000,
  perLinePerMinute: 20,
  perLinePerDay: 700,
  perChatBurst: 8,
  perChatBurstWindowMs: 60 * 1000,
  maxUnanswered: 8,
  broadcastChats: 15,
  broadcastWindowMs: 10 * 60 * 1000,
  broadcastMinLength: 25,
  mediaBroadcastChats: 10,
  stickerBroadcastChats: 25,
  warmupMs: 2 * 60 * 1000,
  reconnectWarmupMs: 30 * 1000,
  freshLinkMs: 10 * 60 * 1000,
  maxTextLength: 4000,
  newLinkRamp: [[1, 250, 10], [2, 300, 14], [4, 500, 18]],
  restrictedReplyWindowMs: 24 * 60 * 60 * 1000,
  restrictedPerDay: 150,
  restrictedPerMinute: 8,
  overflowGapMs: { waiting: 5000, followUp: 10000 },
  overflowRestrictedGapMs: { waiting: 8000, followUp: 15000 },
  overflowBusyChats: 4,
  overflowSlotTtlMs: 2 * 60 * 1000,
  restrictedHoldMs: 60 * 60 * 1000,
  rejectionWindowMs: 10 * 60 * 1000,
  rejectionMax: 3,
  rejectionCooldownMs: 15 * 60 * 1000,
  restrictionCodes: ['463'],
  statusesPerDay: 30,
  groupsPerDay: 5,
  groupAddsPerDay: 50
});

const DAY = 24 * 60 * 60 * 1000;

export type SendBlockCode =
  | 'LINE_AT_RISK' | 'LINE_OFFLINE' | 'LINE_WARMUP' | 'LINE_COOLDOWN' | 'NOT_A_REPLY' | 'LINE_RESTRICTED'
  | 'TOO_LONG' | 'LINE_RATE' | 'CHAT_BURST' | 'UNANSWERED' | 'BROADCAST' | 'LINE_PACED' | 'DAILY_LIMIT';

export class SendBlockedError extends Error {
  code: SendBlockCode;
  retryInMs?: number;

  constructor(code: SendBlockCode, message: string, retryInMs?: number) {
    super(message);
    this.name = 'SendBlockedError';
    this.code = code;
    if (retryInMs && retryInMs > 0) this.retryInMs = Math.ceil(retryInMs);
  }
}

const sha1 = (x: crypto.BinaryLike) => crypto.createHash('sha1').update(x).digest('hex');
export const textFingerprint = (text: string | null | undefined): string => sha1(String(text || '').toLowerCase().replace(/\s+/g, ' ').trim());
/** WhatsApp sees the hash of the uploaded file: the same file to many chats looks like a broadcast. */
export const mediaFingerprint = (buffer: crypto.BinaryLike): string => 'media:' + sha1(buffer);

function prune(arr: number[], olderThan: number): void { while (arr.length && arr[0]! < olderThan) arr.shift(); }
function jitter(base: number, pct: number, random = Math.random): number { const d = base * pct; return Math.round(base - d + random() * 2 * d); }

/** How long to show "typing…"/"recording…" before sending. */
export function typingDurationMs(kind: string, text?: string | null, random = Math.random): number {
  if (kind === 'text') return Math.min(7000, Math.max(1100, jitter(900 + String(text || '').length * 45, 0.25, random)));
  if (kind === 'audio') return jitter(2200, 0.3, random);
  if (kind === 'sticker') return jitter(900, 0.35, random);
  return jitter(1500, 0.3, random);
}

interface LineState {
  sends: number[];
  chatSends: Map<string, number[]>;
  prints: Map<string, Map<string, number>>;
  unanswered: Map<string, number>;
  lastIn: Map<string, number>;
  queue: Promise<unknown>;
  lastSendAt: number;
  rejections: number[];
  restrictedUntil: number;
  cooldownUntil: number;
  slots: Map<string, number>;
  actions: Record<GuardedAction, number[]>;
}

export interface EffectiveLimits { perDay: number; perMinute: number; ramp: boolean; restricted: boolean }

export interface SendCheckContext {
  lineId: string;
  chat: string;
  connectedAt: number;
  linkedAt?: number;
  banned?: boolean;
  text?: string | null;
  kind?: string;
  mediaHash?: string;
  /** defaults to what recordIncoming saw */
  lastInAt?: number | string | Date | null;
  lastDirection?: 'in' | 'out';
  /** the only line available: no daily cap */
  solo?: boolean;
  dailyBonus?: number;
  restrictedUntil?: number;
  now?: number;
}

export interface SendGuardSnapshot {
  v: 1;
  at: number;
  lines: Record<string, { sends: number[]; unanswered: Record<string, number>; lastIn: Record<string, number>; restrictedUntil: number; cooldownUntil: number; actions?: Partial<Record<GuardedAction, number[]>> }>;
}

export class SendGuard {
  limits: SendLimits;
  private _random: () => number;
  private _sleep: (ms: number) => Promise<void>;
  private _lines = new Map<string, LineState>();

  constructor({ limits = {}, random = Math.random, sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms)) }: {
    limits?: Partial<SendLimits>; random?: () => number; sleep?: (ms: number) => Promise<void>;
  } = {}) {
    this.limits = { ...DEFAULT_LIMITS, ...limits };
    this._random = random;
    this._sleep = sleep;
  }

  private _state(lineId: string): LineState {
    let s = this._lines.get(lineId);
    if (!s) {
      s = { sends: [], chatSends: new Map(), prints: new Map(), unanswered: new Map(), lastIn: new Map(), queue: Promise.resolve(), lastSendAt: 0, rejections: [], restrictedUntil: 0, cooldownUntil: 0, slots: new Map(), actions: { status: [], group: [], member: [] } };
      this._lines.set(lineId, s);
    }
    return s;
  }

  private _fingerprints({ text, mediaHash, kind }: { text?: string | null; mediaHash?: string; kind?: string }) {
    const L = this.limits;
    const out: { fp: string; max: number; kind: 'text' | 'media' }[] = [];
    if (text && String(text).trim().length >= L.broadcastMinLength) out.push({ fp: textFingerprint(text), max: L.broadcastChats, kind: 'text' });
    if (mediaHash) out.push({ fp: mediaHash, max: kind === 'sticker' ? L.stickerBroadcastChats : L.mediaBroadcastChats, kind: 'media' });
    return out;
  }

  private _baseLimits(linkedAt: number | undefined, now: number): Omit<EffectiveLimits, 'restricted'> {
    const L = this.limits;
    if (linkedAt) {
      const days = (now - linkedAt) / DAY;
      for (const [maxDays, perDay, perMinute] of L.newLinkRamp) {
        if (days >= 0 && days < maxDays) return { perDay, perMinute, ramp: true };
      }
    }
    return { perDay: L.perLinePerDay, perMinute: L.perLinePerMinute, ramp: false };
  }

  /** Caps that apply right now (ramp, bonus, restriction). */
  effectiveLimits({ lineId, linkedAt, restrictedUntil = 0, dailyBonus = 0, solo = false, now = Date.now() }: {
    lineId: string; linkedAt?: number; restrictedUntil?: number; dailyBonus?: number; solo?: boolean; now?: number;
  }): EffectiveLimits {
    const L = this.limits;
    const s = this._state(lineId);
    prune(s.sends, now - DAY);
    if (solo) return { perDay: Infinity, perMinute: L.perLinePerMinute, ramp: false, restricted: false };
    const restricted = Math.max(Number(restrictedUntil) || 0, s.restrictedUntil) > now;
    let lim = this._baseLimits(linkedAt, now);
    const bonus = Math.floor(Number(dailyBonus) || 0);
    if (bonus > 0) lim = { ...lim, perDay: lim.perDay + bonus };
    if (restricted) lim = { ...lim, perDay: Math.min(lim.perDay, L.restrictedPerDay), perMinute: Math.min(lim.perMinute, L.restrictedPerMinute) };
    return { ...lim, restricted };
  }

  /** ms left before the line may send after connecting (0 = may send). */
  warmupRemainingMs({ connectedAt, linkedAt, now = Date.now() }: { connectedAt?: number; linkedAt?: number; now?: number }): number {
    if (!connectedAt) return 0;
    const L = this.limits;
    const fresh = linkedAt && connectedAt - linkedAt < L.freshLinkMs;
    return Math.max(0, connectedAt + (fresh ? L.warmupMs : L.reconnectWarmupMs) - now);
  }

  /**
   * Throws SendBlockedError if the send is not allowed. Does not record it
   * (call `recordSend` once it went out).
   */
  check(ctx: SendCheckContext): true {
    const L = this.limits;
    const now = ctx.now || Date.now();
    if (ctx.banned) throw new SendBlockedError('LINE_AT_RISK', 'The line is flagged as at risk of a ban; sending is paused.');
    if (!ctx.connectedAt) throw new SendBlockedError('LINE_OFFLINE', 'The line is not connected.');
    const warm = this.warmupRemainingMs({ connectedAt: ctx.connectedAt, linkedAt: ctx.linkedAt, now });
    if (warm > 0) throw new SendBlockedError('LINE_WARMUP', 'The connection just (re)started; the message will go out shortly.', warm);
    const s = this._state(ctx.lineId);
    if (s.cooldownUntil > now) throw new SendBlockedError('LINE_COOLDOWN', 'WhatsApp rejected several sends in a row; the line is paused to avoid a harsher penalty.', s.cooldownUntil - now);

    const lastInRaw = ctx.lastInAt !== undefined ? ctx.lastInAt : s.lastIn.get(ctx.chat);
    const lastIn = lastInRaw ? new Date(lastInRaw).getTime() : 0;
    if (!lastIn || now - lastIn > L.replyWindowMs) throw new SendBlockedError('NOT_A_REPLY', 'Only contacts who wrote to this line in the last 7 days can be messaged.');

    const lim = this.effectiveLimits({ ...ctx, now });
    if (lim.restricted && ctx.lastDirection !== 'in' && now - lastIn > L.restrictedReplyWindowMs) {
      const until = Math.max(Number(ctx.restrictedUntil) || 0, s.restrictedUntil);
      throw new SendBlockedError('LINE_RESTRICTED', 'WhatsApp restricted this line; only contacts who wrote in the last 24 h can be answered.', until - now);
    }
    if (ctx.text !== undefined && String(ctx.text).length > L.maxTextLength) throw new SendBlockedError('TOO_LONG', 'The message is too long; split it.');

    const lastMinute = s.sends.filter((t) => t >= now - 60000);
    if (lastMinute.length >= lim.perMinute) {
      const freeAt = lastMinute[lastMinute.length - lim.perMinute]! + 60000;
      throw new SendBlockedError('LINE_RATE', 'Too many messages per minute on this line.', Math.max(1000, freeAt - now));
    }
    const chatSends = s.chatSends.get(ctx.chat) || [];
    prune(chatSends, now - L.perChatBurstWindowMs);
    if (chatSends.length >= L.perChatBurst) {
      throw new SendBlockedError('CHAT_BURST', 'Too many messages in a row to this contact.', Math.max(1000, chatSends[0]! + L.perChatBurstWindowMs - now));
    }
    if ((s.unanswered.get(ctx.chat) || 0) >= L.maxUnanswered) {
      throw new SendBlockedError('UNANSWERED', 'The contact has not answered the last messages; wait for a reply.');
    }
    for (const { fp, max, kind } of this._fingerprints(ctx)) {
      const entry = s.prints.get(fp);
      if (!entry) continue;
      for (const [chat, t] of entry) if (t < now - L.broadcastWindowMs) entry.delete(chat);
      if (!entry.has(ctx.chat) && entry.size >= max) {
        throw new SendBlockedError('BROADCAST', kind === 'media'
          ? 'The same file went to many contacts in a few minutes; that looks like a broadcast.'
          : 'The same text went to many contacts in a few minutes; vary the message.');
      }
    }
    if (s.sends.length >= lim.perDay) this._paceOverflow(ctx, s, lim, now);
    return true;
  }

  // Past the daily cap: one message every few seconds. Each chat takes a slot
  // and keeps it across retries, so no chat is always last.
  private _paceOverflow(ctx: SendCheckContext, s: LineState, lim: EffectiveLimits, now: number): void {
    const L = this.limits;
    for (const [chat, at] of s.slots) if (now - at > L.overflowSlotTtlMs) s.slots.delete(chat);
    let at = s.slots.get(ctx.chat);
    if (at === undefined) {
      const gaps = lim.restricted ? L.overflowRestrictedGapMs : L.overflowGapMs;
      const waiting = !s.unanswered.get(ctx.chat);
      const gap = waiting || s.slots.size >= L.overflowBusyChats ? gaps.waiting : gaps.followUp;
      const last = Math.max(s.lastSendAt, ...s.slots.values());
      at = Math.max(now, last ? last + gap : 0);
      s.slots.set(ctx.chat, at);
    }
    if (at > now) throw new SendBlockedError('LINE_PACED', 'The line sent many messages today and slows down to protect itself.', at - now);
  }

  /** A message went out (from this process or, with `external`, from the phone). */
  recordSend({ lineId, chat, text, mediaHash, kind = 'text', now = Date.now(), external = false }: {
    lineId: string; chat: string; text?: string | null; mediaHash?: string; kind?: string; now?: number; external?: boolean;
  }): void {
    const s = this._state(lineId);
    s.sends.push(now);
    s.lastSendAt = now;
    if (!external) s.slots.delete(chat);
    const cs = s.chatSends.get(chat) || [];
    cs.push(now);
    s.chatSends.set(chat, cs);
    s.unanswered.set(chat, (s.unanswered.get(chat) || 0) + 1);
    for (const { fp } of this._fingerprints({ text, mediaHash, kind })) {
      if (!s.prints.has(fp)) s.prints.set(fp, new Map());
      s.prints.get(fp)!.set(chat, now);
    }
    if (s.prints.size > 500) {
      for (const [fp, entry] of s.prints) {
        for (const [c, t] of entry) if (t < now - this.limits.broadcastWindowMs) entry.delete(c);
        if (!entry.size) s.prints.delete(fp);
      }
    }
  }

  /**
   * `check()` for posting a status or creating a group: the line's own state
   * and a daily cap. The rules about contacts do not apply.
   */
  checkAction({ lineId, action, count = 1, connectedAt, linkedAt, now = Date.now() }: { lineId: string; action: GuardedAction; count?: number; connectedAt: number; linkedAt?: number; now?: number }): true {
    if (!connectedAt) throw new SendBlockedError('LINE_OFFLINE', 'The line is not connected.');
    const warm = this.warmupRemainingMs({ connectedAt, linkedAt, now });
    if (warm > 0) throw new SendBlockedError('LINE_WARMUP', 'The connection just (re)started; try again shortly.', warm);
    const s = this._state(lineId);
    if (s.cooldownUntil > now) throw new SendBlockedError('LINE_COOLDOWN', 'WhatsApp rejected several sends in a row; the line is paused to avoid a harsher penalty.', s.cooldownUntil - now);
    if (action !== 'status' && s.restrictedUntil > now) throw new SendBlockedError('LINE_RESTRICTED', 'WhatsApp restricted this line; creating groups or adding people now would make it worse.', s.restrictedUntil - now);
    const done = s.actions[action];
    prune(done, now - DAY);
    const [max, what] = { status: [this.limits.statusesPerDay, 'statuses'], group: [this.limits.groupsPerDay, 'new groups'], member: [this.limits.groupAddsPerDay, 'people added to groups'] }[action] as [number, string];
    if (done.length + count > max) {
      // no use in waiting when it would not fit in a whole day either
      const freeAt = count <= max ? done[done.length + count - max - 1]! + DAY : 0;
      throw new SendBlockedError('DAILY_LIMIT', `This line reached its limit of ${max} ${what} per day.`, ...(freeAt ? [freeAt - now] : []));
    }
    return true;
  }

  /** A status was posted or a group created. */
  recordAction(lineId: string, action: GuardedAction, count = 1, now = Date.now()): void {
    const s = this._state(lineId);
    for (let i = 0; i < count; i++) s.actions[action].push(now);
    s.lastSendAt = now;
  }

  /** The contact wrote: resets "unanswered" and opens the reply window. */
  recordIncoming(lineId: string, chat: string, now = Date.now()): void {
    const s = this._state(lineId);
    s.unanswered.delete(chat);
    s.lastIn.set(chat, Math.max(now, s.lastIn.get(chat) || 0)); // offline messages come late
  }

  /** The server rejected a send (ack with an error code). */
  noteServerRejection(lineId: string, code: string | number, now = Date.now()): { restricted: boolean; cooldown: boolean } {
    const L = this.limits;
    const s = this._state(lineId);
    s.rejections = s.rejections.filter((t) => now - t < L.rejectionWindowMs);
    s.rejections.push(now);
    if (L.restrictionCodes.includes(String(code))) s.restrictedUntil = Math.max(s.restrictedUntil, now + L.restrictedHoldMs);
    if (s.rejections.length >= L.rejectionMax) {
      s.cooldownUntil = Math.max(s.cooldownUntil, now + L.rejectionCooldownMs);
      s.rejections = [];
    }
    return { restricted: s.restrictedUntil > now, cooldown: s.cooldownUntil > now };
  }

  /**
   * What the server says about the restriction. It replaces the hold assumed
   * after a 463: the exact end when active, nothing when the account is not
   * restricted (a 463 may only mean a missing token for that contact).
   */
  setRestriction(lineId: string, { active, until }: { active: boolean; until?: number }, now = Date.now()): number {
    const s = this._state(lineId);
    const end = until !== undefined && Number.isFinite(until) ? until : now + this.limits.restrictedHoldMs;
    s.restrictedUntil = active && end > now ? end : 0;
    return s.restrictedUntil;
  }

  /** Is there any state for this line yet? */
  has(lineId: string): boolean { return this._lines.has(lineId); }

  /** Until when (ms) the line is restricted or paused. 0 = normal. */
  restrictedUntil(lineId: string, now = Date.now()): number {
    const s = this._lines.get(lineId);
    if (!s) return 0;
    const until = Math.max(s.restrictedUntil, s.cooldownUntil);
    return until > now ? until : 0;
  }

  /** Runs `fn` with one send at a time per line and a human pause between sends. */
  enqueue<T>(lineId: string, fn: () => Promise<T> | T): Promise<T> {
    const s = this._state(lineId);
    const run = s.queue.then(async () => {
      const gap = 1200 + Math.floor(this._random() * 2300);
      const wait = s.lastSendAt ? s.lastSendAt + gap - Date.now() : 0;
      if (wait > 0) await this._sleep(wait);
      return fn();
    });
    s.queue = run.catch(() => {});
    return run;
  }

  typingDurationMs(kind: string, text?: string | null): number { return typingDurationMs(kind, text, this._random); }

  /** Serializable state worth surviving a restart (of one line, if given). */
  snapshot(now = Date.now(), only?: string): SendGuardSnapshot {
    const lines: SendGuardSnapshot['lines'] = {};
    for (const [lineId, s] of this._lines) {
      if (only !== undefined && lineId !== only) continue;
      prune(s.sends, now - DAY);
      lines[lineId] = {
        sends: s.sends.slice(),
        unanswered: Object.fromEntries(s.unanswered),
        lastIn: Object.fromEntries([...s.lastIn].filter(([, t]) => now - t < this.limits.replyWindowMs)),
        restrictedUntil: s.restrictedUntil,
        cooldownUntil: s.cooldownUntil,
        actions: { status: s.actions.status.filter((t) => now - t < DAY), group: s.actions.group.filter((t) => now - t < DAY), member: s.actions.member.filter((t) => now - t < DAY) }
      };
    }
    return { v: 1, at: now, lines };
  }

  restore(data: SendGuardSnapshot | null | undefined, now = Date.now()): number {
    if (!data || data.v !== 1 || !data.lines) return 0;
    let n = 0;
    for (const [lineId, d] of Object.entries(data.lines)) {
      const s = this._state(lineId);
      s.sends = (d.sends || []).filter((t) => now - t < DAY).sort((a, b) => a - b);
      s.lastSendAt = s.sends[s.sends.length - 1] || 0;
      s.unanswered = new Map(Object.entries(d.unanswered || {}));
      s.lastIn = new Map(Object.entries(d.lastIn || {}));
      s.restrictedUntil = Number(d.restrictedUntil) || 0;
      s.cooldownUntil = Number(d.cooldownUntil) || 0;
      for (const action of ['status', 'group', 'member'] as const) {
        s.actions[action] = (d.actions?.[action] || []).filter((t) => now - t < DAY).sort((a, b) => a - b);
      }
      n++;
    }
    return n;
  }
}
