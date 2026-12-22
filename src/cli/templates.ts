/** Files `wacable init` writes. */
export function projectFiles(name: string, version: string): Record<string, string> {
  return {
    'package.json': JSON.stringify({
      name,
      version: '0.1.0',
      private: true,
      type: 'module',
      scripts: { start: 'node index.js', test: 'node --test' },
      engines: { node: '>=20' },
      dependencies: { '@ikonra/wacable': `^${version}` }
    }, null, 2) + '\n',

    '.gitignore': '# data/ holds your WhatsApp session: never commit it\nnode_modules/\ndata/\n',

    'bot.js': `import { LineManager, textOf } from '@ikonra/wacable';

const MENU = 'Hi! Reply with a number:\\n1. Opening hours\\n2. Talk to a person';

/** Builds the bot. Tests call it with a fake WhatsApp, index.js with the real one. */
export function createBot(options) {
  const manager = new LineManager(options);

  manager.on('message', async (line, msg, { done }) => {
    const chat = msg.key.remoteJid ?? '';
    const isPrivate = chat.endsWith('@s.whatsapp.net') || chat.endsWith('@lid');
    const answer = isPrivate && answerTo(textOf(msg));
    // wait: true → when SendGuard asks to slow down, wait instead of failing
    if (answer) await line.reply(msg, answer, { wait: true });
    done(); // handled: it leaves the journal and is not replayed after a restart
  });

  manager.add('main');
  return manager;
}

function answerTo(text = '') {
  switch (text.trim().toLowerCase()) {
    case 'hi': case 'hello': case 'menu': return MENU;
    case '1': return 'We are open Monday to Friday, 9 to 18.';
    case '2': return 'A person will write to you shortly.';
    default: return null;
  }
}
`,

    'index.js': `import { InboundJournal, SendGuard, renderQr } from '@ikonra/wacable';
import { createBot } from './bot.js';

const bot = createBot({
  authRoot: './data/auth',                              // the session: survives restarts
  journal: new InboundJournal({ dir: './data/journal' }), // messages are on disk before your code runs
  sendGuard: new SendGuard()                            // replies only, human pace, daily caps
});

bot.on('qr', (line, qr) => console.log(renderQr(qr) + '\\nWhatsApp > Linked devices > Link a device'));
bot.on('state', (line, state) => console.log(\`[\${line.id}] \${state}\`));
bot.on('open', (line, { linkedNow }) => {
  if (linkedNow) console.log('Linked. SendGuard holds replies for the first 2 minutes of a new link.');
});
bot.on('warn', (line, warning) => console.warn(\`[\${line.id}]\`, warning));

await bot.startAll();
process.once('SIGINT', async () => { await bot.stopAll(); process.exit(0); });
`,

    'bot.test.js': `// Runs in CI: no phone, no QR, no network.
import { afterEach, beforeEach, test } from 'node:test';
import { createFakeWhatsApp } from '@ikonra/wacable/testing';
import { createBot } from './bot.js';

let wa, bot;
beforeEach(async () => {
  wa = createFakeWhatsApp();
  bot = createBot(wa.options());
  await bot.startAll();
});
afterEach(async () => {
  await bot.stopAll();
  wa.close();
});

test('says hi with the menu and answers an option', async () => {
  const ana = wa.user('5491100000001', { name: 'Ana' });
  await ana.ask('hi', /opening hours/i);
  await ana.ask('1', /9 to 18/);
});

test('stays quiet when it has nothing to say', async () => {
  const ana = wa.user('5491100000001');
  await ana.send('see you tomorrow');
  await ana.expectSilence();
});

test('keeps working after the connection drops', async () => {
  const ana = wa.user('5491100000001');
  await ana.ask('hi', /opening hours/i);
  wa.disconnect();
  await ana.send('2', { timeout: 10_000 }); // delivered once the bot reconnects
  await ana.waitForReply(/person/);
});
`,

    'README.md': `# ${name}

A WhatsApp bot on [wacable](https://github.com/iKonra/wacable).

\`\`\`bash
npm install
npm test    # talks to the bot through a fake WhatsApp
npm start   # shows a QR: scan it with WhatsApp > Linked devices
\`\`\`

Your bot is \`bot.js\`. The session is saved in \`data/\`: keep it private.

wacable is an unofficial client: WhatsApp can ban numbers that use one. Try it
with a number you can afford to lose.
`
  };
}
