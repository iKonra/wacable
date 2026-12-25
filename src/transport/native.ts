/**
 * wacable's own WhatsApp Web transport, on the built-in engine (`src/engine`).
 *
 * Production defaults over the raw engine:
 *  - keepalive: the engine only hard-cuts after `hardTimeoutMs` of silence;
 *    wacable's tolerant keepalive does the pinging (no micro-drops);
 *  - every server ack (<ack class="message">) is surfaced, not just errors,
 *    so deaf sockets are detected;
 *  - offline-batch events are exposed so the line can drain > 100 pending;
 *  - the login payload declares the language of the line's country;
 *  - the WA Web version comes from wacable's VersionStore;
 *  - `getMessage` is backed by wacable's bounded MessageStore;
 *  - every node in and out can be traced (`ConnectOptions.trace`).
 */
import { EventEmitter } from 'node:events';
import makeWASocket, {
  downloadMediaMessage,
  DEFAULT_CONNECTION_CONFIG, encodeSignedDeviceIdentity, encodeWAMessage, generateMessageID, initAuthCreds, makeCacheableSignalKeyStore, proto,
  unpadRandomMax16
} from '../engine/index.js';
import type { CallAdapter } from '../voip/calls';
import { languageForCountry } from '../identity/fingerprint';
import { noopLogger } from '../util/logger';
import { openScheduledMessage } from '../engine/Utils/scheduled-messages.js';
import { getPlatformType } from '../engine/Utils/validate-connection.js';
import { contentOf } from '../line/automation';
import { STATUS_JID } from '../line/statuses';
import { GroupCache } from './group-cache';
import { PasskeyLink } from './passkey';
import { openSealed } from './sealed';
import type { BlocklistUpdate, CallEvent, Connection, ConnStatus, CreatedGroup, GroupInfo, GroupMember, GroupMembersUpdate, MessageKey, OpenedAnswer, Receipt, RestrictionUpdate, Transport, WaMessage, WaVersion } from './transport';

/** proto.WebMessageInfo.Status: DELIVERY_ACK = 3, READ = 4, PLAYED = 5 */
const RECEIPT_STATUS: Record<number, Receipt['status']> = { 3: 'delivered', 4: 'read', 5: 'played' };

const OFFLINE_NODE_EVENTS = ['CB:message', 'CB:status', 'CB:receipt', 'CB:notification', 'CB:call'] as const;

type BinaryNodeLike = { tag: string; attrs: Record<string, string>; content?: unknown };

/** The engine's restriction state, in the transport's terms. */
export function toRestriction(lock: { isActive?: boolean; timeEnforcementEnds?: Date; enforcementType?: string }): RestrictionUpdate {
  if (!lock.isActive) return { active: false };
  const until = lock.timeEnforcementEnds instanceof Date ? lock.timeEnforcementEnds.getTime() : NaN;
  return {
    active: true,
    ...(until > 0 ? { until } : {}),
    ...(lock.enforcementType ? { reason: String(lock.enforcementType) } : {})
  };
}

function toMember(p: any): GroupMember {
  const pn = [p.id, p.phoneNumber].find((j) => typeof j === 'string' && j.endsWith('@s.whatsapp.net'));
  return { id: p.id, ...(pn ? { phone: bareUser(pn).split('@')[0]! } : {}), admin: !!p.admin };
}

const toGroup = (meta: any): GroupInfo => ({ id: meta.id, subject: meta.subject, members: (meta.participants || []).map(toMember) });

const RESPONSES: Record<number, OpenedAnswer['response']> = { 1: 'going', 2: 'notGoing', 3: 'maybe' };

/** The engine's answer to "create group": who got in and who did not. */
export function toCreatedGroup(meta: { id: string; subject: string; participants: any[] }): CreatedGroup {
  const members: CreatedGroup['members'] = [];
  const notAdded: CreatedGroup['notAdded'] = [];
  for (const p of meta.participants) {
    const { admin, ...who } = toMember(p);
    if (p.error) notAdded.push({ ...who, code: String(p.error) });
    else members.push({ ...who, admin });
  }
  return { id: meta.id, subject: meta.subject, members, notAdded };
}

