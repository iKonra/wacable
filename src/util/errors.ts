/**
 * wacable's error type for protocol failures.
 *
 * Carries an HTTP-like `output.statusCode` (WhatsApp close and failure codes
 * map onto them: 401 logged out, 403 banned, 515 restart…) and the server
 * node that caused it in `data`. `core/close.describeClose` reads both.
 */
export interface WacableErrorOptions {
  statusCode?: number;
  data?: unknown;
  /** keep the stack of the error being wrapped */
  cause?: unknown;
}

export class WacableError<Data = any> extends Error {
  readonly isWacable = true;
  /** compat flag for code that checks Boom-shaped errors */
  readonly isBoom = true;
  readonly output: { statusCode: number; payload: { statusCode: number; error: string; message: string } };
  data: Data | undefined;

  constructor(messageOrError?: string | Error, { statusCode = 500, data, cause }: WacableErrorOptions = {}) {
    const wrapped = messageOrError instanceof Error ? messageOrError : undefined;
    const message: string = typeof messageOrError === 'string' ? messageOrError : wrapped ? wrapped.message : 'Unknown error';
    super(message, cause !== undefined || wrapped ? { cause: cause ?? wrapped } : undefined);
    this.name = 'WacableError';
    if (wrapped && wrapped.stack) this.stack = wrapped.stack;
    this.output = { statusCode, payload: { statusCode, error: statusText(statusCode), message } };
    this.data = data as Data | undefined;
  }

  get statusCode(): number { return this.output.statusCode; }

  static is(err: unknown): err is WacableError {
    return !!err && typeof err === 'object' && ((err as { isWacable?: unknown }).isWacable === true || (err as { isBoom?: unknown }).isBoom === true);
  }
}

const STATUS_TEXT: Record<number, string> = {
  400: 'Bad Request', 401: 'Unauthorized', 402: 'Payment Required', 403: 'Forbidden', 404: 'Not Found',
  405: 'Method Not Allowed', 406: 'Not Acceptable', 408: 'Request Time-out', 409: 'Conflict', 411: 'Length Required',
  428: 'Precondition Required', 440: 'Login Time-out', 500: 'Internal Server Error', 503: 'Service Unavailable', 515: 'Restart Required'
};

function statusText(code: number): string { return STATUS_TEXT[code] || 'Error'; }
