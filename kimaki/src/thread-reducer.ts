// Pure fold of OpenCode V2 events into one Discord thread view (spec 27.3).
// reduce() never touches Discord, OpenCode, SQLite or the clock: timestamps
// come from event envelopes. It returns the next view plus the Discord
// effects to run. The event loop is the only caller in production; tests
// replay recorded fixtures through it.
//
// Inside, every handler edits an immer draft and calls emit(); the caller
// still gets a new immutable view. Never emit a draft object: emit plain
// strings or objects built from the event.
//
// A thread shows its root session plus the subagent sessions it spawned:
//
//   root   text, tool lines, banner, footer, retries, errors
//   child  foreground: tool lines labelled "┣ general ⋅ glob ..."
//          background: no tool lines, one "general finished: ..." line
//          never text, banner or footer
//
// busy = root execution running OR any child running (29.2 #3). Typing
// follows busy or a running btw; the footer closes the root answer and counts background work.
//
// A thread also shows its btw sessions (`. btw`): forks of the root that answer
// in the same thread while the root keeps running. Compact on purpose:
//
//   btw    one live reply per prompt: a placeholder posted when the prompt is
//          sent, edited into the answer text (more replies past 2000 chars),
//          or into an error line when it fails; no banner, tool lines or footer
//   its subagents and itself: questions and permissions, labelled "btw"

import { ButtonStyle } from 'discord.js'
import { castDraft, produce, type Draft } from 'immer'
import { z } from 'zod'
import type {
  FormInfo,
  JsonValue,
  PermissionRequest,
  SessionInboxInfo,
  SessionMessageInfo,
  V2Event,
} from '@opencode/client'

import type { Verbosity } from './db.ts'
import {
  asSubtext,
  button,
  contextPercent,
  executeShellRunning,
  formatExecuteError,
  buttonRow,
  formatAgentSwitched,
  formatBanner,
  formatCacheMiss,
  formatCompacted,
  formatError,
  formatModelSwitched,
  formatRetry,
  formatShellEnded,
  formatShellFinished,
  formatShellStarted,
  formatSubagentFinished,
  formatToolFailed,
  formatToolLine,
  isToolVisible,
  textOnly,
  type ModelRef,
  type ToolInput,
  type UiMessage,
} from './format-parts.ts'
import { isIdle, splitReplies } from './plugin/coordinator.ts'
import { closePermission, hydratePermissions, showPermission, STATUS, type PendingPermission } from './permissions.ts'
import { cancelForm, closeForm, formatAnswer, hydrateForms, markExpiring, showForm, withAnswer, type PendingForm } from './questions.ts'
import { cancelQueued, deliverQueued, enqueueInput, hydrateQueue, isNote, promoteQueued, promptFields, queuedItems, showAutomationPrompt, type PendingInput } from './queue.ts'

export type Turn = {
  startedAt: number
  model: ModelRef | null
  agent: string | null
  // Tokens of the last finished step: the context size the model saw.
  tokens: number
  // `kimaki sleep` ran in this turn: the session wakes later, so the footer is silent.
  slept: boolean
  // Discord message every answer text without a reply-to marker replies to (a coordinator prompt, queue.ts).
  replyTo: string | null
  // The current answer posted model text. A coordinator answer without it gets no footer.
  texted: boolean
}

// `kimaki buttons` and `kimaki sleep` tell the model if its answer reached Discord:
// text it believes it wrote before the call is sometimes only reasoning (#256).
export function turnTexted(view: ThreadView | undefined): boolean {
  return view?.turn?.texted === true
}

export type Child = {
  agent: string
  description: string
  background: boolean
  running: boolean
}

// Buttons and upload requests from `kimaki buttons` / `kimaki upload-request` (agent-ui.ts).
export type AgentButton = { label: string; color: 'white' | 'blue' | 'green' | 'red' }
export type AgentPrompt = { id: string; sessionId: string; buttons?: AgentButton[]; prompt?: string; maxFiles?: number }

// A tool call between session.tool.input.started and its success or failure.
export type ToolCall = {
  // session.tool.called has no name: it comes from input.started.
  name: string
  // 'called' after session.tool.called, when its tool line was posted.
  phase: 'input' | 'called'
  // A subagent call whose child session is not linked yet.
  subagent: { agent: string; description: string; background: boolean } | null
  // Code Mode `execute`: an inner shell call is running.
  innerShell: boolean
  shell: { id: string | null; description: string } | null
}

// A btw session of the thread (sessions.ts askBtw).
export type Btw = {
  // Its user inbox items not delivered yet, with the Discord message each one came from.
  pending: Readonly<Record<string, { messageId: string | null }>>
  // The answer being written: its live message key, the prompt message it replies to, and its text so far.
  answer: { key: string; replyTo: string | null; text: string } | null
  running: boolean
  // Its subagent sessions (any depth): only their questions and permissions show.
  children: readonly string[]
}

