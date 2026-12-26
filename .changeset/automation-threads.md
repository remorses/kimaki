---
'kimaki': minor
'website': patch
---

Show runs of OpenCode automations in Discord. An automation starts an agent on an MCP event (for example a new Strada error) or on a timer. Ask for one in any session:

```
Watch new Strada errors of my-app. For each one, find the root cause and mention me when it needs a fix.
```

Every run that starts a subagent now opens its own thread in the channel, and shows what triggered it. Before, only its tool lines showed in the thread of the session that made the automation, and its answer never showed.

```
-# ◼︎ automation *Strada errors* triggered by strada/issue.alert
-# ┣ **New issue: TypeError in checkout**
-# ┣ project: my-app ⋅ reason: first_seen ⋅ exception type: TypeError
-# ┣ count: 3
-# ┗ prompt: Find the root cause...
```

- Reply in the thread to continue the run. `/abort` in it stops only that run, and `/abort` in the thread that made the automation leaves its runs alone.
- You are not added to every thread: the agent mentions you when something matters. When a run waits for a permission or a question, Kimaki adds you.
- An automation without a subagent target runs in its session, which now shows the same trigger lines before the answer.
- Runs that started while Kimaki was stopped get their threads on the next start (last 24 hours, 5 newest per automation).
- Kimaki pauses an automation that starts more than 10 runs in 10 minutes and tells you.
- In a coordinator channel a failed run wakes the coordinator, a successful one does not.

Automations made in a session outside Kimaki get no thread. Docs: https://kimaki.dev/docs/features/automations
