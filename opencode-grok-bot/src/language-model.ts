// AI SDK language model for one Grok Bot. A model ID is a bot (or group) slug, see bots.ts.
//
// One OpenCode turn = one prompt to the bot:
//
//   doStream ──▶ mute the bot in the app (createMuter) ──▶ baseline transcript tail
//            ──▶ answer a pending card, or SendGrokBotUserMessage
//            ──▶ transcript tail and live state every second ──▶ entries of our requestId, activity
//            ──▶ stream parts ──▶ finish when lastTurnSettlement names our requestId
//            ──▶ mark read, restore the bot's notification settings
//
// The bot keeps its own memory and history, so only the new user text is sent.
// OpenCode's system prompt and tools are not used: the bot runs its own.

import type { LanguageModelV3, LanguageModelV3CallOptions, LanguageModelV3Prompt, LanguageModelV3StreamPart, LanguageModelV3StreamResult } from '@ai-sdk/provider'
import * as errore from 'errore'
import { agentState, answerCard, downloadPath, GrokBotAbortError, GrokBotRequestError, interruptRun, sendMessage, setClientState, transcriptTail, type GrokBotClient, type LiveState, type NotifySettings } from './grok-bot.ts'
import { cardAnswer, createActivityTracker, createTurnConverter, isFromUser, pendingCard, type Entry, type SavedPath } from './transcript.ts'

export const PROVIDER_ID = 'grok-bot'
export const KIND_HEADER = 'x-grok-bot-kind'
// OpenCode sets this on every model request of a session.
const SESSION_HEADER = 'x-opencode-session-id'

const TAIL_LIMIT = 60
const POLL_INTERVAL_MS = 1_000
// The roster turns idle a moment before the last message lands (see GrokBotCLI daemon/hub.go).
const IDLE_CHECKS_TO_FINISH = 2
// A bot that never reports activity or output still ends the turn after this.
const NO_OUTPUT_TIMEOUT_MS = 120_000
const MUTE_TIMEOUT_MS = 15_000

export class GrokBotTurnError extends errore.createTaggedError({
  name: 'GrokBotTurnError',
  message: 'Grok Bot turn failed: $reason',
}) {}

export class GrokBotMuteError extends errore.createTaggedError({
  name: 'GrokBotMuteError',
  message: 'Plugin storage failed while saving the bot notification settings',
}) {}

// The user text OpenCode added since the bot's last answer.
export function latestUserText(prompt: LanguageModelV3Prompt) {
  const lastAssistant = prompt.findLastIndex((message) => message.role === 'assistant')
  return prompt
    .slice(lastAssistant + 1)
    .flatMap((message) => (message.role === 'user' ? message.content : []))
    .flatMap((part) => (part.type === 'text' ? [part.text] : [`(attachment ${part.filename ?? part.mediaType} not sent: Grok Bot attachments are not supported yet)`]))
    .join('\n\n')
    .trim()
}

function awaitingUser(state: LiveState | undefined) {
  const value = state?.awaiting
  return value !== undefined && value !== null && value !== false
}

function sleep({ ms, signal }: { ms: number; signal: AbortSignal }) {
  return new Promise<void>((resolve) => {
    const onAbort = () => {
      clearTimeout(timer)
      resolve()
    }
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    if (signal.aborted) return onAbort()
    signal.addEventListener('abort', onAbort, { once: true })
  })
}

function maxSeq(entries: Entry[]) {
  return entries.reduce((max, entry) => (typeof entry.seq === 'number' && entry.seq > max ? entry.seq : max), 0)
}

