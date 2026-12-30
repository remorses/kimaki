// A line that starts with the markdown comment [//]: # (reply-to ID) begins a reply to that Discord message
// instead of the turn's prompt (splitReplies in plugin/coordinator.ts). In a coordinator
// channel answers of many requests interleave, so a late report can point at its request.
// The older <reply-to message-id="..."/> tag still works: long coordinator histories use it.
// Matchers that need a message ID are pushed after the message is sent.

import fs from 'node:fs'
import type { DeterministicMatcher } from 'opencode-deterministic-provider'
import { afterAll, beforeAll, expect, test } from 'vitest'

import type { BotHandle } from './main.ts'
import {
  TEST_USER_ID,
  isFooter,
  seedProjectChannel,
  startOpencodeTestServer,
  startTestBot,
  startTwin,
  tempDataDir,
  afterToolCall,
  textParts,
  waitFor,
  waitForFooter,
  warmUp,
  type OpencodeTestServer,
  type TestTwin,
} from './test/harness.ts'

type Part = DeterministicMatcher['then']['parts'][number]
const usage = { inputTokens: 1, outputTokens: 1, totalTokens: 2 }

// One text block per entry, each streamed as the given deltas.
function texts(marker: string, blocks: string[][]): DeterministicMatcher {
  const parts = blocks.flatMap((deltas, index): Part[] => [
    { type: 'text-start', id: `text-${index}` },
    ...deltas.map((delta): Part => ({ type: 'text-delta', id: `text-${index}`, delta })),
    { type: 'text-end', id: `text-${index}` },
  ])
  return { id: marker, priority: 50, when: { latestUserTextIncludes: marker }, then: { parts: [...parts, { type: 'finish', finishReason: 'stop', usage }] } }
}

const matchers: DeterministicMatcher[] = [
  // Like a coordinator that started a worker: nothing for the user yet.
  { id: 'ask', priority: 50, when: { latestUserTextIncludes: 'ask-marker' }, then: { parts: textParts('[//]: # (idle)') } },
  { id: 'other', priority: 50, when: { latestUserTextIncludes: 'other-marker' }, then: { parts: textParts('other ok') } },
  // Text, a tool call, then more text: two text blocks with no tag in one turn.
  {
    id: 'steps',
    priority: 50,
    when: { latestUserTextIncludes: 'steps-marker' },
    then: { parts: [
      { type: 'text-start', id: 'text' },
      { type: 'text-delta', id: 'text', delta: 'Checking the logs first.' },
      { type: 'text-end', id: 'text' },
      { type: 'tool-call', toolCallId: 'steps-shell', toolName: 'shell', input: JSON.stringify({ command: 'echo hi', description: 'Print hi', hasSideEffect: true }) },
      { type: 'finish', finishReason: 'tool-calls', usage },
    ] },
  },
  { id: 'steps-final', priority: 60, when: afterToolCall({ marker: 'steps-marker', toolCallId: 'steps-shell' }), then: { parts: textParts('The logs are clean.') } },
  { id: 'hello', priority: 40, when: { latestUserTextIncludes: 'hello-marker' }, then: { parts: textParts('hello') } },
]

let server: OpencodeTestServer
let twin: TestTwin
let bot: BotHandle
const dataDir = tempDataDir()

beforeAll(async () => {
  ;[server, twin] = await Promise.all([startOpencodeTestServer({ matchers }), startTwin()])
  await seedProjectChannel({ dataDir, channelId: twin.channelId, guildId: twin.discord.guildId, directory: server.projectDirectory })
  await warmUp({ server })
  bot = await startTestBot({ dataDir, twin, server, coordinator: true })
  // The coordinator session exists before any test: its banner is not part of one test's snapshot.
  await twin.discord.channel(twin.channelId).user(TEST_USER_ID).sendMessage({ content: 'Start hello-marker' })
  await waitForFooter({ discord: twin.discord, threadId: twin.channelId })
}, 60_000)

