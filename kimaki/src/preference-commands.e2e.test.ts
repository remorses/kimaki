// /agent, /model, /model-variant and /verbosity. In a session thread they
// switch the session in OpenCode (next step); in a channel they set the
// default for new sessions.

import fs from 'node:fs'
import type { DeterministicMatcher } from 'opencode-deterministic-provider'
import * as orm from 'drizzle-orm'
import { ComponentType } from 'discord-api-types/v10'
import { afterAll, beforeAll, expect, onTestFinished, test } from 'vitest'

import type { BotHandle } from './main.ts'
import { send } from './prompt.ts'
import * as schema from './schema.ts'
import {
  TEST_USER_ID,
  scriptedTurn,
  seedProjectChannel,
  startOpencodeTestServer,
  startTestBot,
  startTwin,
  tempDataDir,
  waitFor,
  waitForBotMessageContaining,
  waitForFooter,
  waitForSelectMenu,
  warmUp,
  type OpencodeTestServer,
  type TestTwin,
} from './test/harness.ts'

const matchers: DeterministicMatcher[] = [
  ...scriptedTurn({
    marker: 'tools-marker',
    steps: [{ id: 'call-shell-1', tool: 'shell', input: { command: 'echo hi', description: 'Say hi', hasSideEffect: true } }],
    finalText: 'tools done',
  }),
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
      models: {
        'deterministic-thinker': { name: 'Thinker', variants: [{ id: 'low' }, { id: 'high' }] },
        // The default model gets thinking levels too, for `/<agent>-agent variant:`.
        'deterministic-v2': { name: 'deterministic-v2', variants: [{ id: 'fast' }, { id: 'deep' }] },
      },
      agents: { thinker: { mode: 'primary', model: 'deterministic-provider/deterministic-thinker#high' } },
    }),
    startTwin(),
  ])
  for (const channelId of [twin.channelId, twin.quietChannelId]) {
    await seedProjectChannel({ dataDir, channelId, guildId: twin.discord.guildId, directory: server.projectDirectory })
  }
  await warmUp({ server })
  bot = await startTestBot({ dataDir, twin, server })
})

afterAll(async () => {
  await bot?.stop()
  await twin?.stop()
  await server?.stop()
  fs.rmSync(dataDir, { recursive: true, force: true })
})

async function newThread(channelId: string, content: string) {
  const { discord } = twin
  const before = new Set((await discord.channel(channelId).getThreads()).map((thread) => thread.id))
  await discord.channel(channelId).user(TEST_USER_ID).sendMessage({ content })
  const thread = await discord.channel(channelId).waitForThread({ timeout: 8_000, predicate: (candidate) => !before.has(candidate.id) })
  await waitForFooter({ discord, threadId: thread.id })
  return thread
}

// Picks `value` in the newest select whose custom ID starts with `prefix`,
// then waits until that message changed.
async function pick({ channelId, prefix, value }: { channelId: string; prefix: string; value: string }) {
  const { discord } = twin
  const { message, select } = await waitForSelectMenu({ discord, channelId, prefix })
  await discord.channel(channelId).user(TEST_USER_ID).selectMenu({ messageId: message.id, customId: select.custom_id, values: [value] })
  await waitFor({
    label: `select ${select.custom_id} handled`,
    check: async () => {
      const current = (await discord.channel(channelId).getMessages()).find((candidate) => candidate.id === message.id)
      return current && current.content !== message.content ? current : null
    },
  })
  return select.options.map((option) => option.label)
}

// Clicks the button `label` in the newest message with buttons starting with
// `prefix`, waits until that message changed, and returns all button labels.
async function click({ channelId, prefix, label }: { channelId: string; prefix: string; label: string }) {
  const { discord } = twin
  const { message, buttons } = await waitFor({
    label: `buttons ${prefix}`,
    check: async () => {
      for (const message of [...(await discord.channel(channelId).getMessages())].reverse()) {
        const buttons = (message.components ?? []).flatMap((row) => (row.type === ComponentType.ActionRow ? row.components : []))
          .filter((item) => item.type === ComponentType.Button && 'custom_id' in item && item.custom_id.startsWith(prefix))
        if (buttons.length > 0) return { message, buttons }
      }
      return null
    },
  })
  const target = buttons.find((item) => 'label' in item && item.label === label)
  if (!target || !('custom_id' in target)) throw new Error(`No button ${label}`)
  await discord.channel(channelId).user(TEST_USER_ID).clickButton({ messageId: message.id, customId: target.custom_id })
  await waitFor({
    label: `button ${target.custom_id} handled`,
    check: async () => {
      const current = (await discord.channel(channelId).getMessages()).find((candidate) => candidate.id === message.id)
      return current && current.content !== message.content ? current : null
    },
  })
  return buttons.map((item) => ('label' in item ? item.label : ''))
}

