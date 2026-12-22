// Input into existing sessions (spec 27.2): prompts, steering, commands,
// shells, queue edits, /abort, /undo and /redo, and `kimaki send`. Callers
// (ingress, slash commands, buttons, CLI, scheduler) get an ack back. Session
// output is never rendered here: it arrives through the event stream.
//
// A new plain message interrupts the run (spec 9.1, corrected in section 20):
//
//   cancel pending questions ─▶ reject pending permissions ─▶ interrupt(resume: false)
//     ─▶ prompt(steer)
//
// Interrupt first, then prompt: the new prompt's wake starts the next
// execution with "input" scope, which runs queued items after it. The other
// order (prompt, then interrupt with resume) parks queued items for good.

import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import { Events, MessageFlags, type Message } from 'discord.js'
import * as errore from 'errore'

import {
  fetchConversation,
  modelFlags,
  oc,
  projectChannelOf,
  projectOf,
  rootSession,
  routeText,
  textChannel,
  threadOfSession,
  type Author,
  type Bot,
  type Conversation,
  type ModelChoice,
  type PromptFile,
} from './bot.ts'
import { noteThreadPrompt } from './coordinator.ts'
import { ConfigError, DbError, DiscordError, OpenCodeError, OpenCodeUnavailableError } from './errors.ts'
import { formatError, NOTIFY_MESSAGE_FLAGS } from './format-parts.ts'
import { createLogger } from './logger.ts'
import type { SendInput } from './lock-routes.ts'
import { discordMessageId, formatEcho, queuedItems } from './queue.ts'
import { noAnswerError, parseRemoteResult, remoteEnvelope, promptFilePath, REMOTE_TIMEOUT_MS, type RemoteResult } from './remote-send.ts'
import { parseTextMessage, type Route } from './routes.ts'
import { allMessages } from './session-events.ts'
import {
  addFollowers,
  agentSelection,
  askBtw,
  conversationProject,
  ensureSessionMarker,
  forkWithPrompt,
  isSessionGone,
  liveProject,
  recordBtwMessage,
  replaceGoneSession,
  startSession,
  switchAgent,
  switchModel,
  withVariant,
} from './sessions.ts'
import { cancelSleep } from './sleeps.ts'
import type { ScheduledRun } from './system-prompt.ts'
import { attachmentsBlock, stripTurnContext, type PromptAttachment, type TurnContext } from './system-prompt.ts'
import { isBusy, sessionTree, type UploadFile } from './thread-reducer.ts'
import { resolveWorkingDirectory } from './worktrees.ts'

const logger = createLogger('PROMPT')


// Who sent a prompt that no person typed in Discord: `kimaki send`, routines,
// remote sends, sleep wakes. Stored in the prompt metadata; at the run end
// coordinator.ts reads it: only a run a coordinator prompted wakes that coordinator.
export type Sender = {
  // The session whose shell ran `kimaki send` (OPENCODE_SESSION_ID).
  sessionId?: string
  // `kimaki send --wait`: until this time (epoch ms) the sender waits for the result itself, so a run that ends before it sends no note.
  waitUntil?: number
}

// Long enough for almost every prompt, short enough that a pasted log stays readable.
const LOGGED_PROMPT_CHARS = 4000

// Logs every input before anything can fail, so a prompt of a session that
// never started can be copied back from kimaki.log. JSON keeps it on one line.
export function logPrompt({ route, author, target, files = [] }: { route: Route; author: Author; target: string; files?: readonly PromptFile[] }) {
  const text = routeText(route)
  const cut = text.length > LOGGED_PROMPT_CHARS ? `${text.slice(0, LOGGED_PROMPT_CHARS)}... (${text.length - LOGGED_PROMPT_CHARS} more chars)` : text
  const attached = files.length > 0 ? `, files: ${files.map((file) => file.name).join(', ')}` : ''
  logger.log(`${route.kind} from ${author.username} in ${target}${attached}: ${JSON.stringify(cut)}`)
}

// Prompt IDs map a Discord message to its inbox item without stored state (spec 9.2.2).
export function promptIdForMessage(messageId: string): string {
  return `msg_discord_${messageId}`
}

