---
'kimaki': patch
---

Fix a reply to a `/btw` question sent right after the command reaching the main session. Kimaki now holds messages of the thread until the btw is ready, so a reply to the `/btw` echo always continues that btw and never interrupts the main session. A `. btw` message already worked this way.
