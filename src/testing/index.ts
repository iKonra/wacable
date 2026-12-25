/**
 * A fake WhatsApp for testing bots: no phone, no QR, no network.
 *
 *   import { createFakeWhatsApp } from '@ikonra/wacable/testing';
 *
 *   const wa = createFakeWhatsApp();
 *   const manager = new LineManager({ ...wa.options() });
 *   manager.on('message', (line, msg) => line.reply(msg, 'pong'));
 *   manager.add('bot');
 *   await manager.startAll();
 *
 *   const ana = wa.user('5491100000001', { name: 'Ana' });
 *   await ana.send('ping');
 *   await ana.waitForReply('pong');
 *
 * It stands in for the transport, so your handlers run on the real `Line` and
 * `LineManager`: reconnects, journal, SendGuard and acks included. It does not
 * exercise the wire protocol or the encryption.
 */
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import type { CallEvent, Connection, ConnStatus, CreatedGroup, GroupInfo, GroupMembersUpdate, MessageKey, OpenedAnswer, Transport, WaMessage } from '../transport/transport';
import { passkeySnippet } from '../transport/passkey-answer';
import { optionHash, type EventAnswer } from '../line/interactions';
import { STATUS_JID } from '../line/statuses';
import { matches, textOf, waitFor, TimeoutError, type MessageMatcher, type WaitOptions } from '../line/automation';

export { textOf, TimeoutError };
export { checkSessionStore } from './session-store';
export type { MessageMatcher, WaitOptions, WaMessage };

const USER_SUFFIX = '@s.whatsapp.net';
const DEFAULT_TIMEOUT = 5000;
const MEDIA = ['image', 'video', 'audio', 'sticker', 'document'] as const;

export interface FakeWhatsAppOptions {
  /** the bot's own phone number */
  me?: string;
  /** start unpaired: lines emit `qr` and wait for `wa.scan()` (default false: they open at once) */
  pairing?: boolean;
  /** how far messages of the bot get on their own (default 'delivered'; `user.read()` marks them read) */
  receipts?: 'none' | 'delivered' | 'read';
}

/** A message the bot sent, as the user got it. */
export interface ReceivedMessage extends WaMessage {
  /** exactly what the bot passed to `send()` */
  content: Record<string, any>;
  /** the message it quotes, when sent with `line.reply()` */
  quoted?: WaMessage;
  /** seconds after which it disappears, in a chat with that turned on */
  disappearsAfter?: number;
  /** the bot deleted it for everybody */
  deleted?: boolean;
}

interface FakeConnection extends Connection {
  lineId: string;
  open(): void;
  drop(err: Error): void;
}

const digits = (phone: string): string => {
  const d = String(phone).replace(/[^0-9]/g, '');
  if (!d) throw new TypeError(`invalid phone "${phone}"`);
  return d;
};

/** What a message looks like on the receiving side, enough for `textOf()` and type checks. */
function toMessage(content: Record<string, any>): Record<string, any> {
  for (const kind of MEDIA) {
    if (content[kind]) return { [`${kind}Message`]: { ...(content.caption != null ? { caption: content.caption } : {}), ...(content.fileName ? { fileName: content.fileName } : {}), ...(content.mimetype ? { mimetype: content.mimetype } : {}) } };
  }
  if (content.text != null) return { conversation: String(content.text) };
  if (content.disappearingMessagesInChat != null) return { protocolMessage: { type: 3, ephemeralExpiration: content.disappearingMessagesInChat } };
  if (content.react) return { reactionMessage: content.react };
  const secret = { messageContextInfo: { messageSecret: randomBytes(32) } };
  if (content.poll) {
    const { name, values, selectableCount = 0 } = content.poll;
    return { pollCreationMessage: { name, options: values.map((optionName: string) => ({ optionName })), selectableOptionsCount: selectableCount }, ...secret };
  }
  if (content.event) return { eventMessage: { name: content.event.name, startTime: Math.floor(content.event.startDate.getTime() / 1000) }, ...secret };
  return content;
}

