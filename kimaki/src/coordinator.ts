// Coordinator notes: when a thread session finishes a run, its coordinator learns
// about it, so the coordinator always knows what happened in its project.
//
//   thread run ends ─▶ `kimaki send --wait` prompt, wait not over, target busy? ─▶ no note: the wait prints the answer
//                  ├─▶ run failed?                                       ─▶ error + wake the coordinator
//                  ├─▶ a follower still in the Discord thread?           ─▶ prompted: silent, answer + <shown-to-user>
//                  ├─▶ every follower checked has left the thread?       ─▶ answer + <user-left-thread> + wake
//                  ├─▶ run prompt sent by a coordinator (`sender`)?      ─▶ answer + wake that coordinator
//                  └─▶ else (user steered, routine), channel coordinator? ─▶ silent short note (no answer)
//
//   Followers are the users the bot added to the thread (marker `followers`). Whether they are
//   still members is asked from Discord when the run ends, never cached: a user can leave the
//   thread, or the coordinator removes them (`kimaki thread remove-user`), to follow it only here.
//
//   A silent note (`wake="false"`) starts no generation: the user already saw the answer, and
//   the coordinator would only reply IDLE. It reaches the history with the next prompt.
//
//   user prompt in a thread ─▶ silent <thread-prompt> note right away, so the coordinator
//                              knows every message the user sends to its workers
//
//   coordinator's `kimaki send` starts a thread ─▶ silent <session-started> note right away, so the
//                              coordinator knows the thread when the command output is lost
//
// Who sent the prompt is in its metadata (`sender`, prompt.ts), read from the
// run's messages: no state of its own. The note is a synthetic inbox item, like
// OpenCode's own subagent completion (core/src/session/subagent-completion.ts):
// `resume` decides if it wakes the session.

import { DiscordAPIError, Routes } from 'discord.js'

import { isCoordinatorChannel, oc, projectOf, readMarker, type Bot } from './bot.ts'
import { DiscordError } from './errors.ts'
import type { RunEnded } from './event-loop.ts'
import { createLogger } from './logger.ts'
import { IDLE_REPLY } from './plugin/coordinator.ts'
import type { Sender } from './prompt.ts'
import type { Route } from './routes.ts'
import { finalAnswer, followedThread, formatDuration, formatTokens, readersNotice, sessionUsage, type Message, type ThreadReaders } from './session-events.ts'
import { escapeAttribute, localTimestamp } from './system-prompt.ts'

const logger = createLogger('COORDINATOR')

// The coordinator reads the whole answer of runs it prompted; runs it did not ask for
// only say that they ended, so they stay small in its context.
const WAKE_ANSWER_CHARS = 2_000
const THREAD_PROMPT_CHARS = 1_000
const RUN_PAGE_MESSAGES = 30
// A run longer than this only loses uploads from its first steps.
const MAX_RUN_PAGES = 10

// The messages of the last run, oldest first: pages back until its user prompt.
async function lastRunMessages(bot: Bot, sessionId: string) {
  const messages: Message[] = []
  let cursor: string | undefined
  for (let page = 0; page < MAX_RUN_PAGES; page++) {
    const result = await oc(bot, 'message.list', (client) =>
      client.message.list({ sessionID: sessionId, limit: RUN_PAGE_MESSAGES, ...(cursor ? { cursor } : { order: 'desc' as const }) }),
    )
    if (result instanceof Error) return result
    messages.push(...result.data)
    cursor = result.cursor.next ?? undefined
    if (!cursor || result.data.some((message) => message.type === 'user')) break
  }
  return messages.reverse()
}

// Who sent the run's prompt, from its metadata (prompt.ts): `kimaki send`, a
// routine or a sleep wake. Null when a person typed it.
function runSender(messages: readonly Message[]): Sender | null {
  const prompt = messages.findLast((message) => message.type === 'user')
  if (prompt?.type !== 'user') return null
  const sender: unknown = prompt.metadata?.['sender']
  if (!sender || typeof sender !== 'object') return null
  const sessionId: unknown = Reflect.get(sender, 'sessionId')
  const waitUntil: unknown = Reflect.get(sender, 'waitUntil')
  return { ...(typeof sessionId === 'string' && { sessionId }), ...(typeof waitUntil === 'number' && { waitUntil }) }
}

