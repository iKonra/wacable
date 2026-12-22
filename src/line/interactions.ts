/**
 * What a line must remember about polls, events and scheduled messages:
 * answers arrive days later, encrypted with the secret of the original, and a
 * scheduled message arrives long before its key. Saved next to the session,
 * so none of it is lost in a restart.
 */
import { createHash } from 'node:crypto';
import { contentOf } from './automation';
import { timestampMs, type MessageKey, type WaMessage } from '../transport/transport';

export const INTERACTIONS_FILE = 'interactions.json';
const DAY = 24 * 60 * 60 * 1000;
const MAX_ORIGINALS = 500;
const MAX_HELD = 1000;
const HELD_TTL_MS = 30 * DAY;

/** Someone in a chat. */
export interface Person {
  /** JID, `…@lid` or `…@s.whatsapp.net` */
  id: string;
  /** phone number, when WhatsApp says it */
  phone?: string;
  name?: string;
}

export interface PollState {
  id: string;
  chat: string;
  question: string;
  multiple: boolean;
  /** in the order of the poll */
  options: Array<{ name: string; votes: number; voters: Person[] }>;
  /** how many people voted */
  voters: number;
}

export type EventAnswer = 'going' | 'notGoing' | 'maybe';

export interface EventState {
  id: string;
  chat: string;
  name: string;
  startsAt: number;
  going: Person[];
  notGoing: Person[];
  maybe: Person[];
}

export interface ScheduledMessage {
  id: string;
  chat: string;
  /** ms since epoch */
  at: number;
  text?: string;
  /** false: WhatsApp did not confirm it in time. It may still be sent */
  confirmed: boolean;
}

interface Answer { who: Person; at: number; options?: string[]; response?: EventAnswer }
/** A poll or an event. */
export interface Original {
  id: string;
  chat: string;
  /** null: this account */
  author: MessageKey | null;
  secret: string;
  title: string;
  /** polls only */
  options?: string[];
  multiple?: boolean;
  /** events only */
  startsAt?: number;
  answers: Record<string, Answer>;
}
export interface Held { key: MessageKey; pushName?: string | null; encIv: string; encPayload: string; secret?: string; at: number }
interface Scheduled extends ScheduledMessage { revealKeyId: string; participant?: string | null }

const b64 = (b: Uint8Array): string => Buffer.from(b).toString('base64');
/** How a vote names an option. */
export const optionHash = (name: string): string => createHash('sha256').update(name).digest('hex');
const answerKey = (who: Person): string => who.phone ?? who.id;

const byAge = <T>(map: Map<string, T>, max: number) => { while (map.size > max) map.delete(map.keys().next().value as string); };

export class Interactions {
  private originals = new Map<string, Original>();
  /** scheduled for us, waiting for the key; by key id */
  private held = new Map<string, Held>();
  /** keys that came before their message */
  private keys = new Map<string, { key: string; at: number }>();
  private scheduled = new Map<string, Scheduled>();

  constructor(private readonly changed: () => void) {}

  // ---- polls and events ----

  /** Remembers a poll or an event, whoever sent it. */
  remember(msg: WaMessage, chat = msg.key.remoteJid ?? ''): void {
    const id = msg.key.id;
    const secret: Uint8Array | undefined = msg.message?.messageContextInfo?.messageSecret ?? contentOf(msg)?.messageContextInfo?.messageSecret;
    if (!id || !secret || this.originals.has(id)) return;
    const c = contentOf(msg)!;
    const poll = c.pollCreationMessage ?? c.pollCreationMessageV2 ?? c.pollCreationMessageV3;
    const event = c.eventMessage;
    if (!poll && !event) return;
    const { remoteJid, remoteJidAlt, participant, participantAlt } = msg.key;
    this.originals.set(id, {
      id, chat, secret: b64(secret), answers: {},
      author: msg.key.fromMe ? null : { remoteJid, remoteJidAlt, participant, participantAlt },
      ...(poll
        ? { title: poll.name ?? '', options: (poll.options ?? []).map((o: any) => String(o.optionName ?? '')), multiple: poll.selectableOptionsCount !== 1 }
        : { title: event.name ?? '', startsAt: timestampMs(event.startTime) })
    });
    byAge(this.originals, MAX_ORIGINALS);
    this.changed();
  }

  original(id: string | null | undefined): Original | undefined { return id ? this.originals.get(id) : undefined; }

