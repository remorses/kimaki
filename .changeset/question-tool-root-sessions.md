---
'kimaki': minor
---

**Agents can ask questions with OpenCode's `question` tool again, but only in top-level sessions.** A thread's own session, a coordinator, a `. fork` thread, a btw or a resumed session can show questions as Discord dropdowns: single choice, multi-select, several questions in one form, and an "Other" answer typed in a modal. Subagents never get the tool, because nobody answers them in Discord. They report open questions to the session that started them.

```
thread session (root)      ──▶ question tool ──▶ Discord dropdowns ──▶ answer
  └─ subagent (child)      ──▶ no question tool
```

Kimaki no longer sets a `question` rule on its sessions, so your OpenCode permission config decides. OpenCode's `build` and `plan` agents allow it. To turn it off, deny it in your config or per session with `kimaki send --permission question:deny`:

```jsonc
// opencode.jsonc
{ "permissions": [{ "action": "question", "resource": "*", "effect": "deny" }] }
```

Before, every Kimaki session had the tool turned off and agents could only offer choices with `kimaki buttons`. Buttons are still the way to offer 1 to 3 next steps at the end of a turn. Sessions created by older Kimaki versions keep their old deny rule.
