# Coming from Baileys

wacable's protocol engine is derived from Baileys 7.3.0, so messages look the
same. What changes is everything around the socket: you stop writing the
reconnect loop.

## 1. Move the session

Stop your Baileys process first: two clients on one session kick each other
out. Then copy the folder, so you can go back.

```
before                         after
auth_info_baileys/             auth/
  creds.json                     main/          ← a copy of auth_info_baileys
  session-….json                   creds.json
                                   session-….json
```

```js
const manager = new LineManager({ authRoot: './auth' });
manager.add('main'); // the folder name
await manager.startAll(); // no QR
```

This reads folders written by `useMultiFileAuthState`. A folder written by
Baileys 7.3.0 is in the test suite: its identity, app-state key, 1:1 session
and group key load, and the next messages decrypt.

If you use `useSqliteAuthState`, move its file into a store of wacable:

```js
import { importSession, LineManager, sqliteStore } from '@ikonra/wacable';

const store = sqliteStore('./bots.db');
await importSession('./baileys.db', store, 'main'); // once
const manager = new LineManager({ store });
```

It reads a folder too. Sessions in Redis or a store of your own have to be
exported to a folder first.

Once wacable has used the session, do not go back to the old copy: its message
keys are behind, and some messages would not decrypt.

## 2. Replace the socket

| Baileys | wacable |
|---|---|
| `makeWASocket({ auth })` + `connection.update` + reconnect by hand | `new LineManager({ authRoot })`, `manager.startAll()` |
| `sock.ev.on('creds.update', saveCreds)` | nothing: it is saved for you |
| `sock.ev.on('messages.upsert', ({ messages, type }) => …)` | `manager.on('message', (line, msg) => …)`: one call per incoming message; those sent while you were disconnected have `offline: true`. Or `manager.use((ctx, next) => …)` |
| `sock.sendMessage(jid, { text })` | `line.send(jid, 'text')`; the same content objects work |
| `sock.sendMessage(jid, { text }, { quoted: msg })` | `line.reply(msg, 'text')` |
| `downloadMediaMessage(msg, 'buffer', …)` | `line.downloadMedia(msg)` |
| `sock.readMessages([msg.key])` | `line.read([msg.key])` |
| `sock.requestPairingCode(phone)` | `line.requestPairingCode(phone)` |
| `sock.sendMessage('status@broadcast', …, { statusJidList })` | `line.postStatus(content, { to })` |
| `messages.upsert` with `remoteJid: 'status@broadcast'` | `line.on('statusPosted', …)`, `line.statuses()` |
| `sock.groupCreate(subject, jids)` | `line.createGroup(subject, phones)` |
| `sock.groupMetadata`, `groupParticipantsUpdate`, `groupAcceptInvite` | `line.groupInfo`, `addToGroup` / `removeFromGroup` / `makeAdmin`, `joinGroup` |
| `sock.sendMessage(jid, { poll })`, and decrypting the votes | `line.sendPoll(chat, question, options)`, `line.on('pollVote', …)` |
| `sock.sendMessage(jid, { event })` | `line.sendEvent(chat, { name, start })`, `line.on('eventAnswer', …)` |
| `{ pollVote }`, `{ eventResponse }` | `line.vote(poll, 'Sushi')`, `line.answerEvent(event, 'going')`; the secret is found for you |
| your own retry queue | `line.queue(chat, content)`: on disk, within the limits, also after a restart |
| `{ react }`, `{ edit }`, `{ delete }`, `{ pin }` | `line.react`, `edit`, `delete`, `pin` |
| `messages.upsert` with a reaction, an edit or a deletion inside | `line.on('reaction' …)`, `'messageEdited'`, `'messageDeleted'`; they are not `message` |
| `group-participants.update` | `line.on('groupMembers', …)` |
| `{ ephemeralExpiration }` on each message | nothing: it follows the chat. `line.setDisappearing(chat, '7d')` changes it |
| `cachedGroupMetadata`, and keeping it up to date | nothing: groups are asked about once |
| `useSqliteAuthState`, or your own auth state | `new LineManager({ store })`: the queue, the limits and the polls go there too |
| scheduled messages | `line.schedule(chat, content, date)`, `unschedule`, `scheduled` |
| usernames | `line.send('@name', …)`, `line.findUser('@name', { key })` |
| anything else | `line.socket` |

`line.send()` shows "typing…" before each message. Pass `{ typing: false }` to
skip it.

## Side by side

Against Baileys 7.3.0, in December 2026. `npm run bench` repeats the numbers on
your computer: it downloads Baileys and gives both the same work.

| Per second, more is better | wacable 0.8.0 | Baileys 7.3.0 |
|---|--:|--:|
| A private message and its answer, encrypted and decrypted | 990 | 950 |
| Encrypting private messages, one after another | 17,256 | 10,146 |
| **A group message, encrypted and decrypted** | 1,631 | **3,140** |
| **Opening a session with somebody new** | 1,099 | **1,286** |
| Writing the packet of a message for 50 devices | 15,480 | 3,295 |
| Reading it | 43,676 | 15,281 |

<sub>Node 22, a shared 2.1 GHz server. Median of three rounds, each in its own
process.</sub>

Baileys does group encryption in Rust, and there it wins. None of this is what
limits a bot: WhatsApp stops you long before a thousand messages a second. What
does make a difference every day:

| | wacable 0.8.0 | Baileys 7.3.0 |
|---|---|---|
| Asking who is in a group | once, and when it changes | before every message, unless you write a cache |
| Disappearing messages | follows each chat | you pass the time on every message |
| Accounts with a passkey | can be linked (not tested yet with a real one) | [not yet](https://github.com/WhiskeySockets/Baileys/issues/2672) |
| In SQLite or your database | the session, the queue, limits and polls | the session |
| Messages that have to wait | `line.queue()`, survives a restart | yours to write |
| Testing a bot without a phone | included | yours to write |
| Packages installed | 15 | 51 |

## What you would miss

- **Breadth.** Buttons and lists, posting group statuses, sticker packs, sharing
  group history and member labels have no method on `Line`. The code is in the
  engine, so `line.socket.sendMessage()` takes them, but wacable does not test
  them.
- **Its newest fixes, until the engine catches up.** It is at 7.3.0.
- **Communities, newsletters and profiles have no API of their own.** They are
  reachable on `line.socket`, without a stability promise.
- **History.** wacable does not ask for the full chat history.
- **Community.** Baileys has far more users, answers and examples.

If you depend on those, stay on Baileys. Recent versions also write sessions
atomically and can reconnect by themselves (`autoConnect: false` with the
`reconnect` option).
