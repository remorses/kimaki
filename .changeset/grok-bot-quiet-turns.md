---
'@kimaki/plugin-grok-bot': minor
---

Turns sent from OpenCode no longer notify you in the Grok Bot app. The bot is muted while the turn runs, so the app shows no notification and no dock badge for it. When the turn ends, its messages are marked read and the bot's notification settings are restored:

```
OpenCode turn ──▶ mute bot ──▶ prompt, reply ──▶ mark read ──▶ settings restored
```

Messages the bot sends after the turn, like a background result, still notify as usual. A bot you muted yourself stays muted. If OpenCode quits during a turn, the next turn to that bot restores its settings.
