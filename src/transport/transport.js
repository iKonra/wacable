'use strict';
/**
 * The transport boundary.
 *
 * wacable never talks to a WhatsApp library directly. Everything protocol-
 * specific lives behind this small interface, so the line logic (reconnects,
 * health, journal, send rules) does not depend on Baileys and the protocol
 * implementation can be swapped (see docs/ROADMAP.md: native transport).
 *
 * @typedef {object} Transport
 * @property {string} name
 * @property {number[]|null} bundledVersion WA Web version the implementation was tested with
 * @property {() => object} createCreds creates a brand new identity
 * @property {(type: string, value: any) => any} reviveKey post-process a stored key
 * @property {(opts: ConnectOptions) => Promise<Connection>} connect
 *
 * @typedef {object} ConnectOptions
 * @property {string} lineId
 * @property {{creds: object, keys: object}} auth
 * @property {{browser: string[], country: string, language: string}} identity
 * @property {import('https').Agent|null} agent proxy agent for socket AND media
 * @property {number[]|undefined} version WA Web version to announce
 * @property {(key: object) => Promise<object|undefined>} getMessage
 * @property {object} retryCache get/set/del/flushAll cache, alive across reconnects
 * @property {number} hardTimeoutMs silence after which the transport may drop the socket
 * @property {object} logger
 *
 * @typedef {import('events').EventEmitter & ConnectionMethods} Connection
 * Events:
 *   'qr' (qr: string)                       pairing QR
 *   'open' ({ me: { id: string, name?: string } })
 *   'close' (error)                         Boom-shaped error, see core/close.describeClose
 *   'creds' ()                              credentials changed: persist them
 *   'messages' ({ type: 'notify'|'append', messages: object[] })
 *   'ack' ({ id: string, error?: string })  server ack of an outgoing message
 *   'offline:preview' | 'offline:activity' | 'offline:complete'
 *
 * @typedef {object} ConnectionMethods
 * @property {() => 'connecting'|'open'|'closed'} status
 * @property {(timeoutMs: number) => Promise<void>} ping
 * @property {() => Promise<void>} requestOfflineBatch
 * @property {(jid: string, content: object, opts?: object) => Promise<object>} send returns the sent message (with key.id)
 * @property {(jid: string, type: 'composing'|'recording'|'paused'|'available'|'unavailable') => Promise<void>} presence
 * @property {(keys: object[]) => Promise<void>} read
 * @property {(phone: string) => Promise<string>} requestPairingCode
 * @property {(reason?: Error) => void} end
 * @property {() => Promise<void>} logout
 */

const REQUIRED = ['connect', 'createCreds'];

/** Throws a clear error if `t` does not look like a Transport. */
function assertTransport(t) {
  for (const k of REQUIRED) {
    if (!t || typeof t[k] !== 'function') throw new TypeError(`wacable: transport is missing ${k}()`);
  }
  return t;
}

/** Turns a phone number or JID into a user JID. */
function toJid(chat) {
  const s = String(chat || '');
  if (s.includes('@')) return s;
  const digits = s.replace(/[^0-9]/g, '');
  if (!digits) throw new TypeError(`wacable: invalid chat "${chat}"`);
  return `${digits}@s.whatsapp.net`;
}

module.exports = { assertTransport, toJid };