async function sessionModel(threadId: string) {
  const info = await (await server.client()).session.get({ sessionID: bot.store.getState().roots[threadId]! })
  return { agent: info.agent, model: info.model }
}

test('/agent switches the session agent in a thread and the default in a channel', async () => {
  const { discord, channelId } = twin
  const thread = await newThread(channelId, 'Agent thread')
  const user = discord.thread(thread.id).user(TEST_USER_ID)
  expect(await user.autocomplete({ name: 'agent', options: [{ name: 'name', type: 3, value: '' }], focused: 'name' })).toMatchInlineSnapshot(`
    [
      {
        "name": "Build - The default agent. Executes tools based on configured permissions.",
        "value": "build",
      },
      {
        "name": "Plan - Read-only agent for exploring the codebase and planning work before implementation.",
        "value": "plan",
      },
      {
        "name": "thinker",
        "value": "thinker",
      },
    ]
  `)
  await user.runSlashCommand({ name: 'agent', options: [{ name: 'name', type: 3, value: 'plan' }] })
  await waitForBotMessageContaining({ discord, threadId: thread.id, text: 'Switched to **plan** agent' })
  await discord.thread(thread.id).user(TEST_USER_ID).sendMessage({ content: 'Next message' })
  await waitForFooter({ discord, threadId: thread.id, count: 2 })
  expect(await discord.thread(thread.id).text()).toMatchInlineSnapshot(`
    "--- from: user (tommy)
    Agent thread
    --- from: assistant (TestBot)
    -# *using deterministic-provider/deterministic-v2 ⋅ build*
    ok
    -# *main ⋅ Ns ⋅ deterministic-v2*
    Switched to **plan** agent for this session
    The agent changes from the next step.
    -# Switched agent to Plan
    --- from: user (tommy)
    Next message
    --- from: assistant (TestBot)
    ok
    -# *main ⋅ Ns ⋅ deterministic-v2 ⋅ plan*"
  `)
  expect((await sessionModel(thread.id)).agent).toBe('plan')

  await discord.channel(twin.quietChannelId).user(TEST_USER_ID).runSlashCommand({ name: 'agent', options: [{ name: 'name', type: 3, value: 'plan' }] })
  await waitForBotMessageContaining({ discord, threadId: twin.quietChannelId, text: 'agent for this channel' })
  const planned = await newThread(twin.quietChannelId, 'Uses the channel agent')
  expect((await sessionModel(planned.id)).agent).toBe('plan')
  expect(await discord.channel(twin.quietChannelId).text()).toMatchInlineSnapshot(`
    "--- from: assistant (TestBot)
    Switched to **plan** agent for this channel
    All new sessions will use this agent.
    --- from: user (tommy)
    Uses the channel agent"
  `)
})

