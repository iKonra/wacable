'use strict';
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
 *    mode; several rejections in a row pause it. Insisting after a rejection
 *    is what turns a warning into a ban.
 *  - Past the daily cap the line keeps answering, one message every few
 *    seconds, so nobody is left waiting (`LINE_PACED` with `retryInMs`).
 *
 * Blocks that lift by themselves carry `retryInMs`, so callers can queue the
 * message and send it later automatically.
 *
 * State lives in memory; `snapshot()` / `restore()` let you persist what
 * lasts hours or days (daily cap, ramp, unanswered counters, restrictions).
 */

const crypto = require('crypto');

const DEFAULT_LIMITS = Object.freeze({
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
  warmupMs: 2 * 60 * 1000,          // after a NEW pairing
  reconnectWarmupMs: 30 * 1000,     // after a reconnect of an existing session
  freshLinkMs: 10 * 60 * 1000,
  maxTextLength: 4000,
  newLinkRamp: [[1, 250, 10], [2, 300, 14], [4, 500, 18]], // [days since pairing, per day, per minute]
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
  restrictionCodes: ['463']
});

const DAY = 24 * 60 * 60 * 1000;

class SendBlockedError extends Error {
  constructor(code, message, retryInMs) {
    super(message);
    this.name = 'SendBlockedError';
    this.code = code;
    if (retryInMs > 0) this.retryInMs = Math.ceil(retryInMs);
  }
}

const sha1 = (x) => crypto.createHash('sha1').update(x).digest('hex');
const textFingerprint = (text) => sha1(String(text || '').toLowerCase().replace(/\s+/g, ' ').trim());
/** WhatsApp sees the hash of the uploaded file: the same file to many chats looks like a broadcast. */
const mediaFingerprint = (buffer) => 'media:' + sha1(buffer);

function prune(arr, olderThan) { while (arr.length && arr[0] < olderThan) arr.shift(); }
function jitter(base, pct, random = Math.random) { const d = base * pct; return Math.round(base - d + random() * 2 * d); }

/** How long to show "typing…"/"recording…" before sending. */
function typingDurationMs(kind, text, random = Math.random) {
  if (kind === 'text') return Math.min(7000, Math.max(1100, jitter(900 + String(text || '').length * 45, 0.25, random)));
  if (kind === 'audio') return jitter(2200, 0.3, random);
  if (kind === 'sticker') return jitter(900, 0.35, random);
  return jitter(1500, 0.3, random);
}

class SendGuard {
  constructor({ limits = {}, random = Math.random, sleep = (ms) => new Promise((r) => setTimeout(r, ms)) } = {}) {
    this.limits = { ...DEFAULT_LIMITS, ...limits };
    this._random = random;
    this._sleep = sleep;
    this._lines = new Map();
  }

  _state(lineId) {
    let s = this._lines.get(lineId);
    if (!s) {
      s = { sends: [], chatSends: new Map(), prints: new Map(), unanswered: new Map(), lastIn: new Map(), queue: Promise.resolve(), lastSendAt: 0, rejections: [], restrictedUntil: 0, cooldownUntil: 0, slots: new Map() };
      this._lines.set(lineId, s);
    }
    return s;
  }

  _fingerprints({ text, mediaHash, kind }) {
    const L = this.limits;
    const out = [];
    if (text && String(text).trim().length >= L.broadcastMinLength) out.push({ fp: textFingerprint(text), max: L.broadcastChats, kind: 'text' });
    if (mediaHash) out.push({ fp: mediaHash, max: kind === 'sticker' ? L.stickerBroadcastChats : L.mediaBroadcastChats, kind: 'media' });
    return out;
  }

  _baseLimits(linkedAt, now) {
    const L = this.limits;
    if (linkedAt) {
      const days = (now - linkedAt) / DAY;
      for (const [maxDays, perDay, perMinute] of L.newLinkRamp) {
        if (days >= 0 && days < maxDays) return { perDay, perMinute, ramp: true };
      }
    }
    return { perDay: L.perLinePerDay, perMinute: L.perLinePerMinute, ramp: false };
  }

