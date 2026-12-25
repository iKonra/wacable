export class SignalError extends Error {
  override name = 'SignalError';
}

export class UntrustedIdentityKeyError extends SignalError {
  override name = 'UntrustedIdentityKeyError';
  constructor(readonly addr: string, readonly identityKey: Uint8Array) {
    super(`untrusted identity key for ${addr}`);
  }
}

export class SessionError extends SignalError {
  override name = 'SessionError';
}

/** The message key was already used (a duplicate) or is out of range. */
export class MessageCounterError extends SessionError {
  override name = 'MessageCounterError';
}

export class PreKeyError extends SessionError {
  override name = 'PreKeyError';
}

export type DecryptFailure = 'NO_SESSION' | 'INVALID_KEY' | 'BAD_MAC' | 'FUTURE_MESSAGE' | 'INVALID_MESSAGE';

/** Why a message could not be decrypted, in the terms WhatsApp's retry receipts use. Undefined when they have none. */
export function decryptFailure(error: unknown): DecryptFailure | undefined {
  // the error of the session that got furthest travels as the cause
  for (let err = error as { message?: unknown; cause?: unknown } | undefined, depth = 0; err && depth < 5; err = err.cause as typeof err, depth++) {
    const message = String(err.message ?? '');
    if (/^No (session|open session|SenderKeyRecord)/.test(message)) return 'NO_SESSION';
    if (message.startsWith('Invalid public key')) return 'INVALID_KEY';
    if (message.startsWith('Bad MAC')) return 'BAD_MAC';
    if (message.includes('into the future')) return 'FUTURE_MESSAGE';
    if (/InvalidMessageException|^Invalid signature|too short|^Tried to decrypt/.test(message)) return 'INVALID_MESSAGE';
  }
  return undefined;
}
