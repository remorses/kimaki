---
'kimaki': patch
---

`/agent` takes the agent as an inline `name` option with autocomplete, instead of opening a dropdown after the command. Picking an agent is now one step:

```
/agent name:plan
```

In a thread it still switches the session agent; in a project channel it still sets the agent for new sessions.
