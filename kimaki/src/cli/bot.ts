// Bot lifecycle and setup: the root command (start + onboarding), provider
// login, tools (tunnel, tts), and bot status, logs, credentials and keys.
// main.ts, onboarding.ts, tunnel.ts, SQLite and voice are loaded only by the
// commands that run them (see the note in shared.ts).

import { spawn, type ChildProcess } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import dedent from 'string-dedent'
import { wrapJsonSchema, type Goke } from 'goke'

import { distCliEntry, removeAutostartScript, stableNodePath, writeAutostartScript } from '../autostart.ts'
import { parseDisabledPromptSections, parseDisabledSkills, PROMPT_SECTIONS } from '../builtin-skills.ts'
import { callBot, DEFAULT_LOCK_PORT, RESTART_EXIT_CODE, startLockServer } from '../lock-server.ts'
import { parseDuration } from '../duration.ts'
import { createLogger, setLogFile } from '../logger.ts'
import { action, DATA_DIR_HELP, dataDirOrDefault, discordApi, fail, openCliDb, printJson } from './shared.ts'

const logger = createLogger('CLI')

// null when the file vanished meanwhile (bot restart).
async function readRange({ file, start, end }: { file: string; start: number; end: number }): Promise<Buffer | null> {
  const handle = await fs.promises.open(file, 'r').catch(() => null)
  if (!handle) return null
  const buffer = Buffer.alloc(end - start)
  const read = await handle.read(buffer, 0, buffer.length, start).catch(() => null)
  await handle.close().catch(() => undefined)
  return read ? buffer.subarray(0, read.bytesRead) : null
}

// tail -f that survives the bot truncating the file on restart.
async function followFile(file: string): Promise<never> {
  const position = { offset: 0 }
  while (true) {
    const size = await fs.promises.stat(file).then((stat) => stat.size).catch(() => 0)
    if (size < position.offset) position.offset = 0
    if (size > position.offset) {
      const chunk = await readRange({ file, start: position.offset, end: size })
      if (chunk) process.stdout.write(chunk)
      position.offset = size
    }
    await sleep(300)
  }
}

// The child's message to the supervisor once Discord and OpenCode are connected.
const BOT_STARTED = 'started'
const CRASH_DELAY_MS = 1_000
const MAX_CRASH_DELAY_MS = 60_000
// A bot that ran this long was healthy: its next crash waits CRASH_DELAY_MS again.
const HEALTHY_RUN_MS = 10 * 60_000

