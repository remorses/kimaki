---
'kimaki': minor
'discord-digital-twin': minor
---

Show the queue status as reactions on the queued message instead of extra messages.

Before, every queued message got a `-# Queued at position 1...` reply, edited to `Queued` or `Removed from queue`. Now the bot reacts on your message instead:

| Reaction | Meaning |
| --- | --- |
| ⏳ | waits in the queue |
| 🗑️ | removed with `/clear-queue` or `/abort` |
| 🔒 | you edited a message that already ran, the edit was not applied |

Editing a queued message still replaces its queued text (it moves to the end of the queue), but now silently: no `Removed from queue` and no new `Queued` message, the ⏳ stays. Editing a message that already ran as a prompt or command gets 🔒, because the agent keeps the text as it was sent.

When a queued message starts, the ⏳ goes and Kimaki still replies `-# Queued message sent` to it, so it is clear where the answer starts.

Prompts queued from `kimaki send`, routines or the OpenCode TUI post their text once, and the reactions and the reply go to that message.

discord-digital-twin: messages returned by REST and `getMessages()` carry Discord's `reactions` field, `text()` shows them as `[reactions: ⏳, 👍 2]`, `waitForBotReaction()` waits for a bot reaction, and adding a reaction that exists or removing one that does not dispatches no gateway event, like Discord.
