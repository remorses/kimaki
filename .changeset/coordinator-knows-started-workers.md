---
'kimaki': patch
---

Fix the coordinator starting the same worker thread twice when you send a message while it starts one.

A message in a coordinator channel interrupts the coordinator's running `kimaki send`, so the command output with the new thread was lost and the coordinator sent the task again. The coordinator now gets every thread it starts as a silent `<session-started>` note, also after an interrupt, and sends your new message to that thread as a follow-up.
