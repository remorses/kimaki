---
'kimaki': patch
---

Require `zod` 4.6.6 or newer and resolve `ws` 8.23 in the lockfile, the first releases patched for two high-severity memory exhaustion advisories:

- `zod` before 4.6.6 ([GHSA-mrhx-c7xc-m3w5](https://github.com/advisories/GHSA-mrhx-c7xc-m3w5)) can run out of memory when it validates a very large array.
- `ws` before 8.23.0 ([GHSA-37g9-w4hg-h9qr](https://github.com/advisories/GHSA-37g9-w4hg-h9qr)) can run out of memory when a malicious peer floods it with pings and stops reading.

Kimaki only parses local input with Zod, and its WebSocket peers are Discord, the gateway proxy and the local OpenCode service, so no Discord user could trigger either issue. Kimaki publishes no lockfile, so a fresh install already resolved the patched releases. The new `zod` range stops an older install from keeping 4.6.5 when it updates Kimaki; to refresh `ws` in an existing install, reinstall Kimaki.

Fixes #271
