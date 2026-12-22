// DigitalDiscord - Local Discord API test server.
// Creates a fake Discord server (REST + Gateway WebSocket) that discord.js
// can connect to. Used for automated testing of the Kimaki bot without
// hitting real Discord.

import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import url from 'node:url'
import {
  ApplicationCommandOptionType,
  ChannelType,
  GatewayDispatchEvents,
  InteractionType,
  ComponentType,
  MessageFlags,
  MessageType,
} from 'discord-api-types/v10'
import type {
  APIMessage,
  APIChannel,
  APIEmbed,
  APIAttachment,
  APIInteraction,
  APIMessageReference,
  APIRole,
  APIUser,
} from 'discord-api-types/v10'
import { createPrismaClient, type PrismaClient } from './db.js'
import { generateSnowflake } from './snowflake.js'
import {
  createServer,
  startServer,
  stopServer,
  pinMessage,
  withReactions,
  setReaction,
  setThreadMember,
  startThreadFromMessage,
  type ServerComponents,
  type TypingEventRecord,
} from './server.js'
import type { GatewayState } from './gateway.js'
import { DiscordVoiceServer, type VoiceStream } from './voice.js'
import {
  userToAPI,
  guildToAPI,
  memberToAPI,
  roleToAPI,
  channelToAPI,
  messageToAPI,
  isoTimestamp,
  type StoredInteractionMetadata,
} from './serializers.js'

const MAX_VITEST_WAIT_TIMEOUT_MS = 10_000

function normalizeWaitTimeout(timeout: number): number {
  if (process.env['KIMAKI_VITEST'] === '1') {
    return Math.min(timeout, MAX_VITEST_WAIT_TIMEOUT_MS)
  }
  return timeout
}

function collectComponentText({
  components,
  lines,
}: {
  components: unknown[]
  lines: string[]
}): void {
  for (const component of components) {
    if (!component || typeof component !== 'object') {
      continue
    }
    if (!('type' in component) || typeof component.type !== 'number') {
      continue
    }
    if (component.type === ComponentType.Separator) {
      lines.push('---')
      continue
    }
    // Components V2 media, in the order the message places it.
    if (component.type === ComponentType.MediaGallery && 'items' in component && Array.isArray(component.items)) {
      for (const item of component.items) lines.push(`[media: ${item?.media?.url ?? ''}]`)
      continue
    }
    if (component.type === ComponentType.File && 'file' in component && component.file && typeof component.file === 'object') {
      lines.push(`[file: ${'url' in component.file ? String(component.file.url) : ''}]`)
      continue
    }
    if (
      'content' in component &&
      typeof component.content === 'string' &&
      component.content
    ) {
      lines.push(component.content)
    }
    if ('components' in component && Array.isArray(component.components)) {
      collectComponentText({ components: component.components, lines })
    }
  }
}

export function getMessageVisibleText(message: {
  content?: string | null
  components?: readonly unknown[] | null
}): string {
  const lines: string[] = []
  if (message.content) {
    lines.push(message.content)
  }
  if (message.components) {
    collectComponentText({ components: [...message.components], lines })
  }
  return lines.join('\n')
}

export type DigitalDiscordChannelOption = {
  id?: string
  name: string
  type: ChannelType
  topic?: string
  parentId?: string
}

export type DigitalDiscordGuildOption = {
  id?: string
  name?: string
  ownerId?: string
  channels?: DigitalDiscordChannelOption[]
}

export interface DigitalDiscordOptions {
  guild?: DigitalDiscordGuildOption
  // Multi-guild support: seed multiple guilds, each with its own channels.
  // If both guild and guilds are provided, guilds takes precedence.
  guilds?: DigitalDiscordGuildOption[]
  channels?: DigitalDiscordChannelOption[]
  users?: Array<{
    id?: string
    username: string
    bot?: boolean
  }>
  botUser?: {
    id?: string
    username?: string
  }
  botToken?: string
  // Database URL. Defaults to in-memory (file::memory:?cache=shared).
  // Pass a file: URL (e.g. "file:./test.db") for persistent storage.
  dbUrl?: string
  // Override the gateway URL returned by GET /gateway/bot.
  // Useful when a proxy sits between the client and this server.
  gatewayUrlOverride?: string
  // Act as kimaki's gateway-proxy: only `clientId:secret` tokens registered
  // with authorizeGatewayClient() connect, READY and events are filtered to
  // their guilds, and REST routes follow rest_proxy.rs (fail closed). A
  // botToken containing ':' is authorized for every seeded guild. Message and
  // thread events for a registered client with no connection are buffered and
  // replayed after its next READY, like the proxy's offline buffer.
  gatewayProxy?: boolean
  // Start a voice server: gateway op 4 joins get VOICE_SERVER_UPDATE and
  // @discordjs/voice can connect and send audio, recorded as opus frames
  // (getVoiceStreams). Needs the openssl CLI for the wss:// certificate.
  voice?: boolean
}

export type { VoiceStream }

export type DigitalDiscordCommandOption = {
  name: string
  type: number
  value?: string | number | boolean
  options?: DigitalDiscordCommandOption[]
}

export type DigitalDiscordSelectOption = {
  values: string[]
}

export type DigitalDiscordModalField = {
  customId: string
  value: string
}

type SelectComponentType =
  | ComponentType.StringSelect
  | ComponentType.UserSelect
  | ComponentType.RoleSelect
  | ComponentType.MentionableSelect
  | ComponentType.ChannelSelect

// String values of the options (and nested subcommand options) of these types.
function commandOptionValues({ options, types }: { options: DigitalDiscordCommandOption[]; types: number[] }): string[] {
  return options.flatMap((option) => [
    ...(types.includes(option.type) && typeof option.value === 'string' ? [option.value] : []),
    ...commandOptionValues({ options: option.options ?? [], types }),
  ])
}

export type DigitalDiscordMessagePredicate = (message: APIMessage) => boolean
export type DigitalDiscordThreadPredicate = (thread: APIChannel) => boolean
export type DigitalDiscordTypingEvent = TypingEventRecord

type DigitalDiscordInteractionEvent = {
  timestamp: number
  channelId: string
  interactionType: InteractionType
  componentType?: ComponentType
  values?: string[]
}

const THREAD_TYPES: number[] = [ChannelType.PublicThread, ChannelType.PrivateThread, ChannelType.AnnouncementThread]

// Discord's permission integer with every permission set.
const ALL_PERMISSIONS = '1099511627775'
const INTERACTION_TOKEN_BYTES = 32

function compareSnowflakeDesc(a: string, b: string): number {
  try {
    const aSnowflake = BigInt(a)
    const bSnowflake = BigInt(b)
    if (aSnowflake > bSnowflake) {
      return -1
    }
    if (aSnowflake < bSnowflake) {
      return 1
    }
    return 0
  } catch {
    return b.localeCompare(a)
  }
}

export class DigitalDiscord {
  prisma: PrismaClient
  botToken: string
  botUserId: string
  // First guild ID for backward compatibility
  guildId: string
  // All guild IDs when using multi-guild mode
  guildIds: string[]

  private server: ServerComponents | null = null
  private options: DigitalDiscordOptions
  // gatewayProxy mode: client token -> authorized guild IDs.
  private gatewayClients = new Map<string, Set<string>>()
  private seeded = false
  private voiceServer: DiscordVoiceServer | null = null
  private interactionEvents: DigitalDiscordInteractionEvent[] = []

  constructor(options: DigitalDiscordOptions = {}) {
    this.options = options
    this.prisma = createPrismaClient(options.dbUrl)
    this.botUserId = options.botUser?.id ?? generateSnowflake()
    // Shaped like a real bot token: the first segment is base64(application id),
    // so clients that derive the app ID from the token work against the twin.
    this.botToken = options.botToken ?? `${Buffer.from(this.botUserId).toString('base64')}.twin.fake-bot-token`

    if (options.guilds && options.guilds.length > 0) {
      this.guildIds = options.guilds.map((g) => g.id ?? generateSnowflake())
      this.guildId = this.guildIds[0] ?? generateSnowflake()
    } else {
      this.guildId = options.guild?.id ?? generateSnowflake()
      this.guildIds = [this.guildId]
    }
  }

  get port(): number {
    return this.server?.port ?? 0
  }

  get restUrl(): string {
    return `http://127.0.0.1:${this.port}/api`
  }

  get gatewayUrl(): string {
    return `ws://127.0.0.1:${this.port}/gateway`
  }

