/**
 * Voice call test: links a line by QR, then either calls a number and plays a
 * tone, or answers incoming calls and echoes back what it hears.
 *
 *   npm install @ikonra/wacable opusscript qrcode-terminal
 *   node examples/call.js 5491100000000   # call this number, play a 440 Hz tone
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
manager.on('warn', (line, w) => console.warn(`[${line.id}] warn`, w));

function follow(call) {
  console.log(`call ${call.id} (${call.direction}) with ${call.peer}`);
  let heard = 0;
  call.on('state', (s) => console.log(`  state: ${s}`));
  call.on('warn', (w) => console.warn('  warn:', w.code, w.error?.message || w.message || w.status || ''));
  call.on('audio', () => { if (++heard % 50 === 1) console.log(`  audio frames received: ${heard}`); });
  call.on('ended', (reason) => console.log(`  ended: ${reason}; stats`, call.stats()));
}

/** 60 ms of a sine tone, 16 kHz mono. */
function tone(hz, phase) {
  const pcm = new Int16Array(960);
  for (let i = 0; i < pcm.length; i++) pcm[i] = Math.round(6000 * Math.sin(2 * Math.PI * hz * (phase + i) / 16000));
  return pcm;
}

const line = manager.add('call-test');

line.on('incomingCall', async (call) => {
  follow(call);
  await call.answer();
  call.on('audio', (pcm) => call.sendAudio(pcm)); // echo
});

line.on('open', async () => {
  if (!target) { console.log('waiting for calls… call this number from another phone'); return; }
  const call = await line.call(target);
  follow(call);
  let phase = 0;
  const timer = setInterval(() => { call.sendAudio(tone(440, phase)); phase += 960; }, 60);
  call.on('ended', () => clearInterval(timer));
  setTimeout(() => call.hangup(), 45_000);
});

await manager.startAll();
process.once('SIGINT', async () => { await manager.stopAll(); process.exit(0); });
