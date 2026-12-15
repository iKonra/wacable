'use strict';
/**
 * Baileys transport adapter. The ONLY file in wacable that imports Baileys.
 *
 * `@whiskeysockets/baileys` is an optional peer dependency, loaded with a
 * dynamic `import()` (Baileys 7 is ESM-only; no require(esm) tricks).
 *
 * What the adapter replaces or works around:
 *  - `useMultiFileAuthState`   -> wacable's crash-safe file auth state
 *  - built-in 30 s keepalive   -> hard cut only after 3 min; wacable pings
 *  - single offline batch      -> offline events exposed for the drain
 *  - silent good acks          -> every <ack class="message"> is surfaced
 *  - locale hardcoded to 'en'  -> language derived from the line's country
 *  - fetchLatestBaileysVersion -> wacable's VersionStore
 *  - makeInMemoryStore (gone)  -> wacable's MessageStore via getMessage
 */

const SILENT_LOGGER = {
  level: 'silent',
  child() { return SILENT_LOGGER; },
  trace() {}, debug() {}, info() {}, warn() {}, error() {}, fatal() {}
};

const OFFLINE_NODE_EVENTS = ['CB:message', 'CB:receipt', 'CB:notification', 'CB:call'];

function patchClientPayloadLanguage(proto, getLanguage) {
  const CP = proto && proto.ClientPayload;
  if (!CP || typeof CP.fromObject !== 'function' || CP.fromObject.__wacable) return;
  const original = CP.fromObject;
  const patched = function fromObject(object) {
    const ua = object && object.userAgent;
    if (ua && ua.localeCountryIso31661Alpha2) {
      const lang = getLanguage(ua.localeCountryIso31661Alpha2);
      if (lang) ua.localeLanguageIso6391 = lang;
    }
    return original.call(this, object);
  };
  patched.__wacable = true;
  CP.fromObject = patched;
}

/**
 * @param {object} [opts]
 * @param {object} [opts.baileys] an already imported Baileys module (for tests or custom builds)
 * @param {object} [opts.socketOptions] extra options merged into makeWASocket's config
 * @returns {Promise<import('./transport').Transport>}
 */
async function createBaileysTransport({ baileys, socketOptions = {} } = {}) {
  const lib = baileys || await import('@whiskeysockets/baileys');
  const B = lib.default && typeof lib.default === 'object' && lib.default.makeWASocket ? lib.default : lib;
  const makeWASocket = B.makeWASocket || (typeof lib.default === 'function' ? lib.default : null);
  if (typeof makeWASocket !== 'function') throw new Error('wacable: could not find makeWASocket in the Baileys module');
  const { initAuthCreds, makeCacheableSignalKeyStore, proto, DEFAULT_CONNECTION_CONFIG } = B;
  const { languageForCountry } = require('../identity/fingerprint');
  patchClientPayloadLanguage(proto, languageForCountry);

  const bundledVersion = (DEFAULT_CONNECTION_CONFIG && DEFAULT_CONNECTION_CONFIG.version) || null;

  return {
    name: 'baileys',
    bundledVersion,
    createCreds: () => initAuthCreds(),
    reviveKey: (type, value) => (type === 'app-state-sync-key' && proto ? proto.Message.AppStateSyncKeyData.fromObject(value) : value),
    protoCodec: proto ? {
      encode: (m) => Buffer.from(proto.Message.encode(m).finish()).toString('base64'),
      decode: (s) => proto.Message.decode(Buffer.from(s, 'base64'))
    } : null,

    async connect({ auth, identity, agent, version, getMessage, retryCache, hardTimeoutMs, logger }) {
      const { EventEmitter } = require('events');
      const conn = new EventEmitter();
      const log = logger && typeof logger.child === 'function' ? logger : SILENT_LOGGER;
      let status = 'connecting';

      const sock = makeWASocket({
        auth: { creds: auth.creds, keys: makeCacheableSignalKeyStore ? makeCacheableSignalKeyStore(auth.keys, log) : auth.keys },
        logger: log,
        browser: identity.browser,
        countryCode: identity.country,
        ...(version ? { version } : {}),
        ...(agent ? { agent, fetchAgent: agent } : {}),
        getMessage,
        msgRetryCounterCache: retryCache,
        markOnlineOnConnect: false,
        syncFullHistory: false,
        generateHighQualityLinkPreview: false,
        connectTimeoutMs: 18000 + Math.floor(Math.random() * 7000),
        keepAliveIntervalMs: hardTimeoutMs - 5000, // Baileys cuts after interval + 5 s of silence
        defaultQueryTimeoutMs: 60000,
        ...socketOptions
      });

      sock.ev.on('creds.update', () => conn.emit('creds'));
      sock.ev.on('connection.update', ({ connection, lastDisconnect, qr }) => {
        if (qr) conn.emit('qr', qr);
        if (connection === 'open') {
          status = 'open';
          conn.emit('open', { me: sock.user || auth.creds.me || null });
        } else if (connection === 'close') {
          if (status === 'closed') return;
          status = 'closed';
          conn.emit('close', (lastDisconnect && lastDisconnect.error) || new Error('Connection Closed'));
        }
      });
      sock.ev.on('messages.upsert', (up) => conn.emit('messages', up));

      const ws = sock.ws;
      if (ws && typeof ws.on === 'function') {
        ws.on('CB:ack,class:message', (node) => {
          const a = (node && node.attrs) || {};
          conn.emit('ack', { id: a.id, error: a.error });
        });
        ws.on('CB:ib,,offline_preview', () => conn.emit('offline:preview'));
        ws.on('CB:ib,,offline', () => conn.emit('offline:complete'));
        const touch = (node) => { if (node && node.attrs && node.attrs.offline != null) conn.emit('offline:activity'); };
        for (const ev of OFFLINE_NODE_EVENTS) ws.on(ev, touch);
      }

      Object.assign(conn, {
        sock,
        status: () => status,
        ping: (timeoutMs) => sock.query({
          tag: 'iq', attrs: { to: 's.whatsapp.net', type: 'get', xmlns: 'w:p' }, content: [{ tag: 'ping', attrs: {} }]
        }, timeoutMs).then(() => {}),
        requestOfflineBatch: () => sock.sendNode({ tag: 'ib', attrs: {}, content: [{ tag: 'offline_batch', attrs: { count: '100' } }] }),
        send: (jid, content, opts) => sock.sendMessage(jid, content, opts),
        presence: (jid, type) => sock.sendPresenceUpdate(type, jid),
        read: (keys) => sock.readMessages(keys),
        requestPairingCode: (phone) => sock.requestPairingCode(String(phone).replace(/[^0-9]/g, '')),
        end: (reason) => { try { sock.end(reason); } catch (_) {} },
        logout: () => sock.logout()
      });
      return conn;
    }
  };
}

module.exports = { createBaileysTransport, patchClientPayloadLanguage };