// The coordinator a session belongs to: the root of its conversation when that is
// a coordinator channel. The sender may be a subagent of that coordinator.
async function coordinatorOf(bot: Bot, sessionId: string): Promise<string | null> {
  const { sessionThreads, roots } = bot.store.getState()
  const conversation = sessionThreads[sessionId]
  if (!conversation || !(await holdsCoordinator(bot, conversation))) return null
  return roots[conversation] ?? null
}

function cut(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, max)}…`
}

// A conversation that is a project channel in coordinator mode holds a coordinator.
async function holdsCoordinator(bot: Bot, conversationId: string): Promise<boolean> {
  if (!isCoordinatorChannel(bot, conversationId)) return false
  const project = await projectOf(bot, conversationId)
  return !(project instanceof Error) && project !== null
}

// The project channel of a session thread, from its view or from Discord.
async function channelOfThread(bot: Bot, threadId: string): Promise<string | null> {
  const view = bot.store.getState().threads[threadId]
  if (view) return view.channelId
  const channel = await bot.discord.channels.fetch(threadId).catch(() => null)
  return channel?.isThread() ? channel.parentId : null
}

// The run's prompt came from `kimaki send --wait`, the run ended before the wait
// ran out and the target still runs: it is waiting in that shell call, which
// prints the answer. A target that is idle lost its wait (shell timeout,
// interrupt), so it gets the note.
async function isWaiting(bot: Bot, target: string): Promise<boolean> {
  const active = await oc(bot, 'session.active', (client) => client.session.active())
  // On a failed check the note goes out: a duplicate is better than a lost result.
  if (active instanceof Error) {
    logger.warn(`wait check of ${target}`, active)
    return false
  }
  return target in active
}

// The context window of the model that ran the last step: how full the session is.
async function contextLimit(bot: Bot, { directory, model }: { directory: string; model: { providerID: string; id: string } }): Promise<number | null> {
  const catalog = await oc(bot, 'model.list', (client) => client.model.list({ location: { directory } }))
  if (catalog instanceof Error) {
    logger.warn(`context limit of ${model.providerID}/${model.id}`, catalog)
    return null
  }
  return catalog.data.find((candidate) => candidate.providerID === model.providerID && candidate.id === model.id)?.limit.context || null
}

// ` context="162k / 1M tokens" duration="2m 5s" ended="2026-12-03T18:42+01:00"`: the coordinator compares
// them with the time of the latest user message to know when a follow-up would rewrite a big, expired cache.
async function usageAttributes(bot: Bot, { directory, messages }: { directory: string; messages: readonly Message[] }): Promise<string> {
  const usage = sessionUsage(messages)
  if (!usage) return ''
  const limit = usage.model ? await contextLimit(bot, { directory, model: usage.model }) : null
  const context = limit ? `${formatTokens(usage.contextTokens)} / ${formatTokens(limit)}` : formatTokens(usage.contextTokens)
  const duration = usage.runMs === null ? '' : ` duration="${formatDuration(usage.runMs)}"`
  return ` context="${context} tokens"${duration} ended="${localTimestamp(usage.endedAt)}"`
}

// One GET per follower; 404 means not a member (or the thread is gone). Not the member list,
// which needs the privileged GUILD_MEMBERS intent.
async function isThreadMember(bot: Bot, { threadId, userId }: { threadId: string; userId: string }): Promise<boolean | DiscordError> {
  return bot.discord.rest.get(Routes.threadMembers(threadId, userId)).then(
    () => true,
    (cause) => (cause instanceof DiscordAPIError && cause.status === 404 ? false : new DiscordError({ operation: `fetch member ${userId} of thread ${threadId}`, cause })),
  )
}

// Which followers of a thread are still members of it, asked from Discord now.
export async function threadReaders(bot: Bot, { threadId, followers }: { threadId: string; followers: readonly string[] }): Promise<ThreadReaders> {
  const checks = await Promise.all(followers.map(async (userId) => ({ userId, member: await isThreadMember(bot, { threadId, userId }) })))
  for (const { member } of checks) if (member instanceof Error) logger.warn(`readers of ${threadId}`, member)
  return {
    threadId,
    members: checks.flatMap(({ userId, member }) => (member === true ? [userId] : [])),
    left: checks.flatMap(({ userId, member }) => (member === false ? [userId] : [])),
  }
}

async function noteRunEnded(bot: Bot, run: RunEnded): Promise<void> {
  const channelId = await channelOfThread(bot, run.threadId)
  // The coordinator's own runs, and threads outside any project channel.
  if (!channelId || channelId === run.threadId) return
  const [info, messages] = await Promise.all([
    oc(bot, 'session.get', (client) => client.session.get({ sessionID: run.sessionId })),
    lastRunMessages(bot, run.sessionId),
  ])
  if (info instanceof Error) return logger.warn(`note of ${run.sessionId}`, info)
  if (messages instanceof Error) return logger.warn(`answer of ${run.sessionId}`, messages)
  const marker = readMarker(info.metadata)
  const sender = runSender(messages)
  // TODO: also note sessions on other machines (remote `kimaki send`, OpenCode workspaces).
  // Their bot cannot reach this OpenCode server: relay the note through a Discord envelope
  // in the coordinator channel, like remote-send.ts does for prompts.
  // It gets the answer only of runs it prompted; a run the user steered in the thread or a
  // routine started only says that it ended.
  const sentBy = sender?.sessionId ? await coordinatorOf(bot, sender.sessionId) : null
  const target = sentBy ?? (isCoordinatorChannel(bot, channelId) ? bot.store.getState().roots[channelId] : undefined)
  if (!target || target === run.sessionId) return
  if (sender?.waitUntil !== undefined && Date.now() < sender.waitUntil && (await isWaiting(bot, target))) return
  const state = run.error ? 'error' : 'completed'
  const title = info.title || 'Untitled'
  const routine = marker?.task ? ` routine="#${marker.task.id}"` : ''
  const stats = await usageAttributes(bot, { directory: info.location.directory, messages })
  const prompted = sentBy !== null
  const followed = run.error ? null : followedThread(info.metadata)
  const readers = followed ? await threadReaders(bot, followed) : null
  // A follower still in the thread saw the answer there: a report in the channel would repeat it.
  // When every follower left, only the coordinator can tell them. A failed check counts as
  // neither: a run it prompted then wakes it, a duplicate is better than a lost answer.
  const notice = readers ? readersNotice(readers) : null
  const shown = readers !== null && readers.members.length > 0
  const left = !shown && notice !== null
  // Only a failure, or an answer the user has not seen, needs a coordinator turn now.
  const wake = run.error !== null || (!shown && (prompted || left))
  const answered = prompted || left
  const open = `<session-finished sessionID="${run.sessionId}" threadID="${run.threadId}" state="${state}" title="${escapeAttribute(title)}"${routine}${stats} prompt="${prompted ? 'yours' : 'other'}" wake="${wake}">`
  const text = [
    open,
    // A run the coordinator did not ask for has no answer here: its prompt already reached the
    // coordinator as a <thread-prompt> note, and the answer is one `kimaki session read` away.
    ...(run.error ? [cut(run.error, WAKE_ANSWER_CHARS)] : answered ? [cut(finalAnswer(messages) ?? 'Finished without a text answer.', WAKE_ANSWER_CHARS)] : []),
    `More: kimaki session read ${run.sessionId}`,
    run.error
      ? `This run stopped with an error before it finished. Read the session, then continue the work if it should go on: a follow-up to the thread when the error was temporary, or a new worker. Tell the user in a few plain sentences, with the thread link <#${run.threadId}> once, only when they must act or the work cannot go on. Otherwise reply exactly ${IDLE_REPLY}.`
      : left
        ? notice
        : !prompted
          ? `You did not prompt this run and it did not wake you: the user saw its answer in the thread. Read the session only when it changes what you do next, for example a step you planned after it.`
          : shown
            ? `${notice}\nThis note did not wake you. Check it against the goal when it matters for what you do next.`
            : `The user sees nothing else about this. When it is work they asked for, a failure or a decision they must make, tell them the outcome in a few plain sentences, with the thread link <#${run.threadId}> once. Otherwise reply exactly ${IDLE_REPLY}.`,
    '</session-finished>',
  ].join('\n')
  const sent = await oc(bot, 'session.synthetic', (client) =>
    client.session.synthetic({
      sessionID: target,
      text,
      description: `${title} finished`,
      metadata: { source: 'kimaki-session', sessionID: run.sessionId, threadID: run.threadId, title, state, prompted, wake },
      resume: wake,
    }),
  )
  if (sent instanceof Error) return logger.warn(`note of ${run.sessionId} to ${target}`, sent)
  logger.log(`${wake ? 'woke' : 'noted'} coordinator ${target}: ${run.sessionId} ${state}`)
}

