/**
 * Keeps one line's SendGuard state next to its session, so a restart does not
 * forget the daily cap, unanswered counters or a restriction.
 *
 * One file per line: a session belongs to one process at a time, so processes
 * sharing an `authRoot` never overwrite each other. See JsonFile for the writes.
 */
import type { LineStorage } from '../auth/line-storage';
import { JsonFile } from '../util/json-file';
import type { Logger } from '../util/logger';
import type { SendGuard, SendGuardSnapshot } from './send-guard';

export const GUARD_FILE = 'send-guard.json';
export const GUARD_SAVE_DELAY_MS = 5000;

export interface GuardStoreOptions {
  storage: LineStorage;
  lineId: string;
  guard: SendGuard;
  logger?: Pick<Logger, 'warn'>;
  delayMs?: number;
}

export class GuardStore {
  private readonly _json: JsonFile;

  constructor(private readonly _opts: GuardStoreOptions) {
    const { storage, lineId, guard, logger, delayMs = GUARD_SAVE_DELAY_MS } = _opts;
    this._json = new JsonFile({ storage, name: GUARD_FILE, delayMs, snapshot: () => guard.snapshot(Date.now(), lineId), ...(logger ? { logger } : {}) });
  }

  /** Loads the saved state unless the guard already knows this line. */
  restore(text: string | null | undefined, now = Date.now()): boolean {
    const { lineId, guard } = this._opts;
    if (guard.has(lineId)) return false;
    return this._json.restore(text, (data: SendGuardSnapshot) => {
      const saved = data?.lines?.[lineId];
      return !!saved && guard.restore({ v: data.v, at: data.at, lines: { [lineId]: saved } }, now) > 0;
    });
  }

  /** The state changed: save it soon. */
  touch(): void { this._json.touch(); }
  /** Writes pending changes now. Never throws. */
  flush(): Promise<void> { return this._json.flush(); }
  /** Drops pending changes and waits for a write in progress (before the session is deleted). */
  discard(): Promise<void> { return this._json.discard(); }
}