afterAll(async () => {
  await bot?.stop()
  await twin?.stop()
  await server?.stop()
  fs.rmSync(dataDir, { recursive: true, force: true })
})

function user() {
  return twin.discord.channel(twin.channelId).user(TEST_USER_ID)
}

function footers(): Promise<number> {
  return twin.discord.channel(twin.channelId).getMessages().then((messages) => messages.filter(isFooter).length)
}

function rootSession(): string {
  const sessionID = bot.store.getState().roots[twin.channelId]
  if (!sessionID) throw new Error('no coordinator session')
  return sessionID
}

// Waits until the model answered a prompt with `marker` and the coordinator is idle again.
async function waitForTurn(marker: string) {
  await waitFor({ label: `request for ${marker}`, check: async () => server.model.requests.some((request) => request.latestUserText.includes(marker)) })
  await waitFor({ label: 'coordinator idle', check: async () => !bot.store.getState().threads[twin.channelId]?.turn || null })
}

// An earlier request the coordinator answered idle (it started a worker).
async function ask(content: string) {
  const message = await user().sendMessage({ content: `${content} ask-marker` })
  await waitForTurn(content)
  return message
}

// A <session-finished> wake: a synthetic note with no Discord message.
async function wake(marker: string) {
  const client = await server.client()
  await client.session.synthetic({ sessionID: rootSession(), text: `<session-finished> ${marker}` })
}

// The channel text from the user message that starts with `content`.
async function channelTextFrom(content: string): Promise<string> {
  const text = await twin.discord.channel(twin.channelId).text({ showReplies: true })
  return text.slice(text.lastIndexOf('--- from:', text.lastIndexOf(`\n${content}`)))
}

test('a woken coordinator replies to the older request it reports on, also when the comment streams in pieces', async () => {
  const before = await footers()
  const request = await ask('Fix the login')
  await user().sendMessage({ content: 'Unrelated question other-marker' })
  await waitForFooter({ discord: twin.discord, threadId: twin.channelId, count: before + 1 })
  server.model.matchers.push(texts('wake-login', [['[//]: # (rep', `ly-to ${request.id})`, '\n', '\nFixed the login.']]))
  await wake('wake-login')
  await waitForFooter({ discord: twin.discord, threadId: twin.channelId, count: before + 2 })
  expect(await channelTextFrom('Fix the login')).toMatchInlineSnapshot(`
    "--- from: user (tommy)
    Fix the login ask-marker
    Unrelated question other-marker
    --- from: assistant (TestBot)
    [reply to tommy: Unrelated question other-marker]
    other ok
    -# *main ⋅ Ns ⋅ Nk ⋅ deterministic-v2*
    [reply to tommy: Fix the login ask-marker]
    Fixed the login.
    -# *main ⋅ Ns ⋅ Nk ⋅ deterministic-v2*"
  `)
})

test('one text with a comment and an older tag answers two older requests with two replies', async () => {
  const before = await footers()
  const zod = await ask('Bump zod')
  const typo = await ask('Fix the typo')
  server.model.matchers.push(texts('wake-both', [[`[//]: # (reply-to ${zod.id})\nzod is bumped.\n\n`, `<reply-to message-id="${typo.id}"/>\nThe typo is fixed.`]]))
  await wake('wake-both')
  await waitForFooter({ discord: twin.discord, threadId: twin.channelId, count: before + 1 })
  expect(await channelTextFrom('Bump zod')).toMatchInlineSnapshot(`
    "--- from: user (tommy)
    Bump zod ask-marker
    Fix the typo ask-marker
    --- from: assistant (TestBot)
    [reply to tommy: Bump zod ask-marker]
    zod is bumped.
    [reply to tommy: Fix the typo ask-marker]
    The typo is fixed.
    -# *main ⋅ Ns ⋅ Nk ⋅ deterministic-v2*"
  `)
})

