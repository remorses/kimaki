// Combined HTTP (Spiceflow) + WebSocket (ws) server on a single port.
// The Spiceflow app handles REST API routes at /api/v10/*.
// The ws WebSocketServer handles Gateway connections at /gateway.
// All routes are defined inline since each is small.

import http from 'node:http'
import { Spiceflow } from 'spiceflow'
import {
  ApplicationFlags,
  ApplicationWebhookEventStatus,
  ApplicationCommandType,
  ChannelType,
  GatewayDispatchEvents,
  InteractionResponseType,
  MessageFlags,
  MessageType,
} from 'discord-api-types/v10'
import type {
  APIAttachment,
  APIUser,
  APIApplication,
  APIApplicationCommand,
  APIChannel,
  APIGuild,
  APIGuildMember,
  APIMessage,
  APIReaction,
  APIRole,
  APIThreadList,
  RESTGetAPIGatewayBotResult,
  RESTPutAPIApplicationCommandsJSONBody,
  RESTPutAPIApplicationCommandsResult,
  RESTPostAPIChatInputApplicationCommandsJSONBody,
  RESTPostAPIApplicationCommandsJSONBody,
  RESTPostAPIChannelMessageJSONBody,
  RESTPatchAPIChannelMessageJSONBody,
  RESTPatchAPIChannelJSONBody,
  RESTPatchAPIGuildChannelPositionsJSONBody,
  RESTPostAPIChannelThreadsJSONBody,
  RESTPostAPIChannelMessagesThreadsJSONBody,
  RESTPostAPIGuildChannelJSONBody,
  RESTPatchAPIGuildRoleJSONBody,
  RESTPostAPIGuildRoleJSONBody,
  APIInteractionResponseCallbackData,
  RESTPostAPIInteractionCallbackJSONBody,
} from 'discord-api-types/v10'
import { DiscordGateway } from './gateway.js'
import type { GatewayAuthorize, GatewayOfflineClients, GatewayState } from './gateway.js'
import type { DiscordVoiceServer } from './voice.js'
import type {
  ApplicationCommand as ApplicationCommandRow,
  InteractionResponse as InteractionRow,
  Message as MessageRow,
  PrismaClient,
} from './generated/client.js'
import {
  userToAPI,
  messageToAPI,
  channelToAPI,
  threadMemberToAPI,
  guildToAPI,
  roleToAPI,
  memberToAPI,
  type StoredInteractionMetadata,
} from './serializers.js'
import { generateSnowflake } from './snowflake.js'

function commandFromRow(row: ApplicationCommandRow): APIApplicationCommand {
  return {
    id: row.id,
    application_id: row.applicationId,
    guild_id: row.guildId ?? undefined,
    name: row.name,
    description: row.description,
    type: row.type as ApplicationCommandType,
    options: JSON.parse(row.options),
    default_member_permissions: row.defaultMemberPermissions ?? null,
    dm_permission: row.dmPermission,
    nsfw: row.nsfw,
    version: row.version,
  }
}

async function createGuildCommand(
  prisma: PrismaClient,
  { applicationId, guildId, body }: { applicationId: string; guildId: string; body: RESTPostAPIApplicationCommandsJSONBody },
): Promise<APIApplicationCommand> {
  const row = await prisma.applicationCommand.create({
    data: {
      id: generateSnowflake(),
      applicationId,
      guildId,
      name: body.name,
      description: 'description' in body ? (body.description ?? '') : '',
      type: body.type ?? ApplicationCommandType.ChatInput,
      options: JSON.stringify('options' in body ? (body.options ?? []) : []),
      defaultMemberPermissions: body.default_member_permissions ?? null,
      dmPermission: body.dm_permission ?? true,
      nsfw: body.nsfw ?? false,
      version: generateSnowflake(),
    },
  })
  return commandFromRow(row)
}

async function findGuildCommand(
  prisma: PrismaClient,
  { applicationId, guildId, commandId }: { applicationId: string; guildId: string; commandId: string },
): Promise<ApplicationCommandRow> {
  const row = await prisma.applicationCommand.findFirst({ where: { id: commandId, applicationId, guildId } })
  if (row) return row
  throw new Response(JSON.stringify({ code: 10063, message: 'Unknown application command', errors: {} }), {
    status: 404,
    headers: { 'Content-Type': 'application/json' },
  })
}

function getErrorMessage(error: unknown): string {
  if (error instanceof Error) {
    return error.message
  }
  return String(error)
}

function getErrorStack(error: unknown): string | undefined {
  if (error instanceof Error) {
    return error.stack
  }
  return undefined
}

// Generous fake rate limit headers so discord.js never self-throttles
const RATE_LIMIT_HEADERS: Record<string, string> = {
  'X-RateLimit-Limit': '50',
  'X-RateLimit-Remaining': '49',
  'X-RateLimit-Reset-After': '60.0',
  'X-RateLimit-Bucket': 'fake-bucket',
}

const THREAD_CHANNEL_TYPES: ChannelType[] = [
  ChannelType.PublicThread,
  ChannelType.PrivateThread,
  ChannelType.AnnouncementThread,
]

function isThreadChannelType(channelType: number): boolean {
  return THREAD_CHANNEL_TYPES.includes(channelType as ChannelType)
}

type GuildChannelCreateBody = RESTPostAPIGuildChannelJSONBody & {
  topic?: string
  position?: number
  rate_limit_per_user?: number
}

type MessageBody = RESTPostAPIChannelMessageJSONBody & { uploadedAttachments: APIAttachment[] }

async function readMessageBody(request: Request): Promise<MessageBody> {
  if (!request.headers.get('content-type')?.startsWith('multipart/form-data')) {
    const body = await request.json() as RESTPostAPIChannelMessageJSONBody
    return { ...body, uploadedAttachments: [] }
  }
  const form = await request.formData()
  const payload = form.get('payload_json')
  const body = typeof payload === 'string' ? JSON.parse(payload) as RESTPostAPIChannelMessageJSONBody : {}
  const uploadedAttachments: APIAttachment[] = []
  for (const [key, file] of form.entries()) {
    if (!/^files\[\d+\]$/.test(key) || typeof file === 'string') continue
    const uri = `data:${file.type || 'application/octet-stream'};base64,${Buffer.from(await file.arrayBuffer()).toString('base64')}`
    uploadedAttachments.push({ id: generateSnowflake(), filename: file.name, size: file.size, content_type: file.type, url: uri, proxy_url: uri })
  }
  // Like Discord, components get the uploaded URL in place of each attachment://<filename>.
  // Discord also returns `attachments: []` for Components V2 messages; the twin keeps them for text().
  const components = body.components && resolveAttachmentUrls(body.components, uploadedAttachments)
  return { ...body, ...(components && { components }), uploadedAttachments }
}

function resolveAttachmentUrls<T>(value: T, attachments: readonly APIAttachment[]): T {
  if (typeof value === 'string' && value.startsWith('attachment://')) {
    const attachment = attachments.find((candidate) => `attachment://${candidate.filename}` === value)
    return (attachment?.url ?? value) as T
  }
  if (Array.isArray(value)) return value.map((item) => resolveAttachmentUrls(item, attachments)) as T
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, resolveAttachmentUrls(item, attachments)])) as T
  return value
}

// Interaction tokens live 15 minutes, like Discord's.
export const INTERACTION_TOKEN_TTL_MS = 15 * 60_000

function discordError({ status, code, message }: { status: number; code: number; message: string }): Response {
  return Response.json({ code, message, errors: {} }, { status })
}

const unknownChannel = () => discordError({ status: 404, code: 10003, message: 'Unknown Channel' })
const unknownMessage = () => discordError({ status: 404, code: 10008, message: 'Unknown Message' })
const unknownInteraction = () => discordError({ status: 404, code: 10062, message: 'Unknown Interaction' })

// Message types a thread can start from. Others are system messages.
const THREAD_STARTER_TYPES = new Set<number>([
  MessageType.Default,
  MessageType.Reply,
  MessageType.ChatInputCommand,
  MessageType.ContextMenuCommand,
])

// Like Discord: the message a thread started from carries that thread and the
// HasThread flag. Threads started from a message have the message's ID.
export async function withThreads(prisma: PrismaClient, messages: APIMessage[]): Promise<APIMessage[]> {
  if (messages.length === 0) return messages
  const threads = await prisma.channel.findMany({ where: { starterMessageId: { in: messages.map((message) => message.id) } } })
  if (threads.length === 0) return messages
  const byStarter = new Map(threads.map((thread) => [thread.starterMessageId, thread]))
  return messages.map((message) => {
    const thread = byStarter.get(message.id)
    if (!thread) return message
    return { ...message, flags: (message.flags ?? 0) | MessageFlags.HasThread, thread: channelToAPI(thread) } as APIMessage
  })
}

