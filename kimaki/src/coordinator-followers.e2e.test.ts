// Followed threads are checked on Discord when a run ends: a user who left the thread, or whom
// `kimaki thread remove-user` took out, no longer counts as a reader. The note wakes the
// coordinator with <user-left-thread>, and `kimaki session wait` prints the same block.

import fs from 'node:fs'
import path from 'node:path'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { afterAll, beforeAll, expect, test } from 'vitest'

import type { BotHandle } from './main.ts'
import { send } from './prompt.ts'
import {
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

const exec = promisify(execFile)
let server: OpencodeTestServer
let twin: TestTwin
let bot: BotHandle
const dataDir = tempDataDir()

beforeAll(async () => {
  twin = await startTwin()
  server = await startOpencodeTestServer({
    matchers: [
      { id: 'hello', priority: 100, when: { latestUserTextIncludes: 'hello-marker' }, then: { parts: textParts('Hello from the coordinator.') } },
      { id: 'job', priority: 100, when: { latestUserTextIncludes: 'job-marker' }, then: { parts: textParts('Job done.') } },
      // The role text quotes the tag without attributes: only a real note has threadID.
      { id: 'woken-left', priority: 300, when: { latestUserTextRegex: '<session-finished[^>]*wake="true">[\\s\\S]*<user-left-thread threadID=' }, then: { parts: textParts('Reported the job to the user.') } },
    ],
  })
  await seedProjectChannel({ dataDir, channelId: twin.channelId, guildId: twin.discord.guildId, directory: server.projectDirectory })
  await warmUp({ server })
  bot = await startTestBot({ dataDir, twin, server, coordinator: true })
}, 60_000)

afterAll(async () => {
  await bot?.stop()
  await twin?.stop()
  await server?.stop()
  fs.rmSync(dataDir, { recursive: true, force: true })
})

function cli(args: string[]) {
  return exec(process.execPath, ['--import', 'tsx', path.resolve('src/cli.ts'), ...args, '--data-dir', dataDir], {
    env: { ...process.env, KIMAKI_LOCK_PORT: String(bot.lock.port), KIMAKI_OPENCODE_SERVICE_FILE: server.serviceFile, KIMAKI_DISCORD_REST_URL: twin.discord.restUrl },
  })
}

// Synthetic notes of the coordinator: in its history (oldest first), then pending in its inbox.
async function coordinatorNotes(sessionID: string): Promise<{ history: string[]; pending: string[] }> {
  const client = await server.client()
  const [messages, inbox] = await Promise.all([client.message.list({ sessionID, order: 'desc', limit: 30 }), client.session.inbox.list({ sessionID })])
  return {
    history: [...messages.data].reverse().flatMap((message) => (message.type === 'synthetic' ? [message.text] : [])),
    pending: inbox.flatMap((item) => (item.type === 'synthetic' ? [item.payload.text] : [])),
  }
}

const isNoteOf = (threadId: string) => (text: string) => text.startsWith('<session-finished') && text.includes(threadId)

function stable(note: string, threadId: string): string {
  return note
    .replaceAll(threadId, 'worker-thread')
    .replace(/ses_\w+/g, 'ses_worker')
    .replace(/ context="[^"]+"/, ' context="N tokens"')
    .replace(/ duration="[^"]+"/, ' duration="Ns"')
    .replace(/ ended="[^"]+"/, ' ended="T"')
}

// A worker the coordinator started with --user, finished, its silent note (user still a member) pending.
async function followedWorker({ root, name, prompt }: { root: string; name: string; prompt: string }) {
  const started = await send(bot, { channelId: twin.channelId, name, prompt, user: [TEST_USER_ID], parentSessionId: root, senderSessionId: root })
  if (started instanceof Error) throw started
  await waitForFooter({ discord: twin.discord, threadId: started.threadId })
  const note = await waitFor({ label: `silent note of ${name}`, check: async () => (await coordinatorNotes(root)).pending.find(isNoteOf(started.threadId)) ?? null })
  expect(note).toContain('wake="false"')
  expect(note).toContain('<shown-to-user')
  return { threadId: started.threadId, sessionId: started.sessionId! }
}

test('a user who left a followed thread: the next note wakes the coordinator with <user-left-thread>', async () => {
  const { discord, channelId } = twin
  await discord.channel(channelId).user(TEST_USER_ID).sendMessage({ content: 'Say hi hello-marker' })
  await waitForFooter({ discord, threadId: channelId })
  const root = bot.store.getState().roots[channelId]!
  const worker = await followedWorker({ root, name: 'Followed task', prompt: 'job-marker first' })

  await discord.thread(worker.threadId).user(TEST_USER_ID).leaveThread()
  const followUp = await send(bot, { threadId: worker.threadId, prompt: 'job-marker second', senderSessionId: root })
  if (followUp instanceof Error) throw followUp
  await waitForFooter({ discord, threadId: channelId, count: 2 })

  expect(await discord.channel(channelId).text()).toMatchInlineSnapshot(`
    "--- from: user (tommy)
    Say hi hello-marker
    --- from: assistant (TestBot)
    -# *using deterministic-provider/deterministic-v2 ⋅ build*
    -# Coordinator mode is on: this channel is one session that starts and manages project threads for you. Use /new-session for a thread without it. Turn it off with /toggle-coordinator or start kimaki with \`--coordinator false\`.
    Hello from the coordinator.
    -# *main ⋅ Ns ⋅ N% ⋅ deterministic-v2*
    Reported the job to the user.
    -# *main ⋅ Ns ⋅ N% ⋅ deterministic-v2*"
  `)
  const note = (await coordinatorNotes(root)).history.filter(isNoteOf(worker.threadId)).at(-1) ?? ''
  expect(stable(note, worker.threadId)).toMatchInlineSnapshot(`
    "<session-finished sessionID="ses_worker" threadID="worker-thread" state="completed" title="Followed task" context="N tokens" duration="Ns" ended="T" prompt="yours" wake="true">
    Job done.
    More: kimaki session read ses_worker
    <user-left-thread threadID="worker-thread">
    The user is no longer a member of this thread: they did not read this answer in Discord and get it only from you. Report it to them in a few plain sentences, with the thread link <#worker-thread> once.
    </user-left-thread>
    </session-finished>"
  `)
})

test('kimaki thread remove-user takes the user out: session wait output and the note say they left', async () => {
  const { discord, channelId } = twin
  const root = bot.store.getState().roots[channelId]!
  const worker = await followedWorker({ root, name: 'Removed task', prompt: 'job-marker third' })

  const removed = await cli(['thread', 'remove-user', worker.threadId, '--user', `<@${TEST_USER_ID}>`])
  expect(removed.stdout.replace(worker.threadId, 'worker-thread')).toMatchInlineSnapshot(`
    "{"threadId":"worker-thread","userId":"200000000000000001","removed":true}
    "
  `)
  expect(await discord.thread(worker.threadId).getMemberIds()).not.toContain(TEST_USER_ID)

  const followUp = await send(bot, { threadId: worker.threadId, prompt: 'job-marker fourth', senderSessionId: root })
  if (followUp instanceof Error) throw followUp
  await waitForFooter({ discord, threadId: worker.threadId, count: 2 })
  const waited = await cli(['session', 'wait', worker.sessionId])
  expect(stable(waited.stdout.slice(waited.stdout.lastIndexOf('Job done.')), worker.threadId)).toMatchInlineSnapshot(`
    "Job done.

    Only prompts and final answers are shown. Every tool call and the reasoning: kimaki session read ses_worker --thinking

    <user-left-thread threadID="worker-thread">
    The user is no longer a member of this thread: they did not read this answer in Discord and get it only from you. Report it to them in a few plain sentences, with the thread link <#worker-thread> once.
    </user-left-thread>

    "
  `)

  await waitForFooter({ discord, threadId: channelId, count: 3 })
  const note = (await coordinatorNotes(root)).history.filter(isNoteOf(worker.threadId)).at(-1) ?? ''
  expect(note).toContain('wake="true"')
  expect(note).toContain(`<user-left-thread threadID="${worker.threadId}">`)
})
