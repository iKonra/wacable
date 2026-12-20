/**
 * Voice call test: links a line by QR, then either calls a number, plays three
 * beeps when they answer and echoes them, or answers incoming calls and echoes.
 *
 *   npm install @ikonra/wacable qrcode-terminal
 *   node examples/call.js 5491100000000   # call this number (country code first)
 *   node examples/call.js                 # wait for calls, answer, echo
 *
 * Calls are experimental: every state change and warning is printed so a
 * failed call shows where it stopped.
 */
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { LineManager } from '@ikonra/wacable';

const target = process.argv[2];
const data = path.join(path.dirname(fileURLToPath(import.meta.url)), '.data');
const manager = new LineManager({ authRoot: path.join(data, 'auth') });

manager.on('qr', async (line, qr) => {
  console.log(`[${line.id}] scan this QR with WhatsApp > Linked devices`);
  try { (await import('qrcode-terminal')).default.generate(qr, { small: true }); } catch { console.log(qr); }
});
manager.on('state', (line, state) => console.log(`[${line.id}] ${state}`));
manager.on('close', (line, { reason, info, retryInMs }) => console.log(`[${line.id}] closed: ${reason} (${info.statusCode ?? ''} ${info.message ?? ''}), retry in ${retryInMs} ms`));
manager.on('warn', (line, w) => console.warn(`[${line.id}] warn`, w));

function follow(call) {
  console.log(`call ${call.id} (${call.direction}) with ${call.peer}`);
  let heard = 0;
  call.on('state', (s) => console.log(`  state: ${s}`));
  call.on('warn', (w) => console.warn('  warn:', w.code, w.error?.message || w.message || w.status || ''));
  call.on('audio', () => { if (++heard % 50 === 1) console.log(`  audio frames received: ${heard}`); });
  call.on('ended', (reason) => console.log(`  ended: ${reason}; stats`, call.stats()));
}

/** Three short beeps, 16 kHz mono. */
function beeps() {
  const pcm = new Int16Array(16000 * 1.2);
  for (let i = 0; i < pcm.length; i++) if (i % 6400 < 3200) pcm[i] = Math.round(6000 * Math.sin((2 * Math.PI * 660 * i) / 16000));
  return pcm;
}

const echo = (call) => call.on('audio', (pcm) => call.sendAudio(pcm));

const line = manager.add('call-test');

line.on('incomingCall', async (call) => {
  follow(call);
  await call.answer();
  echo(call);
});

let placed = false;
line.on('open', async () => {
  if (!target) { console.log('waiting for calls… call this number from another phone'); return; }
  if (placed) return; // reconnected: don't ring again
  placed = true;
  try {
    const call = await line.call(target);
    follow(call);
    call.on('state', (s) => { if (s === 'active') { call.sendAudio(beeps()); setTimeout(() => echo(call), 1200); } });
    call.on('ended', () => setTimeout(() => manager.stopAll().then(() => process.exit(0)), 1000));
    setTimeout(() => call.hangup(), 120_000).unref();
  } catch (err) {
    console.error('could not place the call:', err.code || '', err.message);
    await manager.stopAll();
    process.exit(1);
  }
});

await manager.startAll();
process.once('SIGINT', async () => { await manager.stopAll(); process.exit(0); });
