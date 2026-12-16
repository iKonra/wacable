/**
 * Async mutex and serial queue: the two concurrency primitives the engine
 * needs, in a few lines instead of two dependencies.
 */

/** Runs one task at a time, in arrival order. */
export class Mutex {
  private _tail: Promise<unknown> = Promise.resolve();
  private _pending = 0;

  isLocked(): boolean { return this._pending > 0; }

  runExclusive<T>(task: () => T | Promise<T>): Promise<T> {
    this._pending++;
    const run = this._tail.then(() => task());
    this._tail = run.then(() => {}, () => {}).finally(() => { this._pending--; });
    return run;
  }
}

/** Promise queue with bounded concurrency (1 = strictly serial). */
export class TaskQueue {
  readonly concurrency: number;
  private _running = 0;
  private _queue: Array<() => void> = [];
  private _idle: Array<() => void> = [];

  constructor({ concurrency = 1 }: { concurrency?: number } = {}) {
    this.concurrency = Math.max(1, concurrency);
  }

  get size(): number { return this._queue.length; }
  get pending(): number { return this._running; }

  add<T>(task: () => T | Promise<T>): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      const run = () => {
        this._running++;
        Promise.resolve().then(task).then(resolve, reject).finally(() => {
          this._running--;
          const next = this._queue.shift();
          if (next) next();
          else if (this._running === 0) for (const cb of this._idle.splice(0)) cb();
        });
      };
      if (this._running < this.concurrency) run();
      else this._queue.push(run);
    });
  }

  /** Resolves when nothing is queued or running. */
  onIdle(): Promise<void> {
    if (this._running === 0 && this._queue.length === 0) return Promise.resolve();
    return new Promise((r) => this._idle.push(r));
  }
}
