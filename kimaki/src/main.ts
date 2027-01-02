// Bot wiring. Order: lock port (bound by the caller) -> SQLite (migrate) -> OpenCode service and
// Discord login in parallel. Returns a handle so tests can drive the bot
// in-process and stop it cleanly.

import { setTimeout as sleep } from 'node:timers/promises'
import { Client, Events, GatewayIntentBits, Partials } from 'discord.js'
import * as errore from 'errore'

import { createAgentUi } from './agent-ui.ts'
import type { Analytics } from './analytics.ts'
import { oc, type Bot, type WarmupTimers } from './bot.ts'
import { writeDisabledPrompt, type PromptSection } from './builtin-skills.ts'
import { registerChannelSort, SORT_CHANNELS_DELAY_MS } from './channel-sort.ts'
import { openDb } from './db.ts'
import { createEffectsRunner } from './effects.ts'
import { DiscordError } from './errors.ts'
import { createEventLoop, type RunEnded } from './event-loop.ts'
import { GatewayShardingStrategy } from './gateway-shard.ts'
import { createIngress } from './ingress.ts'
import { runLockRoute } from './lock-routes.ts'
import { installShim, type LockServer } from './lock-server.ts'
import { createLogger } from './logger.ts'
import { createAutomationThreads } from './automation-threads.ts'
import { createCoordinatorNotes } from './coordinator.ts'
import { answersKimaki } from './queue.ts'
import { installPluginShim, watchOpencode, type OpencodeEndpoint } from './opencode-server.ts'
import { countUserProjects, defaultMachineName } from './project.ts'
import { createScheduler, systemClock, type Clock } from './scheduler.ts'
import { createEventRecorder, syncSessionTranscript } from './session-events.ts'
import { channelDefaults, createPluginWait, recordBtwMessage, refreshCliContext } from './sessions.ts'
import { createInteractionRegistry, registerSlashCommands } from './slash-commands.ts'
import { createSleepLock } from './sleeps.ts'
import { createBotStore } from './store.ts'
import type { TranscriptionBaseUrls } from './voice.ts'
import { createVoiceCalls, type RealtimeBaseUrls } from './voice-call.ts'

const logger = createLogger('MAIN')
// The close handshake takes ~120ms to Discord and to gateway-proxy.
const DISCORD_CLOSE_WAIT_MS = 500
// Latest user messages read to find a run's prompt: enough to skip notes and prompts sent after the run.
const RUN_PROMPT_CANDIDATES = 10

export type StartBotOptions = {
  dataDir: string
  token: string
  // Credentials.appId; must have a bot_tokens row.
  appId: string
  // --machine-name. Default: defaultMachineName().
  machine?: string
  // Bound by the caller before migration and onboarding; startBot owns it from here.
  lock: LockServer
  // discord.js REST `api` URL: gateway-proxy in gateway mode, the digital twin
  // in tests. The WebSocket URL comes from GET /gateway/bot on that host.
  discordRestUrl?: string | null
  // Registration file of the OpenCode service. Defaults to the XDG state dir.
  opencodeServiceFile?: string
  // Start the service with Service.ensure() when none is running.
  ensureOpencode: boolean
  // Global OpenCode config dir that gets plugins/kimaki/ (opencodeConfigDir()).
  // Required, so no caller writes into the user's real config by accident.
  opencodeConfigDir: string
  // OpenCode's SQLite file (opencodeDbFile()): voice transcription reads the ChatGPT credential from it.
  // Required, so tests never read the developer's real credentials.
  opencodeDbFile: string
  // Command that runs this Kimaki install, for the <dataDir>/bin/kimaki shim agents call.
  // No --data-dir: the shim sets KIMAKI_DATA_DIR, and not every command takes the flag.
  kimakiArgv: readonly string[]
  // Product analytics sink (createAnalytics or disabledAnalytics).
  analytics: Analytics
  // Voice transcription API base URLs; tests point Gemini at a local fake.
  transcriptionBaseUrls?: TranscriptionBaseUrls
  // Voice call WebSocket URLs; tests point OpenAI at a local fake.
  realtimeBaseUrls?: RealtimeBaseUrls
  // The scheduler's only source of time. Tests pass a manual clock.
  clock?: Clock
  // How often due tasks and wakes run; null: never (tests call scheduler.runDueTasks).
  schedulerIntervalMs?: number | null
  autoWorktrees?: boolean
  allowAllUsers?: boolean
  // Built-in skill ids denied in new sessions (builtin-skills.ts).
  disabledSkills?: readonly string[]
  // Static instruction parts left out of new sessions (system-prompt.ts).
  disabledPrompt?: readonly PromptSection[]
  // `--coordinator`: coordinator mode for channels without a /toggle-coordinator choice (ingress.ts). Default: on.
  coordinator?: boolean
  // Default: the plugin's prompt cache warmup windows (plugin/coordinator.ts). Tests pass short ones.
  warmupTimers?: WarmupTimers
  // `--sort-channels`: latest used channels first in this machine's category (channel-sort.ts). Default: off.
  sortChannels?: boolean
  // Default SORT_CHANNELS_DELAY_MS. Tests pass a short one.
  sortChannelsDelayMs?: number
}

