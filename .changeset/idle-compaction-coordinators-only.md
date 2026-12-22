---
'kimaki': patch
'website': patch
---

Idle compaction now applies only to coordinators. Worker threads and other sessions no longer compact at 500k tokens before their prompt cache expires.

OpenCode 2.6 caps the context of Claude models at 432k tokens, so they compact on their own near 367k (OpenAI models with a ChatGPT login are capped at 272k or 500k input). Kimaki's 500k threshold could no longer be reached on those models. It also wrote a summary for worker threads that were often never resumed. Coordinators still compact from 100k tokens when their channel goes idle, after OpenCode's `warming` ends if it is on.

To keep the full 1M window for one Claude model, override its limit in your OpenCode config:

```json
{ "providers": { "anthropic": { "models": { "claude-opus-5-5": { "limit": { "context": 1000000 } } } } } }
```