export async function prompt(
  bot: Bot,
  {
    sessionId,
    threadId,
    threadName,
    text,
    author,
    messageId,
    delivery,
    files = [],
    skills = [],
    id = promptIdForMessage(messageId),
    echo,
    sender,
    resume,
  }: {
    sessionId: string
    threadId: string
    threadName: string
    text: string
    author: Author
    // The Discord message (or interaction) this prompt came from.
    messageId: string
    delivery: 'steer' | 'queue'
    // false: stored in the inbox without starting a run; the next run takes it.
    resume?: boolean
    files?: readonly PromptFile[]
    // Skill IDs attached to the prompt (`/<skill>-skill`).
    skills?: readonly string[]
    id?: string
    // Line the thread shows when OpenCode takes the prompt (queue.ts), for
    // inputs that have no Discord message: wakes, scheduled runs.
    echo?: string
    // Unset: a person typed it in Discord.
    sender?: Sender
  },
): Promise<OpenCodeUnavailableError | OpenCodeError | void> {
  const { attached, attachments } = await splitPromptFiles(files)
  // The text stays as the user wrote it. The plugin renders the <discord-user>
  // context from this metadata into the model request only (turnContext()).
  const discord: TurnContext = { userId: author.id, username: author.username, messageId, threadId, threadName, attachments }
  const result = await oc(bot, 'session.prompt', (client) =>
    client.session.prompt({
      sessionID: sessionId,
      id,
      text,
      files: attached,
      ...(skills.length > 0 && { skills: skills.map((skill) => ({ id: skill })) }),
      delivery,
      ...(resume === false && { resume }),
      metadata: { discord: { ...discord, ...(echo && { echo }) }, ...(sender && { sender }), ...(resume === false && { note: true }) },
    }),
  )
  if (result instanceof Error) return result
}

// OpenCode V2 shows the model only png/jpeg/gif/webp images, PDFs and text
// files; it drops other files silently, and one file over 20 MB fails the
// whole prompt (core/src/session/prompt.ts, session/runner/to-llm-message.ts).
// Those go to the model as local paths instead.
const OPENCODE_MAX_ATTACHMENT_BYTES = 20 * 1024 * 1024
const INLINE_MEDIA_EXTENSIONS = new Set(['.png', '.jpg', '.jpeg', '.gif', '.webp', '.pdf'])

// `attachments` keeps every file in the user's order, so "the second image" resolves.
async function splitPromptFiles(files: readonly PromptFile[]) {
  const attached: Array<{ uri: string; name: string }> = []
  const attachments: PromptAttachment[] = []
  for (const file of files) {
    const local = promptFilePath(file)
    const stat = await fs.promises.stat(local).catch(() => null)
    const tooBig = stat !== null && stat.size > OPENCODE_MAX_ATTACHMENT_BYTES
    if (!tooBig) attached.push({ uri: file.uri, name: file.name })
    // Text files count as not inline: the extension cannot tell text from binary.
    attachments.push({ name: file.name, path: local, inline: !tooBig && INLINE_MEDIA_EXTENSIONS.has(path.extname(file.name).toLowerCase()) })
  }
  return { attached, attachments }
}

// Questions and permissions of the thread that wait for the user. `sessionId`: only those of
// that session and its subagents (a steer of the root leaves a btw's questions alone), else all.
export async function cancelPendingUi(bot: Bot, { threadId, sessionId, signal }: { threadId: string; sessionId?: string; signal?: AbortSignal }): Promise<OpenCodeUnavailableError | OpenCodeError | void> {
  if (!bot.opencode.endpoint) return new OpenCodeUnavailableError({ reason: 'not connected' })
  const view = bot.store.getState().threads[threadId]
  if (!view) return
  const tree = sessionId ? sessionTree(view, sessionId) : null
  const owned = (item: { sessionId: string }) => !tree || tree.has(item.sessionId)
  const forms = Object.entries(view.forms).filter(([, form]) => owned(form)).map(([formID, form]) =>
    oc(bot, 'session.form.cancel', (client) => client.session.form.cancel({ sessionID: form.sessionId, formID }, { signal })),
  )
  const permissions = Object.entries(view.permissions).filter(([, request]) => owned(request)).map(([requestID, request]) =>
    oc(bot, 'permission.reply', (client) => client.permission.reply({ sessionID: request.sessionId, requestID, decision: 'reject' }, { signal })),
  )
  // Settled meanwhile by someone else is fine: log and go on.
  for (const result of await Promise.all([...forms, ...permissions])) {
    if (result instanceof Error) logger.warn(`cancel pending UI in ${threadId}`, result)
  }
}

export async function interrupt(bot: Bot, sessionId: string): Promise<OpenCodeUnavailableError | OpenCodeError | void> {
  const result = await oc(bot, 'session.interrupt', (client) => client.session.interrupt({ sessionID: sessionId, resume: false }))
  if (result instanceof Error) return result
}

// A plain message: it replaces whatever the session is doing.
export async function steer(
  bot: Bot,
  input: {
    sessionId: string
    threadId: string
    threadName: string
    text: string
    author: Author
    messageId: string
    files?: readonly PromptFile[]
    skills?: readonly string[]
    echo?: string
    sender?: Sender
  },
): Promise<OpenCodeUnavailableError | OpenCodeError | void> {
  const cancelled = await cancelPendingUi(bot, { threadId: input.threadId, sessionId: input.sessionId })
  if (cancelled instanceof Error) return cancelled
  const interrupted = await interrupt(bot, input.sessionId)
  if (interrupted instanceof Error) return interrupted
  return prompt(bot, { ...input, delivery: 'steer' })
}