// The root command runs the bot in a child process and keeps it alive:
//
//   kimaki (supervisor) ──spawn, same argv, KIMAKI_SUPERVISED=1──▶ bot
//        ▲                                                         │
//        ├── exit 75 (`kimaki restart`): spawn again, loads new code
//        ├── crash after BOT_STARTED: spawn again in 1s, 2s, 4s ... 60s
//        └── exit 0, a stop signal, or a first start that failed: exit
//
// The child shares the terminal (stdio inherit), so onboarding prompts work.
// Over the IPC channel the child sends BOT_STARTED and sees `disconnect` if the supervisor dies.
async function supervise(): Promise<never> {
  const state: { child: ChildProcess | null; started: boolean; crashes: number } = { child: null, started: false, crashes: 0 }
  const stop = new AbortController()
  // Ctrl+C reaches both processes; `kill <supervisor pid>` reaches only this one.
  for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP'] as const) {
    process.on(signal, () => {
      stop.abort()
      state.child?.kill('SIGTERM')
    })
  }
  // Resolved before any Node upgrade: `kimaki restart` must not spawn the deleted binary.
  const node = stableNodePath()
  const args = process.argv.slice(1)
  // A respawn must not ask for credentials again, nor stop a bot the user started meanwhile.
  // --restart-onboarding ignored KIMAKI_BOT_TOKEN: the respawn uses the credentials saved then.
  const ignoreEnvToken = args.includes('--restart-onboarding')
  const respawnArgs = [...args.filter((arg) => arg !== '--restart-onboarding' && arg !== '--if-not-running'), '--if-not-running']
  while (true) {
    const spawnedAt = Date.now()
    const child = spawn(node, [...process.execArgv, ...(state.started ? respawnArgs : args)], {
      stdio: ['inherit', 'inherit', 'inherit', 'ipc'],
      env: {
        ...process.env,
        KIMAKI_SUPERVISED: '1',
        ...(state.crashes > 0 && { KIMAKI_KEEP_LOG: '1' }),
        ...(state.started && ignoreEnvToken && { KIMAKI_BOT_TOKEN: undefined }),
      },
    })
    state.child = child
    child.on('message', (message) => {
      if (message === BOT_STARTED) state.started = true
    })
    const code = await new Promise<number>((resolve) => {
      child.once('error', (error) => {
        process.stderr.write(`Cannot start the kimaki bot process: ${error.message}\n`)
        resolve(1)
      })
      child.once('exit', (exitCode, signal) => resolve(exitCode ?? (signal ? 1 : 0)))
    })
    if (code === 0 || stop.signal.aborted) process.exit(code)
    if (code === RESTART_EXIT_CODE) {
      process.stderr.write('Restarting kimaki...\n')
      state.crashes = 0
      continue
    }
    // Wrong flags, no credentials, port in use: starting again would fail the same way.
    if (!state.started) process.exit(code)
    if (Date.now() - spawnedAt > HEALTHY_RUN_MS) state.crashes = 0
    const delayMs = Math.min(CRASH_DELAY_MS * 2 ** state.crashes, MAX_CRASH_DELAY_MS)
    state.crashes++
    process.stderr.write(`The kimaki bot stopped with an error (exit code ${code}). Starting it again in ${delayMs / 1000}s...\n`)
    await sleep(delayMs, undefined, { signal: stop.signal }).catch(() => undefined)
    if (stop.signal.aborted) process.exit(code)
  }
}

