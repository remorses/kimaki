// A question that blocks a queued prompt expires after 10 minutes (questions.ts
// expireQuestions): the queued prompt runs in the same run, and the prompt cache
// stays warm while it waits (plugin/coordinator.ts).

import fs from 'node:fs'
import path from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import type { DeterministicMatcher } from 'opencode-deterministic-provider'
import { afterAll, beforeAll, expect, test } from 'vitest'

import type { BotHandle } from './main.ts'
import { send } from './prompt.ts'
import { QUESTION_EXPIRY_MS } from './questions.ts'
import {
  TEST_USER_ID,
  manualClock,
  scriptedTurn,
  seedProjectChannel,
  startOpencodeTestServer,
  startTestBot,
  startTwin,
  tempDataDir,
  textParts,
  waitFor,
  waitForBotMessageContaining,
  waitForFooter,
  warmUp,
  type OpencodeTestServer,
  type TestTwin,
} from './test/harness.ts'

const COLOR = {
  question: 'Which color do you prefer?',
  header: 'Color',
  options: [
    { label: 'Red', description: 'warm' },
    { label: 'Blue', description: 'cold' },
  ],
}

const matchers: DeterministicMatcher[] = [
  ...scriptedTurn({
    marker: 'ask-expire',
    steps: [{ id: 'call-ask-expire', tool: 'question', input: { questions: [COLOR] } }],
    finalText: 'answer received',
  }),
  { id: 'queued-after', priority: 500, when: { latestUserTextIncludes: 'queued-after' }, then: { parts: textParts('working on the queued message') } },
]

const dataDir = tempDataDir()
const clock = manualClock(Date.now())
let server: OpencodeTestServer
let twin: TestTwin
let bot: BotHandle

beforeAll(async () => {
  ;[server, twin] = await Promise.all([
    startOpencodeTestServer({ matchers, plugins: [path.resolve('src/test/generate-log-plugin')] }),
    startTwin(),
  ])
  await seedProjectChannel({ dataDir, channelId: twin.channelId, guildId: twin.discord.guildId, directory: server.projectDirectory })
  await warmUp({ server })
  bot = await startTestBot({ dataDir, twin, server, clock, schedulerIntervalMs: null, warmupTimers: { intervalMs: 300, maxMs: 60_000 } })
}, 60_000)

afterAll(async () => {
  await bot?.stop()
  await Promise.all([server?.stop(), twin?.stop()])
  fs.rmSync(dataDir, { recursive: true, force: true })
})

// Keep-alive requests of a session, from the test plugin.
function keepAlives(sessionId: string): number {
  const file = path.join(server.root, 'generate.log')
  if (!fs.existsSync(file)) return 0
  return fs.readFileSync(file, 'utf8').split('\n').filter((line) => line === sessionId).length
}

test('a question blocking a queued prompt expires after 10 minutes and the queued prompt runs', async () => {
  const started = await send(bot, { channelId: twin.channelId, prompt: 'Pick a color ask-expire', user: [TEST_USER_ID] })
  if (started instanceof Error) throw started
  const threadId = started.threadId
  const sessionId = bot.store.getState().roots[threadId]!
  await waitForBotMessageContaining({ discord: twin.discord, threadId, text: 'Which color do you prefer?' })
  const queued = await twin.discord.thread(threadId).user(TEST_USER_ID).sendMessage({ content: 'Then do this queued-after. queue' })
  await twin.discord.thread(threadId).waitForBotReaction({ messageId: queued.id, emoji: '⏳' })
  // The queued prompt waits for the question: its prompt cache stays warm.
  await waitFor({ label: 'keep-alive while the question blocks the queue', check: async () => keepAlives(sessionId) > 0 || null })

  // Younger than 10 minutes: nothing expires.
  clock.set(Date.now() + QUESTION_EXPIRY_MS - 60_000)
  await bot.scheduler.runDueTasks()
  for (let attempt = 0; attempt < 10; attempt++) {
    await sleep(20)
    const texts = (await twin.discord.thread(threadId).getMessages()).map((message) => message.content)
    expect(texts.some((text) => text.includes('expired'))).toBe(false)
  }

  clock.set(Date.now() + QUESTION_EXPIRY_MS)
  await bot.scheduler.runDueTasks()
  await waitForFooter({ discord: twin.discord, threadId })
  expect(await twin.discord.thread(threadId).text({ showReplies: true })).toMatchInlineSnapshot(`
    "--- from: assistant (TestBot)
    -# » **CLI:** Pick a color ask-expire
    -# *using deterministic-provider/deterministic-v2 ⋅ build*
    **Color**
    Which color do you prefer?
    ✗ _expired after 10 minutes: a queued message runs instead_
    --- from: user (tommy)
    Then do this queued-after. queue
    --- from: assistant (TestBot)
    [reply to tommy: Then do this queued-after. queue]
    -# Queued message sent
    working on the queued message
    -# *main ⋅ Ns ⋅ Nk tok ⋅ deterministic-v2*"
  `)
  // The model read the expiry as the question's error, then the queued prompt, in one run.
  const request = server.model.requests.findLast((item) => item.latestUserText.includes('queued-after'))
  expect(request?.raw).toContain('The question expired')
  expect(request?.raw).toContain('call-ask-expire')
})
