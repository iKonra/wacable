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