/** Someone who talks to the bot. */
export class FakeUser {
  /** everything the bot sent to this user (and to groups the user wrote in), oldest first */
  readonly inbox: ReceivedMessage[] = [];
  /** the statuses of the bot this user can see */
  readonly statuses: ReceivedMessage[] = [];
  readonly jid: string;
  private readonly chats = new Set<string>();
  private cursor = 0;

  constructor(private readonly wa: FakeWhatsApp, readonly phone: string, readonly name?: string, readonly addable = true, readonly username?: string, readonly usernameKey?: string) {
    this.jid = phone + USER_SUFFIX;
    this.chats.add(this.jid);
  }

  /** @internal */
  receives(chat: string): boolean { return this.chats.has(chat); }

  /** @internal */
  joins(chat: string): void { this.chats.add(chat); }

  /** @internal */
  leaves(chat: string): void { this.chats.delete(chat); }

  /** Votes in a poll of the bot (or changes the vote). No options: takes it back. */
  async vote(poll: WaMessage, ...options: string[]): Promise<void> {
    const known = (poll.message?.pollCreationMessage?.options ?? []).map((o: any) => o.optionName);
    const wrong = options.find((o) => !known.includes(o));
    if (wrong !== undefined) throw new Error(`vote: "${wrong}" is not in the poll (${known.join(', ')})`);
    await this.about(poll, { pollUpdateMessage: { pollCreationMessageKey: poll.key, senderTimestampMs: this.wa.now(), vote: { fake: { options: options.map(optionHash) } } } });
  }

  /** Answers an event of the bot. */
  async answerEvent(event: WaMessage, response: EventAnswer): Promise<void> {
    await this.about(event, { encEventResponseMessage: { eventCreationMessageKey: event.key, fake: { response, at: this.wa.now() } } });
  }

  /** Reacts to a message; an empty emoji takes the reaction back. */
  async react(msg: WaMessage, emoji: string): Promise<void> { await this.about(msg, { reactionMessage: { key: msg.key, text: emoji } }); }

  /** Edits a message this user sent. */
  async edit(msg: WaMessage, text: string): Promise<void> {
    await this.about(msg, { protocolMessage: { type: 14, key: msg.key, editedMessage: { conversation: text } } });
  }

  /** Deletes for everybody a message this user sent. */
  async delete(msg: WaMessage): Promise<void> { await this.about(msg, { protocolMessage: { type: 0, key: msg.key } }); }

  /** Makes the messages of the private chat with the bot disappear after these seconds; 0 turns it off. */
  async setDisappearing(seconds: number): Promise<void> { await this.send({ disappearingMessagesInChat: seconds }); }

  /** Joins a group of the bot with its link. */
  async joinGroup(id: string): Promise<void> { await this.wa.changeMembers(id, [this.jid], 'add', this.jid); }
  async leaveGroup(id: string): Promise<void> { await this.wa.changeMembers(id, [this.jid], 'remove', this.jid); }

  private about(msg: WaMessage, content: Record<string, any>): Promise<WaMessage> {
    const inGroup = !!msg.key.remoteJid?.endsWith('@g.us');
    return this.deliver(inGroup ? msg.key.remoteJid! : this.jid, content, { timeout: DEFAULT_TIMEOUT, inGroup, line: this.wa.lineOf(msg) });
  }

  /**
   * Sends a message to the bot. If the line is down it is delivered once it is
   * back, marked as offline, as WhatsApp does.
   * @param content text, a file (`{ image: buffer, caption }`, also video, audio,
   *   sticker, document) that `line.downloadMedia()` returns, or raw message content
   * @param opts.group write in this group instead of the private chat
   * @param opts.line which line gets it, when the bot runs several
   */
  async send(content: string | Record<string, any>, { group, line, timeout = DEFAULT_TIMEOUT }: { group?: string; line?: string; timeout?: number } = {}): Promise<WaMessage> {
    const chat = group ? (group.includes('@') ? group : `${group}@g.us`) : this.jid;
    this.chats.add(chat);
    return this.deliver(chat, content, { line, timeout, inGroup: !!group });
  }