export type ThreadView = {
  sessionId: string
  // Project channel of the thread: its verbosity applies.
  channelId: string
  // The view is a coordinator channel itself, not a thread.
  coordinator: boolean
  // Current working directory of the root session (session.moved changes it).
  directory: string
  // True only for sessions this bot created: the first step shows a banner.
  bannerPending: boolean
  // Root execution in progress.
  turn: Turn | null
  // Running tool calls of root and children by "assistantMessageID:toolID".
  tools: Readonly<Record<string, ToolCall>>
  agentUi: readonly AgentPrompt[]
  children: Readonly<Record<string, Child>>
  // Background shells: shell ID -> description, until their finish notice. null: no tool call
  // tells it, e.g. a shell an `execute` script started (Code Mode calls get no tool events).
  shells: Readonly<Record<string, string | null>>
  // Blank line between text and tool blocks. null: the current answer posted nothing yet (no footer).
  lastKind: 'text' | 'tool' | null
  lastRetryAt: number | null
  // Prompt tokens the provider holds in cache after the last root step, and when that step ended.
  cached: { tokens: number; at: number } | null
  // The root context was compacted: the next root step (or the execution end) posts the new size.
  compacted: boolean
  // Root inbox: user items not delivered yet, in order (queuedItems() for the queue).
  inbox: readonly PendingInput[]
  // Kimaki runs an OpenCode command (kimaki.command): the next root user item
  // without Discord metadata is its expanded prompt, shown as the typed command.
  // `echo` is set when no Discord message shows the command (CLI, routines).
  commandPending: { text: string; username: string; messageId: string | null; echo: string | null } | null
  // When the last OpenCode command Kimaki ran started: its prompt was delivered, or its subagent created.
  commandAt: number | null
  // Questions and permission requests waiting for the user (root and children).
  forms: Readonly<Record<string, PendingForm>>
  permissions: Readonly<Record<string, PendingPermission>>
  // btw sessions answering in this thread, by session ID.
  btws: Readonly<Record<string, Btw>>
}

export type UploadFile = { path: string; name: string; size: number }

export type Effect =
  // Bot-formatted Discord content (tool lines, banner, errors).
  // Effects are silent unless `notify` is set (format-parts.ts message flags).
  // `echo`: user text (a prompt echo), posted with mentions disabled.
  | { type: 'send'; text: string; notify?: boolean; echo?: boolean }
  // Model markdown, rendered and split by the executor.
  // `replyTo`: the first message replies to this Discord message.
  | { type: 'markdown'; text: string; blankLineBefore: boolean; replyTo: string | null }
  // A btw answer posted once and edited in place: the messages under `key` show `text`,
  // each new one a reply to `replyTo`. The executor records them for replies (btw_messages).
  // `final`: no more edits for this key.
  | { type: 'live'; key: string; text: string; replyTo: string | null; btw: string; final: boolean }
  | { type: 'typing'; on: boolean }
  // Files from `kimaki upload-to-discord` (never from the reducer). `settle`
  // answers the waiting CLI call: the Discord URL of each file once posted, or why not.
  | { type: 'attachments'; files: readonly UploadFile[]; settle: (result: Error | string[]) => void }
  // The executor adds the git branch of `directory` and the defaults of `channelId` when it posts.
  | { type: 'footer'; channelId: string; directory: string; durationMs: number; contextTokens: number; model: ModelRef; agent: string | null; notify: boolean; backgroundShells: number; backgroundTasks: number }
  // Posts the messages in order; the first replies to `replyTo` when set. `echo`: holds user text, no mentions.
  | { type: 'show'; key: string; messages: readonly UiMessage[]; replyTo: string | null; notify: boolean; echo?: boolean }
  // Edits the messages `show` posted under `key` (by index; the last one covers the rest).
  | { type: 'edit'; key: string; messages: readonly UiMessage[] }
  // The bot's own reactions on `messageId`, or on the first message `show` posted under `key`:
  // each of `remove` comes off, then `add` goes on, then `reply` replies to that message. `final` forgets `key`.
  | { type: 'react'; key: string; messageId: string | null; add: string | null; remove: readonly string[]; final: boolean; reply?: string }
  // Marks the root or btw execution that went idle at `idle` as read in OpenCode, once the lines before
  // it are posted. Bots cannot see Discord read state. Only when it answers a prompt from Kimaki: the
  // executor reads that from the session (answersKimaki), so it holds after a restart or a lost connection.
  | { type: 'viewed'; sessionId: string; idle: number; commandAt: number | null }

export type Emit = (effect: Effect) => void

// What one session of the thread runs and waits on now, read after a (re)connect.
export type SessionSnapshot = {
  sessionId: string
  // Only for the root session.
  inbox: readonly SessionInboxInfo[] | null
  forms: readonly FormInfo[]
  permissions: readonly PermissionRequest[]
}

// Internal events produced by the event loop, folded through the same path.
export type KimakiEvent =
  | { type: 'kimaki.agent-ui'; prompt: AgentPrompt }
  // `result` replaces the prompt message as a status line, e.g. the clicked button. Default: `dismissed`.
  | { type: 'kimaki.agent-ui-dismiss'; id: string; result?: string }
  // `kimaki sleep` planned a wake of the root session (sleeps.ts).
  | { type: 'kimaki.sleep' }
  // Kimaki is about to run an OpenCode command (prompt.ts). Prompts without
  // Discord metadata are echoed as sent from elsewhere; this one must not be.
  // TODO: pass metadata.discord to session.command once its payload accepts metadata, then drop this event.
  | { type: 'kimaki.command'; text: string; username: string; messageId: string | null; echo: string | null }
  // session.command failed, so no prompt follows.
  | { type: 'kimaki.command-failed' }
  // A session found by walking parentID after a bot restart. `parentId`: its parent, the root, a btw or a child.
  | { type: 'kimaki.child'; sessionId: string; agent: string; parentId: string }
  // A btw session answers in this thread from now on (bound before its first prompt).
  | { type: 'kimaki.btw'; sessionId: string }
  // History of a resumed or forked session, oldest first, then a closing note.
  | { type: 'kimaki.replay'; messages: readonly SessionMessageInfo[]; note: string }
  // After a (re)connect: which sessions of the thread run, and what they wait on.
  // `directory`: the root session's location now, null when it could not be read.
  | { type: 'kimaki.snapshot'; at: number; directory: string | null; activeSessionIds: readonly string[]; activeShellIds: readonly string[]; sessions: readonly SessionSnapshot[] }
  // OpenCode's `experimental.job.updated` (see jobEvent).
  | { type: 'kimaki.job'; job: z.infer<typeof JobUpdated>['data']['info'] }
  // A question blocked a queued prompt too long: Kimaki cancels it next (questions.ts expireQuestions).
  // `expiring: false`: that failed, the next scheduler tick tries again.
  | { type: 'kimaki.form-expiring'; formID: string; expiring: boolean }

