'use strict';
/**
 * Deaf-socket detection.
 *
 * Baileys only listens to server acks (<ack class="message">) for REJECTIONS:
 * a good ack raises no event. If the socket stays open but WhatsApp stops
 * processing it, messages "go out" and nobody notices. Here every outgoing
 * message is followed until its ack; if one waits ACK_TIMEOUT_MS with the
 * socket open, the socket is deaf and the caller should reconnect.
 */

const ACK_TIMEOUT_MS = 90 * 1000;
const ACK_CHECK_MS = 15 * 1000;
const DEAF_COOLDOWN_MS = 15 * 60 * 1000;
const ACK_SEEN_TTL_MS = 5 * 60 * 1000;

/**
 * @param {object} opts
 * @param {(info: {id: string, waitedMs: number, pending: number}) => void} opts.onDeaf called at most once
 * @param {() => boolean} [opts.isOpen]
 */
function startAckWatch({
  onDeaf = () => {}, isOpen = () => true, timeoutMs = ACK_TIMEOUT_MS, checkMs = ACK_CHECK_MS,
  now = () => Date.now(), setTimer = setInterval, clearTimer = clearInterval, autoStart = true
} = {}) {
  const pending = new Map(); // id -> sent at
  const seen = new Map();    // id -> acked at (the ack may arrive before we learn about the send)
  let fired = false;
  let timer = null;

  const prune = (t) => {
    for (const [id, at] of seen) { if (t - at > ACK_SEEN_TTL_MS) seen.delete(id); else break; }
    if (pending.size > 500) pending.delete(pending.keys().next().value);
  };

  const api = {
    sent(id) {
      if (!id || fired) return;
      if (seen.has(id)) { seen.delete(id); return; }
      if (!pending.has(id)) pending.set(id, now());
    },
    acked(id) {
      if (!id) return;
      if (!pending.delete(id)) seen.set(id, now());
      prune(now());
    },
    check() {
      if (fired || !pending.size || !isOpen()) return false;
      const t = now();
      for (const [id, at] of pending) {
        if (t - at >= timeoutMs) {
          fired = true;
          api.stop();
          onDeaf({ id, waitedMs: t - at, pending: pending.size });
          return true;
        }
      }
      return false;
    },
    stop() { if (timer) clearTimer(timer); timer = null; },
    get pending() { return pending.size; }
  };

  if (autoStart) {
    timer = setTimer(() => api.check(), checkMs);
    if (timer && typeof timer.unref === 'function') timer.unref();
  }
  return api;
}

/** Rate-limits deaf reconnects so detection never turns into an open/close loop. */
function allowDeafReconnect(state, now = Date.now(), cooldownMs = DEAF_COOLDOWN_MS) {
  if (state._deafAt != null && now - state._deafAt < cooldownMs) return false;
  state._deafAt = now;
  return true;
}

module.exports = { startAckWatch, allowDeafReconnect, ACK_TIMEOUT_MS, DEAF_COOLDOWN_MS };
