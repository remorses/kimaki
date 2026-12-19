// Effects executor (spec 27.5): the only Discord writer for session output.
// The footer reads the git branch here, when it is posted.
// One FIFO worker per thread keeps Discord order equal to event order, and
// one typing interval per thread refreshes the indicator every 7s. Never
// awaited by the event loop.
//
// Interactive prompts: `show` remembers the posted message IDs under its key
// (per thread), `edit` with the same key replaces them and forgets the key.
// An edit for a key this process never showed (posted before a restart) does nothing.
// `react` targets a Discord message, or the first message of a key (queue echoes).
//
// Live answers (btw): `live` posts its text under a key, later ones with the same
// key edit those messages and post more replies when the text outgrows them.
// Queued live effects of one key collapse into the last, so a slow Discord
// gets one edit with the latest text, not every step.
//
// When Discord is slower than the event stream, effects pile up in the
// queue; consecutive bot lines (footers included) are then merged into one
// message (≤ 2000 chars) so a burst of tool lines does not hit the 5 msg / 5s
// channel limit.

import { execFile } from 'node:child_process'
import path from 'node:path'
import { promisify } from 'node:util'
import {
  ComponentType,
  MessageFlags,
  Routes,
  type APIMessageTopLevelComponent,
  type MessageEditOptions,
  type Client,
  type MessageCreateOptions,
  type SendableChannels,
} from 'discord.js'

import { DISCORD_MEDIA_URL, embedFlags, formatFooter, SILENT_MESSAGE_FLAGS, type ModelRef, type UiMessage } from './format-parts.ts'
import { createLogger } from './logger.ts'
import { echoPayloads } from './queue.ts'
import { markdownPayloads, segmentPayloads, type DiscordPayload } from './markdown/components.ts'
import { renderModelMarkdown } from './markdown/file-links.ts'
import { DISCORD_TEXT_LIMIT } from './markdown/render-markdown.ts'
import { DiscordError } from './errors.ts'
import type { Effect, UploadFile } from './thread-reducer.ts'

const logger = createLogger('EFFECTS')

const TYPING_REFRESH_MS = 7_000
const FOOTER_MODEL_TIMEOUT_MS = 2_000
const execFileAsync = promisify(execFile)

async function gitBranch(directory: string): Promise<string | null> {
  const result = await execFileAsync('git', ['branch', '--show-current'], { cwd: directory, timeout: 5_000 }).catch(() => null)
  return result?.stdout.trim() || null
}