let languagePatched = false;

/**
 * The engine hardcodes `localeLanguageIso6391 = 'en'` in the login payload.
 * A real browser in Argentina sends 'es': derive it from the declared country.
 */
function patchClientPayloadLanguage(): void {
  const CP = (proto as any).ClientPayload;
  if (languagePatched || !CP || typeof CP.fromObject !== 'function') return;
  const original = CP.fromObject;
  CP.fromObject = function fromObject(this: unknown, object: any) {
    const ua = object && object.userAgent;
    if (ua && ua.localeCountryIso31661Alpha2) {
      const lang = languageForCountry(ua.localeCountryIso31661Alpha2);
      if (lang) ua.localeLanguageIso6391 = lang;
    }
    return original.call(this, object);
  };
  languagePatched = true;
}

export interface NativeTransportOptions {
  /** extra options merged into the engine socket config (advanced) */
  socketOptions?: Record<string, unknown>;
}

export function createNativeTransport({ socketOptions = {} }: NativeTransportOptions = {}): Transport {
  patchClientPayloadLanguage();
  const bundledVersion = ((DEFAULT_CONNECTION_CONFIG as any)?.version as WaVersion | undefined) || null;

  return {
    name: 'wacable',
    bundledVersion,
    createCreds: () => initAuthCreds() as unknown as Record<string, any>,
    reviveKey: (type, value) => (type === 'app-state-sync-key' ? proto.Message.AppStateSyncKeyData.fromObject(value) : value),
    protoCodec: {
      encode: (m) => Buffer.from(proto.Message.encode(m as proto.IMessage).finish()).toString('base64'),
      decode: (s) => proto.Message.decode(Buffer.from(s, 'base64')) as unknown as Record<string, any>
    },

    async connect({ auth, identity, agent, version, getMessage, retryCache, hardTimeoutMs, logger, trace }) {
      const conn = new EventEmitter() as Connection & { sock: unknown };
      const log: any = logger && typeof logger.child === 'function' ? logger : noopLogger;
      let status: ConnStatus = 'connecting';

      const groups = new GroupCache((id) => sock.groupMetadata(id));
      const sock: ReturnType<typeof makeWASocket> = makeWASocket({
        auth: { creds: auth.creds as any, keys: makeCacheableSignalKeyStore(auth.keys as any, log) },
        logger: log,
        browser: identity.browser as [string, string, string],
        countryCode: identity.country,
        ...(version ? { version } : {}),
        // uploads use fetchAgent, downloads (media, history, app state) options.agent
        ...(agent ? { agent, fetchAgent: agent, options: { agent } } : {}),
        ...(trace ? { trace } : {}),
        getMessage: getMessage as any,
        msgRetryCounterCache: retryCache as any,
        cachedGroupMetadata: (id: string) => groups.get(id),
        markOnlineOnConnect: false,
        syncFullHistory: false,
        generateHighQualityLinkPreview: false,
        connectTimeoutMs: 18000 + Math.floor(Math.random() * 7000),
        keepAliveIntervalMs: hardTimeoutMs - 5000, // the engine cuts after interval + 5 s of silence
        defaultQueryTimeoutMs: 60000,
        ...socketOptions
      } as any);

      sock.ev.on('creds.update', () => conn.emit('creds'));
      sock.ev.on('connection.update', ({ connection, lastDisconnect, qr, reachoutTimeLock }) => {
        if (reachoutTimeLock) conn.emit('restriction', toRestriction(reachoutTimeLock));
        if (qr) conn.emit('qr', qr);
        if (connection === 'open') {
          status = 'open';
          conn.emit('open', { me: sock.user || (auth.creds as any).me || null });
        } else if (connection === 'close') {
          if (status === 'closed') return;
          status = 'closed';
          conn.emit('close', (lastDisconnect && lastDisconnect.error) || new Error('Connection Closed'));
        }
      });
      sock.ev.on('messages.upsert', (up) => conn.emit('messages', up));
      sock.ev.on('messaging-history.set', ({ messages }: { messages: any[] }) => {
        const statuses = (messages || []).filter((m) => m?.key?.remoteJid === STATUS_JID);
        if (statuses.length) conn.emit('statuses', statuses);
      });
      sock.ev.on('group-participants.update', ({ id, author, participants, action }: any) => {
        if (!['add', 'remove', 'promote', 'demote'].includes(action)) return;
        conn.emit('groupMembers', { group: id, action, members: (participants || []).map(toMember), ...(author ? { by: author } : {}) } satisfies GroupMembersUpdate);
      });
      sock.ev.on('scheduled-message.reveal', ({ rkid, rk, st }) => {
        if (rkid && rk) conn.emit('reveal', { keyId: rkid, key: Buffer.from(rk, 'base64url').toString('base64'), ...(Number(st) > 0 ? { at: Number(st) * 1000 } : {}) });
      });
      sock.ev.on('scheduled-message.post', ({ rkid, status }) => {
        if (rkid && status) conn.emit('scheduledPost', { keyId: rkid, ok: status === 'SUCCESS', status });
      });
      // Delivery / read / played receipts for what we sent: 1:1 chats arrive as
      // status updates, groups as per-member receipts.
      sock.ev.on('messages.update', (updates: any[]) => {
        for (const u of updates || []) {
          const status = RECEIPT_STATUS[u?.update?.status as number];
          if (status && u.key?.fromMe && u.key.id) conn.emit('receipt', { id: u.key.id, remoteJid: u.key.remoteJid, status } satisfies Receipt);
        }
      });
      sock.ev.on('message-receipt.update', (items: any[]) => {
        for (const item of items || []) {
          const r = item?.receipt || {};
          // a 1:1 receipt also comes as a status update, reported above
          if (!item?.key?.fromMe || !item.key.id || !item.key.remoteJid?.endsWith('@g.us') && item.key.remoteJid !== STATUS_JID) continue;
          const status: Receipt['status'] = r.playedTimestamp ? 'played' : r.readTimestamp ? 'read' : 'delivered';
          conn.emit('receipt', { id: item.key.id, remoteJid: item.key.remoteJid, participant: r.userJid, status } satisfies Receipt);
        }
      });

      sock.ev.on('call', (calls: any[]) => {
        for (const c of calls || []) {
          if (!c || !c.id) continue;
          conn.emit('call', {
            id: c.id,
            from: c.from,
            chatId: c.chatId,
            ...(c.callerPn ? { callerPn: c.callerPn } : {}),
            status: c.status,
            ...(c.isVideo != null ? { isVideo: !!c.isVideo } : {}),
            ...(c.isGroup != null ? { isGroup: !!c.isGroup } : {}),
            ...(c.groupJid ? { groupJid: c.groupJid } : {}),
            offline: !!c.offline,
            at: c.date instanceof Date ? c.date.getTime() : Date.now()
          } satisfies CallEvent);
        }
      });
      sock.ev.on('blocklist.update', ({ blocklist, type }: { blocklist: string[]; type: 'add' | 'remove' }) => {
        conn.emit('blocklist', { jids: (blocklist || []).filter(Boolean), type } satisfies BlocklistUpdate);
      });

      const ws = sock.ws as unknown as EventEmitter;
      ws.on('CB:ack,class:message', (node: BinaryNodeLike) => {
        const a = (node && node.attrs) || {};
        if (a.error && a.from) groups.forget(a.from);
        conn.emit('ack', { id: a.id, error: a.error });
      });
      ws.on('CB:notification,type:w:gp2', (node: BinaryNodeLike) => { if (node?.attrs?.from) groups.forget(node.attrs.from); });
      // an account with a passkey asks for it halfway through the link
      const passkey = new PasskeyLink({
        creds: auth.creds as any,
        deviceType: getPlatformType(identity.browser[1]!),
        query: (node) => sock.query(node as any) as Promise<any>,
        onCreds: () => conn.emit('creds'),
        onRequest: (request) => {
          (sock as any).holdPairingQR(request.expiresAt - Date.now());
          conn.emit('passkey', request);
        },
        onCode: (info) => conn.emit('passkeyCode', info)
      });
      const passkeyStep = (step: Promise<void>) => void step.catch((err) => { log.warn({ err }, 'the passkey link failed'); conn.emit('passkeyFailed', err); });
      ws.on('CB:notification,type:passkey_prologue_request', (node: any) => passkeyStep(passkey.requested(node)));
      ws.on('CB:notification,type:crsc_continuation', (node: any) => passkeyStep(passkey.continued(node)));
      ws.on('CB:ib,,offline_preview', () => conn.emit('offline:preview'));
      ws.on('CB:ib,,offline', () => conn.emit('offline:complete'));
      const touch = (node: BinaryNodeLike) => { if (node && node.attrs && node.attrs.offline != null) conn.emit('offline:activity'); };
      const callAdapter = makeCallAdapter(sock as any, ws);
      for (const ev of OFFLINE_NODE_EVENTS) ws.on(ev, touch);
      // Each status is encrypted for the people it is for. This account goes
      // in too, or the status would not show up on its own phone.
      const statusJidList = (audience: string[]) => [...new Set([...audience, bareUser((auth.creds as any).me.id)])];

      Object.assign(conn, {
        sock,
        status: () => status,
        ping: (timeoutMs: number) => sock.query({
          tag: 'iq', attrs: { to: 's.whatsapp.net', type: 'get', xmlns: 'w:p' }, content: [{ tag: 'ping', attrs: {} }]
        }, timeoutMs).then(() => {}),
        requestOfflineBatch: () => sock.sendNode({ tag: 'ib', attrs: {}, content: [{ tag: 'offline_batch', attrs: { count: '100' } }] }),
        send: async (jid: string, content: any, opts: any = {}) => {
          // what goes to a group disappears with the rest of it
          const timer = jid.endsWith('@g.us') && !opts.groupStatus && opts.ephemeralExpiration === undefined ? (await groups.get(jid)).ephemeralDuration : 0;
          const sent = await sock.sendMessage(jid, content, timer ? { ...opts, ephemeralExpiration: timer } : opts);
          if ('disappearingMessagesInChat' in content) groups.forget(jid);
          return sent;
        },
        presence: (jid: string, type: any) => sock.sendPresenceUpdate(type, jid),
        read: (keys: any[]) => sock.readMessages(keys),
        downloadMedia: async (msg: any) => {
          const get = (m: any) => downloadMediaMessage(m, 'buffer', { options: agent ? { agent } : {} } as any) as Promise<Buffer>;
          try {
            return await get(msg);
          } catch (err: any) {
            // WhatsApp drops files after a while: ask the sender's phone for it again, once
            if (![404, 410].includes(err?.output?.statusCode)) throw err;
            return get(await sock.updateMediaMessage(msg));
          }
        },
        postStatus: (content: any, audience: string[], style: any) => sock.sendMessage(STATUS_JID, content, { ...style, statusJidList: statusJidList(audience) }),
        deleteStatus: async (key: any, audience: string[]) => { await sock.sendMessage(STATUS_JID, { delete: key }, { statusJidList: statusJidList(audience) }); },
        createGroup: async (subject: string, members: string[]) => {
          const meta = await sock.groupCreate(subject, members);
          for (const p of meta.participants) {
            if (!p.phoneNumber && p.id.endsWith('@lid')) p.phoneNumber = (await sock.signalRepository.lidMapping.getPNForLID(p.id)) || undefined;
          }
          return toCreatedGroup(meta);
        },
        setGroupDescription: (id: string, description: string) => sock.groupUpdateDescription(id, description),
        groupInviteCode: async (id: string) => {
          const code = await sock.groupInviteCode(id);
          if (!code) throw new Error(`WhatsApp gave no invite code for ${id}`);
          return code;
        },
        groups: async () => Object.values(await sock.groupFetchAllParticipating()).map(toGroup),
        groupInfo: async (id: string) => toGroup(await sock.groupMetadata(id)),
        updateGroupMembers: async (id: string, jids: string[], action: GroupMembersUpdate['action']) => {
          const results = await sock.groupParticipantsUpdate(id, jids, action);
          groups.forget(id);
          return results.map((r) => ({ id: String(r.jid), code: String(r.status) }));
        },
        renameGroup: (id: string, subject: string) => sock.groupUpdateSubject(id, subject),
        leaveGroup: (id: string) => sock.groupLeave(id),
        joinGroup: (code: string) => sock.groupAcceptInvite(code),
        unschedule: (jid: string, key: MessageKey, keyId: string) => sock.unscheduleMessage(jid, { id: key.id ?? null, participant: key.participant ?? null }, keyId),
        openScheduled: ({ encIv, encPayload, secret }: any, key: Buffer) => openScheduledMessage({ encIv, encPayload }, key, secret) as Record<string, any>,
        openAnswer: (msg: WaMessage, original: any) => openAnswer(sock, msg, original),
        findUsername: async (username: string, key?: string) => {
          const found = await sock.resolveUsername(username, { key });
          return found?.lid ? { id: found.lid } : found?.keyRequired ? { keyRequired: true } : null;
        },
        raw: sock,
        requestPairingCode: (phone: string) => sock.requestPairingCode(String(phone).replace(/[^0-9]/g, '')),
        answerPasskey: (answer: string | object) => passkey.answer(answer),
        confirmPasskey: () => passkey.confirm(),
        end: (reason?: Error) => { try { sock.end(reason); } catch { /* already closed */ } },
        logout: () => sock.logout(),
        updateBlock: (jid: string, action: 'block' | 'unblock') => sock.updateBlockStatus(jid, action),
        fetchBlocklist: async () => ((await sock.fetchBlocklist()) || []).filter((j): j is string => typeof j === 'string'),
        rejectCall: (callId: string, from: string) => sock.rejectCall(callId, from),
        callAdapter
      });
      return conn;
    }
  };
}

