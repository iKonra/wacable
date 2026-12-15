# wacable

**Keep WhatsApp Web lines connected for months, not hours.**

wacable is a production layer for unofficial WhatsApp Web clients on Node.js.
It handles everything *around* the protocol that decides whether a line stays
alive and unbanned: crash-safe sessions, reconnects that do not look like a bot,
multi-line management, a write-ahead journal for incoming messages and
human-paced sending.

It is **transport-agnostic**. The protocol lives behind a small
[transport interface](src/transport/transport.js); wacable ships with an
adapter for [Baileys](https://github.com/WhiskeySockets/Baileys) 7, and nothing
else in the library imports Baileys.

> [!WARNING]
> wacable is **not affiliated with, authorized, maintained, sponsored or
> endorsed by WhatsApp or Meta Platforms, Inc.** Using unofficial clients may
> violate WhatsApp's Terms of Service and **can get your number banned**.
> The safeguards here reduce risk signals; they guarantee nothing. Do not use
> this for spam, bulk unsolicited messaging or anything illegal. See
> [Disclaimer](#disclaimer).

---

## Contents

- [Why](#why)
- [Features](#features)
- [Install](#install)
- [Quick start](#quick-start)
- [Concepts](#concepts)
  - [Lines and the LineManager](#lines-and-the-linemanager)
  - [Close reasons and reconnects](#close-reasons-and-reconnects)
  - [Sessions on disk](#sessions-on-disk)
  - [Inbound journal](#inbound-journal)
  - [Sending: SendGuard and NaturalnessChecker](#sending-sendguard-and-naturalnesschecker)
  - [Connection health](#connection-health)
  - [Identity and version](#identity-and-version)
  - [Proxies](#proxies)
  - [Connection log](#connection-log)
- [Using the building blocks with plain Baileys](#using-the-building-blocks-with-plain-baileys)
- [Writing a transport](#writing-a-transport)
- [API reference](#api-reference)
- [What wacable replaces in Baileys](#what-wacable-replaces-in-baileys)
- [Roadmap](#roadmap)
- [Credits](#credits)
- [License](#license)
- [Disclaimer](#disclaimer)

---

## Why

Baileys gives you the protocol. Running it in production is a different
problem. These are real failures this code was written to fix, after months
of running many lines at once:

| What happens with plain Baileys | What wacable does |
|---|---|
| The process dies while writing `creds.json`; the file is truncated and the next start silently creates a **new identity**. The line "logs out" for no visible reason. | Atomic writes with fsync, a backup copy, recovery from the backup, and a loud error instead of a silent new identity. |
| A single slow ping kills the socket (30 s keepalive) → constant micro-drops. | Pings every 20-30 s, never closes on one failure, hard cut only after 3 min of silence. |
| Every close reconnects in ~2 s, forever. A line that opens and drops after 5 s hammers the handshake. | Close classification, exponential backoff with jitter, reset only after 90 s of stable connection, long backoff after many failures. |
| Two processes open the same session (overlapping deploy) and kick each other forever. | "Replaced" closes are counted; after 3 in 15 min the line holds for 30 min. |
| A 401 right after pairing (or mid-handshake) deletes a perfectly good session. | Every 401 is verified with one more login before the session is wiped. |
| More than 100 offline messages: Baileys asks for one batch and the line goes silent for hours (Baileys #2810). | Asks for the next batch whenever the server goes idle. |
| The socket stays open but the server stops acking: messages "go out" and vanish. | Tracks every outgoing message until its ack; a deaf socket is reconnected. |
| The process restarts while you are processing a message; WhatsApp will not deliver it again. | Write-ahead journal: messages are on disk before your code runs, and replayed after a restart. |
| Fast replies, identical texts to many chats, cold messages → reports and bans. | SendGuard: replies only, human pacing, typing indicators, caps, broadcast detection, ramp-up for new links, back-off after server rejections. |
| Every pairing announces locale `en`, country `US` and a random browser. | A coherent, stable identity per phone number. |

## Features

- **`Line` / `LineManager`** — lifecycle state machine for one or many linked devices, staggered boot, orderly shutdown.
- **`useFileAuthState`** — crash-safe, drop-in replacement for `useMultiFileAuthState` (same folder layout).
- **Connection health** — tolerant keepalive, deaf-socket detection, offline-batch draining, close classification.
- **`InboundJournal`** — write-ahead log for incoming messages with multi-part completion and replay.
- **`SendGuard`** — rules that make a line send like a person, with `retryInMs` on every block that lifts by itself.
- **`NaturalnessChecker`** — flags messages that attract reports (all caps, shorteners, repeats, emoji floods).
- **`VersionStore`** — one persistent WhatsApp Web version read from `web.whatsapp.com`, never going backwards.
- **Identity** — stable browser fingerprint, country and language per phone number.
- **`createProxyAgent`** — per-line SOCKS5 / HTTP proxy for both the socket and media.
- **`MessageStore`** — bounded store for `getMessage` (Baileys 7 removed `makeInMemoryStore`).
- **`ConnectionLog`** — daily NDJSON of opens/closes with summaries and mass-drop detection.
- **Zero runtime dependencies** in the core. Baileys, `socks` and `https-proxy-agent` are optional peers.

## Install

```bash
npm install wacable @whiskeysockets/baileys@7.0.1
# optional, only if you use proxies
npm install socks             # socks5://
npm install https-proxy-agent # http(s)://
```

Requires Node.js 20 or newer. Pin Baileys to an exact version: a new release
can change connection behaviour without notice.

## Quick start

```js
const { LineManager, InboundJournal, SendGuard, NaturalnessChecker, installQuietLibsignal } = require('wacable');
const { createBaileysTransport } = require('wacable/baileys');

installQuietLibsignal(); // keep session keys out of your logs

const manager = new LineManager({
  transport: await createBaileysTransport(),
  authRoot: './data/auth',                         // one folder per line
  journal: new InboundJournal({ dir: './data/journal' }),
  sendGuard: new SendGuard(),
  naturalness: new NaturalnessChecker()
});

manager.on('qr', (line, qr) => console.log(line.id, 'scan:', qr));
manager.on('state', (line, state) => console.log(line.id, state));

manager.on('message', async (line, msg, { done, replay }) => {
  const text = msg.message?.conversation ?? msg.message?.extendedTextMessage?.text;
  try {
    if (text === 'ping') await line.send(msg.key.remoteJid, { text: 'pong' });
  } finally {
    done(); // the message leaves the journal only now
  }
});

manager.add('sales', { phone: '5491100000000', proxy: 'socks5://user:pass@host:1080' });
await manager.startAll(); // also resumes every saved session found in authRoot
```

A complete example lives in [`examples/basic.js`](examples/basic.js).

## Concepts

### Lines and the LineManager

A `Line` is one linked device. Its state is one of:

```
idle → connecting → open
                 ↘ reconnecting → connecting …
                 ↘ held           (waiting out a conflict or temporary ban)
                 ↘ logged_out     (confirmed; session deleted)
                 ↘ banned         (403; never reconnects)
stopped           (stop() was called; the session is kept)
```

Events: `state`, `qr`, `open`, `close`, `message`, `messages`, `rejected`,
`held`, `logged_out`, `banned`, `warn`. The `LineManager` re-emits all of them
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

### Close reasons and reconnects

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

A close **without** a status code is never treated as a ban. The retry counter
resets only after the connection has been open for 90 seconds.

### Sessions on disk

```js
const { useFileAuthState } = require('wacable');
const { state, saveCreds, credsSource, clear } = await useFileAuthState('./auth/sales', {
  createCreds: transport.createCreds,   // a brand new identity, when there is none
  reviveKey: transport.reviveKey
});
```

Same layout as Baileys' `useMultiFileAuthState`, so existing folders load as is.
`credsSource` tells you what happened: `file`, `backup` (recovered),
`new`, or `fresh_after_corrupt` (the line must be paired again; the broken file
is kept as `creds.json.corrupt-<timestamp>`). Binary data is encoded in the
same format as Baileys' `BufferJSON`, without importing Baileys.

### Inbound journal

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

Messages are appended to `journal.ndjson` **synchronously, before** your
handler runs. Whatever is not done when the process dies is replayed (with
`replay: true`) the next time the line opens. A message that crashes the
process repeatedly is dropped after `maxTries` (default 3). Entries expire
after 24 h. The file compacts itself.

### Sending: SendGuard and NaturalnessChecker

`line.send()` runs every message through both, when configured:

```js
try {
  await line.send('5491100000000', { text: 'Your order is ready' });
} catch (err) {
  if (err.code === 'NATURALNESS') {/* err.warnings; retry with { force: true } after a human check */}
  else if (err.retryInMs) {/* queue it: the block lifts by itself */}
  else {/* permanent for now: NOT_A_REPLY, UNANSWERED, BROADCAST, … */}
}
```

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
| `LINE_RESTRICTED` | after a 463 rejection: only chats active in the last 24 h, reduced caps for 1 h |
| `LINE_COOLDOWN` | 3 server rejections in 10 min pause the line for 15 min |

Sends are serialized per line with a random 1.2-3.5 s gap, and "typing…" /
"recording…" is shown for a time proportional to the message. Messages sent
from the phone count too. `snapshot()` / `restore()` persist the counters that
matter across restarts.

`NaturalnessChecker` returns `warn` (blocks) and `tip` (informational) warnings:
`ALL_CAPS`, `SHORTENER`, `MANY_LINKS`, `SAME_AS_LAST`, `STICKER_RUN`,
`LINK_ONLY`, `EMOJI_FLOOD`, `REPEATED_CHARS`, `TOO_LONG`, `REPEATED_TEMPLATE`.
Uppercase data such as bank aliases or IDs does not count as shouting
(configure `dataWords`).

### Connection health

Started automatically for every open line:

- **Keepalive** (`core.keepalive.startKeepAlive`): ping every 20-30 s with a
  10 s timeout; failures emit `warn` (`KEEPALIVE_FAIL` / `KEEPALIVE_RESTORED`)
  but never close the socket.
- **Ack watch** (`core.ackWatch.startAckWatch`): an outgoing message without a
  server ack after 90 s means a deaf socket → reconnect (at most every 15 min).
- **Offline drain** (`core.offlineDrain.startOfflineDrain`): requests the next
  batch of offline messages when the server goes idle for 5 s.

### Identity and version

```js
const { identityForPhone, VersionStore } = require('wacable');
identityForPhone('5491100000000');
// { browser: ['Windows', 'Edge', '10.0.26100'], country: 'AR', language: 'es' }
```

The browser is picked deterministically from a pool of real
OS / browser / version combinations, so a number always looks like the same
computer. The Baileys adapter makes the login payload declare the language of
the line's country.

`VersionStore` reads the current revision from `web.whatsapp.com/sw.js`,
persists it, and only moves forward. The `LineManager` creates one per
`authRoot` by default.

### Proxies

```js
manager.add('l1', { proxy: 'socks5://user:pass@1.2.3.4:1080' });
manager.add('l2', { proxy: 'http://user:pass@5.6.7.8:3128' });
```

The agent is scoped to one line and used for the WebSocket **and** media
transfers, so WhatsApp never sees the same session from two IPs. Dead proxies
fail fast (15 s). Credentials never reach logs (`proxyLabel`).

### Connection log

```js
const log = new ConnectionLog({ dir: './data/conn-log' });
// pass it to the LineManager; later:
log.summarize({ from: Date.now() - 7 * 864e5 });
// { closes, byLine, byReason, byProxy, massDrops, downMsByLine }
```

`massDrops` groups closes of several lines within 10 s: that is your proxy or
your server, not the lines.

## Using the building blocks with plain Baileys

You do not have to adopt `Line`. Most pieces work on their own:

```js
import makeWASocket from '@whiskeysockets/baileys';
const { useFileAuthState, TtlCache, MessageStore, VersionStore, identityForPhone, createProxyAgent } = require('wacable');
const { initAuthCreds } = await import('@whiskeysockets/baileys');

const { state, saveCreds } = await useFileAuthState('./auth', { createCreds: initAuthCreds });
const store = new MessageStore();
const id = identityForPhone('5491100000000');
const agent = createProxyAgent(process.env.PROXY);

const sock = makeWASocket({
  auth: state,
  browser: id.browser,
  countryCode: id.country,
  version: await new VersionStore({ file: './auth/.wa-version.json' }).get(),
  msgRetryCounterCache: new TtlCache(),
  getMessage: store.getMessage,
  ...(agent ? { agent, fetchAgent: agent } : {})
});
sock.ev.on('creds.update', saveCreds);
sock.ev.on('messages.upsert', ({ messages }) => messages.forEach((m) => store.put(m)));
```

## Writing a transport

A transport is an object with `createCreds()`, `reviveKey()`,
`bundledVersion` and `connect(options)`, where `connect` resolves to an
`EventEmitter` that emits `qr`, `open`, `close`, `creds`, `messages`, `ack`
and `offline:*`, and implements `status()`, `ping()`, `send()`, `presence()`,
`read()`, `requestOfflineBatch()`, `requestPairingCode()`, `end()` and
`logout()`. The full contract is documented in
[`src/transport/transport.js`](src/transport/transport.js); the tests use an
in-memory transport ([`test/helpers.js`](test/helpers.js)) you can copy.

## API reference

| Export | Kind | Purpose |
|---|---|---|
| `LineManager` | class | many lines, shared services, staggered boot |
| `Line` | class | one linked device with lifecycle and guarded `send()` |
| `useFileAuthState`, `hasSession` | function | crash-safe sessions |
| `BufferJSON` | object | `replacer` / `reviver` / `stringify` / `parse` |
| `InboundJournal` | class | write-ahead journal |
| `SendGuard`, `SendBlockedError` | class | sending rules |
| `NaturalnessChecker`, `NaturalnessError` | class | message style warnings |
| `ConnectionLog`, `summarize` | class / fn | connection telemetry |
| `VersionStore`, `fetchWaWebVersion` | class / fn | WhatsApp Web version |
| `identityForPhone` | function | browser, country, language |
| `createProxyAgent`, `proxyLabel` | function | per-line proxy |
| `MessageStore`, `TtlCache` | class | `getMessage` store, retry cache |
| `installQuietLibsignal` | function | filter libsignal key dumps from the console |
| `CloseReason` | enum | close classification |
| `core.*` | modules | lower-level pieces (`close`, `backoff`, `keepalive`, `ackWatch`, `offlineDrain`, `version`, `fingerprint`) |
| `wacable/baileys` → `createBaileysTransport` | function | Baileys 7 adapter |

## What wacable replaces in Baileys

| Baileys | Status | wacable |
|---|---|---|
| `useMultiFileAuthState` | "not for production" per its own docs | `useFileAuthState` |
| `makeInMemoryStore` | removed in v7 | `MessageStore` |
| `fetchLatestBaileysVersion` | reads a JSON from the Baileys repo | `VersionStore` / `fetchWaWebVersion` |
| `node-cache` for `msgRetryCounterCache` (as in the examples) | extra dependency | `TtlCache` |
| `BufferJSON` | requires importing Baileys | `BufferJSON` (wire-compatible) |
| built-in keepalive | drops on one slow ping | tolerant keepalive + 3 min hard cut |
| single offline batch | stalls with > 100 pending (#2810) | offline drain |
| good acks ignored | deaf sockets go unnoticed | ack watch |
| locale `en` / country `US` | inconsistent identity | `identityForPhone` |
| `https.globalAgent` proxy hacks | leak between lines | `createProxyAgent` |

## Roadmap

The long-term goal is a **native transport** so wacable no longer needs
Baileys at all. See [docs/ROADMAP.md](docs/ROADMAP.md) for the plan and
[docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) for how the pieces fit.

## Credits

wacable stands on the work of **[WhiskeySockets/Baileys](https://github.com/WhiskeySockets/Baileys)**
and its community, who reverse-engineered and maintain the WhatsApp Web
protocol in JavaScript (MIT). Their copyright notice is kept in
[LICENSE](LICENSE). Ideas for the keepalive and close handling come from
[whatsmeow](https://github.com/tulir/whatsmeow).

## License

[MIT](LICENSE). Note that Baileys depends on `libsignal`
(WhiskeySockets/libsignal-node), which is **GPL-3.0**. wacable does not bundle
it; it is installed by Baileys. Check what that means for you if you
distribute a bundle or binary.

## Disclaimer

This project is not affiliated, associated, authorized, endorsed by, or in any
way officially connected with WhatsApp or Meta Platforms, Inc., or any of their
subsidiaries or affiliates. "WhatsApp" and related names are trademarks of
their respective owners.

Using unofficial clients may violate WhatsApp's Terms of Service and may result
in temporary or permanent suspension of your number. The authors are not
responsible for bans, lost accounts, lost messages or any other damage. The
software is provided "as is", without warranty of any kind. Use it responsibly:
respect people's consent and privacy and the laws that apply to you.
