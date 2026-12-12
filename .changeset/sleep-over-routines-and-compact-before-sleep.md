---
'kimaki': patch
---

Agents now use `kimaki sleep` or a background watch command instead of a routine when they only need to check something later in the same session, like a reply or a specific email. Routines stay for recurring work.

Before a sleep longer than 45 minutes with a large context (over about 100k tokens), agents run `kimaki session compact` first, then `kimaki sleep`. Sleeps up to 45 minutes keep the prompt cache warm. Longer ones let it expire, so without compaction the wake would write the whole context to the cache again.

```bash
kimaki session compact
kimaki sleep --until '2026-12-12T09:00:00Z' --reason 'check for the reply'
```
