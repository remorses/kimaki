// Discord ingress (spec 4): gates every messageCreate, parses it into a Route
// and calls actions. Gates, in order: webhooks and our own messages (except
// remote send envelopes), system messages (a thread rename only sets the
// session title), channel ownership (only channels mapped in this
// machine's SQLite), permission (other bots need the Kimaki role).
// Messages of one channel are handled in arrival order, after OpenCode is ready.
//
// Messages sent while the bot was offline are not fetched here: gateway-proxy
// buffers MESSAGE_* and THREAD_* events for a disconnected client (200 max)
// and replays them after the next READY, and discord.js RESUME replays short
// drops. Both arrive as normal messageCreate events. The listener is
// registered before login so the replayed events are not missed.
//
// Attachments become prompt files; voice messages are transcribed into the
// same Route as text. Deleting a queued message removes it from the queue and
// editing it replaces the queued text. Any other edit of a prompt never changes
// what the agent got and gets a 🔒 reaction.
// A Discord reply to a message of a btw (its question, answers, follow-ups)
// continues that btw session instead of the root (btw_messages in SQLite).
//
// A voice message gets one subtext status reply while transcription rounds fail
// ("retrying in 4s"). It is deleted on success, or becomes the error with a Retry
// button (custom id voice_retry:<messageId>) that handles the voice message again.
// A voice message sent while the bot was offline gets no reply: replying
// `retranscribe` to it (or any voice message) handles it again the same way.

import fs from 'node:fs'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import {
  ChannelType,
  Events,
  GuildMember,
  MessageFlags,
  MessageType,
  PermissionFlagsBits,
  type Attachment,
  type ButtonInteraction,
  type Guild,
  type Message,
} from 'discord.js'
import * as errore from 'errore'

import { isCoordinatorChannel, oc, projectOf, workingDirectory, type Bot, type PromptFile } from './bot.ts'
import { asSubtext, button, buttonRow, formatError, NOTIFY_MESSAGE_FLAGS, SILENT_MESSAGE_FLAGS } from './format-parts.ts'
import type { InteractionRoutes } from './interaction-context.ts'
import { createLogger } from './logger.ts'
import { parseInput, sendInput } from './lock-routes.ts'
import { cancelQueuedPrompt, dispatch, requeueEdited, send } from './prompt.ts'
import { REMOTE_PROMPT_FILE, REMOTE_RESULT_PREFIX, REMOTE_SEND_PREFIX } from './remote-send.ts'
import { echoPayloads, formatEcho, queuedItemFor } from './queue.ts'
import { parseTextMessage, type Route } from './routes.ts'
import { btwOfReply, primaryAgents, startCoordinator, startSession } from './sessions.ts'
import { isVoiceAttachment, parseVoiceMessage, transcribe, voiceMediaType, type AttachmentLike } from './voice.ts'

const logger = createLogger('INGRESS')
// Later messages of the channel wait for downloads (createIngress).
const DOWNLOAD_TIMEOUT_MS = 60_000
const VOICE_RETRY_PREFIX = 'voice_retry:'
// On an edit that cannot apply: the agent keeps the text as it was sent.
const EDIT_NOT_APPLIED = '🔒'

// Owner, Administrator, Manage Server, or a role named "Kimaki"; with
// --allow-all-users every member. A role named "no-kimaki" always denies.
// Missing member data fails closed.
export async function canUseKimaki(
  bot: Pick<Bot, 'allowAllUsers'>,
  { guild, userId }: { guild: Guild; userId: string },
): Promise<boolean> {
  const member = await guild.members.fetch({ user: userId, force: true }).catch((error: Error) => error)
  if (member instanceof Error) {
    // Still denied, but say why: a REST failure must not look like a missing role.
    logger.warn(`cannot check Kimaki permission of ${userId}`, member)
    return false
  }
  if (!(member instanceof GuildMember)) return false
  return memberCanUseKimaki(bot, member)
}

// MESSAGE_CREATE carries the author's current roles: no REST fetch on the hot path.
// Discord omits the member only for webhook and ephemeral messages, which never get here.
function authorCanUseKimaki(bot: Bot, message: Message<true>): Promise<boolean> {
  if (message.member instanceof GuildMember) return Promise.resolve(memberCanUseKimaki(bot, message.member))
  return canUseKimaki(bot, { guild: message.guild, userId: message.author.id })
}

