# Changelog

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
- Baileys 7.0.1 transport adapter.
