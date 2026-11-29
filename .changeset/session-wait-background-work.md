---
'kimaki': patch
---

Keep `kimaki session wait` waiting while a session or its descendants have running background shells, even after the model turn ends. `session list --active` also includes these sessions and their parents. Shell ownership comes from OpenCode, so unrelated work in the same folder does not block a wait.
