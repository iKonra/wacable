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
and group key load, and the next messages decrypt. Sessions kept in SQLite
(`useSqliteAuthState`), Redis or a custom store have to be exported to that
layout first.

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
| scheduled messages | `line.schedule(chat, content, date)`, `unschedule`, `scheduled` |
| usernames | `line.send('@name', …)`, `line.findUser('@name', { key })` |
| anything else | `line.socket` |

`line.send()` shows "typing…" before each message. Pass `{ typing: false }` to
skip it.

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
