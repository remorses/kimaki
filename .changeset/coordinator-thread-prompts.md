---
'kimaki': minor
---

The coordinator now knows every message you write directly in a worker thread. Each one reaches it at once as a silent `<thread-prompt>` note naming the thread and session, without making it reply, so steers that interrupt each other are no longer lost. Silent notes for runs the coordinator did not start are now one line with no answer, which keeps its context small; it reads the session when it needs the result. A worker run that stops with an error now wakes the coordinator, so it can continue the work.
