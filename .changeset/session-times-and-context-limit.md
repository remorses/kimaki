---
'kimaki': patch
---

Agents now see real times and how full a session is, so they can tell when a follow-up would hit a cold, expensive prompt cache.

- Every Kimaki user message carries the local time it was sent, instead of the time since the last reply:

  ```
  [sent at 2026-12-03T18:42+01:00]
  <discord-user name="tommy" ... />
  ```

- `<session-finished>` notes show the context size against the model's limit, and when the run ended, in the machine's timezone:

  ```
  <session-finished ... context="162k / 1M tokens" duration="2m 5s" ended="2026-12-03T18:42+01:00" ...>
  ```

- `kimaki session read` shows the last active time in the local timezone too.

The coordinator compares these times to skip workers that are idle for more than 10 minutes with over 400k tokens, or close to their context limit, and starts a new worker instead. The times live in the message and note text, never in the system prompt, so the prompt cache stays stable.