  /** False if it is not newer than the answer already counted. */
  answer(o: Original, who: Person, at: number, value: { hashes?: string[]; response?: EventAnswer }): boolean {
    const k = answerKey(who);
    const prev = Object.hasOwn(o.answers, k) ? o.answers[k] : undefined;
    if (prev && prev.at >= at) return false;
    const picked = o.options?.filter((name) => value.hashes?.includes(optionHash(name)));
    Object.defineProperty(o.answers, k, {
      value: { who, at, ...(picked ? { options: o.multiple ? picked : picked.slice(0, 1) } : { response: value.response }) } satisfies Answer,
      enumerable: true, configurable: true, writable: true
    });
    this.changed();
    return true;
  }

  poll(id: string): PollState | undefined {
    const o = this.originals.get(id);
    if (!o?.options) return undefined;
    const answers = Object.values(o.answers).filter((a) => a.options?.length);
    const options = o.options.map((name) => {
      const voters = answers.filter((a) => a.options!.includes(name)).map((a) => a.who);
      return { name, votes: voters.length, voters };
    });
    return { id: o.id, chat: o.chat, question: o.title, multiple: !!o.multiple, options, voters: answers.length };
  }

  event(id: string): EventState | undefined {
    const o = this.originals.get(id);
    if (!o || o.options) return undefined;
    const who = (r: EventAnswer) => Object.values(o.answers).filter((a) => a.response === r).map((a) => a.who);
    return { id: o.id, chat: o.chat, name: o.title, startsAt: o.startsAt ?? 0, going: who('going'), notGoing: who('notGoing'), maybe: who('maybe') };
  }

  // ---- scheduled for us ----

  /** Keeps a sealed message until its key arrives; if the key is already here, returns it. */
  hold(revealKeyId: string, held: Held): string | undefined {
    const early = this.keys.get(revealKeyId);
    if (early) this.keys.delete(revealKeyId);
    else {
      this.held.set(revealKeyId, held);
      byAge(this.held, MAX_HELD);
    }
    this.changed();
    return early?.key;
  }

  /** The key arrived: returns the message it opens, or keeps the key for later. */
  release(revealKeyId: string, key: string): Held | undefined {
    const held = this.held.get(revealKeyId);
    if (held) this.held.delete(revealKeyId);
    else {
      this.keys.set(revealKeyId, { key, at: Date.now() });
      byAge(this.keys, MAX_HELD);
    }
    this.changed();
    return held;
  }

  /** Its author (nobody else) cancelled it with the message whose key is `by`. */
  dropHeld(messageId: string, by: MessageKey): void {
    const forms = (k: MessageKey) => [k.participant, k.participantAlt].filter(Boolean);
    for (const [k, h] of this.held) {
      if (h.key.id !== messageId || h.key.remoteJid !== by.remoteJid) continue;
      if (h.key.participant && !forms(h.key).some((j) => forms(by).includes(j))) continue;
      this.held.delete(k);
      this.changed();
    }
  }

  // ---- scheduled by us ----

  addScheduled(s: Scheduled): void { this.scheduled.set(s.id, s); this.changed(); }
  confirmScheduled(id: string): void { const s = this.scheduled.get(id); if (s) { s.confirmed = true; this.changed(); } }
  getScheduled(id: string): Scheduled | undefined { return this.scheduled.get(id); }
  dropScheduled(id: string): void { if (this.scheduled.delete(id)) this.changed(); }
  scheduledByKey(revealKeyId: string): Scheduled | undefined { return [...this.scheduled.values()].find((s) => s.revealKeyId === revealKeyId); }
  listScheduled(now = Date.now()): ScheduledMessage[] {
    return [...this.scheduled.values()].filter((s) => s.at > now).sort((a, b) => a.at - b.at)
      .map(({ id, chat, at, text, confirmed }) => ({ id, chat, at, confirmed, ...(text !== undefined ? { text } : {}) }));
  }

  // ---- disk ----

  snapshot(now = Date.now()): unknown {
    const fresh = <T extends { at: number }>(m: Map<string, T>) => [...m].filter(([, v]) => now - v.at < HELD_TTL_MS);
    return { v: 1, originals: [...this.originals.values()], held: fresh(this.held), keys: fresh(this.keys), scheduled: [...this.scheduled.values()].filter((s) => now - s.at < DAY) };
  }

  restore(data: any): void {
    if (data?.v !== 1) return;
    // build everything first: a damaged file must not leave half of it loaded
    const originals = new Map<string, Original>((data.originals ?? []).map((o: Original) => [o.id, o]));
    const held = new Map<string, Held>(data.held ?? []);
    const keys = new Map<string, { key: string; at: number }>(data.keys ?? []);
    const scheduled = new Map<string, Scheduled>((data.scheduled ?? []).map((s: Scheduled) => [s.id, s]));
    Object.assign(this, { originals, held, keys, scheduled });
  }
}
