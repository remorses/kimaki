// The event loop (spec 6.3, 27.2): routes every OpenCode event of the single
// /api/event stream to its Discord thread, folds it with reduce(), stores the
// new view and hands the effects to the executor. Folding is synchronous:
//
//   onEvent ─▶ sessionThreads ─▶ threadId ─▶ reduce ─▶ store ─▶ effects.run (never awaited)
//
// The SSE reader must never block: the server drops subscribers whose
// 4096-event buffer overflows. Two cases wait for a lookup, and hold their
// events in arrival order meanwhile:
//
//   unknown session  walk parentID with session.get until a bound session
//                    (subagents that started before a bot restart). Sessions
//                    that lead to no thread (TUI sessions) are dropped.
//                    An automation run opens its own thread here (automation-threads.ts).
//   cold thread      a bound thread without a view yet (bound in an earlier
//                    bot run): read its project channel and directory once.

import { ChannelType, DiscordAPIError, Events, RESTJSONErrorCodes, type Client } from 'discord.js'

import type { Analytics } from './analytics.ts'
import type { AutomationThreads } from './automation-threads.ts'
import { automationPrompt, isRunSession } from './automations.ts'
import { verbosityFromV1, type KimakiDb } from './db.ts'
import type { EffectsRunner } from './effects.ts'
import { DbError, DiscordError, OpenCodeError } from './errors.ts'
import { createLogger } from './logger.ts'
import type { ConnectContext, OpenCodeClient, V2Event } from './opencode-server.ts'
import { formatDuration, type EventRecorder } from './session-events.ts'
import { queuedItems } from './queue.ts'
import type { BotStore, State } from './store.ts'
import {
  conversationTyping,
  emptyView,
  eventSessionId,
  isKimakiEvent,
  jobEvent,
  reduce,
  type Effect,
  type KimakiEvent,
  type Prefs,
  type SessionSnapshot,
  type ThreadEvent,
} from './thread-reducer.ts'

const logger = createLogger('EVENTS')

const LOAD_RETRIES = 5
const LOAD_RETRY_MS = 2_000
const MAX_HELD_EVENTS = 1_000
// Events that can change model context windows (opencode client data.ts does the same).
const CATALOG_EVENTS: ReadonlySet<string> = new Set(['model.updated', 'provider.updated', 'integration.updated', 'credential.updated', 'credential.switched'])

type Held = { events: ThreadEvent[]; loading: boolean; failures: number }

type ThreadSnapshot = { threadId: string; event: Extract<KimakiEvent, { type: 'kimaki.snapshot' }> }

// `replayedAt`: the thread already shows the history up to then, so older held events are duplicates.
type FoundThread = { threadId: string; chain: ChildLink[]; replayedAt: number | null }

type ChildLink = { sessionId: string; agent: string; parentId: string }

function hold(map: Map<string, Held>, key: string, event: ThreadEvent): Held {
  const entry = map.get(key) ?? { events: [], loading: false, failures: 0 }
  map.set(key, entry)
  entry.events.push(event)
  // Bounded: a lookup that keeps failing must not grow forever.
  if (entry.events.length > MAX_HELD_EVENTS) entry.events.shift()
  return entry
}

// The prompt of a run whose start was seen live. `created` alone: the prompt is still on its way.
function runStart(events: readonly ThreadEvent[]) {
  const created = events.some((event) => event.type === 'session.created')
  for (const event of events) {
    if (event.type !== 'session.inbox.enqueued') continue
    const { item } = event.data
    // Other items can come first, for example the git branch note of the plugin.
    const prompt = item.type === 'synthetic' || item.type === 'user' ? automationPrompt(item.payload) : null
    if (prompt) return { created, prompt }
  }
  return { created, prompt: null }
}

// A root session execution that finished. error: null on success.
export type RunEnded = { threadId: string; sessionId: string; error: string | null }

