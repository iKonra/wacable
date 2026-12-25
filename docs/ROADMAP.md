# Roadmap

wacable is its own WhatsApp Web client: the protocol engine ships inside the
package, and every phase below replaces another piece with code we own,
measure and test.

## Done

**F0 — TypeScript base (0.2.0)**
Strict TypeScript everywhere, ESM + CommonJS builds with declarations
(`tsup`), tests on `vitest`, CI on Node 20 / 22 / 24.

**F1 — Own engine (0.2.0)**
- The protocol engine lives in `src/engine` (started from Baileys 7.0.1, brought
  up to 7.3.0 in 0.7.0, MIT; see `NOTICE`).
- Its helper dependencies are gone, replaced by wacable modules:
  `WacableError` (errors), `Cache` (TTL/LRU caches), `Mutex` / `TaskQueue`,
  `createLogger`, and `crypto/primitives` (HKDF, MD5, app-state keys,
  LT-hash), each cross-checked byte for byte against the previous
  implementation (`test/crypto-primitives.test.ts`).
- `createNativeTransport()` is the default transport.
- `TraceBus`: zero-cost hook in the engine socket; spans for queries and for
  the message lifecycle; latency percentiles.
- Live smoke test (`npm run test:live`): a throwaway identity reaches the real
  servers and receives a QR.

**F2 — Own Signal implementation, MIT (0.2.0)**
- `src/signal`: X25519 and XEdDSA (`node:crypto`, plus `@noble/curves` for
  signing, bundled), X3DH, Double Ratchet, `WhisperMessage` /
  `PreKeyWhisperMessage` encoded by hand. Group sender keys too, since 0.8.0
  (`src/signal/group.ts`).
- **Data compatibility**: same `SessionRecord` JSON and wire bytes; existing
  sessions keep working without re-pairing.
- Cross-tests (`test/signal`): conversations in both directions against the
  previous library (dev-only), a session started by one and continued by the
  other, identical serialization, and XEdDSA against a Rust implementation.
- Hardening: signed pre-key signatures verified, copy-on-attempt decryption,
  constant-time MACs, the Noise certificate chain actually verified.

Runtime dependencies left: `ws` and `protobufjs`.

## F3 — Core rewrite, measured

Each module is rewritten in TypeScript and measured with `npm run bench`; it
lands only if it is equal or faster.

1. Binary node codec (`WABinary`).
2. Noise handshake and frame layer.
3. Socket / query layer, with the trace hook native.
4. Protobuf: generate a minimal `WAProto` subset at build time instead of
   shipping the full 4 MB schema.
5. Media helpers (`sharp`, `music-metadata`, …) stay optional peers.

Rust → WASM is an option only for hot paths a benchmark proves worth it.

## F4 — Why you would pick wacable

1. **Trace exporters** — done: `toPrometheus()` (text exposition),
   `recordNdjson()` / `readNdjson()`. Next: OpenTelemetry, per-line labels.
2. **WhatsApp simulator** — the first half is done: `@ikonra/wacable/testing`
   replaces the transport, so bots are tested in CI without a phone. Next, a
   local server speaking the real protocol, to cover the engine too:
   ```js
   const wa = await sim.start();
   const bot = await wa.line('5491100000000');
   await wa.user('5491100000001').send('hola');
   await expect(bot).toReply(/menú/);
   ```
3. **Record and replay**: record a real session from the trace and replay it
   in the simulator as a regression test.
4. **Playwright-style automation** — done: `line.chat(n).send()` returning a
   `SentMessage` with `waitForAck('read')`, `chat.ask()`, `waitForMessage()`,
   `waitForState()`, timeouts and `AbortSignal`; the transport now reports
   delivery / read / played receipts. Next: locators over messages and
   groups, test matchers (`expect(chat).toReceive(...)`).
5. **Inspector**: a local web UI on top of the trace bus (lines, queues,
   nodes, Signal session state).

## F5 — Release

- Version `0.2.0` on npm — done.
- A persistent outbound queue honouring `retryInMs` (`line.queue()`, 0.7.0) — done.
- Pluggable storage (`SessionStore`: folders, SQLite, or your own; 0.8.0) — done.

## Next

- Choosing an option of a business menu from the bot. It needs a sample of what
  a real phone sends.
- Channels, communities and the profile, with methods on `Line`.
