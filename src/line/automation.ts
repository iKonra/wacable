/**
 * Playwright-style automation on top of a Line: send, then wait for what you
 * expect (a reply, a read receipt, a state), with timeouts and AbortSignal.
 *
 *   const chat = line.chat('5491100000000');
 *   const sent = await chat.send('hola');
 *   await sent.waitForAck('read');
 *   const reply = await chat.waitForMessage(/menú/i, { timeout: 10_000 });
 */

import type { MessageKey, WaMessage } from '../transport/transport';

export type AckStage = 'server_ack' | 'delivered' | 'read' | 'played';
const STAGE_RANK: Record<AckStage, number> = { server_ack: 1, delivered: 2, read: 3, played: 4 };

/** What to wait for: text contains `string`, matches `RegExp`, or a predicate returns true. */
export type MessageMatcher = string | RegExp | ((msg: WaMessage) => boolean);

export interface WaitOptions {
  /** ms before rejecting with a TimeoutError (default 30 000; `Infinity` waits forever) */
  timeout?: number;
  signal?: AbortSignal;
}

const MAX_TIMER_MS = 2 ** 31 - 1;

export class TimeoutError extends Error {
  override name = 'TimeoutError';
  readonly code = 'TIMEOUT';
}

/** The content of a message without the containers WhatsApp puts around it (ephemeral, view once…). */
export function contentOf(msg: WaMessage | null | undefined): Record<string, any> | null | undefined {
  let m: Record<string, any> | null | undefined = msg?.message;
  for (let i = 0; i < 4 && m; i++) {
    const inner = m.ephemeralMessage?.message ?? m.viewOnceMessage?.message ?? m.viewOnceMessageV2?.message ?? m.documentWithCaptionMessage?.message ?? m.editedMessage?.message;
    if (!inner) break;
    m = inner;
  }
  return m;
}

/** The text of a message, whatever its type (text, caption, button reply…). */
export function textOf(msg: WaMessage | null | undefined): string | undefined {
  const m = contentOf(msg);
  if (!m) return undefined;
  return (
    m.conversation ??
    m.extendedTextMessage?.text ??
    m.imageMessage?.caption ??
    m.videoMessage?.caption ??
    m.documentMessage?.caption ??
    m.buttonsResponseMessage?.selectedDisplayText ??
    m.listResponseMessage?.title ??
    m.templateButtonReplyMessage?.selectedDisplayText ??
    m.reactionMessage?.text ??
    undefined
  );
}

export function matches(msg: WaMessage, matcher: MessageMatcher | undefined): boolean {
  if (matcher === undefined) return true;
  if (typeof matcher === 'function') return matcher(msg);
  const text = textOf(msg);
  if (text === undefined) return false;
  return typeof matcher === 'string' ? text.includes(matcher) : text.search(matcher) >= 0; // test() would remember its position with /g
}

/**
 * Waits for `check` to return a value; `subscribe` wires the re-check to the
 * events that can change the answer and returns its unsubscribe.
 */
export function waitFor<T>(
  check: () => T | undefined,
  subscribe: (recheck: () => void, fail: (err: Error) => void) => () => void,
  { timeout = 30_000, signal }: WaitOptions,
  what: string,
): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    let done = false;
    let unsubscribe: () => void = () => {};
    const finish = (fn: () => void) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      unsubscribe();
      signal?.removeEventListener('abort', onAbort);
      fn();
    };
    const recheck = () => {
      if (done) return;
      let value: T | undefined;
      try {
        value = check();
      } catch (err) {
        finish(() => reject(err));
        return;
      }
      if (value !== undefined) finish(() => resolve(value as T));
    };
    const onAbort = () => finish(() => reject(signal?.reason ?? new Error('Aborted')));
    if (typeof timeout !== 'number' || Number.isNaN(timeout) || timeout < 0) {
      throw new TypeError(`timeout must be a non-negative number of ms, got ${String(timeout)}`);
    }
    // Node fires timers above 2^31-1 ms immediately: treat them as "no timeout".
    const timer = timeout > MAX_TIMER_MS
      ? undefined
      : setTimeout(() => finish(() => reject(new TimeoutError(`Timed out after ${timeout} ms waiting for ${what}`))), timeout);
    if (signal?.aborted) return onAbort();
    signal?.addEventListener('abort', onAbort, { once: true });
    unsubscribe = subscribe(recheck, (err) => finish(() => reject(err)));
    recheck();
  });
}

/** Delivery progress of the messages a line sent, bounded. */
export class AckTracker {
  private readonly progress = new Map<string, { stage?: AckStage; error?: string }>();
  constructor(private readonly max = 5000) {}

  get(id: string): { stage?: AckStage; error?: string } | undefined {
    return this.progress.get(id);
  }

  /** Records a stage; stages only move forward. Returns true if it changed. */
  note(id: string, stage: AckStage | null, error?: string): boolean {
    let entry = this.progress.get(id);
    if (!entry) {
      entry = {};
      this.progress.set(id, entry);
      if (this.progress.size > this.max) this.progress.delete(this.progress.keys().next().value as string);
    }
    if (error) {
      entry.error = error;
      return true;
    }
    if (!stage || (entry.stage && STAGE_RANK[entry.stage] >= STAGE_RANK[stage])) return false;
    entry.stage = stage;
    return true;
  }
}

