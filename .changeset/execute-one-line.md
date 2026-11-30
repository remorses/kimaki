---
'kimaki': patch
---

**A Code Mode `execute` call now shows as one line in Discord, like a shell command.** OpenCode 2 agents run many tools from one JavaScript script (`tools.read(...)`, `tools.shell(...)`), and Kimaki posted a line for every call inside it. Now only the `execute` line shows, with the `description` the agent writes for the script:

```
-# ┣ execute _Look up models and MCP resources_
```

The tool schema and the session instructions ask for that `description` (a short summary of what the script does), the same way they do for shell commands. A failure line shows only when the script throws; inner calls that the script catches no longer post `⨯` lines.
