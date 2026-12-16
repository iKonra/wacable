/**
 * Minimal structured logger contract (pino-compatible), so wacable never
 * forces a logging library on you.
 */
export type LogFn = (obj: unknown, msg?: string, ...args: unknown[]) => void;

export interface Logger {
  level?: string;
  trace: LogFn;
  debug: LogFn;
  info: LogFn;
  warn: LogFn;
  error: LogFn;
  fatal?: LogFn;
  child?: (bindings: Record<string, unknown>) => Logger;
}

const noop: LogFn = () => {};

export const noopLogger: Logger = {
  level: 'silent',
  trace: noop,
  debug: noop,
  info: noop,
  warn: noop,
  error: noop,
  fatal: noop,
  child: () => noopLogger
};

const LEVELS = { trace: 10, debug: 20, info: 30, warn: 40, error: 50, fatal: 60, silent: Infinity } as const;
export type LogLevel = keyof typeof LEVELS;

function serializeError(err: unknown): unknown {
  if (!(err instanceof Error)) return err;
  const out: Record<string, unknown> = { type: err.name, message: err.message, stack: err.stack };
  for (const k of ['code', 'output', 'data'] as const) if ((err as any)[k] !== undefined) out[k] = (err as any)[k];
  return out;
}

/**
 * Tiny structured logger: one JSON line per entry (pino-compatible shape),
 * no dependencies. Pass your own pino/winston instance instead if you have one.
 */
export function createLogger({ level = 'info', bindings = {}, write = (line: string) => { process.stderr.write(line + '\n'); } }: {
  level?: LogLevel | string; bindings?: Record<string, unknown>; write?: (line: string) => void;
} = {}): Logger {
  const threshold = LEVELS[level as LogLevel] ?? LEVELS.info;
  const make = (name: Exclude<LogLevel, 'silent'>): LogFn => {
    if (LEVELS[name] < threshold) return noop;
    return (obj, msg) => {
      const base: Record<string, unknown> = obj && typeof obj === 'object' && !(obj instanceof Error) ? { ...(obj as Record<string, unknown>) } : obj instanceof Error ? { err: obj } : { msg: obj };
      if ('err' in base) base.err = serializeError(base.err);
      const row: Record<string, unknown> = { level: LEVELS[name], time: Date.now(), ...bindings, ...base };
      if (msg !== undefined) row.msg = msg;
      try { write(JSON.stringify(row, (_k, v) => (typeof v === 'bigint' ? v.toString() : v))); } catch { /* never throw from a logger */ }
    };
  };
  return {
    level: String(level),
    trace: make('trace'), debug: make('debug'), info: make('info'), warn: make('warn'), error: make('error'), fatal: make('fatal'),
    child: (more) => createLogger({ level, bindings: { ...bindings, ...more }, write })
  };
}

/** Message of an unknown thrown value. */
export function errorMessage(err: unknown): string {
  if (err && typeof err === 'object' && 'message' in err) return String((err as { message: unknown }).message);
  return String(err);
}

/** `code` of an unknown thrown value (e.g. Node's `ENOENT`). */
export function errorCode(err: unknown): string | undefined {
  if (err && typeof err === 'object' && 'code' in err) return String((err as { code: unknown }).code);
  return undefined;
}

/** setTimeout/setInterval handle that does not keep the process alive. */
export function unrefTimer<T>(timer: T): T {
  const t = timer as { unref?: () => void } | null;
  if (t && typeof t.unref === 'function') t.unref();
  return timer;
}
