# Markup in model text (human asked)

- User, 2026-12-29: "right now we include a lot of hidden stuff in the messages when using kimaki, like the word idle, some XML to reference [the] user message to make it reply on discord. and the XML used to create a callout. is there a way to hide this in the open code? ... if not possible ... use the GitHub standard callout ... or ... reply to a specific message as a HTML comment so that it will not show up in markdown ... also for the idle message". After the plan and screenshots of the TUI and desktop app: "ok, then proceed".
- OpenCode V2 (2.6.7) cannot hide part of an assistant text: text parts have no hidden/synthetic/metadata field, no plugin hook rewrites assistant text before it is stored, and clients cannot update parts. Rewriting the provider stream in `http.response` would be a hack, and Kimaki would lose the markers it reads from events. Tracking: https://github.com/anomalyco/opencode/issues/53019 (`experimental.text.complete`).
- So the markup changed to forms the other clients already render well:

  | Kimaki markup | Was | Now |
  | --- | --- | --- |
  | reply target | `<reply-to message-id="1490"/>` | `[//]: # (reply-to 1490)` on its own line, blank line before and after |
  | nothing to say | `IDLE` | `[//]: # (idle)` |
  | callout | `<callout accent="#f59e0b">` | GitHub alert `> [!WARNING]` |

- Why `[//]: # (...)`: a markdown link reference definition that nothing links to. The TUI (opentui), desktop/web (rune-markdown) and iOS render nothing for it, also while streaming in the TUI. HTML comments show raw in the TUI and mobile. Android and Discord show it raw; Kimaki strips it.
- Why GitHub alerts: the desktop app drops the text inside a `<callout>` block without blank lines (the usual shape), and the TUI shows the tags raw. An alert is a plain quote with a `[!WARNING]` marker in every OpenCode client.
- Alert colors: NOTE blue `#3b82f6`, TIP green `#22c55e` (TODOs, follow-ups; was yellow), IMPORTANT purple `#8b5cf6`, WARNING amber `#f59e0b`, CAUTION red `#ef4444`. Color only, no label in the Discord container.
- Lost: free accent colors, yellow TODO callouts. An idle answer leaves an empty row in OpenCode clients.
- The old forms stay parsed for good: the system prompt entry is frozen per session, so old sessions keep writing `<callout>`, and coordinator histories hold `<reply-to/>` and `IDLE` examples.
- Lives in: `kimaki/src/plugin/coordinator.ts` (`splitReplies`, `isIdle`, role text), `kimaki/src/markdown/render-markdown.ts` (`splitCallouts`, comment drop), `kimaki/src/system-prompt.ts` (`discord-callouts`).
