---
'@kimaki/plugin-grok-bot': minor
---

Expose the Grok Bot client at `@kimaki/plugin-grok-bot/sdk`. Use `computerState()` to check the shared computer without waking it and `wakeComputer()` to request a wake without sending a chat message.

```ts
import { GrokBotClient } from '@kimaki/plugin-grok-bot/sdk'

const client = new GrokBotClient({ accessToken })
const signal = AbortSignal.timeout(30_000)
const state = await client.computerState({ signal })
if (state instanceof Error) throw state
if (state === 'hibernated') {
  const result = await client.wakeComputer({ signal })
  if (result instanceof Error) throw result
  console.log(result)
}
```

Both calls return `absent`, `hibernated`, `starting`, `running`, or an error. A wake is a single request. If the result is `starting`, check the state again before starting work.
