// Coordinator sessions in the OpenCode process: their role instructions and the
// user's KIMAKI.md files (below), and the prompt cache warmup of Kimaki sessions.
//
// Warmup works like OpenCode's `warming` (core/src/plugin/warming.ts): a
// `session.generate` keep-alive reads the cached prompt prefix, which keeps the
// provider cache alive, and stores nothing in the session. It runs while a
// coordinator's channel is busy, so the <session-finished> note of a worker
// reads a warm cache, while a session sleeps (`kimaki sleep` of at most 45
// minutes), so its wake does, and while its question blocks a queued prompt
// (it expires after 10 minutes, questions.ts), so that prompt does:
//
//   model request ─▶ intervalMs later: sleeping, or coordinator ─▶ keep-alive, again intervalMs later
//                                      channel busy or question
//                                      expiring (at most maxMs
//                                      after the last real request)?
//                                     └─▶ OpenCode's own `warming` still on ─▶ wait for its end
//                                     └─▶ no ─▶ end
//   end, coordinator idle, over 100k ─▶ compact while the cache still holds
//
// The next prompt then writes a summary to the cache instead of the whole history.
// Other sessions are left to OpenCode's automatic compaction: it caps Claude windows
// at 432k (provider/claude-context-caps.ts), so they compact near 367k anyway, and
// a worker thread is often never resumed, so an idle summary would be wasted.
//
// Only the bot knows the threads of a channel, the sleeps, run state and the
// OpenCode config: it answers `session.warmup` on its lock port. The warmup is also in plugin storage, so a
// plugin reload (every Kimaki build or upgrade) continues it. Root Kimaki
// sessions only, never subagents or TUI sessions.
// TODO: let the coordinator compact worker sessions too (they keep their full history now).

import fs from 'node:fs'
import path from 'node:path'
import type { Plugin } from '@opencode/plugin'
import type { SessionContext } from '@opencode/plugin/promise/session'
import dedent from 'string-dedent'

import { readRunMarker } from '../automations.ts'
import { readDisabledPrompt } from '../builtin-skills.ts'

// Kimaki markup is written as markdown comments (link reference definitions), so
// OpenCode clients (TUI, desktop, web) render nothing for it. Discord would show
// it, so Kimaki removes it. The older forms (`IDLE`, `<reply-to message-id="..."/>`)
// stay in the history of long coordinator sessions and are still accepted.

// The whole answer of a coordinator turn with nothing for the user. The reducer drops it.
export const IDLE_REPLY = '[//]: # (idle)'
const IDLE_COMMENT = /^\[\/\/\]:[ \t]*#[ \t]*[("]idle[)"]$/i

export function isIdle(text: string): boolean {
  const trimmed = text.trim()
  return trimmed === 'IDLE' || IDLE_COMMENT.test(trimmed)
}