export type ThreadEvent = V2Event | KimakiEvent

// OpenCode publishes it when a job starts in or moves to the background, and when any job ends.
// TODO: use the SDK event once @opencode/client is bumped past 2.0.29, which does not declare it (2.4 does).
const JobUpdated = z.object({
  data: z.object({
    info: z.object({ kind: z.string(), id: z.string(), sessionID: z.string(), status: z.string(), shellID: z.string().optional() }),
  }),
})
export function jobEvent(event: V2Event): Extract<KimakiEvent, { type: 'kimaki.job' }> | null {
  const type: string = event.type
  if (type !== 'experimental.job.updated') return null
  const parsed = JobUpdated.safeParse(event)
  return parsed.success ? { type: 'kimaki.job', job: parsed.data.data.info } : null
}

export function isKimakiEvent(event: ThreadEvent): event is KimakiEvent {
  return event.type.startsWith('kimaki.')
}

export type Prefs = {
  verbosity: Verbosity
  // "providerID/modelID" -> display name and context window size in tokens.
  models: Readonly<Record<string, { name: string; context: number }>>
}

const RETRY_NOTICE_INTERVAL_MS = 10_000
const CACHE_MISS_SLACK = 1_024
const CACHE_MISS_MIN_WRITE_SHARE = 0.5
const REPLAY_LIMIT = 30
const BTW_PLACEHOLDER = asSubtext('starting side chat...')

export function emptyView({
  sessionId,
  channelId,
  directory,
  isNew,
  coordinator,
  btws = [],
}: {
  sessionId: string
  channelId: string
  directory: string
  isNew: boolean
  coordinator: boolean
  // btw sessions bound to this thread earlier (store `btws`).
  btws?: readonly string[]
}): ThreadView {
  return {
    sessionId,
    channelId,
    coordinator,
    directory,
    bannerPending: isNew,
    turn: null,
    tools: {},
    agentUi: [],
    children: {},
    shells: {},
    lastKind: null,
    lastRetryAt: null,
    cached: null,
    compacted: false,
    inbox: [],
    commandPending: null,
    commandAt: null,
    forms: {},
    permissions: {},
    btws: Object.fromEntries(btws.map((id) => [id, newBtw()])),
  }
}

function newTurn(startedAt: number): Turn {
  return { startedAt, model: null, agent: null, tokens: 0, slept: false, replyTo: null, texted: false }
}

function newBtw(): Btw {
  return { pending: {}, answer: null, running: false, children: [] }
}

// The root session's own run or a subagent of it. A btw does not count: the root's queue and footer ignore it.
export function isBusy(view: ThreadView): boolean {
  return view.turn !== null || Object.values(view.children).some((child) => child.running)
}

function isActive(view: ThreadView): boolean {
  return isBusy(view) || Object.values(view.btws).some((btw) => btw.running)
}

function waitsForUser(view: ThreadView): boolean {
  return Object.keys(view.forms).length > 0 || Object.keys(view.permissions).length > 0
}

// Typing stops while the agent waits for the user (spec 6.6).
function isTyping(view: ThreadView): boolean {
  return isActive(view) && !waitsForUser(view)
}

// The btw a session belongs to: the btw itself or one of its subagents.
function btwOf(view: Pick<ThreadView, 'btws'>, sessionId: string): string | null {
  if (view.btws[sessionId]) return sessionId
  return Object.entries(view.btws).find(([, btw]) => btw.children.includes(sessionId))?.[0] ?? null
}

// A session and its subagents: what a steer of it may cancel (prompt.ts cancelPendingUi).
export function sessionTree(view: ThreadView, sessionId: string): ReadonlySet<string> {
  const btw = view.btws[sessionId]
  if (btw) return new Set([sessionId, ...btw.children])
  return new Set([view.sessionId, ...Object.keys(view.children)])
}

// Typing of one conversation across all views: a coordinator (a view whose channel
// is its own conversation) also types while a thread of its channel does, so
// background workers show there. Other conversations: isTyping of their view.
export function conversationTyping({ threads, threadId }: { threads: Readonly<Record<string, ThreadView>>; threadId: string }): boolean {
  const view = threads[threadId]
  if (!view || waitsForUser(view)) return false
  if (isActive(view)) return true
  if (!view.coordinator) return false
  return workersTyping({ threads, channelId: threadId })
}

// A thread of the channel runs and does not wait for the user.
export function workersTyping({ threads, channelId }: { threads: Readonly<Record<string, ThreadView>>; channelId: string }): boolean {
  return Object.entries(threads).some(([id, thread]) => id !== channelId && thread.channelId === channelId && isTyping(thread))
}

export function eventSessionId(event: V2Event): string | null {
  if (event.type === 'form.created') return event.data.form.sessionID
  // Global events (project.updated, shell.created, ...) have no sessionID.
  const data: { readonly [key: string]: JsonValue | undefined } = event.data
  return typeof data['sessionID'] === 'string' ? data['sessionID'] : null
}

export function reduce({ view, event, prefs }: { view: ThreadView; event: ThreadEvent; prefs: Prefs }): {
  view: ThreadView
  effects: Effect[]
} {
  const effects: Effect[] = []
  const emit: Emit = (effect) => void effects.push(effect)
  const next = produce(view, (draft) => {
    if (isKimakiEvent(event)) applyKimaki({ draft, event, prefs, emit })
    else applyOpencode({ draft, event, prefs, emit })
  })
  const typing = isTyping(next)
  // Typing goes first: on before the banner, off before the footer or a prompt.
  if (isTyping(view) !== typing) effects.unshift({ type: 'typing', on: typing })
  return { view: next, effects }
}

