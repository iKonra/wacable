# Security policy

## Supported versions

| Version | Supported |
| ------- | --------- |
| 0.7.x   | yes       |
| < 0.7   | no        |

0.5.0 and earlier have known vulnerabilities, listed in the
[changelog](CHANGELOG.md): upgrade.

Fixes land on the latest minor release. Upgrade before you report something
you found on an older version.

## Reporting a vulnerability

Report it privately through GitHub:
**[Report a vulnerability](https://github.com/iKonra/wacable/security/advisories/new)**
(the repository's Security tab, then *Report a vulnerability*).

Do not open a public issue, pull request or discussion for a security problem
before a fix is released.

A useful report includes:

- the affected version or commit,
- what an attacker controls (a network position, a WhatsApp contact, a file
  in the session folder, …) and what they gain,
- steps or a test that reproduces it, ideally as a failing `vitest` case.

You can expect an acknowledgement within 7 days and a status update at least
every 14 days until it is resolved. Once a fix is released, the advisory is
published with credit to you, unless you prefer to stay anonymous.

## Scope

In scope: anything in this repository that weakens what wacable promises.

- **Transport**: the Noise handshake and the server certificate check,
  frame handling, the binary node codec (`src/engine/WABinary`) on hostile
  input.
- **End-to-end encryption**: `src/signal` (X3DH, Double Ratchet, XEdDSA),
  group sender keys, identity handling.
- **Data at rest**: session credentials and keys (`src/auth`), the inbound
  journal, traces; path traversal or files written outside the session
  folder.
- **Denial of service** reachable from the network: a frame or message that
  crashes the process, hangs it or makes it allocate without bound.
- **Supply chain**: the published package, its build, its dependencies.

Out of scope:

- account restrictions or bans applied by WhatsApp;
- attacks that need code execution on the host, or write access to the
  session folder, beyond what is listed above;
- issues only in development dependencies that never reach the published
  package (report them upstream).

## Handling sensitive data

Session folders hold the private keys of a linked device: anyone who copies
one can read and send that line's messages. Keep them out of version control
and backups you do not trust. Journal bodies are stored in clear unless you
pass `encrypt` / `decrypt` to `InboundJournal`, and NDJSON traces contain phone
numbers, JIDs and names: treat both as personal data.