// A person wrote to a worker thread directly (a reply, a steer, /queue, a voice message):
// the coordinator gets the prompt as a silent note at once (delivered at its next step).
// Runs interrupted by the next message never end with a note, so this is the only record of them.
export async function noteThreadPrompt(
  bot: Bot,
  { sessionId, threadId, threadName, text, username, kind }: { sessionId: string; threadId: string; threadName: string; text: string; username: string; kind: Route['kind'] },
): Promise<void> {
  if (!coordinatorModeUsed(bot)) return
  const channelId = await channelOfThread(bot, threadId)
  // Prompts in the coordinator channel itself are the coordinator's own conversation.
  if (!channelId || channelId === threadId || !isCoordinatorChannel(bot, channelId)) return
  const target = bot.store.getState().roots[channelId]
  if (!target || target === sessionId) return
  const note = [
    `<thread-prompt sessionID="${sessionId}" threadID="${threadId}" title="${escapeAttribute(threadName)}" username="${escapeAttribute(username)}" kind="${kind}">`,
    'The user sent this message directly in that worker thread, not to you. The worker handles it.',
    cut(text, THREAD_PROMPT_CHARS),
    '</thread-prompt>',
  ].join('\n')
  const sent = await oc(bot, 'session.synthetic', (client) =>
    client.session.synthetic({
      sessionID: target,
      text: note,
      description: `${username} wrote in ${threadName}`,
      metadata: { source: 'kimaki-thread-prompt', sessionID: sessionId, threadID: threadId },
      resume: false,
    }),
  )
  if (sent instanceof Error) return logger.warn(`thread prompt of ${sessionId} to ${target}`, sent)
  logger.log(`noted thread prompt of ${sessionId} in coordinator ${target}`)
}