export async function cancelQueuedPrompt(bot: Bot, { threadId, inboxID, signal }: { threadId: string; inboxID: string; signal?: AbortSignal }) {
  const sessionId = rootSession(bot, threadId)
  if (sessionId instanceof Error) return sessionId
  const result = await oc(bot, 'session.inbox.cancel', (client) => client.session.inbox.cancel({ sessionID: sessionId, inboxID }, { signal }))
  if (result instanceof Error) return result
}

// Cancels queued items: one by 1-based position, or all of them. Returns the text of each
// removed prompt, so the caller can show what is gone.
export async function clearQueue(
  bot: Bot,
  { threadId, position, signal }: { threadId: string; position?: number | null; signal?: AbortSignal },
): Promise<OpenCodeUnavailableError | OpenCodeError | { cleared: string[] }> {
  const sessionId = rootSession(bot, threadId)
  if (sessionId instanceof Error) return sessionId
  const inbox = await oc(bot, 'session.inbox.list', (client) => client.session.inbox.list({ sessionID: sessionId }, { signal }))
  if (inbox instanceof Error) return inbox
  const queued = inbox.flatMap((item) => (item.type === 'user' && item.delivery === 'queue' ? [item] : []))
  const targets = position ? queued.slice(position - 1, position) : queued
  // Read before cancelling: the view has the text as the thread showed it (a queued command by its typed name).
  const view = bot.store.getState().threads[threadId]
  const shown = new Map(view ? queuedItems(view).map((item) => [item.inboxID, item.text]) : [])
  for (const item of targets) {
    const result = await cancelQueuedPrompt(bot, { threadId, inboxID: item.id, signal })
    if (result instanceof Error) return result
  }
  return { cleared: targets.map((item) => shown.get(item.id) ?? stripTurnContext(item.payload.text)) }
}

export { abort } from './abort.ts'

// An edited queued message: queue the new text, then cancel the old item. In this order both
// wait for a moment with the same message, so the queue slice keeps the ⏳ and shows nothing (queue.ts).
// OpenCode can change neither an item's text nor its position: the new text waits at the end.
// false: the edit cannot apply, because the new text is no queued prompt or the old item started meanwhile.
export async function requeueEdited(
  bot: Bot,
  { message, inboxID, files }: { message: Message; inboxID: string; files: readonly PromptFile[] },
): Promise<OpenCodeUnavailableError | OpenCodeError | boolean> {
  const route = parseTextMessage({ content: message.content })
  const text = route === null ? (files.length > 0 ? '' : null) : route.kind === 'queue' || route.kind === 'steer' ? route.text : null
  if (text === null) return false
  const sessionId = rootSession(bot, message.channelId)
  if (sessionId instanceof Error) return sessionId
  const author = { id: message.author.id, username: message.author.username }
  logPrompt({ route: { kind: 'queue', text }, author, target: `edited message in ${message.channelId}`, files })
  // IDs are unique per item: every edit gets its own.
  const id = `${promptIdForMessage(message.id)}_e${message.editedTimestamp ?? Date.now()}`
  const thread = message.channel.isThread() ? message.channel : null
  const queued = await prompt(bot, { sessionId, threadId: message.channelId, threadName: thread?.name ?? '', text, author, messageId: message.id, delivery: 'queue', files, id })
  if (queued instanceof Error) return queued
  const cancelled = await cancelQueuedPrompt(bot, { threadId: message.channelId, inboxID })
  if (!(cancelled instanceof Error)) return true
  // The old item started meanwhile: the edit came too late, so its copy must not run too.
  logger.warn(`edit of queued ${message.id} came too late`, cancelled)
  const dropped = await cancelQueuedPrompt(bot, { threadId: message.channelId, inboxID: id })
  if (dropped instanceof Error) return dropped
  return false
}

// `!cmd` (spec 9.2.1): native session.shell, not interrupting and not
// queued. The request returns only when the command ends, so it is never
// awaited; output arrives as session.shell.* events.
export function shell(bot: Bot, { threadId, sessionId, command }: { threadId: string; sessionId: string; command: string }) {
  const client = bot.opencode.endpoint?.client
  if (!client) return new OpenCodeUnavailableError({ reason: 'not connected' })
  void client.session
    .shell({ sessionID: sessionId, command })
    .catch((cause) => new OpenCodeError({ operation: 'session.shell', cause }))
    .then((result) => {
      if (!(result instanceof Error)) return
      logger.error(`shell in ${threadId} failed`, result)
      bot.effects.run(threadId, [{ type: 'send', text: formatError(result.message), notify: true }])
    })
}

