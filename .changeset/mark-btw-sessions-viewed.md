---
'kimaki': patch
---

Mark a session as read in OpenCode only when its latest prompt came from Kimaki: a Discord message, `kimaki send`, a routine or a sleep wake. You can now use Discord and OpenCode on the same session:

| Latest prompt of the run | OpenCode TUI tabs and app |
| --- | --- |
| Discord or Kimaki CLI | read, the answer is already in Discord |
| OpenCode TUI, app or another client | unread until you open it there |

This also covers `. btw` and `/btw` sessions, which stayed unread before even when their answer was already posted in Discord.
