# Changelog

## 0.2.0 — in progress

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
- Temporary: 1:1 Signal sessions still use `libsignal` (GPL-3.0) until the own
  MIT implementation lands; no npm release until then.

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
