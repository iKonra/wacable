# Guide

Everything `Line` and `LineManager` do, and how to change it. New here? Start
with the [README](../README.md).

- [Lines and the LineManager](#lines-and-the-linemanager)
- [Linking an account with a passkey](#linking-an-account-with-a-passkey)
- [Receiving and answering](#receiving-and-answering)
- [Middleware](#middleware)
- [Statuses](#statuses)
- [Polls and events](#polls-and-events)
- [Reacting, editing, deleting, pinning](#reacting-editing-deleting-pinning)
- [Disappearing messages](#disappearing-messages)
- [Scheduled messages](#scheduled-messages)
- [Usernames](#usernames)
- [Groups](#groups)
- [Testing your bot](#testing-your-bot)
- [Close reasons and reconnects](#close-reasons-and-reconnects)
- [Sessions on disk](#sessions-on-disk)
- [Sessions in SQLite, Redis or anything else](#sessions-in-sqlite-redis-or-anything-else)
- [Inbound journal](#inbound-journal)
- [Sending: SendGuard and NaturalnessChecker](#sending-sendguard-and-naturalnesschecker)
- [Messages that wait: queue()](#messages-that-wait-queue)
- [Connection health](#connection-health)
- [Identity and version](#identity-and-version)
- [Proxies](#proxies)
- [Connection log](#connection-log)
- [Automation: chat, waitForMessage, waitForAck](#automation-chat-waitformessage-waitforack)
- [Blocking and calls](#blocking-and-calls)
- [Observability: TraceBus](#observability-tracebus)
- [Signal sessions](#signal-sessions)
- [How it is built](#how-it-is-built)
- [Writing a transport](#writing-a-transport)
- [API reference](#api-reference)

## Lines and the LineManager

A `Line` is one linked device. Its state is one of:

```
idle → connecting → open
                 ↘ reconnecting → connecting …
                 ↘ held           (waiting out a conflict or temporary ban)
                 ↘ logged_out     (confirmed; session deleted)
                 ↘ banned         (403; never reconnects)
stopped           (stop() was called; the session is kept)
```

Events: `state`, `qr`, `passkey`, `passkeyCode`, `open`, `close`, `message`, `messages`, `rejected`,
`held`, `logged_out`, `banned`, `restricted`, `warn`. The `LineManager` re-emits all of them
with the line as the first argument.

```js
const line = manager.add('support', { phone: '5491100000000' });
await line.start();
await line.requestPairingCode();   // optional: pair by code instead of QR
line.info();                       // { id, state, me, connectedAt, linkedAt, attempts, proxy, … }
await line.stop();                 // disconnect, keep the session
await line.logout();               // unlink and delete the session
```

`startAll()` resumes every saved session under `authRoot`, **one by one** with
a random gap: dozens of simultaneous handshakes from one IP look like a bot
farm. Use `optionsFor(id)` to give saved sessions their phone and proxy.

## Linking an account with a passkey

If the account has a passkey, WhatsApp asks for it after the QR or the code,
and only a browser on `web.whatsapp.com` can use it. `npx @ikonra/wacable`
walks you through it. In your own program:

```js
line.on('passkey', async ({ snippet, expiresAt }) => {
  // 1. Open https://web.whatsapp.com in a browser that can use the passkey
  // 2. Paste `snippet` in its console (F12) and use the passkey
  // 3. Copy the text it shows
  await line.answerPasskey(await askTheOwner(snippet));
});
line.on('passkeyCode', async ({ code }) => {
  if (await theOwnerSeesOnThePhone(code)) await line.confirmPasskey();
});
```

`expiresAt` is how long WhatsApp waits; the QR stays still meanwhile. With
nobody listening to `passkey`, the line emits the warning `PASSKEY_NEEDED`.
`answerPasskey()` throws `INVALID_PASSKEY` if the text is not an answer, and you
can try again; if WhatsApp refuses the link, the warning is `PASSKEY_FAILED`.

Whoever has the answer can link a device to the account. Paste in the console
only what your own program printed, and never send the answer to anybody.

Tested up to the real servers asking for the passkey, and the browser part in
Chromium with a virtual one. The whole link, with a real account, is not tested.

## Receiving and answering

```js
import { LineManager, renderQr, textOf } from '@ikonra/wacable';

manager.on('qr', (line, qr) => console.log(renderQr(qr)));   // no extra package

manager.on('message', async (line, msg, { done, replay, offline }) => {
  const text = textOf(msg);                    // text, caption, button or list reply
  if (msg.message?.imageMessage) {
    const image = await line.downloadMedia(msg); // Buffer; also video, audio, sticker, document
  }
  await line.reply(msg, 'Got it');             // quotes the message, in its chat
  await line.send('5491100000000', 'Hi');      // text, or { image, caption }, { document, fileName }, …
  done();
});
```

`message` fires for private chats and groups; `msg.key.remoteJid` ends in
`@g.us` for groups. Contacts' [statuses](#statuses) have an event of their own.

**Messages sent while the line was down** arrive when it reconnects, with
`offline: true` (`msg.messageTimestamp` says when they were sent, in seconds).
Each message is handed over once, even if WhatsApp delivers it again after a
drop. Those older than `offlineMaxAgeMs` (a line option, default 24 h; `0` for
none, `Infinity` for all) are not: you get one `OFFLINE_SKIPPED` warning with
the `count` and `oldestAt`. With SendGuard, answers have to wait 30 s after a
reconnect, so pass `wait: true` or they throw `LINE_WARMUP`.

**A listener that fails does not take the process down.** If an async listener
rejects, you get a `warn` event with `code: 'HANDLER_FAILED'`, the `event` and
the `error`. If nobody listens to `warn`, it stays an uncaught error, so it is
never silent. With a journal, the message was not marked `done()` and is
replayed after the next connection.

**What `Line` does not cover yet** (managing groups, profiles, privacy…) is on the
engine's socket:

```js
const group = await line.socket?.groupMetadata('12036304@g.us');
```

`line.socket` is `null` while disconnected and a new object after every
reconnect, so read it each time. Sending through it skips SendGuard, and its
methods may change in a minor version.

## Middleware

For a bot with more than one thing to do, `manager.use()` splits the work into
steps. Each one decides whether the next runs:

```js
manager.use(async (ctx, next) => {            // only private chats
  if (ctx.isPrivate) await next();
});
manager.use(async (ctx, next) => {            // errors of the steps below
  try { await next(); } catch (err) {
    console.error(ctx.chat, err);
    throw err;                                // keeps it in the journal
  }
});
manager.use(/^(hi|menu)$/i, (ctx) => ctx.reply('1. Opening hours', { wait: true }));
manager.use(/^1$/, (ctx) => ctx.reply('Monday to Friday, 9 to 18', { wait: true }));
manager.use((ctx) => ctx.reply('Write "menu"', { wait: true })); // anything else
```

`ctx` has `line`, `msg`, `text`, `chat`, `sender`, `isPrivate`, `isGroup`,
`offline`, `replay`, `reply(content, opts)` and `state`, an object of yours to
pass data along. Compared with a `message` listener:

- **One message at a time per chat, in order**; different chats run in
  parallel. A step that never finishes holds up its chat: after 5 minutes you
  get a `MIDDLEWARE_SLOW` warning.
- **`done()` is called for you** when the chain finishes. If it fails you get
  `HANDLER_FAILED` and the journal replays the message after the next
  connection. A journal with several `parts` still needs `ctx.done(part)`.
- A replay of a message that is still being processed is ignored.
- Messages that cannot be read yet are skipped; they come again when they can.

With a journal, do not also handle messages in a `message` listener: the chain
closes the entry without waiting for it. An answer to `chat.ask()` goes through
the chain too, after the step that asked.

## Statuses

The 24-hour posts, also called stories.

```js
// post: say who can see it
const status = await line.postStatus('Open until 8', {
  to: ['5491100000001', '5491100000002'],
  backgroundColor: '#1f7a5c'
});
await line.postStatus({ image: buffer, caption: 'New in' }, { to: customers }); // also { video }, { audio }
await line.deleteStatus(status);

// see
manager.on('statusPosted', async (line, status) => {
  console.log(status.name, status.kind, status.text);
  if (status.kind !== 'text') await line.downloadMedia(status.message);
  await line.viewStatus(status);                    // its author sees that you saw it
  await line.reply(status.message, 'Looks great');  // a private message to its author
});
line.statuses();                          // the ones that have not expired
line.statuses({ from: '5491100000001' }); // of one person
```

- **`to` is required.** WhatsApp encrypts a status for each person, and wacable
  does not keep your address book. Someone who does not have this number among
  their contacts will not see it, and WhatsApp does not say so.
- **Who saw it**: `receipt` events with the id of the message, `status: 'read'`
  and the viewer in `participant`.
- **WhatsApp delivers each status once** and has no way to ask for it again.
  `statuses()` starts with the ones that were up when the device was linked and
  lives in memory: after a restart it is empty. Save what you need in
  `statusPosted`.
- `viewStatus()` tells nobody if the account has read receipts turned off.
- `deleteStatus()` goes to the people who could see it. After a restart, pass
  them again: `deleteStatus(status, { to })`.
- With SendGuard, `reply()` to a status follows the usual rule: only people who
  wrote to you in the last 7 days. Posting a status is not writing to you.

## Polls and events

```js
const poll = await line.sendPoll(group, 'Where do we eat?', ['Pizza', 'Sushi', 'Tacos']);

line.on('pollVote', ({ poll, voter, options }) => {
  console.log(voter.name, options);                        // Ana [ 'Sushi' ]
  for (const o of poll.options) console.log(o.name, o.votes);
});
line.poll(poll).options; // the count now, with who voted what
```

```js
const party = await line.sendEvent(group, {
  name: 'Year-end party',
  start: new Date(Date.now() + 3 * 24 * 3600 * 1000),
  location: 'The office',
  remindMinutes: 60
});

line.on('eventAnswer', ({ event, from, response }) => {
  console.log(from.name, response, event.going.length); // going, notGoing or maybe
});
```

- `sendPoll(…, { multiple: true })` lets people choose more than one option.
  Voting again replaces the vote; an empty `options` means they took it back.
- **The count survives restarts.** Votes travel encrypted with a secret that is
  only in the original poll. The line keeps the last 500 polls and events, sent
  or received, in `interactions.json` inside its session folder.
- An answer to something older, or sent before the device was linked, cannot be
  read by anybody: it arrives as an `ANSWER_UNREADABLE` warning.
- Polls with a closing time or hidden voters are not supported yet.

The bot can answer too, other people's polls and events or its own:

```js
line.on('message', async (msg) => {
  if (line.poll(msg)) await line.vote(msg, 'Sushi');           // [] takes the vote back
  if (line.event(msg)) await line.answerEvent(msg, 'going');   // or notGoing, maybe
});
```

`vote()` and `answerEvent()` take the message or its id, and fail with
`NOT_FOUND` if the line never saw it. Their own answer counts in `line.poll()`
and `line.event()`, without a `pollVote` or `eventAnswer` event.

## Reacting, editing, deleting, pinning

```js
await line.react(msg, '👍');              // '' takes it back
const sent = await line.send(chat, 'We open at 8');
await line.edit(sent, 'We open at 9');    // within 15 minutes
await line.pin(sent, { days: 7 });        // 1, 7 or 30; unpin(sent)
await line.delete(sent);                  // for everybody; in your groups, anybody's message
```

What other people do has its own events, and **does not arrive as `message`**,
so a bot that answers everything does not answer a thumbs up:

| Event | Has |
|---|---|
| `reaction` | `{ chat, from, emoji, to }`; `emoji` is `null` when they took it back, `to` is the key of the message |
| `messageEdited` | `{ chat, from, id, text, message }` |
| `messageDeleted` | `{ chat, by, id, original }`; `original` is there if this process saw the message in the last 24 h |

`from` and `by` are who did it, `{ id, phone, name }`, with what WhatsApp says.

## Disappearing messages

What the line sends lasts as long as the rest of the chat. If somebody turns on
disappearing messages, the bot's disappear too, also in groups and after a
restart. There is nothing to do.

```js
await line.setDisappearing(chat, '7d');   // or '24h', '90d', 'off'
await line.send(chat, 'Your ticket', { sendOptions: { ephemeralExpiration: 0 } }); // this one stays
```

In a private chat the line learns the time from its messages: until the first
one arrives with it, what you send stays.

## Scheduled messages

```js
const s = await line.schedule(chat, 'Your appointment is tomorrow at 10', new Date(Date.now() + 3600 * 1000));
line.scheduled();          // the pending ones, soonest first
await line.unschedule(s);  // before its time
```

WhatsApp keeps the message and posts it: **your process can be off at that
moment**. Only a text, an image or a video, to a person or a group.

- SendGuard checks it when you schedule it, not when it is posted.
- `confirmed: false` means WhatsApp did not answer in 20 s; it may still go out.
- A chat takes a limited number of them: `SCHEDULE_LIMIT`. If one fails at its
  time you get a `SCHEDULED_FAILED` warning, if the line is connected.
- `scheduled()` lists what this line scheduled, not what you did on the phone.
- The ones other people schedule for you reach `message` at their time, like any
  other.

## Usernames

```js
await line.send('@ana.perez', 'Hi!');
const user = await line.findUser('@ana.perez'); // { id, username } or null
```

Some accounts ask for a key: `USERNAME_KEY`. Pass it once with
`findUser('@ana.perez', { key: '1234' })`; the result is remembered for an hour.
WhatsApp is still rolling usernames out. SendGuard still allows only replies:
finding someone's username is not permission to write to them.

## Groups

```js
const group = await line.createGroup('Neighbours', ['5491100000001', '5491100000002'], {
  description: 'Building news'
});
await line.send(group.id, 'Welcome!');

if (group.notAdded.length) {
  const link = await line.groupInviteLink(group.id); // give it to them another way
}

line.on('groupMembers', async ({ group, action, members }) => {
  if (action === 'add') await line.send(group, `Welcome, ${members.length} new!`);
});
```

| Call | What it does |
|---|---|
| `groups()`, `groupInfo(id)` | the groups this account is in, with their members |
| `addToGroup(id, people)` | returns `{ added, notAdded }` |
| `removeFromGroup(id, people)`, `makeAdmin(id, people)`, `removeAdmin(id, people)` | need to be an admin; `GROUP_CHANGE_FAILED` says who was refused |
| `renameGroup(id, subject)`, `describeGroup(id, text)` | |
| `joinGroup(link)`, `leaveGroup(id)` | `joinGroup` gives `undefined` if an admin has to approve it |

`notAdded` lists who WhatsApp left out, usually with code `403`: their privacy
settings do not let this account add them. Only add people who agreed to it:
adding strangers to groups gets a number reported. SendGuard allows 5 new
groups a day, and 50 people added to existing ones.

To mention everybody: `line.send(group.id, { text: 'Meeting at 6', mentionAll: true })`.
For the rest (settings, join requests, communities) use the engine's socket:
`line.socket`.

To encrypt for a group the line needs to know who is in it. It asks WhatsApp
once, and again when WhatsApp says that something changed (or after 5 minutes),
not on every message. To keep that somewhere else, pass your own
`cachedGroupMetadata` in `createNativeTransport({ socketOptions })`.

## Testing your bot

`@ikonra/wacable/testing` is a fake WhatsApp: no phone, no QR, no network. It
replaces the transport, so your handlers run on the real `Line` and
`LineManager`, reconnects and journal included. It does not exercise the wire
protocol or the encryption.

```js
import { test } from 'node:test';
import { createFakeWhatsApp } from '@ikonra/wacable/testing';
import { createBot } from './bot.js'; // returns a LineManager built with the options it gets

test('answers with the menu', async () => {
  const wa = createFakeWhatsApp();
  const bot = createBot(wa.options());  // the fake transport and a temporary session folder
  await bot.startAll();

  const ana = wa.user('5491100000001', { name: 'Ana' });
  await ana.ask('hi', /menu/i);

  await bot.stopAll();
  wa.close();
});
```

| Call | What it does |
|---|---|
| `user.send(content, { group, line })` | writes to the bot; if the line is down it is delivered on reconnecting, marked `offline`. `{ image: buffer, caption }` sends a file |
| `user.waitForReply(match)` | the next message from the bot that matches; the error lists what it did send |
| `user.ask(content, match)` | both |
| `user.expectSilence(ms)` | fails if the bot answers |
| `user.read()` | blue ticks, on statuses too |
| `user.postStatus(content)`, `user.deleteStatus(s)`, `user.sawStatus(s)` | a contact's status, and whether the bot viewed it |
| `user.vote(poll, …options)`, `user.answerEvent(event, 'going')` | answers a poll or an event of the bot |
| `(await user.waitForReply()).content.pollVote` | how the bot voted in a poll the user sent (`eventResponse` for an event) |
| `user.react(msg, '👍')`, `user.edit(msg, text)`, `user.delete(msg)` | what people do with a message |
| `user.setDisappearing(86400)`, `msg.disappearsAfter` | turns on disappearing messages in the chat; how long one of the bot lasts |
| `user.joinGroup(id)`, `user.leaveGroup(id)` | a group made with `createGroup()` |
| `wa.scheduled`, `wa.postScheduled()` | what the bot scheduled, and its time coming |
| `wa.user(phone, { username: 'ana', usernameKey })` | someone the bot can find by username |
| `user.statuses` | the bot's statuses this user can see |
| `wa.user(phone, { addable: false })` | someone the bot cannot add to groups |
| `wa.disconnect(statusCode?)` | a network drop, or 401 logged out, 403 banned, 440 replaced, 515 restart |
| `wa.rejectNext('463')` | the server refuses the bot's next message |
| `wa.call(user)` | an incoming call |
| `createFakeWhatsApp({ pairing: true })`, `wa.scan()` | goes through the QR; `wa.scan(id, { passkey: true })`, an account with a passkey |
| `checkSessionStore(store)` | whether a [store of yours](#sessions-in-sqlite-redis-or-anything-else) does what it has to |

"Typing…" pauses are skipped. If you pass a `SendGuard`, its limits are real:
use `new SendGuard({ limits: { reconnectWarmupMs: 0, warmupMs: 0 } })`, and
expect 1-3 s between messages.

## Close reasons and reconnects

Every close is described (`describeClose`) and classified (`classifyClose`):

| Reason | Server says | wacable does |
|---|---|---|
| `restart_required` | 515 right after pairing | reconnect in 0.5 s |
| `transient` | network error, anything else | backoff 2 s → 2 min (10 min after 20 failures), with jitter |
| `replaced` | 440 / conflict | backoff; after 3 in 15 min, hold 30 min |
| `logged_out` | 401 / 406 / device_removed | verify with one more login; delete the session only if it fails again |
| `multidevice_mismatch` | 411 | logged out |
| `temp_banned` | 402 | hold for the expiry the server sent (5 min – 24 h) |
| `bad_version` | 405 | refresh the WhatsApp Web version, retry |
| `banned` | 403 | stop for good |

A close **without** a status code is never treated as a ban, and neither is
an HTTP error on the WebSocket upgrade (`info.source === 'websocket'`: a
proxy's 403 is not WhatsApp's verdict); both are `transient`. The retry counter
resets only after the connection has been open for 90 seconds.

## Sessions on disk

```js
import { useFileAuthState, createNativeTransport } from '@ikonra/wacable';
const transport = createNativeTransport();
const { state, saveCreds, credsSource, clear } = await useFileAuthState('./auth/sales', {
  createCreds: transport.createCreds,   // a brand new identity, when there is none
  reviveKey: transport.reviveKey
});
```

`creds.json` plus one file per key: the standard multi-file layout, so
existing session folders load as is.
`credsSource` tells you what happened: `file`, `backup` (recovered),
`new`, or `fresh_after_corrupt` (the line must be paired again; the broken file
is kept as `creds.json.corrupt-<timestamp>`). Binary data is stored as
`{ type: 'Buffer', data: <base64> }` (`BufferJSON`).

The same folder has what the line itself remembers: `wacable.json`,
`send-guard.json`, `interactions.json`, `disappearing.json` and `outbox/` (what
`queue()` accepted). They hold chat ids and, in `interactions.json` and
`outbox/`, message contents.

## Sessions in SQLite, Redis or anything else

By default each line has a folder. With a `store`, everything the lines save
goes there: the session, the queue, the limits, the polls.

```js
import { LineManager, sqliteStore } from '@ikonra/wacable';

const manager = new LineManager({ store: sqliteStore('./bots.db') });
manager.add('main');
await manager.startAll();
```

One file for all the lines, and each change is one transaction. It uses the
SQLite that comes with Node.js 22.13 or later (Node 22 prints an
`ExperimentalWarning`). With an older one, or to use a database you have open,
pass it: `sqliteStore(new Database('./bots.db'))` with `better-sqlite3`.

For anything else, a store is five functions over named texts. They can answer
right away or with a promise:

```js
const store = {
  lines: async () => [...],                       // the lines with something saved
  get: async (line, names) => [...],              // a text for each name, in order; null if there is none
  set: async (line, entries, { durable }) => {},  // { name: text }, null deletes; all of them or none
  names: async (line, prefix) => [...],           // the names that start like that
  delete: async (line) => {}                      // forgets the line
};
```

[Redis](../examples/redis-store.mjs) and [Postgres](../examples/postgres-store.mjs)
are in the examples, in about 20 lines each. Check yours with
`await checkSessionStore(store)`, from `@ikonra/wacable/testing`: it says what is
wrong. Then:

- **`set` has to be all or nothing.** One message changes several keys together.
  With half of them saved, the next message may not decrypt.
- **A line belongs to one process at a time**, as with folders. A store does not
  change that: two processes on one session kick each other out.
- **Every message waits for the store.** Keep it close to the bot.
- `await manager.sessions()` lists the saved lines, wherever they are.
  `savedSessions()` is for folders only.
- With an asynchronous store, `line.queued`, `line.poll()` and the like are empty
  until the line has started.
- `InboundJournal`, `ConnectionLog` and the WhatsApp version are not in the store.

To move a session without a new QR, stop whoever is using it and:

```js
await importSession('./auth/main', store, 'main');        // a folder, ours or Baileys'
await importSession('./baileys.db', store, 'main');       // the SQLite file of Baileys
```

Do not use the old copy again.

## Inbound journal

```js
const journal = new InboundJournal({
  dir: './data/journal',
  parts: ['db', 'webhook'],     // every part must report done
  encrypt, decrypt              // optional, for message bodies at rest
});
manager.on('message', async (line, msg, { done, replay }) => {
  await saveToDb(msg);    done('db');
  await callWebhook(msg); done('webhook');
});
```

Messages are written to disk **synchronously, before** your handler runs.
Whatever is not done when the process dies is replayed (with `replay: true`)
the next time the line opens. Every replay counts: a message replayed
`maxTries` times (default 3) without finishing is dropped, so one that crashes
the process cannot crash it forever. Entries expire after 24 h. Delivery is
at-least-once: make handlers idempotent (a message can arrive again).

Each process writes its own `journal-<instance>.ndjson`, so two processes
sharing the folder (an overlapping deploy) never touch each other's entries.
When a process dies, the next one to look adopts its file: at boot, or while
running once the file has not been refreshed for `staleMs` (default 60 s);
`LineManager` replays adopted entries on lines that are already open.
`manager.stopAll()` closes the journal and hands what is left to the next
process at once. Compaction runs in the background; `durable: true` adds an
fsync per message, so entries also survive a power cut.

## Sending: SendGuard and NaturalnessChecker

`line.send()` runs every message through both, when configured:

```js
try {
  await line.send('5491100000000', { text: 'Your order is ready' });
} catch (err) {
  if (err.code === 'NATURALNESS') {/* err.warnings; retry with { force: true } after a human check */}
  else if (err.retryInMs) {/* it lifts by itself: { wait: true }, or line.queue() */}
  else {/* permanent for now: NOT_A_REPLY, UNANSWERED, BROADCAST, … */}
}
```

To wait out the blocks that lift by themselves instead of handling them, use
[`queue()`](#messages-that-wait-queue), which also survives a restart, or pass
`wait`: `line.send(chat, text, { wait: true })`, or a maximum in ms. The other
blocks still throw at once.

SendGuard rules (all limits configurable via `new SendGuard({ limits })`):

| Code | Rule |
|---|---|
| `NOT_A_REPLY` | only contacts who wrote in the last 7 days |
| `LINE_WARMUP` | 30 s after a reconnect, 2 min after a new pairing |
| `LINE_RATE` | 20 / minute per line (lower while ramping or restricted) |
| `CHAT_BURST` | 8 / minute to the same chat |
| `UNANSWERED` | 8 messages in a row without a reply |
| `BROADCAST` | same long text to 15 chats, or same file to 10, within 10 min |
| `LINE_PACED` | past the daily cap (700; 250 → 500 during the first 4 days after pairing) the line keeps answering, one message every 5-15 s |
| `LINE_RESTRICTED` | WhatsApp restricted the account: only chats active in the last 24 h and reduced caps, until the end WhatsApp reports (1 h if it does not say) |
| `LINE_COOLDOWN` | 3 server rejections in 10 min pause the line for 15 min |
| `DAILY_LIMIT` | 30 statuses, 5 new groups and 50 people added to groups per day (`statusesPerDay`, `groupsPerDay`, `groupAddsPerDay`). WhatsApp does not publish its own limits: these are cautious guesses |

Sends are serialized per line with a random 1.2-3.5 s gap, and "typing…" /
"recording…" is shown for a time proportional to the message. Messages sent
from the phone count too.

A 463 rejection can mean a restricted account or just a missing token for that
contact, so the line asks WhatsApp which one it is. The answer, and any
restriction WhatsApp announces on its own, arrives as `restricted`:

```js
line.on('restricted', ({ active, until, reason }) => {
  // active: true  → no new chats until `until` (ms since epoch, when known)
  // active: false → lifted, or the 463 was not a restriction
});
```

The daily caps, the unanswered counters and the restriction survive restarts:
each line keeps them in `send-guard.json` inside its session folder, written at
most every 5 s and on `stop()`. The file holds chat ids, like the rest of the
folder, and is deleted with the session. Turn it off with
`persistSendGuard: false`, and use `sendGuard.snapshot()` / `restore()` to keep
the state somewhere else.

`NaturalnessChecker` returns `warn` (blocks) and `tip` (informational) warnings:
`ALL_CAPS`, `SHORTENER`, `MANY_LINKS`, `SAME_AS_LAST`, `STICKER_RUN`,
`LINK_ONLY`, `EMOJI_FLOOD`, `REPEATED_CHARS`, `TOO_LONG`, `REPEATED_TEMPLATE`.
Uppercase data such as bank aliases or IDs does not count as shouting
(configure `dataWords`).

## Messages that wait: queue()

`send()` needs the line connected, and `{ wait: true }` is lost if the process
ends. `queue()` saves the message and takes care of the rest:

```js
const q = await line.queue('5491100000000', 'Your order is ready'); // it is on disk
line.queued;             // what has not been sent yet, oldest first
await line.unqueue(q);   // false if it is too late

line.on('queuedSent', ({ queued, message }) => {});
line.on('queuedFailed', ({ queued, error }) => console.warn(queued.chat, error.code));
```

It goes out when the line is connected and SendGuard allows it, one at a time
and in order within each chat; a chat that has to wait does not hold up the
others. It works while the line is down, as long as it has been linked.

- **What does not lift by itself is given up**, with `queuedFailed`:
  `NOT_A_REPLY`, `UNANSWERED`, `BROADCAST`, `TOO_LONG`, `NATURALNESS`; also
  `EXPIRED` after 24 h (`{ expiresInMs }`), `LOGGED_OUT`, and an error that
  repeats three times on the same connection. It is not a way around the limits.
- **Sent once, as far as we can tell.** The id is chosen when you queue it, and
  it is `queued.id`. If the process dies between WhatsApp accepting the message
  and the file being deleted, it is sent again with the same id, which is how
  WhatsApp tells messages apart, so the other side should show it once. We have
  not forced that case with real phones.
- `queuedSent` means it left. If the server refuses it you get `rejected`, as
  with `send()`.
- The content is saved as it is: a Buffer too, whole, so prefer
  `{ image: { url: './photo.jpg' } }` for big files, read when it is sent. A
  stream cannot be saved. Up to 1000 messages per line (`QUEUE_FULL`).
- To quote a message: `{ sendOptions: { quoted: msg } }`. Statuses cannot be
  queued.

## Connection health

Started automatically for every open line:

- **Keepalive** (`core.keepalive.startKeepAlive`): ping every 20-30 s with a
  10 s timeout; failures emit `warn` (`KEEPALIVE_FAIL` / `KEEPALIVE_RESTORED`)
  but never close the socket.
- **Ack watch** (`core.ackWatch.startAckWatch`): an outgoing message without a
  server ack after 90 s means a deaf socket → reconnect (at most every 15 min).
- **Offline drain** (`core.offlineDrain.startOfflineDrain`): requests the next
  batch of offline messages when the server goes idle for 5 s.

## Identity and version

```js
import { identityForPhone } from '@ikonra/wacable';
identityForPhone('5491100000000');
// { browser: ['Mac OS', 'Chrome', '14.7.1'], country: 'AR', language: 'es' }
```

The browser is picked deterministically from a pool of real
OS / browser / version combinations, so a number always looks like the same
computer. The login payload declares the language of the line's country.

`VersionStore` reads the current revision from `web.whatsapp.com/sw.js`,
persists it, and only moves forward. The `LineManager` creates one per
`authRoot` by default.

## Proxies

```js
manager.add('l1', { proxy: 'socks5://user:pass@1.2.3.4:1080' });
manager.add('l2', { proxy: 'http://user:pass@5.6.7.8:3128' });
```

The agent is scoped to one line and used for the WebSocket, uploads **and**
downloads, so WhatsApp never sees the same session from two IPs. (Up to 0.3.5
downloads ignored the proxy.) Files you send from your own URLs are fetched
directly. Dead proxies
fail fast (15 s). Credentials never reach logs (`proxyLabel`).

## Connection log

```js
const log = new ConnectionLog({ dir: './data/conn-log' });
// pass it to the LineManager; later:
log.summarize({ from: Date.now() - 7 * 864e5 });
// { closes, byLine, byReason, byProxy, massDrops, downMsByLine }
```

`massDrops` groups closes of several lines within 10 s: that is your proxy or
your server, not the lines.

## Automation: chat, waitForMessage, waitForAck

Drive a line the way you drive a browser in Playwright: do something, then
wait for what you expect, with a timeout.

```js
const chat = line.chat('5491100000000');

const sent = await chat.send('hola');           // a handle, not just the raw message
await sent.waitForAck('read', { timeout: 60_000 }); // server_ack → delivered → read → played

const reply = await chat.ask('¿Horario?', /lunes a viernes/i, { timeout: 15_000 });
console.log(textOf(reply));

await line.waitForMessage((m) => textOf(m)?.startsWith('/start'));  // any chat
await line.waitForState('open', { timeout: 30_000 });
```

| Call | Resolves with | Rejects with |
|---|---|---|
| `chat.send(content)` | `SentMessage` (`id`, `key`, `stage`, `waitForAck()`) | the send error (`LINE_OFFLINE`, SendGuard, naturalness) |
| `sent.waitForAck(stage)` | the stage reached, `stage` or later | `AckError` if the server rejected it (`serverError: '463'`…), `TimeoutError` |
| `chat.waitForMessage(match)` / `line.waitForMessage(match, { chat })` | the next live incoming message that matches | `TimeoutError` |
| `chat.ask(content, match)` | the reply; it listens before sending, and the timeout starts once the message is out | send error, `TimeoutError` |
| `line.waitForState(state \| states)` | the state | `TimeoutError` |

A matcher is a string (the text contains it), a `RegExp`, or a predicate
`(msg) => boolean`. `textOf(msg)` gets the text of any message: plain text,
captions, button and list replies, inside ephemeral or view-once wrappers.
Every wait takes `{ timeout, signal }` (default timeout 30 s) and removes its
listeners when it settles. Lines and the `LineManager` also emit `ack` and
`receipt` events if you prefer to listen yourself.

## Blocking and calls

```js
await line.block('5491100000000');      // phone number or JID
await line.unblock('5491100000000');
const blocked = await line.blocklist();  // JIDs as WhatsApp reports them (often …@lid)
line.on('blocklist', ({ jids, type }) => { /* changed here or on another device */ });

// Incoming calls: decline all of them, or decide per call.
const sales = manager.add('ventas', { rejectCalls: (call) => call.isVideo });
sales.on('call', (call) => {
  // call.status: offer, ringing, accept, reject, timeout, terminate…
  if (call.status === 'offer' && !call.rejected) sales.rejectCall(call);
});
```

`rejectCalls` only acts on live offers, never on calls replayed from while the
line was offline. A failed decline is reported as a `CALL_REJECT_FAILED`
warning and the `call` event is still emitted.

### Voice calls (experimental)

```js
const call = await line.call('5491100000000');
call.on('state', (s) => {                     // calling → ringing → connecting → active → ended
  if (s === 'active') call.sendAudio(pcmFromMicOrTts); // any length, cut into 60 ms frames
});
call.on('audio', (pcm) => speaker.write(pcm)); // Int16Array, 16 kHz mono
await call.mute(true);
await call.hangup();

line.on('incomingCall', async (call) => {
  await call.answer();                          // or call.reject()
  call.on('ended', (reason) => console.log('ended:', reason));
});
```

Calls are 1:1 audio and need nothing else installed. The whole stack is
TypeScript inside wacable: signaling, the call key over Signal, the relay
connection (UDP, DTLS 1.2, SCTP, a WebRTC data channel), STUN allocation,
end-to-end SRTP with WARP tags, SRTCP reports and MLow, WhatsApp's own voice
codec. The cryptography and the codec's decoder are tested against
meowcaller's reference vectors and audio captured from real phones. Both
answering and placing calls have worked with real phones, in a handful of
calls so far, so treat it as experimental. Encoding takes a few milliseconds
of CPU per 60 ms of audio and call.

For plain Opus instead, install `opusscript` or `@discordjs/opus` and pass
`calls: { codec: () => voip.loadOpusCodec(), audioRates: ['8000'] }`; phones may
refuse it. A call that fails reports why in `call.endReason` and in
`warn` events (`MEDIA_FAILED`, `CODEC_MISMATCH`, `ALLOCATE_ERROR`…).

`incomingCall` only fires while you listen to it, and never for a call that
`rejectCalls` declines. Group and video calls still arrive as plain `call`
events.

## Observability: TraceBus

Attach one `TraceBus` to a line or to the whole `LineManager` and every
protocol node in and out lands on one timeline, with spans derived from it:

```js
import { TraceBus } from '@ikonra/wacable';
const trace = new TraceBus();
const manager = new LineManager({ authRoot: './data/auth', trace });

trace.on((e) => {
  if (e.type === 'message') console.log(e.lineId, e.id, e.stage, `${e.ms} ms`); // sent → server_ack → delivered → read
  if (e.type === 'iq' && e.ms > 2000) console.warn('slow query', e.xmlns, e.ms);
});

trace.snapshot();
// { frames: { in, out, bytesIn, bytesOut }, byTag: { message: {...}, receipt: {...} },
//   iq: { 'w:p': { count, p50, p95, p99, errors }, … },
//   messages: { sent, acked, rejected, delivered, read, pendingAck, ack: {p50,p95,…}, delivery: {…} } }
```

| Event | When |
|---|---|
| `frame` | every decoded node, `dir: 'in' \| 'out'`, with its encoded size |
| `iq` | a query got its answer: round-trip `ms`, `xmlns`, `ok` |
| `message` | an outgoing message reached a new stage: `sent`, `server_ack`, `delivered`, `read`, `played`, `rejected` (with the server error code) |
| `line` | lifecycle changes (`state`) on the same timeline |

Nothing is computed unless a bus is attached, and a listener that throws can
never break a connection.

**Exporters.** Serve the snapshot to Prometheus, or record the whole timeline
to NDJSON:

```js
import http from 'node:http';
import { toPrometheus, recordNdjson, readNdjson } from '@ikonra/wacable';

http.createServer((req, res) => res.end(toPrometheus(trace, { labels: { instance: 'bot-1' } }))).listen(9464);
// wacable_frames_total, wacable_iq_latency_ms{xmlns,quantile}, wacable_messages_total{stage},
// wacable_message_ack_latency_ms, wacable_message_delivery_latency_ms, …

const rec = recordNdjson(trace, { file: './data/trace/session.ndjson', frames: false }); // spans only
await rec.stop();
readNdjson('./data/trace/session.ndjson'); // events back, binary content as Buffers
```

## Signal sessions

End-to-end encryption for 1:1 sessions runs on wacable's own implementation
(`src/signal`): X25519 and XEdDSA, X3DH to open sessions, the Double Ratchet
for messages, and sender keys for groups. You do not call any of it directly;
`Line` does. It matters in four ways:

- **No re-pairing.** Sessions are stored in the same JSON format as before,
  so existing auth folders keep working.
- **Stricter checks.** The server's Noise certificate chain and the signed
  pre-key of every contact's bundle are verified. A failed decryption attempt
  works on a copy of the session, so it never leaves a half-advanced ratchet
  behind. MACs compare in constant time.
- **Quiet.** Session state, which includes private keys, is never printed;
  `util.inspect` shows only `<SessionEntry [baseKey=…]>`.
- **Bounded.** Like Signal's libsignal, a session keeps at most 5 receiving
  chains and 2000 skipped message keys per chain (`signal.MAX_RECEIVING_CHAINS`,
  `signal.MAX_MESSAGE_KEYS`). Before 0.2.0 a record grew with every ratchet
  turn, forever. A message that arrives more than 5 ratchet turns late, or
  after 2000 newer ones of its chain, can no longer be decrypted.

The layer is exported as `signal` for tools and tests:

```js
import { signal } from '@ikonra/wacable';
const { pubKey, privKey } = signal.curve.generateKeyPair();
const sig = signal.curve.calculateSignature(privKey, Buffer.from('hello'));
signal.curve.verifySignature(pubKey, Buffer.from('hello'), sig); // true
```

## How it is built

```
your code
   │
LineManager ─ Line            lifecycle, reconnects, journal, SendGuard     src/line, src/core, …
   │
Transport                     a small typed contract                        src/transport
   │
createNativeTransport()       the default implementation
   │
engine                        Noise · binary nodes · messaging · app state  src/engine
   │
signal                        X25519/XEdDSA · X3DH · Double Ratchet · groups src/signal
   │
WebSocket ──► web.whatsapp.com          TraceBus taps every node in and out
```

| Layer | What it is |
|---|---|
| `src/line`, `src/core`, … | the production layer: everything in this guide |
| `src/transport` | the `Transport` contract and the native transport; swap it for tests |
| `src/engine` | the protocol engine, derived from Baileys 7.3.0 (MIT) and being rewritten module by module in TypeScript |
| `src/signal` | wacable's own Signal protocol implementation, in TypeScript |
| `src/crypto` | HKDF, MD5, app-state keys and LT-hash on `node:crypto` |
| `src/trace` | `TraceBus` |

What the crypto is checked against:

- **Signal**: conversations in both directions against the reference
  JavaScript library, groups against Baileys, a session started by one implementation and continued
  by the other, byte-identical session records and wire messages, and XEdDSA
  signatures against a Rust implementation.
- **Primitives**: HKDF, MD5, app-state keys and LT-hash byte for byte against
  the previous implementation.
- **Live**: a throwaway identity completes the Noise handshake with the real
  servers, server certificate chain verified, and receives a QR.

More detail in [ARCHITECTURE.md](ARCHITECTURE.md).

## Writing a transport

A transport is an object with `createCreds()`, `reviveKey()`,
`bundledVersion` and `connect(options)`, where `connect` resolves to an
`EventEmitter` that emits `qr`, `open`, `close`, `creds`, `messages`, `ack`
and `offline:*`, and implements `status()`, `ping()`, `send()`, `presence()`,
`read()`, `requestOfflineBatch()`, `requestPairingCode()`, `end()` and
`logout()`. The full contract is typed in
[`src/transport/transport.ts`](../src/transport/transport.ts); the tests use an
in-memory transport ([`test/helpers.ts`](../test/helpers.ts)) you can copy.
`createNativeTransport()` is wacable's own implementation and the default.

## API reference

| Export | Kind | Purpose |
|---|---|---|
| `LineManager` | class | many lines, shared services, staggered boot |
| `createNativeTransport`, `defaultTransport` | function | wacable's own protocol engine (the default transport) |
| `assertTransport`, `toJid` | function | transport contract check, phone → JID |
| `TraceBus` | class | protocol tracing, spans and latency snapshots |
| `toPrometheus`, `recordNdjson`, `readNdjson`, `eventToJson` | function | trace exporters |
| `Chat`, `SentMessage`, `textOf` | class / fn | automation: `line.chat()`, delivery tracking, message text |
| `TimeoutError`, `AckError`, `AckTracker` | class | automation errors and the per-line delivery tracker |
| `renderQr`, `qrMatrix` | function | QR codes for the terminal |
| `WacableError` | class | protocol errors with `output.statusCode` and the server node in `data` |
| `createLogger` | function | dependency-free JSON logger (pino-compatible shape) |
| `Line` | class | one linked device with lifecycle and guarded `send()` |
| `useFileAuthState`, `hasSession` | function | crash-safe sessions |
| `sqliteStore`, `importSession` | function | sessions in SQLite, and moving one into a store |
| `SessionStore` | type | what a store of your own has |
| `BufferJSON` | object | `replacer` / `reviver` / `stringify` / `parse` |
| `InboundJournal` | class | write-ahead journal |
| `SendGuard`, `SendBlockedError`, `DEFAULT_LIMITS` | class / object | sending rules and their defaults |
| `typingDurationMs`, `textFingerprint`, `mediaFingerprint` | function | typing time and broadcast detection helpers |
| `NaturalnessChecker`, `NaturalnessError`, `DEFAULT_CONFIG` | class / object | message style warnings and their defaults |
| `templateOf`, `kindOf` | function | message template and content-kind helpers |
| `ConnectionLog`, `summarize`, `normalizeReason` | class / fn | connection telemetry |
| `VersionStore`, `fetchWaWebVersion` | class / fn | WhatsApp Web version |
| `identityForPhone` | function | browser, country, language |
| `createProxyAgent`, `proxyLabel` | function | per-line proxy |
| `MessageStore`, `TtlCache` | class | `getMessage` store, retry cache |
| `signal.*` | modules | the Signal protocol layer (`SessionCipher`, `SessionBuilder`, `SessionRecord`, `curve`, …) |
| `voip.*` | modules | the call stack: `CallController`, `VoiceCall`, `CallMedia`, `RelayMediaChannel`, `DtlsClient`, `SctpAssociation`, E2E SRTP and WARP tags, RTP/RTCP, STUN, signaling stanzas, `MlowEncoder` / `MlowDecoder`, `loadOpusCodec` |
| `CloseReason` | enum | close classification |
| `core.*` | modules | lower-level pieces (`close`, `backoff`, `keepalive`, `ackWatch`, `offlineDrain`, `version`, `fingerprint`) |

From `@ikonra/wacable/testing`: `createFakeWhatsApp`, `FakeWhatsApp`, `FakeUser`, `checkSessionStore`.
