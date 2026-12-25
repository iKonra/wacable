/**
 * Bounded store of recent messages, for the transport's `getMessage(key)`.
 *
 * WhatsApp asks the sender to re-send a message when the recipient could not
 * decrypt it; the client must look the original up. An unbounded in-memory
 * store grows forever and leaks; this one is per chat, capped, with TTL.
 */
import type { MessageKey, WaMessage } from '../transport/transport';

type Content = Record<string, any>;

export class MessageStore {
  maxPerChat: number;
  maxChats: number;
  ttlMs: number;
  private _now: () => number;
  private _chats = new Map<string, Map<string, { message: Content; at: number; own: boolean }>>();

  constructor({ maxPerChat = 200, maxChats = 5000, ttlMs = 24 * 60 * 60 * 1000, now = () => Date.now() } = {}) {
    this.maxPerChat = maxPerChat;
    this.maxChats = maxChats;
    this.ttlMs = ttlMs;
    this._now = now;
  }

  /** Remember a message `{ key: { remoteJid, id }, message }`. */
  put(msg: WaMessage | null | undefined): void {
    const jid = msg && msg.key && msg.key.remoteJid;
    const id = msg && msg.key && msg.key.id;
    if (!jid || !id || !msg.message) return;
    let chat = this._chats.get(jid);
    if (!chat) {
      if (this._chats.size >= this.maxChats) this._chats.delete(this._chats.keys().next().value as string);
      chat = new Map();
      this._chats.set(jid, chat);
    } else {
      this._chats.delete(jid); // move to the end (LRU)
      this._chats.set(jid, chat);
    }
    chat.delete(id);
    chat.set(id, { message: msg.message, at: this._now(), own: !!msg.key.fromMe });
    while (chat.size > this.maxPerChat) chat.delete(chat.keys().next().value as string);
  }

  /**
   * The message content, as `getMessage` expects. With `own`, only if this
   * account sent it: a re-send request names just an id, and answering one for
   * a message someone else wrote would send their words as ours.
   */
  get(key: MessageKey | null | undefined, { own = false }: { own?: boolean } = {}): Content | undefined {
    const chat = key && key.remoteJid ? this._chats.get(key.remoteJid) : undefined;
    const hit = chat && key && key.id ? chat.get(key.id) : undefined;
    if (!chat || !hit || (own && !hit.own)) return undefined;
    if (this._now() - hit.at > this.ttlMs) { chat.delete(key!.id!); return undefined; }
    return hit.message;
  }

  /** Bound function to hand to a transport. */
  get getMessage(): (key: MessageKey, opts?: { own?: boolean }) => Promise<Content | undefined> { return async (key, opts) => this.get(key, opts); }

  get size(): number { let n = 0; for (const c of this._chats.values()) n += c.size; return n; }
}