  /** Posts a status the bot can see (the `statusPosted` event). Same content as `send()`. */
  postStatus(content: string | Record<string, any>, { line, timeout = DEFAULT_TIMEOUT }: { line?: string; timeout?: number } = {}): Promise<WaMessage> {
    return this.deliver(STATUS_JID, content, { line, timeout, inGroup: true });
  }

  /** Deletes a status this user posted. */
  async deleteStatus(status: WaMessage, { line, timeout = DEFAULT_TIMEOUT }: { line?: string; timeout?: number } = {}): Promise<void> {
    await this.deliver(STATUS_JID, { protocolMessage: { type: 0, key: status.key } }, { line, timeout, inGroup: true });
  }

  /** Has the bot seen this status (`line.viewStatus()`)? */
  sawStatus(status: WaMessage): boolean { return this.wa.reads.some((k) => k.remoteJid === STATUS_JID && k.id === status.key.id); }

  private async deliver(chat: string, content: string | Record<string, any>, { line, timeout, inGroup }: { line?: string; timeout: number; inGroup: boolean }): Promise<WaMessage> {
    const sentAt = Date.now();
    const offline = !this.wa.isOpen(line);
    const conn = await this.wa.waitForOpen(line, timeout);
    const msg: WaMessage = {
      key: { remoteJid: chat, id: this.wa.nextId('IN'), fromMe: false, ...(inGroup ? { participant: this.jid } : {}) },
      message: toMessage(typeof content === 'string' ? { text: content } : content),
      messageTimestamp: Math.floor(sentAt / 1000),
      ...(offline ? { offline } : {}),
      ...(this.name ? { pushName: this.name } : {})
    };
    const file = typeof content === 'string' ? undefined : MEDIA.map((kind) => content[kind]).find(Buffer.isBuffer);
    if (file) this.wa.files.set(msg.key.id!, file);
    conn.emit('messages', { type: offline ? 'append' : 'notify', messages: [msg] });
    return msg;
  }

  /**
   * The next message from the bot that matches, in order: messages already
   * received count, and each one is returned once.
   */
  waitForReply(matcher?: MessageMatcher, { timeout = DEFAULT_TIMEOUT, signal }: WaitOptions = {}): Promise<ReceivedMessage> {
    const from = this.cursor;
    return waitFor<ReceivedMessage>(
      () => {
        for (let i = this.cursor; i < this.inbox.length; i++) {
          if (!matches(this.inbox[i]!, matcher)) continue;
          this.cursor = i + 1;
          return this.inbox[i];
        }
        return undefined;
      },
      (recheck) => {
        this.wa.events.on('sent', recheck);
        return () => this.wa.events.off('sent', recheck);
      },
      { timeout, ...(signal ? { signal } : {}) },
      `a reply to ${this.name ?? this.phone}${matcher !== undefined ? ` matching ${String(matcher)}` : ''}`
    ).catch((err) => {
      if (err instanceof TimeoutError) {
        const got = this.inbox.slice(from).map((m) => JSON.stringify(textOf(m) ?? Object.keys(m.content)[0]));
        err.message += got.length ? `. The bot sent: ${got.join(', ')}` : '. The bot sent nothing';
      }
      throw err;
    });
  }

  /** `send()` and then `waitForReply()`. */
  async ask(content: string | Record<string, any>, matcher?: MessageMatcher, opts: WaitOptions & { group?: string; line?: string } = {}): Promise<ReceivedMessage> {
    const { group, line, ...wait } = opts;
    await this.send(content, { ...(group ? { group } : {}), ...(line ? { line } : {}) });
    return this.waitForReply(matcher, wait);
  }

  /** Fails if the bot sends this user anything new within `ms`. */
  async expectSilence(ms = 100): Promise<void> {
    const got = await this.waitForReply(undefined, { timeout: ms }).catch((err) => {
      if (err instanceof TimeoutError) return null;
      throw err;
    });
    if (got) throw new Error(`Expected no reply to ${this.name ?? this.phone}, but the bot sent ${JSON.stringify(textOf(got) ?? got.content)}`);
  }