test('/model switches the session model from the next step, /model-variant its thinking level', async () => {
  const { discord, channelId } = twin
  const thread = await newThread(channelId, 'Model thread')
  const user = discord.thread(thread.id).user(TEST_USER_ID)
  await user.runSlashCommand({ name: 'model' })
  expect(await pick({ channelId: thread.id, prefix: 'model:', value: 'deterministic-provider' })).toMatchInlineSnapshot(`
    [
      "Deterministic Provider",
      "OpenCode",
    ]
  `)
  expect(await pick({ channelId: thread.id, prefix: 'model:', value: 'deterministic-thinker' })).toMatchInlineSnapshot(`
    [
      "deterministic-v2",
      "Thinker",
    ]
  `)
  expect(await pick({ channelId: thread.id, prefix: 'model:', value: 'high' })).toMatchInlineSnapshot(`
    [
      "None (default)",
      "low",
      "high",
    ]
  `)
  expect(await pick({ channelId: thread.id, prefix: 'model:', value: 'session' })).toMatchInlineSnapshot(`
    [
      "This session",
      "This channel",
      "All channels",
    ]
  `)
  await user.sendMessage({ content: 'With the new model' })
  await waitForFooter({ discord, threadId: thread.id, count: 2 })
  expect(await sessionModel(thread.id)).toMatchInlineSnapshot(`
    {
      "agent": undefined,
      "model": {
        "id": "deterministic-thinker",
        "providerID": "deterministic-provider",
        "variant": "high",
      },
    }
  `)

  await user.runSlashCommand({ name: 'model-variant' })
  expect(await pick({ channelId: thread.id, prefix: 'model:', value: 'low' })).toMatchInlineSnapshot(`
    [
      "None (default)",
      "low",
      "high",
    ]
  `)
  await pick({ channelId: thread.id, prefix: 'model:', value: 'session' })
  expect((await sessionModel(thread.id)).model).toMatchInlineSnapshot(`
    {
      "id": "deterministic-thinker",
      "providerID": "deterministic-provider",
      "variant": "low",
    }
  `)
  await waitForBotMessageContaining({ discord, threadId: thread.id, text: 'Switched model to Thinker (low)' })
  expect(await discord.thread(thread.id).text()).toMatchInlineSnapshot(`
    "--- from: user (tommy)
    Model thread
    --- from: assistant (TestBot)
    -# *using deterministic-provider/deterministic-v2 ⋅ build*
    ok
    -# *main ⋅ Ns ⋅ deterministic-v2*
    Model set for this session:
    **Deterministic Provider** / **deterministic-thinker** (high)
    \`deterministic-provider/deterministic-thinker (high)\`
    Applies from the next step.
    -# Switched model to Thinker (high)
    --- from: user (tommy)
    With the new model
    --- from: assistant (TestBot)
    ok
    -# *main ⋅ Ns ⋅ deterministic-thinker#high*
    Model set for this session:
    **Deterministic Provider** / **deterministic-thinker** (low)
    \`deterministic-provider/deterministic-thinker (low)\`
    Applies from the next step.
    -# Switched model to Thinker (low)"
  `)

  await user.runSlashCommand({ name: 'model' })
  expect(await click({ channelId: thread.id, prefix: 'model_reset:', label: 'Reset session model' })).toMatchInlineSnapshot(`
    [
      "Reset session model",
    ]
  `)
  await waitForBotMessageContaining({ discord, threadId: thread.id, text: 'Switched model to deterministic-v2' })
  expect((await discord.thread(thread.id).getMessages()).at(-2)?.content).toMatchInlineSnapshot(`
    "Session model reset to the channel default:
    \`deterministic-provider/deterministic-v2\`
    Applies from the next step."
  `)
  expect((await sessionModel(thread.id)).model).toMatchInlineSnapshot(`
    {
      "id": "deterministic-v2",
      "providerID": "deterministic-provider",
      "variant": "default",
    }
  `)
  // No override left: no reset button.
  await user.runSlashCommand({ name: 'model' })
  const { message } = await waitForSelectMenu({ discord, channelId: thread.id, prefix: 'model:' })
  expect(message.components).toHaveLength(1)
})

test('/model with channel scope sets the model of new sessions', async () => {
  const { discord } = twin
  const channelId = twin.quietChannelId
  await discord.channel(channelId).user(TEST_USER_ID).runSlashCommand({ name: 'model' })
  await pick({ channelId, prefix: 'model:', value: 'deterministic-provider' })
  await pick({ channelId, prefix: 'model:', value: 'deterministic-thinker' })
  await pick({ channelId, prefix: 'model:', value: '__none__' })
  expect(await pick({ channelId, prefix: 'model:', value: 'channel' })).toMatchInlineSnapshot(`
    [
      "This channel",
      "All channels",
    ]
  `)
  const thread = await newThread(channelId, 'Channel model')
  expect(await discord.thread(thread.id).text()).toMatchInlineSnapshot(`
    "--- from: user (tommy)
    Channel model
    --- from: assistant (TestBot)
    -# *using deterministic-provider/deterministic-thinker ⋅ plan*
    ok
    -# *main ⋅ Ns ⋅ deterministic-thinker*"
  `)
  const row = await bot.db.query.channel_models.findFirst({ where: { channel_id: channelId } })
  expect({ model: row?.model_id, variant: row?.variant }).toMatchInlineSnapshot(`
    {
      "model": "deterministic-provider/deterministic-thinker",
      "variant": null,
    }
  `)

  await discord.channel(channelId).user(TEST_USER_ID).runSlashCommand({ name: 'model' })
  expect(await click({ channelId, prefix: 'model_reset:', label: 'Reset channel model' })).toMatchInlineSnapshot(`
    [
      "Reset channel model",
    ]
  `)
  expect((await discord.channel(channelId).getMessages()).at(-1)?.content).toMatchInlineSnapshot(`
    "Channel model removed. New sessions in this channel will use:
    \`deterministic-provider/deterministic-v2\`"
  `)
  expect(await bot.db.query.channel_models.findFirst({ where: { channel_id: channelId } })).toBeUndefined()
})

