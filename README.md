# wacable

[![npm](https://img.shields.io/npm/v/@ikonra/wacable.svg)](https://www.npmjs.com/package/@ikonra/wacable)
[![CI](https://github.com/iKonra/wacable/actions/workflows/ci.yml/badge.svg)](https://github.com/iKonra/wacable/actions/workflows/ci.yml)
[![license: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
![node](https://img.shields.io/badge/node-%3E%3D20-brightgreen.svg)
![types](https://img.shields.io/badge/types-TypeScript-3178c6.svg)
![runtime deps](https://img.shields.io/badge/runtime%20deps-2-informational.svg)

**A WhatsApp Web client built to stay connected for months, and to show you exactly what it is doing.**

```bash
npm install @ikonra/wacable
```

```js
import { LineManager, textOf } from '@ikonra/wacable';

const manager = new LineManager({ authRoot: './auth' });   // sessions survive restarts and crashes
manager.on('qr', (line, qr) => console.log('scan with WhatsApp > Linked devices:', qr));
manager.on('message', async (line, msg) => {
  if (textOf(msg) === 'ping') await line.send(msg.key.remoteJid, { text: 'pong' });
});

manager.add('main');
await manager.startAll();   // reconnects, backoff and keepalive are handled for you
```

wacable is a WhatsApp Web (multi-device) client for Node.js, written in
TypeScript. It ships its protocol engine inside the package, and wraps it in everything that
decides whether a line stays alive and unbanned in production: crash-safe
sessions, reconnects that do not look like a bot, multi-line management, a
write-ahead journal for incoming messages, human-paced sending, and a trace
bus that measures every node on the wire.

It is a complete client on its own, with no external protocol library to
install. Where the code comes from, precisely:

- **`src/signal`** (1:1 sessions: X25519/XEdDSA, X3DH, Double Ratchet, wire
  encoding) is wacable's own TypeScript, written from the Signal specifications.
- **`src/engine`** (Noise handshake, binary node codec, messaging, app-state
  sync, **group sender keys**, the protobuf schema) is a modified copy of
  [Baileys](https://github.com/WhiskeySockets/Baileys) 7.0.1 (MIT), compiled
  JavaScript with declarations, being rewritten module by module. See
  [NOTICE](NOTICE).
- Everything else (`Line`, `LineManager`, persistence, journal, tracing) is
  wacable's own.

The only runtime dependencies are `ws` and `protobufjs`.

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
- [How it is built](#how-it-is-built)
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
  - [Automation: chat, waitForMessage, waitForAck](#automation-chat-waitformessage-waitforack)
  - [Blocking and calls](#blocking-and-calls)
  - [Observability: TraceBus](#observability-tracebus)
  - [Signal sessions](#signal-sessions)
- [Writing a transport](#writing-a-transport)
- [API reference](#api-reference)
- [Development](#development)
- [Roadmap](#roadmap)
- [Credits](#credits)
- [License](#license)
- [Disclaimer](#disclaimer)

---

## Why

Speaking the protocol is the easy part. Running it in production is a
different problem. These are real failures this code was written to fix,
after months of running many lines at once:

| What happens with a bare protocol client | What wacable does |
|---|---|
| The process dies while writing `creds.json`; the file is truncated and the next start silently creates a **new identity**. The line "logs out" for no visible reason. | Atomic writes with fsync, a backup copy, recovery from the backup, and a loud error instead of a silent new identity. |
| A single slow ping kills the socket (30 s keepalive) → constant micro-drops. | Pings every 20-30 s, never closes on one failure, hard cut only after 3 min of silence. |
| Every close reconnects in ~2 s, forever. A line that opens and drops after 5 s hammers the handshake. | Close classification, exponential backoff with jitter, reset only after 90 s of stable connection, long backoff after many failures. |
| Two processes open the same session (overlapping deploy) and kick each other forever. | "Replaced" closes are counted; after 3 in 15 min the line holds for 30 min. |
| A 401 right after pairing (or mid-handshake) deletes a perfectly good session. | Every 401 is verified with one more login before the session is wiped. |
| More than 100 offline messages: the client asks for one batch and the line goes silent for hours. | Asks for the next batch whenever the server goes idle. |
| The socket stays open but the server stops acking: messages "go out" and vanish. | Tracks every outgoing message until its ack; a deaf socket is reconnected. |
| The process restarts while you are processing a message; WhatsApp will not deliver it again. | Write-ahead journal: messages are on disk before your code runs, and replayed after a restart. |
| Fast replies, identical texts to many chats, cold messages → reports and bans. | SendGuard: replies only, human pacing, typing indicators, caps, broadcast detection, ramp-up for new links, back-off after server rejections. |
| Every pairing announces locale `en`, country `US` and a random browser. | A coherent, stable identity per phone number. |
| The server's Noise certificate and the signed pre-key of each contact's bundle are never actually checked; a failed decryption attempt can leave a half-advanced ratchet behind; session dumps with private keys end up in the console. | Both signatures are verified; every decryption attempt runs on a copy of the session; MACs compare in constant time; nothing is printed. |
| Something is slow or broken and all you have are logs. | `TraceBus`: every node in and out, query round-trips, message ack / delivery / read latency, p50 / p95 / p99. |

## Features

- **Bundled protocol engine** — Noise handshake (server certificate bound to the server's static key), binary node codec, multi-device messaging, app-state sync. Ships inside the package; derived from Baileys 7.0.1 (MIT).
- **Own Signal implementation** — X3DH and the Double Ratchet in TypeScript (MIT), wire- and storage-compatible with existing sessions: no re-pairing. Group sender keys are still the engine's (Baileys-derived) code running on these primitives.
- **`Line` / `LineManager`** — lifecycle state machine for one or many linked devices, staggered boot, orderly shutdown.
- **Playwright-style automation** — `line.chat(n).send()`, `chat.ask()`, `waitForMessage()`, `sent.waitForAck('read')`, `waitForState()`, with timeouts and `AbortSignal`.
- **`TraceBus`** — protocol-level observability with derived spans and latency percentiles, zero cost when unused; Prometheus and NDJSON exporters.
- **`useFileAuthState`** — crash-safe session storage (standard multi-file folder layout, existing folders load as is).
- **Connection health** — tolerant keepalive, deaf-socket detection, offline-batch draining, close classification.
- **`InboundJournal`** — write-ahead log for incoming messages with multi-part completion and replay.
- **`SendGuard`** — rules that make a line send like a person, with `retryInMs` on every block that lifts by itself.
- **`NaturalnessChecker`** — flags messages that attract reports (all caps, shorteners, repeats, emoji floods).
- **`VersionStore`** — one persistent WhatsApp Web version read from `web.whatsapp.com`, never going backwards.
- **Identity** — stable browser fingerprint, country and language per phone number.
- **`createProxyAgent`** — per-line SOCKS5 / HTTP proxy for both the socket and media.
- **`MessageStore`** — bounded store of recent messages for decrypt retries.
- **`ConnectionLog`** — daily NDJSON of opens/closes with summaries and mass-drop detection.
- **TypeScript first** — strict types for every event and option; ESM and CommonJS builds.
- **Two runtime dependencies** — `ws` and `protobufjs`. Proxies (`socks`, `https-proxy-agent`) and media helpers (`sharp`, `jimp`, `music-metadata`, `link-preview-js`, `audio-decode`) are optional peers.

## Install

```bash
npm install @ikonra/wacable
```

Optional peers, only if you use them:

```bash
npm install socks             # socks5:// proxies
npm install https-proxy-agent # http(s):// proxies
npm install sharp             # image thumbnails (or jimp)
```

Requires Node.js 20 or newer. To work on wacable itself, see
[Development](#development).

## Quick start

```js
import { LineManager, InboundJournal, SendGuard, NaturalnessChecker, TraceBus } from '@ikonra/wacable';
// CommonJS works too: const { LineManager, … } = require('@ikonra/wacable');

const manager = new LineManager({
  authRoot: './data/auth',                         // one folder per line
  journal: new InboundJournal({ dir: './data/journal' }),
  sendGuard: new SendGuard(),
  naturalness: new NaturalnessChecker(),
  trace: new TraceBus()                            // optional: protocol metrics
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
signal                        X25519/XEdDSA · X3DH · Double Ratchet         src/signal
   │
WebSocket ──► web.whatsapp.com          TraceBus taps every node in and out
```

| Layer | What it is |
|---|---|
| `src/line`, `src/core`, … | the production layer: everything in [Why](#why) |
| `src/transport` | the `Transport` contract and the native transport; swap it for tests |
| `src/engine` | the protocol engine, started from Baileys 7.0.1 (MIT) and being rewritten module by module in TypeScript |
| `src/signal` | wacable's own Signal protocol implementation, in TypeScript |
| `src/crypto` | HKDF, MD5, app-state keys and LT-hash on `node:crypto` |
| `src/trace` | `TraceBus` |

What the crypto is checked against:

- **Signal**: conversations in both directions against the reference
  JavaScript library, a session started by one implementation and continued
  by the other, byte-identical session records and wire messages, and XEdDSA
  signatures against a Rust implementation.
- **Primitives**: HKDF, MD5, app-state keys and LT-hash byte for byte against
  the previous implementation.
- **Live**: a throwaway identity completes the Noise handshake with the real
  servers, server certificate chain verified, and receives a QR.

More detail in [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md).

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

A close **without** a status code is never treated as a ban, and neither is
an HTTP error on the WebSocket upgrade (`info.source === 'websocket'`: a
proxy's 403 is not WhatsApp's verdict); both are `transient`. The retry counter
resets only after the connection has been open for 90 seconds.

### Sessions on disk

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
| `LINE_RESTRICTED` | WhatsApp restricted the account: only chats active in the last 24 h and reduced caps, until the end WhatsApp reports (1 h if it does not say) |
| `LINE_COOLDOWN` | 3 server rejections in 10 min pause the line for 15 min |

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

The daily cap, the unanswered counters and the restriction survive restarts:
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

### Automation: chat, waitForMessage, waitForAck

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

### Blocking and calls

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

#### Voice calls (experimental)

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

### Observability: TraceBus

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

### Signal sessions

End-to-end encryption for 1:1 sessions runs on wacable's own implementation
(`src/signal`): X25519 and XEdDSA, X3DH to open sessions, the Double Ratchet
for messages. Group sender keys (`src/engine/Signal/Group`) are Baileys-derived
code that uses the same curve and cipher primitives. You do not call any of it
directly; `Line` does. It matters in four ways:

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

## Writing a transport

A transport is an object with `createCreds()`, `reviveKey()`,
`bundledVersion` and `connect(options)`, where `connect` resolves to an
`EventEmitter` that emits `qr`, `open`, `close`, `creds`, `messages`, `ack`
and `offline:*`, and implements `status()`, `ping()`, `send()`, `presence()`,
`read()`, `requestOfflineBatch()`, `requestPairingCode()`, `end()` and
`logout()`. The full contract is typed in
[`src/transport/transport.ts`](src/transport/transport.ts); the tests use an
in-memory transport ([`test/helpers.ts`](test/helpers.ts)) you can copy.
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
| `WacableError` | class | protocol errors with `output.statusCode` and the server node in `data` |
| `createLogger` | function | dependency-free JSON logger (pino-compatible shape) |
| `Line` | class | one linked device with lifecycle and guarded `send()` |
| `useFileAuthState`, `hasSession` | function | crash-safe sessions |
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

## Development

```bash
git clone https://github.com/iKonra/wacable.git
cd wacable
npm install
npm run check      # typecheck + tests + build (what CI runs on Node 20, 22, 24)
npm test           # unit and cross-implementation tests (vitest)
npm run test:live  # live smoke test: real servers, throwaway identity, expects a QR
npm run build      # dist/ with tsup
```

The cross-implementation tests use reference libraries installed as dev
dependencies only; none of them ships in the package.

## Roadmap

| Phase | Status |
|---|---|
| F0 — TypeScript base, ESM + CommonJS builds | done |
| F1 — own engine, native transport, `TraceBus` | done |
| F2 — own Signal implementation (MIT) | done |
| F3 — core rewrite with benchmarks (binary codec, Noise, socket), slimmer protobuf schema | planned |
| F4 — the tooling: Playwright-style automation API and trace exporters (done); a WhatsApp **simulator** to test bots in CI without a phone, session record/replay, a live inspector (next) | in progress |
| F5 — on npm since 0.2.0 (done), pluggable session storage, persistent outbound queue | in progress |
| F6 — calls: block / unblock and call events (done); `line.call()` / `incomingCall` with audio over our own DTLS + SCTP and MLow codec, first live calls (done, experimental); wider live validation (next) | in progress |

Details in [docs/ROADMAP.md](docs/ROADMAP.md).

## Credits

wacable's engine started from the protocol work of
[WhiskeySockets/Baileys](https://github.com/WhiskeySockets/Baileys) (MIT) and
is being rewritten module by module; see [NOTICE](NOTICE). Ideas for the
keepalive and close handling come from [whatsmeow](https://github.com/tulir/whatsmeow).
The call stack (`src/voip`) is ported from
[meowcaller](https://github.com/purpshell/meowcaller) (MIT) and checked
against its known-answer vectors.

## License

[MIT](LICENSE), including the Signal implementation. Third-party notices for
the code wacable includes are in [NOTICE](NOTICE).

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