// User shells of a session that still run (for /abort).
export async function killShells(bot: Bot, { sessionId, signal }: { sessionId: string; signal: AbortSignal }): Promise<OpenCodeUnavailableError | OpenCodeError | void> {
  const info = await oc(bot, 'session.get', (client) => client.session.get({ sessionID: sessionId }, { signal }))
  if (info instanceof Error) return info
  const location = { directory: info.location.directory }
  const shells = await oc(bot, 'shell.list', (client) => client.shell.list({ location }, { signal }))
  if (shells instanceof Error) return shells
  const running = shells.data.filter((item) => item.status === 'running' && item.metadata['sessionID'] === sessionId)
  for (const item of running) {
    const removed = await oc(bot, 'shell.remove', (client) => client.shell.remove({ id: item.id, location }, { signal }))
    if (removed instanceof Error) return removed
  }
}

// `/name args`: an OpenCode command when the project has it, else plain text.
async function command(
  bot: Bot,
  input: {
    sessionId: string
    threadId: string
    threadName: string
    directory: string
    route: Extract<Route, { kind: 'command' }>
    author: Author
    messageId: string
    files: readonly PromptFile[]
    echo?: string
  },
): Promise<OpenCodeUnavailableError | OpenCodeError | void> {
  const { route } = input
  const commands = await oc(bot, 'command.list', (client) => client.command.list({ location: { directory: input.directory } }))
  if (commands instanceof Error) return commands
  const typed = `/${route.name}${route.arguments ? ` ${route.arguments}` : ''}`
  if (!commands.data.some((candidate) => candidate.name === route.name)) {
    if (route.queue) return prompt(bot, { ...input, text: typed, delivery: 'queue' })
    return steer(bot, { ...input, text: typed })
  }
  if (!route.queue) {
    const cancelled = await cancelPendingUi(bot, { threadId: input.threadId, sessionId: input.sessionId })
    if (cancelled instanceof Error) return cancelled
    const interrupted = await interrupt(bot, input.sessionId)
    if (interrupted instanceof Error) return interrupted
  }
  const { attached, attachments } = await splitPromptFiles(input.files)
  const block = attachmentsBlock(attachments)
  bot.eventLoop.dispatch(input.threadId, { type: 'kimaki.command', text: typed, username: input.author.username, messageId: discordMessageId(input.messageId), echo: input.echo ?? null })
  const result = await oc(bot, 'session.command', (client) =>
    client.session.command({
      sessionID: input.sessionId,
      name: route.name,
      text: block ? `${route.arguments}\n\n${block}`.trim() : route.arguments,
      files: attached,
      delivery: route.queue ? 'queue' : 'steer',
    }),
  )
  if (result instanceof Error) {
    bot.eventLoop.dispatch(input.threadId, { type: 'kimaki.command-failed' })
    return result
  }
}

// A route for an existing session (every kind that stays in its thread).
export async function runInSession(
  bot: Bot,
  {
    sessionId,
    threadId,
    threadName,
    directory,
    route,
    author,
    messageId,
    files,
    echo,
    sender,
    model,
  }: {
    sessionId: string
    threadId: string
    threadName: string
    directory: string
    route: Exclude<Route, { kind: 'btw' | 'fork' | 'new-session' }>
    author: Author
    messageId: string
    files: readonly PromptFile[]
    echo?: string
    sender?: Sender
    model?: ModelChoice | null
  },
) {
  const base = { sessionId, threadId, threadName, author, messageId, files, echo, sender }
  switch (route.kind) {
    case 'shell':
      return shell(bot, { threadId, sessionId, command: route.command })
    case 'command':
      return command(bot, { ...base, directory, route })
    case 'skill':
      return steer(bot, { ...base, text: route.arguments, skills: [route.id] })
    case 'queue':
      // A queued voice message does not switch the agent: that would change the running turn.
      if (route.agent) logger.log(`ignoring agent ${route.agent} of a queued message`)
      return prompt(bot, { ...base, text: route.text, delivery: onlyNotesPending(bot, threadId) ? 'steer' : 'queue' })
    case 'steer': {
      const agent = route.agent
      if (agent) {
        const switched = await switchAgent(bot, { sessionId, directory, agent, model })
        if (switched instanceof Error) return switched
      }
      return steer(bot, { ...base, text: route.text })
    }
  }
}

// Idle with only notes waiting: a queued prompt would wake a run that answers the notes alone
// first (OpenCode promotes steers before the queue head). As a steer it runs with them.
function onlyNotesPending(bot: Bot, threadId: string): boolean {
  const view = bot.store.getState().threads[threadId]
  return !!view && !isBusy(view) && view.inbox.length > 0 && view.inbox.every((item) => item.note)
}

