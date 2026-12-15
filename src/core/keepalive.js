'use strict';
/**
 * Tolerant keepalive (modelled after whatsmeow, the Go library).
 *
 * Baileys' built-in keepalive kills the connection if nothing arrives for
 * `keepAliveIntervalMs + 5 s`. With the usual 30 s, ONE slow ping (a slow
 * proxy, a network spike) means disconnect + reconnect: "micro-drops".
 *
 * Here we ping every 20-30 s with a 10 s timeout and never close the socket
 * ourselves. Every answer refreshes the transport's own clock, and the
 * transport is only left with a hard cut after 3 minutes of silence
 * (HARD_TIMEOUT_MS).
 */

const KEEPALIVE_MIN_MS = 20 * 1000;
const KEEPALIVE_MAX_MS = 30 * 1000;
const KEEPALIVE_RESPONSE_MS = 10 * 1000;
const HARD_TIMEOUT_MS = 3 * 60 * 1000;

/**
 * @param {object} opts
 * @param {(timeoutMs: number) => Promise<void>} opts.ping sends one ping and resolves on the answer
 * @param {() => 'open'|'connecting'|'closed'} opts.status current socket status
 * @param {(info: {fails: number, sinceOkMs: number, error: string}) => void} [opts.onFail]
 * @param {(info: {fails: number, downMs: number}) => void} [opts.onRestore]
 * @returns {{stop(): void, readonly fails: number}}
 */
function startKeepAlive({
  ping, status, onFail = () => {}, onRestore = () => {},
  minMs = KEEPALIVE_MIN_MS, maxMs = KEEPALIVE_MAX_MS, responseMs = KEEPALIVE_RESPONSE_MS,
  setTimer = setTimeout, clearTimer = clearTimeout, random = Math.random
}) {
  let stopped = false;
  let timer = null;
  let fails = 0;
  let lastOk = Date.now();

  const next = () => {
    if (stopped) return;
    timer = setTimer(tick, minMs + Math.floor(random() * (maxMs - minMs)));
    if (timer && typeof timer.unref === 'function') timer.unref();
  };

  const tick = async () => {
    if (stopped) return;
    const s = status();
    if (s === 'closed') { stopped = true; return; }
    if (s !== 'open') { next(); return; }
    try {
      await ping(responseMs);
      if (stopped) return;
      if (fails > 0) onRestore({ fails, downMs: Date.now() - lastOk });
      fails = 0;
      lastOk = Date.now();
    } catch (err) {
      if (stopped) return;
      fails++;
      onFail({ fails, sinceOkMs: Date.now() - lastOk, error: String((err && err.message) || err) });
    }
    next();
  };

  next();
  return {
    stop() { stopped = true; if (timer) clearTimer(timer); timer = null; },
    get fails() { return fails; }
  };
}

module.exports = { startKeepAlive, KEEPALIVE_MIN_MS, KEEPALIVE_MAX_MS, KEEPALIVE_RESPONSE_MS, HARD_TIMEOUT_MS };