const bareUser = (jid: string) => {
  const [user, server] = jid.split('@');
  return `${user.split(':')[0]}@${server}`;
};

/** Every JID a user goes by. The other side may have used any of them to encrypt. */
async function formsOf(sock: any, key: MessageKey | null): Promise<string[]> {
  const me = sock.authState.creds.me;
  const known: string[] = (!key || key.fromMe ? [me.lid, me.id] : key.participant ? [key.participant, key.participantAlt] : [key.remoteJid, key.remoteJidAlt]).filter(Boolean).map(bareUser);
  const mapping = sock.signalRepository.lidMapping;
  for (const jid of [...known]) {
    const other = await (jid.endsWith('@lid') ? mapping.getPNForLID(jid) : mapping.getLIDForPN(jid)).catch(() => null);
    if (other) known.push(bareUser(other));
  }
  return [...new Set(known)];
}

export async function openAnswer(sock: any, msg: WaMessage, { id, secret, author }: { id: string; secret: Buffer; author: MessageKey | null }): Promise<OpenedAnswer | null> {
  const c = contentOf(msg);
  const [authors, senders] = await Promise.all([formsOf(sock, author), formsOf(sock, msg.key)]);
  const open = (use: Parameters<typeof openSealed>[0], sealed: any) => openSealed(use, sealed ?? {}, { id, secret, authors, senders });
  if (c?.pollUpdateMessage) {
    const plain = open('Poll Vote', c.pollUpdateMessage.vote);
    return plain && { options: (proto.Message.PollVoteMessage.decode(plain).selectedOptions ?? []).map((h) => Buffer.from(h).toString('hex')) };
  }
  if (c?.encEventResponseMessage) {
    const plain = open('Event Response', c.encEventResponseMessage);
    const answer = plain && proto.Message.EventResponseMessage.decode(plain);
    const response = answer && RESPONSES[Number(answer.response)];
    return response ? { response, ...(Number(answer.timestampMs) > 0 ? { at: Number(answer.timestampMs) } : {}) } : null;
  }
  if (c?.secretEncryptedMessage) {
    // only the author may edit
    if (!authors.some((a) => senders.includes(a))) return null;
    const plain = open('Message Edit', c.secretEncryptedMessage);
    if (!plain) return null;
    const inner = proto.Message.decode(plain) as Record<string, any>;
    const edit = contentOf({ key: {}, message: inner })?.protocolMessage;
    if (edit?.key?.id && edit.key.id !== id) return null;
    return { edited: edit?.editedMessage ?? inner };
  }
  return null;
}

