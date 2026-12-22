---
'kimaki': patch
---

After a bot restart, the first OpenCode events of running threads are no longer dropped with `dropping N events of thread ... (no project channel)`. Kimaki now waits for Discord to be ready before it looks up the thread's channel, so pending questions, permissions and the queue show again in those threads.