// A coordinator's `kimaki send` started a new thread (a worker or a btw fork). The command prints
// the thread too, but a user message interrupts the coordinator's shell call and that output is
// lost: without this note the coordinator started the same worker a second time.
export async function noteWorkerStarted(
  bot: Bot,
  { sender, sessionId, threadId, title }: { sender: Sender | undefined; sessionId: string; threadId: string; title: string },
): Promise<void> {
  if (!sender?.sessionId || !coordinatorModeUsed(bot)) return
  const target = await coordinatorOf(bot, sender.sessionId)
  if (!target || target === sessionId) return
  const note = [
    `<session-started sessionID="${sessionId}" threadID="${threadId}" title="${escapeAttribute(title)}">`,
    `Your \`kimaki send\` started this thread, also when the command was interrupted or printed nothing. Never start it a second time: send new input to it as a follow-up (kimaki send --thread ${threadId}).`,
    '</session-started>',
  ].join('\n')
  const sent = await oc(bot, 'session.synthetic', (client) =>
    client.session.synthetic({
      sessionID: target,
      text: note,
      description: `${title} started`,
      metadata: { source: 'kimaki-session-started', sessionID: sessionId, threadID: threadId },
      resume: false,
    }),
  )
  if (sent instanceof Error) return logger.warn(`start of ${sessionId} to ${target}`, sent)
  logger.log(`noted start of ${sessionId} in coordinator ${target}`)
}

// No channel in coordinator mode: no note to send, so no OpenCode reads.
function coordinatorModeUsed(bot: Bot): boolean {
  return bot.coordinatorDefault || Object.values(bot.store.getState().coordinator).includes(true)
}

export type CoordinatorNotes = ReturnType<typeof createCoordinatorNotes>

export function createCoordinatorNotes() {
  const registered: { bot: Bot | null } = { bot: null }
  const pending = new Map<RunEnded, string>()
  return {
    register(bot: Bot) {
      registered.bot = bot
    },
    runEnded(run: RunEnded) {
      const bot = registered.bot
      if (!bot || !coordinatorModeUsed(bot)) return
      const channelId = bot.store.getState().threads[run.threadId]?.channelId
      if (channelId === run.threadId) return
      // Start before the reducer clears the worker's turn. The channel is not idle
      // between the end of the run and handing its completion to OpenCode.
      if (channelId) pending.set(run, channelId)
      void noteRunEnded(bot, run).finally(() => pending.delete(run))
    },
    isFinishing(channelId: string): boolean {
      for (const channel of pending.values()) if (channel === channelId) return true
      return false
    },
  }
}