  async start(): Promise<void> {
    await this.prisma.$executeRawUnsafe('PRAGMA busy_timeout = 5000')
    await this.prisma.$executeRawUnsafe('PRAGMA journal_mode = WAL')

    // Apply migrations by pushing schema to in-memory DB
    // For libsql :memory:, we use Prisma's $executeRawUnsafe with the schema SQL
    await this.applySchema()

    if (!this.seeded) {
      await this.seed()
      this.seeded = true
    }

    if (this.options.gatewayProxy && this.botToken.includes(':')) {
      this.authorizeGatewayClient({ token: this.botToken, guildIds: this.guildIds })
    }
    if (this.options.voice && !this.voiceServer) {
      this.voiceServer = new DiscordVoiceServer()
      await this.voiceServer.start()
    }
    this.server = createServer({
      voice: this.voiceServer ?? undefined,
      prisma: this.prisma,
      botUserId: this.botUserId,
      gatewayProxy: Boolean(this.options.gatewayProxy),
      authorize: (token) => {
        if (!this.options.gatewayProxy) return token === this.botToken ? null : false
        return this.gatewayClients.get(token) ?? false
      },
      loadGatewayState: () => this.loadGatewayState(),
      gatewayUrlOverride: this.options.gatewayUrlOverride,
      ...(this.options.gatewayProxy && { offlineClients: () => this.gatewayClients.entries() }),
    })

    const port = await startServer(this.server)
    this.server.port = port
  }

  async stop(): Promise<void> {
    if (this.server) {
      await stopServer(this.server)
      this.server = null
    }
    await this.voiceServer?.stop()
    this.voiceServer = null
  }

  // --- Voice (needs the `voice` option) ---

  private requireVoice(): DiscordVoiceServer {
    if (!this.voiceServer) throw new Error('DigitalDiscord was started without the voice option')
    return this.voiceServer
  }

  // Trust the self-signed wss:// certificate of the voice server in this process.
  trustVoiceCertificate(): void {
    this.requireVoice().trustCertificate()
  }

  getVoiceStreams({ channelId, userId }: { channelId?: string; userId?: string } = {}): VoiceStream[] {
    return this.requireVoice().streams.filter((stream) => {
      return (!channelId || stream.channelId === channelId) && (!userId || stream.userId === userId)
    })
  }

  // Resolves with the first finished audio stream that matches: Speaking is
  // off and no opus frame arrived for 200ms (UDP can trail the Speaking message).
  async waitForVoiceStream({
    channelId,
    userId,
    timeout = 10000,
  }: { channelId?: string; userId?: string; timeout?: number } = {}): Promise<VoiceStream> {
    const effectiveTimeout = normalizeWaitTimeout(timeout)
    const start = Date.now()
    while (Date.now() - start < effectiveTimeout) {
      const stream = this.getVoiceStreams({ channelId, userId }).find((candidate) => {
        return !candidate.speaking && candidate.opusPackets.length > 0 && Date.now() - candidate.lastPacketAt > 200
      })
      if (stream) return stream
      await new Promise((resolve) => setTimeout(resolve, 50))
    }
    throw new Error(`Timed out waiting for a voice stream in ${channelId ?? 'any channel'}`)
  }

  // A user in a voice channel speaks: the bot receives Speaking and the opus frames.
  async speakInVoice(input: { guildId: string; channelId: string; userId: string; opusPackets: readonly Buffer[]; intervalMs?: number }): Promise<void> {
    await this.requireVoice().speak(input)
  }

  // A user joins a voice channel (channelId) or leaves voice (null).
  async setUserVoiceChannel({
    userId,
    guildId,
    channelId,
    selfMute = false,
    selfDeaf = false,
  }: { userId: string; guildId: string; channelId: string | null; selfMute?: boolean; selfDeaf?: boolean }): Promise<void> {
    if (!this.server) throw new Error('DigitalDiscord is not started')
    this.server.gateway.setVoiceState({ guildId, channelId, userId, sessionId: `user-${userId}`, selfMute, selfDeaf })
  }

  // gatewayProxy mode: what the website's OAuth callback does (a
  // gateway_clients row). The client can connect from now on.
  authorizeGatewayClient({ token, guildIds }: { token: string; guildIds: readonly string[] }): void {
    const guilds = this.gatewayClients.get(token) ?? new Set<string>()
    for (const guildId of guildIds) guilds.add(guildId)
    this.gatewayClients.set(token, guilds)
  }

  // gatewayProxy mode: the proxy forgets the client, like a restart whose
  // database sync failed. REST answers 401 until authorizeGatewayClient() again.
  revokeGatewayClient({ token }: { token: string }): void {
    this.gatewayClients.delete(token)
  }

  // --- Scoped accessors ---

  channel(channelId: string): ChannelScope {
    return new ChannelScope({ discord: this, channelId })
  }

  thread(threadId: string): ChannelScope {
    return new ChannelScope({ discord: this, channelId: threadId })
  }

  // --- State queries ---

  async getFirstNonBotUserId(): Promise<string | null> {
    const firstUser = await this.prisma.user.findFirst({
      where: { bot: false },
      orderBy: { id: 'asc' },
    })
    if (!firstUser) {
      return null
    }
    return firstUser.id
  }

  // Non-thread channels of a guild in Discord's order: position, then ID.
  async getGuildChannels({ guildId = this.guildId }: { guildId?: string } = {}): Promise<APIChannel[]> {
    const channels = await this.prisma.channel.findMany({
      where: {
        guildId,
        type: { notIn: [ChannelType.PublicThread, ChannelType.PrivateThread, ChannelType.AnnouncementThread] },
      },
      orderBy: [{ position: 'asc' }, { id: 'asc' }],
    })
    return channels.map(channelToAPI)
  }

  getTypingEvents({
    channelId,
  }: {
    channelId?: string
  } = {}): DigitalDiscordTypingEvent[] {
    if (!this.server) {
      throw new Error('Server not started')
    }
    const allEvents = this.server.typingEvents
    if (!channelId) {
      return [...allEvents]
    }
    return allEvents.filter((event) => {
      return event.channelId === channelId
    })
  }

  clearTypingEvents({
    channelId,
  }: {
    channelId?: string
  } = {}): void {
    if (!this.server) {
      throw new Error('Server not started')
    }
    if (!channelId) {
      this.server.typingEvents.splice(0, this.server.typingEvents.length)
      return
    }
    const filtered = this.server.typingEvents.filter((event) => {
      return event.channelId !== channelId
    })
    this.server.typingEvents.splice(0, this.server.typingEvents.length, ...filtered)
  }

  getInteractionEvents({
    channelId,
  }: {
    channelId?: string
  } = {}): DigitalDiscordInteractionEvent[] {
    if (!channelId) {
      return [...this.interactionEvents]
    }
    return this.interactionEvents.filter((event) => {
      return event.channelId === channelId
    })
  }

  clearInteractionEvents({
    channelId,
  }: {
    channelId?: string
  } = {}): void {
    if (!channelId) {
      this.interactionEvents.splice(0, this.interactionEvents.length)
      return
    }
    const filtered = this.interactionEvents.filter((event) => {
      return event.channelId !== channelId
    })
    this.interactionEvents.splice(0, this.interactionEvents.length, ...filtered)
  }

  // --- Test utilities ---

  async simulateUserMessage({
    channelId,
    userId,
    content,
    embeds,
    attachments,
    messageReference,
    type = MessageType.Default,
    flags = 0,
    nonce,
    mentions = [],
    mentionEveryone = false,
    mentionRoles = [],
  }: {
    channelId: string
    userId: string
    content: string
    embeds?: APIEmbed[]
    attachments?: APIAttachment[]
    messageReference?: APIMessageReference
    type?: MessageType
    // e.g. MessageFlags.IsVoiceMessage
    flags?: number
    // Echoed in MESSAGE_CREATE, like the nonce a Discord client sends.
    nonce?: string
    // Discord's mentions, mention_everyone and mention_roles. Discord
    // computes them from the text; the test passes what it expects.
    mentions?: APIUser[]
    mentionEveryone?: boolean
    mentionRoles?: string[]
  }): Promise<APIMessage> {
    if (!this.server) {
      throw new Error('Server not started')
    }
    const messageId = generateSnowflake()
    await this.prisma.message.create({
      data: {
        id: messageId,
        channelId,
        authorId: userId,
        type,
        flags,
        nonce: nonce ?? null,
        content,
        embeds: JSON.stringify(embeds ?? []),
        attachments: JSON.stringify(attachments ?? []),
        mentions: JSON.stringify(mentions),
        mentionEveryone,
        mentionRoles: JSON.stringify(mentionRoles),
        messageReference: messageReference
          ? JSON.stringify(messageReference)
          : null,
      },
    })
    await this.prisma.channel.update({
      where: { id: channelId },
      data: {
        lastMessageId: messageId,
        messageCount: { increment: 1 },
        totalMessageSent: { increment: 1 },
      },
    })
    const dbMessage = await this.prisma.message.findUniqueOrThrow({
      where: { id: messageId },
    })
    const author = await this.prisma.user.findUniqueOrThrow({
      where: { id: userId },
    })
    const channel = await this.prisma.channel.findUnique({
      where: { id: channelId },
    })
    const guildId = channel?.guildId ?? undefined
    const member = guildId
      ? await this.prisma.guildMember.findUnique({
          where: { guildId_userId: { guildId, userId } },
          include: { user: true },
        })
      : null
    const apiMessage = messageToAPI(
      dbMessage,
      author,
      guildId,
      member ?? undefined,
    )
    this.server.gateway.broadcastMessageCreate(apiMessage, guildId ?? '')
    return apiMessage
  }

