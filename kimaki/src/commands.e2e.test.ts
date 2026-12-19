// Slash command registration and the dynamic commands built from the
// OpenCode catalog: /<agent>-agent, /<cmd>-cmd, /<skill>-skill, and
// /queue-command. MCP prompts get no slash command; they run as messages.

import fs from 'node:fs'
import path from 'node:path'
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

function reply(marker: string, text: string): DeterministicMatcher {
  return { id: marker, priority: 500, when: { latestUserTextIncludes: marker }, then: { parts: textParts(text) } }
}

const matchers: DeterministicMatcher[] = [
  slowTextMatcher({ marker: 'slow-marker', text: 'slow-done', delayMs: 2_000 }),
  reply('plan-marker', 'plan reply'),
  reply('build-marker', 'build reply'),
  reply('hello-template', 'command reply'),
  reply('skill-marker', 'skill reply'),
  reply('mcp-marker', 'mcp reply'),
  reply('queued-template', 'queued command reply'),
]

let server: OpencodeTestServer
let twin: TestTwin
let bot: BotHandle
let dataDir: string

beforeAll(async () => {
  dataDir = tempDataDir()
  ;[server, twin] = await Promise.all([
    startOpencodeTestServer({
      matchers,
      commands: {
        hello: { template: 'hello-template $ARGUMENTS', description: 'Say hello' },
        later: { template: 'queued-template $ARGUMENTS', description: 'Runs later' },
      },
      mcp: { servers: { fake: { type: 'local', command: [process.execPath, path.join(import.meta.dirname, 'test', 'fake-mcp-server.ts')] } } },
    }),
    startTwin(),
  ])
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

test('the bot registers exactly the static and catalog commands in the guild', async () => {
  const commands = await twin.discord.getRegisteredCommands()
  expect(commands.map((command) => `/${command.name}: ${command.description}`)).toMatchInlineSnapshot(`
    [
      "/abort: Stop the current run and clear the queue",
      "/accounts: Show saved OAuth logins: email, active account, fallback blocks, expired tokens",
      "/agent: Set the agent for this session or channel",
      "/automation-cmd: create an automation, or list, pause, resume and delete this project's automations",
      "/browser-skill: Use the in-app browser: open and read pages, click and fill forms, take screenshots, check console a",
      "/btw: Ask a side question: a fork answers here as a reply, the current run continues",
      "/build-agent: The default agent. Executes tools based on configured permissions.",
      "/clear-queue: Remove queued messages",
      "/command: Run any OpenCode command in this project",
      "/compact: Compact the session context by summarizing the history",
      "/context-usage: Show token usage, context window percentage and whether the session is working",
      "/cwd: Show or change this session working directory",
      "/diff: Show the git diff as a shareable URL",
      "/fork: Fork the session from a past user message",
      "/fork-subagent: Fork a subagent task session into a new thread",
      "/goal-cmd: keep working until an objective is met [pause|resume|clear]",
      "/hello-cmd: Say hello",
      "/later-cmd: Runs later",
      "/login: Connect an OpenCode provider",
      "/mcp: List MCP servers and connect or disconnect them",
      "/merge-worktree: Merge this worktree into a local branch",
      "/model: Set the model for this session, channel or all channels",
      "/model-variant: Change the thinking level of the current model",
      "/new-session: Start a new OpenCode session",
      "/new-worktree: Start an isolated Git worktree session; fork context when used in a thread",
      "/opencode-skill: Use this skill for any question about OpenCode itself, including how OpenCode works, using or config",
      "/plan-agent: Read-only agent for exploring the codebase and planning work before implementation.",
      "/queue: Send a message after the current run finishes",
      "/queue-command: Queue an OpenCode command to run after the current run finishes",
      "/redo: Redo the previously undone turn",
      "/report-skill: Use when the user wants to report an opencode issue or bug. Collect standard diagnostics, add user-s",
      "/reset-coordinator: Reset the context of this channel: the next message starts a fresh coordinator session",
      "/resume: Resume an existing OpenCode session in a new thread",
      "/review-cmd: review changes [commit|branch|pr], defaults to uncommitted",
      "/routines: List routines, run one now, or delete it",
      "/session-id: Show the OpenCode session ID of this thread and how to open it in OpenCode",
      "/skill: Run any OpenCode skill in this project",
      "/toggle-coordinator: Turn coordinator mode on or off: one long session in this channel that starts threads",
      "/transcription-key: Set the OpenAI or Gemini API key for voice transcription and speech",
      "/undo: Undo the last turn (file changes are kept)",
      "/verbosity: Set what the bot shows in this channel",
      "/worktrees: List worktrees, delete a safe checkout, or toggle automatic worktrees",
    ]
  `)
  expect(await twin.discord.getRegisteredCommands({ guildId: null })).toEqual([])
})

test('/skill and /command run catalog entries through project autocomplete', async () => {
  const { discord, channelId } = twin
  const thread = await newThread(() => discord.channel(channelId).user(TEST_USER_ID).sendMessage({ content: 'Catalog picker thread' }))
  await waitForFooter({ discord, threadId: thread.id })
  const user = discord.thread(thread.id).user(TEST_USER_ID)
  expect(await user.autocomplete({ name: 'skill', options: [{ name: 'name', type: 3, value: 'openc' }], focused: 'name' }))
    .toEqual([expect.objectContaining({ value: 'opencode' })])
  await user.runSlashCommand({ name: 'skill', options: [{ name: 'name', type: 3, value: 'opencode' }, { name: 'arguments', type: 3, value: 'explain skill-marker' }] })
  await waitForFooter({ discord, threadId: thread.id, count: 2 })
  expect(await user.autocomplete({ name: 'command', options: [{ name: 'name', type: 3, value: 'hel' }], focused: 'name' }))
    .toEqual([{ name: '/hello - Say hello', value: 'hello' }])
  await user.runSlashCommand({ name: 'command', options: [{ name: 'name', type: 3, value: 'hello' }, { name: 'arguments', type: 3, value: 'world' }] })
  await waitForFooter({ discord, threadId: thread.id, count: 3 })
  expect(await discord.thread(thread.id).text()).toMatchInlineSnapshot(`
    "--- from: user (tommy)
    Catalog picker thread
    --- from: assistant (TestBot)
    -# *using deterministic-provider/deterministic-v2 ⋅ build*
    ok
    -# *main ⋅ Ns ⋅ deterministic-v2*
    -# » **tommy:** /opencode explain skill-marker
    skill reply
    -# *main ⋅ Ns ⋅ N% ⋅ deterministic-v2*
    -# » **tommy:** /hello world
    command reply
    -# *main ⋅ Ns ⋅ N% ⋅ deterministic-v2*"
  `)
})

function hideIds(text: string): string {
  return text.replace(/<#\d+>/g, '<#THREAD>')
}

async function newThread(send: () => Promise<unknown>) {
  const { discord, channelId } = twin
  const before = new Set((await discord.channel(channelId).getThreads()).map((thread) => thread.id))
  await send()
  return discord.channel(channelId).waitForThread({ timeout: 8_000, predicate: (thread) => !before.has(thread.id) })
}

test('/<agent>-agent sets the channel agent, or starts a session with a prompt', async () => {
  const { discord, channelId } = twin
  const user = discord.channel(channelId).user(TEST_USER_ID)
  await user.runSlashCommand({ name: 'plan-agent' })
  await waitForBotMessageContaining({ discord, threadId: channelId, text: 'Switched to **plan** agent for this channel' })
  const planned = await newThread(() => user.sendMessage({ content: 'Plan this plan-marker' }))
  await waitForFooter({ discord, threadId: planned.id })

  const built = await newThread(() =>
    user.runSlashCommand({ name: 'build-agent', options: [{ name: 'prompt', type: 3, value: 'Build it build-marker' }] }),
  )
  await waitForFooter({ discord, threadId: built.id })
  expect(hideIds(await discord.channel(channelId).text())).toMatchInlineSnapshot(`
    "--- from: user (tommy)
    Catalog picker thread
    --- from: assistant (TestBot)
    Switched to **plan** agent for this channel
    All new sessions will use this agent.
    --- from: user (tommy)
    Plan this plan-marker
    --- from: assistant (TestBot)
    -# Started a new session in <#THREAD>"
  `)
  expect(await discord.thread(planned.id).text()).toMatchInlineSnapshot(`
    "--- from: user (tommy)
    Plan this plan-marker
    --- from: assistant (TestBot)
    -# *using deterministic-provider/deterministic-v2 ⋅ plan*
    plan reply
    -# *main ⋅ Ns ⋅ N% ⋅ deterministic-v2*"
  `)
  expect(await discord.thread(built.id).text()).toMatchInlineSnapshot(`
    "--- from: assistant (TestBot)
    -# » **tommy:** Build it build-marker
    -# *using deterministic-provider/deterministic-v2 ⋅ build*
    build reply
    -# *main ⋅ Ns ⋅ N% ⋅ deterministic-v2 ⋅ build*"
  `)
})

test('/<cmd>-cmd, /<skill>-skill and a `/server:prompt` message run in the thread session', async () => {
  const { discord, channelId } = twin
  const thread = await newThread(() => discord.channel(channelId).user(TEST_USER_ID).sendMessage({ content: 'Commands thread' }))
  await waitForFooter({ discord, threadId: thread.id })
  const user = discord.thread(thread.id).user(TEST_USER_ID)
  await user.runSlashCommand({ name: 'hello-cmd', options: [{ name: 'arguments', type: 3, value: 'world' }] })
  await waitForFooter({ discord, threadId: thread.id, count: 2 })
  await user.runSlashCommand({ name: 'opencode-skill', options: [{ name: 'arguments', type: 3, value: 'explain skill-marker' }] })
  await waitForFooter({ discord, threadId: thread.id, count: 3 })
  await user.sendMessage({ content: '/fake:greet World' })
  await waitForFooter({ discord, threadId: thread.id, count: 4 })
  expect(await discord.thread(thread.id).text()).toMatchInlineSnapshot(`
    "--- from: user (tommy)
    Commands thread
    --- from: assistant (TestBot)
    -# *using deterministic-provider/deterministic-v2 ⋅ plan*
    ok
    -# *main ⋅ Ns ⋅ deterministic-v2*
    -# » **tommy:** /hello world
    command reply
    -# *main ⋅ Ns ⋅ N% ⋅ deterministic-v2*
    -# » **tommy:** /opencode explain skill-marker
    skill reply
    -# *main ⋅ Ns ⋅ N% ⋅ deterministic-v2*
    --- from: user (tommy)
    /fake:greet World
    --- from: assistant (TestBot)
    mcp reply
    -# *main ⋅ Ns ⋅ N% ⋅ deterministic-v2*"
  `)

  const sessionId = bot.store.getState().roots[thread.id]!
  const messages = await (await server.client()).message.list({ sessionID: sessionId, type: 'user', order: 'asc' })
  expect(
    messages.data.flatMap((message) => (message.type === 'user' ? [{ text: message.text.split('\n')[0], skills: message.skills?.map((skill) => skill.id) }] : [])),
  ).toMatchInlineSnapshot(`
    [
      {
        "skills": undefined,
        "text": "Commands thread",
      },
      {
        "skills": undefined,
        "text": "hello-template world",
      },
      {
        "skills": [
          "opencode",
        ],
        "text": "explain skill-marker",
      },
      {
        "skills": undefined,
        "text": "Say hello to World mcp-marker",
      },
    ]
  `)
})

test('/queue-command queues an OpenCode command after the current run', async () => {
  const { discord, channelId } = twin
  const thread = await newThread(() => discord.channel(channelId).user(TEST_USER_ID).sendMessage({ content: 'Long run slow-marker' }))
  await waitForBotMessageContaining({ discord, threadId: thread.id, text: '*using ' })
  const user = discord.thread(thread.id).user(TEST_USER_ID)
  expect(await user.autocomplete({ name: 'queue-command', options: [{ name: 'command', type: 3, value: 'lat' }], focused: 'command' }))
    .toMatchInlineSnapshot(`
      [
        {
          "name": "/later - Runs later",
          "value": "later",
        },
      ]
    `)
  await user.runSlashCommand({
    name: 'queue-command',
    options: [
      { name: 'command', type: 3, value: 'later' },
      { name: 'arguments', type: 3, value: 'please' },
    ],
  })
  await waitForBotMessageContaining({ discord, threadId: thread.id, text: 'queued command reply' })
  await waitForFooter({ discord, threadId: thread.id, count: 2 })
  expect(await discord.thread(thread.id).text({ showReplies: true })).toMatchInlineSnapshot(`
    "--- from: user (tommy)
    Long run slow-marker
    --- from: assistant (TestBot)
    -# *using deterministic-provider/deterministic-v2 ⋅ plan*
    -# » **tommy:** /later please
    [reply to TestBot: -# » **tommy:** /later please]
    -# Queued
    slow-done
    -# *main ⋅ Ns ⋅ N% ⋅ deterministic-v2*
    [reply to TestBot: -# » **tommy:** /later please]
    -# Queued message sent
    queued command reply
    -# *main ⋅ Ns ⋅ N% ⋅ deterministic-v2*"
  `)
})
