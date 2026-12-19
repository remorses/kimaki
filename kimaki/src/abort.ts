// A turn interrupt is not a stop: detached jobs and child sessions can wake it again.
// TODO: use a native stop-tree endpoint when exposed. https://github.com/anomalyco/opencode/blob/dev/packages/core/src/session/stop-tree.ts
import type { OpenCodeClient } from '@opencode/client'

import { oc, rootSession, type Bot } from './bot.ts'
import { ConfigError, OpenCodeError } from './errors.ts'
import { createLogger } from './logger.ts'
import { cancelPendingUi, clearQueue, killShells } from './prompt.ts'
import { cancelSleep } from './sleeps.ts'

const logger = createLogger('ABORT')
const ABORT_TIMEOUT_MS = 30_000
const CHILD_PAGE_SIZE = 100

// Discover from OpenCode, not the rendered view: it can be cold or miss an idle child's jobs.
async function discover({ client, owned, signal }: { client: OpenCodeClient; owned: Set<string>; signal: AbortSignal }) {
  for (const sessionID of owned) {
    let cursor: string | undefined
    do {
      const page = await client.session.list({ parentID: sessionID, limit: CHILD_PAGE_SIZE, cursor }, { signal })
      for (const child of page.data) owned.add(child.id)
      cursor = page.cursor.next ?? undefined
    } while (cursor)
  }
}

// Jobs move to inbox notices, then active executions. Read in that order so none falls through a gap.
async function stopWork({ bot, roots, signal }: { bot: Bot; roots: string[]; signal: AbortSignal }) {
  return oc(bot, 'stop session work', async (client) => {
    const owned = new Set(roots)
    const stop = (sessionID: string) => client.session.interrupt({ sessionID, resume: false }, { signal })
    await Promise.all(roots.map(stop))
    while (true) {
      signal.throwIfAborted()
      await discover({ client, owned, signal })
      const jobs = (await Promise.all(roots.map((sessionID) => client.experimental.job.list({ sessionID, descendants: true }, { signal })))).flat()
      // Cancel before joining children: their terminal notices can wake the parent.
      const cancelling = await Promise.allSettled(jobs.filter((job) => job.status === 'running').map((job) => client.experimental.job.cancel({ id: job.id }, { signal })))
      const stopping = await Promise.allSettled([...owned].map(stop))
      // Includes user shells and detached tool shells, scoped by session metadata, not just cwd.
      const shells = await Promise.all([...owned].map((sessionId) => killShells(bot, { sessionId, signal })))
      const failed = shells.find((result) => result instanceof Error)
      for (const sessionID of owned) {
        const inbox = await client.session.inbox.list({ sessionID }, { signal })
        await Promise.all(inbox.map((item) => client.session.inbox.cancel({ sessionID, inboxID: item.id }, { signal })))
      }
      if (failed instanceof Error) return failed
      const rejected = [...cancelling, ...stopping].find((result) => result.status === 'rejected')
      if (rejected?.status === 'rejected') return new OpenCodeError({ operation: 'stop session tree', cause: rejected.reason })

      // wait() follows successor executions too, so it can block the next interrupt on a late wake.
      const settling = await client.session.active({ signal })
      if ([...owned].some((id) => settling[id])) continue
      // Cancellation itself can publish a completion notice. Drain it before acknowledging /abort.
      const pending = (await Promise.all(roots.map((sessionID) => client.experimental.job.list({ sessionID, descendants: true }, { signal })))).flat()
      if (pending.length > 0) continue
      const inboxes = await Promise.all([...owned].map((sessionID) => client.session.inbox.list({ sessionID }, { signal })))
      if (inboxes.some((inbox) => inbox.length > 0)) continue
      const active = await client.session.active({ signal })
      if ([...owned].some((id) => active[id])) continue
      // An execution stopped during discovery may have created one last child.
      const before = owned.size
      await discover({ client, owned, signal })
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
  const roots = sessionId ? [sessionId] : [root, ...Object.entries(bot.store.getState().btws).flatMap(([id, thread]) => thread === threadId ? [id] : [])]
  logger.log(`stop requested in ${threadId}: ${roots.join(', ')}`)
  const signal = AbortSignal.timeout(ABORT_TIMEOUT_MS)
  // Stop immediately, even when queue or UI cleanup fails.
  const interrupted = await oc(bot, 'session.interrupt', (client) => Promise.all(roots.map((sessionID) => client.session.interrupt({ sessionID, resume: false }, { signal }))))
  await cancelSleep(bot, sessionId ?? root)
  const cleared = sessionId && sessionId !== root ? { cleared: [] } : await clearQueue(bot, { threadId, signal })
  const cancelled = await cancelPendingUi(bot, { threadId, sessionId, signal })
  const stopped = await stopWork({ bot, roots, signal })
  const failure = [interrupted, cleared, cancelled, stopped].find((result) => result instanceof Error)
  if (failure instanceof Error) {
    logger.error(`stop incomplete in ${threadId}`, failure)
    return new OpenCodeError({ operation: 'abort incomplete; work may still be running. Retry /abort after checking the OpenCode connection', cause: failure })
  }
  if (cleared instanceof Error) return cleared
  return cleared
}