test('/verbosity applies to running sessions of the channel at once', async () => {
  const { discord, channelId } = twin
  const thread = await newThread(channelId, 'Show tools-marker')
  await discord.channel(channelId).user(TEST_USER_ID).runSlashCommand({ name: 'verbosity' })
  const { message } = await waitForSelectMenu({ discord, channelId, prefix: 'verbosity:' })
  const previous = await bot.db.query.channel_verbosity.findFirst({ where: { channel_id: twin.quietChannelId } })
  await discord.channel(channelId).user(TEST_USER_ID).selectMenu({
    messageId: message.id,
    customId: `verbosity:${twin.quietChannelId}`,
    values: ['text'],
  })
  await waitFor({
    label: 'cross-channel verbosity selection rejected',
    check: async () => (await discord.channel(channelId).text()).includes('Run /verbosity in the target channel'),
  })
  expect(await pick({ channelId, prefix: 'verbosity:', value: 'text' })).toMatchInlineSnapshot(`
    [
      "Text and tools",
      "Text only",
    ]
  `)
  await discord.thread(thread.id).user(TEST_USER_ID).sendMessage({ content: 'Again tools-marker' })
  await waitForFooter({ discord, threadId: thread.id, count: 2 })
  expect(await discord.thread(thread.id).text()).toMatchInlineSnapshot(`
    "--- from: user (tommy)
    Show tools-marker
    --- from: assistant (TestBot)
    -# *using deterministic-provider/deterministic-v2 ⋅ build*
    -# ┣ shell _Say hi_

    tools done
    -# *main ⋅ Ns ⋅ Nk tok ⋅ deterministic-v2*
    --- from: user (tommy)
    Again tools-marker
    --- from: assistant (TestBot)
    tools done
    -# *main ⋅ Ns ⋅ Nk tok ⋅ deterministic-v2*"
  `)
  expect(await discord.channel(channelId).text()).toMatchInlineSnapshot(`
    "--- from: user (tommy)
    Agent thread
    Model thread
    Show tools-marker
    --- from: assistant (TestBot)
    Verbosity set to \`text\` for this channel.
    Text, file edits and errors. Hides the other tools.
    Applies immediately, including active sessions.
    Run /verbosity in the target channel"
  `)
  expect(await bot.db.query.channel_verbosity.findFirst({ where: { channel_id: twin.quietChannelId } })).toEqual(previous)
})

