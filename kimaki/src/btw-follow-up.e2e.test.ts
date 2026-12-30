// A Discord reply to a btw that is still running (its question, its placeholder, a
// partly written answer) steers that btw at once: the root keeps running, the
// interrupted answer ends in its own message, the follow-up gets its own reply.
// Also right after the `. btw` message, before the fork exists, and in a coordinator channel.

import fs from 'node:fs'
import type { DeterministicMatcher } from 'opencode-deterministic-provider'
import { afterAll, beforeAll, expect, test } from 'vitest'

import type { BotHandle } from './main.ts'
import {
  TEST_USER_ID,
  seedProjectChannel,
  slowTextMatcher,
  startOpencodeTestServer,
  startTestBot,
  startTwin,
  tempDataDir,
  textParts,
  waitForBotMessageContaining,
  waitForFooter,
  warmUp,
  type OpencodeTestServer,
  type TestTwin,
} from './test/harness.ts'

function reply(marker: string, text: string, priority = 60): DeterministicMatcher {
  return { id: marker, priority, when: { latestUserTextIncludes: marker }, then: { parts: textParts(text) } }
}

const usage = textParts('x').at(-1)!

const matchers: DeterministicMatcher[] = [
  slowTextMatcher({ marker: 'root-slow', text: 'root done', delayMs: 2_500 }),
  // Long enough that the follow-up always lands while the btw runs.
  { ...slowTextMatcher({ marker: 'side-slow', text: 'side answer', delayMs: 1_500 }), priority: 50 },
  // One text part at once, the next one later: a partly written answer.
  {
    id: 'side-partial',
    priority: 50,
    when: { latestUserTextIncludes: 'side-partial' },
    then: {
      parts: [
        { type: 'text-start', id: 'a' },
        { type: 'text-delta', id: 'a', delta: 'partial side answer' },
        { type: 'text-end', id: 'a' },
        { type: 'text-start', id: 'b' },
        { type: 'text-delta', id: 'b', delta: 'rest of the side answer' },
        { type: 'text-end', id: 'b' },
        usage,
      ],
      partDelaysMs: [0, 0, 0, 0, 1_500, 0, 0],
    },
  },
  reply('early-marker', 'early answer'),
  reply('placeholder-marker', 'placeholder answer'),
  reply('partial-marker', 'partial follow answer'),
  reply('coordinator-marker', 'coordinator follow answer'),
  reply('slash-marker', 'slash follow answer'),
  reply('hello-marker', 'hello', 40),
]

let server: OpencodeTestServer
let twin: TestTwin
let bot: BotHandle
const dataDir = tempDataDir()

beforeAll(async () => {
  ;[server, twin] = await Promise.all([startOpencodeTestServer({ matchers }), startTwin()])
  await seedProjectChannel({ dataDir, channelId: twin.channelId, guildId: twin.discord.guildId, directory: server.projectDirectory })
  await warmUp({ server })
  bot = await startTestBot({ dataDir, twin, server })
}, 60_000)

afterAll(async () => {
  await bot?.stop()
  await twin?.stop()
  await server?.stop()
  fs.rmSync(dataDir, { recursive: true, force: true })
})

// The user prompts a session received, without the btw framing and turn context.
async function prompts(sessionId: string) {
  const messages = await (await server.client()).message.list({ sessionID: sessionId, order: 'desc', limit: 50 })
  return [...messages.data].reverse().flatMap((message) => (message.type === 'user' ? [message.text.split('\n').at(-1)] : []))
}

function btwOf(conversationId: string) {
  return Object.entries(bot.store.getState().btws).filter(([, conversation]) => conversation === conversationId).map(([id]) => id)
}

// The model request that answered `marker`, to check what the agent saw.
function requestFor(marker: string) {
  return server.model.requests.findLast((request) => request.latestUserText.includes(marker))
}

async function startRoot(content: string) {
  const { discord, channelId } = twin
  await discord.channel(channelId).user(TEST_USER_ID).sendMessage({ content })
  const thread = await discord.channel(channelId).waitForThread({ timeout: 8_000, predicate: (candidate) => candidate.name === content })
  await waitForBotMessageContaining({ discord, threadId: thread.id, text: '*using ' })
  return thread
}

