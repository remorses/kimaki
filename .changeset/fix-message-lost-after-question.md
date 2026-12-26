---
'kimaki': patch
---

Fix a message that got no answer when you sent it while the agent waited for a question. Since OpenCode 2.6.5, dismissing a question also stops the run a moment later, which could drop the new message. Kimaki now stops the run first and then dismisses the question.
