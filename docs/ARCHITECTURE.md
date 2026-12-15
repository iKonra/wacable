# Architecture

```
                ┌─────────────────────────── your app ───────────────────────────┐
                │  manager.on('message') · line.send() · dashboards · webhooks    │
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
│ ───────────────────────── Transport interface ───────────────────────────────── │
└───────────────────────────────────────┬────────────────────────────────────────┘
                                        │
             ┌──────────────────────────┴──────────────────────────┐
             │ wacable/baileys (adapter)     future: native transport │
             └─────────────────────────────────────────────────────┘
```

## Principles

1. **Pure logic first.** Close classification, backoff, version choice, send
   rules and naturalness checks are plain functions/classes with injectable
   clocks and timers, tested without sockets.
2. **One boundary.** Only `src/transport/baileys.js` imports Baileys. Line logic
   talks to the `Connection` interface.
3. **Instances, not singletons.** Journal, send guard, logs and stores are
   classes you configure and pass in; nothing writes to disk until you start it.
4. **Never lose a session silently.** Atomic writes, backups, explicit
   `credsSource`, verified logouts.
5. **Look like a person.** Stable identity, staggered boots, backoff with
   jitter, human-paced sending.

## Data on disk

| Path | Owner | Contents |
|---|---|---|
| `<authRoot>/<lineId>/creds.json(.bak)` | `useFileAuthState` | identity keys |
| `<authRoot>/<lineId>/<type>-<id>.json` | `useFileAuthState` | Signal keys |
| `<authRoot>/<lineId>/wacable.json` | `Line` | `linkedAt`, phone |
| `<authRoot>/.wa-version.json` | `VersionStore` | WhatsApp Web version |
| `<journal dir>/journal.ndjson` | `InboundJournal` | pending incoming messages |
| `<log dir>/YYYY-MM-DD.ndjson` | `ConnectionLog` | connection events |

All of it is sensitive. Never commit it.
