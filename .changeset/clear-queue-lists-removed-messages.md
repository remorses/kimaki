---
'kimaki': patch
---

`/clear-queue` and `/abort` now list every queued message they removed. Before, the reply only gave a count, so a message queued earlier and still waiting could be removed with a newer one without notice.

```
-# Cleared 2 queued messages
-# » Also add the app icon to the headline
-# » Make the left mascot smaller
```

`kimaki session queue clear` and `kimaki session abort` return the removed texts in `cleared` (an array, before a number).
