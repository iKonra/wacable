# Roadmap

wacable is its own WhatsApp Web client: the protocol engine ships inside the
package, and every phase below replaces another piece with code we own,
measure and test.

## Done

**F0 — TypeScript base (0.2.0)**
Strict TypeScript everywhere, ESM + CommonJS builds with declarations
(`tsup`), tests on `vitest`, CI on Node 20 / 22 / 24.

**F1 — Own engine (0.2.0)**
- The protocol engine lives in `src/engine` (started from Baileys 7.0.1, MIT;
  see `NOTICE`).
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

Runtime dependencies left: `ws`, `protobufjs`, and `libsignal` (temporary).

## F2 — Own Signal implementation (MIT)

Replace `libsignal` (GPL-3.0). Blocks the first npm release.

- X3DH, Double Ratchet, `PreKeyWhisperMessage` / `WhisperMessage`, sender keys
  for groups, on `node:crypto` + `@noble/curves` (X25519, XEdDSA).
- **Data compatibility**: same `SessionRecord` JSON and key format, so
  existing sessions keep working without re-pairing.
- Cross-tests against `libsignal` as a dev-only dependency.
- Wire into `src/engine/Signal/libsignal.js` and `src/engine/Utils/crypto.js`;
  delete `installQuietLibsignal`.

## F3 — Core rewrite, measured

Each module is rewritten in TypeScript with a benchmark against the absorbed
version in `bench/`; it lands only if it is equal or faster.

1. Binary node codec (`WABinary`).
2. Noise handshake and frame layer.
3. Socket / query layer, with the trace hook native.
4. Protobuf: generate a minimal `WAProto` subset at build time instead of
   shipping the full 4 MB schema.
5. Media helpers (`sharp`, `music-metadata`, …) stay optional peers.

Rust → WASM is an option only for hot paths a benchmark proves worth it.

## F4 — Why you would pick wacable

1. **`wacable/trace`** (started in F1): exporters for NDJSON, OpenTelemetry
   and Prometheus; per-line dashboards.
2. **`wacable/sim` — WhatsApp simulator**: a local server speaking the same
   protocol, so bots are tested in CI without a phone:
   ```js
   const wa = await sim.start();
   const bot = await wa.line('5491100000000');
   await wa.user('5491100000001').send('hola');
   await expect(bot).toReply(/menú/);
   ```
3. **Record and replay**: record a real session from the trace and replay it
   in the simulator as a regression test.
4. **Playwright-style automation**: `line.chat(n).send()`,
   `chat.waitForMessage(pred, { timeout })`, `msg.waitForAck('read')`,
   locators over messages and groups.
5. **Inspector**: a local web UI on top of the trace bus (lines, queues,
   nodes, Signal session state).

## F5 — Release

- Version `0.2.0` on npm once F2 lands.
- Pluggable storage (`AuthStore` for file / SQLite / Redis), a persistent
  outbound queue honouring `retryInMs`.
