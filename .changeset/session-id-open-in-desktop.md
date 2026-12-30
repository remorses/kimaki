---
'kimaki': minor
'website': minor
---

`/session-id` now shows an **Open in OpenCode** link next to the TUI attach command.

```
[Open in OpenCode](https://kimaki.dev/opencode/session/ses_xxx)
```

Discord only makes http(s) links clickable, so the link goes to a new kimaki.dev page that jumps to `opencode://session/<id>`. The OpenCode desktop, iOS and Android apps open that deep link. The page also shows a button, a download link and the `opencode --session` command for when the app is missing. It accepts only OpenCode session IDs (`ses_` plus 26 letters or digits), so it cannot redirect anywhere else.

The page closes its own tab once OpenCode is open. It stays open while the browser asks "Open OpenCode?" and when the app is missing.

The desktop app needs a December 2026 or newer build for session links.