type Context = { draft: Draft<ThreadView>; prefs: Prefs; emit: Emit }

// `kimaki buttons` waits for the shell call it runs in (KIMAKI_TOOL_CALL) to get its
// line. A Code Mode inner call has its own ID that no event carries: the `execute` line
// in the same assistant message, with a shell running inside, stands for it.
// TODO: match the execute call ID once OpenCode's execute.before carries the parent call
// (core/src/codemode/tool.ts only provides it as the `Parent` service).
export function shellCallShown(view: ThreadView, toolCall: string): boolean {
  const tool = view.tools[toolCall]
  if (tool) return tool.phase === 'called' && (tool.name === 'shell' || tool.innerShell)
  const separator = toolCall.indexOf(':')
  if (separator < 0) return false
  const message = toolCall.slice(0, separator + 1)
  return Object.entries(view.tools).some(([key, call]) => key.startsWith(message) && call.phase === 'called' && call.innerShell)
}

function toolKey(data: { assistantMessageID: string; id: string }): string {
  return `${data.assistantMessageID}:${data.id}`
}

function stringInput(input: ToolInput, key: string): string {
  const value = input[key]
  return typeof value === 'string' ? value : ''
}

// Posts a tool-kind line, with a blank line when the previous block was text.
function toolLine({ draft, emit }: Context, text: string) {
  emit({ type: 'send', text: draft.lastKind === 'text' ? `\n${text}` : text })
  draft.lastKind = 'tool'
}

function showCompacted(context: Context, size: { tokens: number | null; percent: number | null }) {
  context.draft.compacted = false
  toolLine(context, formatCompacted(size))
}

// A compaction in an execution with no model step (`/compact`, the idle coordinator compaction) stays silent:
// the user did not ask for anything, so the line is only noise. Auto compaction in a turn shows.
function endCompaction(context: Context) {
  if (context.draft.compacted && context.draft.turn?.model) showCompacted(context, { tokens: null, percent: null })
  context.draft.compacted = false
}

function modelContextLimit({ model, prefs }: { model: ModelRef | null; prefs: Prefs }): number | null {
  if (!model) return null
  const limit = prefs.models[`${model.providerID}/${model.id}`]?.context
  return limit && limit > 0 ? limit : null
}

// The footer closing the answer of `turn` at `at`.
function emitFooter({ draft, emit, turn, at, notify }: Context & { turn: Draft<Turn>; at: number; notify: boolean }) {
  // No model step ran (a compaction-only execution): nothing to summarize.
  if (!turn.model) return
  // The answer posted no text or tool line (e.g. an IDLE_REPLY, only hidden tools).
  if (draft.lastKind === null) return
  // A coordinator answer with only tool lines (it started a worker, then answered IDLE): its thread shows the work.
  if (draft.coordinator && !turn.texted) return
  emit({
    type: 'footer',
    channelId: draft.channelId,
    directory: draft.directory,
    durationMs: at - turn.startedAt,
    contextTokens: turn.tokens,
    model: { ...turn.model },
    agent: turn.agent,
    notify,
    backgroundShells: Object.keys(draft.shells).length,
    backgroundTasks: Object.values(draft.children).filter((child) => child.running && child.background).length,
  })
}

function applyOpencode({ draft, event, prefs, emit }: Context & { event: V2Event }) {
  // A subagent session is created, then the parent's tool.progress (with
  // metadata.sessionID) links it to the exact call, before any child tool
  // event (29.2 #4). Creation only registers the child; progress sets label and mode.
  if (event.type === 'session.created') {
    const { sessionID, parentID } = event.data
    if (!parentID || draft.children[sessionID]) return
    const btw = btwOf(draft, parentID)
    if (btw) return addBtwChild(draft, { btw, sessionId: sessionID })
    if (parentID !== draft.sessionId && !draft.children[parentID]) return
    draft.children[sessionID] = { agent: event.data.agent ?? 'subagent', description: '', background: false, running: false }
    // A subagent command prompts its child, never the root.
    if (parentID === draft.sessionId && draft.commandPending) {
      draft.commandPending = null
      draft.commandAt = event.created
    }
    return
  }
  // A new user message dismisses the agent's pending buttons and upload requests. A note does not answer them.
  if (event.type === 'session.inbox.enqueued' && event.data.item.type === 'user' && !isNote(event.data.item.payload.metadata)) {
    dismissAgentPrompts({ draft, emit, ids: draft.agentUi.filter((prompt) => prompt.sessionId === event.data.sessionID).map((prompt) => prompt.id) })
  }
  const sessionId = eventSessionId(event)
  if (!sessionId) return
  const btw = btwOf(draft, sessionId)
  const child = draft.children[sessionId]
  if (!btw && sessionId !== draft.sessionId && !child) return
  // Questions and permissions of subagents and btws show in this thread too.
  const label = btw ? 'btw' : (child?.agent ?? null)
  switch (event.type) {
    case 'form.created':
      return showForm({ draft, emit, form: event.data.form, label, askedAt: event.created })
    case 'form.replied':
      return closeForm({ draft, emit, formID: event.data.id, render: (field, text) => withAnswer({ header: text, answer: formatAnswer({ field, value: event.data.answer[field.key] }) }) })
    case 'form.cancelled':
      return cancelForm({ draft, emit, formID: event.data.id })
    case 'permission.asked':
      return showPermission({ draft, emit, request: event.data, label })
    case 'permission.replied':
      return closePermission({ draft, emit, requestID: event.data.requestID, status: STATUS[event.data.reply] })
  }
  // The subagents of a btw show nothing else.
  if (btw) return btw === sessionId ? applyBtw({ draft, emit, event, btwId: btw }) : undefined
  if (event.type === 'session.inbox.enqueued' && event.data.item.type === 'synthetic') {
    const metadata = event.data.item.payload.metadata ?? {}
    if (!child) showAutomationPrompt({ draft, emit, payload: event.data.item.payload })
    return finishShell({ draft, prefs, emit, metadata, label, render: !child?.background })
  }
  if (child) return applyChild({ draft, prefs, emit, event, child })
  applyRoot({ draft, prefs, emit, event })
}

