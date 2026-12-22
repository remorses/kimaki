// CLI session commands: editors, command, named fork, resume by folder.

import fs from 'node:fs'
import path from 'node:path'
import { execFile } from 'node:child_process'
import os from 'node:os'
import { createRequire } from 'node:module'
import { ChannelType, Events } from 'discord.js'
import { eq } from 'drizzle-orm'
import { promisify } from 'node:util'
import { afterAll, beforeAll, expect, test } from 'vitest'

import { openDb } from './db.ts'
import type { BotHandle } from './main.ts'
import * as schema from './schema.ts'
import { scriptedTurn, seedProjectChannel, startOpencodeTestServer, startTestBot, startTwin, tempDataDir, textParts, waitForFooter, warmUp, type OpencodeTestServer, type TestTwin } from './test/harness.ts'
import { send } from './prompt.ts'

const exec = promisify(execFile)
const dataDir = tempDataDir()
let server: OpencodeTestServer
let twin: TestTwin
let bot: BotHandle

beforeAll(async () => {
  ;[server, twin] = await Promise.all([
    startOpencodeTestServer({
      commands: { review: { template: 'Review this change: $ARGUMENTS' } },
      matchers: [
        { id: 'review', priority: 500, when: { latestUserTextIncludes: 'Review this change: focus --focus security' }, then: { parts: textParts('reviewed with passthrough') } },
        ...scriptedTurn({ marker: 'editor-marker', steps: [{ id: 'edit-write-1', tool: 'write', input: { path: 'edited.txt', content: 'by the agent\n' } }], finalText: 'wrote edited.txt' }),
        ...scriptedTurn({ marker: 'fail-marker', steps: [{ id: 'fail-edit-1', tool: 'edit', input: { path: 'missing.txt', oldString: 'a', newString: 'b' } }], finalText: 'edit failed' }),
      ],
    }),
    startTwin(),
  ])
  await seedProjectChannel({ dataDir, channelId: twin.channelId, guildId: twin.discord.guildId, directory: server.projectDirectory })
  bot = await startTestBot({ dataDir, twin, server })
  await warmUp({ server })
}, 60_000)

afterAll(async () => {
  await bot?.stop()
  await Promise.all([server?.stop(), twin?.stop()])
  fs.rmSync(dataDir, { recursive: true, force: true })
})

function cli(args: string[]) {
  // Options must precede `--`: everything after it is passthrough.
  const separator = args.indexOf('--')
  const withDataDir = separator === -1 ? [...args, '--data-dir', dataDir] : [...args.slice(0, separator), '--data-dir', dataDir, ...args.slice(separator)]
  return exec(process.execPath, ['--import', createRequire(import.meta.url).resolve('tsx'), path.resolve('src/cli.ts'), ...withDataDir], {
    cwd: server.projectDirectory,
    env: { ...process.env, KIMAKI_LOCK_PORT: String(bot.lock.port), KIMAKI_OPENCODE_SERVICE_FILE: server.serviceFile, KIMAKI_DISCORD_REST_URL: twin.discord.restUrl },
  })
}

async function newSession(prompt: string) {
  const started = await send(bot, { channelId: twin.channelId, prompt })
  if (started instanceof Error || !started.sessionId) throw new Error('Expected a session')
  await waitForFooter({ discord: twin.discord, threadId: started.threadId })
  return { threadId: started.threadId, sessionId: started.sessionId }
}

test('session editors lists sessions that wrote a file, skips failed tool calls', async () => {
  const writer = await newSession('editor-marker write')
  // An edit of a missing file fails and must not be recorded.
  await newSession('fail-marker edit')
  const written = await cli(['session', 'editors', 'edited.txt', '--json'])
  const failed = await cli(['session', 'editors', path.join(server.projectDirectory, 'missing.txt')]).catch((error: Error & { code: number }) => error)
  expect(JSON.parse(written.stdout).map((row: { sessionId: string }) => row.sessionId)).toEqual([writer.sessionId])
  expect(failed instanceof Error && failed.code).toBe(1)
})

test('session command, named fork, and resume without a channel use the session folder', async () => {
  const source = await newSession('command-source')
  // Arguments after `--` reach the command template.
  await cli(['session', 'command', 'review', 'focus', '--session', source.sessionId, '--', '--focus', 'security'])
  await waitForFooter({ discord: twin.discord, threadId: source.threadId, count: 2 })
  const forked = JSON.parse((await cli(['session', 'fork', source.sessionId, '--name', 'named fork'])).stdout)
  const resumed = JSON.parse((await cli(['session', 'resume', source.sessionId])).stdout)
  expect(await twin.discord.thread(source.threadId).text()).toMatchInlineSnapshot(`
    "--- from: assistant (TestBot)
    -# » **CLI:** command-source
    -# *using deterministic-provider/deterministic-v2 ⋅ build*
    ok
    -# *main ⋅ Ns ⋅ deterministic-v2*
    -# » **CLI:** /review focus --focus security
    reviewed with passthrough
    -# *main ⋅ Ns ⋅ Nk tok ⋅ deterministic-v2*"
  `)
  expect((await twin.discord.thread(forked.threadId).getChannel())?.name).toBe('named fork')
  expect(resumed.sessionId).toBe(source.sessionId)
  expect(resumed.threadId).not.toBe(source.threadId)
})