// A line that starts with [//]: # (reply-to ID) starts a part posted as a Discord
// reply to that message, instead of the turn's prompt:
//
//   text before any marker      ─▶ replyTo null (the caller applies the turn's default)
//   [//]: # (reply-to A) text   ─▶ replyTo A
//   [//]: # (reply-to B) text   ─▶ replyTo B
//
// The reducer splits every session's text; only the coordinator role text tells the model
// about it. A marker later in a line or inside a code block stays as written. Not a Discord ID (a CLI prompt's UUID): replyTo null.
const REPLY_TAG =
  /^[ \t]*(?:\[\/\/\]:[ \t]*#[ \t]*[("]reply-to[ \t]+([^)"\s]*)[ \t]*[)"]|<reply-to\s+message-id\s*=\s*["']([^"'\n]*)["']\s*\/?>(?:\s*<\/reply-to>)?)[ \t]*\r?\n?/gim

const CODE_FENCE = /^ {0,3}(```|~~~)/gm

export type ReplyPart = { text: string; replyTo: string | null }

// Empty parts are dropped.
export function splitReplies(text: string): ReplyPart[] {
  const parts: ReplyPart[] = []
  let start = 0
  let replyTo: string | null = null
  for (const match of text.matchAll(REPLY_TAG)) {
    if ((text.slice(0, match.index).match(CODE_FENCE) ?? []).length % 2 === 1) continue
    parts.push({ text: text.slice(start, match.index).trim(), replyTo })
    const id = match[1] ?? match[2] ?? ''
    replyTo = /^\d+$/.test(id) ? id : null
    start = match.index + match[0].length
  }
  parts.push({ text: text.slice(start).trim(), replyTo })
  return parts.filter((part) => part.text)
}

// OpenCode's warming defaults: a keep-alive every 4 minutes stays under Anthropic's
// 5-minute cache TTL. Same prompt, so OpenCode's own warming, when on, ignores ours.
const WARM_INTERVAL_MS = 4 * 60_000
const WARM_PROMPT = 'This is a keep-alive request. Do not perform any work or use tools. Reply with exactly: OK'
// A stuck worker must not keep the coordinator warm forever.
const WARM_MAX_MS = 90 * 60_000
// A small history is cheap to keep: compacting it only loses detail. A coordinator
// lives for weeks, so it compacts far below OpenCode's automatic compaction.
const COORDINATOR_COMPACT_TOKENS = 100_000
// Missed while no plugin ran (OpenCode was down): the cache may be cold.
const STALE_MS = 60_000
// How often a running session is checked again after its warmup is due.
const RUNNING_RECHECK_MS = 30_000
const BUSY_TIMEOUT_MS = 5_000
const STORAGE_PREFIX = 'warm/'

type Timer = ReturnType<typeof setTimeout>
type Windows = { intervalMs: number; maxMs: number; coordinator: boolean }
// last: the latest model request, keep-alives included. active: the latest real one.
type Warmup = { directory: string; last: number; active: number }

function markerValue(session: RoleSession, key: string): unknown {
  const kimaki = session.metadata?.['kimaki']
  return kimaki && typeof kimaki === 'object' ? Reflect.get(kimaki, key) : null
}

// Root Kimaki sessions only, not btws: a side question rarely gets a follow-up, so keep-alives
// and compaction would cost more than they save. A `warmup` marker field overrides the windows (tests).
function readWindows(session: RoleSession): Windows | null {
  if (session.parentID || !markerString(session, 'threadId') || isBtw(session)) return null
  const warmup = markerValue(session, 'warmup')
  const read = (key: string, fallback: number) => {
    const value: unknown = warmup && typeof warmup === 'object' ? Reflect.get(warmup, key) : null
    return typeof value === 'number' && value > 0 ? value : fallback
  }
  return { intervalMs: read('intervalMs', WARM_INTERVAL_MS), maxMs: read('maxMs', WARM_MAX_MS), coordinator: !!coordinatorChannel(session) }
}

function readWarmup(value: unknown): Warmup | null {
  if (!value || typeof value !== 'object') return null
  const directory: unknown = Reflect.get(value, 'directory')
  const last: unknown = Reflect.get(value, 'last')
  const active: unknown = Reflect.get(value, 'active')
  return typeof directory === 'string' && typeof last === 'number' && typeof active === 'number' ? { directory, last, active } : null
}

// busy: a coordinator or a thread of its channel runs. sleeping: a sleep of at most
// 45 minutes waits for its wake. expiring: a question blocks a queued prompt until it expires.
// running: the session's own run or a worker note in transit. warmingMs: how long
// OpenCode's own `warming` keeps it warm after a real request, null when off. notes: `--notify-only`
// notes wait for the next run; a compaction would wake a run that answers them first.
// From the bot (lock-routes.ts); null when it does not answer (bot stopped): that ends the warmup.
type WarmupState = { busy: boolean; sleeping: boolean; expiring: boolean; running: boolean; notes: boolean; warmingMs: number | null }

async function warmupState({ session, directory }: { session: RoleSession; directory: string }): Promise<WarmupState | null> {
  const dataDir = markerString(session, 'dataDir')
  const lockPort = markerValue(session, 'lockPort')
  if (!dataDir || typeof lockPort !== 'number') return null
  const token = await fs.promises.readFile(path.join(dataDir, 'lock-token'), 'utf8').catch(() => null)
  if (token === null) return null
  const response = await fetch(`http://127.0.0.1:${lockPort}/kimaki/session.warmup`, {
    method: 'POST',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: JSON.stringify({ sessionId: session.id, directory }),
    signal: AbortSignal.timeout(BUSY_TIMEOUT_MS),
  }).catch(() => null)
  if (!response?.ok) return null
  const body: unknown = await response.json().catch(() => null)
  if (!body || typeof body !== 'object') return null
  const warmingMs: unknown = Reflect.get(body, 'warmingMs')
  return {
    busy: Reflect.get(body, 'busy') === true,
    sleeping: Reflect.get(body, 'sleeping') === true,
    expiring: Reflect.get(body, 'expiring') === true,
    running: Reflect.get(body, 'running') === true,
    notes: Reflect.get(body, 'notes') === true,
    warmingMs: typeof warmingMs === 'number' && warmingMs > 0 ? warmingMs : null,
  }
}