  /** Caps that apply right now (ramp, bonus, restriction). `solo` = the only line available: no daily cap. */
  effectiveLimits({ lineId, linkedAt, restrictedUntil = 0, dailyBonus = 0, solo = false, now = Date.now() }) {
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
  warmupRemainingMs({ connectedAt, linkedAt, now = Date.now() }) {
    if (!connectedAt) return 0;
    const L = this.limits;
    const fresh = linkedAt && connectedAt - linkedAt < L.freshLinkMs;
    return Math.max(0, connectedAt + (fresh ? L.warmupMs : L.reconnectWarmupMs) - now);
  }

  /**
   * Throws SendBlockedError if the send is not allowed. Does not record it
   * (call `recordSend` once it went out).
   * @param {object} ctx { lineId, chat, connectedAt, linkedAt?, banned?, text?, kind?, mediaHash?,
   *   lastInAt? (defaults to what recordIncoming saw), lastDirection?, solo?, dailyBonus?, restrictedUntil?, now? }
   */
  check(ctx) {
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
      throw new SendBlockedError('LINE_RESTRICTED', 'WhatsApp restricted this line; only contacts who wrote in the last 24 h can be answered.');
    }
    if (ctx.text !== undefined && String(ctx.text).length > L.maxTextLength) throw new SendBlockedError('TOO_LONG', 'The message is too long; split it.');

    const lastMinute = s.sends.filter((t) => t >= now - 60000);
    if (lastMinute.length >= lim.perMinute) {
      const freeAt = lastMinute[lastMinute.length - lim.perMinute] + 60000;
      throw new SendBlockedError('LINE_RATE', 'Too many messages per minute on this line.', Math.max(1000, freeAt - now));
    }
    const chatSends = s.chatSends.get(ctx.chat) || [];
    prune(chatSends, now - L.perChatBurstWindowMs);
    if (chatSends.length >= L.perChatBurst) {
      throw new SendBlockedError('CHAT_BURST', 'Too many messages in a row to this contact.', Math.max(1000, chatSends[0] + L.perChatBurstWindowMs - now));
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
  _paceOverflow(ctx, s, lim, now) {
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
  recordSend({ lineId, chat, text, mediaHash, kind = 'text', now = Date.now(), external = false }) {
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
      s.prints.get(fp).set(chat, now);
    }
    if (s.prints.size > 500) {
      for (const [fp, entry] of s.prints) {
        for (const [c, t] of entry) if (t < now - this.limits.broadcastWindowMs) entry.delete(c);
        if (!entry.size) s.prints.delete(fp);
      }
    }
  }

  /** The contact wrote: resets "unanswered" and opens the reply window. */
  recordIncoming(lineId, chat, now = Date.now()) {
    const s = this._state(lineId);
    s.unanswered.delete(chat);
    s.lastIn.set(chat, now);
  }

  /** The server rejected a send (ack with an error code). */
  noteServerRejection(lineId, code, now = Date.now()) {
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

  /** Until when (ms) the line is restricted or paused. 0 = normal. */
  restrictedUntil(lineId, now = Date.now()) {
    const s = this._lines.get(lineId);
    if (!s) return 0;
    const until = Math.max(s.restrictedUntil, s.cooldownUntil);
    return until > now ? until : 0;
  }

  /** Runs `fn` with one send at a time per line and a human pause between sends. */
  enqueue(lineId, fn) {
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

  typingDurationMs(kind, text) { return typingDurationMs(kind, text, this._random); }

  /** Serializable state worth surviving a restart. */
  snapshot(now = Date.now()) {
    const lines = {};
    for (const [lineId, s] of this._lines) {
      prune(s.sends, now - DAY);
      lines[lineId] = {
        sends: s.sends.slice(),
        unanswered: Object.fromEntries(s.unanswered),
        lastIn: Object.fromEntries([...s.lastIn].filter(([, t]) => now - t < this.limits.replyWindowMs)),
        restrictedUntil: s.restrictedUntil,
        cooldownUntil: s.cooldownUntil
      };
    }
    return { v: 1, at: now, lines };
  }

  restore(data, now = Date.now()) {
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
      n++;
    }
    return n;
  }
}

module.exports = { SendGuard, SendBlockedError, DEFAULT_LIMITS, typingDurationMs, textFingerprint, mediaFingerprint };