export function stageReached(current: AckStage | undefined, wanted: AckStage): boolean {
  return !!current && STAGE_RANK[current] >= STAGE_RANK[wanted];
}

export class AckError extends Error {
  override name = 'AckError';
  readonly code = 'REJECTED';
  constructor(readonly id: string, readonly serverError: string) {
    super(`The server rejected message ${id} (error ${serverError})`);
  }
}

/** The surface of Line the automation helpers need. */
export interface AutomationHost {
  readonly acks: AckTracker;
  send(chat: string, content: Record<string, any>, opts?: Record<string, any>): Promise<WaMessage | undefined>;
  read(keys: MessageKey[]): Promise<void>;
  waitForMessage(matcher?: MessageMatcher, opts?: WaitOptions & { chat?: string }): Promise<WaMessage>;
  on(event: 'ack' | 'receipt', listener: (...args: any[]) => void): unknown;
  off(event: 'ack' | 'receipt', listener: (...args: any[]) => void): unknown;
}

/** A message this line sent, with its delivery progress. */
export class SentMessage {
  constructor(private readonly host: AutomationHost, readonly raw: WaMessage) {}

  get key(): MessageKey {
    return this.raw.key;
  }

  get id(): string {
    return this.raw.key.id ?? '';
  }

  /** The furthest stage reached so far. */
  get stage(): AckStage | undefined {
    return this.host.acks.get(this.id)?.stage;
  }

  /**
   * Resolves once the message reached `stage` (or a later one): `server_ack`,
   * `delivered`, `read` or `played`. Rejects with AckError if the server
   * rejected it, TimeoutError after `timeout`.
   */
  waitForAck(stage: AckStage = 'server_ack', opts: WaitOptions = {}): Promise<AckStage> {
    return waitFor<AckStage>(
      () => {
        const p = this.host.acks.get(this.id);
        if (p?.error) throw new AckError(this.id, p.error);
        return p?.stage && stageReached(p.stage, stage) ? p.stage : undefined;
      },
      (recheck) => {
        const listener = (e: { id?: string }) => {
          if (e?.id === this.id) recheck();
        };
        this.host.on('ack', listener);
        this.host.on('receipt', listener);
        return () => {
          this.host.off('ack', listener);
          this.host.off('receipt', listener);
        };
      },
      opts,
      `message ${this.id} to reach ${stage}`,
    );
  }
}

/** One conversation, Playwright-style. */
export class Chat {
  constructor(private readonly host: AutomationHost, readonly jid: string) {}

  /** Sends text or any content; returns a handle to await its delivery. */
  async send(content: string | Record<string, any>, opts?: Record<string, any>): Promise<SentMessage> {
    const msg = await this.host.send(this.jid, typeof content === 'string' ? { text: content } : content, opts);
    if (!msg) throw new Error('The transport returned no message');
    return new SentMessage(this.host, msg);
  }

  /** Next incoming message in this chat that matches (text contains / RegExp / predicate). */
  waitForMessage(matcher?: MessageMatcher, opts: WaitOptions = {}): Promise<WaMessage> {
    return this.host.waitForMessage(matcher, { ...opts, chat: this.jid });
  }

  /**
   * Sends, then waits for the next matching message in this chat. It listens
   * before sending (a fast reply is never missed); `timeout` counts from the
   * moment the message went out, so typing time does not eat into it.
   */
  async ask(content: string | Record<string, any>, matcher?: MessageMatcher, opts: WaitOptions & { send?: Record<string, any> } = {}): Promise<WaMessage> {
    const { timeout = 30_000, signal: outer, send: sendOpts } = opts;
    const controller = new AbortController();
    const forward = () => controller.abort(outer!.reason);
    // The outer signal may live for the whole process (a shutdown signal):
    // the listener must go when this call ends, whatever the outcome.
    if (outer) {
      if (outer.aborted) controller.abort(outer.reason);
      else outer.addEventListener('abort', forward, { once: true });
    }
    const release = () => outer?.removeEventListener('abort', forward);
    const reply = this.waitForMessage(matcher, { timeout: Infinity, signal: controller.signal });
    reply.catch(() => {}); // handled by the caller through the returned promise
    try {
      await this.send(content, sendOpts);
    } catch (err) {
      controller.abort(err);
      release();
      throw err;
    }
    const timer = timeout > MAX_TIMER_MS
      ? undefined
      : setTimeout(() => controller.abort(new TimeoutError(`Timed out after ${timeout} ms waiting for a reply in ${this.jid}`)), timeout);
    return reply.finally(() => {
      clearTimeout(timer);
      release();
    });
  }

  /** Marks messages of this chat as read (blue ticks). */
  read(...messages: WaMessage[]): Promise<void> {
    return this.host.read(messages.map((m) => m.key));
  }
}
