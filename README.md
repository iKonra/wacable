[![wacable: WhatsApp bots that stay connected](https://raw.githubusercontent.com/iKonra/wacable/main/marketing/readme-en.png)](https://www.npmjs.com/package/@ikonra/wacable)

# wacable

[![npm](https://img.shields.io/npm/v/@ikonra/wacable.svg)](https://www.npmjs.com/package/@ikonra/wacable)
[![license: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](https://github.com/iKonra/wacable/blob/main/LICENSE)
![node](https://img.shields.io/badge/node-%3E%3D20-brightgreen.svg)
![types](https://img.shields.io/badge/types-TypeScript-3178c6.svg)

**English** · [Español](https://github.com/iKonra/wacable/blob/main/README.es.md)

A WhatsApp Web client for Node.js, for bots that have to keep running. It
reconnects by itself, keeps the session and the unanswered messages through
crashes, and comes with a fake WhatsApp so you can test your bot without a
phone. No browser; two direct dependencies.

> [!WARNING]
> Unofficial client, **not affiliated with WhatsApp or Meta**. It may violate
> WhatsApp's Terms of Service and **can get your number banned**. Start with a
> number you can afford to lose. Not for spam or bulk messaging.

## Try it in a minute

```bash
npx @ikonra/wacable
```

Scan the QR, send "ping" to that number from another phone, and it answers
"pong". Nothing to write. To start a real project, with tests:

```bash
npx @ikonra/wacable init my-bot
```

## A bot

```bash
npm install @ikonra/wacable
```

```js
import { LineManager, renderQr, textOf } from '@ikonra/wacable';

const manager = new LineManager({ authRoot: './auth' }); // the session survives restarts

manager.on('qr', (line, qr) => console.log(renderQr(qr)));
manager.on('warn', (line, w) => console.warn(line.id, w));
manager.on('message', async (line, msg) => {
  if (textOf(msg) === 'ping') await line.reply(msg, 'pong');
});

manager.add('main');
await manager.startAll(); // reconnects are handled for you
```

Node.js 20 or newer. TypeScript types included; `require()` works too.

## Test it without a phone

```js
import { test } from 'node:test';
import { createFakeWhatsApp } from '@ikonra/wacable/testing';
import { createBot } from './bot.js'; // returns your LineManager

test('answers, and keeps answering after a drop', async () => {
  const wa = createFakeWhatsApp();
  const bot = createBot(wa.options());
  await bot.startAll();

  const ana = wa.user('5491100000001', { name: 'Ana' });
  await ana.ask('ping', 'pong');

  wa.disconnect();                              // the network goes down…
  await ana.send('ping', { timeout: 10_000 });  // …and this arrives when the bot is back
  await ana.waitForReply('pong');

  await bot.stopAll();
  wa.close();
});
```

No QR and no network, so it runs in CI. Your handlers run on the real `Line`:
only the connection to WhatsApp is fake.

## What it takes care of

| | |
|---|---|
| **Drops** | Each close is classified: retry with backoff, wait out a temporary ban, or stop for good. A 401 is checked with one more login before the session is deleted. |
| **Crashes** | Credentials are written atomically with a backup. With `InboundJournal`, messages are on disk before your code runs, and the unfinished ones are replayed after a restart. |
| **Middleware** | `manager.use()`: steps with `next()`, one message at a time per chat, and a failed one is replayed from the journal. |
| **Messages sent while it was down** | They reach your bot when it reconnects, once each and marked `offline`; the ones older than 24 h (configurable) are only counted. |
| **Silent sockets** | A connection that stays open but stops acknowledging messages is detected and replaced. |
| **Sending limits** | With `SendGuard`: replies only, a pause between messages, daily caps, no broadcasts. It lowers the risk of reports and bans; it does not remove it. |
| **Messages that have to wait** | `line.queue()` saves the message and sends it when the line is connected and the limits allow it, also after a restart. |
| **Many numbers** | One process, one `LineManager`, a session folder and an optional proxy per line. |
| **Your database** | `new LineManager({ store: sqliteStore('bots.db') })`: the session, the queue, the limits and the polls in one file. Redis, Postgres or your own, in five functions. |
| **Groups** | Who is in each one is asked once, not before every message. |
| **Disappearing messages** | What the bot sends lasts as long as the rest of the chat. |
| **Accounts with a passkey** | They can be linked: `npx @ikonra/wacable` walks you through it. Not tested yet with a real account. |
| **Seeing what happens** | `TraceBus` measures how long messages take to be accepted, delivered and read, with a Prometheus exporter. |
| **Conversations as code** | `await line.chat(n).ask('Your name?')`, `sent.waitForAck('read')`, with timeouts. |
| **Polls and events** | `line.sendPoll()`, and each vote arrives read, with the count, also after a restart. The bot can vote too. |
| **Scheduled messages** | `line.schedule(chat, text, date)`: WhatsApp posts it even if your process is off. |
| **Statuses, groups, usernames** | Post and answer statuses, run groups and welcome who joins, write to `@name`. Like polls, events and scheduled messages: tested engine to engine, not yet with real phones. |
| **Voice calls** | Place and answer 1:1 calls with raw audio in and out. Experimental: it has worked with real phones, in a handful of calls. |

All of it is in the [guide](https://github.com/iKonra/wacable/blob/main/docs/GUIDE.md).

## Coming from Baileys

Point `authRoot` at the folder that contains your session folder. **No new
QR**: the identity, the 1:1 sessions and the group keys load as they are. A
session written by Baileys 7.3.0 is part of the test suite.

Sessions in the SQLite file of Baileys can be imported.

[How to move, both side by side with numbers, and what you would miss](https://github.com/iKonra/wacable/blob/main/docs/FROM-BAILEYS.md)

## Which one should you use?

| | Pick it when |
|---|---|
| **wacable** | You want reconnects, persistence, sending limits and tests already solved, and you mostly answer messages. |
| **[Baileys](https://github.com/WhiskeySockets/Baileys)** | You want the lowest level, the widest coverage of WhatsApp features, or the largest community. wacable's protocol engine is derived from Baileys 7.3.0. |
| **[whatsapp-web.js](https://github.com/pedroslopez/whatsapp-web.js)** | You prefer driving the real WhatsApp Web in a browser. |
| **WhatsApp Cloud API** | You need Meta's support, message templates, or you cannot risk the number. It is the official one. |

wacable is young: 0.x, one maintainer, and the API can still change between
minor versions. What you install with each one:

| `npm install` | Packages | Disk |
|---|---|---|
| `@ikonra/wacable` 0.8.0 | 15 | 15 MB |
| `@whiskeysockets/baileys` 7.3.0 | 51 | 35 MB |
| `whatsapp-web.js` 1.34.8 | 194 | 87 MB, plus Chrome |

<sub>Measured on 22 December 2026 (wacable, on the 25th), Linux, Node 22, without optional packages.</sub>

## Can you trust it with your session?

A session is full access to a WhatsApp account, and in December 2025 a
[Baileys fork on npm was found stealing them](https://www.theregister.com/2025/12/22/whatsapp_npm_package_message_steal/).
So check, here and anywhere else:

- The published code is readable: only the protobuf schema has its whitespace
  removed, and there is no install script.
- It connects to WhatsApp's servers, and to the proxies and URLs you give it:
  nothing else. The session stays in your folder, or in the store you choose.
- Where each part comes from is written down in
  [NOTICE](https://github.com/iKonra/wacable/blob/main/NOTICE), and how to
  report a problem in [SECURITY.md](https://github.com/iKonra/wacable/blob/main/SECURITY.md).

## Documentation

- [Guide](https://github.com/iKonra/wacable/blob/main/docs/GUIDE.md): every feature, and the API reference
- [Coming from Baileys](https://github.com/iKonra/wacable/blob/main/docs/FROM-BAILEYS.md)
- [Examples](https://github.com/iKonra/wacable/tree/main/examples)
- [Architecture](https://github.com/iKonra/wacable/blob/main/docs/ARCHITECTURE.md) · [Roadmap](https://github.com/iKonra/wacable/blob/main/docs/ROADMAP.md) · [Changelog](https://github.com/iKonra/wacable/blob/main/CHANGELOG.md)

Something fails or is missing? [Open an issue](https://github.com/iKonra/wacable/issues).

To work on wacable: `npm install`, then `npm run check` (types, tests, build,
and the packed package used from a clean project).

## Credits and license

[MIT](https://github.com/iKonra/wacable/blob/main/LICENSE). The protocol engine
is derived from [Baileys](https://github.com/WhiskeySockets/Baileys) 7.3.0 (MIT)
and is being rewritten module by module; the Signal encryption, private and in
groups, is wacable's own. Calls are ported from [meowcaller](https://github.com/purpshell/meowcaller)
(MIT). Ideas for the keepalive and close handling come from
[whatsmeow](https://github.com/tulir/whatsmeow). Details in
[NOTICE](https://github.com/iKonra/wacable/blob/main/NOTICE).

"WhatsApp" is a trademark of its owner. This project is not affiliated with,
authorized or endorsed by WhatsApp or Meta Platforms, Inc. The software is
provided "as is": the authors are not responsible for bans, lost accounts or
lost messages. Respect people's consent and privacy, and the laws that apply
to you.
