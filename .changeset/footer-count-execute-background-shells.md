---
'kimaki': patch
---

Count background shells started inside an `execute` (Code Mode) script in the turn footer. When a `tools.shell` call in a script outlives its timeout, OpenCode moves the command to the background, but the footer did not show it. Now it does:

```
-# *main ⋅ 2s ⋅ claude-opus-5-5#high ⋅ 1 bg shell*
```

Kimaki reads OpenCode's `experimental.job.updated` event for this, because Code Mode calls inside a script get no tool events of their own.