// `since` is the last transcript seq the session showed; entries the bot wrote after it (a
// background task, a routine, a reply hours later) are shown before this turn's answer.
// `seen` receives the new last seq when the turn ends. `delivered` runs once the prompt or card
// answer may have reached the bot.
export async function runTurn({
  client,
  agentId,
  text,
  since,
  seen,
  delivered = () => {},
  emit,
  signal,
}: {
  client: GrokBotClient
  agentId: string
  text: string
  since: number | null
  seen: (seq: number) => void
  delivered?: () => void
  emit: (part: LanguageModelV3StreamPart) => void
  signal: AbortSignal
}) {
  const nonce = crypto.randomUUID()
  // Files the bot sends are saved locally; the turn ends after their downloads.
  const downloads = new Map<string, Promise<Error | null>>()
  const saved: SavedPath = (file) => {
    const target = downloadPath(file)
    if (target && !downloads.has(target)) downloads.set(target, client.download({ url: file.url, file: target, signal }))
    return target
  }
  const convert = createTurnConverter({ saved })
  // Tool call IDs must be unique in the session, so they carry this turn's nonce.
  const activity = createActivityTracker({ prefix: `activity-${nonce}` })
  const [tail, initial] = await Promise.all([transcriptTail({ client, agentId, limit: TAIL_LIMIT, signal }), agentState({ client, agentId, signal })])
  if (tail instanceof Error) return tail
  if (initial instanceof Error) return initial
  const before = new Set(tail.map((entry) => entry.id))
  let lastSeq = maxSeq(tail)
  const missed = since === null ? [] : tail.filter((entry) => typeof entry.seq === 'number' && entry.seq > since && !isFromUser(entry))
  if (missed.length > 0) {
    const parts = [{ id: `missed-${nonce}`, kind: 'notice', text: 'Sent by the bot since the last message:' } satisfies Entry, ...missed].flatMap(convert.push)
    for (const part of [...parts, ...convert.end()]) emit(part)
  }
  // A settlement seen before sending belongs to an earlier turn, even with the same requestId.
  const previousSettlement = initial.lastTurnSettlement?.settledAtMs
  // An OpenCode reply to a pending card answers it, like clicking it in the app.
  const card = tail.findLast((entry) => pendingCard(entry) !== null)
  const answer = card ? cardAnswer({ entry: card, agentId, reply: text }) : null
  // The bot's turn ID: the `requestId` of our prompt entry, also on every entry of the turn.
  // Answering a card resumes the card's turn.
  let requestId = answer && typeof card?.requestId === 'string' ? card.requestId : undefined
  let settled: { outcome?: string } | undefined
  let state: LiveState | undefined

  const apply = (entry: Entry) => {
    if (before.has(entry.id)) return
    if (entry.clientNonce === nonce && typeof entry.requestId === 'string') requestId = entry.requestId
    // Entries of other turns (a routine, another device) are not part of this answer. Until our
    // prompt shows up they wait; the next tail poll brings them again.
    if (entry.requestId !== undefined && entry.requestId !== requestId) return
    for (const part of convert.push(entry)) emit(part)
  }
  const observe = (next: LiveState) => {
    state = next
    for (const part of activity.update(next.activity)) emit(part)
    const settlement = next.lastTurnSettlement
    if (requestId && settlement?.turnId === requestId && settlement.settledAtMs !== previousSettlement) settled = settlement
  }
  // A failed poll is retried on the next tick; the turn only fails on abort.
  const pollTail = async () => {
    const entries = await transcriptTail({ client, agentId, limit: TAIL_LIMIT, signal })
    if (entries instanceof Error) return entries
    entries.forEach(apply)
    lastSeq = Math.max(lastSeq, maxSeq(entries))
    return entries
  }
  const finish = async () => {
    const failed = await Promise.all(downloads.values())
    const notices = failed.flatMap((error, index) => (error && !(error instanceof GrokBotAbortError) ? [{ id: `download-${nonce}-${index}`, kind: 'notice', text: error.message } satisfies Entry] : []))
    for (const part of [...notices.flatMap(convert.push), ...convert.end(), ...activity.end()]) emit(part)
  }

  const sent = answer ? await answerCard({ client, answer, signal }) : await sendMessage({ client, agentId, text, messageId: nonce, signal })
  // An abort while sending may still have delivered the prompt, so it interrupts the bot below.
  if (sent instanceof Error && !errore.isAbortError(sent)) {
    await finish()
    return sent
  }
  delivered()

  const started = Date.now()
  let idleChecks = 0
  let sawBusy = false
  while (!signal.aborted && !settled && !errore.isAbortError(sent)) {
    await sleep({ ms: POLL_INTERVAL_MS, signal })
    if (signal.aborted) break
    const [entries, next] = await Promise.all([pollTail(), agentState({ client, agentId, signal })])
    if (errore.isAbortError(entries) || errore.isAbortError(next)) break
    if (!(next instanceof Error)) observe(next)
    sawBusy ||= state?.isRunning === true
    // Fallbacks when no settlement names our turn: a card answer that ran, a bot waiting for the user.
    const idle = !state?.isRunning && ((sawBusy && (answer !== null || awaitingUser(state))) || Date.now() - started > NO_OUTPUT_TIMEOUT_MS)
    idleChecks = idle ? idleChecks + 1 : 0
    if (idleChecks >= IDLE_CHECKS_TO_FINISH) break
  }
  // The settlement can arrive before the last messages were read.
  const last = signal.aborted ? null : await pollTail()
  if (last instanceof Error) console.warn(`[grok-bot] last transcript read failed: ${last.message}`)
  await finish()
  seen(lastSeq)
  if (signal.aborted || errore.isAbortError(sent)) {
    // Interrupt the bot only when OpenCode stopped the turn, not when it finished.
    const interrupted = await interruptRun({ client, agentId, signal: AbortSignal.timeout(POLL_INTERVAL_MS * 10) })
    if (interrupted instanceof Error) console.warn(`[grok-bot] could not stop the bot: ${interrupted.message}`)
    return new GrokBotAbortError({ cause: signal.reason })
  }
  if (settled && settled.outcome !== 'success') return new GrokBotTurnError({ reason: `the bot ended the turn with outcome "${settled.outcome}"` })
  return null
}

