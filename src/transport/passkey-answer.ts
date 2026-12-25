/** What WhatsApp asks a passkey, and what a browser answers. */

/** `PublicKeyCredentialRequestOptionsJSON`: what `navigator.credentials.get()` takes. */
export interface PasskeyOptions {
  challenge: string;
  rpId?: string;
  timeout?: number;
  allowCredentials?: Array<{ id: string; type: string; transports?: string[] }>;
  userVerification?: string;
  extensions?: Record<string, unknown>;
}

export interface PasskeyRequest {
  options: PasskeyOptions;
  /** to paste in the browser's console on https://web.whatsapp.com: it shows the answer for `answerPasskey()` */
  snippet: string;
  /** ms since epoch */
  expiresAt: number;
}

/** `PublicKeyCredential.toJSON()`: the answer of the passkey. */
export interface PasskeyAnswer {
  id: string;
  rawId: string;
  type: string;
  response: { clientDataJSON: string; authenticatorData: string; signature: string; userHandle?: string | null };
}

export const failure = (code: string, message: string): Error => Object.assign(new Error(message), { code });
export const fromUrl = (value: unknown): Buffer => (typeof value === 'string' ? Buffer.from(value, 'base64url') : Buffer.alloc(0));

/** One expression, so that a browser console takes it as it is. */
export function passkeySnippet(options: PasskeyOptions): string {
  return `prompt('Copy this answer', JSON.stringify((await navigator.credentials.get({ publicKey: PublicKeyCredential.parseRequestOptionsFromJSON(${JSON.stringify(options)}) })).toJSON()))`;
}

/** Checks the answer here, where the mistake can be explained: the server only says no. */
export function readPasskeyAnswer(answer: string | object, options: PasskeyOptions): PasskeyAnswer {
  let a: any = answer;
  if (typeof answer === 'string') {
    try { a = JSON.parse(answer.trim()); } catch { throw failure('INVALID_PASSKEY', 'The passkey answer is not JSON: paste it whole'); }
  }
  const r = a?.response;
  if (![a?.id, a?.rawId, r?.clientDataJSON, r?.authenticatorData, r?.signature].every((v) => typeof v === 'string' && v)) {
    throw failure('INVALID_PASSKEY', 'That is not the answer of a passkey: it needs id, rawId, clientDataJSON, authenticatorData and signature');
  }
  let client: { challenge?: string; origin?: string };
  try { client = JSON.parse(fromUrl(r.clientDataJSON).toString('utf8')); } catch { throw failure('INVALID_PASSKEY', 'The passkey answer is damaged: paste it whole'); }
  if (!fromUrl(client.challenge).equals(fromUrl(options.challenge))) throw failure('INVALID_PASSKEY', 'That answer is for another request: use the last one');
  const host = URL.canParse(client.origin ?? '') ? new URL(client.origin!).hostname : '';
  if (host !== 'whatsapp.com' && !host.endsWith('.whatsapp.com')) throw failure('INVALID_PASSKEY', `The passkey has to be used on https://web.whatsapp.com, not on ${client.origin}`);
  return {
    id: a.id, rawId: a.rawId, type: a.type ?? 'public-key',
    response: { clientDataJSON: r.clientDataJSON, authenticatorData: r.authenticatorData, signature: r.signature, userHandle: r.userHandle ?? null },
  };
}
