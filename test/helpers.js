'use strict';
const { EventEmitter } = require('events');
const fs = require('fs');
const os = require('os');
const path = require('path');

function tmpDir(prefix = 'wacable-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

/** Boom-like error, as Baileys produces. */
function boom(statusCode, message = 'Connection Closed', data) {
  return Object.assign(new Error(message), { output: { statusCode }, data });
}

/** In-memory transport for driving Line in tests. */
function fakeTransport() {
  const conns = [];
  let n = 0;
  const transport = {
    name: 'fake',
    bundledVersion: [2, 3000, 1],
    createCreds: () => ({ noiseKey: { k: Buffer.from('n') }, signedIdentityKey: { k: Buffer.from('s') }, registrationId: ++n }),
    reviveKey: (_t, v) => v,
    conns,
    async connect(opts) {
      const c = new EventEmitter();
      let status = 'connecting';
      Object.assign(c, {
        opts,
        sent: [],
        presences: [],
        status: () => status,
        ping: async () => {},
        requestOfflineBatch: async () => {},
        send: async (jid, content) => { const msg = { key: { remoteJid: jid, id: 'OUT' + c.sent.length, fromMe: true }, message: { conversation: content.text } }; c.sent.push(msg); return msg; },
        presence: async (jid, type) => { c.presences.push(type); },
        read: async () => {},
        requestPairingCode: async () => 'ABCD1234',
        end: () => { if (status !== 'closed') { status = 'closed'; c.emit('close', new Error('Connection Closed')); } },
        logout: async () => {},
        open: (me = { id: '5490000000001:1@s.whatsapp.net' }) => { status = 'open'; c.emit('open', { me }); },
        close: (err) => { status = 'closed'; c.emit('close', err); }
      });
      conns.push(c);
      return c;
    }
  };
  return transport;
}

const tick = () => new Promise((r) => setImmediate(r));

module.exports = { tmpDir, boom, fakeTransport, tick };
