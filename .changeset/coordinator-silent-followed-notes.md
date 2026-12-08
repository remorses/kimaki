---
'kimaki': patch
---

The coordinator no longer wakes up when a thread you follow finishes, or when a run it did not prompt ends (a message you wrote in a worker thread, another thread of the channel, a routine). These runs almost always got an `IDLE` reply, so each wake was a paid generation for nothing.

The `<session-finished>` note is now silent: it waits in the coordinator's inbox and reaches its history with your next message, so the coordinator still knows what happened. The tag shows `wake="true"` or `wake="false"`.

| run ends | before | now |
| --- | --- | --- |
| coordinator prompted it, you do not follow the thread | wakes | wakes |
| coordinator prompted it, you follow the thread | wakes | silent note with the answer |
| you or a routine prompted it | wakes | silent note |
| run failed with an error | wakes | wakes |