// Like Discord: a message with reactions lists one entry per emoji, in the order
// each was first added, with the count and whether `viewerId` reacted.
export async function withReactions({ prisma, messages, viewerId }: { prisma: PrismaClient; messages: APIMessage[]; viewerId: string }): Promise<APIMessage[]> {
  if (messages.length === 0) return messages
  const reactions = await prisma.reaction.findMany({ where: { messageId: { in: messages.map((message) => message.id) } }, orderBy: { id: 'asc' } })
  if (reactions.length === 0) return messages
  return messages.map((message) => {
    const own = reactions.filter((reaction) => reaction.messageId === message.id)
    if (own.length === 0) return message
    const emojis = [...new Set(own.map((reaction) => reaction.emoji))]
    const entries = emojis.map((emoji): APIReaction => {
      const users = own.filter((reaction) => reaction.emoji === emoji).map((reaction) => reaction.userId)
      return { count: users.length, count_details: { burst: 0, normal: users.length }, me: users.includes(viewerId), me_burst: false, emoji: { id: null, name: emoji }, burst_colors: [] }
    })
    return { ...message, reactions: entries }
  })
}

// Messages as a REST read returns them to the bot: with their threads and reactions.
async function readMessages({ prisma, messages, botUserId }: { prisma: PrismaClient; messages: APIMessage[]; botUserId: string }): Promise<APIMessage[]> {
  return withReactions({ prisma, messages: await withThreads(prisma, messages), viewerId: botUserId })
}

// POST /channels/:id/messages/:id/threads, shared with simulated users.
export async function startThreadFromMessage({
  prisma,
  gateway,
  channel,
  messageId,
  userId,
  name,
  autoArchiveDuration = 1440,
  rateLimitPerUser = 0,
}: {
  prisma: PrismaClient
  gateway: DiscordGateway
  channel: { id: string; guildId: string | null }
  messageId: string
  userId: string
  name: string
  autoArchiveDuration?: number
  rateLimitPerUser?: number
}): Promise<APIChannel> {
  const message = await prisma.message.findUnique({ where: { id: messageId } })
  if (!message || message.channelId !== channel.id) throw unknownMessage()
  if (!THREAD_STARTER_TYPES.has(message.type)) {
    throw discordError({ status: 400, code: 50021, message: 'Cannot execute action on a system message' })
  }
  // Real Discord returns 160004 when the message already has a thread, so tests
  // catch two code paths creating threads on the same starter message.
  if (await prisma.channel.findUnique({ where: { id: messageId } })) {
    throw discordError({ status: 400, code: 160004, message: 'A thread has already been created for this message' })
  }
  const thread = await prisma.channel.create({
    data: {
      id: messageId,
      guildId: channel.guildId,
      type: ChannelType.PublicThread,
      name,
      parentId: channel.id,
      ownerId: userId,
      autoArchiveDuration,
      archiveTimestamp: new Date(),
      rateLimitPerUser,
      starterMessageId: messageId,
      memberCount: 1,
    },
  })
  await prisma.threadMember.create({ data: { channelId: thread.id, userId } })
  // newly_created makes discord.js emit threadCreate even when the REST
  // response is processed before the gateway event.
  const apiChannel = channelToAPI(thread)
  const created = { ...apiChannel, newly_created: true }
  gateway.broadcast(GatewayDispatchEvents.ThreadCreate, created)
  return created as APIChannel
}

// A user joins or leaves a thread: THREAD_MEMBERS_UPDATE with the new member
// count. Returns false when nothing changed.
export async function setThreadMember({
  prisma,
  gateway,
  channelId,
  userId,
  joined,
}: {
  prisma: PrismaClient
  gateway: DiscordGateway
  channelId: string
  userId: string
  joined: boolean
}): Promise<boolean> {
  const key = { channelId_userId: { channelId, userId } }
  const existing = await prisma.threadMember.findUnique({ where: key })
  if (Boolean(existing) === joined) return false
  const member = joined ? await prisma.threadMember.create({ data: { channelId, userId } }) : null
  if (!joined) await prisma.threadMember.delete({ where: key })
  const thread = await prisma.channel.update({
    where: { id: channelId },
    data: { memberCount: await prisma.threadMember.count({ where: { channelId } }) },
  })
  gateway.broadcast(GatewayDispatchEvents.ThreadMembersUpdate, {
    id: channelId,
    guild_id: thread.guildId,
    member_count: thread.memberCount,
    ...(member ? { added_members: [threadMemberToAPI(member)] } : { removed_member_ids: [userId] }),
  })
  return true
}

// Add or remove one user's unicode reaction. Like Discord, both answer 204 even
// when nothing changes, and only a change dispatches MESSAGE_REACTION_ADD or
// MESSAGE_REACTION_REMOVE. Shared with simulated users.
export async function setReaction({
  prisma,
  gateway,
  channelId,
  messageId,
  userId,
  emoji,
  on,
}: {
  prisma: PrismaClient
  gateway: DiscordGateway
  channelId: string
  messageId: string
  userId: string
  emoji: string
  on: boolean
}): Promise<void> {
  const channel = await prisma.channel.findUnique({ where: { id: channelId } })
  if (!channel) throw unknownChannel()
  const message = await prisma.message.findUnique({ where: { id: messageId } })
  if (!message || message.channelId !== channelId) throw unknownMessage()
  // Atomic, so two identical requests at once change one row and dispatch one event.
  const changed = on
    ? await prisma.$executeRaw`INSERT OR IGNORE INTO "Reaction" ("messageId", "userId", "emoji") VALUES (${messageId}, ${userId}, ${emoji})`
    : (await prisma.reaction.deleteMany({ where: { messageId, userId, emoji } })).count
  if (changed === 0) return
  const guildId = channel.guildId ?? undefined
  const base = { user_id: userId, channel_id: channelId, message_id: messageId, guild_id: guildId, emoji: { id: null, name: emoji }, burst: false, type: 0 }
  if (!on) return gateway.broadcast(GatewayDispatchEvents.MessageReactionRemove, base)
  const member = guildId ? await prisma.guildMember.findUnique({ where: { guildId_userId: { guildId, userId } }, include: { user: true } }) : null
  gateway.broadcast(GatewayDispatchEvents.MessageReactionAdd, {
    ...base,
    message_author_id: message.authorId,
    ...(member && { member: memberToAPI(member) }),
  })
}

// Pin or unpin: MESSAGE_UPDATE and CHANNEL_PINS_UPDATE, plus Discord's
// "pinned a message" system message on pin. Shared with simulated users.
export async function pinMessage({
  prisma,
  gateway,
  channelId,
  messageId,
  userId,
  pinned,
}: {
  prisma: PrismaClient
  gateway: DiscordGateway
  channelId: string
  messageId: string
  userId: string
  pinned: boolean
}): Promise<void> {
  const channel = await prisma.channel.findUnique({ where: { id: channelId } })
  if (!channel) throw unknownChannel()
  const message = await prisma.message.findUnique({ where: { id: messageId } })
  if (!message || message.channelId !== channelId) throw unknownMessage()
  if (message.pinned === pinned) return
  const guildId = channel.guildId ?? undefined
  const updated = await prisma.message.update({ where: { id: messageId }, data: { pinned } })
  const author = await prisma.user.findUniqueOrThrow({ where: { id: updated.authorId } })
  gateway.broadcast(GatewayDispatchEvents.MessageUpdate, { ...messageToAPI(updated, author, guildId), guild_id: guildId })
  gateway.broadcast(GatewayDispatchEvents.ChannelPinsUpdate, {
    guild_id: guildId,
    channel_id: channelId,
    last_pin_timestamp: pinned ? new Date().toISOString() : null,
  })
  if (!pinned) return
  const system = await prisma.message.create({
    data: {
      id: generateSnowflake(),
      channelId,
      authorId: userId,
      type: MessageType.ChannelPinnedMessage,
      messageReference: JSON.stringify({ message_id: messageId, channel_id: channelId, guild_id: guildId }),
    },
  })
  await prisma.channel.update({
    where: { id: channelId },
    data: { lastMessageId: system.id, messageCount: { increment: 1 }, totalMessageSent: { increment: 1 } },
  })
  const pinner = await prisma.user.findUniqueOrThrow({ where: { id: userId } })
  gateway.broadcastMessageCreate(messageToAPI(system, pinner, guildId), guildId ?? '')
}

export interface ServerComponents {
  httpServer: http.Server
  gateway: DiscordGateway
  app: { handleForNode: Spiceflow['handleForNode'] }
  typingEvents: TypingEventRecord[]
  port: number
}

export type TypingEventRecord = {
  channelId: string
  timestamp: number
}

// REST route scope of gateway-proxy, ported 1:1 from
// gateway-proxy/src/rest_proxy.rs resolve_route_scope(). Keep them in sync.
export type RouteScope =
  | { kind: 'guild'; guildId: string }
  | { kind: 'channel'; channelId: string }
  | { kind: 'allowed-without-guild' }
  | { kind: 'allowed-without-auth' }
  | { kind: 'denied' }