// `kimaki` with no subcommand.
export function registerStartCommand(cli: Goke) {
  cli.command('', 'Start the bot. Runs onboarding on first start')
    .option('--data-dir <path>', DATA_DIR_HELP)
    .option('-g, --guild <guildId>', 'Server to onboard when the bot is in several')
    .option('--gateway', 'Use the shared Kimaki bot, no Discord app needed')
    .option('--gateway-callback-url <url>', 'Redirect here after the gateway install (appends ?guild_id=<id>)')
    .option('--install-url', 'Print the install URL and exit (non-interactive onboarding)')
    .option('--machine-name <name>', 'Name in this machine\'s category "Kimaki <name>" (default: hostname)')
    .option('--restart-onboarding', 'Choose credentials again')
    .option('--worktrees', 'Use a fresh Git worktree for new sessions unless the channel overrides it')
    .option('--allow-all-users', 'Every server member can use the bot (role "no-kimaki" still denies; provider login stays admin-only)')
    .option('--voice <name>', 'Voice of voice calls, saved for later starts (e.g. cove, juniper, sol). "default" resets it')
    .option('--disable-skills <list>', 'Built-in Kimaki skills to turn off: "all" or a comma separated list (kimaki-debug,kimaki-tunnel)')
    .option('--disable-prompt <section>', wrapJsonSchema<string[]>({ type: 'array', items: { type: 'string' }, description: `System prompt section to remove from new sessions (repeatable): ${PROMPT_SECTIONS.join(', ')}` }))
    .option('--no-analytics', 'Disable anonymous usage analytics (same as KIMAKI_STRADA_ENABLED=0)')
    .option('--coordinator [enabled]', wrapJsonSchema<boolean>({ type: 'boolean', default: true, description: 'Channel messages go to one long coordinator session that starts threads for the work. "false" turns it off (/toggle-coordinator sets one channel)' }))
    .option('--sort-channels', 'Sort the channels of this machine\'s category by the last user message or interaction, latest first')
    .option('--no-autostart', 'Do not open a terminal with the bot when OpenCode starts (for bots run by launchd, systemd or pm2)')
    .option('--if-not-running', 'Start only if no bot runs; never stop the running one (used by autostart)')
    .action(async (options) => {
      // The IPC check ignores a KIMAKI_SUPERVISED leaked into a shell by an older bot.
      if (process.env['KIMAKI_SUPERVISED'] !== '1' || !process.connected) return supervise()
      // OpenCode and agent shells inherit process.env: a bot started from a
      // session (tests) would otherwise think it is supervised and SIGTERM itself on restart.
      delete process.env['KIMAKI_SUPERVISED']
      const keepLog = process.env['KIMAKI_KEEP_LOG'] === '1'
      delete process.env['KIMAKI_KEEP_LOG']
      // Bot code loads only here: the other subcommands start without it.
      const [
        { startBot },
        { ensureOpencode, runOnboarding, startCaffeinate },
        { emitEvent, gatewayCredentials, gatewayUrlsFromEnv, installUrlFor, readSavedCredentials, resolveCredentials, restApiUrl },
        { openDb },
        { createAnalytics },
        { opencodeConfigDir, opencodeDbFile },
        { defaultMachineName },
        { ensureVoiceChannels, parseRealtimeVoice, saveVoiceCallVoice },
      ] = await Promise.all([
        import('../main.ts'),
        import('../onboarding.ts'),
        import('../credentials.ts'),
        import('../db.ts'),
        import('../analytics.ts'),
        import('../opencode-server.ts'),
        import('../project.ts'),
        import('../voice-call.ts'),
      ])
      // Non-TTY hosts get the failure as an `error` event too (programmatic onboarding).
      // Explicit type: TS narrows after a `never` call only for annotated consts.
      const failStartup: (error: Error, installUrl?: string) => never = (error, installUrl) => {
        if (!process.stdin.isTTY) emitEvent({ type: 'error', message: error.message, ...(installUrl && { install_url: installUrl }) })
        fail(error)
      }
      const dataDir = dataDirOrDefault(options.dataDir)
      const urls = gatewayUrlsFromEnv()
      const disabledSkills = parseDisabledSkills(options.disableSkills)
      if (disabledSkills instanceof Error) fail(disabledSkills)
      const disabledPrompt = parseDisabledPromptSections(options.disablePrompt)
      if (disabledPrompt instanceof Error) fail(disabledPrompt)
      const machine = options.machineName ?? defaultMachineName()
      // Validated before the lock, so a typo never stops the running bot. null: reset to the default.
      const voice = (() => {
        if (!options.voice) return undefined
        if (options.voice.trim().toLowerCase() === 'default') return null
        const parsed = parseRealtimeVoice(options.voice)
        if (parsed instanceof Error) fail(parsed)
        return parsed.voice
      })()

      if (options.installUrl) {
        const opened = await openDb({ dataDir, migrate: true })
        if (opened instanceof Error) fail(opened)
        const credentials = options.gateway
          ? await gatewayCredentials({ db: opened.db, urls })
          : await readSavedCredentials({ db: opened.db })
        opened.close()
        if (credentials instanceof Error) fail(credentials)
        if (!credentials) fail(new Error('No bot configured yet. Run kimaki first, or pass --gateway.'))
        process.stdout.write(`${installUrlFor({ credentials, website: urls.website, callbackUrl: options.gatewayCallbackUrl })}\n`)
        if (credentials.mode === 'gateway') process.stderr.write('This URL contains your client credentials. Do not share it.\n')
        return
      }

      // The supervisor died during startup: exit, or this bot would hold the lock port alone.
      const exitOrphaned = () => process.exit(1)
      process.once('disconnect', exitOrphaned)
      // Stops a running bot of this port (V1 or V2) before the migration and
      // onboarding, which must not run while it still writes. Before the log
      // reset, so the stopped bot (or the one --if-not-running leaves running) keeps its kimaki.log.
      const lock = await startLockServer({ port: Number(process.env['KIMAKI_LOCK_PORT'] || DEFAULT_LOCK_PORT), dataDir, supervised: true, evict: !options.ifNotRunning })
      if (lock instanceof Error) {
        // Another bot won the race after the plugin's health check.
        if (options.ifNotRunning && lock.cause instanceof Error && Reflect.get(lock.cause, 'code') === 'EADDRINUSE') {
          process.stderr.write(`Kimaki already runs on port ${lock.port}. Nothing to start.\n`)
          process.exit(0)
        }
        failStartup(lock)
      }
      const logFile = setLogFile({ dataDir, keep: keepLog })
      if (logFile instanceof Error) failStartup(logFile)
      // A crash goes to kimaki.log too (Node still prints it and exits).
      process.on('uncaughtExceptionMonitor', (error, origin) => logger.error(`crash (${origin})`, error))
      const opened = await openDb({ dataDir, migrate: true })
      if (opened instanceof Error) failStartup(opened)

      // Before onboarding: without OpenCode the bot cannot start, so fail (or install it) before the Discord install.
      const opencodeCheck = await ensureOpencode({ serviceFile: process.env['KIMAKI_OPENCODE_SERVICE_FILE'] })
      if (opencodeCheck instanceof Error) {
        opened.close()
        failStartup(opencodeCheck)
      }

      startCaffeinate()
      const resolved = await resolveCredentials({
        db: opened.db,
        gateway: Boolean(options.gateway),
        restartOnboarding: Boolean(options.restartOnboarding),
        urls,
        callbackUrl: options.gatewayCallbackUrl,
      })
      // Saved in SQLite, so restarts, crashes and autostart keep it without the flag.
      const savedVoice = resolved instanceof Error || voice === undefined ? undefined : await saveVoiceCallVoice({ db: opened.db, appId: resolved.credentials.appId, voice })
      opened.close()
      if (resolved instanceof Error) failStartup(resolved)
      if (savedVoice instanceof Error) failStartup(savedVoice)
      if (voice !== undefined) logger.log(`voice calls use ${voice === null ? 'the default voice' : `the voice ${voice}`}`)
      const { credentials, install } = resolved
      const installUrl = installUrlFor({ credentials, website: urls.website, callbackUrl: options.gatewayCallbackUrl })
      // The agent calls this same install. Prefer the built dist entry, so agent
      // commands skip the tsx loader also when the bot runs from src.
      const distCli = distCliEntry()
      const node = stableNodePath()
      const kimakiArgv = fs.existsSync(distCli)
        ? [node, distCli]
        : [node, ...process.execArgv, process.argv[1] ?? 'kimaki']

      const bot = await startBot({
        kimakiArgv,
        dataDir,
        token: credentials.token,
        appId: credentials.appId,
        machine,
        discordRestUrl: restApiUrl(credentials),
        lock,
        opencodeServiceFile: process.env['KIMAKI_OPENCODE_SERVICE_FILE'],
        ensureOpencode: true,
        opencodeConfigDir: opencodeConfigDir(),
        opencodeDbFile: opencodeDbFile(),
        analytics: createAnalytics({ dataDir, botMode: credentials.mode, enabled: !options.noAnalytics }),
        autoWorktrees: Boolean(options.worktrees),
        allowAllUsers: Boolean(options.allowAllUsers),
        disabledSkills,
        disabledPrompt,
        coordinator: options.coordinator,
        sortChannels: Boolean(options.sortChannels),
      })
      if (bot instanceof Error) failStartup(bot)
      if (process.connected) process.send?.(BOT_STARTED)
      // exit() keeps process.exitCode: the restart route sets RESTART_EXIT_CODE before its SIGTERM.
      const shutdown = () => {
        void bot.stop().then(() => process.exit())
      }
      process.once('SIGTERM', shutdown)
      process.once('SIGINT', shutdown)
      // The supervisor died (SIGKILL, crash): nobody owns this bot anymore.
      process.off('disconnect', exitOrphaned)
      process.once('disconnect', shutdown)

      const gateway = credentials.mode === 'gateway'
      const onboarded = await runOnboarding({ bot, dataDir, guildId: options.guild ?? install?.guildId, installUrl, gateway, installerId: install?.installerId, machine })
      // The bot keeps running; the next start retries onboarding.
      if (onboarded instanceof Error) {
        logger.error(`onboarding failed`, onboarded)
        if (!process.stdin.isTTY) emitEvent({ type: 'error', message: `Onboarding failed: ${onboarded.message}. The bot is running; restart kimaki to retry.` })
        return
      }
      if (onboarded) process.stderr.write(`Onboarding: https://discord.com/channels/${onboarded.guildId}/${onboarded.threadId}\n`)
      const voiceChannels = await ensureVoiceChannels(bot, { machine })
      if (voiceChannels instanceof Error) logger.warn('cannot create the Kimaki voice channel', voiceChannels)
      // --no-autostart removes the script on every start, so the opt-out sticks while
      // launchd or systemd passes the flag. Only the default port: the plugin checks
      // that one. Runtime flags only; credentials, onboarding and --voice are saved in SQLite.
      if (options.noAutostart) {
        const removed = await removeAutostartScript({ dataDir })
        if (removed instanceof Error) logger.warn('cannot remove the autostart script', removed)
      } else if (lock.port === DEFAULT_LOCK_PORT) {
        const autostart = await writeAutostartScript({ dataDir, args: [
          ...(options.worktrees ? ['--worktrees'] : []),
          ...(options.allowAllUsers ? ['--allow-all-users'] : []),
          ...(options.disableSkills ? ['--disable-skills', options.disableSkills] : []),
          ...disabledPrompt.flatMap((section) => ['--disable-prompt', section]),
          ...(options.noAnalytics ? ['--no-analytics'] : []),
          ...(options.coordinator ? [] : ['--coordinator', 'false']),
          ...(options.sortChannels ? ['--sort-channels'] : []),
          ...(options.machineName ? ['--machine-name', options.machineName] : []),
        ] })
        if (autostart instanceof Error) logger.warn('cannot write the autostart script', autostart)
      }
      if (!process.stdin.isTTY) emitEvent({ type: 'ready', app_id: credentials.appId, guild_ids: [...bot.discord.guilds.cache.keys()] })
    })
}