test('a reply to a btw question sent right away, before the fork exists, steers that btw and never the root', async () => {
  const { discord } = twin
  const thread = await startRoot('Early root-slow')
  const user = discord.thread(thread.id).user(TEST_USER_ID)
  const question = await user.sendMessage({ content: 'Why is the scrollbar inset side-slow. btw' })
  // No wait: the fork is not ready yet when this reply arrives.
  await user.sendMessage({ content: 'Wait, it was the viewport early-marker', messageReference: { message_id: question.id, channel_id: thread.id } })
  await waitForBotMessageContaining({ discord, threadId: thread.id, text: 'early answer' })
  await waitForFooter({ discord, threadId: thread.id })

  expect(await discord.thread(thread.id).text({ showReplies: true })).toMatchInlineSnapshot(`
    "--- from: user (tommy)
    Early root-slow
    --- from: assistant (TestBot)
    -# *using deterministic-provider/deterministic-v2 ⋅ build*
    --- from: user (tommy)
    Why is the scrollbar inset side-slow. btw
    [reply to tommy: Why is the scrollbar inset side-slow. bt]
    Wait, it was the viewport early-marker
    --- from: assistant (TestBot)
    [reply to tommy: Why is the scrollbar inset side-slow. bt]
    -# btw interrupted
    [reply to tommy: Wait, it was the viewport early-marker]
    early answer
    root done
    -# *main ⋅ Ns ⋅ Nk ⋅ deterministic-v2*"
  `)
  const [btw] = btwOf(thread.id)
  expect(await prompts(btw!)).toMatchInlineSnapshot(`
    [
      "Early root-slow",
      "Why is the scrollbar inset side-slow",
      "Wait, it was the viewport early-marker",
    ]
  `)
  expect(await prompts(bot.store.getState().roots[thread.id]!)).toEqual(['Early root-slow'])
  // The follow-up run sees the first question too.
  expect(requestFor('early-marker')?.raw).toContain('Why is the scrollbar inset side-slow')
})

test('replies to the placeholder and to a partly written answer steer the running btw', async () => {
  const { discord } = twin
  const thread = await startRoot('Partial root-slow')
  const user = discord.thread(thread.id).user(TEST_USER_ID)

  await user.sendMessage({ content: 'First side question side-slow. btw' })
  const placeholder = await waitForBotMessageContaining({ discord, threadId: thread.id, text: 'starting side chat' })
  await user.sendMessage({ content: 'Also this placeholder-marker', messageReference: { message_id: placeholder.id, channel_id: thread.id } })
  await waitForBotMessageContaining({ discord, threadId: thread.id, text: 'placeholder answer' })

  // The answer's own reply continues the same btw: a second prompt that writes slowly.
  const answer = (await discord.thread(thread.id).getMessages()).findLast((message) => message.content.includes('placeholder answer'))!
  await user.sendMessage({ content: 'Now the long part side-partial', messageReference: { message_id: answer.id, channel_id: thread.id } })
  const partial = await waitForBotMessageContaining({ discord, threadId: thread.id, text: 'partial side answer' })
  await user.sendMessage({ content: 'Never mind partial-marker', messageReference: { message_id: partial.id, channel_id: thread.id } })
  await waitForBotMessageContaining({ discord, threadId: thread.id, text: 'partial follow answer' })
  await waitForFooter({ discord, threadId: thread.id })

  expect(await discord.thread(thread.id).text({ showReplies: true })).toMatchInlineSnapshot(`
    "--- from: user (tommy)
    Partial root-slow
    --- from: assistant (TestBot)
    -# *using deterministic-provider/deterministic-v2 ⋅ build*
    --- from: user (tommy)
    First side question side-slow. btw
    --- from: assistant (TestBot)
    [reply to tommy: First side question side-slow. btw]
    -# btw interrupted
    --- from: user (tommy)
    [reply to TestBot: -# btw interrupted]
    Also this placeholder-marker
    --- from: assistant (TestBot)
    [reply to tommy: Also this placeholder-marker]
    placeholder answer
    --- from: user (tommy)
    [reply to TestBot: placeholder answer]
    Now the long part side-partial
    --- from: assistant (TestBot)
    [reply to tommy: Now the long part side-partial]
    partial side answer
    --- from: user (tommy)
    [reply to TestBot: partial side answer]
    Never mind partial-marker
    --- from: assistant (TestBot)
    [reply to tommy: Never mind partial-marker]
    partial follow answer
    root done
    -# *main ⋅ Ns ⋅ Nk ⋅ deterministic-v2*"
  `)
  expect(btwOf(thread.id)).toHaveLength(1)
  expect(await prompts(btwOf(thread.id)[0]!)).toMatchInlineSnapshot(`
    [
      "Partial root-slow",
      "First side question side-slow",
      "Also this placeholder-marker",
      "Now the long part side-partial",
      "Never mind partial-marker",
    ]
  `)
  expect(await prompts(bot.store.getState().roots[thread.id]!)).toEqual(['Partial root-slow'])
  expect(requestFor('partial-marker')?.raw).toContain('partial side answer')
})

