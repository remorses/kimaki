// A Discord thread for each run of an OpenCode automation with `to: { subagent }`.
// OpenCode schedules and starts the runs. The bot only decides where a run shows:
//
//   event loop meets an unbound ses_aut_ session ─▶ open()
//     made in a Kimaki session of this bot?  no ─▶ no thread
//     more than 10 threads in 10 minutes?    yes ─▶ pause the automation, show the run in the owner's thread
//     thread ─▶ marker + instructions ─▶ binding (like any session thread)
//
//   (re)connect ─▶ catchUp(): the same for runs that started while the bot was away, with their history
//   question or permission ─▶ waitsForUser(): add the owner's users, nobody else can answer
//
// The user is not added to every run, like routines: the agent mentions them when it matters.
// The session stays a child of its owner. Never change its permissions, location or agent
// here: OpenCode compares them with the owner's when it retries a run.

import { Events } from 'discord.js'

import { admitRun, automationPrompt, isRunSession, readRunMarker, runSessionId, runThreadName, STORM_RUNS, STORM_WINDOW_MS, type AutomationPrompt, type RunMarker } from './automations.ts'
import { cliContext, oc, projectOf, readMarker, textChannel, threadOfSession, type Bot } from './bot.ts'
import { DiscordError } from './errors.ts'
import type { RunEnded } from './event-loop.ts'
import { asSubtext, formatAutomation, formatError, SILENT_MESSAGE_FLAGS, truncate } from './format-parts.ts'
import { createLogger } from './logger.ts'
import { DISCORD_TEXT_LIMIT } from './markdown/render-markdown.ts'
import type { OpenCodeClient } from './opencode-server.ts'
import { addFollowers, bindThread, putInstructions } from './sessions.ts'

const logger = createLogger('AUTOMATION')

// Runs missed while the bot was away: only recent ones, and the newest of each automation.
const CATCH_UP_MAX_AGE_MS = 24 * 60 * 60_000
const CATCH_UP_RUNS = 5
const HISTORY_MESSAGES = 100
const OWNER_PROMPTS = 20

type SessionInfo = Awaited<ReturnType<OpenCodeClient['session']['get']>>
// `prompt`: seen live just now. Null: the run started earlier, so its history has it.
type RunInput = { info: SessionInfo; prompt: AutomationPrompt | null }
type Opened = { threadId: string; replayedAt: number | null }

// Who to ask when a run waits: the owner thread's followers, else who last wrote in the owner session.
async function ownerUsers(bot: Bot, ownerId: string): Promise<string[]> {
  const [owner, prompts] = await Promise.all([
    oc(bot, 'get automation owner', (client) => client.session.get({ sessionID: ownerId })),
    oc(bot, 'read owner prompts', (client) => client.message.list({ sessionID: ownerId, type: 'user', order: 'desc', limit: OWNER_PROMPTS })),
  ])
  if (owner instanceof Error) {
    logger.warn(owner)
    return []
  }
  const known = readRunMarker({ sessionId: owner.id, metadata: owner.metadata })?.users ?? readMarker(owner.metadata)?.followers ?? []
  if (known.length > 0) return [...known]
  if (prompts instanceof Error) {
    logger.warn(prompts)
    return []
  }
  for (const message of prompts.data) {
    const userId: unknown = Object(message.metadata?.['discord'])['userId']
    if (typeof userId === 'string' && /^\d+$/.test(userId) && userId !== bot.discord.user?.id) return [userId]
  }
  return []
}

// Stores where the run shows. `threadId` null: in the owner's thread, so a restart does not open one.
async function markRun(bot: Bot, { info, run, threadId, title }: { info: SessionInfo; run: RunMarker; threadId: string | null; title?: string }) {
  // A routine or the owner's own followers and parent do not describe this run.
  const { task: _task, taskId: _taskId, followers: _followers, ...fields } = readMarker(info.metadata)?.fields ?? {}
  const kimaki = {
    ...fields,
    ...cliContext(bot),
    source: 'automation',
    automation: { ...run, users: [...run.users] },
    ...(threadId && { threadId }),
    ...(info.parentID && { parentSessionId: info.parentID }),
  }
  return oc(bot, 'mark automation run', (client) => client.session.update({ sessionID: info.id, ...(title && { title }), metadata: { ...info.metadata, kimaki } }))
}