test('a tag overrides the latest prompt for its part; a later text block without a tag replies to the latest prompt', async () => {
  const before = await footers()
  const request = await ask('Write the long report')
  const long = Array.from({ length: 120 }, (_, index) => `Line ${index + 1} of the long report.`).join('\n')
  server.model.matchers.push(texts('override-marker', [[`[//]: # (reply-to ${request.id})\n\n`, long], ['That was the report.']]))
  const latest = await user().sendMessage({ content: 'Is it ready? override-marker' })
  await waitForFooter({ discord: twin.discord, threadId: twin.channelId, count: before + 1 })
  const messages = (await twin.discord.channel(twin.channelId).getMessages()).filter((message) => BigInt(message.id) > BigInt(latest.id))
  const names: Record<string, string> = { [request.id]: 'request', [latest.id]: 'latest' }
  expect(messages.map((message) => {
    if (isFooter(message)) return 'footer'
    const reference = message.message_reference?.message_id
    return `${reference ? `[reply to ${names[reference] ?? 'other'}] ` : ''}${message.content.split('\n')[0]} (${message.content.split('\n').length} lines)`
  })).toMatchInlineSnapshot(`
    [
      "[reply to request] Line 1 of the long report. (72 lines)",
      "Line 72 of the long report. (49 lines)",
      "[reply to latest] That was the report. (1 lines)",
      "footer",
    ]
  `)
})

test('every text of a turn without a tag replies to the prompt, also after a tool call', async () => {
  const before = await footers()
  await user().sendMessage({ content: 'Check the logs steps-marker' })
  await waitForFooter({ discord: twin.discord, threadId: twin.channelId, count: before + 1 })
  expect(await channelTextFrom('Check the logs steps-marker')).toMatchInlineSnapshot(`
    "--- from: user (tommy)
    Check the logs steps-marker
    --- from: assistant (TestBot)
    [reply to tommy: Check the logs steps-marker]
    Checking the logs first.

    -# ┣ shell _Print hi_
    [reply to tommy: Check the logs steps-marker]
    The logs are clean.
    -# *main ⋅ Ns ⋅ Nk ⋅ deterministic-v2*"
  `)
})

test('a tag with a non-Discord ID only goes away, a tag after other text stays as written', async () => {
  const before = await footers()
  server.model.matchers.push(texts('fallback-marker', [
    ['[//]: # (reply-to 18957d82-602a-4e2b-b471-837730f3353f)\n', 'Answer to a CLI prompt.'],
    ['See [//]: # (reply-to 123) in the docs.'],
  ]))
  await user().sendMessage({ content: 'Fallbacks fallback-marker' })
  await waitForFooter({ discord: twin.discord, threadId: twin.channelId, count: before + 1 })
  expect(await channelTextFrom('Fallbacks fallback-marker')).toMatchInlineSnapshot(`
    "--- from: user (tommy)
    Fallbacks fallback-marker
    --- from: assistant (TestBot)
    [reply to tommy: Fallbacks fallback-marker]
    Answer to a CLI prompt.
    [reply to tommy: Fallbacks fallback-marker]
    See [//]: # (reply-to 123) in the docs.
    -# *main ⋅ Ns ⋅ Nk ⋅ deterministic-v2*"
  `)
})

test('a comment with only idle or nothing after it posts nothing and no footer, also the older tag and IDLE', async () => {
  const request = await ask('Quiet one')
  const count = (await twin.discord.channel(twin.channelId).getMessages()).length
  server.model.matchers.push(texts('quiet-wake', [[`[//]: # (reply-to ${request.id})`], [`[//]: # (reply-to ${request.id})\n\n[//]: # (idle)`], [`<reply-to message-id="${request.id}"/>\nIDLE`]]))
  await wake('quiet-wake')
  await waitForTurn('quiet-wake')
  // Effects post after the reducer: give a late message the chance to show.
  for (let i = 0; i < 10; i++) {
    expect((await twin.discord.channel(twin.channelId).getMessages()).length).toBe(count)
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
})
