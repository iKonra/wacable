# Changelog

## 0.8.0 — 2026-12-25

**Upgrade if you use 0.5.0 or earlier.** This includes everything under 0.7.0,
which was not published to npm on its own and closes four known
vulnerabilities.

What people ask Baileys for and it does not have yet, and the parts where it
was faster. Tested engine to engine and with Baileys 7.3.0 itself; not with
real phones.

### New

- **`new LineManager({ store })`**: sessions outside a folder. `sqliteStore()`
  keeps every line in one file, with its queue, limits and polls. For Redis,
  Postgres or your own, a store is five functions (`examples/`), and
  `checkSessionStore()` says whether it is right. `importSession()` moves a
  folder, or the SQLite file of Baileys, without a new QR.
- **Accounts with a passkey can be linked**: the events `passkey` and
  `passkeyCode`, `line.answerPasskey()`, `line.confirmPasskey()`, and
  `npx @ikonra/wacable` walks you through it. The real servers ask for the
  passkey as expected; the whole link has not been done with a real account.
- **Messages last as long as the rest of their chat.** Until now, with
  disappearing messages on, what the bot sent stayed.
  `line.setDisappearing(chat, '7d')` changes the time.
- `npm run bench` compares this engine with Baileys, on your computer.

### Faster

- **Groups got slower with use**: sending skipped every other key and kept the
  skipped ones, up to 2000, reading them all again for each message. Encrypting
  and decrypting one went from 36 a second to about 1,600. The code is now ours,
  in `src/signal`, and reads the groups you already have.
- **Sending to a group asks WhatsApp who is in it once**, and again when it
  changes; before, on every message.
- Signing takes about half the time, and verifying a third less.

### Fixed

- `stop()` waits for the session to be written, and unlinking a line while it was
  being saved no longer leaves its folder behind.

### Changed

- `manager.sessions()` lists the saved lines wherever they are; `savedSessions()`
  is for folders only, and throws with a `store`. `line.authDir` and
  `manager.authRoot` are `null` with one.
- Your own `cachedGroupMetadata` in `socketOptions` still replaces ours.

## 0.7.0 — 2026-12-25

There is no 0.6.0.

The protocol engine goes from Baileys 7.0.1 to 7.3.0, which closes four known
vulnerabilities. **Upgrade if you use 0.5.0 or earlier.** Tested engine to
engine, against vectors made by Baileys' own core, and up to the QR with the
real servers; not yet with real phones.

### Security

These affect every version up to 0.5.0. They come from Baileys, which published
them this month:

