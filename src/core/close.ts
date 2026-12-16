/**
 * Close-reason handling.
 *
 * A raw socket close flattens very different server answers into one
 * `statusCode` (401 above all). This module reads everything WhatsApp
 * actually said and decides what a close means. Pure logic: no socket, no
 * timers.
 */

export const CloseReason = Object.freeze({
  BANNED: 'banned',                       // 403: account banned. A close WITHOUT a status code is NOT a ban.
  TEMP_BANNED: 'temp_banned',             // 402: temporary ban with an expiry
  LOGGED_OUT: 'logged_out',               // 401 / 406 / device_removed
  MULTIDEVICE_MISMATCH: 'multidevice_mismatch', // 411: session invalid, must re-link
  REPLACED: 'replaced',                   // 440 / conflict replaced: another process opened the same session
  RESTART_REQUIRED: 'restart_required',   // 515: normal restart right after pairing
  BAD_VERSION: 'bad_version',             // 405: handshake rejected, WA Web version too old
  TRANSIENT: 'transient'                  // network or anything else: retry with backoff
} as const);

export type CloseReason = typeof CloseReason[keyof typeof CloseReason];

export function classifyClose({ statusCode, conflictType, source }: { statusCode?: number; conflictType?: string | null; source?: CloseInfo['source'] } = {}): CloseReason {
  // An HTTP status on the WebSocket upgrade comes from whatever answered the
  // HTTP request (a proxy, a CDN, a captive portal), not from WhatsApp's
  // verdict on the account: it must never ban the line or wipe its session.
  if (source === 'websocket') return CloseReason.TRANSIENT;
  if (statusCode === 403) return CloseReason.BANNED;
  if (conflictType === 'replaced' || statusCode === 440) return CloseReason.REPLACED;
  if (statusCode === 401 || conflictType === 'device_removed') return CloseReason.LOGGED_OUT;
  if (statusCode === 406) return CloseReason.LOGGED_OUT; // "unknown logout"
  if (statusCode === 402) return CloseReason.TEMP_BANNED;
  if (statusCode === 411) return CloseReason.MULTIDEVICE_MISMATCH;
  if (statusCode === 515) return CloseReason.RESTART_REQUIRED;
  if (statusCode === 405) return CloseReason.BAD_VERSION;
  return CloseReason.TRANSIENT;
}

export interface CloseInfo {
  statusCode: number | undefined;
  message: string;
  /**
   * - `stream`: <stream:error> from the server on an open connection
   * - `failure`: <failure> from the server during login
   * - `websocket`: the WebSocket itself failed (network error, or an HTTP
   *   error status on the upgrade request); `statusCode` is then an HTTP
   *   status from whatever answered, not a WhatsApp code
   * - `local`: anything else we decided ourselves
   */
  source: 'local' | 'stream' | 'failure' | 'websocket';
  conflictType: string | null;
  streamTag: string | null;
  failureReason: string | null;
  logoutHeader: string | null;
  logoutSubtext: string | null;
  expireSec: number | null;
  location: string | null;
}

/** Shape of a close error: `output.statusCode` plus the server node in `data`. */
export interface CloseErrorLike {
  message?: string;
  output?: { statusCode?: number };
  data?: any;
}

/**
 * Extracts everything the server said from a close error. Distinguishes:
 *  - `stream`: <stream:error> on an open connection (e.g. device_removed)
 *  - `failure`: <failure> during login (credentials rejected, bans)
 *  - `websocket`: the socket failed (network error or HTTP error on the upgrade)
 *  - `local`: anything we caused ourselves
 */
export function describeClose(error: unknown): CloseInfo {
  const e = (error && typeof error === 'object' ? error : {}) as CloseErrorLike;
  const out: CloseInfo = {
    statusCode: e.output ? e.output.statusCode : undefined,
    message: String(e.message || ''),
    source: 'local',
    conflictType: null,
    streamTag: null,
    failureReason: null,
    logoutHeader: null,
    logoutSubtext: null,
    expireSec: null,
    location: null
  };
  const data = e.data;
  if (/^WebSocket Error/.test(out.message)) {
    out.source = 'websocket';
  } else if (/^Stream Errored/.test(out.message)) {
    out.source = 'stream';
    if (data && typeof data === 'object') {
      out.streamTag = data.tag || null;
      out.conflictType = (data.attrs && data.attrs.type) || null;
    }
  } else if (out.message === 'Connection Failure') {
    out.source = 'failure';
    if (data && typeof data === 'object') {
      out.failureReason = data.reason != null ? String(data.reason) : null;
      out.logoutHeader = data.logout_message_header || null;
      out.logoutSubtext = data.logout_message_subtext || null;
      out.expireSec = data.expire != null && Number.isFinite(+data.expire) ? +data.expire : null;
      out.location = data.location || null;
    }
  }
  return out;
}

