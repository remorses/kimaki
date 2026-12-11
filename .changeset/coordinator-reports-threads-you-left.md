---
'kimaki': minor
---

**Leave a worker thread and the coordinator reports its answers to you.** Kimaki used to remember only that it added you to a thread with `kimaki send --user`, so the coordinator stayed quiet about its answers even after you left it. Now Kimaki asks Discord whether you are still in the thread when each run ends. If you left, the coordinator wakes up and tells you the answer in the channel, with the thread link. `kimaki send --wait` and `kimaki session wait` print the same reminder after the answer.

The coordinator can also take you out of a thread when you ask it to follow a thread only through the channel:

```bash
kimaki thread remove-user <thread_id> --user <user_id>
```