test('/<agent>-agent variant: sets the thinking level with the agent, per session or channel', async () => {
  const { discord } = twin
  const channelId = twin.channelId
  const thread = await newThread(channelId, 'Variant thread')
  const user = discord.thread(thread.id).user(TEST_USER_ID)
  expect(await user.autocomplete({ name: 'plan-agent', options: [{ name: 'variant', type: 3, value: 'de' }], focused: 'variant' }))
    .toMatchInlineSnapshot(`
      [
        {
          "name": "deep (deterministic-provider/deterministic-v2)",
          "value": "deep",
        },
      ]
    `)
  await user.runSlashCommand({
    name: 'plan-agent',
    options: [
      { name: 'prompt', type: 3, value: 'Think hard' },
      { name: 'variant', type: 3, value: 'deep' },
    ],
  })
  await waitForFooter({ discord, threadId: thread.id, count: 2 })
  expect(await sessionModel(thread.id)).toMatchInlineSnapshot(`
    {
      "agent": "plan",
      "model": {
        "id": "deterministic-v2",
        "providerID": "deterministic-provider",
        "variant": "deep",
      },
    }
  `)

  const { id } = await user.runSlashCommand({ name: 'build-agent', options: [{ name: 'variant', type: 3, value: 'nope' }] })
  await discord.thread(thread.id).waitForInteractionAck({ interactionId: id })
  await waitFor({ label: 'variant error', check: async () => (await discord.thread(thread.id).text()).includes('no thinking level') })
  expect(await discord.thread(thread.id).text()).toMatchInlineSnapshot(`
    "--- from: user (tommy)
    Variant thread
    --- from: assistant (TestBot)
    -# *using deterministic-provider/deterministic-v2 ⋅ build*
    ok
    -# *main ⋅ Ns ⋅ deterministic-v2*
    -# » **tommy:** (plan, deep) Think hard
    -# Switched model to deterministic-v2 (deep)
    -# Switched agent to Plan
    ok
    -# *main ⋅ Ns ⋅ deterministic-v2#deep ⋅ plan*
    \`deterministic-provider/deterministic-v2\` has no thinking level \`nope\`. Available: \`fast\`, \`deep\`"
  `)

  // Channel without a prompt: agent and thinking level for new sessions.
  const ack = await discord.channel(channelId).user(TEST_USER_ID).runSlashCommand({
    name: 'build-agent',
    options: [{ name: 'variant', type: 3, value: 'fast' }],
  })
  await discord.channel(channelId).waitForInteractionAck({ interactionId: ack.id })
  const fresh = await newThread(channelId, 'Uses the channel variant')
  expect(await sessionModel(fresh.id)).toMatchInlineSnapshot(`
    {
      "agent": "build",
      "model": {
        "id": "deterministic-v2",
        "providerID": "deterministic-provider",
        "variant": "fast",
      },
    }
  `)
  const messages = await discord.channel(channelId).getMessages()
  expect(messages.at(-2)?.content).toMatchInlineSnapshot(`
    "Switched to **build** agent for this channel
    Model: \`deterministic-provider/deterministic-v2 (fast)\`
    All new sessions will use this agent.
    Thinking level: **fast** (\`deterministic-provider/deterministic-v2 (fast)\`)"
  `)
})

