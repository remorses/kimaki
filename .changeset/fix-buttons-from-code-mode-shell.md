---
'kimaki': patch
---

Fix `kimaki buttons` and `kimaki upload-request` run from Code Mode (`tools.shell` inside `execute`). They failed after 10 seconds with "No running shell call observed".

OpenCode now gives each call inside `execute` its own call ID. Kimaki waited for that ID to appear in the session events, but only the `execute` call shows there. Kimaki now matches the `execute` call of the same assistant message that has a shell running, so the buttons appear right after its line.
