/**
 * How long messages last in each private chat, so that what the line sends
 * disappears with the rest. People change it with a message, and every message
 * in the chat carries it. (In groups it comes with the group's data.)
 */
import { timestampMs, type WaMessage } from '../transport/transport';
import { contentOf } from './automation';

export const DISAPPEARING_FILE = 'disappearing.json';
/** What `line.setDisappearing()` takes: the times WhatsApp offers. */
export const DISAPPEARING = { off: 0, '24h': 86_400, '7d': 604_800, '90d': 7_776_000 } as const;
export type DisappearingTime = keyof typeof DISAPPEARING;

const EPHEMERAL_SETTING = 3;
const MAX_CHATS = 5000;

interface Timer { seconds: number; at: number }

/** The timer a message says its chat has, and since when. Undefined if it says nothing. */
function timerIn(msg: WaMessage): Timer | undefined {
  const c = contentOf(msg);
  if (!c) return undefined;
  const sentAt = timestampMs(msg.messageTimestamp);
  if (c.protocolMessage?.type === EPHEMERAL_SETTING) return { seconds: c.protocolMessage.ephemeralExpiration || 0, at: sentAt };
  const context = Object.values(c).find((part) => part?.contextInfo)?.contextInfo;
  const since = timestampMs(context?.ephemeralSettingTimestamp);
  // A reply in a chat without a timer has a context too, and it says nothing.
  // Nor does what we sent: it has the timer we knew, which may be the old one.
  return since || context?.expiration > 0 && !msg.key.fromMe ? { seconds: context.expiration || 0, at: since || sentAt } : undefined;
}

export class Disappearing {
  private chats = new Map<string, Timer>();

  constructor(private readonly changed: () => void) {}

  /** Learns from a message of the chat, whoever sent it. */
  note(msg: WaMessage): void {
    const { remoteJid, remoteJidAlt } = msg.key;
    if (!/@(s\.whatsapp\.net|lid)$/.test(remoteJid ?? '')) return;
    const timer = timerIn(msg);
    if (!timer) return;
    for (const chat of [remoteJid, remoteJidAlt]) {
      const known = chat ? this.chats.get(chat) : undefined;
      if (!chat || known && known.at > timer.at) continue; // an old message, delivered late
      if (!known && !timer.seconds) continue;
      this.chats.delete(chat);
      this.chats.set(chat, timer);
      if (known?.seconds !== timer.seconds) this.changed();
    }
    while (this.chats.size > MAX_CHATS) this.chats.delete(this.chats.keys().next().value as string);
  }

  /** Seconds; 0 if messages stay. */
  of(chat: string): number { return this.chats.get(chat)?.seconds ?? 0; }

  snapshot(): unknown { return { v: 1, chats: [...this.chats].map(([chat, { seconds, at }]) => [chat, seconds, at]) }; }

  restore(data: any): void {
    if (data?.v !== 1) return;
    this.chats = new Map((data.chats as Array<[string, number, number]>).map(([chat, seconds, at]) => [chat, { seconds, at }]));
  }
}
