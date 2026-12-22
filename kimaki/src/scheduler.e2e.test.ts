// Routines end to end (spec 30, Phase 8): `kimaki send --send-at` runs
// one-shot, cron, thread and pre-run routines against the twin and a real
// OpenCode server. Time is a manual clock; nothing waits for real time.

import fs from 'node:fs'
import { git } from './worktrees.ts'
import { afterAll, beforeAll, expect, test } from 'vitest'

import type { BotHandle } from './main.ts'
import { send } from './prompt.ts'
import {
  manualClock,
  schedulingKit,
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

const dataDir = tempDataDir()
const clock = manualClock(Date.parse('2030-01-01T09:00:00Z'))
let server: OpencodeTestServer
let twin: TestTwin
let bot: BotHandle
const { cli, schedule, tick, listTasks, request } = schedulingKit({ suite: () => ({ bot, twin, server }), dataDir, clock })

beforeAll(async () => {
  ;[server, twin] = await Promise.all([startOpencodeTestServer({ matchers: [
    slowTextMatcher({ marker: 'slow-marker', text: 'slow-done', delayMs: 800 }),
    { id: 'report', priority: 50, when: { latestUserTextIncludes: 'Report when done' }, then: { parts: textParts('report ok') } },
  ] }), startTwin()])
  await seedProjectChannel({ dataDir, channelId: twin.channelId, guildId: twin.discord.guildId, directory: server.projectDirectory })
  bot = await startTestBot({ dataDir, twin, server, clock, schedulerIntervalMs: null })
  await warmUp({ server })
}, 60_000)

afterAll(async () => {
  await bot?.stop()
  await Promise.all([server?.stop(), twin?.stop()])
  fs.rmSync(dataDir, { recursive: true, force: true })
})

test('a one-shot routine starts a thread at its time, then is gone', async () => {
  // The real command once; later tests call the same lock-server route directly.
  const task = JSON.parse(await cli(['send', '--channel', twin.channelId, '--prompt', 'Check the deploy once', '--send-at', '2030-01-01T10:00:00Z', '--name', 'Deploy check'])) as { routineId: number; nextRunAt: string }
  expect(task.nextRunAt).toBe('2030-01-01T10:00:00.000Z')
  expect(await tick('2030-01-01T09:59:59Z')).toEqual([])
  const [threadId] = await tick('2030-01-01T10:00:00Z')
  await waitForFooter({ discord: twin.discord, threadId: threadId! })
  expect(await twin.discord.thread(threadId!).text()).toMatchInlineSnapshot(`
    "--- from: assistant (TestBot)
    -# » **routine #1:** Check the deploy once
    -# *using deterministic-provider/deterministic-v2 ⋅ build*
    ok
    -# *main ⋅ Ns ⋅ deterministic-v2*"
  `)
  const thread = (await twin.discord.channel(twin.channelId).getThreads()).find((candidate) => candidate.id === threadId)
  expect(thread?.name).toBe('Deploy check')
  const sessionId = bot.store.getState().roots[threadId!]!
  const info = await (await server.client()).session.get({ sessionID: sessionId })
  expect(info.metadata?.['kimaki']).toMatchObject({ source: 'task', taskId: task.routineId })
  // The instruction entry tells the agent it runs for a task and must not sleep until the next run.
  const entries = await (await server.client()).session.instructions.entry.list({ sessionID: sessionId })
  const text = entries.map((entry) => String(entry.value)).join('\n')
  expect(text.slice(text.indexOf('## routine session'), text.indexOf('## archiving'))).toMatchInlineSnapshot(`
    "## routine session

    This session was started automatically by kimaki routine #1.
    This routine runs once and does not repeat. When your run is done, just stop.
    Do NOT use \`kimaki sleep\` to wait for the next run. Sleeping pins this session and never triggers the next one; each firing of the routine starts a new session on its own.

    "
  `)
  expect((await listTasks()).filter((row) => row.id === task.routineId)).toEqual([])
  // /resume rebuilds the instruction entry: the task section and marker stay, though the row is gone.
  await request('session.resume', { sessionId, channelId: twin.channelId })
  const resumed = await (await server.client()).session.instructions.entry.list({ sessionID: sessionId })
  expect(resumed.map((entry) => String(entry.value)).join('\n')).toContain('started automatically by kimaki routine #1.')
  expect((await (await server.client()).session.get({ sessionID: sessionId })).metadata?.['kimaki']).toMatchObject({ source: 'task', taskId: task.routineId })
})

test('a cron routine fires once per occurrence, in a new thread each time', async () => {
  clock.set(Date.parse('2030-01-01T10:30:00Z'))
  const task = await schedule({ prompt: 'Hourly report', sendAt: '0 * * * *' })
  expect(task.nextRunAt).toBe('2030-01-01T11:00:00.000Z')
  const first = await tick('2030-01-01T11:00:00Z')
  await waitForFooter({ discord: twin.discord, threadId: first[0]! })
  expect(await tick('2030-01-01T11:30:00Z')).toEqual([])
  const second = await tick('2030-01-01T12:00:05Z')
  await waitForFooter({ discord: twin.discord, threadId: second[0]! })
  expect([first.length, second.length]).toEqual([1, 1])
  expect(await twin.discord.thread(second[0]!).text()).toMatchInlineSnapshot(`
    "--- from: assistant (TestBot)
    -# » **routine #2:** Hourly report
    -# *using deterministic-provider/deterministic-v2 ⋅ build*
    ok
    -# *main ⋅ Ns ⋅ deterministic-v2*"
  `)
  expect((await listTasks()).find((row) => row.id === task.routineId)).toMatchObject({ status: 'planned', nextRunAt: '2030-01-01T13:00:00.000Z' })
  await request('task.delete', { id: task.routineId })
})

test('a routine for an existing thread prompts that thread, with or without . queue', async () => {
  const started = await send(bot, { channelId: twin.channelId, prompt: 'Thread for a reminder' })
  if (started instanceof Error) throw started
  await waitForFooter({ discord: twin.discord, threadId: started.threadId })
  await request('send', { threadId: started.threadId, prompt: 'Reminder: check the logs', sendAt: '2030-01-01T14:00:00Z' })
  await request('send', { threadId: started.threadId, prompt: 'Then summarize them. queue', sendAt: '2030-01-01T15:00:00Z' })
  expect(await tick('2030-01-01T14:00:00Z')).toEqual([])
  await waitForFooter({ discord: twin.discord, threadId: started.threadId, count: 2 })
  expect(await tick('2030-01-01T15:00:00Z')).toEqual([])
  await waitForFooter({ discord: twin.discord, threadId: started.threadId, count: 3 })
  expect(await twin.discord.thread(started.threadId).text()).toMatchInlineSnapshot(`
    "--- from: assistant (TestBot)
    -# » **CLI:** Thread for a reminder
    -# *using deterministic-provider/deterministic-v2 ⋅ build*
    ok
    -# *main ⋅ Ns ⋅ deterministic-v2*
    -# » **routine #3:** Reminder: check the logs
    ok
    -# *main ⋅ Ns ⋅ deterministic-v2*
    -# » **routine #4:** Then summarize them
    ok
    -# *main ⋅ Ns ⋅ deterministic-v2*"
  `)
})

test('--pre-run: a failing command skips the run, output is appended to the prompt', async () => {
  clock.set(Date.parse('2030-01-01T15:00:00Z'))
  const skipped = await schedule({ prompt: 'Skipped task', sendAt: '2030-01-01T16:00:00Z', preRun: 'echo nothing to do; exit 3' })
  const ran = await schedule({ prompt: 'Summarize the new issues', sendAt: '2030-01-01T16:00:00Z', preRun: 'echo issue 42 is new' })
  const created = await tick('2030-01-01T16:00:00Z')
  expect(created.length).toBe(1)
  await waitForFooter({ discord: twin.discord, threadId: created[0]! })
  expect(await twin.discord.thread(created[0]!).text()).toMatchInlineSnapshot(`
    "--- from: assistant (TestBot)
    -# » **routine #6:** Summarize the new issues
    -# **Pre-run command output**
    -# issue 42 is new
    -# *using deterministic-provider/deterministic-v2 ⋅ build*
    ok
    -# *main ⋅ Ns ⋅ deterministic-v2*"
  `)
  // A skipped one-shot is done too, like V1.
  expect((await listTasks()).filter((row) => row.id === skipped.routineId || row.id === ran.routineId)).toEqual([])
})

test('recurring worktree routines get a fresh checkout on every run', async () => {
  for (const args of [['config', 'user.name', 'Test'], ['config', 'user.email', 'test@example.com'], ['commit', '--allow-empty', '-qm', 'initial']]) {
    const result = await git({ directory: server.projectDirectory, args })
    if (result instanceof Error) throw result
  }
  const task = await schedule({ prompt: 'Isolated recurring report', worktree: 'report', baseBranch: 'main', sendAt: '0 * * * *' })
  const first = await tick('2030-01-01T17:00:00Z')
  await waitForFooter({ discord: twin.discord, threadId: first[0]! })
  const second = await tick('2030-01-01T18:00:00Z')
  await waitForFooter({ discord: twin.discord, threadId: second[0]! })
  const normalize = (text: string) => text.replace(/report-[a-f0-9]{8}/g, 'report-ID')
  expect(normalize(await twin.discord.thread(first[0]!).text())).toMatchInlineSnapshot(`
    "--- from: assistant (TestBot)
    -# » **routine #7:** Isolated recurring report
    -# *using deterministic-provider/deterministic-v2 ⋅ build*
    ok
    -# *report-ID ⋅ opencode/kimaki-report-ID ⋅ Ns ⋅ deterministic-v2*"
  `)
  expect(normalize(await twin.discord.thread(second[0]!).text())).toMatchInlineSnapshot(`
    "--- from: assistant (TestBot)
    -# » **routine #7:** Isolated recurring report
    -# *using deterministic-provider/deterministic-v2 ⋅ build*
    ok
    -# *report-ID ⋅ opencode/kimaki-report-ID ⋅ Ns ⋅ deterministic-v2*"
  `)
  const client = await server.client()
  const directories = await Promise.all([first[0]!, second[0]!].map(async (threadId) => (await client.session.get({ sessionID: bot.store.getState().roots[threadId]! })).location.directory))
  expect(new Set(directories).size).toBe(2)
  expect(directories.every((directory) => directory !== server.projectDirectory)).toBe(true)
  await request('task.delete', { id: task.routineId })
})

// Without --allow-concurrency a thread routine waits until the thread is idle, then runs at once.
test('a . queue routine with --allow-concurrency that fires while its thread is busy waits in the queue, then gets its reply', async () => {
  const started = await send(bot, { channelId: twin.channelId, prompt: 'Long work slow-marker' })
  if (started instanceof Error) throw started
  await waitForBotMessageContaining({ discord: twin.discord, threadId: started.threadId, text: '*using ' })
  await request('send', { threadId: started.threadId, prompt: 'Report when done. queue', sendAt: '2030-01-01T19:00:00Z', allowConcurrency: true })
  expect(await tick('2030-01-01T19:00:00Z')).toEqual([])
  await waitForFooter({ discord: twin.discord, threadId: started.threadId, count: 2 })
  expect(await twin.discord.thread(started.threadId).text({ showReplies: true })).toMatchInlineSnapshot(`
    "--- from: assistant (TestBot)
    -# » **CLI:** Long work slow-marker
    -# *using deterministic-provider/deterministic-v2 ⋅ build*
    -# » **routine #8:** Report when done
    slow-done
    -# *main ⋅ Ns ⋅ Nk tok ⋅ deterministic-v2*
    [reply to TestBot: -# » **routine #8:** Report when done]
    -# Queued message sent
    report ok
    -# *main ⋅ Ns ⋅ Nk tok ⋅ deterministic-v2*"
  `)
})