export type LogoutCause = 'own_logout' | 'device_removed' | 'login_rejected' | 'unknown_logout' | 'logout_without_detail';

/** Short, human-readable cause of a logout, for logs and alerts. */
export function logoutCause(info: Partial<CloseInfo> = {}): LogoutCause {
  if (/Intentional Logout/i.test(info.message || '')) return 'own_logout';
  if (info.source === 'stream' && info.conflictType === 'device_removed') return 'device_removed';
  if (info.source === 'failure') return 'login_rejected';
  if (info.statusCode === 406) return 'unknown_logout';
  return 'logout_without_detail';
}

/**
 * A 401 is VERIFIED before the session is wiped: reconnect once with the same
 * credentials. If the device really was removed, the login fails again
 * immediately (free). If it opens, it was a false logout (they happen: 401
 * right after a 515 when pairing, cuts in the middle of the handshake).
 */
export const LOGOUT_VERIFY_DELAY_MS = 15 * 1000;
export const LOGOUT_VERIFY_WINDOW_MS = 10 * 60 * 1000;

export type LogoutVerdict = { action: 'confirm'; verified: boolean } | { action: 'verify'; delayMs: number };

/** `state` is a per-line mutable object (uses `_logoutSuspectAt`). */
export function logoutVerdict(state: { _logoutSuspectAt?: number }, { manual = false, now = Date.now() } = {}): LogoutVerdict {
  if (manual) {
    state._logoutSuspectAt = 0;
    return { action: 'confirm', verified: false };
  }
  const prev = state._logoutSuspectAt || 0;
  if (prev && now - prev < LOGOUT_VERIFY_WINDOW_MS) {
    state._logoutSuspectAt = 0;
    return { action: 'confirm', verified: true };
  }
  state._logoutSuspectAt = now;
  return { action: 'verify', delayMs: LOGOUT_VERIFY_DELAY_MS };
}

/** How long to back off on a temporary ban (402). Default 1 h, clamped to 5 min..24 h. */
export function tempBanHoldMs(expireSec: number | null | undefined): number {
  const ms = typeof expireSec === 'number' && Number.isFinite(expireSec) && expireSec > 0 ? expireSec * 1000 : 60 * 60 * 1000;
  return Math.min(Math.max(ms, 5 * 60 * 1000), 24 * 60 * 60 * 1000);
}

const PROXY_NET_ERROR_RE = /ECONNREFUSED|ECONNRESET|EHOSTUNREACH|ENETUNREACH|ETIMEDOUT|EPIPE|EAI_AGAIN|ENOTFOUND|socks|proxy/i;

export interface ProxyFailureInput {
  reason?: string;
  statusCode?: number;
  pairing?: boolean;
  hasProxy?: boolean;
  established?: boolean;
  source?: CloseInfo['source'];
}

/**
 * Is this close the proxy's fault? Only counts what leaves no doubt: we could
 * not reach WhatsApp through it. A drop of an already established connection
 * never counts (that happens for normal WhatsApp reasons too), and a 515 right
 * after pairing is part of linking.
 */
export function isProxyFailure({ reason, statusCode, pairing, hasProxy, established, source }: ProxyFailureInput = {}): boolean {
  if (!hasProxy) return false;
  if (source !== 'websocket' && statusCode === 515) return !pairing;
  if (established) return false;
  // the upgrade never reached WhatsApp: an HTTP error status came back through the proxy
  if (source === 'websocket' && /Unexpected server response/i.test(String(reason || ''))) return true;
  return PROXY_NET_ERROR_RE.test(String(reason || ''));
}
