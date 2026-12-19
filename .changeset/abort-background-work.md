---
'kimaki': patch
---

Fix `/abort` leaving detached work running. It now stops the thread's root, its subagents and side chats, cancels background jobs and shells, and drains completion notices before confirming the stop. A late background result no longer restarts work after the confirmation.

`kimaki session abort <btw-session-id>` applies the same cleanup to that side chat only. Other threads and unrelated sessions in the same folder are not stopped.

Require OpenCode 2.5.0 or later for reliable detached Code Mode cancellation. Update older stable OpenCode installations before starting Kimaki. If cleanup fails or exceeds 30 seconds, report an incomplete stop instead of claiming success.

Wait for OpenCode's plugin catalogs before reading commands and voice skills. Treat native interrupted shell results as cancellation rather than showing an error.