test('agent selection replaces a stale model and uses the agent model for variants and new sessions', async () => {
  const { discord, channelId } = twin
  const thread = await newThread(channelId, 'Agent model thread')
  const user = discord.thread(thread.id).user(TEST_USER_ID)
  const sessionID = bot.store.getState().roots[thread.id]!
  const client = await server.client()
  await client.session.switchAgent({ sessionID, agent: 'build' })
  await client.session.switchModel({ sessionID, model: { providerID: 'missing', id: 'stale-model' } })
  await user.runSlashCommand({ name: 'agent', options: [{ name: 'name', type: 3, value: 'thinker' }] })
  await waitForBotMessageContaining({ discord, threadId: thread.id, text: 'Switched agent from Build to Thinker' })
  expect(await discord.thread(thread.id).text()).toMatchInlineSnapshot(`
    "--- from: user (tommy)
    Agent model thread
    --- from: assistant (TestBot)
    -# *using deterministic-provider/deterministic-v2 fast ⋅ build*
    ok
    -# *main ⋅ Ns ⋅ deterministic-v2#fast*
    -# Switched model to missing/stale-model
    Switched to **thinker** agent for this session (was **build**)
    Model: \`deterministic-provider/deterministic-thinker (high)\`
    The agent changes from the next step.
    -# Switched model to Thinker (high)
    -# Switched agent from Build to Thinker"
  `)
  expect((await sessionModel(thread.id)).model).toEqual({ providerID: 'deterministic-provider', id: 'deterministic-thinker', variant: 'high' })

  await user.runSlashCommand({ name: 'build-agent' })
  await waitFor({ label: 'build agent selected', check: async () => (await sessionModel(thread.id)).agent === 'build' })
  expect(await user.autocomplete({ name: 'thinker-agent', options: [{ name: 'variant', type: 3, value: 'lo' }], focused: 'variant' }))
    .toEqual([{ name: 'low (deterministic-provider/deterministic-thinker)', value: 'low' }])
  await user.runSlashCommand({ name: 'thinker-agent', options: [
    { name: 'prompt', type: 3, value: 'Use the agent model' },
    { name: 'variant', type: 3, value: 'low' },
  ] })
  await waitForFooter({ discord, threadId: thread.id, count: 2 })
  expect(await discord.thread(thread.id).text()).toMatchInlineSnapshot(`
    "--- from: user (tommy)
    Agent model thread
    --- from: assistant (TestBot)
    -# *using deterministic-provider/deterministic-v2 fast ⋅ build*
    ok
    -# *main ⋅ Ns ⋅ deterministic-v2#fast*
    -# Switched model to missing/stale-model
    Switched to **thinker** agent for this session (was **build**)
    Model: \`deterministic-provider/deterministic-thinker (high)\`
    The agent changes from the next step.
    -# Switched model to Thinker (high)
    -# Switched agent from Build to Thinker
    Switched to **build** agent for this session (was **thinker**)
    The agent changes from the next step.
    -# Switched agent from Thinker to Build
    -# » **tommy:** (thinker, low) Use the agent model
    -# Switched model to Thinker (low)
    -# Switched agent from Build to Thinker
    ok
    -# *main ⋅ Ns ⋅ deterministic-thinker#low ⋅ thinker*"
  `)
  expect((await sessionModel(thread.id)).model).toEqual({ providerID: 'deterministic-provider', id: 'deterministic-thinker', variant: 'low' })

  await user.runSlashCommand({ name: 'thinker-agent' })
  await waitFor({ label: 'agent default variant restored', check: async () => (await sessionModel(thread.id)).model?.variant === 'high' })
  expect(await discord.thread(thread.id).text()).toMatchInlineSnapshot(`
    "--- from: user (tommy)
    Agent model thread
    --- from: assistant (TestBot)
    -# *using deterministic-provider/deterministic-v2 fast ⋅ build*
    ok
    -# *main ⋅ Ns ⋅ deterministic-v2#fast*
    -# Switched model to missing/stale-model
    Switched to **thinker** agent for this session (was **build**)
    Model: \`deterministic-provider/deterministic-thinker (high)\`
    The agent changes from the next step.
    -# Switched model to Thinker (high)
    -# Switched agent from Build to Thinker
    Switched to **build** agent for this session (was **thinker**)
    The agent changes from the next step.
    -# Switched agent from Thinker to Build
    -# » **tommy:** (thinker, low) Use the agent model
    -# Switched model to Thinker (low)
    -# Switched agent from Build to Thinker
    ok
    -# *main ⋅ Ns ⋅ deterministic-thinker#low ⋅ thinker*
    Using **thinker** agent for this session
    Model: \`deterministic-provider/deterministic-thinker (high)\`
    The agent changes from the next step.
    -# Switched model to Thinker (high)"
  `)

  await discord.channel(channelId).user(TEST_USER_ID).runSlashCommand({ name: 'thinker-agent' })
  await waitFor({ label: 'channel agent saved', check: async () => (await bot.db.query.channel_agents.findFirst({ where: { channel_id: channelId } }))?.agent_name === 'thinker' })
  const fresh = await newThread(channelId, 'Uses the agent model default')
  expect(await discord.thread(fresh.id).text()).toMatchInlineSnapshot(`
    "--- from: user (tommy)
    Uses the agent model default
    --- from: assistant (TestBot)
    -# *using deterministic-provider/deterministic-thinker high ⋅ thinker*
    ok
    -# *main ⋅ Ns ⋅ deterministic-thinker#high*"
  `)
  expect((await sessionModel(fresh.id)).model).toEqual({ providerID: 'deterministic-provider', id: 'deterministic-thinker', variant: 'high' })

  await discord.channel(channelId).user(TEST_USER_ID).runSlashCommand({ name: 'thinker-agent', options: [{ name: 'variant', type: 3, value: 'low' }] })
  await waitFor({ label: 'channel variant saved', check: async () => (await bot.db.query.channel_models.findFirst({ where: { channel_id: channelId } }))?.variant === 'low' })
  const low = await newThread(channelId, 'Uses the channel thinking level')
  expect(await discord.thread(low.id).text()).toMatchInlineSnapshot(`
    "--- from: user (tommy)
    Uses the channel thinking level
    --- from: assistant (TestBot)
    -# *using deterministic-provider/deterministic-thinker low ⋅ thinker*
    ok
    -# *main ⋅ Ns ⋅ deterministic-thinker#low*"
  `)
  expect((await sessionModel(low.id)).model).toEqual({ providerID: 'deterministic-provider', id: 'deterministic-thinker', variant: 'low' })
})