test('a reply to the /btw echo sent right away waits for the fork and steers that btw', async () => {
  const { discord } = twin
  const thread = await startRoot('Slash root-slow')
  const user = discord.thread(thread.id).user(TEST_USER_ID)
  await user.runSlashCommand({ name: 'btw', options: [{ name: 'prompt', type: 3, value: 'Slash side question side-slow' }] })
  // Replies the moment the echo exists: the fork is still being made.
  const echo = await (async () => {
    for (let attempt = 0; attempt < 400; attempt++) {
      const found = (await discord.thread(thread.id).getMessages()).find((message) => message.content.includes('Slash side question'))
      if (found) return found
      await new Promise((resolve) => setTimeout(resolve, 5))
    }
    throw new Error('no /btw echo')
  })()
  await user.sendMessage({ content: 'Too late slash-marker', messageReference: { message_id: echo.id, channel_id: thread.id } })
  await waitForBotMessageContaining({ discord, threadId: thread.id, text: 'slash follow answer' })
  await waitForFooter({ discord, threadId: thread.id })

  expect(await discord.thread(thread.id).text({ showReplies: true })).toMatchInlineSnapshot(`
    "--- from: user (tommy)
    Slash root-slow
    --- from: assistant (TestBot)
    -# *using deterministic-provider/deterministic-v2 ⋅ build*
    -# » **tommy:** Slash side question side-slow
    --- from: user (tommy)
    [reply to TestBot: -# » **tommy:** Slash side question side]
    Too late slash-marker
    --- from: assistant (TestBot)
    [reply to TestBot: -# » **tommy:** Slash side question side]
    -# btw interrupted
    [reply to tommy: Too late slash-marker]
    slash follow answer
    root done
    -# *main ⋅ Ns ⋅ Nk ⋅ deterministic-v2*"
  `)
  expect(await prompts(bot.store.getState().roots[thread.id]!)).toEqual(['Slash root-slow'])
})

test('in a coordinator channel a reply to a running btw steers that btw, not the coordinator', async () => {
  const { discord, channelId } = twin
  await bot.stop()
  bot = await startTestBot({ dataDir, twin, server, coordinator: true })
  const channel = discord.channel(channelId).user(TEST_USER_ID)
  await channel.sendMessage({ content: 'Coordinate root-slow' })
  await waitForBotMessageContaining({ discord, threadId: channelId, text: '*using ' })

  const question = await channel.sendMessage({ content: 'Coordinator side question side-slow. btw' })
  await channel.sendMessage({ content: 'Forget it coordinator-marker', messageReference: { message_id: question.id, channel_id: channelId } })
  await waitForBotMessageContaining({ discord, threadId: channelId, text: 'coordinator follow answer' })
  await waitForFooter({ discord, threadId: channelId })

  const text = await discord.channel(channelId).text({ showReplies: true })
  // Earlier tests' thread starters are in the channel too.
  expect(text.slice(text.indexOf('Coordinate root-slow'))).toMatchInlineSnapshot(`
    "Coordinate root-slow
    --- from: assistant (TestBot)
    -# *using deterministic-provider/deterministic-v2 ⋅ build*
    -# Coordinator mode is on: this channel is one session that starts and manages project threads for you. Use /new-session for a thread without it. Turn it off with /toggle-coordinator or start kimaki with \`--coordinator false\`.
    --- from: user (tommy)
    Coordinator side question side-slow. btw
    [reply to tommy: Coordinator side question side-slow. btw]
    Forget it coordinator-marker
    --- from: assistant (TestBot)
    [reply to tommy: Coordinator side question side-slow. btw]
    -# btw interrupted
    [reply to tommy: Forget it coordinator-marker]
    coordinator follow answer
    [reply to tommy: Coordinate root-slow]
    root done
    -# *main ⋅ Ns ⋅ Nk ⋅ deterministic-v2*"
  `)
  const [btw] = btwOf(channelId)
  expect(await prompts(btw!)).toMatchInlineSnapshot(`
    [
      "Coordinate root-slow",
      "Coordinator side question side-slow",
      "Forget it coordinator-marker",
    ]
  `)
  expect((await prompts(bot.store.getState().roots[channelId]!)).filter((prompt) => prompt?.includes('marker') || prompt?.includes('side'))).toEqual([])
})
