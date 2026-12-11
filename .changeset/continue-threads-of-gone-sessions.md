---
'kimaki': patch
---

**A thread whose OpenCode session no longer exists continues in a new session.** When OpenCode lost a session (its data folder was reset, for example a Docker or Fly container without a persistent volume, or the session was deleted), every message in that thread failed with `OpenCode read session directory failed: Session not found`. Now the next message starts a new session in the same thread and posts:

```
-# Session ses_... no longer exists in OpenCode. Continuing in a new session.
```

The new session gets the path of the old session's transcript (`<dataDir>/transcripts/<session id>.md`), so the agent can read the earlier messages when you refer to them.
