'use strict';
/**
 * Bounded store of recent messages, for the transport's `getMessage(key)`.
 *
 * WhatsApp asks the sender to re-send a message when the recipient could not
 * decrypt it; the client must look the original up. Baileys 7 removed
 * `makeInMemoryStore` (it grew without bound and was easy to leak) and leaves
 * `getMessage` to you. This is the missing piece: per chat, capped, with TTL.
 */
class MessageStore {
  constructor({ maxPerChat = 200, maxChats = 5000, ttlMs = 24 * 60 * 60 * 1000, now = () => Date.now() } = {}) {
    Object.assign(this, { maxPerChat, maxChats, ttlMs });
    this._now = now;
    this._chats = new Map(); // jid -> Map(id -> { message, at })
  }

  /** Remember a message `{ key: { remoteJid, id }, message }`. */
  put(msg) {
    const jid = msg && msg.key && msg.key.remoteJid;
    const id = msg && msg.key && msg.key.id;
    if (!jid || !id || !msg.message) return;
    let chat = this._chats.get(jid);
    if (!chat) {
      if (this._chats.size >= this.maxChats) this._chats.delete(this._chats.keys().next().value);
      chat = new Map();
      this._chats.set(jid, chat);
    } else {
      this._chats.delete(jid); // move to the end (LRU)
      this._chats.set(jid, chat);
    }
    chat.delete(id);
    chat.set(id, { message: msg.message, at: this._now() });
    while (chat.size > this.maxPerChat) chat.delete(chat.keys().next().value);
  }

  /** @returns {object|undefined} the message content, as `getMessage` expects */
  get(key) {
    const chat = key && this._chats.get(key.remoteJid);
    const hit = chat && chat.get(key.id);
    if (!hit) return undefined;
    if (this._now() - hit.at > this.ttlMs) { chat.delete(key.id); return undefined; }
    return hit.message;
  }

  /** Bound function to hand to a transport. */
  get getMessage() { return async (key) => this.get(key); }

  get size() { let n = 0; for (const c of this._chats.values()) n += c.size; return n; }
}

module.exports = { MessageStore };