function addBtwChild(draft: Draft<ThreadView>, { btw, sessionId }: { btw: string; sessionId: string }) {
  const entry = draft.btws[btw]
  if (entry && !entry.children.includes(sessionId)) entry.children.push(sessionId)
}

// A btw session's own events: each prompt gets one live reply, a placeholder at once, then its answer.
function applyBtw({ draft, emit, event, btwId }: Pick<Context, 'draft' | 'emit'> & { event: V2Event; btwId: string }) {
  const btw = draft.btws[btwId]
  if (!btw) return
  const show = ({ key, text, replyTo, final }: { key: string; text: string; replyTo: string | null; final: boolean }) =>
    emit({ type: 'live', key, text, replyTo, btw: btwId, final })
  // The current answer is complete: its last state, or `empty` when it wrote nothing.
  const endAnswer = ({ empty, error }: { empty: string; error?: string }) => {
    const answer = btw.answer
    btw.answer = null
    if (!answer) return error ? emit({ type: 'send', text: error, notify: true }) : undefined
    const text = error && answer.text ? `${answer.text}\n${error}` : answer.text || error || empty
    show({ key: answer.key, text, replyTo: answer.replyTo, final: true })
  }
  switch (event.type) {
    case 'session.inbox.enqueued': {
      const { item, inboxID } = event.data
      if (item.type !== 'user') return
      const { messageId, echo } = promptFields({ payload: item.payload, channelId: draft.channelId })
      btw.pending[inboxID] = { messageId }
      // One without a Discord message (CLI) shows its echo; its answer then replies to nothing.
      if (!messageId && echo) emit({ type: 'send', text: echo, echo: true })
      // Shown as soon as the prompt is sent, so the user sees the side chat start.
      return show({ key: `btw:${inboxID}`, text: BTW_PLACEHOLDER, replyTo: messageId, final: false })
    }
    // Each prompt the btw takes gets its own answer, in its placeholder.
    case 'session.inbox.delivered': {
      const item = btw.pending[event.data.inboxID]
      if (!item) return
      delete btw.pending[event.data.inboxID]
      endAnswer({ empty: asSubtext('btw ended without an answer') })
      btw.answer = { key: `btw:${event.data.inboxID}`, replyTo: item.messageId, text: '' }
      return
    }
    case 'session.inbox.cancelled': {
      const item = btw.pending[event.data.inboxID]
      if (!item) return
      delete btw.pending[event.data.inboxID]
      return show({ key: `btw:${event.data.inboxID}`, text: asSubtext('btw prompt cancelled'), replyTo: item.messageId, final: true })
    }
    case 'session.execution.started':
      btw.running = true
      return
    case 'session.text.ended': {
      // A fork of a coordinator keeps its habits: reply-to markers and idle answers are dropped.
      const parts = splitReplies(event.data.text).map((part) => part.text).filter((text) => !isIdle(text))
      if (parts.length === 0) return
      // A prompt delivered before a bot restart has no placeholder here: the answer starts its own message.
      btw.answer ??= { key: `btw:${btwId}:${event.created}`, replyTo: null, text: '' }
      btw.answer.text = [btw.answer.text, ...parts].filter(Boolean).join('\n\n')
      return show({ key: btw.answer.key, text: btw.answer.text, replyTo: btw.answer.replyTo, final: false })
    }
    // An answer to Kimaki is read in Discord, so OpenCode clients stop showing it unread, like the root.
    case 'session.execution.succeeded':
      btw.running = false
      endAnswer({ empty: asSubtext('btw ended without an answer') })
      emit({ type: 'viewed', sessionId: btwId, idle: event.created, commandAt: null })
      return
    case 'session.execution.interrupted':
      btw.running = false
      endAnswer({ empty: asSubtext('btw interrupted') })
      if (event.data.reason !== 'shutdown') emit({ type: 'viewed', sessionId: btwId, idle: event.created, commandAt: null })
      return
    case 'session.execution.failed':
      btw.running = false
      endAnswer({ empty: '', error: formatError(`btw failed: ${event.data.error.message}`) })
      emit({ type: 'viewed', sessionId: btwId, idle: event.created, commandAt: null })
      return
  }
}