// login, login credential: OpenCode provider credentials through the bot.
export function registerLoginCommands(cli: Goke) {
  cli.command('login <provider>', 'Connect a provider using OpenCode integration credentials')
    .option('--data-dir <path>', DATA_DIR_HELP)
    .option('--key <key>', 'API key to store in OpenCode')
    .option('--method <id>', 'OAuth method ID; without flags, list login methods')
    .option('--attempt <id>', 'Check or complete this native OAuth attempt')
    .option('--code <code>', 'Authorization code for the attempt')
    .option('--cancel', 'Cancel the native OAuth attempt')
    .action(async (provider, options) => {
      await action({ route: 'login', dataDir: options.dataDir, input: {
        provider, key: options.key, method: options.method, attempt: options.attempt, code: options.code, ...(options.cancel && { operation: 'cancel' }),
      } })
    })

  cli.command('login credential <id>', 'Activate, remove, or label an OpenCode credential')
    .option('--data-dir <path>', DATA_DIR_HELP)
    .option('--operation <name>', 'activate | remove | label')
    .option('--label <text>', 'Credential label')
    .action(async (id, options) => {
      await action({ route: 'credential', dataDir: options.dataDir, input: { id, operation: options.operation ?? 'activate', label: options.label } })
    })
}

// tunnel, tts
export function registerToolCommands(cli: Goke) {
  cli.command('tunnel', 'Run a command and expose its local port with a public opentunnel.xyz URL. The child gets KIMAKI_TUNNEL_URL')
    .option('-p, --port <port>', 'Local port (default: read from the command output)')
    .option('-t, --tunnel-id <id>', 'Fixed subdomain (default: random). Only for public-safe services')
    .option('--host <host>', 'Local host (default: localhost)')
    .option('-k, --kill', 'Kill the process on --port first')
    .example('kimaki tunnel -- pnpm dev')
    .action(async (options) => {
      const command = options['--'] ?? []
      const port = options.port ? Number(options.port) : undefined
      if (port !== undefined && (!Number.isInteger(port) || port < 1 || port > 65_535)) fail(new Error(`Invalid --port ${options.port}`))
      if (!port && command.length === 0) fail(new Error('Pass a command after --, or --port <port>. Example: kimaki tunnel -- pnpm dev'))
      const { runTunnel } = await import('../tunnel.ts')
      const result = await runTunnel({ port, command: command.length > 0 ? command : undefined, name: options.tunnelId, host: options.host, kill: options.kill })
      if (result instanceof Error) fail(result)
    })

  cli.command('tts [text]', 'Text to speech with OpenAI or Gemini. Reads stdin if no text is given')
    .option('--data-dir <path>', DATA_DIR_HELP)
    .option('-o, --output <path>', 'Output file (default: speech.mp3 or speech.wav)')
    .option('-p, --provider <name>', 'openai | gemini (default: from the stored key)')
    .option('-v, --voice <voice>', 'Voice ID (default: alloy for OpenAI, Kore for Gemini)')
    .option('-i, --instructions <text>', 'Style instructions (OpenAI only)')
    .option('--speed <n>', '0.25 to 4.0 (OpenAI only, default: 1.25)')
    .action(async (text, options) => {
      const chunks: Buffer[] = []
      if (!text && !process.stdin.isTTY) for await (const chunk of process.stdin) chunks.push(Buffer.from(chunk))
      const input = text ?? Buffer.concat(chunks).toString('utf8').trim()
      if (!input) fail(new Error('Pass the text as an argument or pipe it via stdin'))
      if (options.provider && options.provider !== 'openai' && options.provider !== 'gemini') fail(new Error('--provider must be openai or gemini'))
      const speed = options.speed ? Number(options.speed) : 1.25
      if (!(speed >= 0.25 && speed <= 4)) fail(new Error('--speed must be between 0.25 and 4'))
      const [{ openDb }, { audioKeyCandidates, generateSpeech }] = await Promise.all([import('../db.ts'), import('../voice.ts')])
      // Any stored bot_api_keys row (imported from V1 /transcription-key); a missing database only skips it.
      const opened = await openDb({ dataDir: dataDirOrDefault(options.dataDir), migrate: false })
      const stored = opened instanceof Error ? null : await opened.db.query.bot_api_keys.findFirst().catch(() => null)
      if (!(opened instanceof Error)) opened.close()
      const key = audioKeyCandidates(stored).find((candidate) => !options.provider || candidate.provider === options.provider)
      if (!key) fail(new Error('No OpenAI or Gemini key. Set OPENAI_API_KEY or GEMINI_API_KEY'))
      const result = await generateSpeech({ text: input, apiKey: key.apiKey, provider: key.provider, voice: options.voice, instructions: options.instructions, speed })
      if (result instanceof Error) fail(result)
      const output = path.resolve(options.output ?? `speech.${result.mediaType === 'audio/mp3' ? 'mp3' : 'wav'}`)
      await fs.promises.writeFile(output, result.audio)
      process.stdout.write(`${output}\n`)
    })
}