  // A user renames a thread in the Discord UI: THREAD_UPDATE, then a
  // CHANNEL_NAME_CHANGE system message whose content is the new name.
  async simulateThreadRename({
    channelId,
    userId,
    name,
  }: {
    channelId: string
    userId: string
    name: string
  }): Promise<APIMessage> {
    if (!this.server) {
      throw new Error('Server not started')
    }
    const updated = await this.prisma.channel.update({
      where: { id: channelId },
      data: { name },
    })
    this.server.gateway.broadcast(GatewayDispatchEvents.ThreadUpdate, channelToAPI(updated))
    return this.simulateUserMessage({
      channelId,
      userId,
      content: name,
      type: MessageType.ChannelNameChange,
    })
  }

  // A user deletes a channel in the Discord UI: CHANNEL_DELETE, then REST
  // calls for it answer 404 Unknown Channel. Like Discord, its threads go
  // with it (THREAD_DELETE) and the channels of a deleted category stay,
  // without a category (CHANNEL_UPDATE).
  async simulateChannelDelete({ channelId }: { channelId: string }): Promise<void> {
    if (!this.server) {
      throw new Error('Server not started')
    }
    const gateway = this.server.gateway
    for (const child of await this.prisma.channel.findMany({ where: { parentId: channelId } })) {
      if (THREAD_TYPES.includes(child.type)) {
        await this.prisma.channel.delete({ where: { id: child.id } })
        gateway.broadcast(GatewayDispatchEvents.ThreadDelete, { id: child.id, guild_id: child.guildId, parent_id: child.parentId, type: child.type })
        continue
      }
      const moved = await this.prisma.channel.update({ where: { id: child.id }, data: { parentId: null } })
      gateway.broadcast(GatewayDispatchEvents.ChannelUpdate, channelToAPI(moved))
    }
    const channel = await this.prisma.channel.delete({ where: { id: channelId } })
    gateway.broadcast(GatewayDispatchEvents.ChannelDelete, channelToAPI(channel))
  }

  // A user adds or removes a unicode emoji reaction in the Discord UI.
  async simulateUserReaction({
    channelId,
    messageId,
    userId,
    emoji,
    remove = false,
  }: { channelId: string; messageId: string; userId: string; emoji: string; remove?: boolean }): Promise<void> {
    if (!this.server) throw new Error('Server not started')
    await setReaction({ prisma: this.prisma, gateway: this.server.gateway, channelId, messageId, userId, emoji, on: !remove })
  }

  // A user pins or unpins a message in the Discord UI.
  async simulateUserPin({ channelId, messageId, userId, pinned }: { channelId: string; messageId: string; userId: string; pinned: boolean }): Promise<void> {
    if (!this.server) throw new Error('Server not started')
    await pinMessage({ prisma: this.prisma, gateway: this.server.gateway, channelId, messageId, userId, pinned })
  }

  // A user starts a thread from a message in the Discord UI.
  async simulateUserThreadFromMessage({ channelId, messageId, userId, name }: { channelId: string; messageId: string; userId: string; name: string }): Promise<APIChannel> {
    if (!this.server) throw new Error('Server not started')
    const channel = await this.prisma.channel.findUniqueOrThrow({ where: { id: channelId } })
    return startThreadFromMessage({ prisma: this.prisma, gateway: this.server.gateway, channel, messageId, userId, name })
  }

  // A user archives or unarchives a thread in the Discord UI.
  async simulateThreadArchive({ channelId, archived }: { channelId: string; archived: boolean }): Promise<APIChannel> {
    if (!this.server) throw new Error('Server not started')
    const thread = await this.prisma.channel.update({ where: { id: channelId }, data: { archived, archiveTimestamp: new Date() } })
    const apiThread = channelToAPI(thread)
    this.server.gateway.broadcast(GatewayDispatchEvents.ThreadUpdate, apiThread)
    return apiThread
  }

  // A user joins or leaves a thread. Returns false when nothing changed.
  async simulateThreadMember({ channelId, userId, joined }: { channelId: string; userId: string; joined: boolean }): Promise<boolean> {
    if (!this.server) throw new Error('Server not started')
    return setThreadMember({ prisma: this.prisma, gateway: this.server.gateway, channelId, userId, joined })
  }

  // A user joins or leaves the guild: GUILD_MEMBER_ADD or GUILD_MEMBER_REMOVE.
  async addGuildMember({ guildId = this.guildId, userId }: { guildId?: string; userId: string }): Promise<void> {
    if (!this.server) throw new Error('Server not started')
    const key = { guildId_userId: { guildId, userId } }
    if (await this.prisma.guildMember.findUnique({ where: key })) return
    const member = await this.prisma.guildMember.create({ data: { guildId, userId }, include: { user: true } })
    this.server.gateway.broadcast(GatewayDispatchEvents.GuildMemberAdd, { ...memberToAPI(member), guild_id: guildId })
  }

  async removeGuildMember({ guildId = this.guildId, userId }: { guildId?: string; userId: string }): Promise<void> {
    if (!this.server) throw new Error('Server not started')
    const key = { guildId_userId: { guildId, userId } }
    const member = await this.prisma.guildMember.findUnique({ where: key, include: { user: true } })
    if (!member) return
    await this.prisma.guildMember.delete({ where: key })
    this.server.gateway.broadcast(GatewayDispatchEvents.GuildMemberRemove, { guild_id: guildId, user: userToAPI(member.user) })
  }

  // Roles, like Server Settings > Roles: GUILD_ROLE_CREATE, UPDATE and DELETE.
  async createRole({
    guildId = this.guildId,
    name,
    color = 0,
    permissions = '0',
    mentionable = false,
  }: { guildId?: string; name: string; color?: number; permissions?: string; mentionable?: boolean }): Promise<APIRole> {
    if (!this.server) throw new Error('Server not started')
    const top = await this.prisma.role.aggregate({ where: { guildId }, _max: { position: true } })
    const role = await this.prisma.role.create({
      data: { id: generateSnowflake(), guildId, name, color, permissions, mentionable, position: (top._max.position ?? 0) + 1 },
    })
    const apiRole = roleToAPI(role)
    this.server.gateway.broadcast(GatewayDispatchEvents.GuildRoleCreate, { guild_id: guildId, role: apiRole })
    return apiRole
  }

  async updateRole({
    guildId = this.guildId,
    roleId,
    name,
    color,
    permissions,
    mentionable,
  }: { guildId?: string; roleId: string; name?: string; color?: number; permissions?: string; mentionable?: boolean }): Promise<APIRole> {
    if (!this.server) throw new Error('Server not started')
    const role = await this.prisma.role.update({
      where: { id: roleId, guildId },
      data: {
        ...(name !== undefined && { name }),
        ...(color !== undefined && { color }),
        ...(permissions !== undefined && { permissions }),
        ...(mentionable !== undefined && { mentionable }),
      },
    })
    const apiRole = roleToAPI(role)
    this.server.gateway.broadcast(GatewayDispatchEvents.GuildRoleUpdate, { guild_id: guildId, role: apiRole })
    return apiRole
  }

  // Like Discord, members who had the role lose it (GUILD_MEMBER_UPDATE).
  async deleteRole({ guildId = this.guildId, roleId }: { guildId?: string; roleId: string }): Promise<void> {
    if (!this.server) throw new Error('Server not started')
    await this.prisma.role.delete({ where: { id: roleId, guildId } })
    for (const member of await this.prisma.guildMember.findMany({ where: { guildId } })) {
      const roles = JSON.parse(member.roles) as string[]
      if (!roles.includes(roleId)) continue
      await this.setMemberRoles({ guildId, userId: member.userId, roles: roles.filter((role) => role !== roleId) })
    }
    this.server.gateway.broadcast(GatewayDispatchEvents.GuildRoleDelete, { guild_id: guildId, role_id: roleId })
  }

