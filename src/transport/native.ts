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
import { STATUS_JID } from '../line/statuses';
import type { BlocklistUpdate, CallEvent, Connection, ConnStatus, CreatedGroup, Receipt, RestrictionUpdate, Transport, WaVersion } from './transport';

/** proto.WebMessageInfo.Status: DELIVERY_ACK = 3, READ = 4, PLAYED = 5 */
const RECEIPT_STATUS: Record<number, Receipt['status']> = { 3: 'delivered', 4: 'read', 5: 'played' };

const OFFLINE_NODE_EVENTS = ['CB:message', 'CB:receipt', 'CB:notification', 'CB:call'] as const;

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

/** The engine's answer to "create group": who got in and who did not. */
export function toCreatedGroup(meta: { id: string; subject: string; participants: any[] }): CreatedGroup {
  const members: CreatedGroup['members'] = [];
  const notAdded: CreatedGroup['notAdded'] = [];
  for (const p of meta.participants) {
    const pn = [p.id, p.phoneNumber].find((j) => typeof j === 'string' && j.endsWith('@s.whatsapp.net'));
    const who = { id: p.id as string, ...(pn ? { phone: bareUser(pn).split('@')[0]! } : {}) };
    if (p.error) notAdded.push({ ...who, code: String(p.error) });
    else members.push({ ...who, admin: !!p.admin });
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

      const sock = makeWASocket({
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
          if (!item?.key?.fromMe || !item.key.id) continue;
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
        conn.emit('ack', { id: a.id, error: a.error });
      });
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
        send: (jid: string, content: any, opts?: any) => sock.sendMessage(jid, content, opts),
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
        raw: sock,
        requestPairingCode: (phone: string) => sock.requestPairingCode(String(phone).replace(/[^0-9]/g, '')),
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
