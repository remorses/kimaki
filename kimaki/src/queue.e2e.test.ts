// Phase 3: the queue on the native OpenCode inbox. `. queue` waits for the run,
// message delete/edit and /clear-queue change the inbox. Other sources
// (CLI, TUI, promotion) are in queue-sources.e2e.

import fs from 'node:fs'
import { setTimeout as sleep } from 'node:timers/promises'
import type { DeterministicMatcher } from 'opencode-deterministic-provider'
import { afterAll, beforeAll, expect, onTestFinished, test } from 'vitest'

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
  waitFor,
  waitForBotMessageContaining,
  waitForFooter,
  warmUp,
  type OpencodeTestServer,
  type TestTwin,
} from './test/harness.ts'

function reply(marker: string, text: string): DeterministicMatcher {
  return { id: marker, priority: 50, when: { latestUserTextIncludes: marker }, then: { parts: textParts(text) } }
}

const matchers: DeterministicMatcher[] = [
  slowTextMatcher({ marker: 'slow-marker', text: 'slow-done', delayMs: 1_500 }),
  reply('steer-marker', 'steer ok'),
  reply('queued-one', 'queued one ok'),
  reply('queued-two', 'queued two ok'),
  reply('edited-marker', 'edited ok'),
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

// Starts a slow turn in a new thread and waits until it runs (banner posted).
async function startSlowThread(content: string) {
  const { discord, channelId } = twin
  const before = new Set((await discord.channel(channelId).getThreads()).map((thread) => thread.id))
  await discord.channel(channelId).user(TEST_USER_ID).sendMessage({ content: `${content} slow-marker` })
  const thread = await discord.channel(channelId).waitForThread({
    timeout: 8_000,
    predicate: (candidate) => !before.has(candidate.id),
  })
  await waitForBotMessageContaining({ discord, threadId: thread.id, text: '*using ' })
  return thread
}

// The queue ack is a reply to the queued message.
async function waitForAck({ threadId, messageId }: { threadId: string; messageId: string }) {
  return waitFor({
    label: `queue ack of ${messageId}`,
    check: async () => {
      const messages = await twin.discord.thread(threadId).getMessages()
      return messages.find((message) => message.message_reference?.message_id === messageId)
    },
  })
}

// Polls 200ms: the text must never appear in the thread.
async function expectNever({ threadId, text }: { threadId: string; text: string }) {
  for (let index = 0; index < 10; index++) {
    await sleep(20)
    const messages = await twin.discord.thread(threadId).getMessages()
    expect(messages.some((message) => message.content.includes(text))).toBe(false)
  }
}

test('. queue waits for the run, acks with position, replies to the message when it starts', async () => {
  const thread = await startSlowThread('Queue after me')
  const user = twin.discord.thread(thread.id).user(TEST_USER_ID)
  const first = await user.sendMessage({ content: 'First queued-one. queue' })
  await waitForBotMessageContaining({ discord: twin.discord, threadId: thread.id, text: 'position 1' })
  const second = await user.sendMessage({ content: 'Second queued-two. queue' })
  await waitForBotMessageContaining({ discord: twin.discord, threadId: thread.id, text: 'queued two ok' })
  await waitForFooter({ discord: twin.discord, threadId: thread.id, count: 3 })
  expect(await twin.discord.thread(thread.id).text({ showReplies: true })).toMatchInlineSnapshot(`
    "--- from: user (tommy)
    Queue after me slow-marker
    --- from: assistant (TestBot)
    -# *using deterministic-provider/deterministic-v2 ⋅ build*
    --- from: user (tommy)
    First queued-one. queue
    --- from: assistant (TestBot)
    [reply to tommy: First queued-one. queue]
    -# Queued
    --- from: user (tommy)
    Second queued-two. queue
    --- from: assistant (TestBot)
    [reply to tommy: Second queued-two. queue]
    -# Queued
    slow-done
    -# *main ⋅ Ns ⋅ N% ⋅ deterministic-v2*
    [reply to tommy: First queued-one. queue]
    -# Queued message sent
    queued one ok
    -# *main ⋅ Ns ⋅ N% ⋅ deterministic-v2*
    [reply to tommy: Second queued-two. queue]
    -# Queued message sent
    queued two ok
    -# *main ⋅ Ns ⋅ N% ⋅ deterministic-v2*"
  `)
  const messages = await twin.discord.thread(thread.id).getMessages()
  const sent = messages.filter((message) => message.content === '-# Queued message sent')
  expect(sent.map((message) => message.message_reference?.message_id)).toEqual([first.id, second.id])
})

test('message delete takes items out of the queue, edit re-queues', async () => {
  const thread = await startSlowThread('Queue edits')
  const user = twin.discord.thread(thread.id).user(TEST_USER_ID)
  const removed = await user.sendMessage({ content: 'Remove me queued-one. queue' })
  const ack = await waitForAck({ threadId: thread.id, messageId: removed.id })
  expect(ack.components ?? []).toEqual([])
  await user.deleteMessage({ messageId: removed.id })
  await waitFor({
    label: 'ack of the deleted message settles',
    check: async () => {
      const messages = await twin.discord.thread(thread.id).getMessages()
      return messages.find((message) => message.id === ack.id && message.content.includes('Removed from queue'))
    },
  })

  const deleted = await user.sendMessage({ content: 'Delete me queued-two. queue' })
  await waitForAck({ threadId: thread.id, messageId: deleted.id })
  await user.deleteMessage({ messageId: deleted.id })

  const edited = await user.sendMessage({
    content: 'Old text. queue',
    attachments: [
      {
        id: '1',
        filename: 'queued-notes.txt',
        size: 12,
        url: `data:text/plain;base64,${Buffer.from('queued file').toString('base64')}`,
        proxy_url: '',
        content_type: 'text/plain',
      },
    ],
  })
  await waitForAck({ threadId: thread.id, messageId: edited.id })
  await user.editMessage({ messageId: edited.id, content: 'New text edited-marker. queue' })

  await waitForBotMessageContaining({ discord: twin.discord, threadId: thread.id, text: 'edited ok' })
  await waitForFooter({ discord: twin.discord, threadId: thread.id, count: 2 })
  expect(await twin.discord.thread(thread.id).text({ showReplies: true })).toMatchInlineSnapshot(`
    "--- from: user (tommy)
    Queue edits slow-marker
    --- from: assistant (TestBot)
    -# *using deterministic-provider/deterministic-v2 ⋅ build*
    [reply to unknown message]
    -# Removed from queue
    [reply to unknown message]
    -# Removed from queue
    --- from: user (tommy)
    New text edited-marker. queue
    [attachment: queued-notes.txt]
    --- from: assistant (TestBot)
    [reply to tommy: New text edited-marker. queue]
    -# Removed from queue
    [reply to tommy: New text edited-marker. queue]
    -# Queued
    slow-done
    -# *main ⋅ Ns ⋅ N% ⋅ deterministic-v2*
    [reply to tommy: New text edited-marker. queue]
    -# Queued message sent
    edited ok
    -# *main ⋅ Ns ⋅ N% ⋅ deterministic-v2*"
  `)
  await expectNever({ threadId: thread.id, text: 'queued one ok' })
  await expectNever({ threadId: thread.id, text: 'queued two ok' })
  // The re-queued prompt keeps the edited message's attachment.
  const messages = await (await server.client()).message.list({ sessionID: bot.store.getState().roots[thread.id]! })
  const requeued = messages.data.find((message) => message.type === 'user' && JSON.stringify(message).includes('edited-marker'))
  expect(JSON.stringify(requeued)).toContain('queued-notes.txt')
})

test('a revoked user cannot replace a queued prompt', async () => {
  const thread = await startSlowThread('Queue before revocation')
  const user = twin.discord.thread(thread.id).user(TEST_USER_ID)
  const queued = await user.sendMessage({ content: 'Original queued-one. queue' })
  await waitForAck({ threadId: thread.id, messageId: queued.id })
  const guild = await bot.discord.guilds.fetch(twin.discord.guildId)
  const deny = await guild.roles.create({ name: 'no-kimaki' })
  const member = { guildId_userId: { guildId: twin.discord.guildId, userId: TEST_USER_ID } }
  onTestFinished(async () => {
    await twin.discord.prisma.guildMember.update({ where: member, data: { roles: '[]' } })
  })
  await twin.discord.prisma.guildMember.update({ where: member, data: { roles: JSON.stringify([deny.id]) } })
  await user.editMessage({ messageId: queued.id, content: 'Replacement edited-marker. queue' })
  await waitForFooter({ discord: twin.discord, threadId: thread.id, count: 2 })
  expect(await twin.discord.thread(thread.id).text({ showReplies: true })).toMatchInlineSnapshot(`
    "--- from: user (tommy)
    Queue before revocation slow-marker
    --- from: assistant (TestBot)
    -# *using deterministic-provider/deterministic-v2 ⋅ build*
    --- from: user (tommy)
    Replacement edited-marker. queue
    --- from: assistant (TestBot)
    [reply to tommy: Replacement edited-marker. queue]
    -# Queued
    slow-done
    -# *main ⋅ Ns ⋅ N% ⋅ deterministic-v2*
    [reply to tommy: Replacement edited-marker. queue]
    -# Queued message sent
    queued one ok
    -# *main ⋅ Ns ⋅ N% ⋅ deterministic-v2*"
  `)
  expect(await twin.discord.thread(thread.id).text()).toContain('queued one ok')
  expect(await twin.discord.thread(thread.id).text()).not.toContain('edited ok')
})

test('/queue and /clear-queue', async () => {
  const thread = await startSlowThread('Slash queue')
  const user = twin.discord.thread(thread.id).user(TEST_USER_ID)
  await user.runSlashCommand({ name: 'queue', options: [{ name: 'message', type: 3, value: 'Slash queued-one' }] })
  await waitForBotMessageContaining({ discord: twin.discord, threadId: thread.id, text: 'position 1' })
  await user.runSlashCommand({ name: 'queue', options: [{ name: 'message', type: 3, value: 'Slash queued-two' }] })
  await waitForBotMessageContaining({ discord: twin.discord, threadId: thread.id, text: 'position 2' })
  await user.runSlashCommand({ name: 'clear-queue', options: [{ name: 'position', type: 4, value: 1 }] })
  await waitForBotMessageContaining({ discord: twin.discord, threadId: thread.id, text: 'queued two ok' })
  await waitForFooter({ discord: twin.discord, threadId: thread.id, count: 2 })
  expect(await twin.discord.thread(thread.id).text({ showReplies: true })).toMatchInlineSnapshot(`
    "--- from: user (tommy)
    Slash queue slow-marker
    --- from: assistant (TestBot)
    -# *using deterministic-provider/deterministic-v2 ⋅ build*
    -# » **tommy:** Slash queued-one
    [reply to TestBot: -# » **tommy:** Slash queued-one]
    -# Removed from queue
    -# » **tommy:** Slash queued-two
    [reply to TestBot: -# » **tommy:** Slash queued-two]
    -# Queued
    -# Cleared 1 queued message
    -# » Slash queued-one
    slow-done
    -# *main ⋅ Ns ⋅ N% ⋅ deterministic-v2*
    [reply to TestBot: -# » **tommy:** Slash queued-two]
    -# Queued message sent
    queued two ok
    -# *main ⋅ Ns ⋅ N% ⋅ deterministic-v2*"
  `)
  await expectNever({ threadId: thread.id, text: 'queued one ok' })
})