// The user's own settings of bots muted by a running turn, in plugin storage, so a turn cut off by
// an OpenCode exit is restored by the next one.
export type MutedStore = {
  get: (agentId: string) => Promise<NotifySettings | null>
  set: (agentId: string, settings: NotifySettings) => Promise<void>
  remove: (agentId: string) => Promise<void>
}

// Turns of one bot: how many run, whether one reached the bot, and the queue of its mute and
// restore calls, so a restore never lands after the next mute.
type BotMute = { turns: number; markRead: boolean; queue: Promise<unknown> }

declare global {
  // OpenCode sets the plugin up once per project folder, while plugin storage is shared, so the
  // turn counts are shared by every setup in the process too.
  var __kimakiGrokBotMutes: Map<string, BotMute> | undefined
}

// Turns sent from OpenCode must not notify the user in the Grok Bot app. Marking read when a reply
// lands is too late: the app notifies as soon as its live roster shows the reply. So the bot is
// muted while turns run; when the last one ends its messages are marked read and the settings restored.
export function createMuter({ store }: { store: MutedStore }) {
  const bots = (globalThis.__kimakiGrokBotMutes ??= new Map())
  const botMute = (agentId: string) => {
    const existing = bots.get(agentId)
    if (existing) return existing
    const created: BotMute = { turns: 0, markRead: false, queue: Promise.resolve() }
    bots.set(agentId, created)
    return created
  }
  // Storage failures become errors, so the queue never rejects.
  const queue = <T>(bot: BotMute, task: () => Promise<T>) => {
    const next = bot.queue.then(task).catch((cause) => new GrokBotMuteError({ cause }))
    bot.queue = next
    return next
  }

  const mute = ({ client, agentId }: { client: GrokBotClient; agentId: string }) => {
    const bot = botMute(agentId)
    bot.turns++
    if (bot.turns > 1) return queue(bot, async () => null)
    return queue(bot, async () => {
      const saved = await store.get(agentId)
      if (!saved) {
        const current = await setClientState({ client, agentId, change: {}, signal: AbortSignal.timeout(MUTE_TIMEOUT_MS) })
        if (current instanceof Error) return current
        await store.set(agentId, current)
      }
      const muted = await setClientState({ client, agentId, change: { notificationsEnabled: false, notifyOnUpdatesEnabled: false }, signal: AbortSignal.timeout(MUTE_TIMEOUT_MS) })
      return muted instanceof Error ? muted : null
    })
  }

  // `sent`: the turn's prompt may have reached the bot, so its reply is marked read. A turn that
  // failed before sending leaves the bot's other unread messages alone.
  const unmute = ({ client, agentId, sent }: { client: GrokBotClient; agentId: string; sent: boolean }) => {
    const bot = botMute(agentId)
    bot.turns = Math.max(0, bot.turns - 1)
    bot.markRead ||= sent
    if (bot.turns > 0) return queue(bot, async () => null)
    const markRead = bot.markRead
    bot.markRead = false
    return queue(bot, async () => {
      const saved = await store.get(agentId)
      const restored = await setClientState({ client, agentId, change: { markRead: markRead || undefined, ...saved }, signal: AbortSignal.timeout(MUTE_TIMEOUT_MS) })
      if (restored instanceof Error) return restored
      if (saved) await store.remove(agentId)
      return null
    })
  }

  return { mute, unmute }
}

