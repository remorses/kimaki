// Queue feature (spec 9.2, 27.6): the native OpenCode inbox shown in Discord.
// Kimaki keeps no queue of its own; this slice only mirrors inbox events of
// the root session to render them. While it waits, the status is a bot reaction
// on the queued message; only its start posts a message, so the answer is easy to find:
//
//   inbox.enqueued (queue, while busy) ─▶ ⏳ on the user message
//   inbox.enqueued (steer, echo)       ─▶ the echo line (wakes, scheduled runs, TUI prompts)
//   inbox.delivered (or promoted)      ─▶ ⏳ goes, "Queued message sent" replies to the message
//   inbox.cancelled                    ─▶ ⏳ becomes 🗑️
//   edit of a queued message           ─▶ nothing: a new item replaces it, the ⏳ stays
//
// The prompt text is never posted again. Prompts without a Discord message
// (CLI, routines, TUI) post their echo when queued; the reactions and the reply go to it.
//
// An edit of a queued message queues the new text first, then cancels the old
// item (prompt.ts requeueEdited). While both wait they share the messageId, so
// the slice sees a replacement and stays silent. Items without a user's Discord
// message (/queue, CLI, TUI, routines) are removed with /clear-queue.
// The Discord handlers live in ingress.ts: this file must not import writers.

import type { JsonValue, SessionInboxInfo, SessionMessageInfo, V2Event } from '@opencode/client'
import type { Draft } from 'immer'

import { automationPrompt } from './automations.ts'
import type { Bot } from './bot.ts'
import { asSubtext, formatAutomation, textOnly } from './format-parts.ts'
import { stripTurnContext } from './system-prompt.ts'
import { markdownPayloads, type DiscordPayload } from './markdown/components.ts'
import { BLANK_QUOTE_LINE, DISCORD_TEXT_LIMIT } from './markdown/render-markdown.ts'
import type { Emit, ThreadView } from './thread-reducer.ts'

// A root inbox user item not delivered yet, in inbox order.
export type PendingInput = {
  inboxID: string
  // 'queue' items wait for the end of the run and have a position.
  delivery: 'steer' | 'queue'
  text: string
  username: string | null
  // Discord message the prompt came from (the ack replies to it).
  messageId: string | null
  // Every answer text of its run replies to this message. Only in a coordinator channel:
  // a thread holds one conversation, so turns need no extra delimiter there.
  replyTo: string | null
  // It waited behind a run: it got the queued reaction (and its echo, without a Discord message).
  acked: boolean
  // Line from the prompt metadata (scheduled runs) or for prompts sent outside Discord; shown on delivery even without an ack.
  echo: string | null
  // `kimaki send --notify-only` to a thread: waits for the next run without starting one.
  note: boolean
  // The expanded prompt of an OpenCode command Kimaki ran (kimaki.command).
  command: boolean
}

export function queuedItems(view: Pick<ThreadView, 'inbox'>): readonly PendingInput[] {
  return view.inbox.filter((item) => item.delivery === 'queue')
}

function ackKey(inboxID: string): string {
  return `queue:${inboxID}`
}

// CLI and scheduled prompts carry a UUID, not a Discord message to reply to.
export function discordMessageId(messageId: string): string | null {
  return /^\d+$/.test(messageId) ? messageId : null
}

type PromptMetadata = { readonly [key: string]: JsonValue }

// metadata.discord of a prompt Kimaki sent (prompt.ts). Null: sent from another client (TUI, app, phone).
function discordOf(metadata: PromptMetadata | undefined): PromptMetadata | null {
  const discord = metadata?.['discord']
  return discord && typeof discord === 'object' && !Array.isArray(discord) ? discord : null
}