function applyRoot(context: Context & { event: V2Event }) {
  const { draft, event, prefs, emit } = context
  switch (event.type) {
    case 'session.moved':
      draft.directory = event.data.location.directory
      emit({ type: 'send', text: asSubtext(`Working directory changed to ${event.data.location.directory}`) })
      return
    case 'session.execution.started':
      draft.turn ??= newTurn(event.created)
      return
    // A new session's banner already shows its first model and agent.
    case 'session.model.selected': {
      const { model, previous } = event.data
      const same = previous && previous.providerID === model.providerID && previous.id === model.id && previous.variant === model.variant
      if (draft.bannerPending || same) return
      emit({ type: 'send', text: formatModelSwitched({ name: prefs.models[`${model.providerID}/${model.id}`]?.name ?? `${model.providerID}/${model.id}`, variant: model.variant }) })
      return
    }
    case 'session.agent.selected': {
      const { agent, previous } = event.data
      if (draft.bannerPending || agent === previous) return
      emit({ type: 'send', text: formatAgentSwitched({ agent, previous }) })
      return
    }
    case 'session.step.started': {
      const { providerID, id, variant } = event.data.model
      draft.turn ??= newTurn(event.created)
      draft.turn.model = { providerID, id, ...(variant && { variant }) }
      draft.turn.agent = event.data.agent
      if (draft.bannerPending) emit({ type: 'send', text: formatBanner({ model: event.data.model, agent: event.data.agent, coordinator: draft.coordinator }) })
      draft.bannerPending = false
      return
    }
    case 'session.step.ended': {
      if (!draft.turn) return
      const { tokens } = event.data
      draft.turn.tokens = tokens.input + tokens.output + tokens.reasoning + tokens.cache.read + tokens.cache.write
      if (draft.compacted) {
        const prompt = tokens.input + tokens.cache.read + tokens.cache.write
        showCompacted(context, { tokens: prompt, percent: contextPercent({ tokens: prompt, limit: modelContextLimit({ model: draft.turn.model, prefs }) }) })
      }
      // The prompt only grows, so the cached prefix should too. A drop means the provider
      // re-read it: changed prefix, other model, or cache expired (TTL). The slack absorbs cache block rounding.
      // Only a step that rewrote most of the prompt is a full loss; a smaller rewrite is a partial miss, not worth a line.
      const previous = draft.cached
      const promptTokens = tokens.input + tokens.cache.read + tokens.cache.write
      const rewroteMost = tokens.cache.write >= promptTokens * CACHE_MISS_MIN_WRITE_SHARE
      if (previous && rewroteMost && tokens.cache.read + CACHE_MISS_SLACK < previous.tokens) {
        toolLine(context, formatCacheMiss({ read: tokens.cache.read, expected: previous.tokens, idleMs: event.created - previous.at }))
      }
      draft.cached = { tokens: tokens.cache.read + tokens.cache.write, at: event.created }
      return
    }
    case 'session.text.ended': {
      // A coordinator turn with nothing for the user (a note, a started worker) answers IDLE_REPLY: Discord shows nothing.
      for (const part of splitReplies(event.data.text).filter((candidate) => !isIdle(candidate.text))) {
        // A reply-to marker picks the message a part answers; every other part replies to the turn's prompt.
        const replyTo = part.replyTo ?? draft.turn?.replyTo ?? null
        // The reply header already sets the text apart from the tool lines above.
        emit({ type: 'markdown', text: part.text, blankLineBefore: draft.lastKind === 'tool' && !replyTo, replyTo })
        if (draft.turn) draft.turn.texted = true
        draft.lastKind = 'text'
      }
      return
    }
    case 'session.retry.scheduled':
      if (draft.lastRetryAt !== null && event.created - draft.lastRetryAt < RETRY_NOTICE_INTERVAL_MS) return
      draft.lastRetryAt = event.created
      emit({ type: 'send', text: formatRetry({ attempt: event.data.attempt, delayMs: event.data.at - event.created, message: event.data.error.message }) })
      return
    // User `!cmd` (session.shell): shown at every verbosity.
    case 'session.shell.started':
      return toolLine(context, formatShellStarted(event.data.shell.command))
    case 'session.shell.ended':
      emit({
        type: 'send',
        text: formatShellEnded({
          output: event.data.output.output,
          truncated: event.data.output.truncated,
          status: event.data.shell.status,
          exit: event.data.shell.exit ?? null,
        }),
      })
      draft.lastKind = 'tool'
      return
    // `/compact` or automatic compaction when the context is full.
    case 'session.compaction.ended':
      // A compacted history has a new prefix: its first miss is expected.
      draft.cached = null
      // Its size is only known when the next step reads it.
      draft.compacted = true
      return
    case 'session.compaction.failed':
      return toolLine(context, formatError(`compaction failed: ${event.data.error.message}`))
    case 'session.execution.succeeded': {
      endCompaction(context)
      if (draft.turn) emitFooter({ ...context, turn: draft.turn, at: event.created, notify: !draft.turn.slept })
      draft.turn = null
      draft.lastKind = null
      emit({ type: 'viewed', sessionId: draft.sessionId, idle: event.created, commandAt: draft.commandAt })
      return
    }
    case 'session.execution.failed':
      endCompaction(context)
      draft.turn = null
      draft.lastKind = null
      emit({ type: 'send', text: formatError(event.data.error.message), notify: true })
      emit({ type: 'viewed', sessionId: draft.sessionId, idle: event.created, commandAt: draft.commandAt })
      return
    case 'session.execution.interrupted':
      endCompaction(context)
      draft.turn = null
      draft.lastKind = null
      // A shutdown does not make the session idle in OpenCode.
      if (event.data.reason !== 'shutdown') emit({ type: 'viewed', sessionId: draft.sessionId, idle: event.created, commandAt: draft.commandAt })
      return
    case 'session.inbox.enqueued':
      return enqueueInput({ draft, emit, data: event.data, busy: isBusy(draft) })
    case 'session.inbox.delivered': {
      // OpenCode runs queued items in the same execution: close the answer
      // before each one with a silent footer, like V1 did per turn.
      const item = draft.inbox.find((candidate) => candidate.inboxID === event.data.inboxID)
      const queued = item?.delivery === 'queue'
      // Each user prompt the run takes gets its own reply; synthetic items keep the current one.
      // An acked item's "Queued message sent" reply already marks where its answer starts.
      if (item && draft.turn) draft.turn.replyTo = item.acked ? null : item.replyTo
      if (item?.command) draft.commandAt = event.created
      if (queued && draft.turn?.model) {
        emitFooter({ ...context, turn: draft.turn, at: event.created, notify: false })
        draft.turn.startedAt = event.created
        draft.turn.slept = false
        draft.turn.texted = false
        draft.lastKind = null
      }
      return deliverQueued({ draft, emit, inboxID: event.data.inboxID })
    }
    case 'session.inbox.cancelled':
      return cancelQueued({ draft, emit, inboxID: event.data.inboxID })
    case 'session.inbox.delivery.changed':
      if (event.data.delivery === 'steer') promoteQueued({ draft, emit, inboxID: event.data.inboxID })
      return
    default:
      return applyTool({ ...context, label: undefined, render: true })
  }
}

