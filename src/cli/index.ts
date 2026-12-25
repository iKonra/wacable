#!/usr/bin/env node
/**
 * `npx @ikonra/wacable`: link a phone and see it answer, or start a project.
 */
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline/promises';
import { parseArgs } from 'node:util';
import { LineManager, renderQr, textOf } from '../index';
import { projectFiles } from './templates';

const HELP = `wacable: a WhatsApp Web client for Node.js

Usage
  npx @ikonra/wacable                 link a phone and answer "ping" with "pong"
  npx @ikonra/wacable init <folder>   start a bot project, tests included

Options for the demo
  --phone <number>   pair with a code instead of a QR (country code first)
  --dir <folder>     where to keep the session (default .wacable)
  --proxy <url>      socks5:// or http(s):// proxy
  --logout           unlink the device and delete the session

  -h, --help         this help
  -v, --version      print the version

Unofficial client, not affiliated with WhatsApp or Meta. WhatsApp can ban
numbers that use one: try it with a number you can afford to lose.
`;

const version = (): string => JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version;
const fail = (message: string): never => { console.error(message); process.exit(1); };

function init(folder: string | undefined): void {
  if (!folder) return fail('Say where: npx @ikonra/wacable init my-bot');
  const dir = path.resolve(folder);
  if (fs.existsSync(dir) && fs.readdirSync(dir).length) return fail(`${dir} is not empty: choose another folder.`);
  const name = path.basename(dir).toLowerCase().replace(/[^a-z0-9._-]+/g, '-').replace(/^[._-]+/, '') || 'my-bot';
  fs.mkdirSync(dir, { recursive: true });
  for (const [file, content] of Object.entries(projectFiles(name, version()))) fs.writeFileSync(path.join(dir, file), content);
  console.log(`Created ${path.relative(process.cwd(), dir) || '.'}

  cd ${folder}
  npm install
  npm test     # talks to the bot through a fake WhatsApp, no phone needed
  npm start    # shows a QR to link your phone`);
}

interface DemoOptions { phone?: string; dir: string; proxy?: string; logout: boolean }

async function demo({ phone, dir, proxy, logout }: DemoOptions): Promise<void> {
  const root = path.resolve(dir);
  const number = phone?.replace(/[^0-9]/g, '');
  if (phone !== undefined && !number) return fail(`"${phone}" is not a phone number.`);
  fs.mkdirSync(root, { recursive: true });
  // the session must not end up in a repository
  if (!fs.existsSync(path.join(root, '.gitignore'))) fs.writeFileSync(path.join(root, '.gitignore'), '*\n');

  const manager = new LineManager({ authRoot: path.join(root, 'auth') });
  const line = manager.add('demo', { phone: number || null, proxy: proxy ?? null });
  const quit = async (code: number) => { await manager.stopAll(); process.exit(code); };

  let askedCode = false;
  line.on('qr', async (qr) => {
    if (!number) {
      console.log(`\n${renderQr(qr)}\n\nOn your phone: WhatsApp > Linked devices > Link a device. The code changes every few seconds.`);
      return;
    }
    if (askedCode) return;
    askedCode = true;
    const code = await line.requestPairingCode(number);
    console.log(`\nPairing code: ${code.slice(0, 4)}-${code.slice(4)}\nOn your phone: WhatsApp > Linked devices > Link a device > Link with phone number instead.`);
  });

  line.on('passkey', async ({ snippet }) => {
    console.log(`\nThis account has a passkey, and WhatsApp wants it to link. Keep WhatsApp open on the phone, and:

  1. Open https://web.whatsapp.com on this computer, in a browser that can use the passkey (or a phone that has it).
  2. Open its console (F12 > Console), paste this and press Enter:

${snippet}

  3. Use the passkey. A box shows the answer: copy it, paste it here and press Enter.

The answer links a device to your account: give it to nobody else.\n`);
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
    try {
      for (;;) {
        try { await line.answerPasskey(await rl.question('Answer: ')); break; } catch (err) { console.log(`${(err as Error).message}\n`); }
      }
      console.log('WhatsApp accepted it. Finish on the phone.');
    } finally { rl.close(); }
  });
  line.on('passkeyCode', async ({ code }) => {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
    const same = await rl.question(`\nThe phone should show ${code}. Does it? (y/n) `);
    rl.close();
    if (/^[ys]/i.test(same)) await line.confirmPasskey();
    else { console.log('Then it is not this link: try again.'); await quit(1); }
  });

  line.on('open', async ({ me }) => {
    if (logout) {
      await line.logout();
      console.log('Unlinked, and the session is deleted.');
      await quit(0);
      return;
    }
    console.log(`\nConnected as +${String(me?.id ?? '').split(/[:@]/)[0]}. Send "ping" to this number from another phone. Ctrl+C to quit.`);
  });

  line.on('close', ({ reason, info, retryInMs }) => {
    if (reason === 'restart_required') return; // part of pairing
    console.log(`Connection closed (${reason}${info.message ? `: ${info.message}` : ''})${retryInMs != null ? `, retrying in ${Math.max(1, Math.round(retryInMs / 1000))} s` : ''}`);
  });
  line.on('banned', () => { console.error('WhatsApp banned this number.'); void quit(1); });
  line.on('logged_out', () => { if (!logout) { console.log('The phone unlinked this device. Run the command again to link it.'); void quit(1); } });
  line.on('warn', (w) => {
    if (w.code === 'HANDLER_FAILED') console.error(`Could not handle a ${String(w.event)}: ${(w.error as Error).message}`);
  });

  line.on('message', async (msg) => {
    const chat = msg.key.remoteJid ?? '';
    if (!chat.endsWith('@s.whatsapp.net') && !chat.endsWith('@lid')) return; // private chats only
    const text = textOf(msg);
    console.log(`${msg.pushName || chat.split('@')[0]}: ${text ?? '(not a text)'}`);
    if (text?.trim().toLowerCase() !== 'ping') return;
    const start = Date.now();
    const sent = await line.chat(chat).send('pong', { typing: false });
    await sent.waitForAck('server_ack');
    console.log(`  answered "pong", accepted by the server in ${Date.now() - start} ms`);
  });

  process.once('SIGINT', () => { void quit(0); });
  process.once('SIGTERM', () => { void quit(0); });
  console.log(`Connecting… (session in ${path.relative(process.cwd(), root) || root})`);
  await manager.startAll();
}

async function main(): Promise<void> {
  let parsed;
  try {
    parsed = parseArgs({
      allowPositionals: true,
      options: {
        phone: { type: 'string' }, dir: { type: 'string', default: '.wacable' }, proxy: { type: 'string' },
        logout: { type: 'boolean', default: false },
        help: { type: 'boolean', short: 'h' }, version: { type: 'boolean', short: 'v' }
      }
    });
  } catch (err) {
    return fail(`${(err as Error).message}\n\n${HELP}`);
  }
  const { values, positionals: [command = 'demo', arg] } = parsed;
  if (values.version) return console.log(version());
  if (values.help || command === 'help') return console.log(HELP);
  if (command === 'init') return init(arg);
  if (command !== 'demo') return fail(`Unknown command "${command}".\n\n${HELP}`);
  await demo({ dir: values.dir!, logout: values.logout!, ...(values.phone !== undefined ? { phone: values.phone } : {}), ...(values.proxy ? { proxy: values.proxy } : {}) });
}

main().catch((err) => fail(err?.stack ?? String(err)));