export function createEventLoop({
  store,
  db,
  discord,
  effects,
  recorder,
  analytics,
  automationThreads,
  onRunEnded,
  onTranscriptDue,
}: {
  store: BotStore
  db: KimakiDb
  discord: Client
  effects: EffectsRunner
  recorder: EventRecorder
  analytics: Analytics
  automationThreads: Pick<AutomationThreads, 'open' | 'waitsForUser'>
  // Every finished or failed run of a thread's root session (voice call notifications).
  onRunEnded: (run: RunEnded) => void
  // A root session stopped running (also after an interrupt): its transcript file is stale.
  onTranscriptDue: (sessionId: string) => void
}) {
  // The client of the current connection, set before hydration starts.
  const connection: { client: OpenCodeClient | null } = { client: null }
  // Model names and context window sizes ("providerID/modelID" -> info) by directory.
  // Cleared on connect; reloaded when the catalog changes (a /login adds a
  // provider). `models` is null while the first load runs; a reload keeps the
  // old models until it finishes. Failed loads are removed so the next call retries.
  const modelCatalog = new Map<string, { load: Promise<void>; models: Prefs['models'] | null }>()
  const coldThreads = new Map<string, Held>()
  const unknownSessions = new Map<string, Held>()
  const ignoredSessions = new Set<string>()

  // Resolves when the models of `directory` are known (or failed to load).
  // `reload`: read them again even when cached or loading.
  function loadModels(directory: string, { reload = false } = {}): Promise<void> {
    const client = connection.client
    if (!client) return Promise.resolve()
    const existing = modelCatalog.get(directory)
    if (existing && !reload) return existing.load
    const models = client.model.list({ location: { directory } }).catch((e) => new OpenCodeError({ operation: 'model.list', cause: e }))
    const load = models.then((result) => {
      // A reconnect or a newer reload replaced this load: its result is stale.
      if (modelCatalog.get(directory)?.load !== load) return
      if (result instanceof Error) {
        modelCatalog.delete(directory)
        logger.warn(result)
        return
      }
      const models = Object.fromEntries(result.data.map((model) => [`${model.providerID}/${model.id}`, { name: model.name, context: model.limit.context }]))
      modelCatalog.set(directory, { load, models })
    })
    modelCatalog.set(directory, { load, models: existing?.models ?? null })
    return load
  }

  // Every change of thread views goes through here. The reducer's typing only
  // sees its own view; typing follows conversationTyping instead, which also
  // changes in the coordinator of the thread's channel.
  function commit({ threadId, effects: produced = [], update }: { threadId: string; effects?: readonly Effect[]; update: (state: State) => Partial<State> }) {
    const before = store.getState().threads
    store.setState(update)
    const after = store.getState().threads
    const typing = (id: string): Effect[] => {
      const on = conversationTyping({ threads: after, threadId: id })
      return conversationTyping({ threads: before, threadId: id }) === on ? [] : [{ type: 'typing', on }]
    }
    // A removed view: effects.dispose() already stopped its typing.
    if (after[threadId]) effects.run(threadId, [...typing(threadId), ...produced.filter((effect) => effect.type !== 'typing')])
    const channelId = (after[threadId] ?? before[threadId])?.channelId
    if (channelId && channelId !== threadId) effects.run(channelId, typing(channelId))
  }

  // Folds one event into a loaded view.
  function fold(threadId: string, event: ThreadEvent) {
    const state = store.getState()
    const view = state.threads[threadId]
    if (!view) return
    const verbosity = state.verbosity[view.channelId] ?? verbosityFromV1(null)
    const models = modelCatalog.get(view.directory)?.models ?? {}
    const result = reduce({ view, event, prefs: { verbosity, models } })
    if (result.view === view) effects.run(threadId, result.effects)
    else commit({ threadId, effects: result.effects, update: (current) => ({ threads: { ...current.threads, [threadId]: result.view } }) })
    if (event.type === 'session.moved' && event.data.sessionID === view.sessionId) void loadModels(event.data.location.directory)
  }

  // One line per run start and end of a root session, so the log shows what each thread did.
  function logRun(threadId: string, event: ThreadEvent) {
    if (isKimakiEvent(event)) return
    const { roots, threads } = store.getState()
    const sessionId = eventSessionId(event)
    if (!sessionId || roots[threadId] !== sessionId) return
    const where = `thread ${threadId} (${sessionId})`
    // Read before the fold clears it.
    const turn = threads[threadId]?.turn
    const summary = (at: number) =>
      turn ? ` after ${formatDuration(at - turn.startedAt)}${turn.model ? `, ${turn.model.providerID}/${turn.model.id}` : ''}, ${turn.tokens} tokens` : ''
    switch (event.type) {
      case 'session.execution.started':
        return logger.log(`run started in ${where}`)
      case 'session.execution.succeeded':
        return logger.log(`run finished in ${where}${summary(event.created)}`)
      case 'session.execution.interrupted':
        return logger.log(`run interrupted in ${where}${summary(event.created)}`)
      case 'session.execution.failed':
        return logger.warn(`run failed in ${where}${summary(event.created)}: ${event.data.error.message}`)
      case 'session.retry.scheduled':
        return logger.warn(`retry ${event.data.attempt} in ${where}: ${event.data.error.message}`)
    }
  }

  // The thread's root session or one of its btws: a conversation of its own, not a subagent.
  function isTopSession(threadId: string, sessionId: string): boolean {
    const { roots, btws } = store.getState()
    return roots[threadId] === sessionId || btws[sessionId] === threadId
  }

  // btw sessions bound to a thread, for a new view of it.
  function btwsOf(threadId: string): string[] {
    return Object.entries(store.getState().btws).flatMap(([sessionId, thread]) => (thread === threadId ? [sessionId] : []))
  }

  // Every event of a thread enters here exactly once.
  function deliver(threadId: string, event: ThreadEvent) {
    logRun(threadId, event)
    recorder.record(threadId, event)
    if (!isKimakiEvent(event)) analytics.observe(event, store.getState().roots[threadId] === eventSessionId(event))
    // Interrupted runs are skipped: a new message or /abort caused them.
    if ((event.type === 'session.execution.succeeded' || event.type === 'session.execution.failed') && isTopSession(threadId, event.data.sessionID)) {
      onRunEnded({ threadId, sessionId: event.data.sessionID, error: event.type === 'session.execution.failed' ? event.data.error.message : null })
    }
    if (
      (event.type === 'session.execution.succeeded' || event.type === 'session.execution.failed' || event.type === 'session.execution.interrupted') &&
      isTopSession(threadId, event.data.sessionID)
    ) {
      onTranscriptDue(event.data.sessionID)
    }
    // A snapshot has the ones asked while the bot was away.
    const waits = event.type === 'kimaki.snapshot'
      ? event.sessions.some((session) => session.forms.length + session.permissions.length > 0)
      : event.type === 'form.created' || event.type === 'permission.asked'
    if (waits) automationThreads.waitsForUser(threadId)
    if (store.getState().threads[threadId] && !coldThreads.has(threadId)) return fold(threadId, event)
    hold(coldThreads, threadId, event)
    void loadView(threadId)
  }

  // A thread bound in an earlier run: its channel (for verbosity) and the
  // session's directory, then the held events in order.
  async function loadView(threadId: string): Promise<void> {
    const entry = coldThreads.get(threadId)
    if (!entry || entry.loading) return
    entry.loading = true
    const sessionId = store.getState().roots[threadId]
    const loaded = await (async () => {
      if (!sessionId) return null
      // Before READY the guild cache is empty and channels.fetch returns null for every thread.
      if (!discord.isReady()) await new Promise<void>((resolve) => discord.once(Events.ClientReady, () => resolve()))
      const thread = await discord.channels.fetch(threadId).catch((e) => e instanceof DiscordAPIError && e.code === RESTJSONErrorCodes.UnknownChannel ? null : new DiscordError({ operation: `fetch thread ${threadId}`, cause: e }))
      if (thread instanceof Error) return thread
      // A coordinator channel is its own conversation.
      const channelId = thread?.isThread() ? thread.parentId : thread?.type === ChannelType.GuildText ? thread.id : null
      if (!channelId) return null
      const project = await db.query.channel_directories.findFirst({ where: { channel_id: channelId } }).catch((e) => new DbError({ operation: 'read channel_directories', cause: e }))
      if (project instanceof Error) return project
      if (!project) return null
      const client = connection.client
      if (!client) return new OpenCodeError({ operation: 'load session directory while disconnected' })
      const info = await client.session.get({ sessionID: sessionId }).catch((cause) => new OpenCodeError({ operation: 'read session directory', cause }))
      if (info instanceof Error) return info
      await loadModels(info.location.directory)
      return { channelId, directory: info.location.directory }
    })()
    entry.loading = false
    if (loaded instanceof Error && entry.failures < LOAD_RETRIES) {
      // Transient Discord, SQLite or OpenCode failure: keep the events and retry.
      entry.failures++
      logger.warn(`thread ${threadId} load failed (${entry.failures}/${LOAD_RETRIES})`, loaded)
      setTimeout(() => void loadView(threadId), LOAD_RETRY_MS * entry.failures)
      return
    }
    coldThreads.delete(threadId)
    // Unbound, rebound or gone meanwhile: the held events belong to no view.
    if (!sessionId || !loaded || loaded instanceof Error || store.getState().roots[threadId] !== sessionId) {
      logger.warn(`dropping ${entry.events.length} events of thread ${threadId}`, loaded instanceof Error ? loaded : '(no project channel)')
      return
    }
    if (!store.getState().threads[threadId]) {
      const view = emptyView({ sessionId, channelId: loaded.channelId, directory: loaded.directory, isNew: false, coordinator: threadId === loaded.channelId, btws: btwsOf(threadId) })
      commit({ threadId, update: (current) => ({ threads: { ...current.threads, [threadId]: view } }) })
    }
    for (const event of entry.events) fold(threadId, event)
  }

  // Walks parentID up to a bound session. null = confirmed unrelated (no parent
  // leads to a thread); an Error = lookup failed, try again later.
  // `openRuns`: an automation run on the way opens its own thread, else it counts as unrelated.
  async function findAncestorThread({
    client,
    sessionId,
    openRuns,
    signal,
  }: {
    client: OpenCodeClient
    sessionId: string
    openRuns: boolean
    signal?: AbortSignal
  }): Promise<OpenCodeError | null | FoundThread> {
    const chain: ChildLink[] = []
    let current = sessionId
    for (let depth = 0; depth <= 8; depth++) {
      const threadId = store.getState().sessionThreads[current]
      if (threadId) return { threadId, chain, replayedAt: null }
      const info = await client.session.get({ sessionID: current }, { signal }).catch((e) => new OpenCodeError({ operation: 'session.get', cause: e }))
      if (info instanceof Error) return info
      if (isRunSession(current)) {
        if (!openRuns) return null
        const { created, prompt } = runStart(unknownSessions.get(current)?.events ?? [])
        const opened = await automationThreads.open({ info, prompt: created ? prompt : null })
        if (opened) return { ...opened, chain }
        // No thread of its own: it shows in the owner's thread, like a subagent.
      }
      if (!info.parentID) return null
      chain.unshift({ sessionId: current, agent: info.agent ?? 'subagent', parentId: info.parentID })
      current = info.parentID
    }
    return null
  }

  function adoptChain({ threadId, chain }: Pick<FoundThread, 'threadId' | 'chain'>) {
    for (const link of chain) {
      store.setState((current) => ({ sessionThreads: { ...current.sessionThreads, [link.sessionId]: threadId } }))
      deliver(threadId, { type: 'kimaki.child', ...link })
    }
  }

  async function resolveUnknownSession(sessionId: string) {
    const entry = unknownSessions.get(sessionId)
    const client = connection.client
    if (!entry || entry.loading || !client) return
    entry.loading = true
    const found = await findAncestorThread({ client, sessionId, openRuns: true })
    entry.loading = false
    if (found instanceof Error) {
      // Keep the held events; the next event of this session retries.
      logger.warn(`cannot resolve session ${sessionId}`, found)
      return
    }
    unknownSessions.delete(sessionId)
    if (!found) {
      ignoredSessions.add(sessionId)
      return
    }
    adoptChain(found)
    const { threadId, replayedAt } = found
    for (const event of entry.events) {
      if (replayedAt === null || !('created' in event) || event.created > replayedAt) deliver(threadId, event)
    }
  }

  // What OpenCode runs and waits on now, per thread: busy state, root
  // directory, queue, questions and permissions. Children that started while
  // the bot was away are adopted through their parentID chain first.
  // `threadIds`: only these threads; default every thread with a view or an
  // active session. Waiting state is read only where it can exist: active
  // sessions, and sessions whose questions, permissions or queue a view shows.
  async function snapshots({
    client,
    signal,
    threadIds,
    beforeRead,
  }: {
    client: OpenCodeClient
    signal: AbortSignal
    threadIds?: readonly string[]
    // Called after adopting children, right before the state reads start.
    beforeRead?: () => void
  }): Promise<OpenCodeError | ThreadSnapshot[]> {
    const active = await client.session.active({ signal }).catch((e) => new OpenCodeError({ operation: 'session.active', cause: e }))
    if (active instanceof Error) return active
    const unknown = Object.keys(active).filter((id) => !store.getState().sessionThreads[id] && !ignoredSessions.has(id))
    const found = await Promise.all(unknown.map((sessionId) => findAncestorThread({ client, sessionId, openRuns: false, signal })))
    if (signal.aborted) return new OpenCodeError({ operation: 'sync (superseded)' })
    for (const result of found) {
      if (result && !(result instanceof Error)) adoptChain(result)
    }
    beforeRead?.()
    const { threads, sessionThreads, roots } = store.getState()
    const activeIds = Object.keys(active)
    const targets = threadIds ?? [...new Set([...Object.keys(threads), ...activeIds.flatMap((id) => sessionThreads[id] ?? [])])]
    const at = Date.now()
    const knownShells = targets.some((threadId) => Object.keys(threads[threadId]?.shells ?? {}).length > 0)
    const activeShellIds = knownShells
      ? await client.debug.location.list({ signal }).then(async (locations) => {
        const pages = await Promise.all(locations.map((location) => client.shell.list({ location }, { signal })))
        return pages.flatMap(({ data }) => data.flatMap((shell) => shell.status === 'running' ? [shell.id] : []))
      }).catch((cause) => new OpenCodeError({ operation: 'sync running shells', cause }))
      : []
    if (activeShellIds instanceof Error) return activeShellIds
    const results = await Promise.all(
      targets.map(async (threadId): Promise<OpenCodeError | ThreadSnapshot | null> => {
        const root = roots[threadId]
        if (!root) return null
        const view = threads[threadId]
        const activeSessionIds = activeIds.filter((id) => sessionThreads[id] === threadId)
        const shown = view ? [...Object.values(view.forms), ...Object.values(view.permissions)].map((item) => item.sessionId) : []
        const queued = view && queuedItems(view).length > 0 ? [root] : []
        const sessionIds = [...new Set([...activeSessionIds, ...shown, ...queued])]
        const [info, sessions] = await Promise.all([
          // A deleted session keeps its last known directory.
          client.session.get({ sessionID: root }, { signal }).catch(() => null),
          Promise.all(sessionIds.map((sessionId) => readSession({ client, sessionId, isRoot: sessionId === root, signal }))),
        ])
        const failed = sessions.find((session) => session instanceof Error)
        if (failed instanceof Error) return failed
        const directory = info?.location.directory ?? null
        if (directory) await loadModels(directory)
        const event: ThreadSnapshot['event'] = {
          type: 'kimaki.snapshot',
          at,
          directory,
          activeSessionIds,
          activeShellIds: activeShellIds.filter((id) => view?.shells[id] !== undefined),
          sessions: sessions.filter((session): session is SessionSnapshot => !(session instanceof Error)),
        }
        return { threadId, event }
      }),
    )
    if (signal.aborted) return new OpenCodeError({ operation: 'sync (superseded)' })
    const failed = results.find((result) => result instanceof Error)
    if (failed instanceof Error) return failed
    return results.filter((result): result is ThreadSnapshot => result !== null && !(result instanceof Error))
  }

  async function readSession({ client, sessionId, isRoot, signal }: { client: OpenCodeClient; sessionId: string; isRoot: boolean; signal: AbortSignal }): Promise<OpenCodeError | SessionSnapshot> {
    const [inbox, forms, permissions] = await Promise.all([
      isRoot ? client.session.inbox.list({ sessionID: sessionId }, { signal }).catch((e) => new OpenCodeError({ operation: 'session.inbox.list', cause: e })) : null,
      client.session.form.list({ sessionID: sessionId }, { signal }).catch((e) => new OpenCodeError({ operation: 'session.form.list', cause: e })),
      client.permission.list({ sessionID: sessionId }, { signal }).catch((e) => new OpenCodeError({ operation: 'permission.list', cause: e })),
    ])
    if (inbox instanceof Error) return inbox
    if (forms instanceof Error) return forms
    if (permissions instanceof Error) return permissions
    return { sessionId, inbox, forms, permissions }
  }

  return {
    // Bindings, channel verbosity and coordinator mode from SQLite. Several bindings can share a
    // session after V1 /resume; the most recently updated one wins.
    async load(): Promise<DbError | void> {
      const [rows, btws, verbosity, coordinator] = await Promise.all([
        db.query.thread_sessions.findMany({ orderBy: { updated_at: 'asc' } }).catch((e) => new DbError({ operation: 'read thread_sessions', cause: e })),
        db.query.btw_sessions.findMany().catch((e) => new DbError({ operation: 'read btw_sessions', cause: e })),
        db.query.channel_verbosity.findMany().catch((e) => new DbError({ operation: 'read channel_verbosity', cause: e })),
        db.query.channel_coordinator.findMany().catch((e) => new DbError({ operation: 'read channel_coordinator', cause: e })),
      ])
      if (rows instanceof Error) return rows
      if (btws instanceof Error) return btws
      if (verbosity instanceof Error) return verbosity
      if (coordinator instanceof Error) return coordinator
      store.setState({
        roots: Object.fromEntries(rows.map((row) => [row.thread_id, row.session_id])),
        btws: Object.fromEntries(btws.map((row) => [row.session_id, row.thread_id])),
        sessionThreads: Object.fromEntries([...btws, ...rows].map((row) => [row.session_id, row.thread_id])),
        verbosity: Object.fromEntries(verbosity.map((row) => [row.channel_id, verbosityFromV1(row.verbosity)])),
        coordinator: Object.fromEntries(coordinator.map((row) => [row.channel_id, row.enabled === 1])),
      })
    },

    // A session this bot created, forked or resumed for a thread. Called before
    // the first prompt, so the whole first turn is routed. `first`: internal
    // events folded before any live event (history replay).
    async bind({
      threadId,
      sessionId,
      channelId,
      directory,
      isNew,
      first = [],
    }: {
      threadId: string
      sessionId: string
      channelId: string
      directory: string
      // New sessions show a banner on their first step; forks do not.
      isNew: boolean
      first?: readonly KimakiEvent[]
    }): Promise<void> {
      ignoredSessions.delete(sessionId)
      // A lookup in progress (an automation run) delivers its held events itself.
      if (!unknownSessions.get(sessionId)?.loading) unknownSessions.delete(sessionId)
      coldThreads.delete(threadId)
      const btws = btwsOf(threadId)
      commit({
        threadId,
        update: (current) => ({
          roots: { ...current.roots, [threadId]: sessionId },
          // A rebound thread (a gone session replaced) keeps routing its btws.
          sessionThreads: { ...current.sessionThreads, ...Object.fromEntries(btws.map((id) => [id, threadId])), [sessionId]: threadId },
          threads: { ...current.threads, [threadId]: emptyView({ sessionId, channelId, directory, isNew, coordinator: threadId === channelId, btws }) },
        }),
      })
      // Same synchronous turn as the routing change: no live event can come first.
      for (const event of first) deliver(threadId, event)
      // Before the first prompt, so a compaction line can show the context percent.
      await loadModels(directory)
    },

    // A btw session answers in this thread (sessions.ts): before its first prompt, and again
    // before a follow-up, which also reaches a btw that a rebind or a cold view lost.
    bindBtw({ threadId, sessionId }: { threadId: string; sessionId: string }): void {
      ignoredSessions.delete(sessionId)
      store.setState((current) => ({
        btws: { ...current.btws, [sessionId]: threadId },
        sessionThreads: { ...current.sessionThreads, [sessionId]: threadId },
      }))
      deliver(threadId, { type: 'kimaki.btw', sessionId })
    },

    // A thread loses its session (`/resume` moved the session to a new thread).
    unbind(threadId: string): void {
      coldThreads.delete(threadId)
      effects.dispose(threadId)
      commit({
        threadId,
        update: (current) => {
          const { [threadId]: _root, ...roots } = current.roots
          const { [threadId]: _view, ...threads } = current.threads
          const sessionThreads = Object.fromEntries(Object.entries(current.sessionThreads).filter(([, mapped]) => mapped !== threadId))
          return { roots, threads, sessionThreads }
        },
      })
    },

    // An existing session was bound to this thread (`/resume`, `/fork`). Its
    // live events wait until the snapshot is folded, so a newer event (an
    // execution that ended meanwhile) is never overwritten by older state.
    async syncThread(threadId: string): Promise<OpenCodeError | void> {
      const client = connection.client
      if (!client || coldThreads.has(threadId)) return
      const entry: Held = { events: [], loading: true, failures: 0 }
      const result = await snapshots({ client, signal: AbortSignal.timeout(10_000), threadIds: [threadId], beforeRead: () => coldThreads.set(threadId, entry) })
      if (coldThreads.get(threadId) === entry) coldThreads.delete(threadId)
      if (!(result instanceof Error)) for (const snapshot of result) deliver(snapshot.threadId, snapshot.event)
      for (const event of entry.events) fold(threadId, event)
      if (result instanceof Error) return result
    },

    // Held live events wait while this runs (connect protocol, spec 6.8).
    async onConnect({ client, signal }: ConnectContext): Promise<OpenCodeError | void> {
      connection.client = client
      // A new connection may bring new providers, and old unrelated sessions are gone.
      modelCatalog.clear()
      ignoredSessions.clear()
      const result = await snapshots({ client, signal })
      if (result instanceof Error) return result
      for (const snapshot of result) deliver(snapshot.threadId, snapshot.event)
    },

    // Internal events (agent UI) go through the same fold as OpenCode events.
    dispatch(threadId: string, event: KimakiEvent): void {
      deliver(threadId, event)
    },

    onEvent(raw: V2Event): void {
      if (CATALOG_EVENTS.has(raw.type)) {
        // Credential events have no location: they can change every directory.
        const directories = raw.location ? [raw.location.directory] : [...modelCatalog.keys()]
        for (const directory of directories) {
          if (modelCatalog.has(directory)) void loadModels(directory, { reload: true })
        }
        return
      }
      const event = jobEvent(raw) ?? raw
      const sessionId = event.type === 'kimaki.job' ? event.job.sessionID : eventSessionId(event)
      if (!sessionId) return
      const { sessionThreads } = store.getState()
      const threadId = sessionThreads[sessionId]
      // Events held by a lookup go first.
      if (threadId && !unknownSessions.has(sessionId)) return deliver(threadId, event)
      if (ignoredSessions.has(sessionId)) return
      const parentThread = event.type === 'session.created' && event.data.parentID && !isRunSession(sessionId) ? sessionThreads[event.data.parentID] : null
      if (parentThread) {
        store.setState((current) => ({ sessionThreads: { ...current.sessionThreads, [sessionId]: parentThread } }))
        return deliver(parentThread, event)
      }
      const { events } = hold(unknownSessions, sessionId, event)
      // A run gets its thread when OpenCode accepts its prompt: a refused run opens none.
      if (isRunSession(sessionId)) {
        const { created, prompt } = runStart(events)
        if (created && !prompt) {
          if (event.type === 'session.deleted') unknownSessions.delete(sessionId)
          return
        }
      }
      void resolveUnknownSession(sessionId)
    },

    onDisconnect(): void {
      connection.client = null
      // Runs that still wait for their prompt: refused, or catchUp() finds them after the reconnect.
      for (const [sessionId, entry] of unknownSessions) {
        if (!entry.loading && isRunSession(sessionId)) unknownSessions.delete(sessionId)
      }
    },
  }
}

export type EventLoop = ReturnType<typeof createEventLoop>
