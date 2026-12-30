---
'kimaki': minor
---

Kimaki markup now looks clean in other OpenCode clients (TUI, desktop, web, iOS). The same session text is shown there, and the old XML-like tags showed as raw text, or in the desktop app hid the callout text completely.

| Markup | Before | Now |
| --- | --- | --- |
| callout | `<callout accent="#f59e0b">…</callout>` | GitHub alert `> [!WARNING]` |
| coordinator reply target | `<reply-to message-id="1490"/>` | `[//]: # (reply-to 1490)` |
| coordinator has nothing to say | `IDLE` | `[//]: # (idle)` |

```md
[//]: # (reply-to 1490)

Fixed the login test.

> [!WARNING]
> `pnpm test` still fails in `auth.e2e.test.ts`.
```

- **Callouts** are GitHub alerts. Discord still shows an accented container: `[!NOTE]` blue, `[!TIP]` green, `[!IMPORTANT]` purple, `[!WARNING]` amber, `[!CAUTION]` red. OpenCode clients and GitHub show a quote. Tables and code blocks work inside, with `>` on every line.
- **`[//]: # (...)`** is a markdown comment: OpenCode clients render nothing for it, and Kimaki removes it before posting to Discord.
- The old forms still work, so existing sessions keep rendering correctly.
- Replaying a coordinator session (`/resume`, `/fork`) no longer posts its `IDLE` answers.
