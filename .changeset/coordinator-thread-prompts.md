---
'kimaki': minor
---

The coordinator now knows every message you write directly in a worker thread. Each one reaches it at once as a silent `<thread-prompt>` note naming the thread and session, without making it reply, so steers that interrupt each other are no longer lost. Every finished or failed thread run now wakes the coordinator. Runs it did not start come with a short note and no answer, which keeps its context small; it reads the session when it needs the result, and continues the work after an error.