  /** Blue ticks on everything the bot sent to this user, its statuses included. */
  read(): void {
    for (const m of [...this.inbox, ...this.statuses]) this.wa.receipt(m, 'read', this.jid);
  }
}

export class FakeWhatsApp {
  readonly transport: Transport;
  /** @internal */
  readonly events = new EventEmitter().setMaxListeners(0);
  /** @internal files users sent, by message id */
  readonly files = new Map<string, Buffer>();
  /** everything the bot sent, to anyone */
  readonly sent: ReceivedMessage[] = [];
  /** every message or status the bot marked as read */
  readonly reads: MessageKey[] = [];
  private readonly users = new Map<string, FakeUser>();
  private readonly conns = new Map<string, FakeConnection>();
  private readonly origin = new WeakMap<ReceivedMessage, string>();
  private readonly paired = new Set<string>();
  private readonly blocked = new Set<string>();
  private rejections: string[] = [];
  private readonly groups = new Map<string, GroupInfo>();
  private lastTime = 0;
  /** what the bot scheduled and is still waiting: `postScheduled()` delivers it */
  readonly scheduled: ReceivedMessage[] = [];
  private seq = 0;
  private dir: string | null = null;
  private readonly me: string;

  constructor(private readonly opts: FakeWhatsAppOptions = {}) {
    this.me = digits(opts.me ?? '5490000000000');
    this.transport = {
      name: 'fake-whatsapp',
      simulated: true,
      bundledVersion: null,
      createCreds: () => ({ noiseKey: {}, signedIdentityKey: {}, registrationId: ++this.seq }),
      connect: async ({ lineId }) => this.connect(lineId)
    };
  }

  /** Options for `new LineManager({ ...wa.options() })`: the fake transport and a temporary session folder. */
  options(): { transport: Transport; authRoot: string } {
    this.dir ??= fs.mkdtempSync(path.join(os.tmpdir(), 'wacable-test-'));
    return { transport: this.transport, authRoot: this.dir };
  }

  /**
   * Someone who can write to the bot. The same phone gives the same user.
   * @param opts.addable false: their privacy settings keep the bot from adding them to groups
   * @param opts.username so the bot can write to `@username`; with `usernameKey`, only if it knows the key
   */
  user(phone: string, { name, addable, username, usernameKey }: { name?: string; addable?: boolean; username?: string; usernameKey?: string } = {}): FakeUser {
    const id = digits(phone);
    let user = this.users.get(id);
    if (!user) this.users.set(id, (user = new FakeUser(this, id, name, addable, username, usernameKey)));
    return user;
  }

  /**
   * With `pairing: true`: scans the QR a line is showing. With `passkey`, the
   * account has one: the line emits `passkey` and opens after `answerPasskey()`
   * (which takes anything here).
   */
  async scan(line?: string, { timeout = DEFAULT_TIMEOUT, passkey = false }: { timeout?: number; passkey?: boolean } = {}): Promise<void> {
    const conn = await this.waitForConn(line, 'connecting', timeout);
    const link = () => { this.paired.add(conn.lineId); conn.open(); };
    if (!passkey) return link();
    conn.answerPasskey = async () => link();
    const options = { challenge: 'ZmFrZQ', rpId: 'whatsapp.com', timeout: 600000 };
    conn.emit('passkey', { options, snippet: passkeySnippet(options), expiresAt: Date.now() + options.timeout });
  }

  /**
   * Drops the connection as WhatsApp would, to test what your bot does next.
   * @param statusCode e.g. 401 logged out, 403 banned, 440 replaced, 515 restart; default: a network drop
   */
  disconnect(statusCode?: number, { line }: { line?: string } = {}): void {
    const conn = this.pick(line, (c) => c.status() !== 'closed');
    if (!conn) throw new Error('disconnect: no connected line');
    const err = new Error(statusCode ? `Closed by the server (${statusCode})` : 'Connection Closed');
    conn.drop(statusCode ? Object.assign(err, { output: { statusCode } }) : err);
  }

  /** The server rejects the next message of the bot with this error code (e.g. '463'). */
  rejectNext(code = '463'): void { this.rejections.push(code); }