  // Sets a member's roles: GUILD_MEMBER_UPDATE.
  async setMemberRoles({ guildId = this.guildId, userId, roles }: { guildId?: string; userId: string; roles: string[] }): Promise<void> {
    if (!this.server) throw new Error('Server not started')
    const member = await this.prisma.guildMember.update({
      where: { guildId_userId: { guildId, userId } },
      data: { roles: JSON.stringify([...new Set(roles)]) },
      include: { user: true },
    })
    this.server.gateway.broadcast(GatewayDispatchEvents.GuildMemberUpdate, { ...memberToAPI(member), guild_id: guildId })
  }

  async simulateUserMessageEdit({
    messageId,
    channelId,
    content,
  }: {
    messageId: string
    channelId: string
    content: string
  }): Promise<APIMessage> {
    if (!this.server) {
      throw new Error('Server not started')
    }
    const existing = await this.prisma.message.findUnique({
      where: { id: messageId },
    })
    if (!existing) {
      throw new Error(`Message ${messageId} not found`)
    }
    if (existing.channelId !== channelId) {
      throw new Error(`Message ${messageId} is not in channel ${channelId}`)
    }
    await this.prisma.message.update({
      where: { id: messageId },
      data: { content, editedTimestamp: new Date() },
    })
    const dbMessage = await this.prisma.message.findUniqueOrThrow({
      where: { id: messageId },
    })
    const author = await this.prisma.user.findUniqueOrThrow({
      where: { id: dbMessage.authorId },
    })
    const channel = await this.prisma.channel.findUnique({
      where: { id: channelId },
    })
    const guildId = channel?.guildId ?? undefined
    const member = guildId
      ? await this.prisma.guildMember.findUnique({
          where: { guildId_userId: { guildId, userId: dbMessage.authorId } },
          include: { user: true },
        })
      : null
    const apiMessage = messageToAPI(
      dbMessage,
      author,
      guildId,
      member ?? undefined,
    )
    this.server.gateway.broadcast(GatewayDispatchEvents.MessageUpdate, {
      ...apiMessage,
      guild_id: guildId ?? '',
    })
    return apiMessage
  }

  async simulateUserMessageDelete({
    messageId,
    channelId,
  }: {
    messageId: string
    channelId: string
  }): Promise<void> {
    if (!this.server) {
      throw new Error('Server not started')
    }
    const existing = await this.prisma.message.findUnique({
      where: { id: messageId },
    })
    if (!existing) {
      throw new Error(`Message ${messageId} not found`)
    }
    if (existing.channelId !== channelId) {
      throw new Error(`Message ${messageId} is not in channel ${channelId}`)
    }

    const channel = await this.prisma.channel.findUnique({
      where: { id: channelId },
    })
    const guildId = channel?.guildId ?? undefined

    await this.prisma.message.delete({ where: { id: messageId } })
    await this.prisma.channel.update({
      where: { id: channelId },
      data: { messageCount: { decrement: 1 } },
    })
    this.server.gateway.broadcast(GatewayDispatchEvents.MessageDelete, {
      id: messageId,
      channel_id: channelId,
      guild_id: guildId ?? '',
    })
  }

  async simulateInteraction({
    type,
    channelId,
    userId,
    data,
    guildId,
    messageId,
  }: {
    type: InteractionType
    channelId: string
    userId: string
    data?: Record<string, unknown>
    guildId?: string
    messageId?: string
  }): Promise<{ id: string; token: string }> {
    if (!this.server) {
      throw new Error('Server not started')
    }
    const interactionId = generateSnowflake()
    // Random like Discord's: the token is the only credential its callback
    // and webhook routes accept.
    const interactionToken = crypto.randomBytes(INTERACTION_TOKEN_BYTES).toString('base64url')
    const channel = await this.prisma.channel.findUnique({
      where: { id: channelId },
    })
    const resolvedGuildId = guildId ?? channel?.guildId ?? this.guildId
    const user = await this.prisma.user.findUniqueOrThrow({
      where: { id: userId },
    })
    const commandName = type === InteractionType.ApplicationCommand && typeof data?.['name'] === 'string' ? data['name'] : undefined
    const metadata: StoredInteractionMetadata = {
      id: interactionId,
      type,
      user: userToAPI(user),
      ...(commandName && { name: commandName }),
      ...(messageId && { interacted_message_id: messageId }),
    }

    // Pre-create the InteractionResponse row so the callback endpoint can find it
    await this.prisma.interactionResponse.create({
      data: {
        interactionId,
        interactionToken,
        applicationId: this.botUserId,
        channelId,
        type: 0, // placeholder, updated when callback is received
        messageId: messageId ?? null,
        acknowledged: false,
        metadata: JSON.stringify(metadata),
      },
    })

    // Build the INTERACTION_CREATE gateway payload
    const member = await this.prisma.guildMember.findUnique({
      where: { guildId_userId: { guildId: resolvedGuildId, userId } },
      include: { user: true },
    })

    let messageData: APIMessage | undefined = undefined
    if (messageId) {
      const msg = await this.prisma.message.findUniqueOrThrow({
        where: { id: messageId },
      })
      const msgAuthor = await this.prisma.user.findUniqueOrThrow({
        where: { id: msg.authorId },
      })
      const msgMember = resolvedGuildId
        ? await this.prisma.guildMember.findUnique({
            where: {
              guildId_userId: {
                guildId: resolvedGuildId,
                userId: msg.authorId,
              },
            },
            include: { user: true },
          })
        : null
      messageData = messageToAPI(
        msg,
        msgAuthor,
        resolvedGuildId,
        msgMember ?? undefined,
      )
    }

    const componentType = (() => {
      if (type !== InteractionType.MessageComponent || !data) {
        return undefined
      }
      const raw = data['component_type']
      if (typeof raw !== 'number') {
        return undefined
      }
      return raw as ComponentType
    })()
    const values = (() => {
      if (!data) {
        return undefined
      }
      const raw = data['values']
      if (!Array.isArray(raw)) {
        return undefined
      }
      return raw.filter((item): item is string => {
        return typeof item === 'string'
      })
    })()
    this.interactionEvents.push({
      timestamp: Date.now(),
      channelId,
      interactionType: type,
      componentType,
      values,
    })
    if (this.interactionEvents.length > 5_000) {
      this.interactionEvents.splice(0, this.interactionEvents.length - 5_000)
    }

    // APIInteraction is a discriminated union keyed by `type` -- the concrete
    // variant is only known at runtime, so `as APIInteraction` is justified
    const interactionPayload = {
      id: interactionId,
      application_id: this.botUserId,
      type,
      data: data ?? {},
      guild_id: resolvedGuildId,
      channel_id: channelId,
      channel: channel ? channelToAPI(channel) : undefined,
      message: messageData,
      member: member
        ? {
            user: userToAPI(member.user),
            nick: member.nick ?? undefined,
            roles: JSON.parse(member.roles) as string[],
            joined_at: isoTimestamp(member.joinedAt),
            deaf: member.deaf,
            mute: member.mute,
            flags: 0,
            permissions: member.permissions ?? ALL_PERMISSIONS,
          }
        : undefined,
      token: interactionToken,
      version: 1,
      app_permissions: ALL_PERMISSIONS,
      locale: 'en-US',
      guild_locale: 'en-US',
      entitlements: [],
      authorizing_integration_owners: {},
      context: 0,
      attachment_size_limit: 26214400,
    } as unknown as APIInteraction

    this.server.gateway.broadcast(
      GatewayDispatchEvents.InteractionCreate,
      interactionPayload,
    )

    return { id: interactionId, token: interactionToken }
  }

  async simulateSlashCommand({
    channelId,
    userId,
    name,
    commandId,
    options,
    guildId,
    attachments = [],
  }: {
    channelId: string
    userId: string
    name: string
    commandId?: string
    options?: DigitalDiscordCommandOption[]
    guildId?: string
    // The files of attachment options, whose values are these attachment IDs.
    attachments?: APIAttachment[]
  }): Promise<{ id: string; token: string }> {
    // Resolve the registered command ID by name so guild.commands.fetch()
    // works when the bot looks up the command description at runtime.
    // Prefer guild-scoped command over global to avoid returning a global ID
    // that would 404 on the guild commands GET endpoint.
    const resolvedCommandId = await (async () => {
      if (commandId) {
        return commandId
      }
      const resolvedGuildId = guildId ?? this.guildId
      const guildCmd = await this.prisma.applicationCommand.findFirst({
        where: {
          applicationId: this.botUserId,
          name,
          guildId: resolvedGuildId,
        },
      })
      if (guildCmd) {
        return guildCmd.id
      }
      const globalCmd = await this.prisma.applicationCommand.findFirst({
        where: {
          applicationId: this.botUserId,
          name,
          guildId: null,
        },
      })
      return globalCmd?.id ?? generateSnowflake()
    })()

    // Like Discord: user, role, mentionable, channel and attachment options
    // carry IDs as values and the objects in data.resolved.
    const values = (types: ApplicationCommandOptionType[]) => commandOptionValues({ options: options ?? [], types })
    const attachmentIds = new Set(values([ApplicationCommandOptionType.Attachment]))
    const files = attachments.filter((attachment) => attachmentIds.has(attachment.id))
    const resolved = {
      ...(await this.resolveIds({
        guildId: guildId ?? (await this.channelGuildId(channelId)),
        users: values([ApplicationCommandOptionType.User, ApplicationCommandOptionType.Mentionable]),
        roles: values([ApplicationCommandOptionType.Role, ApplicationCommandOptionType.Mentionable]),
        channels: values([ApplicationCommandOptionType.Channel]),
      })),
      ...(files.length > 0 && { attachments: Object.fromEntries(files.map((file) => [file.id, file])) }),
    }

    return this.simulateInteraction({
      type: InteractionType.ApplicationCommand,
      channelId,
      userId,
      guildId,
      data: {
        id: resolvedCommandId,
        name,
        type: 1,
        ...(options && options.length > 0 ? { options } : {}),
        ...(Object.keys(resolved).length > 0 && { resolved }),
      },
    })
  }