function applyChild({
  draft,
  prefs,
  emit,
  event,
  child,
}: Context & { event: V2Event; child: Draft<Child> }) {
  switch (event.type) {
    case 'session.execution.started':
      child.running = true
      return
    case 'session.execution.succeeded':
    case 'session.execution.failed':
    case 'session.execution.interrupted':
      child.running = false
      if (child.background && event.type === 'session.execution.succeeded') {
        toolLine({ draft, prefs, emit }, formatSubagentFinished({ agent: child.agent, description: child.description }))
      }
      return
  }
  // Background children post no tool lines: they would interleave with later turns.
  applyTool({ draft, prefs, emit, event, label: child.agent, render: !child.background })
}

// Tool events shared by root and children. `label` is set for children.
// `render: false` keeps the bookkeeping and posts nothing.
function applyTool(context: Context & { event: V2Event; label: string | undefined; render: boolean }) {
  const { draft, event, prefs, label, render } = context
  switch (event.type) {
    case 'session.tool.input.started':
      draft.tools[toolKey(event.data)] = { name: event.data.name, phase: 'input', subagent: null, innerShell: false, shell: null }
      return
    case 'session.tool.called': {
      const key = toolKey(event.data)
      const name = draft.tools[key]?.name ?? 'tool'
      const input = event.data.input
      const shell = name === 'shell' ? { id: null, description: stringInput(input, 'description') || stringInput(input, 'command') } : null
      const tool: ToolCall = { name, phase: 'called', subagent: null, innerShell: false, shell }
      if (name === 'subagent') {
        const reused = typeof input['sessionID'] === 'string' ? draft.children[input['sessionID']] : undefined
        const call = { agent: stringInput(input, 'agent'), description: stringInput(input, 'description'), background: input['background'] === true }
        if (typeof input['sessionID'] !== 'string') tool.subagent = { ...call, agent: call.agent || 'subagent' }
        // Reusing a child session: its mode and label follow the new call.
        if (reused) Object.assign(reused, { ...call, agent: call.agent || reused.agent })
      }
      draft.tools[key] = tool
      if (render && isToolVisible({ name, input }, prefs.verbosity)) toolLine(context, formatToolLine({ name, input }, { label }))
      return
    }
    case 'session.tool.progress': {
      const tool = draft.tools[toolKey(event.data)]
      if (tool?.name === 'execute') {
        tool.innerShell = executeShellRunning(event.data.metadata)
        return
      }
      const shellId = event.data.metadata['shellID']
      if (tool?.shell && typeof shellId === 'string') {
        tool.shell.id = shellId
        return
      }
      const childId = event.data.metadata['sessionID']
      if (typeof childId !== 'string' || !tool?.subagent) return
      draft.children[childId] = { ...tool.subagent, running: draft.children[childId]?.running ?? false }
      tool.subagent = null
      return
    }
    case 'session.tool.success':
    case 'session.tool.failed': {
      const key = toolKey(event.data)
      const tool = draft.tools[key]
      const name = tool?.name ?? 'tool'
      // OpenCode can detach a call even when its input did not request background mode.
      if (event.type === 'session.tool.success' && event.data.metadata?.['status'] === 'running') {
        const shell = tool?.shell
        if (shell?.id) draft.shells[shell.id] = shell.description
        const childId = event.data.metadata['sessionID']
        const child = name === 'subagent' && typeof childId === 'string' ? draft.children[childId] : null
        if (child) child.background = true
      }
      if (render && name === 'execute' && event.type === 'session.tool.success') {
        const line = formatExecuteError({ metadata: event.data.metadata, content: event.data.content, label })
        if (line) toolLine(context, line)
      }
      delete draft.tools[key]
      if (event.type === 'session.tool.success' || !render) return
      if (event.data.error.type === 'aborted' || event.data.metadata?.['interrupted'] === true || name === 'question' || name.startsWith('kimaki_')) return
      toolLine(context, formatToolFailed({ name, message: event.data.error.message, label }))
      return
    }
  }
}

// OpenCode tells the agent a background shell ended with a synthetic inbox item.
// Only background jobs carry `jobID`; user `!cmd` shells have their own lines.
function finishShell({
  metadata,
  label,
  render,
  ...context
}: Context & { metadata: Readonly<Record<string, JsonValue>>; label: string | null; render: boolean }) {
  const { shellID, jobID, state, exit } = metadata
  // A <session-finished> note (coordinator.ts) shows nothing: the coordinator reports the outcome.
  if (metadata['source'] !== 'shell' || typeof shellID !== 'string' || typeof jobID !== 'string') return
  // A quick shell can finish before its tool returns the background handoff.
  const pending = Object.values(context.draft.tools).find((tool) => tool.shell?.id === shellID)
  const description = context.draft.shells[shellID] ?? pending?.shell?.description ?? null
  if (pending) pending.shell = null
  delete context.draft.shells[shellID]
  if (!render || context.prefs.verbosity === 'text') return
  toolLine(context, formatShellFinished({
    description,
    state: typeof state === 'string' ? state : null,
    exit: typeof exit === 'number' ? exit : null,
    label: label ?? undefined,
  }))
}

const BUTTON_STYLES = { white: ButtonStyle.Secondary, blue: ButtonStyle.Primary, green: ButtonStyle.Success, red: ButtonStyle.Danger } as const

function showAgentPrompt({ draft, emit, prompt }: Pick<Context, 'draft' | 'emit'> & { prompt: AgentPrompt }) {
  const buttons = prompt.buttons?.map((item, index) => button({ customId: `action_button:${prompt.id}:${index}`, label: item.label, style: BUTTON_STYLES[item.color] }))
    ?? [button({ customId: `file_upload_btn:${prompt.id}`, label: 'Upload files' })]
  draft.agentUi.push(prompt)
  emit({ type: 'show', key: `agent:${prompt.id}`, replyTo: null, notify: true, messages: [{ content: prompt.prompt ?? '', components: [buttonRow(buttons)] }] })
}

