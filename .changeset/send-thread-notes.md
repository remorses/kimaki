---
'kimaki': minor
'website': patch
---

`kimaki send --notify-only` now works with `--thread` and `--session`: it adds the prompt to that session as a note without starting a model run.

```bash
kimaki send --thread <thread-id> --prompt 'FYI: docs/plan.md moved to https://gist.github.com/...' --notify-only
```

The note shows in the thread as `» CLI note: ...` and waits in the session inbox. The session reads it at the start of its next run, or at its next step when it is running. Use it to tell old or idle sessions something without paying for a turn.

A note never makes the session answer it alone: it keeps the agent's pending buttons and upload requests, idle compaction waits while a note is pending, and a `. queue` prompt to an idle session with pending notes runs together with them.

`--model`, `--variant` and `--wait` are rejected with `--notify-only`, because no run starts. A note to a btw session is rejected too.
