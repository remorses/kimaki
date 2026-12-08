---
'kimaki': minor
---

Every coordinator answer is now a Discord reply to the message it answers. In a coordinator channel the answers of many requests interleave: a worker report can arrive after you sent other messages, so it was hard to tell which request it answered.

The model starts each answer with a tag on its own line that names the message, then a blank line:

```
<reply-to message-id="1490"/>

Fixed in #fix-flaky-login: the test now waits for the session cookie.
```

Kimaki hides the tag and posts the text as a reply to message `1490`. One text can answer several requests: each tag at the start of a line begins a new reply.

```
<reply-to message-id="1510"/>

zod is on 4.2, the build passes.

<reply-to message-id="1511"/>

The README typo is fixed.
```

- The coordinator instructions now ask for a tag on every answer and short replies about one request each, with several examples.
- Every text without a tag replies to the message that started the turn, not only the first one: text written after a tool call is a reply too. A report after a wake has no such message.
- A tag inside a code block, or after other text on its line, stays as written.
- A long answer split into several Discord messages replies only with its first message.
- A tag with an ID that is not a Discord message ID (a `kimaki send` prompt) is removed, and the default reply applies.
- A reply with only `IDLE` or nothing after the tag posts nothing.

Running coordinators learn the tag at their next prompt. Every Kimaki session hides the tag, but only the coordinator is told about it: a thread holds one conversation, so its answers always belong to the latest prompt.