  private async channelGuildId(channelId: string): Promise<string> {
    const channel = await this.prisma.channel.findUnique({ where: { id: channelId } })
    return channel?.guildId ?? this.guildId
  }

  // Discord's data.resolved for picked IDs. Only objects of the interaction's
  // guild resolve, like on Discord.
  private async resolveIds({ guildId, users = [], roles = [], channels = [] }: { guildId: string; users?: string[]; roles?: string[]; channels?: string[] }) {
    const members = users.length > 0
      ? await this.prisma.guildMember.findMany({ where: { guildId, userId: { in: users } }, include: { user: true } })
      : []
    const roleRows = roles.length > 0 ? await this.prisma.role.findMany({ where: { guildId, id: { in: roles } } }) : []
    const channelRows = channels.length > 0 ? await this.prisma.channel.findMany({ where: { guildId, id: { in: channels } } }) : []
    return {
      ...(members.length > 0 && {
        users: Object.fromEntries(members.map((member) => [member.userId, userToAPI(member.user)])),
        members: Object.fromEntries(members.map((member) => {
          const { user: _user, ...rest } = memberToAPI(member)
          return [member.userId, { ...rest, permissions: member.permissions ?? ALL_PERMISSIONS }]
        })),
      }),
      ...(roleRows.length > 0 && { roles: Object.fromEntries(roleRows.map((role) => [role.id, roleToAPI(role)])) }),
      ...(channelRows.length > 0 && {
        channels: Object.fromEntries(channelRows.map((row) => [row.id, { ...channelToAPI(row), permissions: ALL_PERMISSIONS }])),
      }),
    }
  }

  // Slash commands the bot registered, ordered by name. Guild commands by
  // default; pass guildId: null for global commands.
  async getRegisteredCommands({
    guildId = this.guildId,
  }: { guildId?: string | null } = {}): Promise<
    Array<{ id: string; name: string; description: string; options: unknown[]; default_member_permissions: string | null }>
  > {
    const commands = await this.prisma.applicationCommand.findMany({
      where: { applicationId: this.botUserId, guildId },
      orderBy: { name: 'asc' },
    })
    return commands.map((command) => {
      return {
        id: command.id,
        name: command.name,
        description: command.description,
        options: JSON.parse(command.options) as unknown[],
        default_member_permissions: command.defaultMemberPermissions,
      }
    })
  }

  // Discord's 3 second window to acknowledge closes: the interaction becomes
  // unknown (10062) to its callback and webhook routes. Returns false when it
  // was acknowledged already, which keeps it alive like on Discord.
  async expireInteraction(interactionId: string): Promise<boolean> {
    const expired = await this.prisma.interactionResponse.updateMany({
      where: { interactionId, acknowledged: false },
      data: { createdAt: new Date(0) },
    })
    return expired.count > 0
  }

  // Autocomplete for one option of a slash command: `focused` names the
  // option being typed. Resolves with the choices the bot responded with.
  async simulateAutocomplete({
    channelId,
    userId,
    name,
    options,
    focused,
    guildId,
    timeout = 10_000,
  }: {
    channelId: string
    userId: string
    name: string
    options: DigitalDiscordCommandOption[]
    focused: string
    guildId?: string
    timeout?: number
  }): Promise<Array<{ name: string; value: string | number }>> {
    const resolvedGuildId = guildId ?? this.guildId
    const command = await this.prisma.applicationCommand.findFirst({
      where: { applicationId: this.botUserId, name, guildId: resolvedGuildId },
    })
    const { id } = await this.simulateInteraction({
      type: InteractionType.ApplicationCommandAutocomplete,
      channelId,
      userId,
      guildId,
      data: {
        id: command?.id ?? generateSnowflake(),
        name,
        type: 1,
        options: options.map((option) => {
          return option.name === focused ? { ...option, focused: true } : option
        }),
      },
    })
    const effectiveTimeout = normalizeWaitTimeout(timeout)
    const start = Date.now()
    while (Date.now() - start < effectiveTimeout) {
      const response = await this.prisma.interactionResponse.findUnique({
        where: { interactionId: id },
      })
      if (response?.acknowledged) {
        const data = response.data
          ? (JSON.parse(response.data) as { choices?: Array<{ name: string; value: string | number }> })
          : {}
        return data.choices ?? []
      }
      await new Promise((resolve) => {
        setTimeout(resolve, 50)
      })
    }
    throw new Error(`Timed out waiting for autocomplete response of /${name}`)
  }

  async simulateButtonClick({
    channelId,
    userId,
    messageId,
    customId,
    guildId,
  }: {
    channelId: string
    userId: string
    messageId: string
    customId: string
    guildId?: string
  }): Promise<{ id: string; token: string }> {
    return this.simulateInteraction({
      type: InteractionType.MessageComponent,
      channelId,
      userId,
      guildId,
      messageId,
      data: {
        custom_id: customId,
        component_type: ComponentType.Button,
      },
    })
  }

  async simulateSelectMenu({
    channelId,
    userId,
    messageId,
    customId,
    values,
    guildId,
    componentType = ComponentType.StringSelect,
  }: {
    channelId: string
    userId: string
    messageId: string
    customId: string
    values: string[]
    guildId?: string
    componentType?: SelectComponentType
  }): Promise<{ id: string; token: string }> {
    // User, role, mentionable and channel selects carry the picked objects
    // in data.resolved, like Discord.
    const picked = (types: ComponentType[]) => (types.includes(componentType) ? values : [])
    const resolved = componentType === ComponentType.StringSelect
      ? {}
      : await this.resolveIds({
          guildId: guildId ?? (await this.channelGuildId(channelId)),
          users: picked([ComponentType.UserSelect, ComponentType.MentionableSelect]),
          roles: picked([ComponentType.RoleSelect, ComponentType.MentionableSelect]),
          channels: picked([ComponentType.ChannelSelect]),
        })
    return this.simulateInteraction({
      type: InteractionType.MessageComponent,
      channelId,
      userId,
      guildId,
      messageId,
      data: {
        custom_id: customId,
        component_type: componentType,
        values,
        ...(Object.keys(resolved).length > 0 && { resolved }),
      },
    })
  }

  async simulateModalSubmit({
    channelId,
    userId,
    customId,
    fields,
    guildId,
    messageId,
    files = [],
  }: {
    channelId: string
    userId: string
    customId: string
    fields: DigitalDiscordModalField[]
    guildId?: string
    // Set when the modal was opened from a message component: Discord then
    // includes that message, so the bot can update it.
    messageId?: string
    files?: Array<{ customId: string; attachments: APIAttachment[] }>
  }): Promise<{ id: string; token: string }> {
    const components: unknown[] = fields.map((field) => {
      return {
        type: 1,
        components: [
          {
            type: 4,
            custom_id: field.customId,
            value: field.value,
          },
        ],
      }
    })
    components.push(...files.map((field) => ({ type: ComponentType.Label, component: {
      type: ComponentType.FileUpload, custom_id: field.customId, values: field.attachments.map((attachment) => attachment.id),
    } })))

    return this.simulateInteraction({
      type: InteractionType.ModalSubmit,
      channelId,
      userId,
      guildId,
      messageId,
      data: {
        custom_id: customId,
        components,
        resolved: { attachments: Object.fromEntries(files.flatMap((field) => field.attachments.map((attachment) => [attachment.id, attachment]))) },
      },
    })
  }



  // --- Internal ---