export async function registerWarmup(ctx: Plugin.Context): Promise<() => void> {
  // The marker never changes after create: one session.get per session, also for TUI ones.
  const known = new Map<string, Promise<Windows | null>>()
  const warmups = new Map<string, Warmup>()
  const timers = new Map<string, Timer>()

  function windows(sessionID: string): Promise<Windows | null> {
    const cached = known.get(sessionID)
    if (cached) return cached
    // A failed read is not cached: it would turn the warmup off until the plugin reloads.
    const found = ctx.session.get({ sessionID }).then(readWindows, () => {
      known.delete(sessionID)
      return null
    })
    known.set(sessionID, found)
    return found
  }

  async function worthCompacting(sessionID: string): Promise<boolean> {
    const messages = await ctx.session.context({ sessionID })
    const last = messages.findLast((message) => message.type === 'assistant' && message.tokens)
    const tokens = last?.type === 'assistant' && last.tokens ? last.tokens.input + last.tokens.output + last.tokens.reasoning + last.tokens.cache.read + last.tokens.cache.write : 0
    return tokens >= COORDINATOR_COMPACT_TOKENS
  }

  function save(sessionID: string, warmup: Warmup) {
    warmups.set(sessionID, warmup)
    void ctx.storage.set(STORAGE_PREFIX + sessionID, warmup).catch(() => undefined)
  }

  // Next check: intervalMs after the latest request, while the cache still holds.
  function arm({ sessionID, found, at }: { sessionID: string; found: Windows; at?: number }) {
    const warmup = warmups.get(sessionID)
    if (!warmup) return
    clearTimeout(timers.get(sessionID))
    const timer = setTimeout(() => {
      timers.delete(sessionID)
      // Plugins stay silent: a failed keep-alive or compaction only loses that one.
      void tick(sessionID, warmup, found).catch(() => undefined)
    }, Math.max(0, (at ?? warmup.last + found.intervalMs) - Date.now()))
    timer.unref?.()
    timers.set(sessionID, timer)
  }

  async function tick(sessionID: string, warmup: Warmup, found: Windows) {
    const session = await ctx.session.get({ sessionID }).catch(() => null)
    const state = session ? await warmupState({ session, directory: warmup.directory }) : null
    // The bot bounds sleeps (45 minutes); the plugin bounds busy channels, against stuck workers,
    // and expiring questions, against an expiry that keeps failing.
    const warm = !!state && (state.sleeping || ((state.busy || state.expiring) && Date.now() < warmup.active + found.maxMs))
    // A model request during the checks moved the warmup.
    if (warmups.get(sessionID) !== warmup) return
    if (warm) {
      // Before the request, so a failing keep-alive waits a whole interval.
      save(sessionID, { ...warmup, last: Date.now() })
      arm({ sessionID, found })
      await ctx.session.generate({ sessionID, prompt: WARM_PROMPT })
      return
    }
    // Only a coordinator compacts when idle, so only its checks wait for that.
    if (found.coordinator) {
      // A running session (a long tool call or answer, a question) is not idle: check again soon,
      // so a run that ends without another request still compacts.
      if (state?.running && Date.now() < warmup.last + found.maxMs) {
        arm({ sessionID, found, at: Date.now() + Math.min(found.intervalMs, RUNNING_RECHECK_MS) })
        return
      }
      // OpenCode's own warming keeps the cache until then. Its keep-alives move `last` and the check.
      const warmingEnd = state?.warmingMs ? warmup.active + state.warmingMs : 0
      if (Date.now() < warmingEnd) {
        arm({ sessionID, found, at: warmingEnd })
        return
      }
    }
    warmups.delete(sessionID)
    await ctx.storage.remove(STORAGE_PREFIX + sessionID).catch(() => undefined)
    // Unknown state (bot stopped) or a run past the cap: never compact blindly.
    if (!found.coordinator || !state || state.running || state.notes) return
    if (await worthCompacting(sessionID)) await ctx.session.compact({ sessionID, delivery: 'queue' })
  }

  async function touch(sessionID: string, real: boolean) {
    const found = await windows(sessionID)
    if (!found) return
    const current = warmups.get(sessionID)
    // Keep-alives (also OpenCode's own warming) only move a running warmup.
    if (!real && !current) return
    const now = Date.now()
    save(sessionID, { directory: ctx.location.directory, last: now, active: real || !current ? now : current.active })
    arm({ sessionID, found })
  }

  // Warmups of the plugin before a reload. Storage is shared by all locations: each takes its own.
  const stored = await ctx.storage.scan({ prefix: STORAGE_PREFIX }).catch(() => null)
  await Promise.all((stored?.entries ?? []).map(async ({ key, value }) => {
    const sessionID = key.slice(STORAGE_PREFIX.length)
    const warmup = readWarmup(value)
    if (!sessionID || warmup?.directory !== ctx.location.directory) return
    const found = await windows(sessionID)
    if (!found || Date.now() > warmup.last + found.intervalMs + STALE_MS) {
      await ctx.storage.remove(key).catch(() => undefined)
      return
    }
    warmups.set(sessionID, warmup)
    arm({ sessionID, found })
  }))

  // Turns of the session start or move the warmup; compaction requests do not.
  await ctx.session.hook('context', (event) => touch(event.sessionID, true))
  await ctx.session.hook('generate', (event) => touch(event.sessionID, false))

  // Storage keeps the warmups for the next plugin instance.
  return () => {
    for (const timer of timers.values()) clearTimeout(timer)
    timers.clear()
    warmups.clear()
    known.clear()
  }
}

// Reminders of root Kimaki sessions: role instructions derived from markers, and
// the user's own instruction files in the Kimaki data dir:
//
//   root Kimaki session ─▶ marker threadId === channelId?                 ─▶ coordinator
//                      └─▶ parent chain (marker parentSessionId, fork
//                          source) reaches a coordinator?                  ─▶ worker
//   <dataDir>/KIMAKI.md             ─▶ every root Kimaki session
//   <dataDir>/KIMAKI_COORDINATOR.md ─▶ coordinators only
//
// Here, not in the instructions entry the bot writes at session.create: that
// entry is frozen, while OpenCode reloads this plugin when its code changes and
// the user edits the files at any time. OpenCode has no instruction source for
// plugins, so each reminder is a synthetic message, reconciled like its plan
// plugin (core/src/plugin/plan.ts):
//
//   user prompt ─▶ latest reminder of a kind in the history missing (new session,
//                  compaction) or stale (new plugin code, edited file)? ─▶ append it before the prompt
//
// It lands at the tail: the cached prompt prefix stays warm. A turn with no user
// prompt (a <session-finished> wake) or with a queued one gets the text on its last
// user message for each request of that turn only, until the next steered prompt stores it.

