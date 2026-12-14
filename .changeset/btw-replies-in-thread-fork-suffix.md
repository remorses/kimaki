---
'kimaki': minor
'website': patch
---

**`. btw` now answers in the same thread, as a reply. The old new-thread behavior is `. fork`.**

End a message with `. btw` (or run `/btw`) and Kimaki forks the session to answer that one question. The answer is a Discord reply to your message, in the same thread (or coordinator channel). The main session keeps running, is never interrupted and never sees it. No new thread is created.

```
you:      why did you pick zod here? btw
kimaki:   ↳ reply to you: zod gives typed errors and ...      (the btw)
kimaki:   ... main session output continues ...
you:      ↳ reply to that answer: and valibot?
kimaki:   ↳ reply to you: valibot is smaller, but ...         (same btw)
you:      looks good, continue                                (main session)
```

- **Reply to continue.** Use Discord's reply on any btw message (your question or an answer) and the prompt goes to that btw session, not the main one. A message that replies to nothing still goes to the main session. The binding is stored in SQLite, so it survives a bot restart.
- **Compact output.** A btw posts only its answer text as replies: no banner, no tool lines, no footer. A failure shows `✗ btw failed: ...`. Questions and permission requests of a btw show with the label `btw`.
- **`/abort`** stops the main run and every running btw of the thread.
- **CLI:** `kimaki send --thread <id> --prompt 'why? btw' --wait 60` prints the btw answer. `kimaki send --session <btw session ID>` continues a btw.

**`. fork`** is what `. btw` used to do: fork the whole context into a new `fork:` thread with your prompt, while the source keeps running. Voice messages can pick either route ("by the way" or "fork this").

```
add a logout test. fork      ──▶  new thread "fork: add a logout test"
```

`btw:` threads are no longer created. Use `. fork` where you used `. btw` before to get a thread.