export type Muter = ReturnType<typeof createMuter>

const ZERO_USAGE = {
  inputTokens: { total: 0, noCache: 0, cacheRead: 0, cacheWrite: 0 },
  outputTokens: { total: 0, text: 0, reasoning: 0 },
}

export class GrokBotLanguageModel implements LanguageModelV3 {
  readonly specificationVersion = 'v3'
  readonly provider = PROVIDER_ID
  readonly supportedUrls = {}

  // `modelId` is a bot slug (bots.ts); `resolveBot` turns it into the bot ID on every turn.
  readonly modelId: string
  readonly client: GrokBotClient
  readonly resolveBot: (input: { slug: string; signal: AbortSignal }) => Promise<string | Error>
  // Last transcript seq each session showed, per bot (plugin storage).
  readonly cursor: { get: (key: string) => Promise<number | null>; set: (key: string, seq: number) => Promise<void> }
  readonly muter: Muter

  constructor(input: Pick<GrokBotLanguageModel, 'modelId' | 'client' | 'resolveBot' | 'cursor' | 'muter'>) {
    this.modelId = input.modelId
    this.client = input.client
    this.resolveBot = input.resolveBot
    this.cursor = input.cursor
    this.muter = input.muter
  }

  async doGenerate(): Promise<never> {
    throw new Error('Grok Bot models only support streaming')
  }

  async doStream(options: LanguageModelV3CallOptions): Promise<LanguageModelV3StreamResult> {
    const abort = new AbortController()
    const signal = options.abortSignal ? AbortSignal.any([abort.signal, options.abortSignal]) : abort.signal
    const kind = options.headers?.[KIND_HEADER]
    const text = latestUserText(options.prompt)
    const client = this.client
    const slug = this.modelId
    const resolveBot = this.resolveBot
    const cursor = this.cursor
    const muter = this.muter
    const sessionID = options.headers?.[SESSION_HEADER]
    let closed = false
    const stream = new ReadableStream<LanguageModelV3StreamPart>({
      start: (controller) => {
        controller.enqueue({ type: 'stream-start', warnings: [] })
        const emit = (part: LanguageModelV3StreamPart) => {
          if (!closed) controller.enqueue(part)
        }
        const finish = (error: Error | null) => {
          if (closed) return
          if (error && !errore.isAbortError(error)) emit({ type: 'error', error })
          if (!error) emit({ type: 'finish', finishReason: { unified: 'stop', raw: 'stop' }, usage: ZERO_USAGE })
          closed = true
          controller.close()
        }
        // Titles and summaries never reach the bot: the plugin answers them (see index.ts).
        if (kind && kind !== 'primary') {
          finish(new GrokBotTurnError({ reason: `${kind} requests are not supported by Grok Bot models` }))
          return
        }
        if (!text) {
          finish(new GrokBotTurnError({ reason: 'the message has no text to send' }))
          return
        }
        const turn = async () => {
          const agentId = await resolveBot({ slug, signal })
          if (agentId instanceof Error) return agentId
          const key = sessionID ? `${sessionID}/${agentId}` : null
          const since = key ? await cursor.get(key) : null
          const seen = (seq: number) => {
            if (key) void cursor.set(key, seq).catch((cause) => console.warn('[grok-bot] could not save the transcript position', cause))
          }
          // A failed mute only costs a notification, so the turn still runs.
          const muted = await muter.mute({ client, agentId })
          if (muted instanceof Error) console.warn(`[grok-bot] could not mute the bot: ${muted.message}`)
          let sent = false
          try {
            return await runTurn({ client, agentId, text, since, seen, delivered: () => (sent = true), emit, signal })
          } finally {
            const restored = await muter.unmute({ client, agentId, sent })
            if (restored instanceof Error) console.warn(`[grok-bot] could not restore the bot notifications: ${restored.message}`)
          }
        }
        void turn().then(finish, (cause) => finish(new GrokBotRequestError({ method: 'turn', reason: 'unexpected failure', cause })))
      },
      cancel: () => {
        closed = true
        abort.abort()
      },
    })
    return { stream }
  }
}
