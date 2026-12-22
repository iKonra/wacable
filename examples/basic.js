/**
 * Minimal bot: pair by QR, answer "ping" with "pong", survive restarts, and
 * print live protocol metrics every minute.
 *
 *   npm install @ikonra/wacable
 *   node examples/basic.js
 */
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { LineManager, InboundJournal, SendGuard, NaturalnessChecker, ConnectionLog, TraceBus, renderQr, textOf } from '@ikonra/wacable';

const data = path.join(path.dirname(fileURLToPath(import.meta.url)), '.data');
const trace = new TraceBus();
const manager = new LineManager({
  authRoot: path.join(data, 'auth'),
  journal: new InboundJournal({ dir: path.join(data, 'journal') }),
  connLog: new ConnectionLog({ dir: path.join(data, 'conn-log') }),
  sendGuard: new SendGuard(),
  naturalness: new NaturalnessChecker(),
  trace
});

manager.on('qr', (line, qr) => console.log(`[${line.id}] scan this QR with WhatsApp > Linked devices\n${renderQr(qr)}`));
manager.on('state', (line, state) => console.log(`[${line.id}] ${state}`));
manager.on('close', (line, { reason, retryInMs }) => console.log(`[${line.id}] closed: ${reason}, retry in ${retryInMs} ms`));
manager.on('warn', (line, w) => console.warn(`[${line.id}]`, w));

manager.on('message', async (line, msg, { done }) => {
  try {
    // wait: SendGuard holds replies for 2 min after pairing and 30 s after a reconnect
    if (textOf(msg)?.trim().toLowerCase() === 'ping') await line.reply(msg, 'pong', { wait: 180_000 });
  } catch (err) {
    console.warn('not sent:', err.code ?? err.message);
  } finally {
    done(); // crosses the message out of the journal
  }
});

setInterval(() => {
  const { frames, messages, iq } = trace.snapshot();
  console.log('[metrics]', { frames, ackP95: messages.ack.p95, deliveryP95: messages.delivery.p95, pingP95: iq['w:p']?.p95 });
}, 60_000).unref();

manager.add('main', { phone: process.env.PHONE || null, proxy: process.env.PROXY || null });
await manager.startAll();

process.once('SIGINT', async () => { await manager.stopAll(); process.exit(0); });
