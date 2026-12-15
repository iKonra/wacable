'use strict';
/**
 * Reconnect pacing.
 *
 * What WhatsApp punishes most in an unofficial client, after how it sends, is
 * how it CONNECTS: sockets opening and closing in a loop, two processes
 * fighting over one session, retries glued to a rejection.
 */

/** A connection counts as stable only after being open this long. */
const STABLE_OPEN_MS = 90 * 1000;
/** After this many consecutive failures, switch to the long backoff (~10 min). */
const LONG_BACKOFF_AFTER_ATTEMPTS = 20;

/**
 * Exponential backoff with jitter: 2 s, 4 s, 8 s… capped at 2 min, then at
 * 10 min after many failures (hammering the handshake day and night from a
 * datacenter IP is obvious bot traffic).
 */
function reconnectDelay(attempt, { random = Math.random } = {}) {
  const cap = attempt > LONG_BACKOFF_AFTER_ATTEMPTS ? 600000 : 120000;
  const base = Math.min(2000 * Math.pow(2, attempt), cap);
  return Math.round(base * (0.4 + random() * 0.6));
}

/**
 * Tracks "replaced" closes (another process opened the SAME session).
 * Reconnecting right away just means fighting the other process forever, so
 * after a few in a short window we stop trying for a while.
 */
class ConflictTracker {
  constructor({ windowMs = 15 * 60 * 1000, max = 3, holdMs = 30 * 60 * 1000 } = {}) {
    this.windowMs = windowMs;
    this.max = max;
    this.holdMs = holdMs;
    this._at = [];
  }

  /** @returns {{hold: boolean, count: number, holdMs: number}} */
  note(now = Date.now()) {
    this._at = this._at.filter((t) => now - t < this.windowMs);
    this._at.push(now);
    const count = this._at.length;
    const hold = count >= this.max;
    if (hold) this._at = [];
    return { hold, count, holdMs: hold ? this.holdMs : 0 };
  }
}

/**
 * The retry counter resets only if the connection is still open after
 * STABLE_OPEN_MS. Resetting on "open" made a line that dropped after 5 s
 * retry every ~2 s forever.
 */
class StableTimer {
  constructor({ stableMs = STABLE_OPEN_MS, onStable = () => {}, setTimer = setTimeout, clearTimer = clearTimeout } = {}) {
    Object.assign(this, { stableMs, onStable, setTimer, clearTimer });
    this._timer = null;
  }

  arm() {
    this.disarm();
    this._timer = this.setTimer(() => { this._timer = null; this.onStable(); }, this.stableMs);
    if (this._timer && typeof this._timer.unref === 'function') this._timer.unref();
  }

  disarm() {
    if (this._timer) this.clearTimer(this._timer);
    this._timer = null;
  }

  get armed() { return this._timer !== null; }
}

module.exports = { STABLE_OPEN_MS, LONG_BACKOFF_AFTER_ATTEMPTS, reconnectDelay, ConflictTracker, StableTimer };
