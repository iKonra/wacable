# Architecture

```
                ┌─────────────────────────── your app ───────────────────────────┐
                │  manager.on('message') · line.send() · trace.snapshot()          │
                └───────────────────────────────┬────────────────────────────────┘
                                                │
┌──────────────────────────────── wacable ──────▼────────────────────────────────┐
│ LineManager ── Line (state machine)                                             │
│                 │  close/       backoff/     keepalive   ack-watch   offline-   │
│                 │  classify     conflicts                            drain      │
│                 │                                                               │
│                 ├─ useFileAuthState   VersionStore   identityForPhone           │
│                 ├─ InboundJournal     SendGuard      NaturalnessChecker         │
│                 └─ MessageStore       TtlCache       ConnectionLog   proxy      │
│                                                                                 │
│ ───────────────────────── Transport interface ─────────────────── TraceBus ──── │
│                                                                      ▲          │
│ createNativeTransport ──► src/engine (own protocol engine) ── trace ─┘          │
│                             Socket · Noise · WABinary · Signal · App state      │
│                             uses: util/errors · util/cache · util/mutex ·       │
│                                   util/logger · crypto/primitives               │
└─────────────────────────────────────────────────────────────────────────────────┘
```

## Principles

1. **Pure logic first.** Close classification, backoff, version choice, send
   rules and naturalness checks are plain functions/classes with injectable
   clocks and timers, tested without sockets.
2. **One boundary.** Line logic talks to the `Transport` interface
   (`src/transport/transport.ts`), never to the engine directly. Tests drive
   it with an in-memory transport.
3. **Own everything we ship.** The engine depends only on wacable modules,
   `ws` and `protobufjs`. Every replaced piece is cross-tested against what it
   replaced.
4. **Measure, then optimise.** The trace hook sees every node; rewrites land
   with benchmarks.
5. **Instances, not singletons.** Journal, send guard, logs, stores and trace
   buses are classes you configure and pass in; nothing writes to disk until
   you start it.
6. **Never lose a session silently.** Atomic writes, backups, explicit
   `credsSource`, verified logouts.
7. **Look like a person.** Stable identity, staggered boots, backoff with
   jitter, human-paced sending.

## Source layout

| Path | Contents |
|---|---|
| `src/line` | `Line`, `LineManager`, middleware, statuses, polls and events, the outbox |
| `src/core` | close classification, backoff, keepalive, ack watch, offline drain, version, TTL cache |
| `src/auth` | crash-safe file auth state, `SessionStore` and SQLite, `BufferJSON` |
| `src/send` | `SendGuard`, `NaturalnessChecker` |
| `src/journal` | `InboundJournal` |
| `src/telemetry` | `ConnectionLog` |
| `src/trace` | `TraceBus` |
| `src/transport` | the `Transport` contract and the native transport |
| `src/engine` | the protocol engine (JavaScript + declarations, being rewritten in TypeScript) |
| `src/signal` | Signal protocol: curve (X25519/XEdDSA), X3DH, Double Ratchet, session records, group sender keys |
| `src/crypto` | protocol crypto primitives |
| `src/util` | errors, cache, mutex/queue, logger |

## Data on disk

| Path | Owner | Contents |
|---|---|---|
| `<authRoot>/<lineId>/creds.json(.bak)` | `useFileAuthState` | identity keys |
| `<authRoot>/<lineId>/<type>-<id>.json` | `useFileAuthState` | Signal keys |
| `<authRoot>/<lineId>/wacable.json` | `Line` | `linkedAt`, phone |
| `<authRoot>/<lineId>/send-guard.json` | `SendGuard` | daily caps, unanswered counters, restriction |
| `<authRoot>/<lineId>/interactions.json` | `Line` | polls, events, scheduled messages and their secrets |
| `<authRoot>/<lineId>/disappearing.json` | `Line` | how long messages last in each private chat |
| `<authRoot>/<lineId>/outbox/<time>-<id>.json` | `Line` | messages waiting in `queue()`, one file each |
| `<authRoot>/.wa-version.json` | `VersionStore` | WhatsApp Web version |
| `<journal dir>/journal-<instance>.ndjson` | `InboundJournal` | pending incoming messages, one file per process |
| `<log dir>/YYYY-MM-DD.ndjson` | `ConnectionLog` | connection events |

With a `SessionStore`, what is under `<lineId>/` goes there, under the same names.

All of it is sensitive. Never commit it.