test('/model with all channels scope sets the model of channels without their own', async () => {
  const { discord, channelId } = twin
  // Earlier tests saved a model and agent for this channel.
  await bot.db.delete(schema.channel_models).where(orm.eq(schema.channel_models.channel_id, channelId))
  await bot.db.delete(schema.channel_agents).where(orm.eq(schema.channel_agents.channel_id, channelId))
  onTestFinished(async () => {
    await bot.db.delete(schema.global_models)
  })
  const quiet = twin.quietChannelId
  await discord.channel(quiet).user(TEST_USER_ID).runSlashCommand({ name: 'model' })
  await pick({ channelId: quiet, prefix: 'model:', value: 'deterministic-provider' })
  await pick({ channelId: quiet, prefix: 'model:', value: 'deterministic-thinker' })
  await pick({ channelId: quiet, prefix: 'model:', value: 'low' })
  expect(await pick({ channelId: quiet, prefix: 'model:', value: 'global' })).toMatchInlineSnapshot(`
    [
      "This channel",
      "All channels",
    ]
  `)
  expect((await discord.channel(quiet).getMessages()).at(-1)?.content).toMatchInlineSnapshot(`
    "Model preference set for all channels:
    **Deterministic Provider** / **deterministic-thinker** (low)
    \`deterministic-provider/deterministic-thinker (low)\`
    New sessions use this model, except in channels with their own model."
  `)

  const thread = await newThread(channelId, 'Uses the global model')
  expect(await discord.thread(thread.id).text()).toMatchInlineSnapshot(`
    "--- from: user (tommy)
    Uses the global model
    --- from: assistant (TestBot)
    -# *using deterministic-provider/deterministic-thinker low ⋅ build*
    ok
    -# *main ⋅ Ns ⋅ deterministic-thinker#low*"
  `)
  expect((await sessionModel(thread.id)).model).toMatchInlineSnapshot(`
    {
      "id": "deterministic-thinker",
      "providerID": "deterministic-provider",
      "variant": "low",
    }
  `)

  // The header shows where the current model comes from.
  await discord.channel(channelId).user(TEST_USER_ID).runSlashCommand({ name: 'model' })
  const { message } = await waitForSelectMenu({ discord, channelId, prefix: 'model:' })
  expect(message.content).toMatchInlineSnapshot(`
    "**Set Model Preference**
    **Current (global):** \`deterministic-provider/deterministic-thinker (low)\`
    Select a provider:"
  `)
})

// https://github.com/remorses/kimaki/issues/245: agents pass --agent <current_agent> on every send.
test('naming the current agent again keeps the session model, and --model wins over the agent model', async () => {
  const { discord, channelId } = twin
  const thread = await newThread(channelId, 'Model kept thread')
  const sessionId = bot.store.getState().roots[thread.id]!
  const sendAndWait = async (input: { prompt: string; agent: string; model?: string }, count: number) => {
    const sent = await send(bot, { sessionId, ...input })
    if (sent instanceof Error) throw sent
    await waitForFooter({ discord, threadId: thread.id, count })
    return sessionModel(thread.id)
  }
  const explicit = await sendAndWait({ prompt: 'Explicit model', agent: 'thinker', model: 'deterministic-provider/deterministic-v2' }, 2)
  // Like /model in the thread.
  await (await server.client()).session.switchModel({ sessionID: sessionId, model: { providerID: 'deterministic-provider', id: 'deterministic-thinker', variant: 'low' } })
  const kept = await sendAndWait({ prompt: 'Same agent again', agent: 'thinker' }, 3)
  expect(await discord.thread(thread.id).text()).toMatchInlineSnapshot(`
    "--- from: user (tommy)
    Model kept thread
    --- from: assistant (TestBot)
    -# *using deterministic-provider/deterministic-v2 ⋅ build*
    ok
    -# *main ⋅ Ns ⋅ deterministic-v2*
    -# Switched model to deterministic-v2
    -# Switched agent to Thinker
    -# » **CLI:** Explicit model
    ok
    -# *main ⋅ Ns ⋅ deterministic-v2 ⋅ thinker*
    -# Switched model to Thinker (low)
    -# » **CLI:** Same agent again
    ok
    -# *main ⋅ Ns ⋅ deterministic-thinker#low ⋅ thinker*"
  `)
  expect({ explicit, kept }).toMatchInlineSnapshot(`
    {
      "explicit": {
        "agent": "thinker",
        "model": {
          "id": "deterministic-v2",
          "providerID": "deterministic-provider",
          "variant": "default",
        },
      },
      "kept": {
        "agent": "thinker",
        "model": {
          "id": "deterministic-thinker",
          "providerID": "deterministic-provider",
          "variant": "low",
        },
      },
    }
  `)
})