// Who sent an inbox prompt and how the thread shows it. Also read for btw prompts (thread-reducer.ts).
export function promptFields({ payload, channelId }: { payload: { text: string; metadata?: PromptMetadata }; channelId: string }) {
  const text = stripTurnContext(payload.text)
  const discord = discordOf(payload.metadata)
  const automation = automationPrompt(payload)
  if (automation) return { external: false, text, username: null, messageId: null, replyTo: null, echo: formatAutomation(automation), note: false }
  // Sent outside Discord (TUI, other clients): echo it like V1 external sync did.
  if (!discord) {
    return { external: true, text, username: null, messageId: null, replyTo: null, echo: text.trim() ? formatEcho({ username: 'user', text }) : null, note: false }
  }
  const username = discord['username']
  const raw = discord['messageId']
  const echo = discord['echo']
  const messageId = typeof raw === 'string' ? discordMessageId(raw) : null
  return {
    external: false,
    text,
    username: typeof username === 'string' ? username : null,
    messageId,
    // A coordinator prompt's conversation is the project channel itself.
    replyTo: discord['threadId'] === channelId ? messageId : null,
    // Shown when a prompt without a Discord message is taken (wake, scheduled run).
    echo: typeof echo === 'string' ? echo : null,
    note: isNote(payload.metadata),
  }
}

export function isNote(metadata: PromptMetadata | undefined): boolean {
  return metadata?.['note'] === true
}

// The run that ended at `idle` answers a prompt from Kimaki, so its user reads it in Discord.
// `prompts`: the session's latest user messages, newest first; their time is their delivery.
// `commandAt`: when Kimaki's last OpenCode command started: its stored prompt has no metadata.
// A note asks for no answer, so it does not count. False when the sender is unknown.
export function answersKimaki({ prompts, idle, commandAt }: { prompts: readonly SessionMessageInfo[]; idle: number; commandAt: number | null }): boolean {
  const last = prompts.find((message) => message.type === 'user' && message.time.created <= idle && !isNote(message.metadata))
  if (commandAt !== null && commandAt >= (last?.time.created ?? 0)) return true
  return discordOf(last?.metadata) !== null
}

function echoLine({ username, text }: { username: string | null; text: string }): string {
  // Block markdown only renders at the start of a line, so it goes below the prefix.
  const separator = BLOCK_MARKDOWN_START.test(text) ? '\n' : ' '
  return `» **${username ?? 'queued'}:**${separator}${text}`
}

