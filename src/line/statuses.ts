/**
 * Statuses (the 24-hour posts WhatsApp also calls "stories").
 *
 * WhatsApp delivers each status once, as a message to `status@broadcast`, and
 * has no way to ask for them again: what a line can list is what it received
 * while it was running.
 */
import type { WaMessage } from '../transport/transport';
import { contentOf, textOf } from './automation';

export const STATUS_JID = 'status@broadcast';
/** How long WhatsApp shows a status. */
export const STATUS_TTL_MS = 24 * 60 * 60 * 1000;

export type StatusKind = 'text' | 'image' | 'video' | 'audio';

/** A status posted by a contact. */
export interface StatusUpdate {
  id: string;
  /** who posted it: a JID, `…@lid` on most accounts */
  from: string;
  /** the author's phone number, when WhatsApp says it */
  phone?: string;
  /** the name the author chose for themselves */
  name?: string;
  kind: StatusKind;
  /** the text, or the caption of the image or video */
  text?: string;
  /** ms since epoch */
  postedAt: number;
  /** ms since epoch: when WhatsApp stops showing it */
  expiresAt: number;
  /** `line.viewStatus()` was called on it */
  viewed: boolean;
  /** the message itself, for `line.downloadMedia()` and `line.reply()` */
  message: WaMessage;
}

/** Someone deleted a status before it expired. */
export interface StatusDeleted { id: string; from: string }

const user = (jid: string): string => jid.split('@')[0]!.split(':')[0]!;

function timestampMs(t: WaMessage['messageTimestamp']): number {
  const s = Number(t && typeof t === 'object' ? t.toNumber() : t);
  return s > 0 ? s * 1000 : Date.now();
}

const authorOf = (msg: WaMessage): string => msg.key.participant || (msg.participant as string | undefined) || '';

/** Reads a `status@broadcast` message; null when it is not a post (a key, a reaction…). */
export function toStatus(msg: WaMessage): StatusUpdate | null {
  const id = msg.key.id;
  const from = authorOf(msg);
  const m = contentOf(msg);
  if (!id || !from || !m) return null;
  const kind: StatusKind | null = m.imageMessage ? 'image' : m.videoMessage ? 'video' : m.audioMessage ? 'audio'
    : m.extendedTextMessage || m.conversation ? 'text' : null;
  if (!kind) return null;
  const pn = [from, msg.key.participantAlt, msg.key.remoteJidAlt].find((j) => j?.endsWith('@s.whatsapp.net'));
  const text = textOf(msg);
  const postedAt = timestampMs(msg.messageTimestamp);
  return {
    id, from,
    ...(pn ? { phone: user(pn) } : {}),
    ...(msg.pushName ? { name: msg.pushName } : {}),
    kind,
    ...(text ? { text } : {}),
    postedAt, expiresAt: postedAt + STATUS_TTL_MS,
    viewed: false,
    // history leaves the author outside the key; receipts and quotes need it inside
    message: msg.key.participant ? msg : { ...msg, key: { ...msg.key, participant: from } }
  };
}

/** The deletion a `status@broadcast` message carries, if it is one. */
export function toStatusDeleted(msg: WaMessage): StatusDeleted | null {
  const p = contentOf(msg)?.protocolMessage;
  const from = authorOf(msg);
  // REVOKE is 0, the protobuf default
  return p?.key?.id && from && !p.type ? { id: p.key.id, from } : null;
}

/** The statuses a line received and that have not expired. Bounded. */
export class StatusStore {
  private readonly items = new Map<string, StatusUpdate>();

  constructor(private readonly max = 2000) {}

  /** False if it was already there or has expired. */
  add(status: StatusUpdate, now = Date.now()): boolean {
    this.prune(now);
    if (this.items.has(status.id) || status.expiresAt <= now) return false;
    if (this.items.size >= this.max) this.items.delete(this.items.keys().next().value as string);
    this.items.set(status.id, status);
    return true;
  }

  get(id: string): StatusUpdate | undefined { return this.items.get(id); }

  /** Only its author can delete a status. */
  remove({ id, from }: StatusDeleted): boolean {
    const known = this.items.get(id);
    return !!known && user(known.from) === user(from) && this.items.delete(id);
  }

  /** Oldest first. `from` is a phone number or a JID. */
  list(from?: string, now = Date.now()): StatusUpdate[] {
    this.prune(now);
    const who = from === undefined ? undefined : from.includes('@') ? user(from) : from.replace(/[^0-9]/g, '');
    return [...this.items.values()]
      .filter((s) => who === undefined || user(s.from) === who || s.phone === who)
      .sort((a, b) => a.postedAt - b.postedAt);
  }

  private prune(now: number): void {
    for (const [id, s] of this.items) if (s.expiresAt <= now) this.items.delete(id);
  }
}
