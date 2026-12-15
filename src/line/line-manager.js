'use strict';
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

const { EventEmitter } = require('events');
const fs = require('fs');
const path = require('path');
const { Line } = require('./line');
const { hasSession } = require('../auth/file-auth-state');
const { VersionStore } = require('../core/version');

const FORWARDED = ['state', 'qr', 'open', 'close', 'message', 'messages', 'rejected', 'held', 'logged_out', 'banned', 'warn'];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

class LineManager extends EventEmitter {
  /**
   * @param {object} opts
   * @param {import('../transport/transport').Transport} opts.transport
   * @param {string} opts.authRoot folder holding one session folder per line
   * @param {object} [opts.versionStore] defaults to a VersionStore persisted in authRoot
   * @param {object} [opts.connLog] ConnectionLog
   * @param {object} [opts.journal] InboundJournal
   * @param {object} [opts.sendGuard] SendGuard
   * @param {object} [opts.naturalness] NaturalnessChecker
   * @param {object} [opts.logger]
   * @param {object} [opts.lineDefaults] extra options for every Line
   */
  constructor({ transport, authRoot, versionStore, connLog = null, journal = null, sendGuard = null, naturalness = null, logger, lineDefaults = {} }) {
    super();
    if (!authRoot) throw new TypeError('LineManager: authRoot is required');
    this.transport = transport;
    this.authRoot = authRoot;
    this.versionStore = versionStore !== undefined ? versionStore
      : new VersionStore({ file: path.join(authRoot, '.wa-version.json'), bundled: transport && transport.bundledVersion });
    Object.assign(this, { connLog, journal, sendGuard, naturalness, logger, lineDefaults });
    this.lines = new Map();
  }

  /** Line ids with a saved session in authRoot. */
  savedSessions() {
    try {
      return fs.readdirSync(this.authRoot, { withFileTypes: true })
        .filter((d) => d.isDirectory() && hasSession(path.join(this.authRoot, d.name)))
        .map((d) => d.name);
    } catch (_) {
      return [];
    }
  }

  /** Creates (or returns) a line. Does not connect it. */
  add(id, opts = {}) {
    if (this.lines.has(id)) return this.lines.get(id);
    const line = new Line({
      transport: this.transport,
      authDir: path.join(this.authRoot, String(id)),
      versionStore: this.versionStore,
      connLog: this.connLog,
      journal: this.journal,
      sendGuard: this.sendGuard,
      naturalness: this.naturalness,
      ...(this.logger ? { logger: this.logger } : {}),
      ...this.lineDefaults,
      ...opts,
      id
    });
    for (const ev of FORWARDED) line.on(ev, (...args) => this.emit(ev, line, ...args));
    this.lines.set(id, line);
    return line;
  }

  get(id) { return this.lines.get(id); }

  /** Stops a line and forgets it (the session stays on disk). */
  async remove(id) {
    const line = this.lines.get(id);
    if (!line) return;
    await line.stop();
    line.removeAllListeners();
    this.lines.delete(id);
  }

  /**
   * Starts every known line (and every saved session), one by one.
   * @param {object} [opts]
   * @param {number} [opts.gapMs=2500] base pause between lines (plus up to 100% jitter)
   * @param {(id: string) => object} [opts.optionsFor] per-line options for saved sessions (phone, proxy…)
   */
  async startAll({ gapMs = 2500, optionsFor = () => ({}) } = {}) {
    if (this.journal && !this.journal.started) this.journal.start();
    if (this.connLog && !this.connLog.enabled) this.connLog.start();
    for (const id of this.savedSessions()) this.add(id, optionsFor(id));
    let first = true;
    for (const line of this.lines.values()) {
      if (!first) await sleep(gapMs + Math.floor(Math.random() * gapMs));
      first = false;
      await line.start().catch((err) => this.emit('warn', line, { code: 'START_FAILED', error: String(err && err.message) }));
    }
  }

  /** Disconnects every line without touching sessions. */
  async stopAll() {
    await Promise.all([...this.lines.values()].map((l) => l.stop()));
    if (this.connLog) this.connLog.stop();
    if (this.journal) this.journal.compact();
  }

  info() { return [...this.lines.values()].map((l) => l.info()); }
}

module.exports = { LineManager };