// Headings, quotes, lists, code fences, rules, tables and subtext.
const BLOCK_MARKDOWN_START = /^ {0,3}(#{1,6}(\s|$)|-#\s|>|[-*+]\s|\d{1,9}[.)]\s|```|~~~|-{3,}\s*$|\|)/
const CODE_FENCE = /^ {0,3}(```|~~~)/

// Every prompt the bot posts (CLI, routines, TUI, voice, slash commands) is
// subtext, so it reads apart from model output. A long one becomes several messages (effects.ts).
export function formatEcho(input: { username: string | null; text: string }): string {
  return subtext(echoLine(input))
}

// A long echo (formatEcho) as several messages, split like model markdown.
// Each piece gets its `-# ` again: a line cut at a word break would lose it.
export function echoPayloads(echo: string): DiscordPayload[] {
  return markdownPayloads(echo).map((payload) => ('content' in payload ? { content: subtext(payload.content.trim()) } : payload))
}

// A slash command reply stands in for the user message: one Discord message, long text is cut.
export function formatEchoReply(input: { username: string | null; text: string }): string {
  return cut(formatEcho(input), DISCORD_TEXT_LIMIT)
}

// Every non-empty line gets `-# `. Subtext only renders inline markdown: code
// blocks stay as they are, headings become bold, other block markers show as text.
function subtext(text: string): string {
  let fenced = false
  return text
    .split('\n')
    .flatMap((line) => {
      if (CODE_FENCE.test(line)) fenced = !fenced
      else if (!fenced && (line.trim() === '' || BLANK_QUOTE_LINE.test(line))) return []
      else if (!fenced && !line.startsWith('-# ')) return [asSubtext(line.replace(HEADING, '**$1**'))]
      return [line]
    })
    .join('\n')
}

const HEADING = /^ {0,3}#{1,6}\s+(.+?)\s*$/

function cut(text: string, limit: number): string {
  return text.length > limit ? `${text.slice(0, limit - 1)}…` : text
}

// One line per removed prompt in formatCleared.
const CLEARED_PREVIEW_CHARS = 120

// /clear-queue and /abort name every prompt they removed (clearQueue in prompt.ts): a prompt
// removed by mistake, like an older one still waiting, is seen at once and can be sent again.
export function formatCleared({ status, texts }: { status: string; texts: readonly string[] }): string {
  const previews = texts.map((text) => asSubtext(`» ${cut(text.replace(/\s+/g, ' ').trim(), CLEARED_PREVIEW_CHARS) || '(no text)'}`))
  return cut([asSubtext(status), ...previews].join('\n'), DISCORD_TEXT_LIMIT)
}

// Bot reactions that show where a queued prompt is: waiting, or taken out.
export const QUEUE_REACTIONS = { queued: '⏳', removed: '🗑️' } as const

type Slice = { draft: Draft<ThreadView>; emit: Emit }

// Swaps the queued reaction of an acked item for `next`, on its Discord message or its echo.
function settle({ emit, item, next, reply }: Pick<Slice, 'emit'> & { item: PendingInput; next: string | null; reply?: string }) {
  if (!item.acked) return
  emit({ type: 'react', key: ackKey(item.inboxID), messageId: item.messageId, add: next, remove: [QUEUE_REACTIONS.queued], final: true, reply })
}

// An acked item starts running. The message (or the echo without one) already
// shows the prompt: a reply to it marks where its answer starts, no second copy.
// Also in a coordinator, where the answer may post no text (IDLE).
function markStarted({ emit, item }: Pick<Slice, 'emit'> & { item: PendingInput }) {
  settle({ emit, item, next: null, reply: asSubtext('Queued message sent') })
}

// Another queued item of the same Discord message: the edit that replaces `item`.
function replacement(draft: Draft<ThreadView>, item: Pick<PendingInput, 'inboxID' | 'messageId'>) {
  return draft.inbox.some((other) => other.delivery === 'queue' && other.inboxID !== item.inboxID && other.messageId !== null && other.messageId === item.messageId)
}

// Removes the item from the inbox; returns it when it was still queued.
function takeQueued({ draft }: Slice, inboxID: string): PendingInput | null {
  const item = draft.inbox.find((candidate) => candidate.inboxID === inboxID)
  draft.inbox = draft.inbox.filter((candidate) => candidate.inboxID !== inboxID)
  return item?.delivery === 'queue' ? { ...item } : null
}

// An automation prompted the root. OpenCode sends it as a synthetic item, which never waits in the queue view.
export function showAutomationPrompt({ draft, emit, payload }: Slice & { payload: Parameters<typeof automationPrompt>[0] }) {
  const automation = automationPrompt(payload)
  if (!automation) return
  emit({ type: 'send', text: formatAutomation(automation), echo: true })
  draft.lastKind = null
}

// Root inbox.enqueued. `busy` is the thread busy state before this event.
export function enqueueInput(
  slice: Slice & { data: Extract<V2Event, { type: 'session.inbox.enqueued' }>['data']; busy: boolean },
) {
  const { draft, emit, data, busy } = slice
  const { item, inboxID } = data
  if (item.type !== 'user' || draft.inbox.some((candidate) => candidate.inboxID === inboxID)) return
  const { external, ...fields } = promptFields({ payload: item.payload, channelId: draft.channelId })
  // The expanded prompt of a command Kimaki ran: the queue echo shows the typed command, never the template.
  const command = external ? draft.commandPending : null
  if (external) draft.commandPending = null
  const meta = command ? { ...fields, ...command } : fields
  // Idle with nothing pending: OpenCode runs it at once, like a normal message.
  const acked = item.delivery === 'queue' && (busy || draft.inbox.length > 0)
  const pending: PendingInput = { inboxID, delivery: item.delivery, ...meta, acked, command: command !== null }
  // An edit of a queued message: its ⏳ is already there.
  const edit = item.delivery === 'queue' && replacement(draft, pending)
  draft.inbox.push(pending)
  if (edit) return
  if (item.delivery !== 'queue') {
    if (!meta.echo) return
    emit({ type: 'send', text: meta.echo, echo: true })
    draft.lastKind = null
    return
  }
  if (!acked) return
  const key = ackKey(inboxID)
  // Without a Discord message the prompt is not in the thread yet: its echo carries the reactions.
  if (!meta.messageId) {
    emit({ type: 'show', key, messages: [textOnly(cut(subtext(meta.echo ?? echoLine(meta)), DISCORD_TEXT_LIMIT))], replyTo: null, notify: false, echo: true })
  }
  emit({ type: 'react', key, messageId: meta.messageId, add: QUEUE_REACTIONS.queued, remove: [], final: false })
}

export function deliverQueued(slice: Slice & { inboxID: string }) {
  const item = takeQueued(slice, slice.inboxID)
  if (!item || (!item.acked && !item.echo)) return
  slice.draft.lastKind = null
  if (item.acked) return markStarted({ emit: slice.emit, item })
  slice.emit({ type: 'send', text: item.echo ?? formatEcho(item), echo: true })
}

export function cancelQueued(slice: Slice & { inboxID: string }) {
  const item = takeQueued(slice, slice.inboxID)
  if (item && !replacement(slice.draft, item)) settle({ emit: slice.emit, item, next: QUEUE_REACTIONS.removed })
}

// Promoted to steer: it leaves the queue and runs at the next step, without an echo.
export function promoteQueued(slice: Slice & { inboxID: string }) {
  const item = slice.draft.inbox.find((candidate) => candidate.inboxID === slice.inboxID)
  if (item?.delivery !== 'queue') return
  markStarted({ emit: slice.emit, item: { ...item } })
  item.delivery = 'steer'
}

// After a (re)connect: the inbox as OpenCode has it now. Items this view does
// not know were queued while the bot was away; their reactions, if any, are from
// an older process, so they count as acked for the echo.
export function hydrateQueue(slice: Slice & { inbox: readonly SessionInboxInfo[] }) {
  const { draft, inbox } = slice
  const users = inbox.filter((item) => item.type === 'user')
  const gone = queuedItems(draft).filter((item) => !users.some((user) => user.id === item.inboxID)).map((item) => ({ ...item }))
  const known = new Map(draft.inbox.map((item) => [item.inboxID, { ...item }]))
  draft.inbox = users.map((item): PendingInput => {
    const existing = known.get(item.id)
    if (existing?.delivery === item.delivery) return existing
    if (existing?.delivery === 'queue' && item.delivery === 'steer') {
      markStarted({ emit: slice.emit, item: existing })
      return { ...existing, delivery: 'steer' }
    }
    const { external: _external, ...fields } = promptFields({ payload: item.payload, channelId: draft.channelId })
    return { inboxID: item.id, delivery: item.delivery, ...fields, acked: item.delivery === 'queue', command: false }
  })
  // Gone while disconnected, sent or removed: only the queued reaction is known to be wrong,
  // unless an edit replaced the item and still waits.
  for (const item of gone) {
    if (!replacement(draft, item)) settle({ emit: slice.emit, item, next: null })
  }
}

export function queuedItemFor(bot: Bot, { threadId, messageId }: { threadId: string; messageId: string }) {
  const view = bot.store.getState().threads[threadId]
  return (view && queuedItems(view).find((item) => item.messageId === messageId)) ?? null
}
