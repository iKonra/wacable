/**
 * Offline-message draining.
 *
 * On connect WhatsApp announces pending messages (<ib><offline_preview>) and
 * the client asks for a batch of 100 (<offline_batch count="100">). With more
 * than 100 pending, the server sends the first batch and waits for the next
 * request: if the client never asks again, the closing <ib><offline> never
 * arrives and the line sits "connected" receiving nothing (measured: 494
 * pending, 104 delivered, 14 h of silence on a healthy socket).
 *
 * Here: if OFFLINE_IDLE_MS pass with no offline message, ask for the next
 * batch. Stop on <ib><offline>, at the cap, or if the request fails.
 *
 * Transport-agnostic: the transport reports `preview()`, `activity()` and
 * `complete()`, and provides `requestBatch()`.
 */
import { errorMessage, unrefTimer } from '../util/logger';

export const OFFLINE_IDLE_MS = 5 * 1000;
export const OFFLINE_MAX_REQUESTS = 50;

export type DrainEndReason = 'complete' | 'max' | 'send_failed';

export interface OfflineDrainOptions {
  requestBatch: () => Promise<void> | void;
  onRequest?: (info: { requests: number }) => void;
  onDone?: (info: { reason: DrainEndReason; requests: number }) => void;
  onFail?: (info: { requests: number; error: string }) => void;
  idleMs?: number;
  maxRequests?: number;
  now?: () => number;
  setTimer?: (fn: () => void, ms: number) => unknown;
  clearTimer?: (timer: any) => void;
  checkMs?: number;
  autoStart?: boolean;
}

export interface OfflineDrain {
  /** The server announced pending messages (the transport asked for the first batch). */
  preview(): void;
  /** An offline message/receipt/notification arrived. */
  activity(): void;
  /** The server said everything was delivered. */
  complete(): void;
  tick(): boolean;
  stop(): void;
  readonly requests: number;
  readonly done: boolean;
}

export function startOfflineDrain({
  requestBatch, onRequest = () => {}, onDone = () => {}, onFail = () => {},
  idleMs = OFFLINE_IDLE_MS, maxRequests = OFFLINE_MAX_REQUESTS,
  now = () => Date.now(), setTimer = setInterval, clearTimer = clearInterval, checkMs = 1000, autoStart = true
}: OfflineDrainOptions): OfflineDrain {
  let draining = false;
  let done = false;
  let stopped = false;
  let requests = 0;
  let lastActivity = 0;
  let timer: unknown = null;

  const finish = (reason: DrainEndReason) => {
    if (done) return;
    done = true;
    draining = false;
    api.stop();
    onDone({ reason, requests });
  };

  const api: OfflineDrain = {
    preview() { if (!done) { draining = true; lastActivity = now(); } },
    activity() { if (draining) lastActivity = now(); },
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
        .catch((err: unknown) => { onFail({ requests, error: errorMessage(err) }); finish('send_failed'); });
      return true;
    },
    stop() { stopped = true; if (timer) clearTimer(timer); timer = null; },
    get requests() { return requests; },
    get done() { return done; }
  };

  if (autoStart) timer = unrefTimer(setTimer(() => api.tick(), checkMs));
  return api;
}