function memberCanUseKimaki(bot: Pick<Bot, 'allowAllUsers'>, member: GuildMember): boolean {
  const roleNames = member.roles.cache.map((role) => role.name.toLowerCase())
  if (roleNames.includes('no-kimaki')) return false
  // Other bots are opt-in: only the Kimaki role lets them in, never admin rights or --allow-all-users.
  if (member.user.bot) return roleNames.includes('kimaki')
  if (bot.allowAllUsers) return true
  if (member.guild.ownerId === member.id) return true
  if (member.permissions.has(PermissionFlagsBits.Administrator)) return true
  if (member.permissions.has(PermissionFlagsBits.ManageGuild)) return true
  return roleNames.includes('kimaki')
}

// Attachments are saved under <dataDir>/attachments/<messageId>/ and sent as
// file:// URIs; OpenCode reads them into the prompt (images are resized there).
async function saveAttachments({
  dataDir,
  messageId,
  attachments,
}: {
  dataDir: string
  messageId: string
  attachments: readonly Attachment[]
}): Promise<AttachmentError | PromptFile[]> {
  if (attachments.length === 0) return []
  const directory = path.join(dataDir, 'attachments', messageId)
  const created = await fs.promises
    .mkdir(directory, { recursive: true })
    .catch((e) => new AttachmentError({ file: directory, cause: e }))
  if (created instanceof Error) return created
  const saved: PromptFile[] = []
  for (const [index, attachment] of attachments.entries()) {
    const bytes = await download(attachment.url)
    if (bytes instanceof Error) return bytes
    // Index prefix: two attachments may share a name.
    const file = path.join(directory, `${index}-${path.basename(attachment.name) || 'attachment'}`)
    const written = await fs.promises
      .writeFile(file, bytes)
      .catch((e) => new AttachmentError({ file: attachment.name, cause: e }))
    if (written instanceof Error) return written
    saved.push({ uri: pathToFileURL(file).href, name: attachment.name })
  }
  return saved
}

class AttachmentError extends errore.createTaggedError({
  name: 'AttachmentError',
  message: 'Could not download attachment $file',
}) {}

async function remotePromptText(url: string) {
  const response = await fetch(url, { signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS) }).catch((cause) => new AttachmentError({ file: REMOTE_PROMPT_FILE, cause }))
  if (response instanceof Error) return response
  if (!response.ok) return new AttachmentError({ file: REMOTE_PROMPT_FILE, cause: new Error(`HTTP ${response.status}`) })
  return response.text().catch((cause) => new AttachmentError({ file: REMOTE_PROMPT_FILE, cause }))
}

async function download(url: string): Promise<AttachmentError | Buffer> {
  const response = await fetch(url, { signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS) }).catch((e) => new AttachmentError({ file: url, cause: e }))
  if (response instanceof Error) return response
  if (!response.ok) return new AttachmentError({ file: `${url} (HTTP ${response.status})` })
  const body = await response.arrayBuffer().catch((e) => new AttachmentError({ file: url, cause: e }))
  if (body instanceof Error) return body
  return Buffer.from(body)
}

function attachmentLike(attachment: Attachment): AttachmentLike {
  return {
    contentType: attachment.contentType,
    name: attachment.name,
    duration: attachment.duration,
    waveform: attachment.waveform,
    width: attachment.width,
    height: attachment.height,
  }
}

// Voice: transcribe first. The transcription picks the route (spec 9.4).
async function voiceRoute(
  bot: Bot,
  { message, attachment, directory, inSession, onRetry }: { message: Message; attachment: Attachment; directory: string; inSession: boolean; onRetry: (text: string) => void },
): Promise<Error | Route> {
  const audio = await download(attachment.url)
  if (audio instanceof Error) return audio
  const agents = await primaryAgents(bot, directory)
  if (agents instanceof Error) return agents
  const result = await transcribe({
    db: bot.db,
    token: bot.token,
    opencodeDbFile: bot.opencodeDbFile,
    baseUrls: bot.transcriptionBaseUrls,
    audio,
    mediaType: voiceMediaType(attachment),
    directory,
    // The ID is what switchAgent and session.create take.
    agents: agents.map((agent) => ({ name: agent.id, description: agent.description ?? '' })),
    inSession,
    onRetry: ({ delayMs, attempt }) => onRetry(`transcription failed, retrying in ${delayMs / 1000}s (attempt ${attempt})`),
  })
  if (result instanceof Error) return result
  logger.log(`voice message ${message.id} -> ${result.route}${result.agent ? ` (${result.agent})` : ''}`)
  return parseVoiceMessage(result)
}

