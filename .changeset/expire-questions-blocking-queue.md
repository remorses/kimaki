---
'kimaki': minor
'website': patch
---

Expire a question that blocks a queued message.

The agent's `question` tool stops the run until someone answers, so a message queued with `/queue` or `. queue` never ran while a question waited. Now a question expires once it has waited 10 minutes with a message queued behind it:

```
**Color**
Which color do you prefer?
✗ _expired after 10 minutes: a queued message runs instead_
↳ -# Queued message sent
working on the queued message
```

The queued message runs right away, in the same run, and the agent reads that the question expired, so it continues without the answer instead of waiting. A question with nothing queued still waits for your answer.

While the question waits with a message queued behind it, Kimaki keeps the prompt cache warm with keep-alive requests, so the queued message reads a warm cache.