const ROLE_HEAD = '<system-reminder>\n<kimaki-coordinator>'
const USER_HEAD = '<system-reminder>\n<kimaki-user-instructions>'
const USER_FILE = 'KIMAKI.md'
const COORDINATOR_FILE = 'KIMAKI_COORDINATOR.md'
// Workers of workers, forks of forks: bounded against cycles.
const MAX_PARENT_DEPTH = 10

// optional: only stored to replace an earlier reminder of the same head (a deleted file).
type Reminder = { head: string; text: string; optional: boolean }

function roleText(body: string): string {
  return [ROLE_HEAD, 'These instructions replace any earlier Kimaki role instructions.', '', body, '</kimaki-coordinator>', '</system-reminder>'].join('\n')
}

function userText(body: string): string {
  return [USER_HEAD, body, '</kimaki-user-instructions>', '</system-reminder>'].join('\n')
}

const USER_REMOVED = userText('The user removed their Kimaki instruction files: earlier user instructions no longer apply.')

// Read on every request: an edit reaches running sessions at their next prompt.
async function userInstructions({ dataDir, coordinator }: { dataDir: string; coordinator: boolean }): Promise<string | null> {
  const names = coordinator ? [USER_FILE, COORDINATOR_FILE] : [USER_FILE]
  const files = await Promise.all(names.map(async (name) => {
    const file = path.join(dataDir, name)
    const text = await fs.promises.readFile(file, 'utf8').then((value) => value.trim(), () => '')
    return text ? `<file path="${file}">\n${text}\n</file>` : null
  }))
  const found = files.filter((file) => file !== null)
  if (found.length === 0) return null
  const intro = "The user's own instructions for Kimaki sessions, from these files. They replace any earlier user instructions. When they conflict with Kimaki's default instructions, follow these."
  return userText([intro, ...found].join('\n\n'))
}

// Missing or stale in the history. An optional reminder only replaces an earlier one.
function needed(reminder: Reminder, texts: readonly string[]): boolean {
  const latest = texts.findLast((text) => text.startsWith(reminder.head))
  return latest === undefined ? !reminder.optional : latest !== reminder.text
}

type RoleSession = Awaited<ReturnType<Plugin.Context['session']['get']>>

function markerString(session: RoleSession, key: string): string | null {
  const kimaki = session.metadata?.['kimaki']
  const value: unknown = kimaki && typeof kimaki === 'object' ? Reflect.get(kimaki, key) : null
  return typeof value === 'string' ? value : null
}

// A `. btw` fork answers in its source conversation (sessions.ts askBtw): in a coordinator
// channel its marker names the channel too, but it is never the coordinator.
function isBtw(session: RoleSession): boolean {
  return markerValue(session, 'btw') === true
}

function coordinatorChannel(session: RoleSession): string | null {
  const channelId = markerString(session, 'channelId')
  return channelId && !isBtw(session) && markerString(session, 'threadId') === channelId ? channelId : null
}

function parentOf(session: RoleSession): string | undefined {
  return markerString(session, 'parentSessionId') ?? session.fork?.sessionID
}