  private async applySchema(): Promise<void> {
    // Read the generated schema.sql (created by `pnpm generate:sql` from
    // schema.prisma via prisma db push + sqlite3 .schema). This avoids
    // hand-writing CREATE TABLE statements that can drift from the prisma schema.
    // src/ is always shipped in the package, so ../src/schema.sql works from
    // both src/ (dev with tsx) and dist/ (built with tsc).
    const __dirname = path.dirname(url.fileURLToPath(import.meta.url))
    const schemaPath = path.resolve(__dirname, '../src/schema.sql')

    const sql = fs.readFileSync(schemaPath, 'utf-8')

    // Same parsing approach as kimaki/src/migrations.ts schemaStatements():
    // 1. Split on semicolons into statements
    // 2. Strip per-line SQL comments within each statement
    // 3. Filter out empty and sqlite_sequence statements
    // 4. Make CREATE INDEX idempotent with IF NOT EXISTS
    const statements = sql
      .split(';')
      .map((s) =>
        s
          .split('\n')
          .filter((line) => !line.trimStart().startsWith('--'))
          .join('\n')
          .trim(),
      )
      .filter(
        (s) =>
          s.length > 0 &&
          !/^CREATE\s+TABLE\s+["']?sqlite_sequence["']?\s*\(/i.test(s),
      )
      .map((s) =>
        s
          .replace(
            /^CREATE\s+UNIQUE\s+INDEX\b(?!\s+IF)/i,
            'CREATE UNIQUE INDEX IF NOT EXISTS',
          )
          .replace(/^CREATE\s+INDEX\b(?!\s+IF)/i, 'CREATE INDEX IF NOT EXISTS'),
      )

    for (const statement of statements) {
      await this.prisma.$executeRawUnsafe(statement)
    }
  }

  private async seed(): Promise<void> {
    const opts = this.options

    // Create bot user
    await this.prisma.user.create({
      data: {
        id: this.botUserId,
        username: opts.botUser?.username ?? 'TestBot',
        bot: true,
        globalName: opts.botUser?.username ?? 'TestBot',
      },
    })

    // Create additional users first (needed for guild membership)
    const userIds: string[] = []
    for (const userOpts of opts.users ?? []) {
      const userId = userOpts.id ?? generateSnowflake()
      userIds.push(userId)
      await this.prisma.user.create({
        data: {
          id: userId,
          username: userOpts.username,
          bot: userOpts.bot ?? false,
          globalName: userOpts.username,
        },
      })
    }

    // Build the list of guilds to seed
    const guildConfigs: Array<{ id: string; config: DigitalDiscordGuildOption }> = (() => {
      if (opts.guilds && opts.guilds.length > 0) {
        return this.guildIds.map((id, i) => ({ id, config: opts.guilds![i] ?? {} }))
      }
      return [{ id: this.guildId, config: opts.guild ?? {} }]
    })()

    for (const { id: guildId, config: guildConfig } of guildConfigs) {
      const ownerId = guildConfig.ownerId ?? generateSnowflake()
      await this.prisma.guild.create({
        data: {
          id: guildId,
          name: guildConfig.name ?? 'Test Server',
          ownerId,
        },
      })

      // Create @everyone role
      await this.prisma.role.create({
        data: {
          id: guildId,
          guildId,
          name: '@everyone',
          permissions: '1071698660929',
          position: 0,
        },
      })

      // Add bot as guild member
      await this.prisma.guildMember.create({
        data: { guildId, userId: this.botUserId },
      })

      // Add all users as members of each guild
      for (const userId of userIds) {
        await this.prisma.guildMember.create({
          data: { guildId, userId },
        })
      }

      // Create channels for this guild (from per-guild channels or top-level channels)
      const channels = guildConfig.channels ?? (guildId === this.guildId ? (opts.channels ?? []) : [])
      for (const chOpts of channels) {
        await this.prisma.channel.create({
          data: {
            id: chOpts.id ?? generateSnowflake(),
            guildId,
            type: chOpts.type,
            name: chOpts.name,
            topic: chOpts.topic,
            parentId: chOpts.parentId,
          },
        })
      }
    }
  }

  private async loadGatewayState(): Promise<GatewayState> {
    const botUser = await this.prisma.user.findUniqueOrThrow({
      where: { id: this.botUserId },
    })

    const guilds = await this.prisma.guild.findMany({
      include: {
        roles: true,
        members: { include: { user: true } },
        channels: true,
      },
    })

    return {
      botUser: userToAPI(botUser),
      guilds: guilds.map((guild) => ({
        id: guild.id,
        apiGuild: guildToAPI(guild),
        joinedAt: isoTimestamp(guild.createdAt),
        members: guild.members.map(memberToAPI),
        channels: guild.channels.map(channelToAPI),
      })),
    }
  }
}

// Scoped accessor returned by discord.channel(id) and discord.thread(id).
// Binds a channelId so every method operates on that target without repeating it.
export class ChannelScope {
  private readonly discord: DigitalDiscord
  readonly channelId: string

  constructor({
    discord,
    channelId,
  }: {
    discord: DigitalDiscord
    channelId: string
  }) {
    this.discord = discord
    this.channelId = channelId
  }

  user(userId: string): ScopedUserActor {
    return new ScopedUserActor({
      discord: this.discord,
      channelId: this.channelId,
      userId,
    })
  }

  bot(): ScopedUserActor {
    return this.user(this.discord.botUserId)
  }

  /**
   * Returns a markdown-like textual representation of all messages in this
   * channel/thread. Useful for inline snapshots in tests so both agents and
   * humans can see what happened in Discord at a glance.
   *
   * Format:
   *   --- from: user (Username)
   *   message content
   *   --- from: assistant (BotName)
   *   reply content
   *   [reactions: ⏳, 👍 2]
   *   [typing]
   *
   * @param deterministicFooters - When true (default), replaces non-deterministic
   *   values in footer lines (duration like "2m 30s" and context tokens like
   *   "410k tok") with stable placeholders ("Ns" and "Nk tok") so inline snapshots don't
   *   break across runs. Footer lines are detected by starting with "*" and
   *   containing "⋅".
   * @param showTyping - When true, interleaves [typing] markers at the
   *   chronological position of typing indicator POST calls. Defaults to false
   *   so existing snapshots are not affected.
   * @param showInteractions - When true, interleaves interaction markers like
   *   [user clicks button] and [user selects dropdown: value] at the
   *   chronological position of interaction events. Defaults to false so
   *   existing snapshots are not affected.
   * @param showReplies - When true, a reply starts with a
   *   `[reply to Username: first words]` line naming the message it replies
   *   to. Defaults to false so existing snapshots are not affected.
   */
  async text({ deterministicFooters = true, showTyping = false, showInteractions = false, showReplies = false }: { deterministicFooters?: boolean; showTyping?: boolean; showInteractions?: boolean; showReplies?: boolean } = {}): Promise<string> {
    const messages = await this.getMessages()

    // Build timeline entries: messages + optional typing events
    type TimelineEntry =
      | { kind: 'message'; ts: number; msg: APIMessage }
      | { kind: 'typing'; ts: number }
      | { kind: 'interaction'; ts: number; event: DigitalDiscordInteractionEvent }

    const timeline: TimelineEntry[] = messages.map((msg) => {
      return {
        kind: 'message' as const,
        ts: new Date(msg.timestamp).getTime(),
        msg,
      }
    })

    if (showTyping) {
      const typingEvents = this.discord.getTypingEvents({ channelId: this.channelId })
      for (const evt of typingEvents) {
        timeline.push({ kind: 'typing' as const, ts: evt.timestamp })
      }
    }

    if (showInteractions) {
      const interactionEvents = this.discord.getInteractionEvents({
        channelId: this.channelId,
      })
      for (const event of interactionEvents) {
        timeline.push({
          kind: 'interaction' as const,
          ts: event.timestamp,
          event,
        })
      }
    }

    if (showTyping || showInteractions) {
      timeline.sort((a, b) => {
        return a.ts - b.ts
      })
    }

    const lines: string[] = []
    // Track last author to skip repeated --- from: headers for consecutive
    // messages from the same user, matching how Discord groups messages.
    let lastAuthorId: string | null = null
    for (const entry of timeline) {
      if (entry.kind === 'typing') {
        lines.push('[bot typing]')
        continue
      }
      if (entry.kind === 'interaction') {
        const label = (() => {
          if (
            entry.event.interactionType === InteractionType.MessageComponent &&
            entry.event.componentType === ComponentType.Button
          ) {
            return '[user clicks button]'
          }
          if (
            entry.event.interactionType === InteractionType.MessageComponent &&
            entry.event.componentType === ComponentType.StringSelect
          ) {
            const selectedValues = (entry.event.values || []).join(', ')
            if (!selectedValues) {
              return '[user selects dropdown]'
            }
            return `[user selects dropdown: ${selectedValues}]`
          }
          if (entry.event.interactionType === InteractionType.ModalSubmit) {
            return '[user submits modal]'
          }
          return '[user interaction]'
        })()
        lines.push(label)
        continue
      }
      const msg = entry.msg
      const role = msg.author.bot ? 'assistant' : 'user'
      if (msg.author.id !== lastAuthorId) {
        lines.push(`--- from: ${role} (${msg.author.username})`)
      }
      lastAuthorId = msg.author.id
      if (msg.type === MessageType.ChannelNameChange) {
        lines.push(`[renamed thread to: ${msg.content}]`)
        continue
      }
      if (msg.type === MessageType.ChannelPinnedMessage) {
        lines.push('[pinned a message]')
        continue
      }
      // A deferred interaction reply that no edit or follow-up filled in yet.
      if ((msg.flags ?? 0) & MessageFlags.Loading) {
        lines.push('[bot is thinking]')
        continue
      }
      const referenceId = msg.message_reference?.message_id
      if (showReplies && referenceId) {
        const target = messages.find((candidate) => candidate.id === referenceId)
        const preview = target ? getMessageVisibleText(target).replace(/\s+/g, ' ').slice(0, 40) : ''
        lines.push(target ? `[reply to ${target.author.username}: ${preview}]` : '[reply to unknown message]')
      }
      const visibleText = getMessageVisibleText(msg)
      if (visibleText) {
        let content = visibleText
        // Footer lines look like: -# *project ⋅ main ⋅ <1s ⋅ 20k tok ⋅ model-name*
        // Replace duration and context tokens with stable placeholders.
        const footerBody = content.startsWith('-# ')
          ? content.slice(3)
          : content.startsWith('> ')
            ? content.slice(2)
            : content
        if (deterministicFooters && footerBody.startsWith('*') && footerBody.includes('⋅') && !footerBody.startsWith('*using ')) {
          content = content
            .replace(/<1s/g, 'Ns')
            .replace(/\b\d+m\s+\d+s\b/g, 'Ns')
            .replace(/\b\d+s\b/g, 'Ns')
            .replace(/\b\d+m\b/g, 'Ns')
            .replace(/\b\d+k tok\b/g, 'Nk tok')
        }
        lines.push(content)
      }
      const embeds = msg.embeds ?? []
      for (const embed of embeds) {
        // Escape quotes/newlines in titles so snapshots stay clean
        const safeTitle = embed.title ? JSON.stringify(embed.title).slice(1, -1) : ''
        const label = safeTitle ? `embed: "${safeTitle}"` : 'embed'
        lines.push(`[${label}]`)
      }
      const attachments = msg.attachments ?? []
      for (const attachment of attachments) {
        lines.push(`[attachment: ${attachment.filename}]`)
      }
      // Like the chips under a Discord message: each emoji, with its count when more than one user reacted.
      const reactions = (msg.reactions ?? []).map((reaction) => `${reaction.emoji.name}${reaction.count > 1 ? ` ${reaction.count}` : ''}`)
      if (reactions.length > 0) lines.push(`[reactions: ${reactions.join(', ')}]`)
    }
    return lines.join('\n')
  }

