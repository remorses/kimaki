import fs from 'node:fs'
import path from 'node:path'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { afterAll, beforeAll, expect, test } from 'vitest'
import type { BotHandle } from './main.ts'
import { scriptedTurn, seedProjectChannel, startOpencodeTestServer, startTestBot, startTwin, tempDataDir, waitForFooter, waitForSelectMenu, warmUp, type OpencodeTestServer, type TestTwin } from './test/harness.ts'
import { abort, send } from './prompt.ts'
import { waitForSessions } from './session-events.ts'

const exec = promisify(execFile)
const dataDir = tempDataDir()
let server: OpencodeTestServer
let twin: TestTwin
let bot: BotHandle
beforeAll(async () => {
  ;[server, twin] = await Promise.all([startOpencodeTestServer({ matchers: scriptedTurn({ marker: 'wait-form-marker', steps: [{ id: 'wait-question', tool: 'question', input: { questions: [{ question: 'Continue?', header: 'Next', options: [{ label: 'Yes', description: 'Continue' }] }] } }], finalText: 'Question answered' }) }), startTwin()])
  await seedProjectChannel({ dataDir, channelId: twin.channelId, guildId: twin.discord.guildId, directory: server.projectDirectory })
  bot = await startTestBot({ dataDir, twin, server })
  await warmUp({ server })
}, 60_000)
afterAll(async () => {
  await bot?.stop()
  await Promise.all([server?.stop(), twin?.stop()])
  fs.rmSync(dataDir, { recursive: true, force: true })
})
function cli(args: string[]) {
  return exec(process.execPath, ['--import', 'tsx', path.resolve('src/cli.ts'), ...args, '--data-dir', dataDir], {
    cwd: process.cwd(), env: { ...process.env, KIMAKI_LOCK_PORT: String(bot.lock.port), KIMAKI_OPENCODE_SERVICE_FILE: server.serviceFile, KIMAKI_DISCORD_REST_URL: twin.discord.restUrl },
  })
}
test('session read, list, sync, wait, url and events read real session history', async () => {
  const first = await send(bot, { channelId: twin.channelId, prompt: 'Reader content marker' })
  if (first instanceof Error) throw first
  if (!first.sessionId) throw new Error('Expected an AI session')
  await waitForFooter({ discord: twin.discord, threadId: first.threadId })
  const list = await cli(['session', 'list', '--project', server.projectDirectory, '--json'])
  const sync = JSON.parse((await cli(['session', 'sync', '--days', '1', '--json'])).stdout)
  const again = JSON.parse((await cli(['session', 'sync', '--days', '1', '--json'])).stdout)
  const rebuilt = JSON.parse((await cli(['session', 'sync', '--days', '1', '--rebuild', '--json'])).stdout)
  const read = await cli(['session', 'read', first.threadId])
  const wait = await cli(['session', 'wait', first.sessionId, '--timeout', '10s'])
  const url = await cli(['session', 'url', first.sessionId])
  const events = await cli(['session', 'events', first.sessionId])
  expect(await twin.discord.thread(first.threadId).text()).toMatchInlineSnapshot(`
    "--- from: assistant (TestBot)
    -# » **CLI:** Reader content marker
    -# *using deterministic-provider/deterministic-v2 ⋅ build*
    ok
    -# *main ⋅ Ns ⋅ deterministic-v2*"
  `)
  expect(list.stdout).toContain(first.sessionId)
  expect(sync.written + sync.skipped).toBeGreaterThan(0)
  expect([again.written, again.failed, rebuilt.skipped, rebuilt.failed]).toEqual([0, 0, 0, 0])
  expect(fs.readFileSync(path.join(dataDir, 'transcripts', `${first.sessionId}.md`), 'utf8')).toContain('## user')
  expect(fs.readFileSync(path.join(dataDir, 'transcripts', `${first.sessionId}.md`), 'utf8')).toContain('Reader content marker')
  expect(read.stdout).toContain('Reader content marker')
  expect(read.stdout).toMatch(/\ncontext: \d+k? tokens, last run took \S+( \S+)?, last active \S+( \S+)? ago \(\d{4}-/)
  expect(wait.stdout).toContain('Reader content marker')
  expect(url.stdout).toContain(first.threadId)
  expect(events.stdout).toContain('session.execution.succeeded')
  const none = await cli(['session', 'list', '--active', '--all']).catch((error: Error & { code: number }) => error)
  expect(none instanceof Error && none.code).toBe(1)
})

test('session wait waits for many sessions and says a question paused one; active discovery errors use exit 64', async () => {
  const [first, done] = await Promise.all([
    send(bot, { channelId: twin.channelId, prompt: 'wait-form-marker', permissions: ['question:allow'] }),
    send(bot, { channelId: twin.channelId, prompt: 'Second waited session' }),
  ])
  if (first instanceof Error || !first.sessionId || done instanceof Error || !done.sessionId) throw new Error('Expected sessions')
  await Promise.all([waitForSelectMenu({ discord: twin.discord, channelId: first.threadId, prefix: 'form:' }), waitForFooter({ discord: twin.discord, threadId: done.threadId })])
  const result = await cli(['session', 'wait', first.sessionId, done.threadId, '--timeout', '8s'])
  expect(await twin.discord.thread(first.threadId).text()).toMatchInlineSnapshot(`
    "--- from: assistant (TestBot)
    -# » **CLI:** wait-form-marker
    -# *using deterministic-provider/deterministic-v2 ⋅ build*
    **Next**
    Continue?"
  `)
  expect(result.stdout).toContain('Continue?')
  expect(result.stdout.split('\n').filter((line) => line.startsWith('==='))).toEqual([
    `=== ${first.sessionId} is paused: it waits for the user to answer a question, so its work is not done ===`,
    `=== ${done.sessionId} was already idle: its last run ended before the wait started ===`,
  ])
  expect(result.stdout.indexOf('Second waited session')).toBeGreaterThan(result.stdout.indexOf('Continue?'))
  const failure = await exec(process.execPath, ['--import', 'tsx', path.resolve('src/cli.ts'), 'session', 'list', '--active'], {
    env: { ...process.env, KIMAKI_OPENCODE_SERVICE_FILE: path.join(server.root, 'missing-service.json') },
  }).catch((error: Error & { code: number }) => error)
  expect(failure instanceof Error && failure.code).toBe(64)
  const aborted = await abort(bot, { threadId: first.threadId })
  if (aborted instanceof Error) throw aborted
})

test('idle model turns with descendant shells stay active until their own shells exit', async () => {
  const client = await server.client()
  const location = { directory: server.projectDirectory }
  const parent = await client.session.create({ location })
  const child = await client.session.create({ parentID: parent.id })
  const grandchild = await client.session.create({ parentID: child.id })
  const unrelated = await client.session.create({ location })
  const deleted = path.join(server.root, 'deleted-location')
  fs.mkdirSync(deleted)
  await client.session.create({ location: { directory: deleted } })
  await client.debug.location.evict({ location: { directory: deleted } })
  fs.rmdirSync(deleted)
  const command = `${JSON.stringify(process.execPath)} -e 'require("net").createServer().listen(0, "127.0.0.1")'`
  const shells = await Promise.all([grandchild, unrelated].map((session) =>
    client.shell.create({ location, command, metadata: { sessionID: session.id } }),
  ))
  try {
    const waiting = await waitForSessions({ client, sessionIds: [parent.id, child.id], signal: AbortSignal.timeout(200) })
    expect(waiting instanceof Map && [...waiting.values()]).toEqual(['running', 'running'])
    const listed = JSON.parse((await cli(['session', 'list', '--all', '--active', '--json'])).stdout)
    expect(listed.map((session: { id: string }) => session.id)).toEqual(expect.arrayContaining([parent.id, child.id, grandchild.id, unrelated.id]))
    const finished = waitForSessions({ client, sessionIds: [parent.id], signal: AbortSignal.timeout(5_000) })
    const excluded = JSON.parse((await cli(['session', 'list', '--all', '--active', '--exclude', grandchild.id, '--json'])).stdout)
    expect(excluded.map((session: { id: string }) => session.id)).toEqual([unrelated.id])
    await client.shell.remove({ location, id: shells[0]!.data.id })
    const result = await finished
    expect(result instanceof Map && result.get(parent.id)).toBe('finished')
    const remaining = JSON.parse((await cli(['session', 'list', '--all', '--active', '--json'])).stdout)
    expect(remaining.map((session: { id: string }) => session.id)).toEqual([unrelated.id])
  } finally {
    await Promise.all(shells.map((shell) => client.shell.remove({ location, id: shell.data.id }).catch(() => undefined)))
  }
})
