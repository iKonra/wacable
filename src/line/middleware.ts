/**
 * Middleware for incoming messages: `manager.use(async (ctx, next) => …)`.
 *
 * What it adds to a plain `message` listener:
 * - One message at a time per chat, in order. Different chats run in parallel.
 * - The journal entry is closed when the chain finishes, and only then: a
 *   failure leaves it there to be replayed.
 * - A replay of a message still being processed is ignored (a slow handler
 *   and a reconnect would otherwise answer twice).
 */
import { matches, textOf, type MessageMatcher } from './automation';
import type { Line, MessageContext, SendOptions } from './line';
import type { WaMessage } from '../transport/transport';

export interface MiddlewareContext {
  line: Line;
  msg: WaMessage;
  /** text, caption, button or list reply */
  text: string | undefined;
  /** JID of the conversation */
  chat: string;
  /** JID of who wrote it (in a private chat, the same as `chat`) */
  sender: string;
  isGroup: boolean;
  isPrivate: boolean;
  replay: boolean;
  offline: boolean;
  /** quotes the message, in its chat */
  reply(content: string | Record<string, any>, opts?: SendOptions): Promise<WaMessage | undefined>;
  /** only for a journal with several `parts`: with one, it is called for you */
  done(part?: string): void;
  /** yours, to pass data to the next ones */
  state: Record<string, any>;
}

export type Middleware = (ctx: MiddlewareContext, next: () => Promise<void>) => unknown;

/** A chat whose handler takes longer than this gets a `MIDDLEWARE_SLOW` warning: the rest of the chat is waiting. */
export const MIDDLEWARE_SLOW_MS = 5 * 60 * 1000;

export class MiddlewareChain {
  private readonly stack: Middleware[] = [];
  /** the last message queued in each chat */
  private readonly tails = new Map<string, Promise<void>>();
  private readonly active = new Set<string>();

  constructor(private readonly slowMs = MIDDLEWARE_SLOW_MS) {}

  add(first: Middleware | MessageMatcher, handler?: Middleware): void {
    if (handler === undefined) {
      if (typeof first !== 'function') throw new TypeError('use: a function is required');
      this.stack.push(first as Middleware);
      return;
    }
    if (typeof handler !== 'function') throw new TypeError('use: the handler must be a function');
    const matcher = first as MessageMatcher;
    this.stack.push((ctx, next) => (matches(ctx.msg, matcher) ? handler(ctx, next) : next()));
  }

  /** Rejects if the chain fails. */
  async handle(line: Line, msg: WaMessage, { replay, offline, done }: MessageContext): Promise<void> {
    if (!msg.message) return; // could not be read yet: it comes again when it can
    const chat = msg.key.remoteJid ?? '';
    const queue = `${line.id}|${chat}`;
    const id = `${queue}|${msg.key.participant ?? ''}|${msg.key.id}`;
    if (replay && this.active.has(id)) return;
    this.active.add(id);

    const run = async () => {
      if (line.state === 'stopped') return; // shutting down: it stays in the journal
      const slow = setTimeout(() => line.emit('warn', { code: 'MIDDLEWARE_SLOW', chat, id: msg.key.id, ms: this.slowMs }), this.slowMs);
      slow.unref?.();
      try {
        await this.run({
          line, msg, chat, replay, offline, done,
          text: textOf(msg),
          sender: msg.key.participant || chat,
          isGroup: chat.endsWith('@g.us'),
          isPrivate: chat.endsWith('@s.whatsapp.net') || chat.endsWith('@lid'),
          reply: (content, opts) => line.reply(msg, content, opts),
          state: {}
        });
        if ((line.journal?.parts.length ?? 1) === 1) done();
      } finally {
        clearTimeout(slow);
      }
    };
    const result = (this.tails.get(queue) ?? Promise.resolve()).then(run);
    const tail = result.catch(() => {}); // a failure does not hold up the chat
    this.tails.set(queue, tail);
    try {
      await result;
    } finally {
      this.active.delete(id);
      if (this.tails.get(queue) === tail) this.tails.delete(queue);
    }
  }

  private async run(ctx: MiddlewareContext): Promise<void> {
    const stack = [...this.stack];
    let reached = -1;
    const dispatch = async (i: number): Promise<void> => {
      if (i <= reached) throw new Error('next() was called twice in the same middleware');
      reached = i;
      await stack[i]?.(ctx, () => dispatch(i + 1));
    };
    await dispatch(0);
  }
}
