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
import type { CallAdapter } from '../voip/calls';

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
  /** it was sent while this device was disconnected, and delivered on reconnecting */
  offline?: boolean;
  [extra: string]: unknown;
}

/** Seconds, a protobuf Long or a numeric string, to ms since epoch; 0 when missing. */
export function timestampMs(t: WaMessage['messageTimestamp']): number {
  const s = Number(t && typeof t === 'object' ? t.toNumber() : t);
  return s > 0 ? s * 1000 : 0;
}

export interface MessagesUpsert {
  /** `notify`: just sent. `append`: anything else (own messages, notices, and messages marked `offline`) */
  type: 'notify' | 'append';
  messages: WaMessage[];
}

/** Signal key store: get / set by category and id. */
export interface KeyStore {
  get(type: string, ids: string[]): Promise<Record<string, any>>;
  set(data: Record<string, Record<string, any>>): Promise<void>;
  /** the stored ids of a type; without it, sessions paired years ago move to the new id format one by one */
  listIds?(type: string): AsyncIterable<string>;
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
  /** a recent message; with `own`, only if this account sent it (what re-send requests must use) */
  getMessage: (key: MessageKey, opts?: { own?: boolean }) => Promise<Record<string, any> | undefined>;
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

/** Call lifecycle as the server reports it. */
export type CallStatus = 'offer' | 'ringing' | 'preaccept' | 'transport' | 'relaylatency' | 'timeout' | 'reject' | 'accept' | 'terminate';

/** A call signal for this account (incoming offer, or a state change of a call). */
export interface CallEvent {
  /** call id */
  id: string;
  /** who started the call */
  from: string;
  /** chat the signal came through */
  chatId: string;
  /** caller's phone JID when the server includes it */
  callerPn?: string;
  status: CallStatus;
  isVideo?: boolean;
  isGroup?: boolean;
  groupJid?: string;
  /** delivered while the line was offline */
  offline: boolean;
  /** ms since epoch */
  at: number;
}

/** Someone was blocked (`add`) or unblocked (`remove`), here or on another device. */
export interface BlocklistUpdate {
  jids: string[];
  type: 'add' | 'remove';
}

/** What WhatsApp says about restrictions on this account (it may not start new chats). */
export interface RestrictionUpdate {
  /** false: the account is not restricted, or no longer is */
  active: boolean;
  /** ms since epoch when it ends, if the server said so */
  until?: number;
  /** the server's enforcement type ('DEFAULT', 'BIZ_QUALITY', 'WEB_COMPANION_ONLY'…) */
  reason?: string;
}

/** Someone in a group. */
export interface GroupMember {
  /** JID, `…@lid` on most groups */
  id: string;
  /** phone number, when WhatsApp says it */
  phone?: string;
  admin: boolean;
}

export interface GroupInfo {
  /** `…@g.us`: what `line.send()` takes */
  id: string;
  subject: string;
  members: GroupMember[];
}

/** A group just created. */
export interface CreatedGroup extends GroupInfo {
  /**
   * Who WhatsApp did not add, and its code: usually `403`, their privacy
   * settings. Send them `line.groupInviteLink(id)` instead.
   */
  notAdded: Array<{ id: string; phone?: string; code: string }>;
}

/** People joined, left, or changed role in a group. */
export interface GroupMembersUpdate {
  group: string;
  action: 'add' | 'remove' | 'promote' | 'demote';
  members: GroupMember[];
  /** JID of who did it (the same person, when someone joins or leaves alone) */
  by?: string;
}

/** What a poll vote, an event answer or an encrypted edit says. */
export interface OpenedAnswer {
  /** hex SHA-256 of each chosen option */
  options?: string[];
  response?: 'going' | 'notGoing' | 'maybe';
  /** ms since epoch, when it says so inside */
  at?: number;
  /** the new content of the message */
  edited?: Record<string, any>;
}

/** How a text or voice status looks. */
export interface StatusStyle {
  /** `#rrggbb`, behind a text or a voice note */
  backgroundColor?: string;
  /** WhatsApp's font number, for a text */
  font?: number;
}

/**
 * A live connection. Events:
 *   'qr' (qr: string)                       pairing QR
 *   'passkey' (PasskeyRequest)              linking goes on once `answerPasskey()` has the passkey's answer
 *   'passkeyCode' ({ code })                the phone shows this code: `confirmPasskey()` if it is the same
 *   'passkeyFailed' (error)
 *   'open' ({ me: { id: string, name?: string } })
 *   'close' (error)                         see core/close.describeClose
 *   'creds' ()                              credentials changed: persist them
 *   'messages' (MessagesUpsert)
 *   'statuses' (WaMessage[])                contacts' statuses that were already up when the device was linked
 *   'groupMembers' (GroupMembersUpdate)
 *   'reveal' ({ keyId, key, at? })          the key (base64) of a message somebody scheduled
 *   'scheduledPost' ({ keyId, ok, status }) a message this account scheduled was posted, or failed
 *   'ack' ({ id: string, error?: string })  server ack of an outgoing message
 *   'receipt' (Receipt)                    an outgoing message was delivered / read / played
 *   'offline:preview' | 'offline:activity' | 'offline:complete'
 *   'call' (CallEvent)                      incoming call offer or call state change
 *   'blocklist' (BlocklistUpdate)           block list changed
 *   'restriction' (RestrictionUpdate)       account restriction set, lifted or looked up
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
  answerPasskey?(answer: string | object): Promise<void>;
  confirmPasskey?(): Promise<void>;
  /** downloads and decrypts the file of a message (optional) */
  downloadMedia?(msg: WaMessage): Promise<Buffer>;
  /** posts a status that these JIDs (and this account) can see (optional, like the rest below) */
  postStatus?(content: Record<string, any>, audience: string[], style: StatusStyle): Promise<WaMessage | undefined>;
  deleteStatus?(key: MessageKey, audience: string[]): Promise<void>;
  createGroup?(subject: string, members: string[]): Promise<CreatedGroup>;
  setGroupDescription?(id: string, description: string): Promise<void>;
  groupInviteCode?(id: string): Promise<string>;
  groups?(): Promise<GroupInfo[]>;
  groupInfo?(id: string): Promise<GroupInfo>;
  /** the code of each person: `200` is done */
  updateGroupMembers?(id: string, jids: string[], action: GroupMembersUpdate['action']): Promise<Array<{ id: string; code: string }>>;
  renameGroup?(id: string, subject: string): Promise<void>;
  leaveGroup?(id: string): Promise<void>;
  /** returns the group's id; undefined if an admin has to approve it first */
  joinGroup?(code: string): Promise<string | undefined>;
  /** cancels a message sent with the option `scheduledTimestamp` (unix seconds) */
  unschedule?(jid: string, key: MessageKey, keyId: string): Promise<void>;
  /** the content of a scheduled message, with its key */
  openScheduled?(sealed: { encIv: Buffer; encPayload: Buffer; secret?: Buffer }, key: Buffer): Record<string, any>;
  /** decrypts a poll vote, event answer or edit; `author` null means this account. Null if it cannot */
  openAnswer?(msg: WaMessage, original: { id: string; secret: Buffer; author: MessageKey | null }): Promise<OpenedAnswer | null>;
  /** the JID behind a username; `keyRequired` if it needs its key, null if nobody has it */
  findUsername?(username: string, key?: string): Promise<{ id: string } | { keyRequired: true } | null>;
  /** the implementation's own socket (optional; `Line.socket`) */
  raw?: unknown;
  end(reason?: Error): void;
  logout(): Promise<void>;
  /** blocks or unblocks a user (optional: without it Line throws NOT_SUPPORTED) */
  updateBlock?(jid: string, action: 'block' | 'unblock'): Promise<void>;
  /** JIDs this account has blocked, as the server reports them (often `@lid`) */
  fetchBlocklist?(): Promise<string[]>;
  /** declines an incoming call */
  rejectCall?(callId: string, from: string): Promise<void>;
  /** voice calls: raw call stanzas, call-key encryption and device lists (optional) */
  callAdapter?: CallAdapter;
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
  /** a test double: lines skip the artificial "typing…" pauses and the version lookup */
  simulated?: boolean;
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
