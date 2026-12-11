---
'kimaki': minor
'website': patch
---

**Pick the thinking level of a session with `kimaki send --variant`.** Use it alone to keep the model the session would use anyway, or with `--model`. OpenCode's `provider/model#variant` shorthand works too:

```bash
# the channel's model, with the high thinking level
kimaki send --channel <channel-id> --prompt 'Review this migration' --variant high

# another model and its thinking level (same as --model openai/gpt-5.4 --variant xhigh)
kimaki send --channel <channel-id> --prompt 'Review this migration' --model 'openai/gpt-5.4#xhigh'

# a follow-up: the session keeps the new thinking level for its later turns
kimaki send --thread <thread-id> --prompt 'Try again, think harder' --variant max
```

- Works for new sessions, follow-ups with `--thread` or `--session`, `. btw` forks (only the fork changes) and routines with `--send-at`. `kimaki routine edit <id> --variant <name>` changes it later, and `kimaki routine list` shows it.
- With `--agent`, the variant applies to the model that agent brings.
- An unknown variant fails before the prompt is sent, with the list of the model's variants: `` `openai/gpt-5.4` has no thinking level `max`. Available: `low`, `medium`, `high`, `xhigh` ``.
- `kimaki channel model provider/model#variant` also accepts the shorthand.

Fixes #270