- **A contact could get messages re-sent as if they were yours** (high,
  [GHSA-mchp-4q3r-rw7m](https://github.com/WhiskeySockets/Baileys/security/advisories/GHSA-mchp-4q3r-rw7m)).
  A retry receipt naming a message you had *received* made the line send it.
  Only what this account sent is sent again now.
- **A malformed message could end the process** (high,
  [GHSA-mpch-h3qj-2v56](https://github.com/WhiskeySockets/Baileys/security/advisories/GHSA-mpch-h3qj-2v56)).
- **Whoever sends a file chose the server it was downloaded from**, and its
  integrity was not checked (moderate,
  [GHSA-j837-5w38-8ccf](https://github.com/WhiskeySockets/Baileys/security/advisories/GHSA-j837-5w38-8ccf)).
  Only WhatsApp's servers now, and a file that was tampered with is an error.
- **A link preview could reach your local network** (moderate,
  [GHSA-cwvh-p3gm-x27q](https://github.com/WhiskeySockets/Baileys/security/advisories/GHSA-cwvh-p3gm-x27q)).
  Only if you had installed the optional `link-preview-js`.

`test/security.test.ts` has them all; it fails on 0.5.0.

### New

- **`line.queue()`**: a message that waits. It is on disk before the call
  resolves, and goes out when the line is connected and SendGuard allows it,
  also after a restart. `line.queued`, `line.unqueue()`, and the events
  `queuedSent` and `queuedFailed`.
- **`line.vote()` and `line.answerEvent()`**: the bot answers polls and events,
  other people's or its own.
- **The rest of the 7.3.0 engine**, through `line.socket` and not tested here:
  buttons and lists, sticker packs, posting group statuses, sharing group
  history.

### Fixed

- **A backlog of more than 100 messages** no longer waits 5 seconds between
  batches when reconnecting.
- **When a contact moves from a phone number to a LID**, their sessions move
  even if the line has no list of their devices. Before, without one, none did.
- A contact WhatsApp gives no LID for is reached by phone number instead of
  failing with "No sessions".
- Statuses that come encrypted with a session of their own can be read, and do
  not disturb the chat with that person.
- An upload to a server that stops answering tries the next one instead of
  hanging.

### Changed

- A status somebody posts to a group no longer arrives as `message`; it is in
  the raw `messages` event.
- One-time keys are refilled 812 at a time, as WhatsApp Web does, instead of 5:
  expect that many more small files in the session folder now and then.
- `line.socket.resolveUsername(name, { key })` takes an object, and returns
  `{ lid, username }`. `line.findUser()` is the same as before.
- Custom transports: `getMessage(key, { own })` is asked for `own` messages only
  when answering a retry.
- The package is 1.4 MB to download, from 1.1: WhatsApp's schema grew.

## 0.5.0 — 2026-12-22

Includes everything under 0.4.0, which was not published to npm on its own.

What people use WhatsApp for in 2026, in one line each, and testable without a
phone. Tested engine to engine and against vectors made with Baileys 7.3.0; not
yet with real phones.

- **New — polls**: `line.sendPoll()`. Votes arrive decrypted in `pollVote` with
  the running count, `line.poll()` has it at any time, and it survives restarts.
- **New — events**: `line.sendEvent()`, `eventAnswer` and `line.event()`.
- **New — scheduled messages**: `line.schedule()`, `unschedule()` and
  `scheduled()`. WhatsApp posts them, even with your process off. The ones other
  people schedule now reach `message` at their time; before, they arrived
  unreadable.
- **New — usernames**: `line.send('@name', …)` and `line.findUser()`.
- **New — `react()`, `edit()`, `delete()`, `pin()`, `unpin()`**, and the events
  `reaction`, `messageEdited` and `messageDeleted`.
- **New — managing groups**: `groups()`, `groupInfo()`, `addToGroup()`,
  `removeFromGroup()`, `makeAdmin()`, `removeAdmin()`, `renameGroup()`,
  `describeGroup()`, `joinGroup()`, `leaveGroup()`, and `groupMembers` to
  welcome whoever joins. SendGuard allows adding 50 people a day.
- **Changed — reactions, edits, deletions, pins and votes no longer arrive as
  `message`.** A bot that answered every message also answered a thumbs up or a
  deletion. If you read `msg.message.reactionMessage` there, use the new events;
  the raw `messages` event still has everything.
- **New in `@ikonra/wacable/testing`**: people vote, answer events, react, edit,
  delete, join and leave groups, and have usernames; `wa.postScheduled()`.

## 0.4.0 — not published on its own

- **New — try it with npx**: `npx @ikonra/wacable` links a phone (QR, or a code
  with `--phone`) and answers "ping". `npx @ikonra/wacable init <folder>`
  starts a bot project, tests included.
- **New — test bots without a phone**: `@ikonra/wacable/testing` is a fake
  WhatsApp that drives real lines: users who write, wait for replies or expect
  silence, files, groups, receipts, drops, bans, rejections and pairing.
- **Fixed — messages sent while the line was disconnected never reached
  `message`**: they were only in the raw `messages` event, so every drop or
  restart lost some. They now arrive on reconnecting with `offline: true`, once
  each. Older than 24 h (`offlineMaxAgeMs`) they are skipped and counted in an
  `OFFLINE_SKIPPED` warning. **If your bot is off for a while, expect it to
  answer what piled up.** Custom transports mark them with `msg.offline`.
- **New — middleware**: `manager.use((ctx, next) => …)` and
  `manager.use(matcher, fn)`. One message at a time per chat, in order; the
  journal entry is closed only if the chain finishes.
- **Fixed — a RegExp with the `g` flag**, used more than once in
  `waitForMessage()` or `ask()`, could miss a message that matched.
- **New — statuses**: `line.postStatus()`, `deleteStatus()`, `statuses()` and
  `viewStatus()`; `statusPosted` and `statusDeleted` events. The ones already
  up when the device is linked are listed too.
- **New — `line.createGroup()`** and `line.groupInviteLink()`. It says who
  WhatsApp did not add and why, which the engine used to drop.
- **New — SendGuard daily caps** for statuses (30) and new groups (5):
  `DAILY_LIMIT`.
- **Changed — contacts' statuses no longer arrive as `message`.** A bot that
  answered every message also answered statuses, and the answer went to
  `status@broadcast`. They are still in the raw `messages` event, and
  `line.reply(status.message)` now writes to the author in private.
- **New — `line.downloadMedia(msg)`**: the file of a message, decrypted. If
  WhatsApp no longer has it, the sender's phone is asked for it once.
- **New — `line.reply(msg, content)`**, and `line.send()` takes a plain text.
- **New — `line.send(…, { wait })`**: waits out SendGuard's temporary blocks
  (warm-up, rate, pacing) instead of throwing.
- **New — `renderQr()`**: the pairing QR in the terminal, with no extra package.
- **New — `line.socket`**: the engine's socket, for what `Line` does not cover.
- **Changed — a listener that rejects no longer ends the process**: it arrives
  as a `HANDLER_FAILED` warning. With nobody listening to `warn` it is still an
  uncaught error.
- **Fixed — downloads ignored the proxy**: history, app state and media were
  downloaded from the server's own IP even when the line had a proxy.
- **Fixed**: a media download cut half way hung forever; it now fails.
- **Smaller — 9.6 → 5.1 MB unpacked**: the ESM and CommonJS builds share one
  copy of the protobuf schema, and an analytics table nobody used is gone.
- **Docs**: shorter README, also in Spanish; everything else moved to
  `docs/GUIDE.md`; `docs/FROM-BAILEYS.md`. Claims about other clients that
  their recent versions made untrue are gone.
- **Faster — binary frame codec**: every frame the client sends or receives
  goes through it. Encoding writes into one growable buffer instead of an
  array of bytes, and both sides drop the closures they rebuilt for every
  node. A message to 6 devices encodes 6× faster, a prekey upload 5×, a
  256 KiB payload 30×; decoding is 2–4× faster. The bytes on the wire are
  unchanged.
- **Fixed — strings named like `Object.prototype` members**: an attribute or
  content of `constructor`, `__proto__`, `toString` and similar was taken for
  a dictionary token and sent as an empty string.

## 0.3.5 — 2026-12-20

- **Fixed — restrictions (463)**: the query that asks WhatsApp whether the
  account is restricted sat in a branch that could never run, and what the
  server announced was dropped. A 463 now triggers the query, and `SendGuard`
  follows the answer: the exact end of the restriction, or no restriction at
  all when the 463 was only a missing token. Without an answer it still
  assumes 1 h.
- **New — `restricted` event** on `Line` and `LineManager`:
  `{ active, until, reason }`. `LINE_RESTRICTED` errors now carry `retryInMs`.
  Transports may emit `restriction` (`RestrictionUpdate`).
- **New — send limits survive restarts**: each line keeps its `SendGuard`
  state in `send-guard.json` in its session folder. `persistSendGuard: false`
  turns it off. New `SendGuard.setRestriction()` and `has()`; `snapshot()`
  takes an optional line id.

## 0.3.1 — 2026-12-20

- **Fixed — `blocklist` event**: it now also fires for `line.block()` and
  `line.unblock()` made from this line, once the server confirms. Before, only
  changes the server notified about were reported.

## 0.3.0 — 2026-12-20

- **Fixed — the process could exit instead of reconnecting**: the reconnect
  timer was unref'd, so a program with nothing else running ended right after
  scanning the QR (the server closes with 515 once paired) or after any drop.
  A pending reconnect now keeps the process alive until `stop()`.

### Blocking and calls

- **New — blocking**: `line.block(chat)`, `line.unblock(chat)` and
  `line.blocklist()`; a `blocklist` event when the list changes here or on
  another device. Transports may implement the optional `updateBlock` /
  `fetchBlocklist`; without them the line throws `NOT_SUPPORTED`.
- **New — call events**: `line.on('call')` for offers and call state changes
  (`CallEvent`), `line.rejectCall(call)`, and the `rejectCalls` line option
  (`true` or a per-call function) that declines live offers automatically.
  `LineManager` forwards `call` and `blocklist`.
- **New — `voip.*`**: the building blocks of WhatsApp calls, ported from
  meowcaller (MIT) and checked against its vectors: E2E SRTP keys and payload
  cipher, WARP integrity tags, hop-by-hop SRTP, rollover counters, SRTCP,
  RTP headers and sequencer, RTCP reports, SSRC derivation, STUN allocate /
  ping, the `MediaPipeline`, and the signaling stanzas (offer, accept,
  preaccept, transport, relaylatency, heartbeat, terminate, mute, reject)
  with relay and voip-settings parsing.
- **New — voice calls (experimental)**: `line.call(chat)` returns a
  `VoiceCall` (`state`, `audio` and `ended` events, `sendAudio()`, `mute()`,
  `hangup()`); `line.on('incomingCall')` delivers incoming 1:1 audio calls to
  `answer()` or `reject()`. New `calls` line option (`codec`, `audioRates`,
  `ringTimeoutMs`). `LineManager` forwards `incomingCall`.
- **New — own relay transport**: `DtlsClient` (DTLS 1.2: ECDHE X25519 / P-256,
  AES-GCM, extended master secret, client certificate, cookie exchange,
  fragment reassembly, retransmission), `SctpAssociation` (handshake in both
  roles, fragmentation, SACK with gap blocks, partial reliability with
  FORWARD-TSN) and `RelayMediaChannel` on top. No new runtime dependencies.
- **New — MLow**: WhatsApp's voice codec in plain TypeScript, the default for
  calls (16 kHz, nothing to install). The decoder is ported from meowcaller
  (MIT) and matches its reference vectors; the encoder's bitstream is checked
  byte for byte against real frames, its analysis is wacable's own. Also
  exported as `voip.MlowEncoder` / `voip.MlowDecoder`. Plain Opus stays
  available through `voip.loadOpusCodec()` and an optional peer dependency
  (`opusscript` or `@discordjs/opus`).
- **New — call upkeep**: the media session answers the relay's STUN consent
  checks, sends SRTCP reports every 1.5 s with loss and jitter, and drops
  audio that arrives late. `call.stats()` counts all of it.
- Placing a call tells the callee's other devices to stop ringing once one
  answers or declines, survives one busy or keyless device, and announces the
  microphone state.
- Tested end to end in memory (two media sessions through a fake relay, the
  signaling against a fake connection) and, on Linux and macOS, the DTLS
  client against OpenSSL's `s_server`. Answering and
  placing a call have both worked live with real phones.

### Inbound journal

- **Fixed — overlapping deploys lost messages**: two processes sharing the
  journal folder wrote one file, and the compaction of one deleted the
  other's entries. Each process now owns `journal-<instance>.ndjson`; files
  of dead processes are adopted (atomic claim, merged, then removed) at boot
  or, while running, once they go `staleMs` (default 60 s) without being
  refreshed. `LineManager` replays adopted entries on open lines; a
  `journal.ndjson` from 0.2.0 is adopted the same way.
- **Fixed — endless replays**: entries left unfinished inside a running
  process were replayed on every reconnect without being counted. Every
  replay now counts towards `maxTries`; `noteTry()` returns `false` and drops
  the entry when it is exhausted.
- **Faster**: the file stays open (no open/close per message); only the
  `in` record is written synchronously, acknowledgements are batched to the
  next tick, and compaction writes the new file off the event loop.
- New: `close()` (used by `LineManager.stopAll()`), `flush()`,
  `compactInBackground()`, and the options `staleMs`, `durable` (fsync per
  message and after renames) and `onAdopt`.

### Binary codec

- **Fixed**: a numeric attribute (`attrs: { count: 5 }`) produced a corrupt
  frame: it was counted in the node header but never written. Numbers and
  bigints are now sent as decimal strings; other non-string values are left
  out consistently.
- **Fixed**: a 4-byte length with the top bit set was read as a negative
  number and moved the decoder backwards through the buffer. It is now end of
  stream. Nesting deeper than 256 levels is refused instead of exhausting the
  stack.
- Tests: hand-checked vectors, 14 pinned stanzas
  (`test/fixtures/wabinary-vectors.json`, the reference for the F3 rewrite),
  2 000 generated round trips and 20 000 mutated frames.

### Signal

- A corrupt session record is logged (`warn`) before a new session is
  negotiated, instead of being discarded silently. A failing read of the key
  store now propagates instead of looking like "no session", which would have
  overwritten a valid session.

### Project

- `SECURITY.md`: how to report a vulnerability privately, and what is in
  scope.

## 0.2.0 — 2026-12-16

- **Package name**: published on npm as `@ikonra/wacable` (npm rejects the
  unscoped `wacable` as too similar to `tapable`). Install with
  `npm install @ikonra/wacable` and import from `'@ikonra/wacable'`.

First release on npm.

### Audit fixes

- **Security — Noise server authentication**: the certificate chain was
  verified, but nothing tied it to the static key the server used in the
  handshake. Anyone in the network path could replay the (public) genuine
  chain next to a static key of their own and pass every check (MITM). The
  leaf certificate must now certify the server's static key and be issued by
  the intermediate. Covered by a replay test (`test/noise.test.ts`) and the
  live smoke test.
- **Fixed — false bans and false logouts**: an HTTP error on the WebSocket
  upgrade (e.g. a proxy or CDN answering 403 or 401) was read as WhatsApp's
  verdict: 403 marked the line `banned` for good, 401 started the logout
  verification and could wipe a valid session. Such closes are now
  `transient` (`CloseInfo.source` is `'websocket'`) and count as proxy
  failures when a proxy is in use.
- **Fixed**: `line.start()` after `line.stop()` did nothing; it now resumes
  the line. A banned line still never restarts.
- **Fixed — unbounded Signal sessions**: every ratchet turn added a receiving
  chain that was never removed (≈500 chains / 53 KB after 1 000 turns, and
  every decryption cloned the whole record). Now at most 5 receiving chains
  and 2 000 skipped keys per chain, the bounds libsignal uses (≈1.4 KB flat).
- **Fixed**: `chat.ask()` left one listener on the caller's `AbortSignal` per
  call (a leak with a process-wide shutdown signal); `timeout: Infinity` (or
  anything above 2³¹-1 ms) timed out immediately instead of never.
- Hardened: key file names can never leave the session folder (backslashes
  are escaped too, for Windows).
- Docs: the README now says precisely which code is wacable's and which is
  derived from Baileys (the engine, including group sender keys).

wacable becomes its own WhatsApp Web client. `npm install @ikonra/wacable` is all it
takes: no external protocol library to install first.

- **Bundled engine** (`src/engine`, derived from Baileys 7.0.1, MIT): the
  protocol implementation now ships inside wacable. Its third-party helpers were replaced by wacable's own modules:
  errors (`WacableError`), caches, mutex/queue, structured logger, and the
  HKDF / MD5 / app-state keys / LT-hash primitives (cross-checked byte for
  byte against the previous implementation).
- **Native transport** is the default: `new LineManager({ authRoot })` works
  out of the box. `createNativeTransport()` for custom setups.
- **`TraceBus`**: every protocol node in and out, per line, with derived spans
  (query round-trips per xmlns; message sent → server ack → delivered → read)
  and p50/p95/p99 latency snapshots. Zero cost when not attached.
- **TypeScript**: the whole library is strict TypeScript, published as ESM +
  CommonJS with type declarations.
- Live smoke test against the real servers (`npm run test:live`).
- Fixed: `src/auth` was excluded from git by the `auth/` ignore rule.
- Removed: the Baileys adapter (`wacable/baileys`) and the Baileys peer
  dependency.
- **Own Signal implementation** (`src/signal`, MIT): X25519 / XEdDSA, X3DH,
  Double Ratchet and the wire messages, replacing the GPL-3.0 `libsignal`
  package. Same session JSON and wire bytes: existing auth folders keep
  working without re-pairing (cross-tested in both directions against the
  previous library and against a Rust implementation). Exported as `signal`.
- Hardened: the signed pre-key signature of every bundle is verified; a
  failed decryption attempt never leaves a half-advanced ratchet behind; MACs
  compare in constant time; session state never reaches the console; a
  duplicate `msg` reports `Key used already or never filled` (no pointless
  retry request).
- Fixed: `Curve.verify` ignored the verification result and always returned
  true, so the server's Noise certificate chain was never checked. It is now.
- Removed: `installQuietLibsignal` (nothing prints session state anymore).
- **Automation API** (Playwright-style): `line.chat(jid)` → `Chat` with
  `send()` (returns a `SentMessage` with `waitForAck('server_ack' | 'delivered'
  | 'read' | 'played')`), `ask()`, `waitForMessage()`; `line.waitForMessage()`,
  `line.waitForState()`; `TimeoutError`, `AckError`, `textOf()`. Timeouts and
  `AbortSignal` everywhere; waiters clean up their listeners.
- Transport contract: new `receipt` event (delivered / read / played, per
  group member); `Line` and `LineManager` emit `ack` and `receipt`.
- **Trace exporters**: `toPrometheus()` and NDJSON recording
  (`recordNdjson()`, `readNdjson()`).
- Smaller package: source maps are no longer published (8.9 MB unpacked,
  down from 29 MB).
- Runtime dependencies: `ws` and `protobufjs` only (`@noble/curves`, MIT, is
  bundled).

## 0.1.0 — unreleased

First public version. Extracted from a production system running many
WhatsApp lines for months, rewritten as a standalone, transport-agnostic
library.

- `Line` / `LineManager`: lifecycle, close classification, verified logouts,
  conflict holds, temp-ban holds, staggered boot.
- Crash-safe file auth state compatible with `useMultiFileAuthState` folders.
- Tolerant keepalive, deaf-socket detection, offline-batch draining.
- Persistent WhatsApp Web version store.
- Coherent identity per phone (browser, country, language).
- Inbound write-ahead journal with replay.
- SendGuard and NaturalnessChecker for human-paced sending.
- Connection log with summaries.
- Per-line SOCKS5 / HTTP proxy agent.
- Transport adapter for an external protocol library (removed in 0.2.0).
