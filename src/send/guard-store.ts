/**
 * Keeps one line's SendGuard state on disk, next to its session, so a restart
 * does not forget the daily cap, unanswered counters or a restriction.
 *
 * One file per line: a session belongs to one process at a time, so processes
 * sharing an `authRoot` never overwrite each other. Writes are atomic, grouped
 * (at most one every `delayMs`) and serialized. A missing folder is never
 * created: after a logout deletes the session, nothing comes back.
 */
import fs from 'node:fs';
import { _internals } from '../auth/file-auth-state';
import { errorCode, errorMessage, type Logger } from '../util/logger';
import type { SendGuard, SendGuardSnapshot } from './send-guard';

export const GUARD_FILE = 'send-guard.json';
export const GUARD_SAVE_DELAY_MS = 5000;

export interface GuardStoreOptions {
  file: string;
  lineId: string;
  guard: SendGuard;
  logger?: Pick<Logger, 'warn'>;
  delayMs?: number;
}

export class GuardStore {
  private _timer: ReturnType<typeof setTimeout> | null = null;
  private _dirty = false;
  private _chain: Promise<void> = Promise.resolve();
  private _opts: GuardStoreOptions;

  constructor(opts: GuardStoreOptions) { this._opts = opts; }

  /** Loads the saved state unless the guard already knows this line. */
  load(now = Date.now()): boolean {
    const { file, lineId, guard, logger } = this._opts;
    if (guard.has(lineId)) return false;
    try {
      const data = JSON.parse(fs.readFileSync(file, 'utf8')) as SendGuardSnapshot;
      const saved = data && data.lines && data.lines[lineId];
      return !!saved && guard.restore({ v: data.v, at: data.at, lines: { [lineId]: saved } }, now) > 0;
    } catch (err) {
      if (errorCode(err) !== 'ENOENT') logger?.warn({ lineId, err: errorMessage(err) }, 'send-guard state unreadable, starting without it');
      return false;
    }
  }

  /** The state changed: save it soon. */
  touch(): void {
    this._dirty = true;
    if (this._timer) return;
    this._timer = setTimeout(() => { this._timer = null; void this.flush(); }, this._opts.delayMs ?? GUARD_SAVE_DELAY_MS);
    this._timer.unref?.();
  }

  /** Writes pending changes now. Never throws. */
  flush(): Promise<void> {
    this._clearTimer();
    this._chain = this._chain.then(async () => {
      if (!this._dirty) return;
      this._dirty = false;
      const { file, lineId, guard, logger } = this._opts;
      try {
        await _internals.writeAtomic(file, JSON.stringify(guard.snapshot(Date.now(), lineId)));
      } catch (err) {
        this._dirty = true; // the next change (or stop) tries again
        if (errorCode(err) !== 'ENOENT') logger?.warn({ lineId, err: errorMessage(err) }, 'could not save the send-guard state');
      }
    });
    return this._chain;
  }

  /** Drops pending changes and waits for a write in progress (before the session is deleted). */
  discard(): Promise<void> {
    this._clearTimer();
    this._dirty = false;
    return this._chain;
  }

  private _clearTimer(): void { if (this._timer) clearTimeout(this._timer); this._timer = null; }
}
