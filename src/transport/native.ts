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
import makeWASocket, { DEFAULT_CONNECTION_CONFIG, initAuthCreds, makeCacheableSignalKeyStore, proto } from '../engine/index.js';
import { languageForCountry } from '../identity/fingerprint';
import { noopLogger } from '../util/logger';
import type { Connection, ConnStatus, Receipt, Transport, WaVersion } from './transport';

/** proto.WebMessageInfo.Status: DELIVERY_ACK = 3, READ = 4, PLAYED = 5 */
const RECEIPT_STATUS: Record<number, Receipt['status']> = { 3: 'delivered', 4: 'read', 5: 'played' };

const OFFLINE_NODE_EVENTS = ['CB:message', 'CB:receipt', 'CB:notification', 'CB:call'] as const;

type BinaryNodeLike = { tag: string; attrs: Record<string, string>; content?: unknown };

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
        ...(agent ? { agent, fetchAgent: agent } : {}),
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
      sock.ev.on('connection.update', ({ connection, lastDisconnect, qr }) => {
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

      const ws = sock.ws as unknown as EventEmitter;
      ws.on('CB:ack,class:message', (node: BinaryNodeLike) => {
        const a = (node && node.attrs) || {};
        conn.emit('ack', { id: a.id, error: a.error });
      });
      ws.on('CB:ib,,offline_preview', () => conn.emit('offline:preview'));
      ws.on('CB:ib,,offline', () => conn.emit('offline:complete'));
      const touch = (node: BinaryNodeLike) => { if (node && node.attrs && node.attrs.offline != null) conn.emit('offline:activity'); };
      for (const ev of OFFLINE_NODE_EVENTS) ws.on(ev, touch);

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
        requestPairingCode: (phone: string) => sock.requestPairingCode(String(phone).replace(/[^0-9]/g, '')),
        end: (reason?: Error) => { try { sock.end(reason); } catch { /* already closed */ } },
        logout: () => sock.logout()
      });
      return conn;
    }
  };
}