function dismissAgentPrompts({ draft, emit, ids, result = 'dismissed' }: Pick<Context, 'draft' | 'emit'> & { ids: readonly string[]; result?: string }) {
  if (ids.length === 0) return
  draft.agentUi = draft.agentUi.filter((prompt) => !ids.includes(prompt.id))
  for (const id of ids) emit({ type: 'edit', key: `agent:${id}`, messages: [textOnly(asSubtext(result))] })
}

function applyKimaki({ draft, event, prefs, emit }: Context & { event: KimakiEvent }) {
  switch (event.type) {
    case 'kimaki.agent-ui':
      return showAgentPrompt({ draft, emit, prompt: event.prompt })
    case 'kimaki.agent-ui-dismiss':
      return dismissAgentPrompts({ draft, emit, ids: [event.id], result: event.result })
    case 'kimaki.sleep':
      if (draft.turn) draft.turn.slept = true
      return
    case 'kimaki.command':
      draft.commandPending = { text: event.text, username: event.username, messageId: event.messageId, echo: event.echo }
      return
    case 'kimaki.command-failed':
      draft.commandPending = null
      return
    case 'kimaki.replay':
      for (const effect of replayEffects({ messages: event.messages, prefs, note: event.note })) emit(effect)
      draft.lastKind = null
      return
    case 'kimaki.child': {
      const btw = btwOf(draft, event.parentId)
      if (btw) return addBtwChild(draft, { btw, sessionId: event.sessionId })
      draft.children[event.sessionId] ??= { agent: event.agent, description: '', background: false, running: false }
      return
    }
    case 'kimaki.btw':
      draft.btws[event.sessionId] ??= castDraft(newBtw())
      return
    case 'kimaki.form-expiring':
      return markExpiring({ draft, formID: event.formID, expiring: event.expiring })
    case 'kimaki.job': {
      // The only start signal for shells of `execute` scripts. Their finish notice removes them (finishShell).
      const { job } = event
      // A btw's shells never show: its finish notice is not rendered either (applyBtw).
      if (btwOf(draft, job.sessionID)) return
      if (job.kind === 'shell' && job.status === 'running' && job.shellID) draft.shells[job.shellID] ??= null
      return
    }
    case 'kimaki.snapshot': {
      // A move while disconnected: no notice, only the new location.
      if (event.directory) draft.directory = event.directory
      // Executions that started or ended while disconnected. Their footer is lost.
      const active = new Set(event.activeSessionIds)
      for (const [id, child] of Object.entries(draft.children)) child.running = active.has(id)
      for (const [id, btw] of Object.entries(draft.btws)) btw.running = active.has(id)
      const activeShells = new Set(event.activeShellIds)
      for (const id of Object.keys(draft.shells)) {
        if (!activeShells.has(id)) delete draft.shells[id]
      }
      if (!active.has(draft.sessionId)) draft.turn = null
      else draft.turn ??= newTurn(event.at)
      // Nothing runs: tool calls whose end was missed while disconnected are over.
      if (!isBusy(draft)) draft.tools = {}
      for (const session of event.sessions) {
        const isRoot = session.sessionId === draft.sessionId
        const child = draft.children[session.sessionId]
        const btw = btwOf(draft, session.sessionId)
        if (!isRoot && !child && !btw) continue
        const label = btw ? 'btw' : (child?.agent ?? null)
        if (session.inbox) hydrateQueue({ draft, emit, inbox: session.inbox })
        hydrateForms({ draft, emit, sessionId: session.sessionId, forms: session.forms, label, at: event.at })
        hydratePermissions({ draft, emit, sessionId: session.sessionId, requests: session.permissions, label })
      }
      return
    }
  }
}

// The last text and tool blocks of the assistant messages, like live output
// (V1 /resume and /fork showed the last 30 parts). User messages are skipped.
export function replayEffects({
  messages,
  prefs,
  note,
}: {
  messages: readonly SessionMessageInfo[]
  prefs: Prefs
  note: string
}): Effect[] {
  type Block = { kind: 'text' | 'tool'; text: string }
  const blocks = messages.flatMap((message): Block[] => {
    if (message.type !== 'assistant') return []
    return message.content.flatMap((part): Block[] => {
      if (part.type === 'text') {
        // A replay posts no replies: only the markers go, like idle answers.
        const text = splitReplies(part.text).map((reply) => reply.text).filter((reply) => !isIdle(reply)).join('\n\n')
        return text ? [{ kind: 'text', text }] : []
      }
      if (part.type !== 'tool' || part.state.status === 'streaming') return []
      const { input, metadata } = part.state
      const call = { name: part.name, input }
      const line = isToolVisible(call, prefs.verbosity) ? formatToolLine(call) : null
      const error = part.name === 'execute' && part.state.status === 'completed' ? formatExecuteError({ metadata, content: part.state.content }) : null
      return [line, error].flatMap((text): Block[] => (text ? [{ kind: 'tool', text }] : []))
    })
  })
  const kept = blocks.slice(-REPLAY_LIMIT)
  const skipped = blocks.length - kept.length
  const effects = kept.map((block, index): Effect => {
    const previous = kept[index - 1]?.kind ?? null
    if (block.kind === 'text') return { type: 'markdown', text: block.text, blankLineBefore: previous === 'tool', replyTo: null }
    return { type: 'send', text: previous === 'text' ? `\n${block.text}` : block.text }
  })
  return [
    ...(skipped > 0 ? [{ type: 'send' as const, text: asSubtext(`Skipped ${skipped} older parts`) }] : []),
    ...effects,
    { type: 'send', text: note },
  ]
}
