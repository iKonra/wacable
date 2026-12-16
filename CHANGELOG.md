# Changelog

## Unreleased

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

wacable becomes its own WhatsApp Web client. `npm install wacable` is all it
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