const SNOWFLAKE = /^\d+$/

export function resolveRouteScope(pathname: string): RouteScope {
  const segments = pathname.split('/').filter((segment) => segment.length > 0)
  const base = segments[0] === 'api' && segments[1] === 'v10' ? 2 : segments[0] === 'v10' ? 1 : -1
  if (base === -1 || segments.length <= base) return { kind: 'denied' }
  const route = segments.slice(base)
  const [first = '', second = '', third = '', fourth = ''] = route
  // Exact routes only: /users/@me/* reaches every guild of the shared bot.
  if (route.length === 2 && first === 'gateway' && second === 'bot') return { kind: 'allowed-without-guild' }
  if (route.length === 2 && first === 'users' && (second === '@me' || second.toLowerCase() === '%40me')) {
    return { kind: 'allowed-without-guild' }
  }
  if ((first === 'interactions' || first === 'webhooks') && route.length >= 3) {
    return SNOWFLAKE.test(second) && third ? { kind: 'allowed-without-auth' } : { kind: 'denied' }
  }
  if (first === 'guilds' && route.length >= 2) return SNOWFLAKE.test(second) ? { kind: 'guild', guildId: second } : { kind: 'denied' }
  if (first === 'channels' && route.length >= 2) return SNOWFLAKE.test(second) ? { kind: 'channel', channelId: second } : { kind: 'denied' }
  if (first === 'applications' && third === 'guilds' && route.length >= 4) {
    return SNOWFLAKE.test(fourth) ? { kind: 'guild', guildId: fourth } : { kind: 'denied' }
  }
  return { kind: 'denied' }
}

