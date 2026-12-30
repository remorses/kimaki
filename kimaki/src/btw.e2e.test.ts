// `. btw` and /btw fork the session to answer a side question in the same thread,
// as Discord replies; a reply to a btw message continues that btw, also after a
// bot restart. `. fork` forks the session into a new "fork:" thread. In both
// cases the source session keeps running.

import fs from 'node:fs'
import type { DeterministicMatcher } from 'opencode-deterministic-provider'
import { afterAll, beforeAll, expect, test } from 'vitest'

import type { BotHandle } from './main.ts'
import {
  TEST_USER_ID,
  expectRead,
  expectUnread,
  seedProjectChannel,
  slowTextMatcher,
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

// Over Discord's 2000 chars: the btw answer continues in a second reply.
const LONG_ANSWER = Array.from({ length: 40 }, (_, index) => `Line ${index + 1} of the long side answer, padded with words so the answer outgrows one message.`).join('\n')

const matchers: DeterministicMatcher[] = [
  slowTextMatcher({ marker: 'slow-marker', text: 'slow-done', delayMs: 2_000 }),
  slowTextMatcher({ marker: 'placeholder-marker', text: 'late side answer\n\n---\nDetails', delayMs: 1_000 }),
  { id: 'long', priority: 50, when: { latestUserTextIncludes: 'long-marker' }, then: { parts: textParts(LONG_ANSWER) } },
  { id: 'side', priority: 50, when: { latestUserTextIncludes: 'side-marker' }, then: { parts: textParts('side answer') } },
  { id: 'follow', priority: 50, when: { latestUserTextIncludes: 'follow-marker' }, then: { parts: textParts('follow answer') } },
  { id: 'again', priority: 50, when: { latestUserTextIncludes: 'again-marker' }, then: { parts: textParts('again answer') } },
  { id: 'main', priority: 50, when: { latestUserTextIncludes: 'main-marker' }, then: { parts: textParts('main answer') } },
  { id: 'fork', priority: 50, when: { latestUserTextIncludes: 'fork-marker' }, then: { parts: textParts('fork answer') } },
  { id: 'slash', priority: 50, when: { latestUserTextIncludes: 'slash-marker' }, then: { parts: textParts('slash answer') } },
]

let server: OpencodeTestServer
let twin: TestTwin
let bot: BotHandle
let dataDir: string

beforeAll(async () => {
  dataDir = tempDataDir()
  ;[server, twin] = await Promise.all([startOpencodeTestServer({ matchers }), startTwin()])
  await seedProjectChannel({
    dataDir,
    channelId: twin.channelId,
    guildId: twin.discord.guildId,
    directory: server.projectDirectory,
  })
  await warmUp({ server })
  bot = await startTestBot({ dataDir, twin, server })
})

afterAll(async () => {
  await bot?.stop()
  await twin?.stop()
  await server?.stop()
  fs.rmSync(dataDir, { recursive: true, force: true })
})

function hideIds(text: string): string {
  return text.replace(/<#\d+>/g, '<#THREAD>').replace(/ses_\w+/g, 'ses_ID')
}

// The user messages a session received, without the btw framing.
async function prompts(sessionId: string) {
  const messages = await (await server.client()).message.list({ sessionID: sessionId, order: 'desc', limit: 50 })
  return [...messages.data].reverse().flatMap((message) => (message.type === 'user' ? [message.text.split('\n').at(-1)] : []))
}

async function btwSessionOf(threadId: string) {
  return waitFor({
    label: `btw session of ${threadId}`,
    check: async () => Object.entries(bot.store.getState().btws).find(([, conversation]) => conversation === threadId)?.[0] ?? null,
  })
}

test('. btw answers as a reply in the same thread while the run continues; replies continue it, also after a restart', async () => {
  const { discord, channelId } = twin
  await discord.channel(channelId).user(TEST_USER_ID).sendMessage({ content: 'Long task slow-marker' })
  const source = await discord.channel(channelId).waitForThread({ timeout: 8_000 })
  await waitForBotMessageContaining({ discord, threadId: source.id, text: '*using ' })
  const threads = (await discord.channel(channelId).getThreads()).length
  const user = discord.thread(source.id).user(TEST_USER_ID)

  await user.sendMessage({ content: 'What is 2+2 side-marker. btw' })
  const answer = await waitForBotMessageContaining({ discord, threadId: source.id, text: 'side answer' })
  await waitForFooter({ discord, threadId: source.id })
  await user.sendMessage({ content: 'And 3+3 follow-marker', messageReference: { message_id: answer.id, channel_id: source.id } })
  const follow = await waitForBotMessageContaining({ discord, threadId: source.id, text: 'follow answer' })

  // The binding of messages to the btw is in SQLite: a new bot still routes the reply.
  await bot.stop()
  bot = await startTestBot({ dataDir, twin, server })
  await user.sendMessage({ content: 'And 4+4 again-marker', messageReference: { message_id: follow.id, channel_id: source.id } })
  await waitForBotMessageContaining({ discord, threadId: source.id, text: 'again answer' })
  // A message that replies to nothing goes to the main session.
  await user.sendMessage({ content: 'Back to work main-marker' })
  await waitForFooter({ discord, threadId: source.id, count: 2 })

  expect(hideIds(await discord.thread(source.id).text({ showReplies: true }))).toMatchInlineSnapshot(`
    "--- from: user (tommy)
    Long task slow-marker
    --- from: assistant (TestBot)
    -# *using deterministic-provider/deterministic-v2 ⋅ build*
    --- from: user (tommy)
    What is 2+2 side-marker. btw
    --- from: assistant (TestBot)
    [reply to tommy: What is 2+2 side-marker. btw]
    side answer
    slow-done
    -# *main ⋅ Ns ⋅ Nk ⋅ deterministic-v2*
    --- from: user (tommy)
    [reply to TestBot: side answer]
    And 3+3 follow-marker
    --- from: assistant (TestBot)
    [reply to tommy: And 3+3 follow-marker]
    follow answer
    --- from: user (tommy)
    [reply to TestBot: follow answer]
    And 4+4 again-marker
    --- from: assistant (TestBot)
    [reply to tommy: And 4+4 again-marker]
    again answer
    --- from: user (tommy)
    Back to work main-marker
    --- from: assistant (TestBot)
    main answer
    -# *main ⋅ Ns ⋅ Nk ⋅ deterministic-v2*"
  `)
  expect((await discord.channel(channelId).getThreads()).length).toBe(threads)
  const btw = await btwSessionOf(source.id)
  expect(await prompts(btw)).toMatchInlineSnapshot(`
    [
      "Long task slow-marker",
      "What is 2+2 side-marker",
      "And 3+3 follow-marker",
      "And 4+4 again-marker",
    ]
  `)
  const root = bot.store.getState().roots[source.id]!
  expect((await prompts(root)).slice(-1)).toEqual(['Back to work main-marker'])
  const info = await (await server.client()).session.get({ sessionID: btw })
  expect(info.title).toBe('btw: What is 2+2 side-marker')
  expect(info.metadata?.['kimaki']).toMatchObject({ threadId: source.id, btw: true, dataDir, lockPort: expect.any(Number) })
  // Its answers are in Discord, so OpenCode clients do not show the btw unread.
  await expectRead({ server, sessionId: btw })
  // Continued in the TUI it stays unread there, until the next prompt from Discord.
  await (await server.client()).session.prompt({ sessionID: btw, text: 'From the TUI side-marker' })
  await expectUnread({ server, sessionId: btw })
  await user.sendMessage({ content: 'And 5+5 again-marker', messageReference: { message_id: follow.id, channel_id: source.id } })
  await waitFor({ label: 'last btw prompt', check: async () => (await prompts(btw)).at(-1) === 'And 5+5 again-marker' })
  await expectRead({ server, sessionId: btw })
})

test('. fork forks into a new thread while the source run continues', async () => {
  const { discord, channelId } = twin
  await discord.channel(channelId).user(TEST_USER_ID).sendMessage({ content: 'Other long task slow-marker' })
  const source = await discord.channel(channelId).waitForThread({ timeout: 8_000, predicate: (thread) => thread.name === 'Other long task slow-marker' })
  await waitForBotMessageContaining({ discord, threadId: source.id, text: '*using ' })
  const existing = new Set((await discord.channel(channelId).getThreads()).map((thread) => thread.id))

  await discord.thread(source.id).user(TEST_USER_ID).sendMessage({ content: 'Add a logout test fork-marker. fork' })
  const fork = await discord.channel(channelId).waitForThread({
    timeout: 8_000,
    predicate: (thread) => !existing.has(thread.id) && (thread.name?.startsWith('fork:') ?? false),
  })
  await waitForFooter({ discord, threadId: fork.id })
  await waitForFooter({ discord, threadId: source.id })

  expect(fork.name).toBe('fork: Add a logout test fork-marker')
  expect(hideIds(await discord.thread(source.id).text())).toMatchInlineSnapshot(`
    "--- from: user (tommy)
    Other long task slow-marker
    --- from: assistant (TestBot)
    -# *using deterministic-provider/deterministic-v2 ⋅ build*
    --- from: user (tommy)
    Add a logout test fork-marker. fork
    --- from: assistant (TestBot)
    -# Session forked! Continue in <#THREAD>
    slow-done
    -# *main ⋅ Ns ⋅ Nk ⋅ deterministic-v2*"
  `)
  expect(hideIds(await discord.thread(fork.id).text())).toMatchInlineSnapshot(`
    "--- from: assistant (TestBot)
    -# Reusing context from <#THREAD>
    -# » **tommy:** Add a logout test fork-marker
    fork answer
    -# *main ⋅ Ns ⋅ Nk ⋅ deterministic-v2*"
  `)
  const row = await bot.db.query.thread_sessions.findFirst({ where: { thread_id: fork.id } })
  // The plugin only exports KIMAKI_TOOL_CALL to shells when the marker has the CLI context,
  // so `kimaki buttons` failed on the first turn of every fork.
  const info = await (await server.client()).session.get({ sessionID: row!.session_id })
  expect(info.metadata?.['kimaki']).toMatchObject({ threadId: fork.id, dataDir, lockPort: expect.any(Number) })
  expect(Reflect.get(Object(info.metadata?.['kimaki']), 'btw')).toBeUndefined()
})

test('/btw answers as a reply to its echo, with the picked agent', async () => {
  const { discord, channelId } = twin
  await discord.channel(channelId).user(TEST_USER_ID).sendMessage({ content: 'Short task' })
  const source = await discord.channel(channelId).waitForThread({
    timeout: 8_000,
    predicate: (thread) => thread.name === 'Short task',
  })
  await waitForFooter({ discord, threadId: source.id })
  const user = discord.thread(source.id).user(TEST_USER_ID)

  const choices = await user.autocomplete({
    name: 'btw',
    options: [{ name: 'prompt', type: 3, value: 'x' }, { name: 'agent', type: 3, value: 'pla' }],
    focused: 'agent',
  })
  expect(choices.map((choice) => choice.value)).toEqual(['plan'])

  // An unknown agent fails before any session is forked.
  await user.runSlashCommand({
    name: 'btw',
    options: [{ name: 'prompt', type: 3, value: 'Side slash-marker' }, { name: 'agent', type: 3, value: 'nope' }],
  })
  await waitForBotMessageContaining({ discord, threadId: source.id, text: 'Agent `nope` is not available' })
  expect(Object.values(bot.store.getState().btws)).not.toContain(source.id)

  await user.runSlashCommand({
    name: 'btw',
    options: [{ name: 'prompt', type: 3, value: 'Side slash-marker' }, { name: 'agent', type: 3, value: 'plan' }],
  })
  await waitForBotMessageContaining({ discord, threadId: source.id, text: 'slash answer' })
  expect(await discord.thread(source.id).text({ showReplies: true, showInteractions: true })).toMatchInlineSnapshot(`
    "--- from: user (tommy)
    Short task
    --- from: assistant (TestBot)
    -# *using deterministic-provider/deterministic-v2 ⋅ build*
    ok
    -# *main ⋅ Ns ⋅ deterministic-v2*
    [user interaction]
    [user interaction]
    Agent \`nope\` is not available in this project. Use /agent to select one.
    [user interaction]
    -# » **tommy:** Side slash-marker
    [reply to TestBot: -# » **tommy:** Side slash-marker]
    slash answer"
  `)
  const info = await (await server.client()).session.get({ sessionID: await btwSessionOf(source.id) })
  expect(info.agent).toBe('plan')
})

test('a btw posts a placeholder reply at once, edits it into the answer, and continues a long answer in more replies', async () => {
  const { discord, channelId } = twin
  await discord.channel(channelId).user(TEST_USER_ID).sendMessage({ content: 'Live answers' })
  const source = await discord.channel(channelId).waitForThread({ timeout: 8_000, predicate: (thread) => thread.name === 'Live answers' })
  await waitForFooter({ discord, threadId: source.id })
  const user = discord.thread(source.id).user(TEST_USER_ID)

  await user.sendMessage({ content: 'Slow side question placeholder-marker. btw' })
  const placeholder = await waitForBotMessageContaining({ discord, threadId: source.id, text: 'starting side chat' })
  expect(await discord.thread(source.id).text({ showReplies: true })).toMatchInlineSnapshot(`
    "--- from: user (tommy)
    Live answers
    --- from: assistant (TestBot)
    -# *using deterministic-provider/deterministic-v2 ⋅ build*
    ok
    -# *main ⋅ Ns ⋅ deterministic-v2*
    --- from: user (tommy)
    Slow side question placeholder-marker. btw
    --- from: assistant (TestBot)
    [reply to tommy: Slow side question placeholder-marker. b]
    -# starting side chat..."
  `)
  const edited = await waitFor({
    label: 'placeholder edited into the answer',
    check: async () => (await discord.thread(source.id).getMessages()).find((message) => message.id === placeholder.id && message.edited_timestamp),
  })
  expect(edited.components?.map((component) => component.type)).toEqual([10, 14, 10])
  expect(edited.content).toBe('')
  expect(await discord.thread(source.id).text({ showReplies: true })).toMatchInlineSnapshot(`
    "--- from: user (tommy)
    Live answers
    --- from: assistant (TestBot)
    -# *using deterministic-provider/deterministic-v2 ⋅ build*
    ok
    -# *main ⋅ Ns ⋅ deterministic-v2*
    --- from: user (tommy)
    Slow side question placeholder-marker. btw
    --- from: assistant (TestBot)
    [reply to tommy: Slow side question placeholder-marker. b]
    late side answer
    ---
    Details"
  `)

  const question = await user.sendMessage({ content: 'Long side question long-marker. btw' })
  await waitForBotMessageContaining({ discord, threadId: source.id, text: 'Line 40 of the long side answer' })
  // Every message of the answer is a reply to the question.
  const answer = (await discord.thread(source.id).getMessages()).filter((message) => message.message_reference?.message_id === question.id)
  expect(answer.map((message) => message.content.length)).toMatchInlineSnapshot(`
    [
      1992,
      1478,
    ]
  `)
  // The split may end a message with a line break.
  expect(answer.map((message) => message.content).join('\n').replace(/\n+/g, '\n')).toBe(LONG_ANSWER)
})