// https://github.com/remorses/kimaki/issues/270
test('kimaki send --variant sets the thinking level of new sessions and follow-ups', async () => {
  const { discord, channelId } = twin
  const started = await send(bot, { channelId, prompt: 'Variant send', variant: 'deep' })
  if (started instanceof Error) throw started
  const { threadId } = started
  await waitForFooter({ discord, threadId })
  const sendAndWait = async (input: { prompt: string; agent?: string; model?: string; variant?: string }, count: number) => {
    const sent = await send(bot, { threadId, ...input })
    if (sent instanceof Error) throw sent
    await waitForFooter({ discord, threadId, count })
    return (await sessionModel(threadId)).model
  }
  // A new agent brings its model; the variant applies to it. Later sends keep it.
  const agent = await sendAndWait({ prompt: 'Agent variant', agent: 'thinker', variant: 'low' }, 2)
  const kept = await sendAndWait({ prompt: 'Plain follow-up' }, 3)
  const shorthand = await sendAndWait({ prompt: 'Shorthand', model: 'deterministic-provider/deterministic-v2#fast' }, 4)
  expect(await discord.thread(threadId).text()).toMatchInlineSnapshot(`
    "--- from: assistant (TestBot)
    -# » **CLI:** Variant send
    -# *using deterministic-provider/deterministic-v2 deep ⋅ build*
    ok
    -# *main ⋅ Ns ⋅ deterministic-v2#deep*
    -# Switched model to Thinker (low)
    -# Switched agent to Thinker
    -# » **CLI:** Agent variant
    ok
    -# *main ⋅ Ns ⋅ deterministic-thinker#low ⋅ thinker*
    -# » **CLI:** Plain follow-up
    ok
    -# *main ⋅ Ns ⋅ deterministic-thinker#low ⋅ thinker*
    -# Switched model to deterministic-v2 (fast)
    -# » **CLI:** Shorthand
    ok
    -# *main ⋅ Ns ⋅ deterministic-v2#fast ⋅ thinker*"
  `)
  expect({ agent, kept, shorthand }).toMatchInlineSnapshot(`
    {
      "agent": {
        "id": "deterministic-thinker",
        "providerID": "deterministic-provider",
        "variant": "low",
      },
      "kept": {
        "id": "deterministic-thinker",
        "providerID": "deterministic-provider",
        "variant": "low",
      },
      "shorthand": {
        "id": "deterministic-v2",
        "providerID": "deterministic-provider",
        "variant": "fast",
      },
    }
  `)

  const unknown = await send(bot, { threadId, prompt: 'Unknown variant', variant: 'max' })
  const conflict = await send(bot, { threadId, prompt: 'Two variants', model: 'deterministic-provider/deterministic-v2#fast', variant: 'deep' })
  expect([unknown, conflict].map((result) => (result instanceof Error ? result.message : result))).toMatchInlineSnapshot(`
    [
      "\`deterministic-provider/deterministic-v2\` has no thinking level \`max\`. Available: \`fast\`, \`deep\`",
      "--model deterministic-provider/deterministic-v2#fast and --variant deep name different variants. Pass only one.",
    ]
  `)
  expect((await sessionModel(threadId)).model).toEqual(shorthand)
})
