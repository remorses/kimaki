// What every interaction handler shares: the route table types each feature
// exports, where an interaction happens (project channel, session thread),
// who sent it, and the error and autocomplete replies. Feature files import
// this module, never slash-commands.ts, which only combines their tables.
//
//   feature file ─▶ InteractionRoutes { commands, buttons, selects, modals }
//   slash-commands.ts ─▶ one name lookup per command, one prefix lookup per component kind

import {
  ChannelType,
  MessageFlags,
  type AutocompleteInteraction,
  type ButtonInteraction,
  type ChatInputCommandInteraction,
  type MessageComponentInteraction,
  type ModalSubmitInteraction,
  type RESTPostAPIChatInputApplicationCommandsJSONBody,
  type StringSelectMenuInteraction,
} from 'discord.js'

import { isCoordinatorChannel, projectOf, workingDirectory, type Author, type Bot, type Conversation } from './bot.ts'
import { ConfigError, DiscordError } from './errors.ts'
import { formatError, SILENT_MESSAGE_FLAGS } from './format-parts.ts'
import { createLogger } from './logger.ts'
import { formatEchoReply } from './queue.ts'

const logger = createLogger('COMMANDS')

// --- Route tables

export type InteractionHandler<I> = (bot: Bot, interaction: I) => Promise<unknown>

export type SlashCommand = {
  // A SlashCommandBuilder (or its JSON) whose name is the table key.
  definition: { toJSON(): RESTPostAPIChatInputApplicationCommandsJSONBody }
  run: InteractionHandler<ChatInputCommandInteraction>
  autocomplete?: InteractionHandler<AutocompleteInteraction>
}

// One feature's interactions. Component tables are keyed by custom ID prefix.
export type InteractionRoutes = {
  // Only the server owner or an administrator may use any of these (bot-wide secrets).
  admin?: boolean
  commands?: Readonly<Record<string, SlashCommand>>
  buttons?: Readonly<Record<string, InteractionHandler<ButtonInteraction>>>
  selects?: Readonly<Record<string, InteractionHandler<StringSelectMenuInteraction>>>
  modals?: Readonly<Record<string, InteractionHandler<ModalSubmitInteraction>>>
}

// --- Context

// Where an interaction happens: the project channel and, in a session
// thread or a coordinator channel, that conversation and its root session.
export type InteractionTarget = {
  channelId: string
  directory: string
  conversation: Conversation | null
  sessionId: string | null
  projectDirectory: string
}

export function authorOf(interaction: { user: { id: string; username: string } }): Author {
  return { id: interaction.user.id, username: interaction.user.username }
}

export async function resolveProjectTarget(bot: Bot, channelId: string | null): Promise<Error | Omit<InteractionTarget, 'directory'>> {
  if (!channelId) return new ConfigError({ reason: 'This command can only be used in a channel' })
  const channel = await bot.discord.channels
    .fetch(channelId)
    .catch((cause) => new DiscordError({ operation: `fetch channel ${channelId}`, cause }))
  if (channel instanceof Error) return channel
  const thread = channel?.isThread() && channel.type !== ChannelType.AnnouncementThread ? channel : null
  const projectChannelId = thread ? thread.parentId : channel?.type === ChannelType.GuildText ? channel.id : null
  if (!projectChannelId) return new ConfigError({ reason: 'This command can only be used in text channels or threads' })
  const row = await projectOf(bot, projectChannelId)
  if (row instanceof Error) return row
  if (!row) return new ConfigError({ reason: 'This channel is not configured with a project directory' })
  // A coordinator channel is the conversation of its root session. With coordinator mode off its binding is ignored, like in ingress.
  const conversation = thread ?? (channel?.type === ChannelType.GuildText && isCoordinatorChannel(bot, channel.id) && bot.store.getState().roots[channel.id] ? channel : null)
  const sessionId = conversation ? (bot.store.getState().roots[conversation.id] ?? null) : null
  return { channelId: projectChannelId, projectDirectory: row.directory, conversation, sessionId }
}

export async function resolveTarget(bot: Bot, channelId: string | null): Promise<Error | InteractionTarget> {
  const target = await resolveProjectTarget(bot, channelId)
  if (target instanceof Error) return target
  const directory = target.sessionId ? await workingDirectory(bot, { sessionId: target.sessionId, projectDirectory: target.projectDirectory }) : target.projectDirectory
  if (directory instanceof Error) return directory
  return { ...target, directory }
}

export type SessionTarget = InteractionTarget & { conversation: Conversation; sessionId: string }

// The session thread of a command, or null after a reply saying where it works.
export async function sessionTarget(bot: Bot, interaction: ChatInputCommandInteraction): Promise<SessionTarget | null> {
  const target = await resolveTarget(bot, interaction.channelId)
  if (target instanceof Error) {
    await replyError(interaction, target)
    return null
  }
  if (!target.conversation || !target.sessionId) {
    await interaction.reply({ content: 'Use this command in a thread with a Kimaki session', flags: MessageFlags.Ephemeral })
    return null
  }
  return { ...target, conversation: target.conversation, sessionId: target.sessionId }
}

// --- Replies

export async function replyError(
  interaction: ChatInputCommandInteraction | MessageComponentInteraction | ModalSubmitInteraction,
  error: Error,
) {
  logger.error(`interaction ${interaction.id} failed`, error)
  // Config errors are messages for the user, the rest are failures.
  const content = error instanceof ConfigError ? error.message : formatError(error.message)
  if (interaction.deferred || interaction.replied) {
    await interaction.editReply({ content, components: [] }).catch(() => undefined)
    return
  }
  await interaction.reply({ content, flags: MessageFlags.Ephemeral }).catch(() => undefined)
}

// The visible reply stands in for the user message: acks and prompts point at its ID.
export async function replyWithEcho(interaction: ChatInputCommandInteraction, { author, text }: { author: Author; text: string }) {
  await interaction.reply({ content: formatEchoReply({ username: author.username, text }), allowedMentions: { parse: [] }, flags: SILENT_MESSAGE_FLAGS })
  return interaction.fetchReply().catch((e: Error) => e)
}

// Autocomplete choices must never throw; a failed lookup answers with nothing.
export async function respondChoices(
  interaction: AutocompleteInteraction,
  choices: Error | ReadonlyArray<{ name: string; value: string }>,
): Promise<void> {
  if (choices instanceof Error) logger.warn(`autocomplete /${interaction.commandName}`, choices)
  const list = choices instanceof Error ? [] : choices.slice(0, 25)
  await interaction.respond(list.map((choice) => ({ name: choice.name.slice(0, 100), value: choice.value.slice(0, 100) }))).catch(() => undefined)
}
