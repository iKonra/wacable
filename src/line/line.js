'use strict';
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
 *   'message'    (msg, { done(part?), replay })   incoming message (journaled if a journal is set)
 *   'messages'   (upsert)                          raw upsert from the transport
 *   'rejected'   ({ id, code })                    the server rejected an outgoing message
 *   'held'       ({ reason, until })               not reconnecting for a while
 *   'logged_out' ({ cause, verified })
 *   'banned'     (info)
 *   'warn'       ({ code, ...details })            keepalive failures, deaf socket, offline drain
 */

const { EventEmitter } = require('events');
const fs = require('fs');
const path = require('path');

const { CloseReason, classifyClose, describeClose, logoutCause, logoutVerdict, tempBanHoldMs, isProxyFailure } = require('../core/close');
const { reconnectDelay, ConflictTracker, StableTimer } = require('../core/backoff');
const { startKeepAlive, HARD_TIMEOUT_MS } = require('../core/keepalive');
const { startAckWatch, allowDeafReconnect } = require('../core/ack-watch');
const { startOfflineDrain } = require('../core/offline-drain');
const { TtlCache } = require('../core/ttl-cache');
const { useFileAuthState } = require('../auth/file-auth-state');
const { identityForPhone } = require('../identity/fingerprint');
const { createProxyAgent, proxyLabel } = require('../net/proxy-agent');
const { MessageStore } = require('../store/message-store');
const { NaturalnessError } = require('../send/naturalness');
const { assertTransport, toJid } = require('../transport/transport');

const noopLogger = { trace() {}, debug() {}, info() {}, warn() {}, error() {}, child() { return noopLogger; } };
const META_FILE = 'wacable.json';
const MEDIA_KINDS = ['image', 'video', 'audio', 'sticker', 'document'];

function kindOf(content) {
  if (!content || typeof content !== 'object') return 'text';
  return MEDIA_KINDS.find((k) => content[k]) || 'text';
}

const sleep = (ms) => new Promise((r) => { const t = setTimeout(r, ms); if (t.unref) t.unref(); });

class Line extends EventEmitter {
  /**
   * @param {object} opts
   * @param {string} opts.id unique line id (also the session folder name)
   * @param {import('../transport/transport').Transport} opts.transport
   * @param {string} opts.authDir session folder
   * @param {string} [opts.phone] phone number, used for a coherent identity
   * @param {string|null} [opts.proxy] socks5:// or http(s):// URL
   * @param {object} [opts.versionStore] shared VersionStore
   * @param {object} [opts.connLog] shared ConnectionLog
   * @param {object} [opts.journal] shared InboundJournal
   * @param {object} [opts.sendGuard] shared SendGuard
   * @param {object} [opts.naturalness] shared NaturalnessChecker
   * @param {boolean} [opts.clearAuthOnLogout=true] delete the session after a CONFIRMED logout
   * @param {number} [opts.replayMinAgeMs=30000] journal entries younger than this are left to the live flow
   */
  constructor({
    id, transport, authDir, phone = null, proxy = null, logger = noopLogger,
    versionStore = null, connLog = null, journal = null, sendGuard = null, naturalness = null,
    clearAuthOnLogout = true, replayMinAgeMs = 30000
  }) {
    super();
    if (!id) throw new TypeError('Line: id is required');
    if (!authDir) throw new TypeError('Line: authDir is required');
    this.id = String(id);
    this.transport = assertTransport(transport);
    Object.assign(this, { authDir, phone, logger, versionStore, connLog, journal, sendGuard, naturalness, clearAuthOnLogout, replayMinAgeMs });
    this.proxy = proxy;
    this.state = 'idle';
    this.me = null;
    this.connectedAt = 0;
    this.closedAt = 0;
    this.attempts = 0;
    this.messageStore = new MessageStore();
    this.retryCache = new TtlCache();
    this._health = {};
    this._conflicts = new ConflictTracker();
    this._stable = new StableTimer({ onStable: () => { this.attempts = 0; } });
    this._conn = null;
    this._gen = 0;
    this._timer = null;
    this._pairing = false;
    this._manualLogout = false;
    this._meta = this._readMeta();
  }