  /** The time of everything the bot scheduled comes: it is delivered. */
  postScheduled(): void {
    for (const msg of this.scheduled.splice(0)) {
      const conn = this.conns.get(this.origin.get(msg) ?? '');
      this.arrive(msg);
      conn?.emit('scheduledPost', { keyId: msg.revealKeyId, ok: true, status: 'SUCCESS' });
    }
  }

  /** An incoming call offer (the `call` event). */
  async call(from: FakeUser, { video = false, line }: { video?: boolean; line?: string } = {}): Promise<void> {
    const conn = await this.waitForOpen(line);
    conn.emit('call', { id: this.nextId('CALL'), from: from.jid, chatId: from.jid, status: 'offer', isVideo: video, isGroup: false, offline: false, at: Date.now() } satisfies CallEvent);
  }

  /** Closes every connection and deletes the temporary session folder. */
  close(): void {
    for (const conn of this.conns.values()) conn.removeAllListeners();
    this.conns.clear();
    const { dir } = this;
    this.dir = null;
    // a bot that was not stopped may put a file there while it is being deleted
    for (let tries = 50; dir; tries--) {
      try { return fs.rmSync(dir, { recursive: true, force: true }); } catch (err) { if (tries === 1) throw err; }
    }
  }

  // ---- used by FakeUser ----

  /** @internal */
  nextId(prefix: string): string { return `${prefix}${++this.seq}`; }

  /** @internal strictly increasing, so two votes in the same ms keep their order */
  now(): number { return (this.lastTime = Math.max(Date.now(), this.lastTime + 1)); }

  /** @internal */
  lineOf(msg: WaMessage): string | undefined { return this.origin.get(msg as ReceivedMessage); }

  /** @internal */
  async changeMembers(id: string, jids: string[], action: GroupMembersUpdate['action'], by: string): Promise<Array<{ id: string; code: string }>> {
    const group = this.groups.get(id);
    if (!group) throw new Error(`There is no group ${id}: create it with line.createGroup()`);
    const done: GroupMembersUpdate['members'] = [];
    const codes = jids.map((jid) => {
      const user = this.user(jid.split('@')[0]!);
      const member = group.members.find((m) => m.id === jid);
      if (action === 'add') {
        if (member) return { id: jid, code: '409' };
        if (by !== jid && !user.addable) return { id: jid, code: '403' };
        const added = { id: jid, phone: user.phone, admin: false };
        group.members.push(added);
        user.joins(id);
        done.push(added);
        return { id: jid, code: '200' };
      }
      if (!member) return { id: jid, code: '404' };
      if (action === 'remove') { group.members.splice(group.members.indexOf(member), 1); user.leaves(id); } else member.admin = action === 'promote';
      done.push({ ...member });
      return { id: jid, code: '200' };
    });
    if (done.length) for (const conn of this.conns.values()) if (conn.status() === 'open') conn.emit('groupMembers', { group: id, action, members: done, by } satisfies GroupMembersUpdate);
    return codes;
  }

  /** @internal */
  isOpen(line?: string): boolean { return !!this.pick(line, (c) => c.status() === 'open'); }

  /** @internal */
  waitForOpen(line?: string, timeout = DEFAULT_TIMEOUT): Promise<FakeConnection> { return this.waitForConn(line, 'open', timeout); }

  /** @internal */
  receipt(msg: ReceivedMessage, status: 'delivered' | 'read', participant: string): void {
    const conn = this.conns.get(this.origin.get(msg) ?? '');
    const group = msg.key.remoteJid?.endsWith('@g.us') || msg.key.remoteJid === STATUS_JID;
    conn?.emit('receipt', { id: msg.key.id, remoteJid: msg.key.remoteJid, status, ...(group ? { participant } : {}) });
  }

  // ---- the fake server ----

  private pick(line: string | undefined, ok: (c: FakeConnection) => boolean): FakeConnection | undefined {
    if (line !== undefined) {
      const conn = this.conns.get(line);
      return conn && ok(conn) ? conn : undefined;
    }
    if (this.conns.size > 1) throw new Error(`The bot has several lines (${[...this.conns.keys()].join(', ')}): say which one with { line }`);
    return [...this.conns.values()].find(ok);
  }

