// OpenCode loads agents lazily: user agents missing at startup get their
// /<agent>-agent command when agent.updated arrives.

import fs from 'node:fs'
import path from 'node:path'
import { Routes } from 'discord.js'
import type { DeterministicMatcher } from 'opencode-deterministic-provider'
import { afterAll, beforeAll, expect, test } from 'vitest'

import type { BotHandle } from './main.ts'
import {
  TEST_USER_ID,
  seedProjectChannel,
  startOpencodeTestServer,
  startTestBot,
  startTwin,
  tempDataDir,
  textParts,
  waitForFooter,
  type OpencodeTestServer,
  type TestTwin,
} from './test/harness.ts'

const matchers: DeterministicMatcher[] = [
  { id: 'late', priority: 500, when: { latestUserTextIncludes: 'late-marker' }, then: { parts: textParts('late reply') } },
]

let server: OpencodeTestServer
let twin: TestTwin
let bot: BotHandle
let dataDir: string

beforeAll(async () => {
  dataDir = tempDataDir()
  ;[server, twin] = await Promise.all([startOpencodeTestServer({ matchers, agents: { late: { description: 'Late agent', mode: 'primary' } } }), startTwin()])
  const uncachedDirectory = path.join(server.projectDirectory, 'uncached')
  fs.mkdirSync(uncachedDirectory)
  await seedProjectChannel({ dataDir, channelId: twin.channelId, guildId: twin.discord.guildId, directory: server.projectDirectory })
  await seedProjectChannel({ dataDir, channelId: twin.quietChannelId, guildId: twin.discord.guildId, directory: uncachedDirectory })
  bot = await startTestBot({ dataDir, twin, server })
})

afterAll(async () => {
  await bot?.stop()
  await twin?.stop()
  await server?.stop()
  fs.rmSync(dataDir, { recursive: true, force: true })
})

async function registeredNames() {
  const commands = await twin.discord.getRegisteredCommands()
  return commands.map((command) => command.name)
}

test('agents loaded after startup get their slash commands', async () => {
  // A cold OpenCode has no user agents when the bot first registers commands;
  // agent.updated fires when the catalog finishes loading; the refresh follows it.
  const deadline = Date.now() + 8_000
  while (Date.now() < deadline && !(await registeredNames()).includes('late-agent')) {
    await new Promise((resolve) => setTimeout(resolve, 100))
  }
  expect(await registeredNames()).toContain('late-agent')

  const { discord, channelId } = twin
  const before = new Set((await discord.channel(channelId).getThreads()).map((thread) => thread.id))
  await discord
    .channel(channelId)
    .user(TEST_USER_ID)
    .runSlashCommand({ name: 'late-agent', options: [{ name: 'prompt', type: 3, value: 'Go late-marker' }] })
  const thread = await discord.channel(channelId).waitForThread({ timeout: 8_000, predicate: (found) => !before.has(found.id) })
  await waitForFooter({ discord, threadId: thread.id })
  expect(await discord.thread(thread.id).text()).toMatchInlineSnapshot(`
    "--- from: assistant (TestBot)
    -# » **tommy:** Go late-marker
    -# *using deterministic-provider/deterministic-v2 ⋅ late*
    late reply
    -# *main ⋅ Ns ⋅ Nk tok ⋅ deterministic-v2 ⋅ late*"
  `)
})

test('the footer shows context usage without a preloaded model catalog', async () => {
  const { discord, quietChannelId: channelId } = twin
  // A failed catalog load leaves the event loop without model metadata.
  // Keep the real OpenCode connection available for the turn itself.
  bot.eventLoop.onDisconnect()
  try {
    const content = 'No catalog late-marker'
    await discord.channel(channelId).user(TEST_USER_ID).sendMessage({ content })
    const thread = await discord.channel(channelId).waitForThread({ timeout: 8_000, predicate: (found) => found.name === content })
    await waitForFooter({ discord, threadId: thread.id })
    const text = await discord.thread(thread.id).text()
    expect(text).toMatchInlineSnapshot(`
      "--- from: user (tommy)
      No catalog late-marker
      --- from: assistant (TestBot)
      -# *using deterministic-provider/deterministic-v2 ⋅ build*
      late reply
      -# *main ⋅ Ns ⋅ Nk tok ⋅ deterministic-v2*"
    `)
  } finally {
    const result = await bot.eventLoop.onConnect({ client: await server.client(), reconnect: true, signal: AbortSignal.timeout(10_000) })
    if (result instanceof Error) throw result
  }
})

test('skill changes write only the changed command; the same catalog writes nothing', async () => {
  const skillFile = path.join(server.skillsDirectory, 'demo', 'SKILL.md')
  const skillText = (description: string) => `---\nname: demo\ndescription: ${description}\n---\nDemo.\n`
  const commandsRoute = Routes.applicationGuildCommands(bot.discord.user!.id, twin.discord.guildId)
  const writes: string[] = []
  bot.discord.rest.on('response', (request) => {
    if (request.method !== 'GET' && request.path.startsWith(commandsRoute)) writes.push(request.method)
  })
  const until = async (done: () => Promise<boolean>) => {
    const deadline = Date.now() + 8_000
    while (Date.now() < deadline && !(await done())) await new Promise((resolve) => setTimeout(resolve, 100))
  }
  const demo = async () => (await twin.discord.getRegisteredCommands()).find((command) => command.name === 'demo-skill')

  fs.mkdirSync(path.dirname(skillFile), { recursive: true })
  fs.writeFileSync(skillFile, skillText('Demo skill'))
  await until(async () => Boolean(await demo()))
  expect(writes).toEqual(['POST'])
  const id = (await demo())?.id

  // Changed instructions with the same description: skill.updated, but identical Discord commands.
  const event = new Promise<void>((resolve) => {
    const stop = bot.opencode.subscribe((event) => {
      if (event.type !== 'skill.updated') return
      stop()
      resolve()
    })
  })
  fs.writeFileSync(skillFile, `${skillText('Demo skill')}\nUpdated instructions.\n`)
  await event
  // Let the pass that the event started finish.
  await new Promise((resolve) => setTimeout(resolve, 300))
  expect(writes).toEqual(['POST'])

  // A new description edits the command in place: same ID, no create.
  fs.writeFileSync(skillFile, skillText('Changed demo skill'))
  await until(async () => (await demo())?.description === 'Changed demo skill')
  expect(writes).toEqual(['POST', 'PATCH'])
  expect((await demo())?.id).toBe(id)

  fs.rmSync(path.dirname(skillFile), { recursive: true })
  await until(async () => !(await demo()))
  expect(writes).toEqual(['POST', 'PATCH', 'DELETE'])
})