// The one status reply under a voice message. `initial` is the error message whose Retry was clicked.
// Steps run in order, so a slow edit never lands after the delete.
function voiceStatus(message: Message, initial: Message | null) {
  let current = Promise.resolve(initial)
  const step = (next: (status: Message | null) => Promise<Message | null>) => {
    current = current.then((status) =>
      next(status).catch((error: Error) => {
        logger.warn(`voice status of ${message.id}`, error)
        return status
      }),
    )
    return current
  }
  // Only the error has the Retry button and notifies.
  const put = ({ content, failed }: { content: string; failed: boolean }) => {
    const components = failed ? [buttonRow([button({ customId: `${VOICE_RETRY_PREFIX}${message.id}`, label: 'Retry' })])] : []
    const flags = failed ? NOTIFY_MESSAGE_FLAGS : SILENT_MESSAGE_FLAGS
    return step((status) => (status ? status.edit({ content, components }) : message.reply({ content, components, flags, allowedMentions: { parse: [] } })))
  }
  return {
    retrying: (text: string) => put({ content: asSubtext(text), failed: false }),
    failed: (error: Error) => {
      logger.error(`voice message ${message.id} failed`, error)
      return put({ content: formatError(error.message), failed: true })
    },
    clear: () =>
      step(async (status) => {
        await status?.delete()
        return null
      }),
  }
}

// The error reply stays where it is: it shows the retry status, then goes away or shows the new error.
async function clickVoiceRetry(bot: Bot, interaction: ButtonInteraction) {
  const messageId = interaction.customId.slice(VOICE_RETRY_PREFIX.length)
  const voice = interaction.channel ? await interaction.channel.messages.fetch(messageId).catch(() => null) : null
  if (!voice) {
    await interaction.reply({ content: 'The voice message no longer exists', flags: MessageFlags.Ephemeral })
    return
  }
  await interaction.update({ content: asSubtext('transcribing again'), components: [] })
  bot.features.ingress.retry(bot, { message: voice, status: interaction.message })
}

export const voiceRetryRoutes: InteractionRoutes = { buttons: { [VOICE_RETRY_PREFIX]: clickVoiceRetry } }

// The voice message a `retranscribe` reply points at, else null (issue #263).
async function retranscribeTarget(message: Message): Promise<Message | null> {
  if (!message.reference?.messageId || message.attachments.size > 0 || message.content.trim().toLowerCase() !== 'retranscribe') return null
  const replied = await message.fetchReference().catch(() => null)
  return replied?.attachments.some((attachment) => isVoiceAttachment(attachmentLike(attachment))) ? replied : null
}

// A remote send envelope another machine's `kimaki send` posted in a channel this bot owns.
async function handleRemoteEnvelope(bot: Bot, { message, channelId, threadId }: { message: Message; channelId: string; threadId: string | null }) {
  const footer = message.embeds[0]?.footer?.text
  if (!footer?.startsWith(REMOTE_SEND_PREFIX)) return
  const decoded = errore.try(
    () => ({ value: JSON.parse(footer.slice(REMOTE_SEND_PREFIX.length)) as unknown }),
    (cause) => new AttachmentError({ file: 'remote envelope', cause }),
  )
  if (decoded instanceof Error) return
  const value = decoded.value
  if (!value || typeof value !== 'object') return
  if (!('requestId' in value) || typeof value.requestId !== 'string' || !/^[0-9a-f]{16}$/.test(value.requestId)) return
  if (!('options' in value) || !value.options || typeof value.options !== 'object' || Array.isArray(value.options)) return
  const promptInFile = 'promptFile' in value && value.promptFile === REMOTE_PROMPT_FILE
  const first = message.attachments.first()
  const promptAttachment = promptInFile && first?.name === REMOTE_PROMPT_FILE ? first : undefined
  // Never fall back to the truncated preview in the message content.
  const prompt = !promptInFile
    ? message.content
    : promptAttachment
      ? await remotePromptText(promptAttachment.url)
      : new AttachmentError({ file: REMOTE_PROMPT_FILE, cause: new Error('missing from the remote envelope') })
  const target = threadId ? { threadId } : { channelId }
  const input = prompt instanceof Error ? prompt : parseInput(sendInput, { ...value.options, ...target, prompt })
  const attachments = [...message.attachments.values()].filter((attachment) => attachment !== promptAttachment)
  const files = await saveAttachments({ dataDir: bot.dataDir, messageId: message.id, attachments })
  const result = input instanceof Error ? input : files instanceof Error ? files : await send(bot, { ...input, files }, { localOnly: true, shownIn: message.id })
  const answer = JSON.stringify(result instanceof Error ? { error: result.message } : result)
  await message
    .reply({
      content: result instanceof Error ? formatError(result.message) : asSubtext(`Delivered to <#${result.threadId}>`),
      embeds: [{ footer: { text: `${REMOTE_RESULT_PREFIX}${value.requestId}:${answer}` } }],
      allowedMentions: { parse: [] },
      // The data is in the embed: SuppressEmbeds would hide it.
      flags: MessageFlags.SuppressNotifications,
    })
    .catch((error: Error) => logger.warn(`remote acknowledgment`, error))
}

