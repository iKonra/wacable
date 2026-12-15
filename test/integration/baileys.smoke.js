'use strict';
// Needs `npm install --no-save @whiskeysockets/baileys@7.0.1`. Never reaches WhatsApp:
// the socket points to a closed local port.
const test = require('node:test');
const assert = require('node:assert/strict');
const { createBaileysTransport } = require('../../src/transport/baileys');
const { Line } = require('../../src');
const { tmpDir } = require('../helpers');

test('Baileys adapter loads and wires a line', async () => {
  const transport = await createBaileysTransport({ socketOptions: { waWebSocketUrl: 'ws://127.0.0.1:9' } });
  assert.equal(transport.name, 'baileys');
  const creds = transport.createCreds();
  assert.ok(creds.noiseKey && creds.signedIdentityKey && creds.registrationId != null);
  const codec = transport.protoCodec;
  assert.equal(codec.decode(codec.encode({ conversation: 'hi' })).conversation, 'hi');

  const line = new Line({ id: 'smoke', transport, authDir: tmpDir() + '/smoke', versionStore: null, phone: '5490000000001' });
  const closed = new Promise((r) => line.once('close', r));
  await line.start();
  const ev = await closed;
  assert.equal(ev.reason, 'transient');
  await line.stop();
});
