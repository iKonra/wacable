# Changelog

## 0.2.0 — 2026-12-16

First release on npm.

wacable becomes its own WhatsApp Web client. `npm install wacable` is all it
takes: no external protocol library to install first.

- **Own engine** (`src/engine`): the protocol implementation now ships inside
  wacable. Its third-party helpers were replaced by wacable's own modules:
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
