---
'kimaki': patch
---

Fix missing `/<agent>-agent`, `/<cmd>-cmd` and `/<skill>-skill` commands, and the endless "Discord rate limited command creates" warnings.

OpenCode unloads the global config location after 60 idle minutes. The next catalog read could come back empty, and Kimaki then deleted every catalog shortcut from Discord. Creating them again used up Discord's limit of 200 command creates per day per guild, so the shortcuts never came back:

```
every ~61 min: location unloaded ──▶ empty catalog ──▶ delete all shortcuts
every 10 min:  full catalog ──▶ 1 create allowed ──▶ 429 ──▶ wait
```

Kimaki now skips a catalog with no primary agent (a loaded location always has one) and waits for the next catalog event. Missing commands come back as Discord's daily budget refills. The rate limit warning now also shows the limit scope, retry-after and sublimit.