async function readDefaultBranch(directory: string): Promise<string | null> {
  const git = (args: string[]) => execFileAsync('git', args, { cwd: directory, timeout: 5_000 }).then((r) => r.stdout.trim(), () => '')
  const remoteHead = await git(['symbolic-ref', '--quiet', '--short', 'refs/remotes/origin/HEAD'])
  if (remoteHead) return remoteHead.replace(/^origin\//, '')
  // No origin/HEAD (repo never cloned, or no remote): fall back to a local main or master.
  const local = await git(['for-each-ref', '--format=%(refname:short)', 'refs/heads/main', 'refs/heads/master'])
  return local.split('\n')[0] || null
}

// Directory -> default branch, read once per process: it almost never changes.
const defaultBranches = new Map<string, Promise<string | null>>()

function defaultBranch(directory: string): Promise<string | null> {
  const cached = defaultBranches.get(directory)
  if (cached) return cached
  const lookup = readDefaultBranch(directory)
  defaultBranches.set(directory, lookup)
  return lookup
}

// Project folder and default agent of a channel, read when a footer is posted. null: not a project channel.
export type FooterDefaults = (channelId: string) => Promise<Error | null | { projectDirectory: string; defaultAgent: string | null }>
type FooterModelLimit = (input: { directory: string; model: ModelRef; signal: AbortSignal }) => Promise<Error | number | null>

async function footerText({ effect, footerDefaults, footerModelLimit }: { effect: Extract<Effect, { type: 'footer' }>; footerDefaults: FooterDefaults; footerModelLimit: FooterModelLimit }): Promise<string> {
  const { channelId, directory, model, contextTokens, contextLimit } = effect
  // An earlier catalog read may have failed or missed the model that ran this turn.
  const [branch, mainBranch, defaults, limit] = await Promise.all([
    gitBranch(directory),
    defaultBranch(directory),
    footerDefaults(channelId),
    contextTokens > 0 && contextLimit === null ? footerModelLimit({ directory, model, signal: AbortSignal.timeout(FOOTER_MODEL_TIMEOUT_MS) }) : contextLimit,
  ])
  if (defaults instanceof Error) logger.warn(`footer defaults of channel ${channelId} failed`, defaults)
  if (limit instanceof Error) logger.warn(`footer model limit for ${model.providerID}/${model.id} failed`, limit)
  const known = defaults instanceof Error ? null : defaults
  return formatFooter({
    ...effect,
    contextLimit: limit instanceof Error ? null : limit,
    projectDirectory: known?.projectDirectory ?? null,
    branch,
    defaultBranch: mainBranch,
    defaultAgent: known?.defaultAgent ?? null,
  })
}

// post() adds the notification flags to the payload's own flag.
type PostOptions = Omit<MessageCreateOptions, 'flags'> & { flags?: MessageFlags.IsComponentsV2 }

type ThreadWorker = {
  queue: Effect[]
  running: boolean
  typing: ReturnType<typeof setInterval> | null
  // Bumped by dispose(): effects taken before it are dropped.
  generation: number
  // Prompt key -> IDs of its posted messages, until edited or a final react. The only
  // Discord facts kept in memory (spec 6.3 #4).
  prompts: Map<string, readonly string[]>
  // Live answer key -> its posted messages, until its final state.
  lives: Map<string, readonly LiveMessage[]>
}

// `shown`: the payload it holds, to skip edits that change nothing.
type LiveMessage = { id: string; v2: boolean; shown: string }

// Discord can turn a message into Components V2 on edit, never back: plain text goes in a Text Display.
function livePayload({ payload, v2 }: { payload: DiscordPayload; v2: boolean }): DiscordPayload {
  if ('components' in payload || !v2) return payload
  return { flags: MessageFlags.IsComponentsV2, components: [{ type: ComponentType.TextDisplay, content: payload.content }] }
}

async function markdownMessages({ text, blankLineBefore }: { text: string; blankLineBefore: boolean }): Promise<DiscordPayload[]> {
  const segments = await renderModelMarkdown(text, { limit: DISCORD_TEXT_LIMIT - 1 })
  const [first, ...rest] = segments
  if (!blankLineBefore || first?.kind !== 'text') return segmentPayloads(segments)
  return segmentPayloads([{ kind: 'text', markdown: `\n${first.markdown}` }, ...rest])
}

// Discord takes at most 10 files and 25 MiB per message request; the margin
// leaves room for the multipart envelope. A file over the per-file limit
// (20 MiB unless boosted) is sent alone and Discord's error goes back.
// https://docs.discord.com/developers/resources/message#create-message
const MAX_FILES_PER_MESSAGE = 10
const MAX_UPLOAD_REQUEST_BYTES = 24 * 1024 * 1024

function uploadBatches(files: readonly UploadFile[]): UploadFile[][] {
  const batches: Array<{ files: UploadFile[]; bytes: number }> = []
  for (const file of files) {
    const last = batches.at(-1)
    // audio goes alone in a plain message, see isAudio
    const joinable = last && !isAudio(file.name) && !isAudio(last.files[0]!.name)
    if (joinable && last.files.length < MAX_FILES_PER_MESSAGE && last.bytes + file.size <= MAX_UPLOAD_REQUEST_BYTES) {
      last.files.push(file)
      last.bytes += file.size
    } else {
      batches.push({ files: [file], bytes: file.size })
    }
  }
  return batches.map((batch) => batch.files)
}

// Components V2 have no audio player: Media Gallery takes only images and
// videos, and a File component shows audio as a download card. Only a plain
// attachment gets Discord's inline player, so each audio file is sent alone
// in a message without IS_COMPONENTS_V2.
// https://docs.discord.com/developers/components/reference#media-gallery
const AUDIO_EXTENSIONS = new Set(['.mp3', '.wav', '.ogg', '.oga', '.opus', '.m4a', '.aac', '.flac'])

function isAudio(name: string): boolean {
  return AUDIO_EXTENSIONS.has(path.extname(name).toLowerCase())
}

// Media Gallery takes images and videos; everything else is a File component.
const GALLERY_EXTENSIONS = new Set(['.png', '.jpg', '.jpeg', '.gif', '.webp', '.mp4', '.webm', '.mov'])

// Plain `files` let the Discord client group images into a mosaic apart from
// other files. Components V2 place each file explicitly, so the thread shows
// them in argument order. With several files each gallery or file gets a
// numbered label, so the user and the agent can point at "file 3".
// Discord's viewer swipes only inside one Media Gallery, so consecutive images
// and videos share one gallery. A batch has at most 10 files, the gallery limit.
// https://docs.discord.com/developers/components/reference#media-gallery
function uploadMessage({ files, first, numbered }: { files: readonly UploadFile[]; first: number; numbered: boolean }) {
  const used = new Set<string>()
  const entries = files.map((file, index) => {
    const number = first + index
    // attachment:// needs a unique name Discord keeps as is.
    const safe = file.name.replace(/[^\w.-]/g, '_') || 'file'
    const name = used.has(safe) ? `${number}-${safe}` : safe
    used.add(name)
    return { file, number, name, gallery: GALLERY_EXTENSIONS.has(path.extname(name).toLowerCase()) }
  })
  const groups: Array<typeof entries> = []
  for (const entry of entries) {
    const last = groups.at(-1)
    if (entry.gallery && last?.[0]!.gallery) last.push(entry)
    else groups.push([entry])
  }
  const components = groups.flatMap((group): APIMessageTopLevelComponent[] => {
    const media = group.map((entry) => ({ url: `attachment://${entry.name}` }))
    const body: APIMessageTopLevelComponent = group[0]!.gallery
      ? { type: ComponentType.MediaGallery, items: media.map((item) => ({ media: item })) }
      : { type: ComponentType.File, file: media[0]! }
    if (!numbered) return [body]
    const label = group.map((entry) => `${entry.number}. \`${entry.file.name}\``).join(' · ')
    return [{ type: ComponentType.TextDisplay, content: `-# ${label}` }, body]
  })
  return { files: entries.map((entry) => ({ attachment: entry.file.path, name: entry.name })), components, flags: MessageFlags.IsComponentsV2 | SILENT_MESSAGE_FLAGS }
}

// Components V2 messages come back with an empty `attachments` list: Discord
// resolves each attachment:// URL inside the components instead, in upload order.
function mediaUrls(components: readonly APIMessageTopLevelComponent[]): string[] {
  return components.flatMap((component) => {
    if (component.type === ComponentType.MediaGallery) return component.items.map((item) => item.media.url)
    if (component.type === ComponentType.File) return [component.file.url]
    return []
  })
}

// Effects that will never run: an upload still waits for its answer.
function drop(effects: readonly Effect[]) {
  for (const effect of effects) {
    if (effect.type === 'attachments') effect.settle(new DiscordError({ operation: 'upload (the thread no longer shows a session)' }))
  }
}

export type MarkViewed = (input: { sessionId: string; idle: number }) => Promise<Error | void>
// A posted message of a btw answer: a Discord reply to it continues that btw session.
export type RecordBtwMessage = (input: { messageId: string; sessionId: string }) => Promise<Error | void>

export function createEffectsRunner({
  discord,
  markViewed,
  recordBtwMessage,
  footerDefaults,
  footerModelLimit,
}: {
  discord: Client
  markViewed: MarkViewed
  recordBtwMessage: RecordBtwMessage
  footerDefaults: FooterDefaults
  footerModelLimit: FooterModelLimit
}) {
  const workers = new Map<string, ThreadWorker>()
  // After stop(): no more sends or typing, even from effects already queued.
  const lifecycle = { closed: false }

  function worker(threadId: string): ThreadWorker {
    const existing = workers.get(threadId)
    if (existing) return existing
    const created: ThreadWorker = { queue: [], running: false, typing: null, generation: 0, prompts: new Map(), lives: new Map() }
    workers.set(threadId, created)
    return created
  }

  async function sendableChannel(threadId: string) {
    const channel = await discord.channels.fetch(threadId).catch((e: Error) => e)
    if (channel instanceof Error || !channel?.isSendable()) {
      logger.warn(`thread ${threadId} is not sendable`, ...(channel instanceof Error ? [channel] : []))
      return null
    }
    return channel
  }

  async function pulseTyping(threadId: string) {
    if (lifecycle.closed) return
    const channel = await sendableChannel(threadId)
    if (!channel || lifecycle.closed) return
    await channel.sendTyping().catch((e: Error) => logger.warn(`typing failed in ${threadId}`, e))
  }

  function stopTyping(threadId: string) {
    const thread = workers.get(threadId)
    if (!thread?.typing) return
    clearInterval(thread.typing)
    thread.typing = null
  }

  // `mentions: false` for user text (prompt echoes): it must never ping.
  async function post({ threadId, options, notify, mentions = true }: { threadId: string; options: PostOptions; notify: boolean; mentions?: boolean }) {
    if (lifecycle.closed) return null
    const channel = await sendableChannel(threadId)
    if (!channel || lifecycle.closed) return null
    const flags = (options.flags ?? 0) | embedFlags(options.content) | (notify ? 0 : MessageFlags.SuppressNotifications)
    // Replies never ping their author: the footer is what notifies.
    const sent = await channel.send({ ...options, flags, allowedMentions: { parse: mentions ? ['users'] : [], repliedUser: false } }).catch((e: Error) => e)
    if (!(sent instanceof Error)) return sent.id
    logger.error(`send failed in ${threadId}`, sent)
    return null
  }

  // Unlike post(), the error goes back to the agent that uploaded.
  async function postFiles(threadId: string, files: readonly UploadFile[]): Promise<Error | string[]> {
    let first = 1
    const urls: string[] = []
    for (const batch of uploadBatches(files)) {
      if (lifecycle.closed) return new DiscordError({ operation: 'upload (bot stopped)' })
      const channel = await sendableChannel(threadId)
      if (!channel) return new DiscordError({ operation: `upload to thread ${threadId}` })
      const audio = batch.length === 1 && isAudio(batch[0]!.name) ? batch[0]! : null
      const message = audio
        ? {
            ...(files.length > 1 && { content: `-# ${first}. \`${audio.name}\`` }),
            files: [{ attachment: audio.path, name: audio.name.replace(/[^\w.-]/g, '_') || 'audio' }],
            flags: SILENT_MESSAGE_FLAGS,
          }
        : uploadMessage({ files: batch, first, numbered: files.length > 1 })
      const sent = await channel
        .send({ ...message, allowedMentions: { parse: [] } })
        .catch((cause: Error) => new DiscordError({ operation: `upload of ${batch.map((file) => file.name).join(', ')} (${cause.message})`, cause }))
      if (sent instanceof Error) return sent
      if (audio) urls.push(...sent.attachments.map((attachment) => attachment.url))
      else urls.push(...mediaUrls(sent.components.map((component) => component.toJSON())))
      first += batch.length
    }
    return urls
  }

  async function edit({ channel, messageId, message }: { channel: SendableChannels; messageId: string; message: UiMessage }) {
    const edited = await channel.messages
      .edit(messageId, { content: message.content, components: [...message.components], flags: DISCORD_MEDIA_URL.test(message.content) ? [] : MessageFlags.SuppressEmbeds })
      .catch((e: Error) => e)
    if (edited instanceof Error) logger.warn(`edit of ${messageId} failed`, edited)
  }

  // false when Discord refused it: the message keeps its old content, so a later state retries.
  async function editLive({ channel, messageId, payload }: { channel: SendableChannels; messageId: string; payload: DiscordPayload }): Promise<boolean> {
    // Discord parses mentions again on edit: keep the same rules as post().
    const allowedMentions = { parse: ['users' as const], repliedUser: false }
    const options: MessageEditOptions =
      'components' in payload
        ? { content: null, components: payload.components, flags: MessageFlags.IsComponentsV2, allowedMentions }
        : { content: payload.content, components: [], flags: embedFlags(payload.content) || [], allowedMentions }
    const edited = await channel.messages.edit(messageId, options).catch((e: Error) => e)
    if (!(edited instanceof Error)) return true
    logger.warn(`edit of live message ${messageId} failed`, edited)
    return false
  }

  async function runLive(threadId: string, effect: Extract<Effect, { type: 'live' }>) {
    const thread = worker(threadId)
    // dispose() during a long answer stops it between messages.
    const generation = thread.generation
    const live = () => thread.generation === generation && !lifecycle.closed
    const messages = thread.lives.get(effect.key) ?? []
    const payloads = await markdownMessages({ text: effect.text, blankLineBefore: false })
    const channel = await sendableChannel(threadId)
    if (!channel || !live()) return
    const next: LiveMessage[] = []
    let posted = false
    for (const [index, rendered] of payloads.entries()) {
      if (!live()) return
      const existing = messages[index]
      if (existing) {
        const payload = livePayload({ payload: rendered, v2: existing.v2 })
        const shown = JSON.stringify(payload)
        const edited = shown === existing.shown || (await editLive({ channel, messageId: existing.id, payload }))
        next.push(edited ? { id: existing.id, v2: 'components' in payload, shown } : existing)
        continue
      }
      // Every message of the answer replies to its prompt. Silent: edits never notify, so neither do these.
      const reply = effect.replyTo ? { reply: { messageReference: effect.replyTo, failIfNotExists: false } } : {}
      const id = await post({ threadId, options: { ...rendered, ...reply }, notify: false })
      if (!id) continue
      posted = true
      next.push({ id, v2: 'components' in rendered, shown: JSON.stringify(rendered) })
      // Awaited: a reply the user sends right after the message must find the binding.
      const recorded = await recordBtwMessage({ messageId: id, sessionId: effect.btw })
      if (recorded instanceof Error) logger.warn(`btw message ${id} of ${effect.btw} not recorded`, recorded)
    }
    if (!live()) return
    // The text got shorter (rare): its leftover messages go.
    for (const extra of messages.slice(payloads.length)) {
      const deleted = await channel.messages.delete(extra.id).catch((e: Error) => e)
      if (deleted instanceof Error) logger.warn(`delete of live message ${extra.id} failed`, deleted)
    }
    if (effect.final) thread.lives.delete(effect.key)
    else thread.lives.set(effect.key, next)
    if (posted) await refreshTyping(threadId)
  }

  // Unicode emoji only. A message deleted meanwhile (Unknown Message) is only logged.
  async function react(threadId: string, effect: Extract<Effect, { type: 'react' }>) {
    const thread = worker(threadId)
    const messageId = effect.messageId ?? thread.prompts.get(effect.key)?.[0]
    if (effect.final) thread.prompts.delete(effect.key)
    if (lifecycle.closed) return
    if (messageId) {
      const route = (emoji: string) => Routes.channelMessageOwnReaction(threadId, messageId, encodeURIComponent(emoji))
      for (const emoji of effect.remove) {
        const removed = await discord.rest.delete(route(emoji)).catch((e: Error) => e)
        if (removed instanceof Error) logger.warn(`removing ${emoji} from ${messageId} failed`, removed)
      }
      const added = effect.add ? await discord.rest.put(route(effect.add)).catch((e: Error) => e) : null
      if (added instanceof Error) logger.warn(`reacting ${effect.add} on ${messageId} failed`, added)
    }
    if (effect.reply === undefined) return
    // A key from before a restart: the reply still marks the moment, without a reference.
    await post({ threadId, options: { content: effect.reply, ...(messageId && { reply: { messageReference: messageId, failIfNotExists: false } }) }, notify: false })
    await refreshTyping(threadId)
  }

  // A bot message ends the typing indicator in the Discord UI.
  async function refreshTyping(threadId: string) {
    if (worker(threadId).typing) await pulseTyping(threadId)
  }

  // Every effect but bot lines, which drain() merges and posts itself.
  async function runOne(threadId: string, effect: Exclude<Effect, { type: 'send' | 'footer' }>) {
    const thread = worker(threadId)
    if (effect.type === 'attachments') {
      effect.settle(await postFiles(threadId, effect.files))
      return
    }
    if (effect.type === 'live') return runLive(threadId, effect)
    if (effect.type === 'viewed') {
      // Not awaited: a slow OpenCode call must not hold back Discord output.
      void markViewed(effect).then((error) => {
        if (error) logger.warn(`marking ${effect.sessionId} as viewed failed`, error)
      })
      return
    }
    if (effect.type === 'typing') {
      if (!effect.on) {
        stopTyping(threadId)
        return
      }
      if (thread.typing || lifecycle.closed) return
      thread.typing = setInterval(() => void pulseTyping(threadId), TYPING_REFRESH_MS)
      await pulseTyping(threadId)
      return
    }
    if (effect.type === 'edit') {
      const ids = thread.prompts.get(effect.key) ?? []
      thread.prompts.delete(effect.key)
      const channel = ids.length > 0 ? await sendableChannel(threadId) : null
      if (lifecycle.closed) return
      for (const [index, messageId] of ids.entries()) {
        const message = effect.messages[index] ?? effect.messages[effect.messages.length - 1]
        if (channel && message) await edit({ channel, messageId, message })
      }
      return
    }
    if (effect.type === 'react') return react(threadId, effect)
    if (effect.type === 'show') {
      const ids: string[] = []
      for (const [index, message] of effect.messages.entries()) {
        const replyTo = index === 0 ? effect.replyTo : null
        const id = await post({
          threadId,
          options: {
            content: message.content,
            components: [...message.components],
            ...(replyTo && { reply: { messageReference: replyTo, failIfNotExists: false } }),
          },
          notify: effect.notify,
          mentions: !effect.echo,
        })
        if (id) ids.push(id)
      }
      thread.prompts.set(effect.key, ids)
      await refreshTyping(threadId)
      return
    }
    for (const [index, payload] of (await markdownMessages(effect)).entries()) {
      const replyTo = index === 0 ? effect.replyTo : null
      await post({ threadId, options: { ...payload, ...(replyTo && { reply: { messageReference: replyTo, failIfNotExists: false } }) }, notify: false })
    }
    await refreshTyping(threadId)
  }

  // Runs the effects queued so far in order. Adjacent bot lines (sends and
  // footers) become one message while the joined text fits.
  async function runBatch(threadId: string, batch: readonly Effect[]) {
    const thread = worker(threadId)
    const generation = thread.generation
    const live = () => thread.generation === generation
    // A merged message notifies when any of its lines does. Echoes and
    // bot lines never merge, so an echo never pings and a bot line can.
    // Lines with Discord media only merge with each other: their message
    // shows embeds, so other links merged in would unfurl too.
    let lines: { text: string; notify: boolean; mentions: boolean; media: boolean } | null = null
    const flush = async () => {
      const pending = lines
      lines = null
      if (pending === null || !live()) return
      await post({ threadId, options: { content: pending.text }, notify: pending.notify, mentions: pending.mentions })
      await refreshTyping(threadId)
    }
    for (const [index, effect] of batch.entries()) {
      if (!live()) return drop(batch.slice(index))
      // A later state of the same live answer is queued: only that one is shown.
      if (effect.type === 'live' && batch.slice(index + 1).some((later) => later.type === 'live' && later.key === effect.key)) continue
      if (effect.type !== 'send' && effect.type !== 'footer') {
        await flush()
        if (!live()) return drop(batch.slice(index))
        await runOne(threadId, effect)
        continue
      }
      const text = effect.type === 'send' ? effect.text : await footerText({ effect, footerDefaults, footerModelLimit })
      const notify = effect.notify === true
      const echo = effect.type === 'send' && effect.echo === true
      const mentions = !echo
      // A line over the limit (a long prompt echo) is split like model markdown.
      if (text.length > DISCORD_TEXT_LIMIT) {
        await flush()
        for (const payload of echo ? echoPayloads(text) : markdownPayloads(text)) {
          if (!live()) return drop(batch.slice(index + 1))
          await post({ threadId, options: payload, notify, mentions })
        }
        await refreshTyping(threadId)
        continue
      }
      const media = DISCORD_MEDIA_URL.test(text)
      const joined: string | null = lines === null ? null : `${lines.text}\n${text}`
      if (lines !== null && joined !== null && lines.mentions === mentions && lines.media === media && joined.length <= DISCORD_TEXT_LIMIT) {
        lines = { text: joined, notify: lines.notify || notify, mentions, media }
        continue
      }
      await flush()
      lines = { text, notify, mentions, media }
    }
    await flush()
  }

  async function drain(threadId: string) {
    const thread = worker(threadId)
    if (thread.running) return
    thread.running = true
    while (thread.queue.length > 0) await runBatch(threadId, thread.queue.splice(0))
    thread.running = false
  }

  return {
    run(threadId: string, effects: Effect[]): void {
      if (effects.length === 0) return
      if (lifecycle.closed) return drop(effects)
      worker(threadId).queue.push(...effects)
      void drain(threadId)
    },
    // The thread no longer shows a session: drop what is pending and stop typing.
    dispose(threadId: string): void {
      const thread = workers.get(threadId)
      if (!thread) return
      drop(thread.queue.splice(0))
      thread.generation++
      thread.prompts.clear()
      thread.lives.clear()
      stopTyping(threadId)
    },
    stop(): void {
      lifecycle.closed = true
      for (const [threadId, thread] of workers) {
        drop(thread.queue.splice(0))
        stopTyping(threadId)
      }
    },
  }
}

export type EffectsRunner = ReturnType<typeof createEffectsRunner>
