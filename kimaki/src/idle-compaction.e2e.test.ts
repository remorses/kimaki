// Idle compaction of a coordinator (plugin/coordinator.ts) with OpenCode's own
// `warming` on: it is compacted only when that warming ends, and only after its run ends.

import fs from 'node:fs'
import path from 'node:path'
import type { DeterministicMatcher } from 'opencode-deterministic-provider'
import { afterAll, beforeAll, expect, test } from 'vitest'

import type { BotHandle } from './main.ts'
import {
  TEST_MODEL,
  TEST_USER_ID,
  seedProjectChannel,
  startOpencodeTestServer,
  startTestBot,
  startTwin,
  tempDataDir,
  textParts,
  waitFor,
  waitForFooter,
  warmUp,
  type OpencodeTestServer,
  type TestTwin,
} from './test/harness.ts'

let server: OpencodeTestServer
let twin: TestTwin
let bot: BotHandle
const dataDir = tempDataDir()

function reply({ marker, tokens, delayMs = 0 }: { marker: string; tokens: number; delayMs?: number }): DeterministicMatcher {
  const usage = { inputTokens: tokens, outputTokens: 1, totalTokens: tokens + 1 }
  return {
    id: marker,
    priority: 100,
    when: { latestUserTextIncludes: marker },
    then: {
      parts: [{ type: 'text-start', id: 't' }, { type: 'text-delta', id: 't', delta: 'Done.' }, { type: 'text-end', id: 't' }, { type: 'finish', finishReason: 'stop', usage }],
      partDelaysMs: [0, delayMs, 0, 0],
    },
  }
}

beforeAll(async () => {
  ;[server, twin] = await Promise.all([
    startOpencodeTestServer({
      plugins: [path.resolve('src/test/generate-log-plugin')],
      // 600k is 30% of this window, far below OpenCode's automatic compaction.
      models: { [TEST_MODEL]: { name: TEST_MODEL, limit: { context: 2_000_000, output: 32_000 } } },
      warming: { interval: '500 millis', duration: '2 seconds' },
      matchers: [
        // OpenCode rejects a summary without the template headings.
        { id: 'compaction-summary', priority: 900, when: { latestUserTextIncludes: 'You MUST use this format for your response' }, then: { parts: textParts('## Objective\n- Keep working') } },
        reply({ marker: 'big-marker', tokens: 600_000 }),
        // Answers after the warming ends (2s): the checks before see a running session.
        reply({ marker: 'slow-marker', tokens: 600_000, delayMs: 2_500 }),
      ],
    }),
    startTwin(),
  ])
  await seedProjectChannel({ dataDir, channelId: twin.channelId, guildId: twin.discord.guildId, directory: server.projectDirectory })
  await warmUp({ server })
  bot = await startTestBot({ dataDir, twin, server, coordinator: true, warmupTimers: { intervalMs: 400, maxMs: 60_000 } })
}, 60_000)

afterAll(async () => {
  await bot?.stop()
  await twin?.stop()
  await server?.stop()
  fs.rmSync(dataDir, { recursive: true, force: true })
})

// Keep-alive requests of a session, from the test plugin.
function keepAlives(sessionId: string): number {
  const file = path.join(server.root, 'generate.log')
  if (!fs.existsSync(file)) return 0
  return fs.readFileSync(file, 'utf8').split('\n').filter((line) => line === sessionId).length
}

async function compactions(sessionId: string): Promise<number> {
  const client = await server.client()
  const messages = await client.message.list({ sessionID: sessionId, order: 'desc', limit: 20 })
  return messages.data.filter((message) => message.type === 'compaction').length
}

// A user message in the coordinator channel; `turn` counts the footers so far.
async function coordinatorTurn({ content, turn }: { content: string; turn: number }) {
  const { discord, channelId } = twin
  await discord.channel(channelId).user(TEST_USER_ID).sendMessage({ content })
  await waitForFooter({ discord, threadId: channelId, count: turn })
  return bot.store.getState().roots[channelId]!
}

test('an idle coordinator is compacted when OpenCode warming ends', async () => {
  const sessionId = await coordinatorTurn({ content: 'Hello big-marker', turn: 1 })
  await waitFor({ label: 'compaction of the coordinator', check: async () => (await compactions(sessionId)) === 1 || null })
  // OpenCode warmed it every 0.5s for 2s: Kimaki waited instead of compacting after 0.4s.
  const warmedBefore = keepAlives(sessionId)

  expect(await twin.discord.channel(twin.channelId).text()).toMatchInlineSnapshot(`
    "--- from: user (tommy)
    Hello big-marker
    --- from: assistant (TestBot)
    -# *using deterministic-provider/deterministic-v2 ⋅ build*
    -# Coordinator mode is on: this channel is one session that starts and manages project threads for you. Use /new-session for a thread without it. Turn it off with /toggle-coordinator or start kimaki with \`--coordinator false\`.
    Done.
    -# *main ⋅ Ns ⋅ Nk tok ⋅ deterministic-v2*"
  `)
  expect(warmedBefore).toBeGreaterThanOrEqual(2)
})

test('a coordinator whose last answer outlasts the checks is compacted once it ends', async () => {
  const sessionId = await coordinatorTurn({ content: 'Hello slow-marker', turn: 2 })
  await waitFor({ label: 'compaction after the slow answer', check: async () => (await compactions(sessionId)) === 2 || null })

  expect(await twin.discord.channel(twin.channelId).text()).toMatchInlineSnapshot(`
    "--- from: user (tommy)
    Hello big-marker
    --- from: assistant (TestBot)
    -# *using deterministic-provider/deterministic-v2 ⋅ build*
    -# Coordinator mode is on: this channel is one session that starts and manages project threads for you. Use /new-session for a thread without it. Turn it off with /toggle-coordinator or start kimaki with \`--coordinator false\`.
    Done.
    -# *main ⋅ Ns ⋅ Nk tok ⋅ deterministic-v2*
    --- from: user (tommy)
    Hello slow-marker
    --- from: assistant (TestBot)
    Done.
    -# *main ⋅ Ns ⋅ Nk tok ⋅ deterministic-v2*"
  `)
})