// status, logs, bot token / keys set / install-url
export function registerBotCommands(cli: Goke) {
  cli.command('status', 'Bot health: running, pid, uptime, OpenCode URL and version, guilds')
    .option('--data-dir <path>', DATA_DIR_HELP)
    .option('--json', 'Output as JSON')
    .action(async (options) => {
      const result = await callBot({ dataDir: dataDirOrDefault(options.dataDir), route: 'status', input: {} })
      if (result instanceof Error) {
        process.stdout.write(options.json ? `${JSON.stringify({ running: false, reason: result.message })}\n` : `not running: ${result.message}\n`)
        process.exitCode = 1
        return
      }
      const status = { running: true, ...result.data }
      if (options.json) return printJson(status)
      process.stdout.write(dedent`
        running: pid ${status.pid}, up ${status.uptimeSec}s, mode ${JSON.stringify(status.mode)}
        opencode: ${JSON.stringify(status.opencode)}
        guilds: ${JSON.stringify(status.guilds)}
        data dir: ${JSON.stringify(status.dataDir)}
      ` + '\n')
    })

  cli.command('logs', 'Print the log file path. The bot resets the file on every start')
    .option('--data-dir <path>', DATA_DIR_HELP)
    .option('-f, --follow', 'Print the log and keep printing new lines')
    .action(async (options) => {
      const file = path.join(dataDirOrDefault(options.dataDir), 'kimaki.log')
      if (!options.follow) {
        process.stdout.write(`${file}\n`)
        return
      }
      await followFile(file)
    })

  cli.command('restart', 'Restart the running bot with the code on disk. Sessions keep running in OpenCode')
    .option('--data-dir <path>', DATA_DIR_HELP)
    .action(async (options) => {
      const result = await callBot({ dataDir: dataDirOrDefault(options.dataDir), route: 'restart', input: {} })
      if (result instanceof Error) fail(result)
      process.stdout.write(`Restarting bot (pid ${result.data.pid})\n`)
    })

  cli.command('profile cpu', 'Record a CPU profile of the running bot and print the .cpuprofile path')
    .option('--data-dir <path>', DATA_DIR_HELP)
    .option('-d, --duration <duration>', 'How long to record, e.g. 20s or 2m (default: 20s)')
    .example('kimaki profile cpu --duration 30s')
    .action(async (options) => {
      const durationMs = parseDuration(options.duration ?? '20s', '--duration')
      if (durationMs instanceof Error) fail(durationMs)
      // Ctrl+C stops the recording early; the bot still writes the profile.
      const controller = new AbortController()
      process.once('SIGINT', () => controller.abort())
      const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(durationMs + 30_000)])
      process.stderr.write(`Recording for ${options.duration ?? '20s'}. Press Ctrl+C to stop early.\n`)
      const result = await callBot({ dataDir: dataDirOrDefault(options.dataDir), route: 'profile.cpu', input: { durationMs }, signal })
      if (result instanceof Error) fail(controller.signal.aborted ? new Error('Stopped early. The bot writes the profile to <data dir>/profiles/') : result)
      process.stdout.write(`${result.data.path}\n`)
    })

  cli.command('profile heap', 'Write a heap snapshot of the running bot and print the .heapsnapshot path')
    .option('--data-dir <path>', DATA_DIR_HELP)
    .action(async (options) => {
      const result = await callBot({ dataDir: dataDirOrDefault(options.dataDir), route: 'profile.heap', input: {}, signal: AbortSignal.timeout(300_000) })
      if (result instanceof Error) fail(result)
      process.stdout.write(`${result.data.path}\n`)
    })

  cli.command('bot token', 'Print saved bot credentials for automation')
    .option('--data-dir <path>', DATA_DIR_HELP)
    .action(async (options) => process.stdout.write(`${(await discordApi(options.dataDir)).credentials.token}\n`))

  cli.command('bot keys set', 'Store OpenAI or Gemini API keys for voice transcription and kimaki tts')
    .option('--data-dir <path>', DATA_DIR_HELP)
    .option('--openai <key>', 'OpenAI API key')
    .option('--gemini <key>', 'Gemini API key')
    .action(async (options) => {
      const [{ readSavedCredentials }, { saveAudioKeys }] = await Promise.all([import('../credentials.ts'), import('../voice.ts')])
      const opened = await openCliDb(options.dataDir)
      const result = await (async () => {
        const credentials = await readSavedCredentials({ db: opened.db })
        if (credentials instanceof Error) return credentials
        if (!credentials) return new Error('No saved bot credentials. Start kimaki once to onboard.')
        return saveAudioKeys({ db: opened.db, token: credentials.token, openai: options.openai, gemini: options.gemini })
      })()
      opened.close()
      if (result instanceof Error) fail(result)
      process.stdout.write(`Saved ${[options.openai && 'OpenAI', options.gemini && 'Gemini'].filter(Boolean).join(' and ')} API key\n`)
    })

  cli.command('bot install-url', 'Print the Discord bot install URL')
    .option('--data-dir <path>', DATA_DIR_HELP)
    .option('--gateway-callback-url <url>', 'Gateway only: redirect here after the install')
    .action(async (options) => {
      const { installUrlFor, gatewayUrlsFromEnv } = await import('../credentials.ts')
      const { credentials } = await discordApi(options.dataDir)
      process.stdout.write(`${installUrlFor({ credentials, website: gatewayUrlsFromEnv().website, callbackUrl: options.gatewayCallbackUrl })}\n`)
    })
}
