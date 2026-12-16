/**
 * Tolerant keepalive (modelled after whatsmeow, the Go library).
 *
 * A keepalive that kills the connection if nothing arrives for ~35 s turns
 * ONE slow ping (a slow proxy, a network spike) into disconnect + reconnect:
 * "micro-drops".
 *
 * Here we ping every 20-30 s with a 10 s timeout and never close the socket
 * ourselves. Every answer refreshes the transport's own clock, and the
 * transport is only left with a hard cut after 3 minutes of silence
 * (HARD_TIMEOUT_MS).
 */
import { errorMessage, unrefTimer } from '../util/logger';
import type { ConnStatus } from '../transport/transport';

export const KEEPALIVE_MIN_MS = 20 * 1000;
export const KEEPALIVE_MAX_MS = 30 * 1000;
export const KEEPALIVE_RESPONSE_MS = 10 * 1000;
export const HARD_TIMEOUT_MS = 3 * 60 * 1000;

export interface KeepAliveOptions {
  /** sends one ping and resolves on the answer */
  ping: (timeoutMs: number) => Promise<void>;
  status: () => ConnStatus;
  onFail?: (info: { fails: number; sinceOkMs: number; error: string }) => void;
  onRestore?: (info: { fails: number; downMs: number }) => void;
  minMs?: number;
  maxMs?: number;
  responseMs?: number;
  setTimer?: (fn: () => void, ms: number) => unknown;
  clearTimer?: (timer: any) => void;
  random?: () => number;
}

export interface KeepAlive { stop(): void; readonly fails: number }

export function startKeepAlive({
  ping, status, onFail = () => {}, onRestore = () => {},
  minMs = KEEPALIVE_MIN_MS, maxMs = KEEPALIVE_MAX_MS, responseMs = KEEPALIVE_RESPONSE_MS,
  setTimer = setTimeout, clearTimer = clearTimeout, random = Math.random
}: KeepAliveOptions): KeepAlive {
  let stopped = false;
  let timer: unknown = null;
  let fails = 0;
  let lastOk = Date.now();

  const next = () => {
    if (stopped) return;
    timer = unrefTimer(setTimer(() => { void tick(); }, minMs + Math.floor(random() * (maxMs - minMs))));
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
      onFail({ fails, sinceOkMs: Date.now() - lastOk, error: errorMessage(err) });
    }
    next();
  };

  next();
  return {
    stop() { stopped = true; if (timer) clearTimer(timer); timer = null; },
    get fails() { return fails; }
  };
}
