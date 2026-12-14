---
'kimaki': patch
---

The coordinator now reads a finished thread before it reports on it when the `<session-finished>` note alone does not explain what the thread was about. It runs `kimaki session read <id>`, and also reads the session that started the thread when relevant, so it does not tell the user something based on a guess.