  // ---- metadata kept next to the session (linkedAt, phone) ----
  _readMeta() {
    try { return JSON.parse(fs.readFileSync(path.join(this.authDir, META_FILE), 'utf8')) || {}; } catch (_) { return {}; }
  }

  _writeMeta(patch) {
    this._meta = { ...this._meta, ...patch };
    try {
      fs.mkdirSync(this.authDir, { recursive: true });
      fs.writeFileSync(path.join(this.authDir, META_FILE), JSON.stringify(this._meta, null, 2));
    } catch (_) {}
  }

  get linkedAt() { return this._meta.linkedAt || 0; }

  _setState(next) {
    if (next === this.state) return;
    const prev = this.state;
    this.state = next;
    this.emit('state', next, prev);
  }

  _clearTimer() { if (this._timer) clearTimeout(this._timer); this._timer = null; }

  _schedule(ms, state = 'reconnecting') {
    this._clearTimer();
    this._setState(state);
    this._timer = setTimeout(() => { this._timer = null; this._connect(); }, ms);
    if (this._timer.unref) this._timer.unref();
  }

  /** Connects (or reconnects). Resolves once the connection attempt started. */
  async start() {
    if (this.state === 'connecting' || this.state === 'open') return;
    this._manualLogout = false;
    await this._connect();
  }