// One entry point for thread input of every source (spec 9.4).
export async function dispatch(
  bot: Bot,
  {
    conversation,
    route,
    author,
    messageId,
    files = [],
    echo,
    sender,
    model,
    parentSessionId,
    btw,
  }: {
    conversation: Conversation
    route: Route
    author: Author
    messageId: string
    files?: readonly PromptFile[]
    echo?: string
    sender?: Sender
    model?: ModelChoice | null
    // `kimaki send --parent-session`: only a fork or btw records it, the session itself exists.
    parentSessionId?: string
    // The input continues this btw session (a Discord reply to one of its messages), not the root.
    btw?: string
  },
) {
  // askBtw, forkWithPrompt and startSession log their own input.
  if (route.kind !== 'btw' && route.kind !== 'fork' && route.kind !== 'new-session') {
    logPrompt({ route, author, target: `${btw ? `btw ${btw} in ` : ''}${conversation.isThread() ? 'thread' : 'coordinator'} ${conversation.id}`, files })
  }
  if (btw && (route.kind === 'shell' || route.kind === 'command')) {
    return new ConfigError({ reason: 'A reply to a btw answer continues that btw with a prompt. Send shell and OpenCode commands without replying: they run in the main session.' })
  }
  const bound = rootSession(bot, conversation.id)
  if (bound instanceof Error) return bound
  // New input for the root supersedes its pending `kimaki sleep`. A btw or a fork runs beside it.
  if (!btw && route.kind !== 'btw' && route.kind !== 'fork') await cancelSleep(bot, bound)
  const found = await conversationProject(bot, conversation)
  const replaced = !btw && found instanceof Error && isSessionGone(found) ? await replaceGoneSession(bot, { conversation, sessionId: bound, route, author }) : null
  if (replaced instanceof Error) return replaced
  const root = replaced ?? bound
  const project = replaced ? await conversationProject(bot, conversation) : found
  if (project instanceof Error) return project
  const sessionId = btw ?? root
  if (btw) {
    // Routes it again when a rebind or a cold view lost it; the reply joins its messages.
    bot.eventLoop.bindBtw({ threadId: conversation.id, sessionId: btw })
    // A `. btw` reply asks a new btw, which owns its question message (askBtw).
    const recorded = route.kind !== 'btw' && discordMessageId(messageId) ? await recordBtwMessage(bot, { messageId, sessionId: btw }) : undefined
    if (recorded instanceof Error) return recorded
  }
  const marked = await ensureSessionMarker(bot, {
    sessionId,
    conversation,
    channelId: project.channelId,
    directory: project.directory,
    userId: author.id,
  })
  if (marked instanceof Error) return marked
  // Input to a worker thread: its coordinator learns about it now, without waking (the run's end wakes it).
  // A new session or a fork reaches it as a <session-started> note instead (sessions.ts).
  if (!btw && conversation.isThread() && route.kind !== 'new-session' && route.kind !== 'fork') {
    void noteThreadPrompt(bot, { sessionId, threadId: conversation.id, threadName: conversation.name, text: routeText(route), username: author.username, kind: route.kind, sender })
  }
  switch (route.kind) {
    case 'btw':
      return askBtw(bot, { source: conversation, sessionId, text: route.text, author, messageId, files, agent: route.agent, model, parentSessionId, sender, echo })
    case 'fork':
      return forkWithPrompt(bot, { source: conversation, sessionId, text: route.text, author, messageId, files, agent: route.agent, model, parentSessionId, sender })
    case 'new-session':
      // A fresh conversation in the same channel, with no history.
      return startSession(bot, {
        channelId: project.channelId,
        directory: project.directory,
        route: { kind: 'steer', text: route.text, ...(route.agent && { agent: route.agent }) },
        author,
        messageId,
        startMessageId: null,
        files,
        sender,
      })
    default: {
      // The coordinator keeps its agent and model: a worker's `kimaki send --agent <current_agent>` names the worker's agent.
      const coordinator = !conversation.isThread() && !btw
      if (coordinator && route.kind === 'steer' && route.agent) logger.log(`ignoring agent ${route.agent} of a prompt to coordinator ${conversation.id}`)
      return runInSession(bot, {
        sessionId,
        threadId: conversation.id,
        threadName: conversation.name,
        directory: project.directory,
        route: coordinator && route.kind === 'steer' ? { kind: 'steer', text: route.text } : route,
        author,
        messageId,
        files,
        echo,
        sender,
        model: coordinator ? null : model,
      })
    }
  }
}

// --- Session history: /undo, /redo.

// Revert needs an idle session: stop the run first, like the OpenCode TUI.
async function idleSession(bot: Bot, threadId: string) {
  const sessionId = rootSession(bot, threadId)
  if (sessionId instanceof Error) return sessionId
  const view = bot.store.getState().threads[threadId]
  if (view && isBusy(view)) {
    const interrupted = await interrupt(bot, sessionId)
    if (interrupted instanceof Error) return interrupted
    const waited = await oc(bot, 'session.wait', (client) => client.session.wait({ sessionID: sessionId }))
    if (waited instanceof Error) return waited
  }
  const info = await oc(bot, 'session.get', (client) => client.session.get({ sessionID: sessionId }))
  if (info instanceof Error) return info
  // All user messages, oldest first: revert boundaries are user messages.
  const messages = await oc(bot, 'message.list', (client) => allMessages({ client, sessionId, type: 'user' }))
  if (messages instanceof Error) return messages
  return { sessionId, revert: info.revert?.messageID ?? null, messages }
}

