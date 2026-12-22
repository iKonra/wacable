/**
 * Poll votes, event answers and some edits travel encrypted a second time,
 * with a key derived from the secret of the message they refer to.
 */
import { createDecipheriv, hkdfSync } from 'node:crypto';

export type SealedUse = 'Poll Vote' | 'Event Response' | 'Message Edit';
const WITH_AAD: ReadonlySet<SealedUse> = new Set<SealedUse>(['Poll Vote', 'Event Response']);
const TAG = 16;

/** The JIDs one account may have been known by when the content was encrypted. */
export type JidForms = Array<string | null | undefined>;

/**
 * Opens it, trying every pair of identities (phone or LID) of the author of
 * the original message and of who answers. Null if none fits.
 */
export function openSealed(use: SealedUse, { encPayload, encIv }: { encPayload?: Uint8Array | null; encIv?: Uint8Array | null }, { id, secret, authors, senders }: { id: string; secret: Uint8Array; authors: JidForms; senders: JidForms }): Buffer | null {
  if (encIv?.length !== 12 || !encPayload || encPayload.length < TAG || secret.length !== 32) return null;
  const body = encPayload.subarray(0, encPayload.length - TAG);
  const tag = encPayload.subarray(encPayload.length - TAG);
  for (const author of new Set(authors)) {
    for (const sender of new Set(senders)) {
      if (!author || !sender) continue;
      const key = Buffer.from(hkdfSync('sha256', secret, Buffer.alloc(32), Buffer.from(id + author + sender + use), 32));
      const d = createDecipheriv('aes-256-gcm', key, encIv, { authTagLength: TAG });
      d.setAuthTag(tag);
      if (WITH_AAD.has(use)) d.setAAD(Buffer.from(`${id}\0${sender}`));
      try { return Buffer.concat([d.update(body), d.final()]); } catch { /* not this pair */ }
    }
  }
  return null;
}
