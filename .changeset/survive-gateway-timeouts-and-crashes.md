---
'kimaki': patch
---

Keep the bot alive when the network drops or the bot crashes.

- **Network drops:** a Discord gateway connection that timed out during its handshake stopped the bot with `crash (uncaughtException): Opening handshake has timed out`. The bot now logs a warning and keeps reconnecting until the network is back.
- **Crashes:** the `kimaki` command now starts the bot again when it crashes, after 1 second. Repeated crashes wait longer, up to 60 seconds. Sessions keep running in OpenCode meanwhile. Before, only `kimaki restart` started the bot again. A first start that fails (wrong flag, no credentials) still exits.

After a crash the bot keeps writing to the same `~/.kimaki/kimaki.log`, so the reason for the crash stays there.