// Undo only rewinds the conversation: `files: false` makes OpenCode skip snapshot.restore,
// so the project files stay as they are.
// TODO: let users opt in to reverting files too (setting or /undo option) if they ask for it.
const revertFiles = false

// Hides the last turn. Repeating goes one turn further back.
export async function undo(bot: Bot, { threadId }: { threadId: string }) {
  const session = await idleSession(bot, threadId)
  if (session instanceof Error) return session
  const { messages } = session
  const boundary = session.revert ? messages.findIndex((message) => message.id === session.revert) : messages.length
  const target = messages[boundary - 1]
  if (!target) return { reverted: false }
  const staged = await oc(bot, 'session.revert.stage', (client) =>
    client.session.revert.stage({ sessionID: session.sessionId, messageID: target.id, files: revertFiles }),
  )
  if (staged instanceof Error) return staged
  return { reverted: true }
}

// One turn forward again; past the last turn the revert is cleared.
export async function redo(bot: Bot, { threadId }: { threadId: string }) {
  const session = await idleSession(bot, threadId)
  if (session instanceof Error) return session
  if (!session.revert) return { restored: 'nothing' as const }
  const index = session.messages.findIndex((message) => message.id === session.revert)
  const next = index >= 0 ? session.messages[index + 1] : undefined
  if (!next) {
    const cleared = await oc(bot, 'session.revert.clear', (client) => client.session.revert.clear({ sessionID: session.sessionId }))
    if (cleared instanceof Error) return cleared
    return { restored: 'all' as const }
  }
  const staged = await oc(bot, 'session.revert.stage', (client) =>
    client.session.revert.stage({ sessionID: session.sessionId, messageID: next.id, files: revertFiles }),
  )
  if (staged instanceof Error) return staged
  return { restored: 'step' as const }
}

// --- `kimaki send` and remote sends.

// The target channel belongs to another machine: post an envelope there and
// wait for that machine's bot to answer with the result (remote-send.ts).
async function remoteSend(bot: Bot, input: SendInput) {
  const targetId = input.threadId ?? input.channelId
  if (!targetId) return new ConfigError({ reason: 'Remote sends require --channel or --thread' })
  const target = await bot.discord.channels
    .fetch(targetId)
    .catch((cause) => new DiscordError({ operation: 'fetch remote target', cause }))
  if (target instanceof Error) return target
  if (!target?.isSendable()) return new ConfigError({ reason: 'Remote target is not sendable' })
  const envelope = remoteEnvelope(input)
  if (envelope instanceof Error) return envelope
  type Result = Error | RemoteResult
  return new Promise<Result>((resolve) => {
    const finish = (result: Result) => {
      clearTimeout(timer)
      bot.discord.off(Events.MessageCreate, receive)
      resolve(result)
    }
    const receive = (message: Message) => {
      if (message.author.id !== bot.discord.user?.id || message.channelId !== targetId) return
      const result = parseRemoteResult({ footer: message.embeds[0]?.footer?.text, requestId: envelope.requestId })
      if (result) finish(result)
    }
    const timer = setTimeout(() => finish(noAnswerError()), REMOTE_TIMEOUT_MS)
    bot.discord.on(Events.MessageCreate, receive)
    void target
      .send({ content: envelope.content, embeds: [{ footer: { text: envelope.footer } }], files: envelope.attachments, allowedMentions: { parse: [] }, flags: MessageFlags.SuppressNotifications })
      .catch((cause) => finish(new DiscordError({ operation: 'send remote envelope', cause })))
  })
}

// The model a `kimaki send` follow-up switches to: --model, else the model a new --agent brings,
// else the session's own. --variant sets its thinking level; OpenCode keeps it for the session.
async function followUpModel(
  bot: Bot,
  { sessionId, model, variant, agent }: { sessionId: string; model: { providerID: string; id: string } | null; variant: string | null; agent?: string },
): Promise<Error | ModelChoice | null> {
  if (!variant) return model && { ...model, variant: null }
  const info = await oc(bot, 'session.get', (client) => client.session.get({ sessionID: sessionId }))
  if (info instanceof Error) return info
  const directory = info.location.directory
  const selected = !model && agent ? await agentSelection(bot, { directory, agent }) : null
  if (selected instanceof Error) return selected
  // Naming the session's current agent keeps its model, like switchAgent.
  const agentModel = selected && selected.agent !== info.agent ? selected.model : null
  return withVariant(bot, { directory, model: model ?? agentModel ?? info.model ?? null, agent: selected?.agent ?? info.agent ?? null, variant })
}

