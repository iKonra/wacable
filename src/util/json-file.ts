/**
 * Keeps a small state in a JSON file. Writes are atomic, grouped (at most one
 * every `delayMs`) and serialized. A missing folder is never created: after a
 * logout deletes the session, nothing comes back.
 */
import fs from 'node:fs';
import { _internals } from '../auth/file-auth-state';
import { errorCode, errorMessage, type Logger } from './logger';

export interface JsonFileOptions {
  file: string;
  /** what to save, asked when it is about to be written */
  snapshot: () => unknown;
  delayMs: number;
  logger?: Pick<Logger, 'warn'>;
}

export class JsonFile {
  private _timer: ReturnType<typeof setTimeout> | null = null;
  private _dirty = false;
  private _chain: Promise<void> = Promise.resolve();

  constructor(private readonly opts: JsonFileOptions) {}

  /** Hands the saved state to `use`. False if there is none, or it is damaged: a bad file never stops the line. */
  load(use: (data: any) => boolean | void): boolean {
    try {
      return use(JSON.parse(fs.readFileSync(this.opts.file, 'utf8'))) !== false;
    } catch (err) {
      if (errorCode(err) !== 'ENOENT') this.opts.logger?.warn({ file: this.opts.file, err: errorMessage(err) }, 'saved state unreadable, starting without it');
      return false;
    }
  }

  /** The state changed: save it soon. */
  touch(): void {
    this._dirty = true;
    if (this._timer) return;
    this._timer = setTimeout(() => { this._timer = null; void this.flush(); }, this.opts.delayMs);
    this._timer.unref?.();
  }

  /** Writes pending changes now. Never throws. */
  flush(): Promise<void> {
    this._clearTimer();
    this._chain = this._chain.then(async () => {
      if (!this._dirty) return;
      this._dirty = false;
      try {
        await _internals.writeAtomic(this.opts.file, JSON.stringify(this.opts.snapshot()));
      } catch (err) {
        this._dirty = true; // the next change (or stop) tries again
        if (errorCode(err) !== 'ENOENT') this.opts.logger?.warn({ file: this.opts.file, err: errorMessage(err) }, 'could not save state');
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
