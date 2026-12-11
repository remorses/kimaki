// `kimaki send --variant` when the default agent has its own model: the variant applies to the
// model the session runs on (the agent's), not OpenCode's default model. Issue #270.

import fs from 'node:fs'
import { afterAll, beforeAll, expect, test } from 'vitest'

import type { BotHandle } from './main.ts'
import { send } from './prompt.ts'
import {
  seedProjectChannel,
  startOpencodeTestServer,
  startTestBot,
  startTwin,
  tempDataDir,
  waitForFooter,
  warmUp,
  type OpencodeTestServer,
  type TestTwin,
} from './test/harness.ts'

let server: OpencodeTestServer
let twin: TestTwin
let bot: BotHandle
let dataDir: string

beforeAll(async () => {
  dataDir = tempDataDir()
  ;[server, twin] = await Promise.all([
    startOpencodeTestServer({
      models: {
        'deterministic-thinker': { name: 'Thinker', variants: [{ id: 'low' }, { id: 'high' }] },
        'deterministic-v2': { name: 'deterministic-v2', variants: [{ id: 'fast' }, { id: 'deep' }] },
      },
      agents: { build: { mode: 'primary', model: 'deterministic-provider/deterministic-thinker' } },
    }),
    startTwin(),
  ])
  await seedProjectChannel({ dataDir, channelId: twin.channelId, guildId: twin.discord.guildId, directory: server.projectDirectory })
  await warmUp({ server })
  bot = await startTestBot({ dataDir, twin, server })
})

afterAll(async () => {
  await bot?.stop()
  await twin?.stop()
  await server?.stop()
  fs.rmSync(dataDir, { recursive: true, force: true })
})

test('--variant alone applies to the default agent model, not the default model', async () => {
  const { discord, channelId } = twin
  const started = await send(bot, { channelId, prompt: 'Agent model variant', variant: 'low' })
  if (started instanceof Error) throw started
  await waitForFooter({ discord, threadId: started.threadId })
  const info = await (await server.client()).session.get({ sessionID: bot.store.getState().roots[started.threadId]! })
  expect(info.model).toMatchInlineSnapshot(`
    {
      "id": "deterministic-thinker",
      "providerID": "deterministic-provider",
      "variant": "low",
    }
  `)
})

test('--model provider/model#variant starts a new session with that variant', async () => {
  const { discord, channelId } = twin
  const started = await send(bot, { channelId, prompt: 'Shorthand model', model: 'deterministic-provider/deterministic-v2#deep' })
  if (started instanceof Error) throw started
  await waitForFooter({ discord, threadId: started.threadId })
  const info = await (await server.client()).session.get({ sessionID: bot.store.getState().roots[started.threadId]! })
  expect(info.model).toMatchInlineSnapshot(`
    {
      "id": "deterministic-v2",
      "providerID": "deterministic-provider",
      "variant": "deep",
    }
  `)
})