// `localOnly`: never forward to another machine (remote envelopes, scheduled runs).
// `task`: a scheduled run; its input shows as "» routine #N: prompt".
// `shownIn`: a Discord message that already shows the prompt (remote envelope, clicked buttons).
// Without it the thread shows the prompt as an echo.
export async function send(
  bot: Bot,
  input: SendInput,
  { localOnly = false, task, shownIn }: { localOnly?: boolean; task?: ScheduledRun; shownIn?: string } = {},
) {
  if (input.worktree !== undefined && (input.cwd || input.threadId || input.sessionId || input.notifyOnly)) {
    return new ConfigError({ reason: '--worktree requires a new session without --cwd or --notify-only.' })
  }
  if (input.baseBranch && input.worktree === undefined) return new ConfigError({ reason: '--base-branch requires --worktree.' })
  if (input.permissions?.length && (input.threadId || input.sessionId || input.notifyOnly)) {
    return new ConfigError({ reason: '--permission applies only to new sessions. Start a new session without --thread, --session, or --notify-only' })
  }
  const userIds = (input.user ?? []).map((user) => user.replace(/[<@!>]/g, ''))
  const author = { id: userIds[0] ?? bot.discord.user!.id, username: task ? `routine #${task.id}` : 'CLI' }
  // Every --user joins the thread; startSession adds them to a new session itself.
  // Not awaited: the prompt does not wait for Discord round trips.
  const addMembers = (thread: Conversation, ids: readonly string[]) => {
    // A coordinator channel has no thread members to add.
    if (!thread.isThread()) return
    for (const id of ids) void thread.members.add(id).catch((error: Error) => logger.warn(`add thread member ${id}`, error))
  }
  const messageId = shownIn ?? crypto.randomUUID()
  // Also set without a session (routines, a terminal): it marks the prompt as not typed by a person.
  const sender: Sender = { ...(input.senderSessionId && { sessionId: input.senderSessionId }), ...(input.wait !== undefined && { waitUntil: Date.now() + input.wait * 1000 }) }
  const route = parseTextMessage({ content: input.prompt })
  if (!route) return new ConfigError({ reason: 'Prompt is empty' })
  if (input.agent && (route.kind === 'steer' || route.kind === 'btw' || route.kind === 'fork')) route.agent = input.agent

  if (input.sessionId || input.threadId) {
    // `--session <btw session>` continues that btw, like a Discord reply to its answer.
    const btw = input.sessionId && bot.store.getState().btws[input.sessionId] ? input.sessionId : undefined
    const threadId = input.threadId ?? (btw ? bot.store.getState().btws[btw] : threadOfSession(bot, input.sessionId!))
    if (!threadId) return new ConfigError({ reason: 'No local thread for this session. Use --thread on its owning machine.' })
    const thread = await fetchConversation(bot, threadId)
    if (thread instanceof Error) return thread
    const sessionId = bot.store.getState().roots[thread.id]
    if (!sessionId) {
      const channelId = projectChannelOf(thread)
      const project = channelId ? await projectOf(bot, channelId) : null
      if (project instanceof Error) return project
      return !project && !localOnly ? remoteSend(bot, input) : new ConfigError({ reason: 'No local session for this thread' })
    }
    addMembers(thread, userIds)
    if (thread.isThread() && userIds.length > 0) {
      const followed = await addFollowers(bot, { sessionId, userIds })
      if (followed instanceof Error) logger.warn(`followers of ${sessionId}`, followed)
    }
    // A note: shown in the thread and stored in the inbox without a run (`resume: false`).
    // steer, not queue: the next run takes it at its start, a running one at its next step.
    if (input.notifyOnly) {
      if (btw) return new ConfigError({ reason: '--notify-only adds a note to the main session of a thread, not to a btw' })
      logPrompt({ route: { kind: 'steer', text: input.prompt }, author, target: `note in ${thread.id}` })
      const echo = shownIn ? undefined : formatEcho({ username: `${author.username} note`, text: input.prompt })
      const noted = await prompt(bot, {
        sessionId, threadId: thread.id, threadName: thread.name, text: input.prompt, author, messageId,
        delivery: 'steer', resume: false, files: input.files, echo, sender,
      })
      if (noted instanceof Error) return noted
      return { threadId, sessionId, noted: true }
    }
    const flags = modelFlags(input)
    if (flags instanceof Error) return flags
    // The coordinator keeps its model; /model in its channel changes it. A fork or btw of it is not the coordinator.
    const fork = route.kind === 'btw' || route.kind === 'fork'
    const applies = thread.isThread() || fork || Boolean(btw)
    if ((flags.model || flags.variant) && !applies) logger.log(`ignoring --model/--variant of a prompt to coordinator ${thread.id}`)
    const agent = route.kind === 'steer' || route.kind === 'btw' || route.kind === 'fork' ? route.agent : undefined
    const target = btw ?? sessionId
    const model = applies ? await followUpModel(bot, { sessionId: target, ...flags, agent }) : null
    if (model instanceof Error) return model
    // A fork or btw switches itself (sessions.ts): the source keeps its model.
    if (model && !fork) {
      const switched = await switchModel(bot, { sessionId: target, model })
      if (switched instanceof Error) return switched
    }
    const echo = shownIn ? undefined : formatEcho({ username: author.username, text: routeText(route) })
    // --model reaches the agent switch too, so an agent with its own model cannot replace it.
    const result = await dispatch(bot, { conversation: thread, route, author, messageId, files: input.files, echo, sender, parentSessionId: input.parentSessionId, model, btw })
    if (result instanceof Error) return result
    return result ?? { threadId, sessionId: target }
  }

  const row = await bot.db.query.channel_directories
    .findFirst({ where: input.channelId ? { channel_id: input.channelId } : { directory: path.resolve(input.project!) } })
    .catch((cause) => new DbError({ operation: 'resolve send project', cause }))
  if (row instanceof Error) return row
  if (!row) return input.channelId && !localOnly ? remoteSend(bot, input) : new ConfigError({ reason: 'No local project channel for this target' })
  const project = await liveProject(bot, row)
  if (project instanceof Error) return project

  if (input.notifyOnly) {
    const channel = await textChannel(bot, project.channel_id)
    if (channel instanceof Error) return channel
    const thread = await channel.threads
      .create({ name: (input.name ?? input.prompt).replace(/\s+/g, ' ').slice(0, 100), autoArchiveDuration: 1440 })
      .catch((cause) => new DiscordError({ operation: 'create notification thread', cause }))
    if (thread instanceof Error) return thread
    const shown = await thread
      .send({
        content: input.prompt,
        files: input.files?.map((file) => ({ attachment: promptFilePath(file), name: file.name })),
        allowedMentions: { parse: [] },
        flags: NOTIFY_MESSAGE_FLAGS,
      })
      .catch((cause) => new DiscordError({ operation: 'post notification', cause }))
    if (shown instanceof Error) return shown
    addMembers(thread, userIds)
    return { threadId: thread.id, sessionId: null }
  }

  const directory = await resolveWorkingDirectory({ projectDirectory: project.directory, candidate: input.cwd ?? project.directory })
  if (directory instanceof Error) return directory
  const permissions: Array<{ action: string; resource: string; effect: 'allow' | 'deny' | 'ask' }> = []
  for (const rule of input.permissions ?? []) {
    const parts = rule.split(':')
    const action = parts.shift()
    const effect = parts.pop()
    if (!action || (effect !== 'allow' && effect !== 'deny' && effect !== 'ask')) return new ConfigError({ reason: 'Use --permission tool[:pattern]:allow|deny|ask' })
    permissions.push({ action, resource: parts.join(':') || '*', effect })
  }
  const flags = modelFlags(input)
  if (flags instanceof Error) return flags
  const first = route.kind === 'shell' || route.kind === 'command' || route.kind === 'skill'
    ? route
    : { kind: 'steer' as const, text: route.text, agent: input.agent }
  // --cwd reuses that checkout; a scheduled run gets a fresh worktree name per run.
  const worktree = input.cwd
    ? false
    : task && input.worktree
      ? `${input.worktree.slice(0, 40)}-${crypto.randomBytes(4).toString('hex')}`
      : input.worktree
  return startSession(bot, {
    channelId: project.channel_id,
    directory,
    route: first,
    author,
    members: userIds.slice(1),
    messageId,
    startMessageId: null,
    threadName: input.name,
    files: input.files,
    permissions,
    parentSessionId: input.parentSessionId,
    sender,
    task,
    worktree,
    baseBranch: input.baseBranch,
    ...(flags.model && { model: { ...flags.model, variant: null } }),
    ...(flags.variant && { variant: flags.variant }),
  })
}

