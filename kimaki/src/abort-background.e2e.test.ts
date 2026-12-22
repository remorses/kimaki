import fs from 'node:fs'
import http from 'node:http'
import path from 'node:path'
import type { ServerResponse } from 'node:http'
import type { DeterministicMatcher } from 'opencode-deterministic-provider'
import { afterAll, beforeAll, expect, test } from 'vitest'

import type { BotHandle } from './main.ts'
import { runLockRoute } from './lock-routes.ts'
import {
  TEST_USER_ID,
  scriptedTurn,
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

let server: OpencodeTestServer
let twin: TestTwin
let bot: BotHandle
let dataDir: string
let gate: http.Server
const requested = Promise.withResolvers<ServerResponse>()
const disconnected = Promise.withResolvers<void>()
const childRequested = Promise.withResolvers<void>()
const releaseChild = Promise.withResolvers<void>()
const releaseParent = Promise.withResolvers<void>()
const releaseDetached = Promise.withResolvers<void>()
let abortingParent = false
let abortingDetached = false

beforeAll(async () => {
  gate = http.createServer((_request, response) => {
    requested.resolve(response)
    response.on('close', () => disconnected.resolve())
  })
  await new Promise<void>((resolve) => gate.listen(0, '127.0.0.1', resolve))
  const address = gate.address()
  if (!address || typeof address === 'string') throw new Error('No gate address')
  const matchers: DeterministicMatcher[] = [
    slowTextMatcher({ marker: 'scope-abort-marker', text: 'Root was not aborted', delayMs: 2_500 }),
    ...scriptedTurn({
      marker: 'detached-abort-marker',
      steps: [{
        id: 'start-detached',
        tool: 'execute',
        input: {
          code: `return await (await fetch("http://127.0.0.1:${address.port}")).text()`,
          background: true,
          description: 'Wait for controlled background result',
        },
      }],
      finalText: 'Background work started',
    }),
    ...scriptedTurn({
      marker: 'parent-abort-marker',
      steps: [{ id: 'start-child', tool: 'subagent', input: { agent: 'general', description: 'Background verification', prompt: 'blocked-child-marker', background: true } }],
      finalText: 'Child work started',
    }),
    { id: 'continued', priority: 500, when: { latestUserTextIncludes: 'after-abort-marker' }, then: { parts: textParts('New work runs') } },
    { id: 'cleanup', priority: 500, when: { latestUserTextIncludes: 'cleanup-abort-marker' }, then: { parts: textParts('Cleanup ready') } },
  ]
  dataDir = tempDataDir()
  ;[server, twin] = await Promise.all([startOpencodeTestServer({
    matchers,
    fullCodeMode: true,
    beforeModelResponse: async (request) => {
      if (abortingParent && request.raw.includes('parent-abort-marker')) await releaseParent.promise
      if (abortingDetached && request.raw.includes('detached-abort-marker')) await releaseDetached.promise
      if (!request.latestUserText.includes('blocked-child-marker')) return
      childRequested.resolve()
      await releaseChild.promise
    },
  }), startTwin()])
  await seedProjectChannel({ dataDir, channelId: twin.channelId, guildId: twin.discord.guildId, directory: server.projectDirectory })
  await warmUp({ server })
  bot = await startTestBot({ dataDir, twin, server })
})

test('CLI abort of a btw stops its shells without stopping the root; slash abort also finds idle btws', async () => {
  const { discord, channelId } = twin
  const existing = new Set((await discord.channel(channelId).getThreads()).map((thread) => thread.id))
  await discord.channel(channelId).user(TEST_USER_ID).sendMessage({ content: 'Start scope-abort-marker' })
  const thread = await discord.channel(channelId).waitForThread({ timeout: 8_000, predicate: (candidate) => !existing.has(candidate.id) })
  await waitForBotMessageContaining({ discord, threadId: thread.id, text: '*using ' })
  const client = await server.client()
  await discord.thread(thread.id).user(TEST_USER_ID).sendMessage({ content: 'after-abort-marker. btw' })
  await waitForBotMessageContaining({ discord, threadId: thread.id, text: 'New work runs' })
  const btw = Object.entries(bot.store.getState().btws).find(([, id]) => id === thread.id)![0]
  const location = { directory: server.projectDirectory }
  const first = await client.shell.create({ command: 'tail -f /dev/null', metadata: { sessionID: btw }, location })
  const stopped = await runLockRoute(bot, { route: 'session.abort', input: { sessionId: btw }, signal: AbortSignal.timeout(10_000) })
  await waitForFooter({ discord, threadId: thread.id })
  expect(await discord.thread(thread.id).text()).toMatchInlineSnapshot(`
    "--- from: user (tommy)
    Start scope-abort-marker
    --- from: assistant (TestBot)
    -# *using deterministic-provider/deterministic-v2 ⋅ build*
    --- from: user (tommy)
    after-abort-marker. btw
    --- from: assistant (TestBot)
    New work runs
    Root was not aborted
    -# *main ⋅ Ns ⋅ Nk tok ⋅ deterministic-v2*"
  `)
  expect(stopped).not.toBeInstanceOf(Error)
  expect((await client.shell.list({ location })).data.some((shell) => shell.id === first.data.id)).toBe(false)
  expect(await discord.thread(thread.id).text()).toContain('Root was not aborted')
  const second = await client.shell.create({ command: 'tail -f /dev/null', metadata: { sessionID: btw }, location })
  await discord.thread(thread.id).user(TEST_USER_ID).runSlashCommand({ name: 'abort' })
  await waitForBotMessageContaining({ discord, threadId: thread.id, text: 'Request **aborted**' })
  expect((await client.shell.list({ location })).data.some((shell) => shell.id === second.data.id)).toBe(false)
  const repeated = await runLockRoute(bot, { route: 'session.abort', input: { threadId: thread.id }, signal: AbortSignal.timeout(10_000) })
  expect(repeated).not.toBeInstanceOf(Error)
})

afterAll(async () => {
  releaseChild.resolve()
  releaseParent.resolve()
  releaseDetached.resolve()
  gate?.closeAllConnections()
  await new Promise<void>((resolve) => gate?.close(() => resolve()))
  await bot?.stop()
  await twin?.stop()
  await server?.stop()
  fs.rmSync(dataDir, { recursive: true, force: true })
})

test('/abort cancels detached Code Mode work before its result can wake the idle root', async () => {
  const { discord, channelId } = twin
  const existing = new Set((await discord.channel(channelId).getThreads()).map((thread) => thread.id))
  await discord.channel(channelId).user(TEST_USER_ID).sendMessage({ content: 'Start detached-abort-marker' })
  const thread = await discord.channel(channelId).waitForThread({ timeout: 8_000, predicate: (candidate) => !existing.has(candidate.id) })
  await waitForFooter({ discord, threadId: thread.id })
  const response = await requested.promise
  const client = await server.client()
  const sessionID = bot.store.getState().roots[thread.id]!
  expect((await client.experimental.job.list({ sessionID })).some((job) => job.kind === 'codemode' && job.status === 'running')).toBe(true)
  abortingDetached = true
  await discord.thread(thread.id).user(TEST_USER_ID).runSlashCommand({ name: 'abort' })
  await waitForBotMessageContaining({ discord, threadId: thread.id, text: 'Request **aborted**' })
  expect(await discord.thread(thread.id).text()).toMatchInlineSnapshot(`
    "--- from: user (tommy)
    Start detached-abort-marker
    --- from: assistant (TestBot)
    -# *using deterministic-provider/deterministic-v2 ⋅ build*
    -# ┣ execute _Wait for controlled background result_

    Background work started
    -# *main ⋅ Ns ⋅ Nk tok ⋅ deterministic-v2*
    -# Request **aborted**"
  `)
  // The job, its pending notice and its execution are all gone at the acknowledgement.
  expect(await client.experimental.job.list({ sessionID, descendants: true })).toEqual([])
  expect(await client.session.inbox.list({ sessionID })).toEqual([])
  expect((await client.session.active())[sessionID]).toBeUndefined()
  releaseDetached.resolve()
  await disconnected.promise
  response.end('This stale result must not wake the root')
  const requests = server.model.requests.length
  await discord.thread(thread.id).user(TEST_USER_ID).sendMessage({ content: 'after-abort-marker' })
  await waitForFooter({ discord, threadId: thread.id, count: 2 })
  expect(await discord.thread(thread.id).text()).toContain('New work runs')
  expect(server.model.requests.slice(requests).map((request) => request.latestUserText.split('\n')[0])).toEqual(['after-abort-marker'])
})

test('/abort discovers a background child outside the rendered view and leaves another thread alone', async () => {
  const { discord, channelId } = twin
  const existing = new Set((await discord.channel(channelId).getThreads()).map((thread) => thread.id))
  await discord.channel(channelId).user(TEST_USER_ID).sendMessage({ content: 'Start parent-abort-marker' })
  const thread = await discord.channel(channelId).waitForThread({ timeout: 8_000, predicate: (candidate) => !existing.has(candidate.id) })
  await waitForFooter({ discord, threadId: thread.id })
  await childRequested.promise
  const client = await server.client()
  const sessionID = bot.store.getState().roots[thread.id]!
  const child = (await client.session.list({ parentID: sessionID })).data[0]!
  // A cold view is not an authoritative list of the session's work.
  bot.store.setState((state) => ({ threads: { ...state.threads, [thread.id]: { ...state.threads[thread.id]!, children: {} } } }))
  const other = await client.session.create({ location: { directory: server.projectDirectory } })
  const shell = await client.shell.create({ command: 'tail -f /dev/null', metadata: { sessionID: other.id }, location: { directory: server.projectDirectory } })
  abortingParent = true
  await discord.thread(thread.id).user(TEST_USER_ID).runSlashCommand({ name: 'abort' })
  await waitForBotMessageContaining({ discord, threadId: thread.id, text: 'Request **aborted**' })
  expect(await discord.thread(thread.id).text()).toMatchInlineSnapshot(`
    "--- from: user (tommy)
    Start parent-abort-marker
    --- from: assistant (TestBot)
    -# *using deterministic-provider/deterministic-v2 ⋅ build*
    -# ┣ general **Background verification** (background)

    Child work started
    -# *main ⋅ Ns ⋅ Nk tok ⋅ deterministic-v2 ⋅ 1 bg task*
    -# Request **aborted**"
  `)
  expect((await client.session.active())[child.id]).toBeUndefined()
  expect(await client.experimental.job.list({ sessionID, descendants: true })).toEqual([])
  expect((await client.shell.get({ id: shell.data.id, location: { directory: server.projectDirectory } })).data.status).toBe('running')
  await client.shell.remove({ id: shell.data.id, location: { directory: server.projectDirectory } })
  releaseChild.resolve()
  releaseParent.resolve()
})

test('/abort stops shells in an older cwd, skips a deleted btw and keeps Kimaki notes', async () => {
  const { discord, channelId } = twin
  const existing = new Set((await discord.channel(channelId).getThreads()).map((thread) => thread.id))
  await discord.channel(channelId).user(TEST_USER_ID).sendMessage({ content: 'Start cleanup-abort-marker' })
  const thread = await discord.channel(channelId).waitForThread({ timeout: 8_000, predicate: (candidate) => !existing.has(candidate.id) })
  await waitForFooter({ discord, threadId: thread.id })
  const client = await server.client()
  const sessionID = bot.store.getState().roots[thread.id]!
  await discord.thread(thread.id).user(TEST_USER_ID).sendMessage({ content: 'after-abort-marker. btw' })
  await waitForBotMessageContaining({ discord, threadId: thread.id, text: 'New work runs' })
  const btw = Object.entries(bot.store.getState().btws).find(([, id]) => id === thread.id)![0]
  await client.session.wait({ sessionID: btw })
  // Deleted in OpenCode, still bound in Kimaki.
  await client.session.remove({ sessionID: btw })
  const location = { directory: server.projectDirectory }
  const shell = await client.shell.create({ command: 'tail -f /dev/null', metadata: { sessionID }, location })
  const moved = path.join(server.projectDirectory, 'moved-cwd')
  fs.mkdirSync(moved, { recursive: true })
  await client.session.move({ sessionID, directory: moved, delivery: 'steer' })
  await client.session.wait({ sessionID })
  expect((await client.session.get({ sessionID })).location.directory.endsWith('moved-cwd')).toBe(true)
  await client.session.synthetic({ sessionID, text: 'coordinator history', description: 'worker finished', metadata: { source: 'kimaki-session' }, resume: false })
  await client.session.prompt({ sessionID, text: 'thread note', delivery: 'steer', resume: false, metadata: { note: true } })
  await discord.thread(thread.id).user(TEST_USER_ID).runSlashCommand({ name: 'abort' })
  await waitForBotMessageContaining({ discord, threadId: thread.id, text: 'Request **aborted**' })
  expect((await discord.thread(thread.id).text()).replace(fs.realpathSync(moved), '<moved>')).toMatchInlineSnapshot(`
    "--- from: user (tommy)
    Start cleanup-abort-marker
    --- from: assistant (TestBot)
    -# *using deterministic-provider/deterministic-v2 ⋅ build*
    Cleanup ready
    -# *main ⋅ Ns ⋅ Nk tok ⋅ deterministic-v2*
    --- from: user (tommy)
    after-abort-marker. btw
    --- from: assistant (TestBot)
    New work runs
    -# Working directory changed to <moved>
    -# » **user:** thread note
    -# Request **aborted**"
  `)
  expect((await client.shell.list({ location })).data.some((item) => item.id === shell.data.id && item.status === 'running')).toBe(false)
  const inbox = await client.session.inbox.list({ sessionID })
  expect(inbox.flatMap((item) => (item.type === 'user' || item.type === 'synthetic' ? [item.payload.text] : []))).toEqual(['coordinator history', 'thread note'])
})

test('a disconnected service reports an incomplete stop instead of success', async () => {
  const threadId = Object.keys(bot.store.getState().roots)[0]!
  await server.kill()
  const result = await runLockRoute(bot, { route: 'session.abort', input: { threadId }, signal: AbortSignal.timeout(10_000) })
  expect(result).toBeInstanceOf(Error)
  if (!(result instanceof Error)) throw new Error('Abort claimed success while disconnected')
  expect(result.message).toContain('abort incomplete')
})