export function createServer({
  prisma,
  botUserId,
  authorize,
  gatewayProxy,
  loadGatewayState,
  gatewayUrlOverride,
  offlineClients,
  voice,
}: {
  prisma: PrismaClient
  botUserId: string
  authorize: GatewayAuthorize
  // Enforce gateway-proxy REST rules: client tokens only reach routes of
  // their authorized guilds, fail closed otherwise.
  gatewayProxy: boolean
  loadGatewayState: () => Promise<GatewayState>
  gatewayUrlOverride?: string
  // gatewayProxy mode: registered clients, for the offline event buffer.
  offlineClients?: GatewayOfflineClients
  voice?: DiscordVoiceServer
}): ServerComponents {
  const state = { port: 0 }
  const typingEvents: TypingEventRecord[] = []

  // Route handlers close over `gateway`. It's assigned after httpServer
  // creation but before any request arrives (server hasn't started listening).
  let gateway!: DiscordGateway
  // Interactions whose callback is running: a second callback at once gets 40060.
  const respondingInteractions = new Set<string>()

  // discord.js joins and leaves a thread with /thread-members/@me.
  const resolveMe = (userId: string) => (decodeURIComponent(userId) === '@me' ? botUserId : userId)

  // Like Discord, a message ID only reaches a message in the route's channel.
  async function findMessageIn({ channelId, messageId }: { channelId: string; messageId: string }) {
    const message = await prisma.message.findUnique({ where: { id: messageId } })
    return message?.channelId === channelId ? message : null
  }

  async function serializeMessage(row: MessageRow): Promise<APIMessage> {
    const author = await prisma.user.findUniqueOrThrow({ where: { id: row.authorId } })
    const channel = await prisma.channel.findUnique({ where: { id: row.channelId } })
    const guildId = channel?.guildId ?? undefined
    const member = guildId
      ? await prisma.guildMember.findUnique({ where: { guildId_userId: { guildId, userId: row.authorId } }, include: { user: true } })
      : null
    return messageToAPI(row, author, guildId, member ?? undefined)
  }

  // An edit keeps the old attachments unless `attachments` lists which stay,
  // then adds the new uploads, like Discord.
  async function editMessage({ message, body }: { message: MessageRow; body: MessageBody }): Promise<APIMessage> {
    const previous = JSON.parse(message.attachments) as APIAttachment[]
    const kept = Array.isArray(body.attachments)
      ? previous.filter((attachment) => body.attachments?.some((ref) => String(ref.id) === attachment.id))
      : previous
    const attachments = [...kept, ...body.uploadedAttachments]
    // The first edit of a deferred reply ends its "is thinking..." state,
    // which Discord does not show as an edit. An edit never changes Ephemeral.
    const thinking = Boolean(message.flags & MessageFlags.Loading)
    const ephemeral = message.flags & MessageFlags.Ephemeral
    const row = await prisma.message.update({
      where: { id: message.id },
      data: {
        // `content: null` clears it, like Discord (an edit into Components V2 sends that).
        content: body.content === undefined ? message.content : (body.content ?? ''),
        ...(!thinking && { editedTimestamp: new Date() }),
        attachments: JSON.stringify(attachments),
        ...(body.embeds && { embeds: JSON.stringify(body.embeds) }),
        ...(body.components && { components: JSON.stringify(body.components) }),
        ...((body.flags != null || thinking) && {
          flags: ((body.flags ?? message.flags) & ~(MessageFlags.Loading | MessageFlags.Ephemeral)) | ephemeral,
        }),
      },
    })
    const apiMessage = await serializeMessage(row)
    gateway.broadcast(GatewayDispatchEvents.MessageUpdate, apiMessage)
    return apiMessage
  }

  async function deleteMessage(message: MessageRow): Promise<Response> {
    const channel = await prisma.channel.findUnique({ where: { id: message.channelId } })
    await prisma.message.delete({ where: { id: message.id } })
    gateway.broadcast(GatewayDispatchEvents.MessageDelete, {
      id: message.id,
      channel_id: message.channelId,
      guild_id: channel?.guildId ?? undefined,
    })
    return new Response(null, { status: 204 })
  }

  async function listPins(channelId: string): Promise<APIMessage[]> {
    const channel = await prisma.channel.findUnique({ where: { id: channelId } })
    if (!channel) throw unknownChannel()
    const rows = await prisma.message.findMany({ where: { channelId, pinned: true }, orderBy: { id: 'desc' } })
    const pins: APIMessage[] = []
    for (const row of rows) pins.push(await serializeMessage(row))
    return pins
  }

  async function setPinned({ channelId, messageId, pinned }: { channelId: string; messageId: string; pinned: boolean }): Promise<Response> {
    await pinMessage({ prisma, gateway, channelId, messageId, userId: botUserId, pinned })
    return new Response(null, { status: 204 })
  }

  const isExpired = (interaction: InteractionRow) => Date.now() - interaction.createdAt.getTime() > INTERACTION_TOKEN_TTL_MS

  // The interaction behind a webhook route: a live token of this application.
  async function interactionByToken({ applicationId, token }: { applicationId: string; token: string }): Promise<InteractionRow> {
    const interaction = await prisma.interactionResponse.findUnique({ where: { interactionToken: token } })
    if (!interaction || interaction.applicationId !== applicationId || isExpired(interaction)) throw unknownInteraction()
    return interaction
  }

  // A webhook route only reaches its interaction's messages: the original
  // reply (or the clicked message) and the follow-ups posted after it.
  async function interactionMessage({ interaction, messageId }: { interaction: InteractionRow; messageId: string }): Promise<MessageRow> {
    const id = decodeURIComponent(messageId) === '@original' ? interaction.messageId : messageId
    const message = id ? await prisma.message.findUnique({ where: { id } }) : null
    if (!message) throw unknownMessage()
    const original = message.id === interaction.messageId
    const metadata = message.interactionMetadata ? (JSON.parse(message.interactionMetadata) as StoredInteractionMetadata) : null
    if (!original && metadata?.id !== interaction.interactionId) throw unknownMessage()
    return message
  }

  // A new message of an interaction: its reply or a follow-up.
  async function createInteractionMessage({ interaction, body }: { interaction: InteractionRow; body: Partial<MessageBody> }): Promise<APIMessage> {
    const row = await prisma.message.create({
      data: {
        id: generateSnowflake(),
        channelId: interaction.channelId,
        authorId: botUserId,
        content: body.content ?? '',
        tts: body.tts ?? false,
        flags: body.flags ?? 0,
        embeds: JSON.stringify(body.embeds ?? []),
        components: JSON.stringify(body.components ?? []),
        attachments: JSON.stringify(body.uploadedAttachments ?? []),
        webhookId: interaction.applicationId,
        applicationId: interaction.applicationId,
        interactionMetadata: interaction.metadata,
        type: MessageType.Default,
      },
    })
    const channel = await prisma.channel.update({
      where: { id: interaction.channelId },
      data: { lastMessageId: row.id, messageCount: { increment: 1 }, totalMessageSent: { increment: 1 } },
    })
    const apiMessage = await serializeMessage(row)
    gateway.broadcastMessageCreate(apiMessage, channel.guildId ?? '')
    return apiMessage
  }

  // What a callback does to messages. Returns the interaction's original message.
  async function respondToInteraction({
    interaction,
    type,
    data,
  }: {
    interaction: InteractionRow
    type: InteractionResponseType
    data: APIInteractionResponseCallbackData | null
  }): Promise<string | null> {
    if (type === InteractionResponseType.ChannelMessageWithSource) {
      return (await createInteractionMessage({ interaction, body: data ?? {} })).id
    }
    // Discord posts an "is thinking..." message (Loading), which the first
    // edit or follow-up turns into the reply.
    if (type === InteractionResponseType.DeferredChannelMessageWithSource) {
      const flags = (data?.flags ?? 0) | MessageFlags.Loading
      return (await createInteractionMessage({ interaction, body: { flags } })).id
    }
    if (type !== InteractionResponseType.UpdateMessage) return interaction.messageId
    if (!interaction.messageId) {
      throw discordError({ status: 400, code: 40060, message: 'Interaction is not attached to a message' })
    }
    const message = await prisma.message.findUnique({ where: { id: interaction.messageId } })
    if (!message) throw unknownMessage()
    await editMessage({ message, body: { ...data, uploadedAttachments: [] } })
    return message.id
  }

  const app = new Spiceflow({ basePath: '/api/v10' })
    .onError(({ error }) => {
      if (error instanceof Response) {
        return error
      }
      const message = getErrorMessage(error) || 'Internal Server Error'
      const details = getErrorStack(error) ?? message
      return Response.json(
        {
          code: 0,
          message,
          error: 'internal_server_error',
          details,
          error_description: details,
          errors: {
            _errors: [
              {
                code: 'STACK_TRACE',
                message: details,
              },
            ],
          },
        },
        { status: 500 },
      )
    })

    // --- Gateway ---

    .route({
      method: 'GET',
      path: '/gateway/bot',
      handler(): RESTGetAPIGatewayBotResult {
        return {
          url: gatewayUrlOverride ?? `ws://127.0.0.1:${state.port}/gateway`,
          shards: 1,
          session_start_limit: {
            total: 1000,
            remaining: 999,
            reset_after: 14400000,
            max_concurrency: 1,
          },
        }
      },
    })

    // --- Users ---

    .route({
      method: 'GET',
      path: '/users/@me',
      async handler(): Promise<APIUser> {
        const user = await prisma.user.findUniqueOrThrow({
          where: { id: botUserId },
        })
        return userToAPI(user)
      },
    })
    .route({
      method: 'GET',
      path: '/users/:user_id',
      async handler({ params }): Promise<APIUser> {
        const user = await prisma.user.findUnique({
          where: { id: params.user_id },
        })
        if (!user) {
          throw new Response(
            JSON.stringify({
              code: 10013,
              message: 'Unknown User',
              errors: {},
            }),
            { status: 404, headers: { 'Content-Type': 'application/json' } },
          )
        }
        return userToAPI(user)
      },
    })

    // --- Applications ---

    .route({
      method: 'GET',
      path: '/applications/@me',
      handler(): APIApplication {
        return {
          id: botUserId,
          name: 'TestBot',
          icon: null,
          description: '',
          summary: '',
          bot_public: true,
          bot_require_code_grant: false,
          verify_key: 'fake-verify-key',
          team: null,
          flags:
            ApplicationFlags.GatewayPresence |
            ApplicationFlags.GatewayGuildMembers |
            ApplicationFlags.GatewayMessageContent,
          event_webhooks_status: ApplicationWebhookEventStatus.Disabled,
        }
      },
    })
    .route({
      method: 'PUT',
      path: '/applications/:application_id/commands',
      async handler({
        params,
        request,
      }): Promise<RESTPutAPIApplicationCommandsResult> {
        // JSON.parse of unknown request body -- `as` is the only option
        const commands =
          (await request.json()) as RESTPutAPIApplicationCommandsJSONBody

        await prisma.applicationCommand.deleteMany({
          where: {
            applicationId: params.application_id,
            guildId: null,
          },
        })

        const results: APIApplicationCommand[] = []
        for (const cmd of commands) {
          const id = generateSnowflake()
          const version = generateSnowflake()
          const description =
            'description' in cmd ? (cmd.description ?? '') : ''
          const options = 'options' in cmd ? (cmd.options ?? []) : []
          const type = cmd.type ?? ApplicationCommandType.ChatInput
          await prisma.applicationCommand.create({
            data: {
              id,
              applicationId: params.application_id,
              guildId: null,
              name: cmd.name,
              description,
              type,
              options: JSON.stringify(options),
              defaultMemberPermissions: cmd.default_member_permissions ?? null,
              dmPermission: cmd.dm_permission ?? true,
              nsfw: cmd.nsfw ?? false,
              version,
            },
          })
          const command: APIApplicationCommand = {
            id,
            application_id: params.application_id,
            name: cmd.name,
            description,
            type,
            options,
            default_member_permissions: cmd.default_member_permissions ?? null,
            dm_permission: cmd.dm_permission ?? true,
            nsfw: cmd.nsfw ?? false,
            version,
          }
          results.push(command)
        }

        return results
      },
    })
    .route({
      method: 'PUT',
      path: '/applications/:application_id/guilds/:guild_id/commands',
      async handler({
        params,
        request,
      }): Promise<RESTPutAPIApplicationCommandsResult> {
        const commands =
          (await request.json()) as RESTPutAPIApplicationCommandsJSONBody

        await prisma.applicationCommand.deleteMany({
          where: {
            applicationId: params.application_id,
            guildId: params.guild_id,
          },
        })
        const results: APIApplicationCommand[] = []
        for (const cmd of commands) {
          results.push(await createGuildCommand(prisma, { applicationId: params.application_id, guildId: params.guild_id, body: cmd }))
        }
        return results
      },
    })
    .route({
      method: 'GET',
      path: '/applications/:application_id/guilds/:guild_id/commands',
      async handler({ params }): Promise<APIApplicationCommand[]> {
        const rows = await prisma.applicationCommand.findMany({
          where: { applicationId: params.application_id, guildId: params.guild_id },
        })
        return rows.map(commandFromRow)
      },
    })
    .route({
      method: 'POST',
      path: '/applications/:application_id/guilds/:guild_id/commands',
      async handler({ params, request }): Promise<APIApplicationCommand> {
        const body = (await request.json()) as RESTPostAPIApplicationCommandsJSONBody
        return createGuildCommand(prisma, { applicationId: params.application_id, guildId: params.guild_id, body })
      },
    })
    .route({
      method: 'GET',
      path: '/applications/:application_id/guilds/:guild_id/commands/:command_id',
      async handler({ params }): Promise<APIApplicationCommand> {
        const row = await findGuildCommand(prisma, { applicationId: params.application_id, guildId: params.guild_id, commandId: params.command_id })
        return commandFromRow(row)
      },
    })
    .route({
      method: 'PATCH',
      path: '/applications/:application_id/guilds/:guild_id/commands/:command_id',
      async handler({ params, request }): Promise<APIApplicationCommand> {
        const row = await findGuildCommand(prisma, { applicationId: params.application_id, guildId: params.guild_id, commandId: params.command_id })
        const body = (await request.json()) as Partial<RESTPostAPIChatInputApplicationCommandsJSONBody>
        const updated = await prisma.applicationCommand.update({
          where: { id: row.id },
          data: {
            ...(body.name !== undefined && { name: body.name }),
            ...(body.description !== undefined && { description: body.description }),
            ...(body.options !== undefined && { options: JSON.stringify(body.options) }),
            ...(body.default_member_permissions !== undefined && { defaultMemberPermissions: body.default_member_permissions }),
            ...(body.dm_permission != null && { dmPermission: body.dm_permission }),
            ...(body.nsfw !== undefined && { nsfw: body.nsfw }),
            version: generateSnowflake(),
          },
        })
        return commandFromRow(updated)
      },
    })
    .route({
      method: 'DELETE',
      path: '/applications/:application_id/guilds/:guild_id/commands/:command_id',
      async handler({ params }) {
        const row = await findGuildCommand(prisma, { applicationId: params.application_id, guildId: params.guild_id, commandId: params.command_id })
        await prisma.applicationCommand.delete({ where: { id: row.id } })
        return new Response(null, { status: 204 })
      },
    })

    // --- Messages ---

    .route({
      method: 'POST',
      path: '/channels/:channel_id/messages',
      async handler({ params, request }): Promise<APIMessage> {
        const body = await readMessageBody(request)
        const channel = await prisma.channel.findUnique({
          where: { id: params.channel_id },
        })
        if (!channel) {
          throw new Response(
            JSON.stringify({
              code: 10003,
              message: 'Unknown Channel',
              errors: {},
            }),
            { status: 404, headers: { 'Content-Type': 'application/json' } },
          )
        }
        const messageId = generateSnowflake()
        await prisma.message.create({
          data: {
            id: messageId,
            channelId: params.channel_id,
            authorId: botUserId,
            content: body.content ?? '',
            tts: body.tts ?? false,
            nonce: body.nonce != null ? String(body.nonce) : null,
            flags: body.flags ?? 0,
            embeds: JSON.stringify(body.embeds ?? []),
            components: JSON.stringify(body.components ?? []),
            attachments: JSON.stringify(body.uploadedAttachments),
            messageReference: body.message_reference
              ? JSON.stringify(body.message_reference)
              : null,
          },
        })
        await prisma.channel.update({
          where: { id: params.channel_id },
          data: {
            lastMessageId: messageId,
            messageCount: { increment: 1 },
            totalMessageSent: { increment: 1 },
          },
        })
        const dbMessage = await prisma.message.findUniqueOrThrow({
          where: { id: messageId },
        })
        const author = await prisma.user.findUniqueOrThrow({
          where: { id: botUserId },
        })
        const guildId = channel.guildId ?? undefined
        const member = guildId
          ? await prisma.guildMember.findUnique({
              where: { guildId_userId: { guildId, userId: botUserId } },
              include: { user: true },
            })
          : null
        const apiMessage = messageToAPI(
          dbMessage,
          author,
          guildId,
          member ?? undefined,
        )
        gateway.broadcastMessageCreate(apiMessage, guildId ?? '')
        return apiMessage
      },
    })
    .route({
      method: 'GET',
      path: '/channels/:channel_id/messages/:message_id',
      async handler({ params }): Promise<APIMessage> {
        const channel = await prisma.channel.findUnique({
          where: { id: params.channel_id },
        })
        if (!channel) {
          throw new Response(
            JSON.stringify({
              code: 10003,
              message: 'Unknown Channel',
              errors: {},
            }),
            { status: 404, headers: { 'Content-Type': 'application/json' } },
          )
        }
        const message = await findMessageIn({ channelId: channel.id, messageId: params.message_id })
        if (!message) throw unknownMessage()
        const [apiMessage] = await readMessages({ prisma, messages: [await serializeMessage(message)], botUserId })
        return apiMessage!
      },
    })
    .route({
      method: 'PATCH',
      path: '/channels/:channel_id/messages/:message_id',
      async handler({ params, request }): Promise<APIMessage> {
        const channel = await prisma.channel.findUnique({ where: { id: params.channel_id } })
        if (!channel) throw unknownChannel()
        const message = await findMessageIn({ channelId: channel.id, messageId: params.message_id })
        if (!message) throw unknownMessage()
        if (message.authorId !== botUserId) {
          throw discordError({ status: 403, code: 50005, message: 'Cannot edit a message authored by another user' })
        }
        return editMessage({ message, body: await readMessageBody(request) })
      },
    })
    .route({
      method: 'DELETE',
      path: '/channels/:channel_id/messages/:message_id',
      async handler({ params }): Promise<Response> {
        const channel = await prisma.channel.findUnique({ where: { id: params.channel_id } })
        if (!channel) throw unknownChannel()
        const message = await findMessageIn({ channelId: channel.id, messageId: params.message_id })
        if (!message) throw unknownMessage()
        return deleteMessage(message)
      },
    })
    .route({
      method: 'GET',
      path: '/channels/:channel_id/messages',
      async handler({ params, request }): Promise<Response> {
        const channel = await prisma.channel.findUnique({
          where: { id: params.channel_id },
        })
        if (!channel) {
          throw new Response(
            JSON.stringify({
              code: 10003,
              message: 'Unknown Channel',
              errors: {},
            }),
            { status: 404, headers: { 'Content-Type': 'application/json' } },
          )
        }
        const url = new URL(request.url, 'http://localhost')
        const before = url.searchParams.get('before')
        const after = url.searchParams.get('after')
        const parsedLimit = parseInt(url.searchParams.get('limit') ?? '50', 10)
        const limit = Math.min(
          Number.isNaN(parsedLimit) ? 50 : parsedLimit,
          100,
        )

        let messages = await prisma.message.findMany({
          where: { channelId: params.channel_id },
        })
        if (before) {
          const beforeBigInt = BigInt(before)
          messages = messages.filter((m) => BigInt(m.id) < beforeBigInt)
        }
        if (after) {
          const afterBigInt = BigInt(after)
          messages = messages.filter((m) => BigInt(m.id) > afterBigInt)
        }
        // Discord returns desc by default, asc when `after` is specified
        messages.sort((a, b) => {
          const cmp = Number(BigInt(a.id) - BigInt(b.id))
          return after ? cmp : -cmp
        })
        messages = messages.slice(0, limit)

        const guildId = channel.guildId ?? undefined
        const result: APIMessage[] = []
        for (const msg of messages) {
          const author = await prisma.user.findUniqueOrThrow({
            where: { id: msg.authorId },
          })
          const member = guildId
            ? await prisma.guildMember.findUnique({
                where: { guildId_userId: { guildId, userId: msg.authorId } },
                include: { user: true },
              })
            : null
          result.push(messageToAPI(msg, author, guildId, member ?? undefined))
        }
        return Response.json(await readMessages({ prisma, messages: result, botUserId }))
      },
    })
    .route({
      method: 'POST',
      path: '/channels/:channel_id/typing',
      handler({ params }): Response {
        typingEvents.push({
          channelId: params.channel_id,
          timestamp: Date.now(),
        })
        if (typingEvents.length > 5_000) {
          typingEvents.splice(0, typingEvents.length - 5_000)
        }
        return new Response(null, { status: 204 })
      },
    })

    // --- Pins (the 2025 /messages/pins routes and the older /pins ones) ---

    .route({
      method: 'GET',
      path: '/channels/:channel_id/messages/pins',
      async handler({ params }): Promise<Response> {
        const pins = await listPins(params.channel_id)
        return Response.json({
          items: pins.map((message) => ({ pinned_at: message.edited_timestamp ?? message.timestamp, message })),
          has_more: false,
        })
      },
    })
    .route({
      method: 'GET',
      path: '/channels/:channel_id/pins',
      handler: ({ params }) => listPins(params.channel_id),
    })
    .route({
      method: 'PUT',
      path: '/channels/:channel_id/messages/pins/:message_id',
      handler: ({ params }) => setPinned({ channelId: params.channel_id, messageId: params.message_id, pinned: true }),
    })
    .route({
      method: 'DELETE',
      path: '/channels/:channel_id/messages/pins/:message_id',
      handler: ({ params }) => setPinned({ channelId: params.channel_id, messageId: params.message_id, pinned: false }),
    })
    .route({
      method: 'PUT',
      path: '/channels/:channel_id/pins/:message_id',
      handler: ({ params }) => setPinned({ channelId: params.channel_id, messageId: params.message_id, pinned: true }),
    })
    .route({
      method: 'DELETE',
      path: '/channels/:channel_id/pins/:message_id',
      handler: ({ params }) => setPinned({ channelId: params.channel_id, messageId: params.message_id, pinned: false }),
    })

    // --- Reactions ---

    .route({
      method: 'PUT',
      path: '/channels/:channel_id/messages/:message_id/reactions/:emoji/@me',
      async handler({ params }): Promise<Response> {
        const emoji = decodeURIComponent(params.emoji)
        await setReaction({ prisma, gateway, channelId: params.channel_id, messageId: params.message_id, userId: botUserId, emoji, on: true })
        return new Response(null, { status: 204 })
      },
    })
    .route({
      method: 'DELETE',
      path: '/channels/:channel_id/messages/:message_id/reactions/:emoji/@me',
      async handler({ params }): Promise<Response> {
        const emoji = decodeURIComponent(params.emoji)
        await setReaction({ prisma, gateway, channelId: params.channel_id, messageId: params.message_id, userId: botUserId, emoji, on: false })
        return new Response(null, { status: 204 })
      },
    })

    // --- Channels ---

    .route({
      method: 'GET',
      path: '/channels/:channel_id',
      async handler({ params }): Promise<APIChannel> {
        const channel = await prisma.channel.findUnique({
          where: { id: params.channel_id },
        })
        if (!channel) {
          throw new Response(
            JSON.stringify({
              code: 10003,
              message: 'Unknown Channel',
              errors: {},
            }),
            { status: 404, headers: { 'Content-Type': 'application/json' } },
          )
        }
        return channelToAPI(channel)
      },
    })
    .route({
      method: 'PATCH',
      path: '/channels/:channel_id',
      async handler({ params, request }): Promise<APIChannel> {
        // JSON.parse of unknown request body -- `as` is the only option
        const body = (await request.json()) as RESTPatchAPIChannelJSONBody
        const channel = await prisma.channel.findUnique({
          where: { id: params.channel_id },
        })
        if (!channel) {
          throw new Response(
            JSON.stringify({
              code: 10003,
              message: 'Unknown Channel',
              errors: {},
            }),
            { status: 404, headers: { 'Content-Type': 'application/json' } },
          )
        }
        const isThread = isThreadChannelType(channel.type)
        await prisma.channel.update({
          where: { id: params.channel_id },
          data: {
            ...(body.name != null ? { name: body.name } : {}),
            ...(body.topic !== undefined ? { topic: body.topic ?? null } : {}),
            ...(body.archived != null
              ? {
                  archived: body.archived,
                  archiveTimestamp: new Date(),
                }
              : {}),
            ...(body.locked != null ? { locked: body.locked } : {}),
            ...(body.auto_archive_duration != null
              ? { autoArchiveDuration: body.auto_archive_duration }
              : {}),
            ...(body.rate_limit_per_user != null
              ? { rateLimitPerUser: body.rate_limit_per_user }
              : {}),
          },
        })
        const updated = await prisma.channel.findUniqueOrThrow({
          where: { id: params.channel_id },
        })
        const apiChannel = channelToAPI(updated)
        const event = isThread
          ? GatewayDispatchEvents.ThreadUpdate
          : GatewayDispatchEvents.ChannelUpdate
        gateway.broadcast(event, apiChannel)
        return apiChannel
      },
    })
    .route({
      method: 'DELETE',
      path: '/channels/:channel_id',
      async handler({ params }): Promise<APIChannel> {
        const channel = await prisma.channel.findUnique({
          where: { id: params.channel_id },
        })
        if (!channel) {
          throw new Response(
            JSON.stringify({
              code: 10003,
              message: 'Unknown Channel',
              errors: {},
            }),
            { status: 404, headers: { 'Content-Type': 'application/json' } },
          )
        }
        const isThread = isThreadChannelType(channel.type)
        const apiChannel = channelToAPI(channel)
        await prisma.channel.delete({ where: { id: params.channel_id } })
        if (isThread) {
          gateway.broadcast(GatewayDispatchEvents.ThreadDelete, {
            id: channel.id,
            guild_id: channel.guildId,
            parent_id: channel.parentId,
            type: channel.type,
          })
        } else {
          gateway.broadcast(GatewayDispatchEvents.ChannelDelete, apiChannel)
        }
        return apiChannel
      },
    })

    // --- Threads ---

    .route({
      method: 'POST',
      path: '/channels/:channel_id/threads',
      async handler({ params, request }): Promise<APIChannel> {
        // JSON.parse of unknown request body -- `as` is the only option
        const body = (await request.json()) as RESTPostAPIChannelThreadsJSONBody
        const channel = await prisma.channel.findUnique({
          where: { id: params.channel_id },
        })
        if (!channel) {
          throw new Response(
            JSON.stringify({
              code: 10003,
              message: 'Unknown Channel',
              errors: {},
            }),
            { status: 404, headers: { 'Content-Type': 'application/json' } },
          )
        }
        const threadId = generateSnowflake()
        const threadType = body.type ?? ChannelType.PublicThread
        await prisma.channel.create({
          data: {
            id: threadId,
            guildId: channel.guildId,
            type: threadType,
            name: body.name,
            parentId: params.channel_id,
            ownerId: botUserId,
            autoArchiveDuration: body.auto_archive_duration ?? 1440,
            archiveTimestamp: new Date(),
            rateLimitPerUser: body.rate_limit_per_user ?? 0,
            memberCount: 1,
          },
        })
        // Auto-add creator as thread member
        await prisma.threadMember.create({
          data: { channelId: threadId, userId: botUserId },
        })
        const thread = await prisma.channel.findUniqueOrThrow({
          where: { id: threadId },
        })
        const apiChannel = channelToAPI(thread)
        // Include newly_created so discord.js ThreadCreate action emits the event
        // even when the REST response is processed before the gateway WS event
        const withCreated = { ...apiChannel, newly_created: true }
        gateway.broadcast(GatewayDispatchEvents.ThreadCreate, withCreated)
        return withCreated as APIChannel
      },
    })
    .route({
      method: 'POST',
      path: '/channels/:channel_id/messages/:message_id/threads',
      async handler({ params, request }): Promise<APIChannel> {
        // JSON.parse of unknown request body -- `as` is the only option
        const body =
          (await request.json()) as RESTPostAPIChannelMessagesThreadsJSONBody
        const channel = await prisma.channel.findUnique({
          where: { id: params.channel_id },
        })
        if (!channel) {
          throw new Response(
            JSON.stringify({
              code: 10003,
              message: 'Unknown Channel',
              errors: {},
            }),
            { status: 404, headers: { 'Content-Type': 'application/json' } },
          )
        }
        return startThreadFromMessage({
          prisma,
          gateway,
          channel,
          messageId: params.message_id,
          userId: botUserId,
          name: body.name,
          autoArchiveDuration: body.auto_archive_duration,
          rateLimitPerUser: body.rate_limit_per_user ?? undefined,
        })
      },
    })
    .route({
      method: 'PUT',
      path: '/channels/:channel_id/thread-members/:user_id',
      async handler({ params }): Promise<Response> {
        const channel = await prisma.channel.findUnique({
          where: { id: params.channel_id },
        })
        if (!channel) {
          throw new Response(
            JSON.stringify({
              code: 10003,
              message: 'Unknown Channel',
              errors: {},
            }),
            { status: 404, headers: { 'Content-Type': 'application/json' } },
          )
        }
        await setThreadMember({ prisma, gateway, channelId: channel.id, userId: resolveMe(params.user_id), joined: true })
        return new Response(null, { status: 204 })
      },
    })
    // A member of the thread, else 404 like Discord. Not gated by the GUILD_MEMBERS intent, unlike the list.
    .route({
      method: 'GET',
      path: '/channels/:channel_id/thread-members/:user_id',
      async handler({ params }): Promise<Response> {
        const channel = await prisma.channel.findUnique({ where: { id: params.channel_id } })
        if (!channel) throw unknownChannel()
        const member = await prisma.threadMember.findUnique({ where: { channelId_userId: { channelId: channel.id, userId: resolveMe(params.user_id) } } })
        if (!member) throw discordError({ status: 404, code: 10007, message: 'Unknown Member' })
        return Response.json(threadMemberToAPI(member))
      },
    })
    .route({
      method: 'DELETE',
      path: '/channels/:channel_id/thread-members/:user_id',
      async handler({ params }): Promise<Response> {
        const channel = await prisma.channel.findUnique({ where: { id: params.channel_id } })
        if (!channel) throw unknownChannel()
        await setThreadMember({ prisma, gateway, channelId: channel.id, userId: resolveMe(params.user_id), joined: false })
        return new Response(null, { status: 204 })
      },
    })
    // Archived threads of one channel, newest first, all on one page.
    .route({
      method: 'GET',
      path: '/channels/:channel_id/threads/archived/:kind',
      async handler({ params }): Promise<APIThreadList & { has_more: boolean }> {
        if (params.kind !== 'public' && params.kind !== 'private') throw discordError({ status: 404, code: 0, message: '404: Not Found' })
        const types = params.kind === 'private' ? [ChannelType.PrivateThread] : [ChannelType.PublicThread, ChannelType.AnnouncementThread]
        const threads = await prisma.channel.findMany({
          where: { parentId: params.channel_id, archived: true, type: { in: types } },
          orderBy: { archiveTimestamp: 'desc' },
        })
        const members = await prisma.threadMember.findMany({ where: { channelId: { in: threads.map((thread) => thread.id) } } })
        return { threads: threads.map(channelToAPI), members: members.map(threadMemberToAPI), has_more: false }
      },
    })
    .route({
      method: 'GET',
      path: '/channels/:channel_id/thread-members',
      async handler({ params }): Promise<Response> {
        const channel = await prisma.channel.findUnique({
          where: { id: params.channel_id },
        })
        if (!channel) {
          throw new Response(
            JSON.stringify({
              code: 10003,
              message: 'Unknown Channel',
              errors: {},
            }),
            { status: 404, headers: { 'Content-Type': 'application/json' } },
          )
        }
        const members = await prisma.threadMember.findMany({
          where: { channelId: params.channel_id },
        })
        return new Response(JSON.stringify(members.map(threadMemberToAPI)), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        })
      },
    })

    // --- Guilds ---

    .route({
      method: 'GET',
      path: '/guilds/:guild_id',
      async handler({ params }): Promise<APIGuild> {
        const guild = await prisma.guild.findUnique({
          where: { id: params.guild_id },
          include: { roles: true },
        })
        if (!guild) {
          throw new Response(
            JSON.stringify({
              code: 10004,
              message: 'Unknown Guild',
              errors: {},
            }),
            { status: 404, headers: { 'Content-Type': 'application/json' } },
          )
        }
        return guildToAPI(guild)
      },
    })
    .route({
      method: 'GET',
      path: '/guilds/:guild_id/channels',
      async handler({ params }): Promise<APIChannel[]> {
        const guild = await prisma.guild.findUnique({
          where: { id: params.guild_id },
        })
        if (!guild) {
          throw new Response(
            JSON.stringify({
              code: 10004,
              message: 'Unknown Guild',
              errors: {},
            }),
            { status: 404, headers: { 'Content-Type': 'application/json' } },
          )
        }
        const channels = await prisma.channel.findMany({
          where: {
            guildId: params.guild_id,
            type: { notIn: THREAD_CHANNEL_TYPES },
          },
          // Discord breaks position ties by ID.
          orderBy: [{ position: 'asc' }, { id: 'asc' }],
        })
        return channels.map(channelToAPI)
      },
    })
    .route({
      // Modify Guild Channel Positions: one CHANNEL_UPDATE per changed channel.
      method: 'PATCH',
      path: '/guilds/:guild_id/channels',
      async handler({ params, request }): Promise<Response> {
        const body = (await request.json()) as RESTPatchAPIGuildChannelPositionsJSONBody
        const updated: APIChannel[] = []
        for (const entry of body) {
          const channel = await prisma.channel.findUnique({ where: { id: entry.id } })
          if (!channel || channel.guildId !== params.guild_id) {
            throw new Response(
              JSON.stringify({ code: 10003, message: 'Unknown Channel', errors: {} }),
              { status: 404, headers: { 'Content-Type': 'application/json' } },
            )
          }
          const position = entry.position ?? channel.position
          const parentId = entry.parent_id === undefined ? channel.parentId : entry.parent_id
          if (position === channel.position && parentId === channel.parentId) continue
          const saved = await prisma.channel.update({ where: { id: entry.id }, data: { position, parentId } })
          updated.push(channelToAPI(saved))
        }
        for (const channel of updated) gateway.broadcast(GatewayDispatchEvents.ChannelUpdate, channel)
        return new Response(null, { status: 204 })
      },
    })
    .route({
      method: 'POST',
      path: '/guilds/:guild_id/channels',
      async handler({ params, request }): Promise<APIChannel> {
        const body = (await request.json()) as GuildChannelCreateBody
        const guild = await prisma.guild.findUnique({
          where: { id: params.guild_id },
        })
        if (!guild) {
          throw new Response(
            JSON.stringify({
              code: 10004,
              message: 'Unknown Guild',
              errors: {},
            }),
            { status: 404, headers: { 'Content-Type': 'application/json' } },
          )
        }
        const channelId = generateSnowflake()
        await prisma.channel.create({
          data: {
            id: channelId,
            guildId: params.guild_id,
            type: body.type ?? ChannelType.GuildText,
            name: body.name,
            topic: body.topic ?? null,
            parentId: body.parent_id != null ? String(body.parent_id) : null,
            position: body.position ?? 0,
            rateLimitPerUser: body.rate_limit_per_user ?? 0,
          },
        })
        const channel = await prisma.channel.findUniqueOrThrow({
          where: { id: channelId },
        })
        const apiChannel = channelToAPI(channel)
        gateway.broadcast(GatewayDispatchEvents.ChannelCreate, apiChannel)
        return apiChannel
      },
    })
    .route({
      method: 'GET',
      path: '/guilds/:guild_id/roles',
      async handler({ params }): Promise<APIRole[]> {
        const guild = await prisma.guild.findUnique({
          where: { id: params.guild_id },
        })
        if (!guild) {
          throw new Response(
            JSON.stringify({
              code: 10004,
              message: 'Unknown Guild',
              errors: {},
            }),
            { status: 404, headers: { 'Content-Type': 'application/json' } },
          )
        }
        const roles = await prisma.role.findMany({
          where: { guildId: params.guild_id },
          orderBy: { position: 'asc' },
        })
        return roles.map(roleToAPI)
      },
    })
    .route({
      method: 'POST',
      path: '/guilds/:guild_id/roles',
      async handler({ params, request }): Promise<APIRole> {
        const body = (await request.json()) as RESTPostAPIGuildRoleJSONBody
        const guild = await prisma.guild.findUnique({
          where: { id: params.guild_id },
        })
        if (!guild) {
          throw new Response(
            JSON.stringify({
              code: 10004,
              message: 'Unknown Guild',
              errors: {},
            }),
            { status: 404, headers: { 'Content-Type': 'application/json' } },
          )
        }
        const roleCount = await prisma.role.count({
          where: { guildId: params.guild_id },
        })
        const roleId = generateSnowflake()
        await prisma.role.create({
          data: {
            id: roleId,
            guildId: params.guild_id,
            name: body.name ?? 'new role',
            color: body.color ?? 0,
            hoist: body.hoist ?? false,
            position: roleCount,
            permissions:
              body.permissions != null ? String(body.permissions) : '0',
            mentionable: body.mentionable ?? false,
          },
        })
        const role = await prisma.role.findUniqueOrThrow({ where: { id: roleId } })
        const apiRole = roleToAPI(role)
        gateway.broadcast(GatewayDispatchEvents.GuildRoleCreate, {
          guild_id: params.guild_id,
          role: apiRole,
        })
        return apiRole
      },
    })
    .route({
      method: 'PATCH',
      path: '/guilds/:guild_id/roles/:role_id',
      async handler({ params, request }): Promise<APIRole> {
        const body = (await request.json()) as RESTPatchAPIGuildRoleJSONBody
        const role = await prisma.role.findFirst({
          where: {
            id: params.role_id,
            guildId: params.guild_id,
          },
        })
        if (!role) {
          throw new Response(
            JSON.stringify({
              code: 10011,
              message: 'Unknown Role',
              errors: {},
            }),
            { status: 404, headers: { 'Content-Type': 'application/json' } },
          )
        }
        await prisma.role.update({
          where: { id: params.role_id },
          data: {
            ...(body.name !== undefined ? { name: body.name ?? 'new role' } : {}),
            ...(body.color !== undefined ? { color: body.color ?? 0 } : {}),
            ...(body.hoist !== undefined ? { hoist: body.hoist ?? false } : {}),
            ...(body.permissions !== undefined
              ? { permissions: body.permissions != null ? String(body.permissions) : '0' }
              : {}),
            ...(body.mentionable !== undefined
              ? { mentionable: body.mentionable ?? false }
              : {}),
          },
        })
        const updatedRole = await prisma.role.findUniqueOrThrow({
          where: { id: params.role_id },
        })
        const apiRole = roleToAPI(updatedRole)
        gateway.broadcast(GatewayDispatchEvents.GuildRoleUpdate, {
          guild_id: params.guild_id,
          role: apiRole,
        })
        return apiRole
      },
    })
    .route({
      method: 'GET',
      path: '/guilds/:guild_id/members/search',
      async handler({ params, request }): Promise<APIGuildMember[]> {
        const guild = await prisma.guild.findUnique({
          where: { id: params.guild_id },
        })
        if (!guild) {
          throw new Response(
            JSON.stringify({
              code: 10004,
              message: 'Unknown Guild',
              errors: {},
            }),
            { status: 404, headers: { 'Content-Type': 'application/json' } },
          )
        }
        const url = new URL(request.url, 'http://localhost')
        const query = url.searchParams.get('query') ?? ''
        const parsedLimit = parseInt(url.searchParams.get('limit') ?? '1', 10)
        const limit = Math.min(
          Number.isNaN(parsedLimit) ? 1 : parsedLimit,
          1000,
        )
        const members = await prisma.guildMember.findMany({
          where: {
            guildId: params.guild_id,
            OR: [
              { user: { username: { contains: query } } },
              { nick: { contains: query } },
            ],
          },
          include: { user: true },
          take: limit,
        })
        return members.map(memberToAPI)
      },
    })
    .route({
      method: 'GET',
      path: '/guilds/:guild_id/members',
      async handler({ params, request }): Promise<APIGuildMember[]> {
        const guild = await prisma.guild.findUnique({
          where: { id: params.guild_id },
        })
        if (!guild) {
          throw new Response(
            JSON.stringify({
              code: 10004,
              message: 'Unknown Guild',
              errors: {},
            }),
            { status: 404, headers: { 'Content-Type': 'application/json' } },
          )
        }
        const url = new URL(request.url, 'http://localhost')
        const after = url.searchParams.get('after')
        const parsedLimit = parseInt(url.searchParams.get('limit') ?? '1', 10)
        const limit = Math.min(
          Number.isNaN(parsedLimit) ? 1 : parsedLimit,
          1000,
        )
        const members = await prisma.guildMember.findMany({
          where: {
            guildId: params.guild_id,
            ...(after ? { userId: { gt: after } } : {}),
          },
          include: { user: true },
          orderBy: { userId: 'asc' },
          take: limit,
        })
        return members.map(memberToAPI)
      },
    })
    .route({
      method: 'GET',
      path: '/guilds/:guild_id/members/:user_id',
      async handler({ params }): Promise<APIGuildMember> {
        const member = await prisma.guildMember.findUnique({
          where: {
            guildId_userId: {
              guildId: params.guild_id,
              userId: params.user_id,
            },
          },
          include: { user: true },
        })
        if (!member) {
          throw new Response(
            JSON.stringify({
              code: 10007,
              message: 'Unknown Member',
              errors: {},
            }),
            { status: 404, headers: { 'Content-Type': 'application/json' } },
          )
        }
        return memberToAPI(member)
      },
    })
    .route({
      method: 'GET',
      path: '/guilds/:guild_id/threads/active',
      async handler({ params }): Promise<APIThreadList> {
        const guild = await prisma.guild.findUnique({
          where: { id: params.guild_id },
        })
        if (!guild) {
          throw new Response(
            JSON.stringify({
              code: 10004,
              message: 'Unknown Guild',
              errors: {},
            }),
            { status: 404, headers: { 'Content-Type': 'application/json' } },
          )
        }
        const threads = await prisma.channel.findMany({
          where: {
            guildId: params.guild_id,
            type: { in: THREAD_CHANNEL_TYPES },
            archived: false,
          },
          orderBy: { createdAt: 'desc' },
        })
        const threadIds = threads.map((thread) => {
          return thread.id
        })
        const threadMembers =
          threadIds.length === 0
            ? []
            : await prisma.threadMember.findMany({
                where: { channelId: { in: threadIds } },
              })
        return {
          threads: threads.map(channelToAPI),
          members: threadMembers.map(threadMemberToAPI),
        }
      },
    })

    // --- Interactions ---

    .route({
      method: 'POST',
      path: '/interactions/:interaction_id/:interaction_token/callback',
      async handler({ params, request }): Promise<Response> {
        // JSON.parse of unknown request body -- `as` is the only option
        const body = (await request.json()) as RESTPostAPIInteractionCallbackJSONBody
        const interaction = await prisma.interactionResponse.findUnique({
          where: { interactionId: params.interaction_id },
        })
        if (!interaction || interaction.interactionToken !== params.interaction_token || isExpired(interaction)) {
          throw unknownInteraction()
        }
        if (interaction.acknowledged || respondingInteractions.has(interaction.interactionId)) {
          throw discordError({ status: 400, code: 40060, message: 'Interaction has already been acknowledged' })
        }
        const data = ('data' in body ? body.data : null) as APIInteractionResponseCallbackData | null
        // A callback that fails leaves the interaction open for another answer.
        respondingInteractions.add(interaction.interactionId)
        try {
          const messageId = await respondToInteraction({ interaction, type: body.type, data })
          await prisma.interactionResponse.update({
            where: { interactionId: interaction.interactionId },
            data: { acknowledged: true, type: body.type, messageId, data: data ? JSON.stringify(data) : null },
          })
        } finally {
          respondingInteractions.delete(interaction.interactionId)
        }
        return new Response(null, { status: 204 })
      },
    })

    // --- Webhook endpoints for interaction follow-ups and edits ---
    // discord.js (via undici) URL-encodes @original to %40original, so we
    // use :message_id params and resolve @original inside each handler.

    .route({
      method: 'POST',
      path: '/webhooks/:webhook_id/:webhook_token',
      async handler({ params, request }): Promise<APIMessage> {
        const interaction = await interactionByToken({ applicationId: params.webhook_id, token: params.webhook_token })
        const body = await readMessageBody(request)
        // The first follow-up after a deferral replaces the "is thinking..." message.
        const original = interaction.type === InteractionResponseType.DeferredChannelMessageWithSource && interaction.messageId
          ? await prisma.message.findUnique({ where: { id: interaction.messageId } })
          : null
        if (original && original.flags & MessageFlags.Loading) return editMessage({ message: original, body })
        return createInteractionMessage({ interaction, body })
      },
    })
    .route({
      method: 'GET',
      path: '/webhooks/:webhook_id/:webhook_token/messages/:message_id',
      async handler({ params }): Promise<APIMessage> {
        const interaction = await interactionByToken({ applicationId: params.webhook_id, token: params.webhook_token })
        const message = await interactionMessage({ interaction, messageId: params.message_id })
        const [apiMessage] = await readMessages({ prisma, messages: [await serializeMessage(message)], botUserId })
        return apiMessage!
      },
    })
    .route({
      method: 'PATCH',
      path: '/webhooks/:webhook_id/:webhook_token/messages/:message_id',
      async handler({ params, request }): Promise<APIMessage> {
        const interaction = await interactionByToken({ applicationId: params.webhook_id, token: params.webhook_token })
        const message = await interactionMessage({ interaction, messageId: params.message_id })
        return editMessage({ message, body: await readMessageBody(request) })
      },
    })
    .route({
      method: 'DELETE',
      path: '/webhooks/:webhook_id/:webhook_token/messages/:message_id',
      async handler({ params }): Promise<Response> {
        const interaction = await interactionByToken({ applicationId: params.webhook_id, token: params.webhook_token })
        return deleteMessage(await interactionMessage({ interaction, messageId: params.message_id }))
      },
    })

  // Same status codes as rest_proxy.rs: 401 bad token, 403 outside the
  // authorized guilds, 404 + 10003 for an unknown channel.
  async function proxyRejection(req: http.IncomingMessage): Promise<Response | null> {
    if (!gatewayProxy) return null
    const scope = resolveRouteScope(new URL(req.url ?? '/', 'http://localhost').pathname)
    if (scope.kind === 'allowed-without-auth') return null
    const token = (req.headers.authorization ?? '').replace(/^Bot\s+/i, '')
    const guilds = authorize(token)
    if (guilds === false) return Response.json({ error: 'Invalid client credentials' }, { status: 401 })
    if (guilds === null) return null
    // Read-only, like rest_proxy.rs is_client_authorized_for_route.
    if (scope.kind === 'allowed-without-guild') {
      return req.method === 'GET' ? null : Response.json({ error: 'REST route is outside the authorized guild scope' }, { status: 403 })
    }
    if (scope.kind === 'denied') return Response.json({ error: 'REST route is outside the authorized guild scope' }, { status: 403 })
    if (scope.kind === 'guild') {
      return guilds.has(scope.guildId) ? null : Response.json({ error: 'REST route is outside the authorized guild scope' }, { status: 403 })
    }
    const channel = await prisma.channel.findUnique({ where: { id: scope.channelId } })
    if (!channel) return Response.json({ message: 'Unknown Channel', code: 10003 }, { status: 404 })
    if (channel.guildId && guilds.has(channel.guildId)) return null
    return Response.json({ error: 'REST route is outside the authorized guild scope' }, { status: 403 })
  }

  const httpServer = http.createServer((req, res) => {
    void proxyRejection(req).then(async (rejection) => {
      if (!rejection) return handleRequest(req, res)
      res.writeHead(rejection.status, { 'content-type': 'application/json' })
      res.end(await rejection.text())
    })
  })

  function handleRequest(req: http.IncomingMessage, res: http.ServerResponse) {
    const origWriteHead = res.writeHead.bind(res)
    // Node's writeHead has complex overloads. Intercept to inject rate
    // limit headers on every response.
    res.writeHead = function writeHeadWithRateLimits(
      statusCode: number,
      ...rest: Parameters<typeof res.writeHead> extends [number, ...infer R]
        ? R
        : never[]
    ) {
      for (const [key, value] of Object.entries(RATE_LIMIT_HEADERS)) {
        res.setHeader(key, value)
      }
      res.setHeader('X-RateLimit-Reset', String(Date.now() / 1000 + 60))
      return origWriteHead(statusCode, ...rest)
    } as typeof res.writeHead
    return app.handleForNode(req, res)
  }

  gateway = new DiscordGateway({
    httpServer,
    port: 0,
    loadState: loadGatewayState,
    authorize,
    offlineClients,
    botUserId,
    voice,
  })

  return {
    httpServer,
    gateway,
    app,
    typingEvents,
    get port() {
      return state.port
    },
    set port(v) {
      state.port = v
    },
  }
}

// Loopback only: whoever reaches this port can act as any user.
export function startServer(components: ServerComponents): Promise<number> {
  return new Promise((resolve, reject) => {
    components.httpServer.once('error', reject)
    components.httpServer.listen(0, '127.0.0.1', () => {
      const address = components.httpServer.address()
      if (!address || typeof address === 'string') {
        reject(new Error('Failed to get server address'))
        return
      }
      const port = address.port
      components.port = port
      // @ts-expect-error -- updating private field after listen
      components.gateway.port = port
      resolve(port)
    })
  })
}

export function stopServer(components: ServerComponents): Promise<void> {
  return new Promise((resolve) => {
    components.gateway.close()
    components.httpServer.close(() => {
      resolve()
    })
    // Keep-alive connections would hold close() open until they time out.
    components.httpServer.closeAllConnections()
  })
}
