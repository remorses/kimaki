---
'kimaki': patch
'discord-digital-twin': minor
---

Replace a project channel that was deleted in Discord instead of failing with `Discord fetch channel ... failed`.

When a command resolves a project channel and Discord says the channel no longer exists, Kimaki creates a new channel for the same folder in this machine's `Kimaki <machine>` category and continues there. The channel's model, agent, verbosity, coordinator, worktree and mention settings and its routines move to the new channel.

This applies to every path that finds a channel from a folder or a stored project:

- `kimaki session resume <id>`
- `kimaki send --project <dir>` and `kimaki send --channel <id>`, including scheduled routine runs
- `kimaki worktree ...` and `kimaki channel ...` without `--channel`

discord-digital-twin: add `simulateChannelDelete({ channelId })`, a channel deleted in the Discord UI (`CHANNEL_DELETE`, then 404 Unknown Channel).

Fixes #268