export type BotHandle = Bot & {
  lock: LockServer
  // Tests drive scheduling with a manual clock and call this themselves.
  scheduler: { runDueTasks: () => Promise<void> }
  stop: () => Promise<void>
}

async function loginDiscord({ discord, token }: { discord: Client; token: string }): Promise<DiscordError | void> {
  const ready = new Promise<void>((resolve) => discord.once(Events.ClientReady, () => resolve()))
  const login = await discord.login(token).catch((e) => new DiscordError({ operation: 'login', cause: e }))
  if (login instanceof Error) return login
  await ready
}

export async function startBot(options: StartBotOptions): Promise<Error | BotHandle> {
  // Each resource registers its cleanup when acquired; disposal runs in reverse
  // (commands and scheduler first, the db and the lock port last). A startup
  // failure disposes it on return; a started bot moves it into stop().
  await using cleanup = new errore.AsyncDisposableStack()
  const lock = options.lock
  cleanup.defer(() => lock.close())

  const opened = await openDb({ dataDir: options.dataDir, migrate: true })
  if (opened instanceof Error) return opened
  cleanup.defer(() => opened.close())
  const db = opened.db

  const discord = new Client({
    intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildMessages, GatewayIntentBits.MessageContent, GatewayIntentBits.GuildVoiceStates],
    partials: [Partials.Channel, Partials.Message, Partials.User, Partials.ThreadMember],
    ws: { buildStrategy: (manager) => new GatewayShardingStrategy(manager) },
    rest: {
      // discord.js retries a 429 until it passes. Command creates fail fast instead
      // (slash-commands.ts retries later): a full daily create budget would block them for hours.
      rejectOnRateLimit: (data) => data.method.toUpperCase() === 'POST' && data.route.endsWith('/commands'),
      ...(options.discordRestUrl && { api: options.discordRestUrl, version: '10' }),
    },
  })
  // TODO: drop this once @discordjs/rest can keep its token on 401. handleErrors()
  // calls setToken(null) on any 401, and every later request fails with "Expected
  // token to be set" until a restart. One transient 401 (gateway-proxy restarting
  // with an empty client registry) must not kill the bot. Only Client.destroy()
  // may clear it: it sets client.token to null first.
  // https://github.com/discordjs/discord.js/blob/main/packages/rest/src/lib/handlers/Shared.ts
  const setToken = discord.rest.setToken.bind(discord.rest)
  discord.rest.setToken = (token) => {
    // Typed string, but handleErrors() and destroy() pass null.
    if (!token && discord.token !== null) {
      logger.warn('Discord REST answered 401; keeping the bot token for the next request')
      return discord.rest
    }
    return setToken(token)
  }
  // Gateway lifecycle, to debug reconnects that break voice joins or event delivery.
  discord.on(Events.ShardDisconnect, (event, id) => logger.warn(`gateway shard ${id} disconnected with code ${event.code}`))
  discord.on(Events.ShardReconnecting, (id) => logger.warn(`gateway shard ${id} reconnecting`))
  discord.on(Events.ShardResume, (id, replayed) => logger.info(`gateway shard ${id} resumed, ${replayed} events replayed`))
  discord.on(Events.ShardReady, (id) => logger.info(`gateway shard ${id} ready`))
  discord.on(Events.ShardError, (error, id) => logger.warn(`gateway shard ${id} error`, error))
  // TODO: await destroy() fully once gateway-proxy uses Fly's `tls` handler. Fly's `http`
  // handler closes a WebSocket's client TCP ~5s after the proxy closed it, and destroy()
  // waits for that TCP close, so Ctrl+C took 5s. The close frames are exchanged by then.
  cleanup.defer(() => Promise.race([discord.destroy(), sleep(DISCORD_CLOSE_WAIT_MS, undefined, { ref: false })]))
  cleanup.defer(() => options.analytics.flush())
  const store = createBotStore()
  const recorder = createEventRecorder({ dataDir: options.dataDir })
  cleanup.defer(() => recorder.close())
  const effects = createEffectsRunner({
    discord,
    // Viewed effects come from OpenCode events, so `opencode` below is always set by then.
    markViewed: async ({ sessionId, idle, commandAt }) => {
      const prompts = await oc({ opencode }, 'read run prompt', (client) => client.message.list({ sessionID: sessionId, type: 'user', order: 'desc', limit: RUN_PROMPT_CANDIDATES }))
      if (prompts instanceof Error) return prompts
      // A run of another client (TUI, app) stays unread there.
      if (!answersKimaki({ prompts: prompts.data, idle, commandAt })) return
      const result = await oc({ opencode }, 'mark session viewed', (client) => client.session.view({ sessionID: sessionId, idle }))
      if (result instanceof Error) return result
    },
    recordBtwMessage: (input) => recordBtwMessage({ db }, input),
    footerDefaults: (channelId) => channelDefaults({ db, opencode }, channelId),
  })
  cleanup.defer(() => effects.stop())
  const voiceCalls = createVoiceCalls({ opencodeConfigDir: options.opencodeConfigDir })
  const onTranscriptDue = (sessionId: string) => {
    void oc({ opencode }, 'sync transcript', (client) => syncSessionTranscript({ client, dataDir: options.dataDir, sessionId })).then((result) => {
      if (result instanceof Error) logger.warn(`transcript of ${sessionId} not synced`, result)
    })
  }
  const coordinatorNotes = createCoordinatorNotes()
  const onRunEnded = (run: RunEnded) => {
    voiceCalls.runEnded(run)
    coordinatorNotes.runEnded(run)
  }
  const automationThreads = createAutomationThreads({ onRunEnded })
  const eventLoop = createEventLoop({ store, db, discord, effects, recorder, analytics: options.analytics, automationThreads, onRunEnded, onTranscriptDue })
  const loaded = await eventLoop.load()
  if (loaded instanceof Error) return loaded
  // Before the service is used, so a service started by ensure() loads it at once.
  const plugin = await installPluginShim({ configDir: options.opencodeConfigDir })
  if (plugin instanceof Error) return plugin
  const opencode = watchOpencode({
    serviceFile: options.opencodeServiceFile,
    ensure: options.ensureOpencode,
    onConnect: eventLoop.onConnect,
    onEvent: eventLoop.onEvent,
    onDisconnect: eventLoop.onDisconnect,
  })
  cleanup.defer(() => opencode.stop())
  const shim = await installShim({ dataDir: options.dataDir, argv: options.kimakiArgv })
  if (shim instanceof Error) return shim
  const disabledPrompt = await writeDisabledPrompt({ dataDir: options.dataDir, sections: options.disabledPrompt ?? [] })
  if (disabledPrompt instanceof Error) return disabledPrompt
  // The features that non-interaction code reaches through bot.features.
  const agentUi = createAgentUi({ store, eventLoop, opencode })
  cleanup.defer(() => agentUi.stop())
  const ingress = createIngress()
  const bot: Bot = {
    discord,
    db,
    store,
    opencode,
    eventLoop,
    effects,
    analytics: options.analytics,
    clock: options.clock ?? systemClock,
    dataDir: options.dataDir,
    lockPort: lock.port,
    supervised: lock.supervised,
    token: options.token,
    appId: options.appId,
    machine: options.machine ?? defaultMachineName(),
    opencodeDbFile: options.opencodeDbFile,
    transcriptionBaseUrls: options.transcriptionBaseUrls ?? {},
    realtimeBaseUrls: options.realtimeBaseUrls ?? {},
    autoWorktrees: options.autoWorktrees ?? false,
    allowAllUsers: options.allowAllUsers ?? false,
    disabledSkills: options.disabledSkills ?? [],
    disabledPrompt: options.disabledPrompt ?? [],
    coordinatorDefault: options.coordinator ?? true,
    warmupTimers: options.warmupTimers ?? null,
    features: { withSleepLock: createSleepLock(), waitForPlugin: createPluginWait({ opencode }), agentUi, voiceCalls, coordinatorNotes, ingress },
  }
  const scheduler = createScheduler({
    bot,
    intervalMs: options.schedulerIntervalMs === undefined ? 5_000 : options.schedulerIntervalMs,
  })
  cleanup.defer(() => scheduler.stop())
  // The lock server only passes /kimaki/* paths.
  lock.handle((route, input, signal) => runLockRoute(bot, { route: route.slice('/kimaki/'.length), input, signal }))
  // Before login: gateway-proxy replays missed messages right after READY.
  ingress.register(bot)
  voiceCalls.register(bot)
  coordinatorNotes.register(bot)
  automationThreads.register(bot)
  if (options.sortChannels) {
    const stopSort = registerChannelSort(bot, { delayMs: options.sortChannelsDelayMs ?? SORT_CHANNELS_DELAY_MS })
    cleanup.defer(stopSort)
  }
  // Before discord.destroy() (registered earlier, so disposed later): leaving voice needs the gateway.
  cleanup.defer(() => voiceCalls.stop(bot))

  // Resolves with the first fatal error, or null when both sides are ready.
  // Not Promise.all: a failed side must not wait for the other (Discord login
  // or OpenCode retries can take long), and the other side's "stopped" error
  // would hide the real cause.
  const failure = await new Promise<Error | null>((resolve) => {
    const pending = { count: 2 }
    const settle = (result: Error | OpencodeEndpoint | void) => {
      if (result instanceof Error) {
        resolve(result)
        return
      }
      pending.count--
      if (pending.count === 0) resolve(null)
    }
    void opencode.ready.then(settle)
    void loginDiscord({ discord, token: options.token }).then(settle)
  })
  if (failure) return failure
  const refreshed = await refreshCliContext(bot)
  if (refreshed instanceof Error) return refreshed
  cleanup.defer(automationThreads.start(bot))
  const commands = registerSlashCommands(bot, createInteractionRegistry(), { globalDirectory: options.opencodeConfigDir })
  cleanup.defer(() => commands.stop())
  // Awaited so the handle is only returned once every guild has its commands.
  await commands.registerAll()
  // After Discord and OpenCode are ready: a due task needs both.
  const scheduling = await scheduler.start()
  if (scheduling instanceof Error) return scheduling
  logger.info(`bot ready as ${discord.user?.tag} in ${discord.guilds.cache.size} server(s)`)
  const projects = await countUserProjects({ db, dataDir: options.dataDir })
  if (projects instanceof Error) logger.warn(projects)
  options.analytics.track('bot_started', {
    guild_count: discord.guilds.cache.size,
    ...(!(projects instanceof Error) && { user_project_count: projects }),
  })
  const resources = cleanup.move()
  let stopping: Promise<void> | undefined
  return { ...bot, lock, scheduler: { runDueTasks: scheduler.runDueTasks }, stop: () => (stopping ??= resources.disposeAsync()) }
}
