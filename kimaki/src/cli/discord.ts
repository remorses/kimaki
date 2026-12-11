// Discord-facing commands: agent UI (buttons, upload requests) through the
// running bot, plus thread/user lookups and uploads with the saved bot token.

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { ChannelType } from 'discord-api-types/v10'
import { wrapJsonSchema, type Goke } from 'goke'

import dedent from 'string-dedent'

import { callBot } from '../lock-server.ts'
import { action, DATA_DIR_HELP, dataDirOrDefault, discordApi, fail, isThread, parseTarget, printRows, SESSION_HELP, targetOrEnv } from './shared.ts'

// From an agent shell the bot waits for this shell's tool line, so the UI posts after it.
function agentShell() {
  return { fromShell: Boolean(process.env['OPENCODE_SESSION_ID']), toolCall: process.env['KIMAKI_TOOL_CALL'] }
}

// The model reads this after `kimaki buttons`. Text it believes it wrote before a
// tool call is sometimes only reasoning (#256), so the bot says if any text was posted.
function buttonsShown({ texted }: { texted: boolean }) {
  const status = texted
    ? 'Your text from this turn is shown in Discord above the buttons. If it does not answer the user and explain the buttons yet, write only what is missing now:'
    : 'This turn has shown NO text in Discord yet: anything you wrote or planned before this command stayed in your reasoning and the user never saw it. Write your full answer now:'
  return dedent`

    Buttons shown in Discord.

    The user cannot see tool calls, command outputs, your reasoning, or subagent and task results. They only see your text.
    ${status}
    - your answer to what the user asked, if anything
    - what was done in this session, including any findings from tool or task outputs that the choice depends on
    - what each button does and its tradeoffs
    Keep it concise. Do not only repeat the button labels. Then stop and wait for the click.

  `
}
// buttons, upload-request
export function registerAgentUiCommands(cli: Goke) {
  cli.command('buttons', 'Show 1-3 action buttons. Explain them in your text')
    .option('--data-dir <path>', DATA_DIR_HELP)
    .option('-s, --session <id>', SESSION_HELP)
    .option('-b, --button <spec>', wrapJsonSchema<string[]>({ type: 'array', items: { type: 'string' }, description: "Repeatable: Label[:white|blue|green|red]" }))
    .action(async (options) => {
      const input = { ...targetOrEnv(options.session), buttons: options.button ?? [], ...agentShell() }
      const result = await callBot({ dataDir: dataDirOrDefault(options.dataDir), route: 'buttons', input })
      if (result instanceof Error) fail(result)
      process.stdout.write(`${buttonsShown({ texted: result.data.texted })}\n`)
    })

  cli.command('upload-request', 'Ask for file uploads; waits up to 6 minutes. Shell timeout must be 10 minutes')
    .option('--data-dir <path>', DATA_DIR_HELP)
    .option('-s, --session <id>', SESSION_HELP)
    .option('-p, --prompt <text>', 'Text above the upload button')
    .option('--max-files <n>', '1 to 10 (default: 5)')
    .action(async (options) => {
      const input = { ...targetOrEnv(options.session), prompt: options.prompt ?? '', maxFiles: Number(options.maxFiles ?? 5), ...agentShell() }
      await action({ route: 'upload-request', dataDir: options.dataDir, input, signal: AbortSignal.timeout(7 * 60_000) })
    })
}