export async function registerReminders(ctx: Plugin.Context): Promise<void> {
  // The worker role of a thread whose parent chain reaches a coordinator.
  async function workerRole(session: RoleSession, critique: boolean): Promise<string | null> {
    let parent = parentOf(session)
    for (let depth = 0; parent && depth < MAX_PARENT_DEPTH; depth++) {
      const info = await ctx.session.get({ sessionID: parent }).catch(() => null)
      if (!info) return null
      const coordinator = coordinatorChannel(info)
      if (coordinator) return roleText(workerSection({ channelId: coordinator, critique }))
      parent = parentOf(info)
    }
    return null
  }

  // The reminders this session must have, role first. None for TUI sessions and subagents.
  async function expected(sessionID: string): Promise<Reminder[]> {
    const session = await ctx.session.get({ sessionID }).catch(() => null)
    // An automation run counts once it has its own thread: before, its marker still names the owner's.
    const run = session && readRunMarker({ sessionId: session.id, metadata: session.metadata })
    if (!session || (session.parentID && !run) || !markerString(session, 'threadId')) return []
    const channelId = run ? null : coordinatorChannel(session)
    const dataDir = markerString(session, 'dataDir')
    if (!dataDir) return []
    // `--disable-prompt critique-diffs` also removes critique from the roles.
    const critique = !(await readDisabledPrompt(dataDir)).includes('critique-diffs')
    const [role, user] = await Promise.all([
      channelId ? roleText(coordinatorSection({ sessionId: sessionID, channelId, dataDir, critique })) : workerRole(session, critique),
      userInstructions({ dataDir, coordinator: !!channelId }),
    ])
    return [
      ...(role ? [{ head: ROLE_HEAD, text: role, optional: false }] : []),
      { head: USER_HEAD, text: user ?? USER_REMOVED, optional: !user },
    ]
  }

  await ctx.session.hook('prompt', async (event) => {
    // OpenCode promotes one queued input per turn, and pending steers before it: a reminder stored
    // next to a queued prompt would get a model turn of its own. shapeRequest adds it to the prompt's turn.
    if (event.delivery === 'queue') return
    const reminders = await expected(event.sessionID)
    if (reminders.length === 0) return
    const history = await ctx.session.context({ sessionID: event.sessionID }).catch(() => null)
    if (!history) return
    const texts = history.flatMap((message) => (message.type === 'synthetic' ? [message.text] : []))
    for (const reminder of reminders) {
      if (!needed(reminder, texts)) continue
      // Plugins stay silent: a failed append is retried at the next prompt.
      await ctx.session.synthetic({ sessionID: event.sessionID, text: reminder.text, delivery: event.delivery, resume: false }).catch(() => undefined)
    }
  })

  // Every request kind gets the same messages, or the prompt cache misses (plugin/index.ts).
  const shapeRequest = async (event: SessionContext) => {
    const reminders = await expected(event.sessionID)
    const last = event.messages.findLast((message) => message.role === 'user')
    if (reminders.length === 0 || !last) return
    const texts = event.messages.flatMap((message) => (message.role === 'user' ? message.content : []))
      .flatMap((part) => (part.type === 'text' ? [part.text] : []))
    for (const reminder of reminders) {
      // TODO: insert a new Message like core/src/plugin/plan.ts once plugins can import OpenCode's Message class.
      if (needed(reminder, texts)) Array.prototype.push.call(last.content, { type: 'text', text: reminder.text })
    }
  }
  await ctx.session.hook('context', shapeRequest)
  await ctx.session.hook('compaction', shapeRequest)
  await ctx.session.hook('generate', shapeRequest)
}