  private waitForConn(line: string | undefined, status: ConnStatus, timeout: number): Promise<FakeConnection> {
    return waitFor<FakeConnection>(
      () => this.pick(line, (c) => c.status() === status),
      (recheck) => {
        this.events.on('conn', recheck);
        return () => this.events.off('conn', recheck);
      },
      { timeout },
      `line ${line ?? ''} to be ${status}`.replace('  ', ' ')
    );
  }

  private connect(lineId: string): FakeConnection {
    const conn = new EventEmitter() as FakeConnection;
    let status: ConnStatus = 'connecting';
    const drop = (err: Error) => {
      if (status === 'closed') return;
      status = 'closed';
      conn.emit('close', err);
      this.events.emit('conn');
    };
    const open = () => {
      if (status !== 'connecting') return;
      status = 'open';
      conn.emit('creds'); // linked: the session is saved, and startAll() finds it next time
      conn.emit('open', { me: { id: `${this.me}:1${USER_SUFFIX}`, name: 'bot' } });
      this.events.emit('conn');
    };
    Object.assign(conn, {
      lineId, open, drop,
      status: () => status,
      ping: async () => {},
      requestOfflineBatch: async () => {},
      presence: async () => {},
      read: async (keys: MessageKey[]) => { this.reads.push(...keys); },
      postStatus: async (content: Record<string, any>, audience: string[]) => this.deliverStatus(conn, content, audience),
      deleteStatus: async (key: MessageKey) => {
        await new Promise((r) => setImmediate(r)); // after a status posted just before
        for (const user of this.users.values()) {
          const i = user.statuses.findIndex((s) => s.key.id === key.id);
          if (i >= 0) user.statuses.splice(i, 1);
        }
      },
      createGroup: async (subject: string, members: string[]) => this.createGroup(subject, members),
      setGroupDescription: async () => {},
      groups: async () => [...this.groups.values()],
      groupInfo: async (id: string) => this.group(id),
      updateGroupMembers: (id: string, jids: string[], action: GroupMembersUpdate['action']) => this.changeMembers(id, jids, action, this.me + USER_SUFFIX),
      renameGroup: async (id: string, subject: string) => { this.group(id).subject = subject; },
      leaveGroup: async (id: string) => { this.groups.delete(this.group(id).id); },
      joinGroup: async (code: string) => `${code.replace(/^FAKE/, '')}@g.us`,
      unschedule: async (_jid: string, key: MessageKey) => {
        const i = this.scheduled.findIndex((m) => m.key.id === key.id);
        if (i >= 0) this.scheduled.splice(i, 1);
      },
      openAnswer: async (msg: WaMessage): Promise<OpenedAnswer | null> => msg.message?.pollUpdateMessage?.vote?.fake ?? msg.message?.encEventResponseMessage?.fake ?? null,
      findUsername: async (username: string, key?: string) => {
        const user = [...this.users.values()].find((u) => u.username?.replace(/^@/, '').toLowerCase() === username);
        if (!user) return null;
        return user.usernameKey && user.usernameKey !== key ? { keyRequired: true as const } : { id: user.jid };
      },
      groupInviteCode: async (id: string) => `FAKE${id.split('@')[0]}`,
      downloadMedia: async (msg: WaMessage) => {
        const file = this.files.get(msg.key.id ?? '');
        if (!file) throw new Error('This message has no file: send one with user.send({ image: buffer })');
        return file;
      },
      requestPairingCode: async () => 'FAKECODE',
      end: (reason?: Error) => drop(reason ?? new Error('Connection Closed')),
      logout: async () => { this.paired.delete(lineId); },
      updateBlock: async (jid: string, action: 'block' | 'unblock') => {
        if (action === 'block') this.blocked.add(jid); else this.blocked.delete(jid);
        conn.emit('blocklist', { jids: [jid], type: action === 'block' ? 'add' : 'remove' });
      },
      fetchBlocklist: async () => [...this.blocked],
      rejectCall: async () => {},
      send: async (jid: string, content: Record<string, any>, opts?: Record<string, any>) => this.deliver(conn, jid, content, opts)
    } satisfies Partial<FakeConnection>);
    this.conns.set(lineId, conn);
    // after the line has attached its listeners
    setImmediate(() => {
      if (status !== 'connecting') return;
      if (this.opts.pairing && !this.paired.has(lineId)) {
        conn.emit('qr', `fake-qr-${lineId}`);
        this.events.emit('conn');
      } else open();
    });
    return conn;
  }

