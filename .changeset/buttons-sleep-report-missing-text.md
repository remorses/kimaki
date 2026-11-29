---
'kimaki': patch
---

**`kimaki buttons` and `kimaki sleep` now tell the agent if its answer reached Discord.** Some models write their answer before the command, but the provider records it as hidden reasoning, so Discord shows only the buttons. The agent believed it had answered and skipped the "write it now if missing" step. Both results now say for sure whether the turn has shown any text, and ask for the full answer when it has not.