  async getMessages(): Promise<APIMessage[]> {
    const channel = await this.discord.prisma.channel.findUnique({
      where: { id: this.channelId },
    })
    const messages = await this.discord.prisma.message.findMany({
      where: { channelId: this.channelId },
      orderBy: [{ timestamp: 'asc' }, { id: 'asc' }],
    })
    const result: APIMessage[] = []
    // For threads created from a message, prepend the starter message
    // (it lives in the parent channel, not in the thread's own messages)
    if (channel?.starterMessageId) {
      const starterMsg = await this.discord.prisma.message.findUnique({
        where: { id: channel.starterMessageId },
      })
      if (starterMsg && !messages.some((m) => { return m.id === starterMsg.id })) {
        const starterAuthor = await this.discord.prisma.user.findUniqueOrThrow({
          where: { id: starterMsg.authorId },
        })
        result.push(messageToAPI(starterMsg, starterAuthor, channel.guildId ?? undefined))
      }
    }
    for (const msg of messages) {
      const author = await this.discord.prisma.user.findUniqueOrThrow({
        where: { id: msg.authorId },
      })
      result.push(
        messageToAPI(msg, author, channel?.guildId ?? undefined),
      )
    }
    return withReactions({ prisma: this.discord.prisma, messages: result, viewerId: this.discord.botUserId })
  }

  getTypingEvents(): DigitalDiscordTypingEvent[] {
    return this.discord.getTypingEvents({ channelId: this.channelId })
  }

  clearTypingEvents(): void {
    this.discord.clearTypingEvents({ channelId: this.channelId })
  }

  async waitForTypingEvent({
    timeout = 10000,
    afterTimestamp = 0,
  }: {
    timeout?: number
    afterTimestamp?: number
  } = {}): Promise<DigitalDiscordTypingEvent> {
    const effectiveTimeout = normalizeWaitTimeout(timeout)
    const start = Date.now()
    while (Date.now() - start < effectiveTimeout) {
      const event = this.getTypingEvents().find((entry) => {
        return entry.timestamp > afterTimestamp
      })
      if (event) {
        return event
      }
      await new Promise((resolve) => {
        setTimeout(resolve, 50)
      })
    }
    throw new Error(
      `Timed out waiting for typing event in channel ${this.channelId}`,
    )
  }

  async waitForTypingToStop({
    timeout = 12000,
    idleMs = 8500,
    afterTimestamp,
  }: {
    timeout?: number
    idleMs?: number
    afterTimestamp?: number
  } = {}): Promise<void> {
    const effectiveTimeout = normalizeWaitTimeout(timeout)
    const start = Date.now()
    const baselineTimestamp = afterTimestamp ?? start
    while (Date.now() - start < effectiveTimeout) {
      const latestTypingTimestamp = this.getTypingEvents()
        .filter((entry) => {
          return entry.timestamp >= baselineTimestamp
        })
        .map((entry) => {
          return entry.timestamp
        })
        .sort((a, b) => {
          return b - a
        })[0] ?? baselineTimestamp

      if (Date.now() - latestTypingTimestamp >= idleMs) {
        return
      }

      await new Promise((resolve) => {
        setTimeout(resolve, 50)
      })
    }

    throw new Error(
      `Timed out waiting for typing to stop in channel ${this.channelId}`,
    )
  }

  async getChannel(): Promise<APIChannel | null> {
    const channel = await this.discord.prisma.channel.findUnique({
      where: { id: this.channelId },
    })
    if (!channel) {
      return null
    }
    return channelToAPI(channel)
  }

  async getThreads(): Promise<APIChannel[]> {
    const threads = await this.discord.prisma.channel.findMany({
      where: {
        parentId: this.channelId,
        type: {
          in: [
            ChannelType.PublicThread,
            ChannelType.PrivateThread,
            ChannelType.AnnouncementThread,
          ],
        },
      },
    })
    return threads.map(channelToAPI)
  }

  // User IDs of thread members, in join order.
  async getMemberIds(): Promise<string[]> {
    const members = await this.discord.prisma.threadMember.findMany({
      where: { channelId: this.channelId },
      orderBy: { joinedAt: 'asc' },
    })
    return members.map((member) => member.userId)
  }

  async waitForMessage({
    timeout = 10000,
    predicate,
  }: {
    timeout?: number
    predicate?: DigitalDiscordMessagePredicate
  } = {}): Promise<APIMessage> {
    const effectiveTimeout = normalizeWaitTimeout(timeout)
    const start = Date.now()
    while (Date.now() - start < effectiveTimeout) {
      const messages = await this.getMessages()
      const matchedMessage = [...messages]
        .reverse()
        .find((message) => {
          if (!predicate) {
            return true
          }
          return predicate(message)
        })
      if (matchedMessage) {
        return matchedMessage
      }
      await new Promise((resolve) => {
        setTimeout(resolve, 50)
      })
    }
    throw new Error(
      `Timed out waiting for message in channel ${this.channelId}`,
    )
  }

  // Waits until the bot has reacted with `emoji` on a message: the one with `messageId`,
  // else one whose content includes `text`, else any.
  async waitForBotReaction({ emoji, messageId, text, timeout = 10000 }: { emoji: string; messageId?: string; text?: string; timeout?: number }): Promise<APIMessage> {
    return this.waitForMessage({
      timeout,
      predicate: (message) =>
        (messageId === undefined || message.id === messageId) &&
        (text === undefined || message.content.includes(text)) &&
        (message.reactions ?? []).some((reaction) => reaction.me && reaction.emoji.name === emoji),
    })
  }

