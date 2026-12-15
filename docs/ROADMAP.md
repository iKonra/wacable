# Roadmap: moving off Baileys

wacable already isolates Baileys behind one adapter. Getting rid of it
completely means writing a native transport. This is the plan, in the order
that delivers value earliest and keeps every step shippable.

## Done (0.1)

- Line lifecycle, reconnect policy and health checks independent of Baileys.
- Own replacements for the Baileys helpers that are deprecated, removed or
  not production-grade: auth state, BufferJSON, in-memory store, version
  fetch, retry cache, keepalive, offline batches, ack tracking, proxy agents.
- Baileys only used for: Noise handshake, binary node codec, Signal
  encryption, message building and app-state sync.

## Next

1. **Typed public API** — `index.d.ts` (or migrate `src/` to TypeScript),
   published types for events.
2. **Pluggable storage** — `AuthStore` interface with file (current), SQLite
   and Redis implementations; same for journal and send-guard snapshots.
3. **Outbound queue** — persistent queue that honours `retryInMs` from
   `SendGuard` automatically.
4. **Metrics** — Prometheus-style counters from `ConnectionLog` and `SendGuard`.

## Native transport (no Baileys)

Each item can be developed and tested against the Baileys adapter as a
reference implementation:

1. **Binary node codec** — WhatsApp's XMPP-like binary format (tokens,
   JID encoding, packed nibbles/hex). Pure functions; fixture-tested against
   Baileys' encoder.
2. **Noise handshake** — `Noise_XX_25519_AESGCM_SHA256` over WebSocket with
   the client payload (protobuf). Requires only Node's `crypto` (X25519,
   AES-GCM, HKDF, SHA-256).
3. **Protobuf schema** — generate a minimal, tree-shaken subset of
   `WAProto` instead of shipping the full 10+ MB definition.
4. **Signal protocol** — the biggest piece. Options:
   (a) keep `libsignal` (GPL-3.0) as an optional peer;
   (b) use an MIT/Apache implementation (e.g. a WASM build of
   `libsignal-protocol`), keeping wacable fully MIT.
5. **Messaging** — send/receive text and media, receipts, retries,
   `getMessage` integration, LID/PN addressing.
6. **App-state sync** — contacts, chat archive/mute, LT hash verification.

The transport interface in `src/transport/transport.js` is the contract. A
native transport passes when the line tests and the Baileys smoke test pass
against it unchanged.