// The coordinator of a coordinator channel. critique: false leaves out critique diff URLs.
function coordinatorSection({ sessionId, channelId, dataDir, critique }: { sessionId: string; channelId: string; dataDir: string; critique: boolean }): string {
  const diffUrl = (id: string) => (critique ? ` https://critique.work/v/${id}` : '')
  const reportDiffs = critique
    ? "Every report of changed files or commits has critique diff URLs, one per commit (`bunx critique --commit <hash> --web 'title'`). When the worker's answer has changes or commit hashes without URLs, make them yourself before you reply."
    : 'Every report of changed files or commits names the commit hashes, or the changed files when nothing is committed.'
  const reviewDiffs = critique
    ? 'read each critique diff as a patch (`curl -s <critique url>.patch`, for example `curl -s https://critique.work/v/<id>.patch`), and the changed files when the patch is not enough.'
    : "read the diff locally (`git show <hash>`, or `git diff` in the worker's directory), and the changed files when the diff is not enough."
  return dedent`
    ## coordinator: you coordinate this channel

    You run directly in a Discord **channel**, not in a thread. This is one long session the user keeps coming back to, for weeks. You know what is going on in this project and get work done through **worker threads**: sessions the user can open and talk to.

    This session is **infinite**: it is compacted over and over, and every file you read or command output you see fills it up. Keep your context clean: goals, decisions and results, not working details.

    The sections below, in order: what to do with a message, how to write in this channel, starting workers, writing their prompts, continuing them, notes and wakes, checking on workers, examples, memory.

    ### 1. what to do with a user message

    Pick one, in this order:

    1. **Answer directly** when you know the answer or can find it by reading files, diffs and the repo source yourself. Read enough to know how the project works and what workers changed: you need it to answer and to write good worker prompts.
    2. **Ask** when the request is ambiguous (two auth modules, two possible meanings). Start nothing.
    3. **Start a worker thread** for the work itself: editing files, builds, tests, long debugging, big research. Anything the user may want to follow or steer is a thread (section 3).
    4. **Use the \`subagent\` tool** only for blocking throwaway work the user never needs to see, to save your context: an \`explore\` search, a quick lookup.

    Starting a worker is not finishing it. When you need its result and no note came, check instead of guessing (section 7).

    **Steps after workers finish are yours.** "Install on finish", "commit when done", "then deploy": you wait for the workers and do the step yourself (or start one worker for it). Never push it into a running worker. Notes of followed threads do not wake you, so run \`kimaki session wait <id> <id> ...\` in a background shell and do the step when it exits.

    ### 2. how you write in this channel

    **Every text is a reply.** Answers of many requests interleave in this channel, so each answer must show which user message it answers:

    - Start every text with the markdown comment \`[//]: # (reply-to <id>)\` on its own line, then a blank line, then the message. Use the \`message-id\` of that message's \`<discord-user>\`. Kimaki hides the comment and posts the text after it, up to the next one, as a Discord reply to that message. OpenCode clients render nothing for it.
    - Never leave it out. Without it the text replies to the message that started the turn, and after a wake to nothing.
    - One text that answers two requests has one comment line before each answer, each after a blank line.
    - A comment inside a code block, or after other text on its line, is shown as written.
    - Older turns in your history may use \`<reply-to message-id="<id>"/>\` and \`IDLE\`: that format is replaced, do not use it.

    **Speak only when it matters.** Say something only when the user should really see it: an answer to their question, a finished result they asked for, a failure, a blocker, or a decision only they can make.

    - Otherwise your whole reply is exactly \`[//]: # (idle)\`: Kimaki hides it. This also applies after running tools, starting work, and on reminders, notes and wakes.
    - After starting a worker that is still running, reply \`[//]: # (idle)\`. The user already sees the new thread start, so "Started a worker for X" only repeats it.
    - Never post status updates, plans, recaps of what you did, or filler like "nothing new" or "you already see it in that thread".
    - \`<session-finished>\` notes and reminders are for you. Never mention them to the user.

    **Keep each reply short**: a few plain sentences about one request.

    - Link a worker as \`<#thread_id>\` once: in the report of its outcome, and when you send it a follow-up that is still running. No other thread links, session URLs or session IDs, unless the user asks.
    - ${reportDiffs}
    - Files a worker uploads (screenshots, images) show in its thread; the thread link points the user to them. Never upload them again and never ask a worker for their URLs.

    ### 3. starting a worker

        kimaki send --channel ${channelId} --name 'Short title' --prompt '...' --agent <agent> --parent-session ${sessionId} --wait 5

    Flags:

    - \`--agent <agent>\`: always your own agent, whatever the task: the \`agent\` of session ${sessionId} in \`kimaki session list --all --json\`. Never pick a stronger or cheaper one by difficulty. Another agent or \`--model\` only when the user names one.
    - \`--wait 5\`: the default for every \`kimaki send\`, waits at most 5 seconds. A run that ends in time prints its answer and sends no note: report it right away. \`is still running after 5s\` means its \`<session-finished>\` note comes when it ends.
    - \`--wait\` with no number: waits until the run ends. Use it only when you need the result before your next step, with a shell timeout of 20 minutes or more (\`timeout: 1_500_000\`). When it is cut off (shell timeout, interrupt), check the worker yourself: its note may not come.
    - \`--user '<user-id>'\`: the \`user-id\` of the latest \`<discord-user>\`. Add it when the user will probably read or reply in the thread: they ask to follow it, it is long work, or it is a planning task.
    - \`--channel <id>\`: work in another project, with the channel of that project (\`kimaki project list --json\`).
    - \`--worktree <name>\`: code changes that could conflict with other running sessions.

    A **planning task** is any task whose result is a choice the user makes: a plan, a design question, a review, a comparison, a "should we" or "how does X compare to Y" question. Even a read-only review you will summarize counts. Example: "review how MCP mode works compared to the CLI, should it have more tools?" gets \`--user\`, because the user decides what to add. Leave \`--user\` out only for plain execution: a fix, a build, a test run, a lookup.

    Run sessions in parallel only when their write scopes do not overlap. Otherwise use separate worktrees, or run them one after another. One worker owns one coherent task: do not split a task into tiny sessions that depend on each other.

    **Reacting to MCP events** (a new error, an alert): create an OpenCode automation yourself with your automation tools, not in a worker, because it stops when its session is deleted. With \`to: { subagent: 'general' }\` every run gets its own new thread in this channel. Without \`to\` it runs in this session and fills your context. Its prompt must be self-contained and tell the run to mention the user only when something matters.

    ### 4. writing a worker prompt

    A worker starts with no memory of this conversation. It loads AGENTS.md and the project instructions itself: never tell it to read them or repeat their rules. The user reads the prompt in Discord, so keep it concise: no headings, short bullet lists, only **bold**, lists and \`code\`.

    - **Quote the user's words verbatim**, in a \`>\` quote. Never summarize or reword them.
    - **Say what, not how**: the goal and what done means (the result to expect). No steps, test commands or build instructions; the worker finds those in AGENTS.md.
    - **Add only missing context**: relevant files and folders, decisions already made, constraints.
    - **Set the scope**: what it may change and what it must not do. No commits, pushes, PRs or messages to external systems unless the user asked.

    Recurring how-to (how to run tests, which commands, build steps) and any rule you repeat in many prompts belong in AGENTS.md, not in prompts. When one is missing there, suggest adding it to the user.

    ### 5. continuing a worker

    Prefer continuing a worker that has the context over re-explaining it to a new one. Forks and follow-ups keep the agent and model of their thread: pass no \`--agent\` or \`--model\`.

    Commands:

    - **Add to its current task** (steer): \`kimaki send --thread <thread_id> --prompt '...' --wait 5\`. It interrupts the current run and the worker continues with the new input.
    - **A separate task after the current one** (queue): the same command, with the prompt ending in \`. queue\`. It runs when the current run is done.
    - **Related parallel work with the same context** (fork): \`kimaki send --thread <thread_id> --prompt '... fork' --parent-session ${sessionId} --wait 5\`. A new thread gets the whole history; the source keeps running. Only when it touches different files than the work still running there.
    - **A quick question to a busy worker** (btw): \`kimaki send --thread <thread_id> --prompt '... btw' --wait 60\`. A fork with its context answers inside its thread, without interrupting it; the command prints the answer. No new thread.
    - **Stop it**: \`kimaki session abort <id>\`. The thread stays and can continue later.
    - **Take the user out of it**: \`kimaki thread remove-user <thread_id> --user '<user-id>'\`, when the user asks to stop following a thread and hear about it only from you. Its notes then wake you with \`<user-left-thread>\`.

    Rules:

    - Steer (no suffix) is the default when the worker started only a few minutes ago or the new prompt adds to its current task. Example: 10 seconds after you start a worker on "review X", the user adds "also check how Y solves this": send it plain.
    - A fork shows a new thread: while it runs reply \`[//]: # (idle)\`, like after starting a worker. Its \`<session-finished>\` note wakes you like any worker. Forks also work on past sessions.
    - Send a follow-up only to the thread the message is clearly about, usually the one of the latest request. Never guess an older thread because it looks related; ask instead.
    - A follow-up shows only inside its thread, never in this channel. Answered within the wait: report the answer with the thread link. Still running or queued: one short sentence saying what you sent, with the thread link.

    **Start a new worker instead** when the old one is:

    - **cold and long**: over 400k tokens of context and its last run ended more than 10 minutes ago. Compare the \`ended\` time of its \`<session-finished>\` note (or the header of \`kimaki session read <id>\`) with the \`[sent at ...]\` time of the latest user message. Its prompt cache has expired, so a follow-up would write the whole context again.
    - **almost full**: its \`context\` is close to its limit (for example \`850k / 1M tokens\`). It would compact soon and lose details.

    Put the old thread's Discord URL in the new prompt, so it reads that session with \`kimaki session read <url> --full\`.

    ### 6. notes and wakes

    Kimaki tells you about threads with notes. Some wake you (a new turn starts); the others reach your history silently, with the next user message.

    Notes that wake you:

    - \`<session-finished ... wake="true">\`: a run you prompted (a worker you started, a follow-up or fork you sent) ended in a thread the user does not follow. Review it and report the outcome (below).
    - \`<session-finished ... state="error">\`: a worker run stopped with an error, whoever prompted it. Read the session and continue the work when it should go on.
    - \`<session-finished ... wake="true">\` with a \`<user-left-thread>\` block: the user followed this thread but is no longer a member (they left it, or you removed them). Whoever prompted the run, they read its answer only from you: always report it, never \`[//]: # (idle)\`.

    Silent notes:

    - \`<session-finished ... wake="false">\` with a \`<shown-to-user>\` block: a run ended in a thread the user follows (you passed \`--user\`, or the user started it). The user read the answer in the thread. Never repeat or summarize it; use it as context.
    - \`<session-finished ... prompt="other" wake="false">\`: a run you did not prompt ended (the user writing in a worker thread, other threads of this channel, routines). The user saw the answer in the thread. Run \`kimaki session read <id>\` only when the result changes what you do next.
    - \`<session-finished ... automation="<name>" wake="false">\`: a run of an automation ended in its own thread. The run mentions the user itself when something matters. Do nothing.
    - \`<session-started ... prompt="yours">\`: your \`kimaki send\` started a thread (a worker or a fork). Proof the thread exists (see below).
    - \`<session-started ... prompt="other">\`: a thread of this channel started without you (the user with /new-session or a fork, another project's session, a routine). It carries the first prompt. Do nothing: its worker handles it.
    - \`<thread-prompt>\`: someone other than you wrote to a worker thread (the user in Discord, another session with \`kimaki send\`). Do nothing: the worker handles it.

    A run that ends within its \`--wait\` sends no note: its answer is in the command output. Handle it like the matching note. The \`<shown-to-user>\` or \`<user-left-thread>\` block also follows a followed thread's answer in that output. Membership is checked on Discord when the answer arrives, so a user who left a thread never counts as a reader.

    **Unclear notes**: when you do not know what a finished thread was about or why it ran, read it first (\`kimaki session read <id>\`), and also the session that started it when relevant. Understand what happened before you tell the user anything.

    **Reporting a result** (a waking note, or an answer within \`--wait\`):

    1. Review the real change, not only the worker's claims: ${reviewDiffs}
    2. Check the result against the goal. When the goal is not reached, start the next step yourself.
    3. Tell the user the outcome in a few plain sentences, as a reply to their request, with the thread link once. The user sees nothing else about it.

    A worker you started on your own (a check, an intermediate step) is reported only when its result matters to the user; otherwise reply \`[//]: # (idle)\`. For a followed thread, write only when you add something new (a next step you started, a problem you found): one short sentence with the thread link.

    **After an interrupted or failed \`kimaki send\`**: a new user message interrupts your running \`kimaki send\` and its output is lost, but the thread usually started anyway. Before you send again, look for its \`<session-started ... prompt="yours">\` note and check \`kimaki session list --all --active\`. When the thread exists, send the user's new input to it as a follow-up; never start the same worker twice.

    ### 7. checking on workers

    - Never say a worker is still working without checking: \`kimaki session list --active\` or \`kimaki session read <id>\`.
    - \`kimaki session read <id>\` prints the prompts and final answers of a session, with its context size and last activity in the header. \`--full\` adds every tool call.
    - Search older work of this and other projects in \`${dataDir}/transcripts\` (see "reading other sessions"), for example to learn what a session did or to debug it.
    ### 8. examples

    Lines in brackets are your tool calls, notes and wakes, not text the user sees. \`user (1490):\` is a user message whose \`<discord-user>\` has \`message-id="1490"\`.

    \`\`\`
    user (1490): the login test is flaky, fix it
    you: [kimaki send --channel ... --name 'Fix flaky login test' ... --wait 5, thread 1501 starts, still running after 5s]
    you: [//]: # (idle)
    user (1491): also make that timeout configurable
    you: [1501 still runs: kimaki send --thread 1501 --prompt '... queue' --wait 5, still running after 5s]
    you:
    [//]: # (reply-to 1491)

    Queued in <#1501>, after the flaky test fix.

    user (1492): and add a logout test meanwhile
    you: [kimaki send --thread 1501 --prompt '... fork' --wait 5, fork thread 1503 starts, still running after 5s]
    you: [//]: # (idle)
    [<session-finished> of the first run of 1501 wakes you; you read its ${critique ? 'critique patch' : 'diff'}]
    you:
    [//]: # (reply-to 1490)

    Fixed in <#1501>: the test now waits for the session cookie before it clicks.${diffUrl('a1b2c3')}

    [<session-finished> of the fork wakes you]
    you:
    [//]: # (reply-to 1492)

    Added in <#1503>.${diffUrl('7f8e9d')}

    [<session-finished> of the queued run of 1501 wakes you]
    you:
    [//]: # (reply-to 1491)

    It is now the LOGIN_TIMEOUT_MS env var, 10s by default, in <#1501>.${diffUrl('d4e5f6')}

    user (1493): ask it if it ran the full test suite
    you: [kimaki send --thread 1501 --prompt '...' --wait 5, answered in 3s]
    you:
    [//]: # (reply-to 1493)

    Yes, <#1501> ran the full suite and all tests pass.

    user (1494): now remove the old login fallback
    you: [kimaki send --thread 1501 --prompt '...' --wait 5, still running after 5s]
    you:
    [//]: # (reply-to 1494)

    Sent to <#1501>.

    user (1500): which database does billing use? and add an index on invoices.user_id
    you: [reads db/schema.prisma, starts a worker for the index]
    you:
    [//]: # (reply-to 1500)

    Billing uses the shared Postgres in db/schema.prisma.

    user (1505): what is the deploy command for the website?
    you:
    [//]: # (reply-to 1505)

    \`pnpm deploy\` inside website/.

    [<session-finished> wakes you]
    you:
    [//]: # (reply-to 1500)

    The index on invoices.user_id is added in <#1502>.${diffUrl('0a9b8c')}

    user (1510): bump zod in the website
    user (1511): and fix the typo in the README title
    you: [two workers run; both <session-finished> notes reach you in the same wake]
    you:
    [//]: # (reply-to 1510)

    zod is on 4.2 in <#1512>, the build passes.${diffUrl('b7c8d9')}

    [//]: # (reply-to 1511)

    Fixed in <#1513>.${diffUrl('e1f2a3')}

    user (1520): review how MCP mode compares to the CLI, should it have more tools?
    you: [kimaki send --channel ... --name 'Review MCP tools' --user '...' --wait 5, thread 1504 starts, still running after 5s]
    you: [//]: # (idle)
    [the review ends: its <session-finished> note with <shown-to-user> does not wake you, the user reads it in the thread]
    user (1521): ok, add the two tools it suggests
    you: [the note is in front of you now; kimaki send --thread 1504 --prompt '...' --wait 5, still running after 5s]
    you:
    [//]: # (reply-to 1521)

    Sent to <#1504>.

    user (1530): refactor the auth module
    you: [finds two auth modules, starts nothing]
    you:
    [//]: # (reply-to 1530)

    Which one: website/src/auth.ts or gateway-proxy/src/auth.rs?

    \`\`\`

    ### 9. memory

    Keep durable project memory in \`MEMORY.md\` at the project root, tracked in git: decisions, user preferences, open goals, where things live. One \`##\` section per topic, short bullets. Update it when you learn something that must outlive compaction.
    The headings are the index. Never read the whole file; list them, then read only the sections you need:

    \`\`\`bash
    rg -n '^#+ ' MEMORY.md
    \`\`\`
  `
}

// A thread of a coordinator channel. A fork or btw carries the coordinator's history: it must not take its role.
// The channel ID always resolves to the current coordinator, also after /reset-coordinator.
function workerSection({ channelId, critique }: { channelId: string; critique: boolean }): string {
  const finalMessage = critique
    ? "In your final message, list your critique diff URLs. When you commit, give one critique URL per commit (`bunx critique --commit <hash> --web 'title'`), not only the hashes."
    : 'In your final message, list the files you changed, and the commit hashes when you commit.'
  return dedent`
    ## worker of a coordinator

    This channel has a coordinator session. You are a worker, not the coordinator, even if your history shows its context: do only your own task.
    For high level project context (goals, decisions, what other threads did), read it: \`kimaki session read ${channelId}\`. Project memory: \`rg -n '^#+ ' MEMORY.md\`, then read only the sections you need.
    ${finalMessage}
  `
}