  async _connect() {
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
        retryCache: this.retryCache,
        hardTimeoutMs: HARD_TIMEOUT_MS,
        logger: this.logger
      });
      if (gen !== this._gen) { conn.end(); return; }
      this._conn = conn;
      this._wire(conn, gen);
    } catch (err) {
      if (gen !== this._gen) return;
      this.logger.error({ err, lineId: this.id }, 'connect failed');
      this._onClose(null, err, gen);
    }
  }

  _wire(conn, gen) {
    const live = (fn) => (...args) => { if (gen === this._gen) fn(...args); };
    conn.on('creds', live(() => { this._auth.saveCreds().catch((err) => this.logger.warn({ err, lineId: this.id }, 'could not save creds')); }));
    conn.on('qr', live((qr) => { this._pairing = true; this.emit('qr', qr); }));
    conn.on('open', live((info) => this._onOpen(conn, info)));
    conn.on('close', live((err) => this._onClose(conn, err, gen)));
    conn.on('messages', live((up) => this._onMessages(up)));
    conn.on('ack', live(({ id, error }) => {
      if (this._ack) this._ack.acked(id);
      if (error) {
        if (this.sendGuard) this.sendGuard.noteServerRejection(this.id, error);
        this.emit('rejected', { id, code: error });
      }
    }));
    conn.on('offline:preview', live(() => this._drain && this._drain.preview()));
    conn.on('offline:activity', live(() => this._drain && this._drain.activity()));
    conn.on('offline:complete', live(() => this._drain && this._drain.complete()));
  }

  _onOpen(conn, { me } = {}) {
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

  _teardown() {
    this._stable.disarm();
    for (const k of ['_keepalive', '_ack', '_drain']) { if (this[k]) this[k].stop(); this[k] = null; }
  }

  async _onClose(conn, err, gen) {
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
        proxyFault: isProxyFailure({ reason: info.message, statusCode: info.statusCode, pairing: this._pairing, hasProxy: !!this.proxy, established: wasOpen })
      });
    }
    if (this.state === 'stopped') return;

    let retryInMs = null;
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
        const verdict = reason === CloseReason.MULTIDEVICE_MISMATCH
          ? { action: 'confirm', verified: false }
          : logoutVerdict(this._health, { manual: this._manualLogout });
        if (verdict.action === 'verify') {
          retryInMs = verdict.delayMs;
          this._schedule(retryInMs);
          break;
        }
        this._setState('logged_out');
        if (this.clearAuthOnLogout && this._auth) await this._auth.clear().catch(() => {});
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

  _onMessages(up) {
    this.emit('messages', up);
    const live = up && up.type === 'notify';
    for (const msg of (up && up.messages) || []) {
      if (!msg || !msg.key) continue;
      this.messageStore.put(msg);
      const chat = msg.key.remoteJid;
      if (msg.key.fromMe) {
        // Sent from the phone or another client: counts for the line's caps too.
        if (live && this.sendGuard && !this._ownIds.has(msg.key.id)) {
          this.sendGuard.recordSend({ lineId: this.id, chat, kind: kindOf(msg.message), external: true });
        }
        continue;
      }
      if (!live) continue;
      if (this.sendGuard) this.sendGuard.recordIncoming(this.id, chat);
      if (this.naturalness) this.naturalness.recordIncoming(this.id, chat);
      if (this.journal) this.journal.add(this.id, msg);
      this.emit('message', msg, { replay: false, done: (part) => this.journal && this.journal.done(this.id, msg.key.id, part) });
    }
  }

  _replayJournal() {
    if (!this.journal) return;
    for (const entry of this.journal.pendingFor(this.id, { minAgeMs: this.replayMinAgeMs })) {
      if (entry.fromDisk) this.journal.noteTry(entry);
      const msg = this.journal.toMessage(entry);
      if (!msg) { this.journal.discard(entry); continue; }
      this.emit('message', msg, { replay: true, done: (part) => this.journal.done(this.id, entry.key.id, part) });
    }
  }

  get _ownIds() {
    if (!this.__ownIds) this.__ownIds = new Set();
    return this.__ownIds;
  }

  /**
   * Sends a message through the guards.
   * @param {string} chat phone number or JID
   * @param {object} content transport message content, e.g. { text: 'hi' }
   * @param {object} [opts]
   * @param {boolean} [opts.force] skip naturalness warnings ("send anyway")
   * @param {boolean} [opts.typing=true] show typing/recording before sending
   * @param {object} [opts.guard] extra SendGuard context (solo, dailyBonus, lastDirection…)
   * @param {object} [opts.sendOptions] passed to the transport as is
   */
  async send(chat, content, { force = false, typing = true, guard = {}, sendOptions } = {}) {
    if (!this._conn || this.state !== 'open') {
      const err = new Error('The line is not connected');
      err.code = 'LINE_OFFLINE';
      throw err;
    }
    const jid = toJid(chat);
    const kind = kindOf(content);
    const text = content.text != null ? content.text : content.caption;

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
        await sleep(ms);
        await conn.presence(jid, 'paused').catch(() => {});
      }
      const msg = await conn.send(jid, content, sendOptions);
      const id = msg && msg.key && msg.key.id;
      if (id) {
        this._ownIds.add(id);
        if (this._ownIds.size > 2000) this._ownIds.delete(this._ownIds.values().next().value);
        if (this._ack) this._ack.sent(id);
      }
      if (msg) this.messageStore.put(msg);
      if (this.sendGuard) this.sendGuard.recordSend({ lineId: this.id, chat: jid, text, kind });
      if (this.naturalness) this.naturalness.record({ lineId: this.id, chat: jid, kind, text });
      return msg;
    };
    return this.sendGuard ? this.sendGuard.enqueue(this.id, run) : run();
  }

  /** Marks messages as read. */
  read(keys) { return this._conn ? this._conn.read(keys) : Promise.resolve(); }

  /** Pairing by code instead of QR. Call after start(), before the QR is scanned. */
  async requestPairingCode(phone = this.phone) {
    if (!this._conn) throw new Error('Call start() first');
    this._pairing = true;
    return this._conn.requestPairingCode(phone);
  }

  /** Disconnects without touching the session (it can be resumed with start()). */
  async stop() {
    this._clearTimer();
    this._gen++;
    this._setState('stopped');
    this._teardown();
    const conn = this._conn;
    this._conn = null;
    if (conn) conn.end();
  }

  /** Unlinks the device and deletes the session. */
  async logout() {
    this._manualLogout = true;
    if (this._conn) await this._conn.logout().catch(() => {});
    this._clearTimer();
    this._gen++;
    this._teardown();
    this._conn = null;
    if (this._auth) await this._auth.clear().catch(() => {});
    this._meta = {};
    this._setState('logged_out');
  }

  /** Snapshot for dashboards. */
  info() {
    return {
      id: this.id, state: this.state, me: this.me, phone: this.phone || this._meta.phone || null,
      connectedAt: this.connectedAt || null, linkedAt: this.linkedAt || null, attempts: this.attempts,
      proxy: proxyLabel(this.proxy), restrictedUntil: this.sendGuard ? this.sendGuard.restrictedUntil(this.id) : 0
    };
  }
}

module.exports = { Line, kindOf };