  private group(id: string): GroupInfo {
    const group = this.groups.get(id);
    if (!group) throw new Error(`There is no group ${id}`);
    return group;
  }

  private createGroup(subject: string, members: string[]): CreatedGroup {
    const id = `${this.nextId('1203630')}@g.us`;
    const group: CreatedGroup = { id, subject, members: [{ id: this.me + USER_SUFFIX, phone: this.me, admin: true }], notAdded: [] };
    for (const jid of members) {
      const user = this.user(jid.split('@')[0]!);
      if (!user.addable) { group.notAdded.push({ id: jid, phone: user.phone, code: '403' }); continue; }
      user.joins(id);
      group.members.push({ id: jid, phone: user.phone, admin: false });
    }
    this.groups.set(id, { id, subject, members: [...group.members] });
    return group;
  }

  private deliverStatus(conn: FakeConnection, content: Record<string, any>, audience: string[]): WaMessage {
    const msg: ReceivedMessage = {
      key: { remoteJid: STATUS_JID, id: this.nextId('OUT'), fromMe: true },
      message: toMessage(content), messageTimestamp: Math.floor(Date.now() / 1000), content
    };
    setImmediate(() => {
      conn.emit('ack', { id: msg.key.id });
      this.origin.set(msg, conn.lineId);
      this.sent.push(msg);
      for (const jid of audience) this.user(jid.split('@')[0]!).statuses.push(msg);
      this.events.emit('sent');
    });
    return msg;
  }

  private deliver(conn: FakeConnection, jid: string, content: Record<string, any>, opts?: Record<string, any>): WaMessage {
    const msg: ReceivedMessage = {
      key: { remoteJid: jid, id: opts?.messageId ?? this.nextId('OUT'), fromMe: true },
      message: toMessage(content),
      messageTimestamp: Math.floor(Date.now() / 1000),
      content,
      ...(opts?.quoted ? { quoted: opts.quoted } : {}),
      ...(opts?.ephemeralExpiration && content.disappearingMessagesInChat == null ? { disappearsAfter: opts.ephemeralExpiration } : {}),
      ...(opts?.scheduledTimestamp ? { revealKeyId: this.nextId('KEY') } : {})
    };
    const error = this.rejections.shift();
    setImmediate(() => {
      conn.emit('ack', { id: msg.key.id, ...(error ? { error } : {}) });
      if (error) return;
      this.origin.set(msg, conn.lineId);
      if (opts?.scheduledTimestamp) this.scheduled.push(msg);
      else this.arrive(msg);
    });
    return msg;
  }

  private arrive(msg: ReceivedMessage): void {
    const jid = msg.key.remoteJid!;
    this.sent.push(msg);
    const deleted = msg.content.delete && this.sent.find((m) => m.key.id === msg.content.delete.id);
    if (deleted) deleted.deleted = true;
    if (!jid.endsWith('@g.us')) this.user(jid.split('@')[0]!);
    for (const user of this.users.values()) {
      if (!user.receives(jid)) continue;
      user.inbox.push(msg);
      const level = this.opts.receipts ?? 'delivered';
      if (level !== 'none') this.receipt(msg, 'delivered', user.jid);
      if (level === 'read') this.receipt(msg, 'read', user.jid);
    }
    this.events.emit('sent');
  }
}

/** A fake WhatsApp for one test (or one test file). */
export function createFakeWhatsApp(opts: FakeWhatsAppOptions = {}): FakeWhatsApp {
  return new FakeWhatsApp(opts);
}
