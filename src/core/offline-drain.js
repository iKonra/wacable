'use strict';
/**
 * Offline-message draining (works around Baileys issue #2810).
 *
 * On connect WhatsApp announces pending messages (<ib><offline_preview>) and
 * Baileys asks for ONE batch of 100 (<offline_batch count="100">), never more.
 * With more than 100 pending, the server sends the first batch and waits for
 * the next request: the closing <ib><offline> never arrives and the line sits
 * "connected" receiving nothing (measured upstream: 494 pending, 104
 * delivered, 14 h of silence on a healthy socket).
 *
 * Here: if OFFLINE_IDLE_MS pass with no offline message, ask for the next
 * batch. Stop on <ib><offline>, at the cap, or if the request fails.
 *
 * Transport-agnostic: the transport reports `preview()`, `activity()` and
 * `complete()`, and provides `requestBatch()`.
 */

const OFFLINE_IDLE_MS = 5 * 1000;
const OFFLINE_MAX_REQUESTS = 50;

function startOfflineDrain({
  requestBatch, onRequest = () => {}, onDone = () => {}, onFail = () => {},
  idleMs = OFFLINE_IDLE_MS, maxRequests = OFFLINE_MAX_REQUESTS,
  now = () => Date.now(), setTimer = setInterval, clearTimer = clearInterval, checkMs = 1000, autoStart = true
}) {
  let draining = false;
  let done = false;
  let stopped = false;
  let requests = 0;
  let lastActivity = 0;
  let timer = null;

  const finish = (reason) => {
    if (done) return;
    done = true;
    draining = false;
    api.stop();
    onDone({ reason, requests });
  };

  const api = {
    /** The server announced pending messages (the transport asked for the first batch). */
    preview() { if (!done) { draining = true; lastActivity = now(); } },
    /** An offline message/receipt/notification arrived. */
    activity() { if (draining) lastActivity = now(); },
    /** The server said everything was delivered. */
    complete() { finish('complete'); },
    tick() {
      if (stopped || done || !draining) return false;
      if (now() - lastActivity < idleMs) return false;
      if (requests >= maxRequests) { finish('max'); return false; }
      requests++;
      lastActivity = now();
      onRequest({ requests });
      Promise.resolve()
        .then(() => requestBatch())
        .catch((err) => { onFail({ requests, error: String((err && err.message) || err) }); finish('send_failed'); });
      return true;
    },
    stop() { stopped = true; if (timer) clearTimer(timer); timer = null; },
    get requests() { return requests; },
    get done() { return done; }
  };

  if (autoStart) {
    timer = setTimer(() => api.tick(), checkMs);
    if (timer && typeof timer.unref === 'function') timer.unref();
  }
  return api;
}

module.exports = { startOfflineDrain, OFFLINE_IDLE_MS, OFFLINE_MAX_REQUESTS };
