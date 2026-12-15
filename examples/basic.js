'use strict';
/**
 * Minimal bot: pair by QR, answer "ping" with "pong", survive restarts.
 *
 *   npm install wacable @whiskeysockets/baileys@7.0.1 qrcode-terminal
 *   node examples/basic.js
 */
const path = require('path');
const { LineManager, InboundJournal, SendGuard, NaturalnessChecker, ConnectionLog, installQuietLibsignal } = require('wacable');
const { createBaileysTransport } = require('wacable/baileys');

installQuietLibsignal();

(async () => {
  const data = path.join(__dirname, '.data');
  const manager = new LineManager({
    transport: await createBaileysTransport(),
    authRoot: path.join(data, 'auth'),
    journal: new InboundJournal({ dir: path.join(data, 'journal') }),
    connLog: new ConnectionLog({ dir: path.join(data, 'conn-log') }),
    sendGuard: new SendGuard(),
    naturalness: new NaturalnessChecker()
  });

  manager.on('qr', (line, qr) => {
    console.log(`[${line.id}] scan this QR with WhatsApp > Linked devices`);
    try { require('qrcode-terminal').generate(qr, { small: true }); } catch { console.log(qr); }
  });
  manager.on('state', (line, state) => console.log(`[${line.id}] ${state}`));
  manager.on('close', (line, { reason, retryInMs }) => console.log(`[${line.id}] closed: ${reason}, retry in ${retryInMs} ms`));
  manager.on('warn', (line, w) => console.warn(`[${line.id}]`, w));

  manager.on('message', async (line, msg, { done }) => {
    const text = msg.message?.conversation || msg.message?.extendedTextMessage?.text || '';
    try {
      if (text.trim().toLowerCase() === 'ping') await line.send(msg.key.remoteJid, { text: 'pong' });
    } catch (err) {
      console.warn('send blocked:', err.code, err.retryInMs ?? '');
    } finally {
      done(); // crosses the message out of the journal
    }
  });

  manager.add('main', { phone: process.env.PHONE || null, proxy: process.env.PROXY || null });
  await manager.startAll();

  process.once('SIGINT', async () => { await manager.stopAll(); process.exit(0); });
})();
