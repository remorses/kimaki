// Queue cases in a thread that do not start from a queued Discord message:
// `kimaki send . queue`, a TUI prompt queued on the session, an item the TUI
// promotes to steer, a plain message while an item waits, and `. queue` on an
// idle thread. Split from queue.e2e so both files run in parallel.

import { execFile } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { promisify } from 'node:util'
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

const exec = promisify(execFile)

function reply(marker: string, text: string): DeterministicMatcher {
  return { id: marker, priority: 50, when: { latestUserTextIncludes: marker }, then: { parts: textParts(text) } }
}

const matchers: DeterministicMatcher[] = [
  slowTextMatcher({ marker: 'slow-marker', text: 'slow-done', delayMs: 1_200 }),
  reply('steer-marker', 'steer ok'),
  reply('queued-one', 'queued one ok'),
  reply('idle-marker', 'idle ok'),
]

let server: OpencodeTestServer
let twin: TestTwin
let bot: BotHandle
let dataDir: string

beforeAll(async () => {
  dataDir = tempDataDir()
  ;[server, twin] = await Promise.all([startOpencodeTestServer({ matchers }), startTwin()])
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

// Starts a slow turn in a new thread and waits until it runs (banner posted).
async function startSlowThread(content: string) {
  const { discord, channelId } = twin
  const before = new Set((await discord.channel(channelId).getThreads()).map((thread) => thread.id))
  await discord.channel(channelId).user(TEST_USER_ID).sendMessage({ content: `${content} slow-marker` })
  const thread = await discord.channel(channelId).waitForThread({ timeout: 8_000, predicate: (candidate) => !before.has(candidate.id) })
  await waitForBotMessageContaining({ discord, threadId: thread.id, text: '*using ' })
  return thread
}

function rootOf(threadId: string): string {
  const sessionID = bot.store.getState().roots[threadId]
  if (!sessionID) throw new Error(`thread ${threadId} has no session`)
  return sessionID
}

test('CLI . queue into a busy thread shows the full text, then replies to it when it runs', async () => {
  const thread = await startSlowThread('CLI queue')
  await exec(process.execPath, ['--import', 'tsx', path.resolve('src/cli.ts'), 'send', '--thread', thread.id, '--prompt', 'From the CLI queued-one\nsecond line. queue', '--data-dir', dataDir], {
    env: { ...process.env, KIMAKI_LOCK_PORT: String(bot.lock.port) },
  })
  await waitForBotMessageContaining({ discord: twin.discord, threadId: thread.id, text: 'queued one ok' })
  await waitForFooter({ discord: twin.discord, threadId: thread.id, count: 2 })
  expect(await twin.discord.thread(thread.id).text({ showReplies: true })).toMatchInlineSnapshot(`
    "--- from: user (tommy)
    CLI queue slow-marker
    --- from: assistant (TestBot)
    -# *using deterministic-provider/deterministic-v2 ⋅ build*
    -# » **CLI:** From the CLI queued-one
    -# second line
    slow-done
    -# *main ⋅ Ns ⋅ Nk ⋅ deterministic-v2*
    [reply to TestBot: -# » **CLI:** From the CLI queued-one -#]
    -# Queued message sent
    queued one ok
    -# *main ⋅ Ns ⋅ Nk ⋅ deterministic-v2*"
  `)
})

test('a prompt queued from the TUI shows its text, then a reply to it when it runs', async () => {
  const thread = await startSlowThread('TUI queue')
  const client = await server.client()
  await client.session.prompt({ sessionID: rootOf(thread.id), text: 'Typed in the TUI queued-one', delivery: 'queue' })
  await waitForBotMessageContaining({ discord: twin.discord, threadId: thread.id, text: 'queued one ok' })
  await waitForFooter({ discord: twin.discord, threadId: thread.id, count: 2 })
  expect(await twin.discord.thread(thread.id).text({ showReplies: true })).toMatchInlineSnapshot(`
    "--- from: user (tommy)
    TUI queue slow-marker
    --- from: assistant (TestBot)
    -# *using deterministic-provider/deterministic-v2 ⋅ build*
    -# » **user:** Typed in the TUI queued-one
    slow-done
    -# *main ⋅ Ns ⋅ Nk ⋅ deterministic-v2*
    [reply to TestBot: -# » **user:** Typed in the TUI queued-o]
    -# Queued message sent
    queued one ok
    -# *main ⋅ Ns ⋅ Nk ⋅ deterministic-v2*"
  `)
})

test('a queued item the TUI sends now (steer) gets its reply when promoted, once', async () => {
  const thread = await startSlowThread('Promote me')
  const queued = await twin.discord.thread(thread.id).user(TEST_USER_ID).sendMessage({ content: 'Run me now queued-one. queue' })
  await twin.discord.thread(thread.id).waitForBotReaction({ emoji: '⏳' })
  const client = await server.client()
  await client.session.inbox.update({ sessionID: rootOf(thread.id), inboxID: `msg_discord_${queued.id}`, delivery: 'steer' })
  await waitForBotMessageContaining({ discord: twin.discord, threadId: thread.id, text: 'queued one ok' })
  await waitForFooter({ discord: twin.discord, threadId: thread.id })
  expect(await twin.discord.thread(thread.id).text({ showReplies: true })).toMatchInlineSnapshot(`
    "--- from: user (tommy)
    Promote me slow-marker
    --- from: assistant (TestBot)
    -# *using deterministic-provider/deterministic-v2 ⋅ build*
    --- from: user (tommy)
    Run me now queued-one. queue
    --- from: assistant (TestBot)
    [reply to tommy: Run me now queued-one. queue]
    -# Queued message sent
    slow-done
    queued one ok
    -# *main ⋅ Ns ⋅ Nk ⋅ deterministic-v2*"
  `)
})

test('a plain message while an item waits runs first, then the queued item gets its reply', async () => {
  const thread = await startSlowThread('Steer past the queue')
  const user = twin.discord.thread(thread.id).user(TEST_USER_ID)
  await user.sendMessage({ content: 'Later queued-one. queue' })
  await twin.discord.thread(thread.id).waitForBotReaction({ emoji: '⏳' })
  await user.sendMessage({ content: 'Now steer-marker' })
  await waitForBotMessageContaining({ discord: twin.discord, threadId: thread.id, text: 'queued one ok' })
  await waitForFooter({ discord: twin.discord, threadId: thread.id, count: 2 })
  expect(await twin.discord.thread(thread.id).text({ showReplies: true })).toMatchInlineSnapshot(`
    "--- from: user (tommy)
    Steer past the queue slow-marker
    --- from: assistant (TestBot)
    -# *using deterministic-provider/deterministic-v2 ⋅ build*
    --- from: user (tommy)
    Later queued-one. queue
    Now steer-marker
    --- from: assistant (TestBot)
    steer ok
    -# *main ⋅ Ns ⋅ Nk ⋅ deterministic-v2*
    [reply to tommy: Later queued-one. queue]
    -# Queued message sent
    queued one ok
    -# *main ⋅ Ns ⋅ Nk ⋅ deterministic-v2*"
  `)
})

test('. queue on an idle thread runs at once, like a plain message', async () => {
  const thread = await startSlowThread('Idle queue')
  await waitForFooter({ discord: twin.discord, threadId: thread.id })
  await twin.discord.thread(thread.id).user(TEST_USER_ID).sendMessage({ content: 'Nothing waits idle-marker. queue' })
  await waitForFooter({ discord: twin.discord, threadId: thread.id, count: 2 })
  expect(await twin.discord.thread(thread.id).text({ showReplies: true })).toMatchInlineSnapshot(`
    "--- from: user (tommy)
    Idle queue slow-marker
    --- from: assistant (TestBot)
    -# *using deterministic-provider/deterministic-v2 ⋅ build*
    slow-done
    -# *main ⋅ Ns ⋅ Nk ⋅ deterministic-v2*
    --- from: user (tommy)
    Nothing waits idle-marker. queue
    --- from: assistant (TestBot)
    idle ok
    -# *main ⋅ Ns ⋅ Nk ⋅ deterministic-v2*"
  `)
})

test('a run is marked read in OpenCode only when its latest prompt came from Kimaki', async () => {
  const { discord } = twin
  // The thread name is in every Discord prompt: slow-marker has the lowest priority, so later markers win.
  const thread = await startSlowThread('Read state')
  await waitForFooter({ discord, threadId: thread.id })
  const sessionId = rootOf(thread.id)
  const client = await server.client()
  await expectRead({ server, sessionId })

  await client.session.prompt({ sessionID: sessionId, text: 'TUI idle-marker' })
  await waitForFooter({ discord, threadId: thread.id, count: 2 })
  await expectUnread({ server, sessionId })
  // A background result continues the TUI prompt.
  await client.session.synthetic({ sessionID: sessionId, text: 'Synthetic idle-marker' })
  await waitForFooter({ discord, threadId: thread.id, count: 3 })
  await expectUnread({ server, sessionId })

  await exec(process.execPath, ['--import', 'tsx', path.resolve('src/cli.ts'), 'send', '--thread', thread.id, '--prompt', 'CLI idle-marker', '--data-dir', dataDir], {
    env: { ...process.env, KIMAKI_LOCK_PORT: String(bot.lock.port) },
  })
  await waitForFooter({ discord, threadId: thread.id, count: 4 })
  await expectRead({ server, sessionId })
  await client.session.synthetic({ sessionID: sessionId, text: 'Synthetic idle-marker' })
  await waitForFooter({ discord, threadId: thread.id, count: 5 })
  await expectRead({ server, sessionId })

  // Both prompts run in one execution: the queued one is the latest.
  await discord.thread(thread.id).user(TEST_USER_ID).sendMessage({ content: 'Again slow-marker' })
  await waitFor({ label: 'slow run', check: async () => sessionId in (await client.session.active()) })
  await client.session.prompt({ sessionID: sessionId, text: 'TUI queued-one', delivery: 'queue' })
  await waitForFooter({ discord, threadId: thread.id, count: 7 })
  await expectUnread({ server, sessionId })
  expect(await discord.thread(thread.id).text()).toMatchInlineSnapshot(`
    "--- from: user (tommy)
    Read state slow-marker
    --- from: assistant (TestBot)
    -# *using deterministic-provider/deterministic-v2 ⋅ build*
    slow-done
    -# *main ⋅ Ns ⋅ Nk ⋅ deterministic-v2*
    -# » **user:** TUI idle-marker
    idle ok
    -# *main ⋅ Ns ⋅ Nk ⋅ deterministic-v2*
    idle ok
    -# *main ⋅ Ns ⋅ Nk ⋅ deterministic-v2*
    -# » **CLI:** CLI idle-marker
    idle ok
    -# *main ⋅ Ns ⋅ Nk ⋅ deterministic-v2*
    idle ok
    -# *main ⋅ Ns ⋅ Nk ⋅ deterministic-v2*
    --- from: user (tommy)
    Again slow-marker
    --- from: assistant (TestBot)
    -# » **user:** TUI queued-one
    slow-done
    -# *main ⋅ Ns ⋅ Nk ⋅ deterministic-v2*
    -# Queued message sent
    queued one ok
    -# *main ⋅ Ns ⋅ Nk ⋅ deterministic-v2*"
  `)
})
