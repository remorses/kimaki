---
'kimaki': patch
---

The coordinator no longer repeats the answer of a thread you follow.

When the coordinator starts a worker with `kimaki send --user` (or sends a follow-up to a thread you started), you see that thread in your sidebar and read its answer there. The coordinator still gets the answer to check it and plan the next step, marked with a `<shown-to-user>` block that tells it you already read it there. It now stays quiet in the channel, or posts one short line with the thread link when it adds something new. `kimaki send --wait` and `kimaki session wait` print the same block after the answer of a thread you follow.
