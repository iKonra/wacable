/**
 * The transport boundary.
 *
 * Line logic (reconnects, health, journal, send rules) never talks to the
 * protocol directly: everything protocol-specific lives behind this small
 * interface. wacable's own engine implements it; tests use an in-memory one.
 */
import type { EventEmitter } from 'node:events';
import type { Agent } from 'node:https';
import type { Logger } from '../util/logger';

export type WaVersion = [number, number, number];

export interface MessageKey {
  remoteJid?: string | null;
  remoteJidAlt?: string | null;
  id?: string | null;
  fromMe?: boolean | null;
  participant?: string | null;
  participantAlt?: string | null;
  addressingMode?: string | null;
}

/** A message as the transport delivers it. `message` is the protocol content. */
export interface WaMessage {
  key: MessageKey;
  message?: Record<string, any> | null;
  pushName?: string | null;
  messageTimestamp?: number | { toNumber(): number } | string | null;
  [extra: string]: unknown;
}

export interface MessagesUpsert {
  type: 'notify' | 'append';
  messages: WaMessage[];
}

/** Signal key store: get / set by category and id. */
export interface KeyStore {
  get(type: string, ids: string[]): Promise<Record<string, any>>;
  set(data: Record<string, Record<string, any>>): Promise<void>;
}

export interface AuthState {
  creds: Record<string, any>;
  keys: KeyStore;
}

export interface Identity {
  /** [OS, browser, OS version] */
  browser: readonly [string, string, string];
  /** ISO 3166-1 alpha-2 */
  country: string;
  /** ISO 639-1 */
  language: string;
}

export interface RetryCache {
  get(key: string): unknown;
  set(key: string, value: unknown): unknown;
  del(key: string): void;
  flushAll(): void;
}

export interface ConnectOptions {
  lineId: string;
  auth: AuthState;
  identity: Identity;
  /** proxy agent for the socket AND media */
  agent: Agent | null;
  /** WA Web version to announce */
  version?: WaVersion;
  getMessage: (key: MessageKey) => Promise<Record<string, any> | undefined>;
  /** decrypt-retry counters, alive across reconnects */
  retryCache: RetryCache;
  /** silence after which the transport may drop the socket */
  hardTimeoutMs: number;
  logger: Logger;
  /** called with every decoded node in and out (see wacable/trace) */
  trace?: (frame: { dir: 'in' | 'out'; node: { tag: string; attrs: Record<string, string>; content?: unknown }; bytes: number; at: number }) => void;
}

export type ConnStatus = 'connecting' | 'open' | 'closed';
export type PresenceType = 'composing' | 'recording' | 'paused' | 'available' | 'unavailable';

/** Delivery receipt for a message this account sent. */
export interface Receipt {
  id: string;
  remoteJid?: string | null;
  /** in groups: the member who received / read it */
  participant?: string | null;
  status: 'delivered' | 'read' | 'played';
}

/**
 * A live connection. Events:
 *   'qr' (qr: string)                       pairing QR
 *   'open' ({ me: { id: string, name?: string } })
 *   'close' (error)                         see core/close.describeClose
 *   'creds' ()                              credentials changed: persist them
 *   'messages' (MessagesUpsert)
 *   'ack' ({ id: string, error?: string })  server ack of an outgoing message
 *   'receipt' (Receipt)                    an outgoing message was delivered / read / played
 *   'offline:preview' | 'offline:activity' | 'offline:complete'
 */
export interface Connection extends EventEmitter {
  status(): ConnStatus;
  ping(timeoutMs: number): Promise<void>;
  requestOfflineBatch(): Promise<void>;
  /** returns the sent message (with key.id) */
  send(jid: string, content: Record<string, any>, opts?: Record<string, any>): Promise<WaMessage | undefined>;
  presence(jid: string, type: PresenceType): Promise<void>;
  read(keys: MessageKey[]): Promise<void>;
  requestPairingCode(phone: string): Promise<string>;
  end(reason?: Error): void;
  logout(): Promise<void>;
}

export interface ProtoCodec {
  encode(message: Record<string, any>): string;
  decode(encoded: string): Record<string, any>;
}

export interface Transport {
  name: string;
  /** WA Web version the implementation was tested with */
  bundledVersion: WaVersion | null;
  /** creates a brand new identity */
  createCreds(): Record<string, any>;
  /** post-process a stored key */
  reviveKey?(type: string, value: any): any;
  /** compact codec for message content (used by the journal) */
  protoCodec?: ProtoCodec | null;
  connect(opts: ConnectOptions): Promise<Connection>;
}

const REQUIRED = ['connect', 'createCreds'] as const;

/** Throws a clear error if `t` does not look like a Transport. */
export function assertTransport(t: unknown): Transport {
  for (const k of REQUIRED) {
    if (!t || typeof (t as Record<string, unknown>)[k] !== 'function') throw new TypeError(`wacable: transport is missing ${k}()`);
  }
  return t as Transport;
}

/** Turns a phone number or JID into a user JID. */
export function toJid(chat: string | number): string {
  const s = String(chat || '');
  if (s.includes('@')) return s;
  const digits = s.replace(/[^0-9]/g, '');
  if (!digits) throw new TypeError(`wacable: invalid chat "${chat}"`);
  return `${digits}@s.whatsapp.net`;
}