// `kimaki upload-to-discord`: posts local files into the session's thread (or the voice channel chat),
// after the output already queued there. Answers once Discord has them.
export async function upload(bot: Bot, { id, files }: { id: string; files: Array<{ path: string; name: string }> }) {
  const { sessionThreads, roots } = bot.store.getState()
  const sessionThread = sessionThreads[id] ?? (roots[id] ? id : undefined)
  // Voice calls have no session: they upload into the text chat of the voice channel.
  const voice = sessionThread ? null : await projectOf(bot, id)
  if (voice instanceof Error) return voice
  const threadId = sessionThread ?? (voice?.channel_type === 'voice' ? id : undefined)
  if (!threadId) return new ConfigError({ reason: 'No local session thread or Kimaki voice channel for this upload' })
  if (files.length === 0) return new ConfigError({ reason: 'Upload needs at least one file' })
  const sized: UploadFile[] = []
  for (const file of files) {
    const stat = await fs.promises.stat(file.path).catch(() => null)
    if (!stat?.isFile()) return new ConfigError({ reason: `File not found: ${file.path}` })
    sized.push({ ...file, size: stat.size })
  }
  const urls = await new Promise<Error | string[]>((settle) => bot.effects.run(threadId, [{ type: 'attachments', files: sized, settle }]))
  if (urls instanceof Error) return urls
  // Discord keeps attachments in upload order. The URLs let a coordinator repost the files.
  return { uploaded: files.map((file, index) => ({ name: file.name, url: urls[index] ?? null })) }
}