  async waitForBotReply({ timeout = 10000 }: { timeout?: number } = {}): Promise<APIMessage> {
    return this.waitForMessage({
      timeout,
      predicate: (message) => {
        return message.author.id === this.discord.botUserId
      },
    })
  }

  async waitForThread({
    timeout = 10000,
    predicate,
  }: {
    timeout?: number
    predicate?: DigitalDiscordThreadPredicate
  } = {}): Promise<APIChannel> {
    const effectiveTimeout = normalizeWaitTimeout(timeout)
    const start = Date.now()
    while (Date.now() - start < effectiveTimeout) {
      const threads = await this.getThreads()
      const matchedThreads = predicate
        ? threads.filter((thread) => {
            return predicate(thread)
          })
        : threads
      if (matchedThreads.length > 0) {
        const newestThread = [...matchedThreads].sort((a, b) => {
          return compareSnowflakeDesc(a.id, b.id)
        })[0]
        if (newestThread) {
          return newestThread
        }
      }
      await new Promise((resolve) => {
        setTimeout(resolve, 50)
      })
    }
    throw new Error(
      `Timed out waiting for thread in channel ${this.channelId}`,
    )
  }

  async getInteractionResponse(interactionId: string): Promise<{
    interactionId: string
    interactionToken: string
    applicationId: string
    channelId: string
    type: number
    messageId: string | null
    data: string | null
    acknowledged: boolean
  } | null> {
    return this.discord.prisma.interactionResponse.findUnique({
      where: { interactionId },
    })
  }

  async waitForInteractionAck({
    interactionId,
    timeout = 10000,
  }: {
    interactionId: string
    timeout?: number
  }): Promise<{
    interactionId: string
    interactionToken: string
    type: number
    messageId: string | null
    acknowledged: boolean
  }> {
    const effectiveTimeout = normalizeWaitTimeout(timeout)
    const start = Date.now()
    while (Date.now() - start < effectiveTimeout) {
      const response =
        await this.discord.prisma.interactionResponse.findUnique({
          where: { interactionId },
        })
      if (response?.acknowledged) {
        return response
      }
      await new Promise((resolve) => {
        setTimeout(resolve, 50)
      })
    }
    throw new Error(
      `Timed out waiting for interaction response ${interactionId}`,
    )
  }
}

// User actor scoped to a specific channel/thread.
// Returned by discord.channel(id).user(userId) or discord.thread(id).user(userId).
export class ScopedUserActor {
  private readonly discord: DigitalDiscord
  private readonly channelId: string
  private readonly userId: string

  constructor({
    discord,
    channelId,
    userId,
  }: {
    discord: DigitalDiscord
    channelId: string
    userId: string
  }) {
    this.discord = discord
    this.channelId = channelId
    this.userId = userId
  }

  // The user joins this voice channel (VOICE_STATE_UPDATE to the guild).
  async joinVoice(): Promise<void> {
    await this.setVoice(this.channelId)
  }

  async leaveVoice(): Promise<void> {
    await this.setVoice(null)
  }

  // The user speaks in this voice channel (call joinVoice() first, like a real user).
  // `intervalMs` paces the opus frames; 20 is real time.
  async speak({ opusPackets, intervalMs }: { opusPackets: readonly Buffer[]; intervalMs?: number }): Promise<void> {
    const channel = await this.discord.prisma.channel.findUniqueOrThrow({ where: { id: this.channelId } })
    if (!channel.guildId) throw new Error(`Channel ${this.channelId} is not in a guild`)
    await this.discord.speakInVoice({ guildId: channel.guildId, channelId: this.channelId, userId: this.userId, opusPackets, intervalMs })
  }

  private async setVoice(channelId: string | null): Promise<void> {
    const channel = await this.discord.prisma.channel.findUniqueOrThrow({ where: { id: this.channelId } })
    if (!channel.guildId) throw new Error(`Channel ${this.channelId} is not in a guild`)
    await this.discord.setUserVoiceChannel({ userId: this.userId, guildId: channel.guildId, channelId })
  }

  async sendMessage({
    content,
    embeds,
    attachments,
    messageReference,
  }: {
    content: string
    embeds?: APIEmbed[]
    attachments?: APIAttachment[]
    messageReference?: APIMessageReference
  }) {
    return this.discord.simulateUserMessage({
      channelId: this.channelId,
      userId: this.userId,
      content,
      embeds,
      attachments,
      messageReference,
    })
  }

  /**
   * Send a voice message (audio attachment with content_type: audio/ogg).
   * The attachment URL is fake — tests using deterministic transcription
   * bypass the fetch entirely. Content defaults to empty string since
   * real Discord voice messages have no text body.
   */
  async sendVoiceMessage({
    content,
    url = 'https://fake-cdn.discord.test/voice-message.ogg',
    contentType = 'audio/ogg',
    filename = 'voice-message.ogg',
  }: { content?: string; url?: string; contentType?: string; filename?: string } = {}) {
    return this.sendMessage({
      content: content ?? '',
      attachments: [
        {
          id: generateSnowflake(),
          filename,
          content_type: contentType,
          size: 1024,
          url,
          proxy_url: url,
        },
      ],
    })
  }

  async editMessage({
    messageId,
    content,
  }: {
    messageId: string
    content: string
  }) {
    return this.discord.simulateUserMessageEdit({
      messageId,
      channelId: this.channelId,
      content,
    })
  }

  async deleteMessage({ messageId }: { messageId: string }) {
    return this.discord.simulateUserMessageDelete({
      messageId,
      channelId: this.channelId,
    })
  }

  async react({ messageId, emoji, remove }: { messageId: string; emoji: string; remove?: boolean }) {
    return this.discord.simulateUserReaction({ channelId: this.channelId, messageId, userId: this.userId, emoji, remove })
  }

  async pinMessage({ messageId, pinned = true }: { messageId: string; pinned?: boolean }) {
    return this.discord.simulateUserPin({ channelId: this.channelId, messageId, userId: this.userId, pinned })
  }

  async startThread({ messageId, name }: { messageId: string; name: string }) {
    return this.discord.simulateUserThreadFromMessage({ channelId: this.channelId, messageId, userId: this.userId, name })
  }

  // Join or leave this thread.
  async joinThread() {
    return this.discord.simulateThreadMember({ channelId: this.channelId, userId: this.userId, joined: true })
  }

  async leaveThread() {
    return this.discord.simulateThreadMember({ channelId: this.channelId, userId: this.userId, joined: false })
  }

  // Rename this thread from the Discord UI (posts a CHANNEL_NAME_CHANGE message).
  async renameThread({ name }: { name: string }) {
    return this.discord.simulateThreadRename({
      channelId: this.channelId,
      userId: this.userId,
      name,
    })
  }

  async runSlashCommand({
    name,
    commandId,
    options,
    guildId,
  }: {
    name: string
    commandId?: string
    options?: DigitalDiscordCommandOption[]
    guildId?: string
  }) {
    return this.discord.simulateSlashCommand({
      channelId: this.channelId,
      userId: this.userId,
      name,
      commandId,
      options,
      guildId,
    })
  }

  async autocomplete({
    name,
    options,
    focused,
    guildId,
  }: {
    name: string
    options: DigitalDiscordCommandOption[]
    focused: string
    guildId?: string
  }) {
    return this.discord.simulateAutocomplete({
      channelId: this.channelId,
      userId: this.userId,
      name,
      options,
      focused,
      guildId,
    })
  }

  async clickButton({
    messageId,
    customId,
    guildId,
  }: {
    messageId: string
    customId: string
    guildId?: string
  }) {
    return this.discord.simulateButtonClick({
      channelId: this.channelId,
      userId: this.userId,
      messageId,
      customId,
      guildId,
    })
  }

  async selectMenu({
    messageId,
    customId,
    values,
    guildId,
    componentType,
  }: {
    messageId: string
    customId: string
    values: string[]
    guildId?: string
    componentType?: SelectComponentType
  }) {
    return this.discord.simulateSelectMenu({
      channelId: this.channelId,
      userId: this.userId,
      messageId,
      customId,
      values,
      guildId,
      componentType,
    })
  }

  async submitModal({
    customId,
    fields,
    guildId,
    messageId,
    files,
  }: {
    customId: string
    fields: DigitalDiscordModalField[]
    guildId?: string
    messageId?: string
    files?: Array<{ customId: string; attachments: APIAttachment[] }>
  }) {
    return this.discord.simulateModalSubmit({
      channelId: this.channelId,
      userId: this.userId,
      customId,
      fields,
      guildId,
      messageId,
      files,
    })
  }
}

export { DiscordGateway } from './gateway.js'
export { generateSnowflake } from './snowflake.js'
export type { GatewayState } from './gateway.js'
export { resolveRouteScope } from './server.js'
export type { RouteScope } from './server.js'
