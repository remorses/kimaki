---
'kimaki': minor
'discord-digital-twin': patch
'website': patch
---

The session footer shows the context size in tokens instead of a percent of the model's window. The number is rounded to the nearest 10k:

```
-# *fix-login ⋅ 2m 30s ⋅ 71% ⋅ claude-opus-4-6*        <- before
-# *fix-login ⋅ 2m 30s ⋅ 410k tok ⋅ claude-opus-4-6*   <- now
```

The footer no longer needs the model's context limit, so it also shows for models that OpenCode reports no limit for. The digital twin's `text()` now normalizes `410k tok` to `Nk tok` in footers instead of `71%` to `N%`.
