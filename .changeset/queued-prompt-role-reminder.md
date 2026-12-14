---
'kimaki': patch
---

A queued message after a Kimaki update or a `KIMAKI.md` edit no longer starts an extra model turn. Before, the updated coordinator or worker instructions were queued as their own input, so the session answered them alone before your message. Now that turn gets the updated instructions directly, and the next normal message stores them in the session.
