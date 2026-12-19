---
'kimaki': patch
---

The coordinator now knows every prompt of its channel's threads, also the ones it did not send.

Before, a thread you started yourself (`/new-session`, a `. new` or `. fork` message, a voice message routed to a new session) reached the coordinator only as a short "finished" note with its title. Prompts sent with `kimaki send` from another project's session, a terminal or a routine were skipped completely.

Now:

- The **first prompt** of a new thread or fork that the coordinator did not start reaches it at once as a silent `<session-started prompt="other">` note, with who started it and the prompt text.
- **Later prompts** in a worker thread reach it as a silent `<thread-prompt>` note, also when they come from `kimaki send` in another project or a routine. The note names the sending session.
- Only prompts the coordinator sent itself are skipped. Its own threads still get the `<session-started prompt="yours">` note.

The notes never wake the coordinator: it reads them with your next message.