// thread list, thread remove-user, user list, upload-to-discord
export function registerDiscordCommands(cli: Goke) {
  cli.command('thread list', 'List active and optionally archived threads in a channel')
    .option('--data-dir <path>', DATA_DIR_HELP)
    .option('-c, --channel <id>', 'Channel to list')
    .option('--archived', 'Include archived threads')
    .option('--json', 'Output as JSON')
    .action(async (options) => {
      const channelId = options.channel
      if (!channelId) fail(new Error('Pass --channel <id>'))
      const { api } = await discordApi(options.dataDir)
      const channel = await api.channels.get(channelId).catch((error: Error) => error)
      if (channel instanceof Error) fail(channel)
      if (channel.type !== ChannelType.GuildText || !channel.guild_id) fail(new Error('Use a guild text channel'))
      const active = await api.guilds.getActiveThreads(channel.guild_id).catch((error: Error) => error)
      if (active instanceof Error) fail(active)
      const threads = active.threads.filter((thread) => isThread(thread) && thread.parent_id === channelId)
      // Archived threads come in pages of 100, keyed by the last archive timestamp.
      if (options.archived) {
        let before: string | undefined
        do {
          const archived = await api.channels.getArchivedThreads(channelId, 'public', { limit: 100, before }).catch((error: Error) => error)
          if (archived instanceof Error) fail(archived)
          threads.push(...archived.threads)
          const last = archived.threads.at(-1)
          before = archived.has_more && last && isThread(last) ? last.thread_metadata?.archive_timestamp : undefined
        } while (before)
      }
      printRows({ json: options.json, rows: threads, line: (thread) => `${thread.id} ${thread.name}` })
    })

  cli.command('thread remove-user <thread>', 'Remove a user from a thread (thread ID, URL or session ID). Its answers then reach them only through the coordinator')
    .option('--data-dir <path>', DATA_DIR_HELP)
    .option('-u, --user <id>', 'Discord user ID or mention to remove')
    .action(async (thread, options) => {
      if (!options.user) fail(new Error('Pass --user <id>'))
      const target = parseTarget(thread)
      if (target instanceof Error) fail(target)
      await action({ route: 'thread.remove-user', dataDir: options.dataDir, input: { ...target, userId: options.user } })
    })

  cli.command('user list', 'Find Discord users for mentions')
    .option('--data-dir <path>', DATA_DIR_HELP)
    .option('-g, --guild <id>', 'Guild to search')
    .option('-q, --query <text>', 'Name filter')
    .option('--json', 'Output as JSON')
    .action(async (options) => {
      if (!options.guild) fail(new Error('Pass --guild <id>'))
      const { api } = await discordApi(options.dataDir)
      const members = options.query
        ? await api.guilds.searchForMembers(options.guild, { query: options.query, limit: 1000 }).catch((error: Error) => error)
        : await api.guilds.getMembers(options.guild, { limit: 1000 }).catch((error: Error) => error)
      if (members instanceof Error) fail(members)
      const users = members.map((member) => ({ id: member.user.id, username: member.user.username, name: member.nick ?? member.user.global_name }))
      printRows({ json: options.json, rows: users, line: (user) => `${user.id} ${user.username}${user.name ? ` (${user.name})` : ''}` })
    })

  cli.command('upload-to-discord <...files>', 'Attach local files to a session thread or the Kimaki voice channel chat. Pass many files in one call: Discord shows them numbered in argument order, images in one swipeable gallery')
    .option('--data-dir <path>', DATA_DIR_HELP)
    .option('-s, --session <id>', SESSION_HELP)
    .option('-c, --channel <id>', 'Kimaki voice channel to post in (default in voice calls: KIMAKI_CHANNEL_ID)')
    .action(async (files, options) => {
      if (options.session && options.channel) fail(new Error('Use --session or --channel, not both'))
      const target = options.channel ? {} : targetOrEnv(options.session)
      // Voice call shells have no session: KIMAKI_CHANNEL_ID is the voice channel.
      const id = options.channel ?? target.sessionId ?? target.threadId ?? process.env['KIMAKI_CHANNEL_ID']
      if (!id) fail(new Error('Use --session or --channel, or run inside an OpenCode session'))
      const input = { id, files: files.map((file) => ({ path: path.resolve(file), name: path.basename(file) })) }
      // Waits for Discord: big files and a busy thread take longer than the 30s default.
      await action({ route: 'upload', dataDir: options.dataDir, input, signal: AbortSignal.timeout(5 * 60_000) })
    })

  cli.command('diagram <input>', 'Render a Mermaid diagram (file path, or - for stdin) to a light themed PNG. Upload it with upload-to-discord')
    .option('-o, --output <path>', 'PNG file to write (default: input path with .png, or a temp file for stdin)')
    .option('--dark', 'Dark theme instead of light')
    .action(async (input, options) => {
      const source = input === '-' ? await readStdin() : await fs.promises.readFile(input, 'utf8').catch((error: Error) => error)
      if (source instanceof Error) fail(source)
      const { renderDiagram } = await import('../diagram.ts')
      const png = renderDiagram(source, { theme: options.dark ? 'dark' : 'light' })
      if (png instanceof Error) fail(png)
      const output = path.resolve(options.output ?? (input === '-' ? path.join(os.tmpdir(), `kimaki-diagram-${Date.now()}.png`) : input.replace(/(\.\w+)?$/, '.png')))
      const written = await fs.promises.writeFile(output, png).catch((error: Error) => error)
      if (written instanceof Error) fail(written)
      process.stdout.write(`${output}\n`)
    })
}

async function readStdin(): Promise<string> {
  const chunks: Buffer[] = []
  for await (const chunk of process.stdin) chunks.push(Buffer.from(chunk))
  return Buffer.concat(chunks).toString('utf8')
}