/** Voice calls over the engine: raw call stanzas, Signal for the call key, usync for devices. */
function makeCallAdapter(sock: any, ws: EventEmitter): CallAdapter {
  const creds = () => sock.authState.creds;
  return {
    selfLid: () => creds()?.me?.lid || null,
    async resolveLid(jid) {
      if (jid.endsWith('@lid')) return bareUser(jid);
      const pn = jid.includes('@') ? bareUser(jid.replace(/@c\.us$/, '@s.whatsapp.net')) : `${jid.replace(/[^0-9]/g, '')}@s.whatsapp.net`;
      const mapping = sock.signalRepository.lidMapping;
      let lid: string | null = await mapping.getLIDForPN(pn);
      if (!lid) {
        await sock.getUSyncDevices([pn], false, false); // stores the PN → LID mapping it learns
        lid = await mapping.getLIDForPN(pn);
      }
      if (!lid) throw Object.assign(new Error(`no LID known for ${pn} (not on WhatsApp?)`), { code: 'NO_LID' });
      return bareUser(lid);
    },
    async devices(userLid) {
      const found: Array<{ jid: string }> = await sock.getUSyncDevices([userLid], true, false);
      return [...new Set(found.map((d) => d.jid).filter((j) => typeof j === 'string' && j.endsWith('@lid')))];
    },
    async encryptCallKey(deviceJid, callKey) {
      await sock.assertSessions([deviceJid]);
      const data = encodeWAMessage(proto.Message.fromObject({ call: { callKey: Buffer.from(callKey) } }));
      const { type, ciphertext } = await sock.signalRepository.encryptMessage({ jid: deviceJid, data });
      return { type, ciphertext: Buffer.from(ciphertext) };
    },
    async decryptCallKey(fromJid, type, ciphertext) {
      const plain: Uint8Array = await sock.signalRepository.decryptMessage({ jid: fromJid, type, ciphertext: Buffer.from(ciphertext) });
      const msg = proto.Message.decode(unpadRandomMax16(plain));
      const key = msg.call && msg.call.callKey;
      if (!key || !key.length) throw Object.assign(new Error('the offer carries no call key'), { code: 'NO_CALL_KEY' });
      return Buffer.from(key);
    },
    deviceIdentity: () => (creds()?.account ? encodeSignedDeviceIdentity(creds().account, true) : null),
    async privacyToken(userLid) {
      try {
        const got = await sock.authState.keys.get('tctoken', [userLid]);
        const token = got && got[userLid] && got[userLid].token;
        return token && token.length ? Buffer.from(token) : null;
      } catch {
        return null;
      }
    },
    messageId: () => generateMessageID(),
    sendNode: (node) => sock.sendNode(node),
    onCallNode(fn) {
      const handler = (node: any) => fn(node);
      ws.on('CB:call', handler);
      ws.on('CB:ack,class:call', handler);
      return () => { ws.off('CB:call', handler); ws.off('CB:ack,class:call', handler); };
    }
  };
}