// `onRunEnded`: also for a run that ended before the bot saw it.
export function createAutomationThreads({ onRunEnded }: { onRunEnded: (run: RunEnded) => void }) {
  const registered = Promise.withResolvers<Bot>()
  // The event loop and catchUp() can meet the same run, and each of its subagents asks for it too.
  const opening = new Map<string, Promise<Opened | null>>()
  // Threads that wait for a person. A connect finds them before OpenCode calls work: start() adds their users.
  const waiting = new Set<string>()
  const started: { bot: Bot | null } = { bot: null }
  // automation ID -> when its recent runs opened a thread (admitRun).
  const opened = new Map<string, readonly number[]>()

  async function pauseStorm(bot: Bot, { info, prompt }: { info: SessionInfo; prompt: AutomationPrompt }) {
    const paused = await oc(bot, 'pause automation', (client) => client.experimental.automation.pause({ automationID: prompt.id }))
    if (paused instanceof Error) return logger.warn(paused)
    logger.warn(`paused automation ${prompt.id} "${prompt.name}": more than ${STORM_RUNS} runs in ${STORM_WINDOW_MS / 60_000} minutes`)
    const owner = info.parentID ? threadOfSession(bot, info.parentID) : null
    if (!owner) return
    const line = `Automation "${prompt.name}" paused: it started more than ${STORM_RUNS} runs in ${STORM_WINDOW_MS / 60_000} minutes. Ask me to filter its events and resume it.`
    bot.effects.run(owner, [{ type: 'send', text: asSubtext(line), notify: true }])
  }

  async function openThread({ info, prompt: live }: RunInput): Promise<Error | Opened | null> {
    const bot = await registered.promise
    const marker = readMarker(info.metadata)
    const channelId = marker?.fields['channelId']
    // Made outside Kimaki, or by the bot of another data directory.
    if (!marker || marker.dataDir !== bot.dataDir || typeof channelId !== 'string') return null
    // Decided before, and not bound: the user moved it, or it shows in the owner's thread.
    if (readRunMarker({ sessionId: info.id, metadata: info.metadata })) return null

    const replayedAt = live ? null : Date.now()
    const history = live ? null : await oc(bot, 'message.list', (client) => client.message.list({ sessionID: info.id, order: 'desc', limit: HISTORY_MESSAGES }))
    if (history instanceof Error) return history
    // A run longer than the history page misses its prompt there: its first message has it.
    const first = history && await oc(bot, 'message.list', (client) => client.message.list({ sessionID: info.id, order: 'asc', limit: 10 }))
    if (first instanceof Error) return first
    const prompt = live
      ?? (first?.data.flatMap((message) => (message.type === 'synthetic' || message.type === 'user' ? (automationPrompt(message) ?? []) : []))[0] ?? null)
    if (!prompt) return null

    const run: RunMarker = { sessionId: info.id, id: prompt.id, name: prompt.name, run: prompt.run, users: [] }
    if (live) {
      const admitted = admitRun({ opened: opened.get(prompt.id) ?? [], now: Date.now() })
      opened.set(prompt.id, admitted.opened)
      if (admitted.storm) {
        const marked = await markRun(bot, { info, run, threadId: null })
        if (marked instanceof Error) logger.warn(marked)
        await pauseStorm(bot, { info, prompt })
        return null
      }
    }

    // Before READY the guild cache is empty and channels.fetch finds nothing.
    if (!bot.discord.isReady()) await new Promise<void>((resolve) => bot.discord.once(Events.ClientReady, () => resolve()))
    const project = await projectOf(bot, channelId)
    if (project instanceof Error) return project
    if (!project) return null
    const channel = await textChannel(bot, channelId)
    if (channel instanceof Error) return channel
    const name = runThreadName(prompt)
    const [thread, users] = await Promise.all([
      channel.threads.create({ name, autoArchiveDuration: 1440 }).catch((cause) => new DiscordError({ operation: 'create automation thread', cause })),
      info.parentID ? ownerUsers(bot, info.parentID) : [],
    ])
    if (thread instanceof Error) {
      const marked = await markRun(bot, { info, run: { ...run, users }, threadId: null })
      if (marked instanceof Error) logger.warn(marked)
      return thread
    }
    // The run's last turn, when it ended before `replayedAt`: a later end arrives as a live event.
    const last = history?.data.find((message) => message.type === 'idle' || message.type === 'user' || message.type === 'synthetic')
    const ended = replayedAt !== null && last?.type === 'idle' && last.time.created <= replayedAt ? last : null
    const error = ended?.outcome === 'failed' ? (ended.error?.message ?? 'unknown error') : null
    const bound = await (async () => {
      if (!live) {
        const posted = await thread.send({ content: truncate(formatAutomation(prompt), DISCORD_TEXT_LIMIT), allowedMentions: { parse: [] }, flags: SILENT_MESSAGE_FLAGS }).catch((cause) => new DiscordError({ operation: 'post automation prompt', cause }))
        if (posted instanceof Error) return posted
      }
      const directory = info.location.directory
      // The run is already going: its next step reads them.
      const instructions = await putInstructions(bot, {
        sessionId: info.id,
        conversation: thread,
        channel,
        directory,
        userId: users[0] ?? channel.guild.ownerId,
        automation: { name: prompt.name, ownerSessionId: info.parentID ?? null, users },
      })
      if (instructions instanceof Error) return instructions
      const marked = await markRun(bot, { info, run: { ...run, users }, threadId: thread.id, title: name })
      if (marked instanceof Error) return marked
      const messages = [...(history?.data ?? [])].reverse()
      const started = asSubtext(`This run started <t:${Math.floor(info.time.created / 1_000)}:R>, while Kimaki was not connected.`)
      const note = error === null ? started : `${formatError(error)}\n${started}`
      return bindThread(bot, {
        threadId: thread.id,
        sessionId: info.id,
        channelId,
        directory,
        isNew: live !== null,
        first: live ? [] : [{ type: 'kimaki.replay', messages, note }],
      })
    })()
    if (bound instanceof Error) {
      // Without its marker the next catchUp() tries again.
      const reset = await oc(bot, 'reset automation run', (client) => client.session.update({ sessionID: info.id, ...(info.title && { title: info.title }), metadata: info.metadata ?? {} }))
      if (reset instanceof Error) logger.warn(reset)
      await thread.delete('automation run setup failed').catch(() => undefined)
      return bound
    }
    bot.analytics.track('session_created', { has_worktree: false, source: 'automation' })
    logger.log(`run ${prompt.run} of automation ${prompt.id} "${prompt.name}" opened thread ${thread.id}`)
    if (!live) {
      const synced = await bot.eventLoop.syncThread(thread.id)
      if (synced instanceof Error) logger.warn(`hydrate ${thread.id}`, synced)
      if (ended && ended.outcome !== 'interrupted') onRunEnded({ threadId: thread.id, sessionId: info.id, error })
    }
    return { threadId: thread.id, replayedAt }
  }

  async function addOwnerUsers(bot: Bot, threadId: string) {
    const sessionId = bot.store.getState().roots[threadId]
    if (!sessionId) return
    const info = await oc(bot, 'get automation run', (client) => client.session.get({ sessionID: sessionId }))
    if (info instanceof Error) return logger.warn(info)
    const users = readRunMarker({ sessionId, metadata: info.metadata })?.users ?? []
    const followers = readMarker(info.metadata)?.followers ?? []
    const missing = users.filter((user) => !followers.includes(user))
    if (missing.length === 0) return
    const thread = await bot.discord.channels.fetch(threadId).catch((cause) => new DiscordError({ operation: `fetch thread ${threadId}`, cause }))
    if (thread instanceof Error) return logger.warn(thread)
    if (!thread?.isThread()) return
    const added = await Promise.all(missing.map((user) => thread.members.add(user).then(() => null, (cause) => new DiscordError({ operation: `add member ${user}`, cause }))))
    for (const result of added) if (result) logger.warn(result)
    const stored = await addFollowers(bot, { sessionId, userIds: missing.filter((_, index) => !added[index]) })
    if (stored instanceof Error) logger.warn(stored)
  }

  function addWaitingUsers(bot: Bot) {
    const { roots } = bot.store.getState()
    for (const threadId of waiting) if (isRunSession(roots[threadId] ?? '')) void addOwnerUsers(bot, threadId)
    waiting.clear()
  }

  // The thread of an unbound run. Null: the run gets no thread of its own.
  function open(input: RunInput): Promise<Opened | null> {
    const running = opening.get(input.info.id)
    if (running) return running
    const result = openThread(input).then((value) => {
      opening.delete(input.info.id)
      if (!(value instanceof Error)) return value
      logger.warn(`no thread for automation run ${input.info.id}`, value)
      return null
    })
    opening.set(input.info.id, result)
    return result
  }

  // OpenCode keeps starting runs while the bot is stopped or disconnected.
  async function catchUp(bot: Bot): Promise<void> {
    const automations = await oc(bot, 'automation.list', (client) => client.experimental.automation.list({}))
    if (automations instanceof Error) return logger.warn(automations)
    const now = Date.now()
    const recent = automations.filter((automation) => automation.runCount > 0 && now - (automation.lastRunAt ?? 0) < CATCH_UP_MAX_AGE_MS)
    for (const automation of recent) {
      // Newest first, plus the next one: a run has its session a moment before runCount moves.
      const runs = Array.from({ length: CATCH_UP_RUNS + 1 }, (_, index) => automation.runCount + 1 - index).filter((run) => run > 0)
      const found = await Promise.all(
        runs.map((run) => oc(bot, 'session.get', (client) => client.session.get({ sessionID: runSessionId({ automationId: automation.id, run }) }))),
      )
      // Most runs have no session of their own: only a `{ subagent }` target makes one.
      const missed = found.flatMap((info) => (info instanceof Error || now - info.time.created > CATCH_UP_MAX_AGE_MS ? [] : [info])).slice(0, CATCH_UP_RUNS)
      // Oldest first, so the threads are in order.
      for (const info of missed.reverse()) {
        if (!bot.store.getState().sessionThreads[info.id]) await open({ info, prompt: null })
      }
    }
  }

  return {
    register(bot: Bot) {
      registered.resolve(bot)
    },
    open,
    // After Discord and OpenCode are ready, and again on every reconnect. Returns the unsubscribe.
    start(bot: Bot): () => void {
      started.bot = bot
      const connected = () => {
        addWaitingUsers(bot)
        void catchUp(bot)
      }
      connected()
      return bot.opencode.subscribe((event) => {
        if (event.type === 'server.connected') connected()
      })
    },
    waitsForUser(threadId: string): void {
      waiting.add(threadId)
      if (started.bot?.opencode.connected) addWaitingUsers(started.bot)
    },
  }
}

export type AutomationThreads = ReturnType<typeof createAutomationThreads>
