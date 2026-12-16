/**
 * Deaf-socket detection.
 *
 * A good server ack (<ack class="message">) usually raises no event in a
 * WhatsApp client: only rejections do. If the socket stays open but WhatsApp
 * stops processing it, messages "go out" and nobody notices. Here every
 * outgoing message is followed until its ack; if one waits ACK_TIMEOUT_MS with
 * the socket open, the socket is deaf and the caller should reconnect.
 */
import { unrefTimer } from '../util/logger';

export const ACK_TIMEOUT_MS = 90 * 1000;
const ACK_CHECK_MS = 15 * 1000;
export const DEAF_COOLDOWN_MS = 15 * 60 * 1000;
const ACK_SEEN_TTL_MS = 5 * 60 * 1000;

export interface DeafInfo { id: string; waitedMs: number; pending: number }

export interface AckWatchOptions {
  /** called at most once */
  onDeaf?: (info: DeafInfo) => void;
  isOpen?: () => boolean;
  timeoutMs?: number;
  checkMs?: number;
  now?: () => number;
  setTimer?: (fn: () => void, ms: number) => unknown;
  clearTimer?: (timer: any) => void;
  autoStart?: boolean;
}

export interface AckWatch {
  sent(id: string | null | undefined): void;
  acked(id: string | null | undefined): void;
  check(): boolean;
  stop(): void;
  readonly pending: number;
}

export function startAckWatch({
  onDeaf = () => {}, isOpen = () => true, timeoutMs = ACK_TIMEOUT_MS, checkMs = ACK_CHECK_MS,
  now = () => Date.now(), setTimer = setInterval, clearTimer = clearInterval, autoStart = true
}: AckWatchOptions = {}): AckWatch {
  const pending = new Map<string, number>(); // id -> sent at
  const seen = new Map<string, number>(); // id -> acked at (the ack may arrive before we learn about the send)
  let fired = false;
  let timer: unknown = null;

  const prune = (t: number) => {
    for (const [id, at] of seen) { if (t - at > ACK_SEEN_TTL_MS) seen.delete(id); else break; }
    if (pending.size > 500) pending.delete(pending.keys().next().value as string);
  };

  const api: AckWatch = {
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

  if (autoStart) timer = unrefTimer(setTimer(() => api.check(), checkMs));
  return api;
}

/** Rate-limits deaf reconnects so detection never turns into an open/close loop. */
export function allowDeafReconnect(state: { _deafAt?: number | null }, now = Date.now(), cooldownMs = DEAF_COOLDOWN_MS): boolean {
  if (state._deafAt != null && now - state._deafAt < cooldownMs) return false;
  state._deafAt = now;
  return true;
}