// `statusMessage`: set when a Retry click handles a voice message again.
async function handleMessage(bot: Bot, { message, statusMessage = null }: { message: Message; statusMessage?: Message | null }) {
  const channel = message.channel
  const thread = channel.isThread() ? channel : null
  const channelId = thread ? thread.parentId : channel.id
  if (!channelId || !message.inGuild()) return

  const project = await projectOf(bot, channelId)
  if (project instanceof Error) return logger.warn(project)
  if (!project) return
  if (project.channel_type === 'voice') {
    // The text chat of the voice channel talks to the running call.
    if (message.author.bot || thread || !(await authorCanUseKimaki(bot, message))) return
    bot.features.voiceCalls.text(bot, {
      guildId: message.guild.id,
      channelId,
      author: { id: message.author.id, username: message.author.username },
      content: message.content,
    })
    return
  }
  if (message.author.id === bot.discord.user?.id) {
    return handleRemoteEnvelope(bot, { message, channelId, threadId: thread?.id ?? null })
  }
  if (!(await authorCanUseKimaki(bot, message))) {
    logger.log(`ignoring ${message.author.username}: no Kimaki permission`)
    return
  }
  const replied = await retranscribeTarget(message)
  if (replied) return handleMessage(bot, { message: replied })
  // A coordinator channel has its root session under the channel ID.
  const coordinator = !thread && isCoordinatorChannel(bot, channelId)
  const sessionId = bot.store.getState().roots[thread?.id ?? (coordinator ? channelId : '')]
  if (thread && !sessionId) return
  const author = { id: message.author.id, username: message.author.username }
  const reportError = async (error: Error) => {
    logger.error(`message ${message.id} failed`, error)
    await message.reply({ content: formatError(error.message), flags: NOTIFY_MESSAGE_FLAGS }).catch(() => undefined)
  }

  const attachments = [...message.attachments.values()]
  const voice = attachments.find((attachment) => isVoiceAttachment(attachmentLike(attachment)))
  const status = voice ? voiceStatus(message, statusMessage) : null
  // Until the voice message has a route, every failure can be retried.
  const routeError = async (error: Error) => {
    if (status) await status.failed(error)
    else await reportError(error)
  }
  const files = await saveAttachments({
    dataDir: bot.dataDir,
    messageId: message.id,
    attachments: attachments.filter((attachment) => attachment !== voice),
  })
  if (files instanceof Error) return routeError(files)
  const directory = sessionId && voice ? await workingDirectory(bot, { sessionId, projectDirectory: project.directory }) : project.directory
  if (directory instanceof Error) return routeError(directory)
  const route = voice && status
    ? await voiceRoute(bot, { message, attachment: voice, directory, inSession: Boolean(sessionId), onRetry: (text) => void status.retrying(text) })
    : (parseTextMessage({ content: message.content }) ?? (files.length > 0 ? { kind: 'steer' as const, text: '' } : null))
  if (route instanceof Error) return routeError(route)
  await status?.clear()
  if (!route) return
  // dispatch, startSession and startCoordinator log the prompt (logPrompt).
  // The transcription is not visible anywhere else.
  if (voice && (thread || coordinator) && route.kind !== 'shell' && route.kind !== 'command' && route.kind !== 'skill') {
    // A long transcript continues in more messages after the reply.
    for (const [index, payload] of echoPayloads(formatEcho({ username: author.username, text: route.text })).entries()) {
      const options = { ...payload, allowedMentions: { parse: [] }, flags: ('flags' in payload ? payload.flags : 0) | SILENT_MESSAGE_FLAGS }
      if (index === 0) await message.reply(options)
      else if (channel.isSendable()) await channel.send(options)
    }
  }

  // A Discord reply to a btw question or answer continues that btw session.
  const conversationId = thread?.id ?? (coordinator ? channelId : null)
  const btw = conversationId && sessionId && message.reference?.messageId
    ? await btwOfReply(bot, { messageId: message.reference.messageId, conversationId })
    : null
  if (btw instanceof Error) return reportError(btw)
  const startedNote = (result: { threadId: string }) =>
    route.kind === 'fork' ? `Session forked! Continue in <#${result.threadId}>` : `Started a new session in <#${result.threadId}>`

  // Coordinator: the channel is the conversation of one long session.
  if (coordinator && channel.type === ChannelType.GuildText) {
    // A spoken agent is for a new thread: the coordinator keeps its own agent and model.
    const result = route.kind === 'new-session' || (route.kind === 'steer' && route.agent && !btw)
      ? await startSession(bot, { channelId, directory: project.directory, route: { kind: 'steer', text: route.text, ...(route.agent && { agent: route.agent }) }, author, messageId: message.id, startMessageId: null, files })
      : bot.store.getState().roots[channel.id]
        ? await dispatch(bot, { conversation: channel, route, author, messageId: message.id, files, btw: btw ?? undefined })
        : await startCoordinator(bot, {
            channel,
            // Queue, btw and fork need a session to wait for or fork from: the first input is a plain prompt.
            route: route.kind === 'shell' || route.kind === 'command' || route.kind === 'skill' || route.kind === 'steer' ? route : { kind: 'steer', text: route.text },
            author,
            messageId: message.id,
            files,
          })
    if (result instanceof Error) return reportError(result)
    if (!result || result.threadId === channel.id) return
    await message.reply({ content: asSubtext(startedNote(result)), allowedMentions: { repliedUser: false }, flags: SILENT_MESSAGE_FLAGS }).catch(() => undefined)
    return
  }

  if (!thread) {
    // A channel message starts a session. Queue, btw and fork need one to wait
    // for or fork from: here they are plain prompts.
    const first = route.kind === 'shell' || route.kind === 'command' || route.kind === 'skill' ? route : { ...route, kind: 'steer' as const }
    const started = await startSession(bot, {
      channelId,
      directory: project.directory,
      route: first,
      author,
      messageId: message.id,
      showInput: Boolean(voice),
      files,
    })
    if (started instanceof Error) return reportError(started)
    return
  }

  const result = await dispatch(bot, { conversation: thread, route, author, messageId: message.id, files, btw: btw ?? undefined })
  if (result instanceof Error) return reportError(result)
  // A btw answers in this thread: no note.
  if (!result || result.threadId === thread.id) return
  await message.reply({ content: asSubtext(startedNote(result)), allowedMentions: { repliedUser: false }, flags: SILENT_MESSAGE_FLAGS }).catch(() => undefined)
}

