import fs from 'node:fs'
import path from 'node:path'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { ComponentType } from 'discord.js'
import { afterAll, beforeAll, expect, test } from 'vitest'
import type { BotHandle } from './main.ts'
import { TEST_USER_ID, seedProjectChannel, startOpencodeTestServer, startTestBot, startTwin, tempDataDir, waitFor, waitForFooter, warmUp, toolParts, textParts, type OpencodeTestServer, type TestTwin } from './test/harness.ts'
import { send, shell } from './prompt.ts'

const exec = promisify(execFile)
const dataDir = tempDataDir()
let server: OpencodeTestServer
let twin: TestTwin
let bot: BotHandle
beforeAll(async () => {
  ;[server, twin] = await Promise.all([startOpencodeTestServer({ matchers: [
    { id: 'buttons', priority: 100, when: { latestUserTextIncludes: 'button-marker' }, then: { parts: [
      { type: 'text-start', id: 'intro' }, { type: 'text-delta', id: 'intro', delta: 'Choose the next action.' }, { type: 'text-end', id: 'intro' },
      ...toolParts({ toolCallId: 'buttons-call', toolName: 'shell', input: { command: "kimaki buttons --button 'Proceed' --button 'Build:green'", description: 'Show choices', hasSideEffect: true } }),
    ] } },
    { id: 'buttons-done', priority: 110, when: { latestUserTextIncludes: 'button-marker', rawPromptIncludes: 'Your text from this turn is shown in Discord above the buttons' }, then: { parts: textParts('Buttons shown.') } },
    { id: 'click', priority: 200, when: { latestUserTextIncludes: 'User clicked: Proceed' }, then: { parts: textParts('Proceed accepted.') } },
    { id: 'upload', priority: 100, when: { latestUserTextIncludes: 'upload-marker' }, then: { parts: toolParts({ toolCallId: 'upload-call', toolName: 'shell', input: { command: "kimaki upload-request --prompt 'Send the logo' --max-files 2", timeout: 600000, description: 'Request logo', hasSideEffect: true } }) } },
    { id: 'upload-done', priority: 110, when: { latestUserTextIncludes: 'upload-marker', rawPromptIncludes: 'upload-call' }, then: { parts: textParts('Upload received.') } },
  ] }), startTwin()])
  await seedProjectChannel({ dataDir, channelId: twin.channelId, guildId: twin.discord.guildId, directory: server.projectDirectory })
  bot = await startTestBot({ dataDir, twin, server })
  await warmUp({ server })
}, 60_000)
afterAll(async () => {
  await bot?.stop()
  await Promise.all([server?.stop(), twin?.stop()])
  fs.rmSync(dataDir, { recursive: true, force: true })
})
async function start(prompt: string) {
  const result = await send(bot, { channelId: twin.channelId, prompt })
  if (result instanceof Error) throw result
  return result.threadId
}
async function ui(threadId: string, prefix: string) {
  return waitFor({ label: prefix, check: async () => {
    for (const message of await twin.discord.thread(threadId).getMessages()) for (const row of message.components ?? []) {
      if (row.type !== ComponentType.ActionRow) continue
      for (const item of row.components) if (item.type === ComponentType.Button && 'custom_id' in item && item.custom_id.startsWith(prefix)) return { message, button: item }
    }
    return null
  } })
}
test('agent shim shows buttons after text and a click resumes the real session', async () => {
  const threadId = await start('button-marker')
  const shown = await ui(threadId, 'action_button:')
  await waitForFooter({ discord: twin.discord, threadId })
  const sessionId = bot.store.getState().roots[threadId]!
  // The turn ended with buttons: `session wait` must say the session waits for a click.
  const waited = await exec(process.execPath, ['--import', 'tsx', path.resolve('src/cli.ts'), 'session', 'wait', threadId, '--timeout', '8s', '--data-dir', dataDir], {
    env: { ...process.env, KIMAKI_LOCK_PORT: String(bot.lock.port), KIMAKI_OPENCODE_SERVICE_FILE: server.serviceFile },
  })
  expect(waited.stdout.split('\n')[0]).toBe(`=== ${sessionId} is paused: it showed buttons (Proceed, Build) and waits for the user to click one, so its work may not be done ===`)
  const started = shell(bot, { threadId, sessionId, command: 'printf synthetic' })
  if (started instanceof Error) throw started
  await waitFor({ label: 'synthetic shell output', check: async () => (await twin.discord.thread(threadId).text()).includes('```\nsynthetic\n```') })
  // A `--notify-only` note is no answer: the buttons stay.
  const noted = await send(bot, { threadId, prompt: 'button note', notifyOnly: true })
  if (noted instanceof Error) throw noted
  await twin.discord.thread(threadId).user(TEST_USER_ID).clickButton({ messageId: shown.message.id, customId: shown.button.custom_id })
  await waitForFooter({ discord: twin.discord, threadId, count: 2 })
  expect(await twin.discord.thread(threadId).text()).toMatchInlineSnapshot(`
    "--- from: assistant (TestBot)
    -# » **CLI:** button-marker
    -# *using deterministic-provider/deterministic-v2 ⋅ build*
    Choose the next action.

    -# ┣ shell _Show choices_
    -# clicked "Proceed"

    Buttons shown.
    -# *main ⋅ Ns ⋅ Nk tok ⋅ deterministic-v2*
    -# $ printf synthetic
    \`\`\`
    synthetic
    \`\`\`
    -# » **CLI note:** button note
    Proceed accepted.
    -# *main ⋅ Ns ⋅ Nk tok ⋅ deterministic-v2*"
  `)
  const messages = await twin.discord.thread(threadId).getMessages()
  expect(messages.findIndex((message) => message.content.includes('Choose the next action.'))).toBeLessThan(messages.findIndex((message) => message.id === shown.message.id))
  expect(messages.some((message) => message.content.includes('Proceed accepted.'))).toBe(true)
})
test('native file upload modal returns local paths to the agent shell', async () => {
  const threadId = await start('upload-marker')
  const shown = await ui(threadId, 'file_upload_btn:')
  const user = twin.discord.thread(threadId).user(TEST_USER_ID)
  const clicked = await user.clickButton({ messageId: shown.message.id, customId: shown.button.custom_id })
  await twin.discord.thread(threadId).waitForInteractionAck({ interactionId: clicked.id })
  await user.submitModal({ customId: shown.button.custom_id.replace('file_upload_btn:', 'file_upload_modal:'), fields: [], files: [{ customId: 'files', attachments: [{
    id: '200000000000009999', filename: 'logo.txt', size: 4, url: 'data:text/plain;base64,bG9nbw==', proxy_url: 'data:text/plain;base64,bG9nbw==',
  }] }] })
  await waitForFooter({ discord: twin.discord, threadId })
  expect(await twin.discord.thread(threadId).text()).toMatchInlineSnapshot(`
    "--- from: assistant (TestBot)
    -# » **CLI:** upload-marker
    -# *using deterministic-provider/deterministic-v2 ⋅ build*
    -# ┣ shell _Request logo_
    -# dismissed
    Uploaded 1 file(s)

    Upload received.
    -# *main ⋅ Ns ⋅ Nk tok ⋅ deterministic-v2*"
  `)
  const dirs = fs.readdirSync(`${server.projectDirectory}/uploads`)
  expect(fs.readFileSync(`${server.projectDirectory}/uploads/${dirs[0]}/0-logo.txt`, 'utf8')).toBe('logo')
})
test('git context is added only to marked Discord sessions', async () => {
  const threadId = await start('git-marker')
  await waitForFooter({ discord: twin.discord, threadId })
  expect(await twin.discord.thread(threadId).text()).toMatchInlineSnapshot(`
    "--- from: assistant (TestBot)
    -# » **CLI:** git-marker
    -# *using deterministic-provider/deterministic-v2 ⋅ build*
    ok
    -# *main ⋅ Ns ⋅ deterministic-v2*"
  `)
  const branchSeen = (requests: typeof server.model.requests) => requests.some((request) => request.latestUserText.includes('git-marker') && request.raw.includes('[current git branch is main]'))
  expect(branchSeen(server.model.requests)).toBe(true)
  const client = await server.client()
  // The branch is a synthetic message before the prompt, added again only when it changes.
  const sessionId = bot.store.getState().roots[threadId]!
  await client.session.prompt({ sessionID: sessionId, text: 'git-marker again' })
  await client.session.wait({ sessionID: sessionId })
  // Every prompt carries the local time it was sent, stamped once so the cached prefix stays stable.
  const stamps = server.model.requests.filter((request) => request.latestUserText.includes('git-marker')).map((request) => /\[sent at \d{4}-\d\d-\d\dT\d\d:\d\d[+-]\d\d:\d\d\]/.test(request.latestUserText))
  expect(stamps.length > 1 && stamps.every(Boolean)).toBe(true)
  const history = await client.session.context({ sessionID: sessionId })
  expect(history.flatMap((message) => message.type === 'synthetic' || message.type === 'user' ? [`${message.type}: ${message.text.split('\n')[0]}`] : [])).toMatchInlineSnapshot(`
    [
      "synthetic: [current git branch is main]",
      "user: git-marker",
      "user: git-marker again",
    ]
  `)
  const plugins = await client.plugin.list({ location: { directory: server.projectDirectory } })
  expect(plugins.data.find((plugin) => plugin.id === 'kimaki')?.state.status).toBe('active')
  const session = await client.session.create({ location: { directory: server.projectDirectory } })
  const before = server.model.requests.length
  await client.session.prompt({ sessionID: session.id, text: 'git-marker' })
  await client.session.wait({ sessionID: session.id })
  expect(server.model.requests.length).toBeGreaterThan(before)
  expect(branchSeen(server.model.requests.slice(before))).toBe(false)
})
