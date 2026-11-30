---
'kimaki': patch
---

**`kimaki buttons` and `kimaki upload-request` now work from Code Mode.** An agent that runs shell commands through `execute` (`tools.shell({ command })` inside its JavaScript) got `No running shell call observed. Run this command from the session shell.` after a 10 second wait. Shell calls inside `execute` share the `execute` tool call ID, and Kimaki only accepted a direct `shell` tool call. Kimaki now also accepts an `execute` call while one of its inner shell calls runs, and still posts the buttons after that shell's tool line.