test('session resume finds the project channel when SQLite stores a symlink alias', async () => {
  const alias = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'kimaki-alias-')), 'project-link')
  fs.symlinkSync(server.projectDirectory, alias)
  const opened = await openDb({ dataDir, migrate: false })
  if (opened instanceof Error) throw opened
  await opened.db.update(schema.channel_directories).set({ directory: alias }).where(eq(schema.channel_directories.channel_id, twin.channelId))
  opened.close()
  try {
    const source = await newSession('alias-source')
    const resumed = JSON.parse((await cli(['session', 'resume', source.sessionId])).stdout)
    expect(resumed.sessionId).toBe(source.sessionId)
  } finally {
    const restore = await openDb({ dataDir, migrate: false })
    if (restore instanceof Error) throw restore
    await restore.db.update(schema.channel_directories).set({ directory: server.projectDirectory }).where(eq(schema.channel_directories.channel_id, twin.channelId))
    restore.close()
    fs.rmSync(path.dirname(alias), { recursive: true, force: true })
  }
})

test('a deleted project channel is replaced, keeping its settings (#268)', async () => {
  const directory = path.join(server.projectDirectory, 'deleted-channel')
  fs.mkdirSync(directory, { recursive: true })
  const opened = await openDb({ dataDir, migrate: false })
  if (opened instanceof Error) throw opened
  await opened.db.insert(schema.channel_directories).values({ channel_id: twin.quietChannelId, directory, channel_type: 'text', guild_id: twin.discord.guildId })
  await opened.db.insert(schema.channel_models).values({ channel_id: twin.quietChannelId, model_id: 'deterministic-provider/deterministic-v2' })
  opened.close()
  const parentOf = async (threadId: string) => {
    const thread = await twin.discord.thread(threadId).getChannel()
    return thread?.type === ChannelType.PublicThread ? thread.parent_id ?? null : null
  }
  // Deleted in the UI, and the bot saw CHANNEL_DELETE (its cache no longer serves it).
  const deleteChannel = async (channelId: string) => {
    const seen = new Promise<void>((resolve) => {
      const onDelete = (channel: { id: string }) => {
        if (channel.id !== channelId) return
        bot.discord.off(Events.ChannelDelete, onDelete)
        resolve()
      }
      bot.discord.on(Events.ChannelDelete, onDelete)
    })
    await twin.discord.simulateChannelDelete({ channelId })
    await seen
  }

  // send --project: the deleted channel gets a new one before the thread starts.
  await deleteChannel(twin.quietChannelId)
  const started = await send(bot, { project: directory, prompt: 'deleted-channel-source' })
  if (started instanceof Error) throw started
  if (!started.sessionId) throw new Error('Expected a session')
  await waitForFooter({ discord: twin.discord, threadId: started.threadId })
  expect(await twin.discord.thread(started.threadId).text()).toMatchInlineSnapshot(`
    "--- from: assistant (TestBot)
    -# » **CLI:** deleted-channel-source
    -# *using deterministic-provider/deterministic-v2 ⋅ build*
    ok
    -# *main ⋅ Ns ⋅ deterministic-v2*"
  `)
  const first = await parentOf(started.threadId)

  // session resume resolves the channel from the session folder: same recovery.
  await deleteChannel(first!)
  const resumed = JSON.parse((await cli(['session', 'resume', started.sessionId])).stdout)
  const second = await parentOf(resumed.threadId)

  const check = await openDb({ dataDir, migrate: false })
  if (check instanceof Error) throw check
  const rows = await check.db.query.channel_directories.findMany({ where: { directory } })
  const model = await check.db.query.channel_models.findFirst({ where: { channel_id: second! } })
  check.close()
  const [firstChannel, secondChannel] = await Promise.all([twin.discord.channel(first!).getChannel(), twin.discord.channel(second!).getChannel()])
  expect(firstChannel).toBe(null)
  expect(secondChannel?.name).toBe('deleted-channel')
  expect(secondChannel?.type === ChannelType.GuildText && secondChannel.parent_id).toBeTruthy()
  expect([first, second].includes(twin.quietChannelId)).toBe(false)
  expect(rows.map((row) => row.channel_id)).toEqual([second])
  expect(model?.model_id).toBe('deterministic-provider/deterministic-v2')
})
