---
'kimaki': patch
---

Sessions whose working directory was deleted (for example a worktree removed by another session or by hand) work again. Before, every message and slash command in that thread failed with `OpenCode integration.list failed: Location not found`. Now Kimaki moves the session back to the channel's project folder on the next message or command and posts `-# Working directory changed to ...` in the thread.