// A rename in the Discord UI posts a CHANNEL_NAME_CHANGE message with the new
// name as content (issue #258): the session title follows it, nothing is prompted.
async function handleThreadRename(bot: Bot, message: Message) {
  if (!message.inGuild() || !message.channel.isThread()) return
  const sessionId = bot.store.getState().roots[message.channel.id]
  if (!sessionId || !(await authorCanUseKimaki(bot, message))) return
  const title = message.content
  const renamed = await oc(bot, 'session.update', (client) => client.session.update({ sessionID: sessionId, title }))
  if (renamed instanceof Error) return logger.warn(`title of ${sessionId} from thread rename`, renamed)
  logger.log(`session ${sessionId} renamed to "${title}" by ${message.author.username}`)
}

export type Ingress = ReturnType<typeof createIngress>

// Messages of one channel are handled in arrival order: a text sent while a voice
// message is transcribed waits for it (voice-attachments.e2e.test.ts). A Retry click joins the same chain.
export function createIngress() {
  const chains = new Map<string, Promise<void>>()

  function serialize({ bot, channelId, task }: { bot: Bot; channelId: string; task: () => Promise<void> }) {
    const previous = chains.get(channelId) ?? Promise.resolve()
    const next = previous.then(async () => {
      // gateway-proxy replays messages missed while offline right after READY,
      // often before the OpenCode connection and hydration are done.
      const ready = await bot.opencode.ready
      if (ready instanceof Error) return logger.warn(`ingress skipped, OpenCode not ready`, ready)
      await task().catch((error: Error) => logger.error(`ingress failed`, error))
    })
    chains.set(channelId, next)
    void next.then(() => {
      if (chains.get(channelId) === next) chains.delete(channelId)
    })
  }

  // A thread can be visible before its first prompt and binding are ready.
  function holdThread(bot: Bot, threadId: string) {
    const ready = Promise.withResolvers<void>()
    serialize({ bot, channelId: threadId, task: () => ready.promise })
    return { [Symbol.dispose]: () => ready.resolve() }
  }

  function register(bot: Bot) {
    bot.discord.on(Events.MessageCreate, (message) => {
      // Webhooks have no member to check. Own messages only matter as remote send envelopes.
      if (message.webhookId) return
      if (message.author.id === bot.discord.user?.id && !message.embeds[0]?.footer?.text.startsWith(REMOTE_SEND_PREFIX)) return
      if (message.type === MessageType.ChannelNameChange) return serialize({ bot, channelId: message.channelId, task: () => handleThreadRename(bot, message) })
      // Pins, joins, boosts and other system messages are never prompts.
      if (message.type !== MessageType.Default && message.type !== MessageType.Reply) return
      serialize({ bot, channelId: message.channelId, task: () => handleMessage(bot, { message }) })
    })
    // Deleting a queued Discord message removes it from the queue.
    bot.discord.on(Events.MessageDelete, (message) => {
      serialize({ bot, channelId: message.channelId, task: async () => {
        const item = queuedItemFor(bot, { threadId: message.channelId, messageId: message.id })
        if (!item) return
        const result = await cancelQueuedPrompt(bot, { threadId: message.channelId, inboxID: item.inboxID })
        if (result instanceof Error) logger.warn(`delete of queued ${message.id} failed`, result)
      } })
    })
    // Editing a queued message replaces its queued text, silently (spec 9.2.2). Any other
    // prompt or command keeps the text it was sent with, and EDIT_NOT_APPLIED on the message says so.
    bot.discord.on(Events.MessageUpdate, (old, message) => {
      if (message.author?.bot) return
      // Embed unfurls update a message too: only a new edit counts.
      if (!message.editedTimestamp || (!old.partial && old.editedTimestamp === message.editedTimestamp)) return
      serialize({ bot, channelId: message.channelId, task: async () => {
        const full = message.partial ? await message.fetch().catch(() => null) : message
        if (!full?.guild || (full.type !== MessageType.Default && full.type !== MessageType.Reply)) return
        // A session conversation, or the message a session thread started from.
        const { roots } = bot.store.getState()
        if (!roots[full.channelId] && !(full.thread && roots[full.thread.id])) return
        // Messages of users who cannot use Kimaki were never prompts.
        if (!(await canUseKimaki(bot, { guild: full.guild, userId: full.author.id }))) return
        if (await requeue(bot, full)) return
        const reacted = await full.react(EDIT_NOT_APPLIED).catch((e: Error) => e)
        if (reacted instanceof Error) logger.warn(`reacting to the edit of ${full.id} failed`, reacted)
      } })
    })
  }

  // true when the message was queued and the edit replaced it.
  async function requeue(bot: Bot, message: Message) {
    if (!queuedItemFor(bot, { threadId: message.channelId, messageId: message.id })) return false
    // The new item must carry the message's attachments again.
    const files = await saveAttachments({ dataDir: bot.dataDir, messageId: message.id, attachments: [...message.attachments.values()] })
    if (files instanceof Error) {
      logger.error(`edit of ${message.id}`, files)
      return false
    }
    // Read again: the item may have started while the files were saved.
    const item = queuedItemFor(bot, { threadId: message.channelId, messageId: message.id })
    if (!item) return false
    const result = await requeueEdited(bot, { message, inboxID: item.inboxID, files })
    if (result instanceof Error) logger.warn(`edit of queued ${message.id} failed`, result)
    return result === true
  }

  function retry(bot: Bot, { message, status }: { message: Message; status: Message }) {
    serialize({ bot, channelId: message.channelId, task: () => handleMessage(bot, { message, statusMessage: status }) })
  }

  return { register, retry, holdThread }
}
