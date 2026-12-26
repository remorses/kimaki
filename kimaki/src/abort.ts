// A turn interrupt is not a stop: detached jobs and child sessions can wake it again.
// TODO: use a native stop-tree endpoint when exposed. https://github.com/anomalyco/opencode/blob/dev/packages/core/src/session/stop-tree.ts
import type { OpenCodeClient, SessionInboxInfo } from '@opencode/client'

import { isRunSession } from './automations.ts'
import { oc, rootSession, threadOfSession, type Bot } from './bot.ts'
import { ConfigError, OpenCodeError } from './errors.ts'
import { createLogger } from './logger.ts'
import { cancelPendingUi, clearQueue } from './prompt.ts'
import { isNote } from './queue.ts'
import { isSessionGone } from './sessions.ts'
import { cancelSleep } from './sleeps.ts'

const logger = createLogger('ABORT')
const ABORT_TIMEOUT_MS = 30_000
const CHILD_PAGE_SIZE = 100

// Discover from OpenCode, not the rendered view: it can be cold or miss an idle child's jobs.
// An automation run with its own thread is independent work: only an abort in that thread stops it.
async function discover({ bot, client, owned, signal }: { bot: Bot; client: OpenCodeClient; owned: Set<string>; signal: AbortSignal }) {
  for (const sessionID of owned) {
    let cursor: string | undefined
    do {
      const page = await client.session.list({ parentID: sessionID, limit: CHILD_PAGE_SIZE, cursor }, { signal })
      for (const child of page.data) {
        if (!isRunSession(child.id) || !threadOfSession(bot, child.id)) owned.add(child.id)
      }
      cursor = page.cursor.next ?? undefined
    } while (cursor)
  }
}

// Kimaki notes (coordinator history, `kimaki send --notify-only`) come from independent work: they wait for the next run.
function isKimakiNote(item: SessionInboxInfo): boolean {
  if (item.type !== 'user' && item.type !== 'synthetic') return false
  const source = item.payload.metadata?.['source']
  return isNote(item.payload.metadata) || (typeof source === 'string' && source.startsWith('kimaki-'))
}

// Shells stay in the location they started in, so a session that moved has shells in an older cwd.
async function removeShells({ client, owned, signal }: { client: OpenCodeClient; owned: Set<string>; signal: AbortSignal }) {
  const locations = await client.debug.location.list({ signal })
  const pages = await Promise.all(locations.map(async (location) => ({ location, shells: (await client.shell.list({ location }, { signal })).data })))
  const running = pages.flatMap(({ location, shells }) => shells.flatMap((shell) => {
    const sessionID = shell.metadata['sessionID']
    return shell.status === 'running' && typeof sessionID === 'string' && owned.has(sessionID) ? [{ id: shell.id, location }] : []
  }))
  return Promise.allSettled(running.map((shell) => client.shell.remove(shell, { signal })))
}

// Jobs move to inbox notices, then active executions. Read in that order so none falls through a gap.
async function stopWork({ bot, roots, signal }: { bot: Bot; roots: string[]; signal: AbortSignal }) {
  return oc(bot, 'stop session work', async (client) => {
    const owned = new Set(roots)
    // OpenCode lists the jobs of every descendant, also of independent runs.
    const listJobs = async () => {
      const lists = await Promise.all(roots.map((sessionID) => client.experimental.job.list({ sessionID, descendants: true }, { signal })))
      return lists.flat().filter((job) => owned.has(job.sessionID))
    }
    const stop = (sessionID: string) => client.session.interrupt({ sessionID, resume: false }, { signal })
    while (true) {
      signal.throwIfAborted()
      await discover({ bot, client, owned, signal })
      const jobs = await listJobs()
      // Cancel before joining children: their terminal notices can wake the parent.
      const cancelling = await Promise.allSettled(jobs.filter((job) => job.status === 'running').map((job) => client.experimental.job.cancel({ id: job.id }, { signal })))
      const stopping = await Promise.allSettled([...owned].map(stop))
      // Includes user shells and detached tool shells, scoped by session metadata, not just cwd.
      const removing = await removeShells({ client, owned, signal })
      for (const sessionID of owned) {
        const inbox = await client.session.inbox.list({ sessionID }, { signal })
        await Promise.all(inbox.filter((item) => !isKimakiNote(item)).map((item) => client.session.inbox.cancel({ sessionID, inboxID: item.id }, { signal })))
      }
      const rejected = [...cancelling, ...stopping, ...removing].find((result) => result.status === 'rejected')
      if (rejected?.status === 'rejected') return new OpenCodeError({ operation: 'stop session tree', cause: rejected.reason })

      // wait() follows successor executions too, so it can block the next interrupt on a late wake.
      const settling = await client.session.active({ signal })
      if ([...owned].some((id) => settling[id])) continue
      // Cancellation itself can publish a completion notice. Drain it before acknowledging /abort.
      if ((await listJobs()).length > 0) continue
      const inboxes = await Promise.all([...owned].map((sessionID) => client.session.inbox.list({ sessionID }, { signal })))
      if (inboxes.some((inbox) => inbox.some((item) => !isKimakiNote(item)))) continue
      const active = await client.session.active({ signal })
      if ([...owned].some((id) => active[id])) continue
      // An execution stopped during discovery may have created one last child.
      const before = owned.size
      await discover({ bot, client, owned, signal })
      if (owned.size !== before) continue
      logger.log(`stopped ${owned.size} sessions rooted at ${roots.join(', ')}`)
      return
    }
  })
}

// sessionId scopes CLI abort of a btw; slash /abort stops the root and every btw.
export async function abort(bot: Bot, { threadId, sessionId }: { threadId: string; sessionId?: string }) {
  const root = rootSession(bot, threadId)
  if (root instanceof Error) return root
  if (sessionId && sessionId !== root && bot.store.getState().btws[sessionId] !== threadId) {
    return new ConfigError({ reason: 'This session is not a btw of the requested thread. Run abort in its own thread.' })
  }
  const targets = sessionId ? [sessionId] : [root, ...Object.entries(bot.store.getState().btws).flatMap(([id, thread]) => thread === threadId ? [id] : [])]
  logger.log(`stop requested in ${threadId}: ${targets.join(', ')}`)
  const signal = AbortSignal.timeout(ABORT_TIMEOUT_MS)
  // Stop immediately, even when queue or UI cleanup fails.
  const interrupted = await Promise.all(targets.map(async (sessionID) => ({
    sessionID,
    result: await oc(bot, 'session.interrupt', (client) => client.session.interrupt({ sessionID, resume: false }, { signal })),
  })))
  // A btw deleted in OpenCode keeps its binding: it has no work left to stop.
  const live = interrupted.filter(({ sessionID, result }) => sessionID === root || !(result instanceof Error && isSessionGone(result)))
  const roots = live.map(({ sessionID }) => sessionID)
  await cancelSleep(bot, sessionId ?? root)
  const cleared = sessionId && sessionId !== root ? { cleared: [] } : await clearQueue(bot, { threadId, signal })
  const cancelled = await cancelPendingUi(bot, { threadId, sessionId, signal })
  const stopped = roots.length > 0 ? await stopWork({ bot, roots, signal }) : undefined
  const failure = [...live.map(({ result }) => result), cleared, cancelled, stopped].find((result) => result instanceof Error)
  if (failure instanceof Error) {
    logger.error(`stop incomplete in ${threadId}`, failure)
    return new OpenCodeError({ operation: 'abort incomplete; work may still be running. Retry /abort after checking the OpenCode connection', cause: failure })
  }
  if (cleared instanceof Error) return cleared
  return cleared
}
