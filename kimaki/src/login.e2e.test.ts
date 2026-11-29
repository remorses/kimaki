import fs from 'node:fs'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import path from 'node:path'
import { afterAll, beforeAll, expect, test } from 'vitest'
import type { BotHandle } from './main.ts'
import { TEST_USER_ID, seedProjectChannel, startOpencodeTestServer, startTestBot, startTwin, tempDataDir, waitFor, waitForSelectMenu, warmUp, type OpencodeTestServer, type TestTwin } from './test/harness.ts'

const exec = promisify(execFile)
const dataDir = tempDataDir()
let bot: BotHandle
let server: OpencodeTestServer
let twin: TestTwin
beforeAll(async () => {
  ;[server, twin] = await Promise.all([startOpencodeTestServer({ plugins: [path.resolve('src/test/auth-plugin')] }), startTwin()])
  await seedProjectChannel({ dataDir, channelId: twin.channelId, guildId: twin.discord.guildId, directory: server.projectDirectory })
  bot = await startTestBot({ dataDir, twin, server })
  await warmUp({ server })
}, 60_000)
afterAll(async () => {
  await bot?.stop()
  await Promise.all([server?.stop(), twin?.stop()])
  fs.rmSync(dataDir, { recursive: true, force: true })
})

test('/login API key stores an OpenCode credential and makes its provider available to /model', async () => {
  const { discord, channelId } = twin
  const user = discord.channel(channelId).user(TEST_USER_ID)
  await user.runSlashCommand({ name: 'login' })
  const provider = await waitForSelectMenu({ discord, channelId, prefix: 'login_provider:' })
  expect(provider.select.options.map((option) => option.label)).toMatchInlineSnapshot(`
    [
      "Anthropic",
      "OpenAI",
      "Google",
      "xAI (Grok)",
      "GitHub Copilot",
      "OpenRouter",
      "Vercel AI Gateway",
      "OpenCode Console",
      "OpenCode Go",
      "DeepSeek",
      "Tencent TokenHub",
      "Z.AI",
      "Z.AI Coding Plan",
      "MiniMax (minimax.io)",
      "Moonshot AI",
      "Kimi For Coding (kimi.ai)",
      "Nvidia",
      "Mistral",
      "Groq",
      "Alibaba",
      "Amazon Bedrock",
      "Vertex",
      "Azure",
      "Next page → (2/10)",
    ]
  `)
  await user.selectMenu({ messageId: provider.message.id, customId: provider.select.custom_id, values: ['openai'] })
  const method = await waitForSelectMenu({ discord, channelId, prefix: provider.select.custom_id.replace('login_provider:', 'login_method:') })
  await user.selectMenu({ messageId: method.message.id, customId: method.select.custom_id, values: ['key'] })
  await user.submitModal({ customId: method.select.custom_id.replace('login_method:', 'login_key:'), fields: [{ customId: 'key', value: 'p7-test-key' }] })
  await waitFor({ label: 'login success', check: async () => (await discord.channel(channelId).text()).includes('Connected OpenAI') })
  await user.runSlashCommand({ name: 'model' })
  const models = await waitForSelectMenu({ discord, channelId, prefix: 'model:' })
  expect(await discord.channel(channelId).text()).toMatchInlineSnapshot(`
    "--- from: assistant (TestBot)
    Connect OpenAI
    Connected OpenAI. Use /model to select a model.
    **Set Model Preference**
    **Current (OpenCode default):** \`deterministic-provider/deterministic-v2\`
    Select a provider:"
  `)
  expect(models.select.options.some((option) => option.value === 'openai')).toBe(true)
  const client = await server.client()
  const integration = await client.integration.get({ integrationID: 'openai', location: { directory: server.projectDirectory } })
  expect(integration.data.connections.length).toBeGreaterThan(0)
})

test('CLI login uses integration key login and credential activation without exposing the secret', async () => {
  const result = await exec(process.execPath, ['--import', 'tsx', path.resolve('src/cli.ts'), 'login', 'anthropic', '--key', 'p7-anthropic-key', '--data-dir', dataDir], {
    env: { ...process.env, KIMAKI_LOCK_PORT: String(bot.lock.port) },
  })
  expect(result.stdout).toContain('Connected')
  expect(result.stdout).not.toContain('p7-anthropic-key')
  const info = await (await server.client()).integration.get({ integrationID: 'anthropic', location: { directory: server.projectDirectory } })
  expect(info.data.connections.length).toBeGreaterThan(0)
})

test('/accounts shows OAuth logins with email, active account and expired tokens, never the token', async () => {
  const { discord, channelId } = twin
  const jwt = (claims: object) => `header.${Buffer.from(JSON.stringify({ iss: 'https://auth.x.ai', sub: 'user-1', ...claims })).toString('base64url')}.signature`
  const client = await server.client()
  const work = { type: 'oauth' as const, methodID: 'device', refresh: 'refresh-1', access: jwt({ email: 'work@example.com' }), expires: Date.parse('2100-01-01T00:00:00Z') }
  await client.credential.create({ integrationID: 'xai', label: 'Old', value: { ...work, access: jwt({}), expires: Date.parse('2023-11-14T22:13:20Z') } })
  await client.credential.create({ integrationID: 'xai', label: 'Work', value: work, activate: true })
  const before = (await discord.channel(channelId).getMessages()).length
  await discord.channel(channelId).user(TEST_USER_ID).runSlashCommand({ name: 'accounts' })
  await waitFor({ label: 'accounts reply', check: async () => (await discord.channel(channelId).getMessages()).slice(before).some((message) => message.content.includes('**xAI**')) })
  const reply = (await discord.channel(channelId).getMessages()).slice(before).map((message) => message.content).join('\n')
  expect(reply).toMatchInlineSnapshot(`
    "**xAI**
    - Work ⋅ work@example.com ⋅ **active**
    - Old ⋅ email unknown, same user as Work ⋅ token expired <t:1700000000:R>
    -# Expired tokens refresh on next use unless the login was revoked.
    -# Fallback blocks unknown: the fallback plugin is not loaded."
  `)
  expect(reply).not.toContain('refresh-1')
})

test('/login OAuth code uses native attempts and can activate a stored credential', async () => {
  const { discord, channelId } = twin
  const user = discord.channel(channelId).user(TEST_USER_ID)
  await user.runSlashCommand({ name: 'login' })
  const provider = await waitForSelectMenu({ discord, channelId, prefix: 'login_provider:' })
  await user.selectMenu({ messageId: provider.message.id, customId: provider.select.custom_id, values: ['openai'] })
  const method = await waitForSelectMenu({ discord, channelId, prefix: provider.select.custom_id.replace('login_provider:', 'login_method:') })
  await user.selectMenu({ messageId: method.message.id, customId: method.select.custom_id, values: ['oauth:p7-code'] })
  await waitFor({ label: 'authorization URL', check: async () => (await discord.channel(channelId).text()).includes('Enter the test authorization code') })
  await user.submitModal({ customId: method.select.custom_id.replace('login_method:', 'login_code:'), fields: [{ customId: 'code', value: 'test-code' }] })
  await waitFor({ label: 'OAuth complete', check: async () => (await discord.channel(channelId).text()).includes('OAuth connected') })
  expect(await discord.channel(channelId).text()).toMatchInlineSnapshot(`
    "--- from: assistant (TestBot)
    Connect OpenAI
    Connected OpenAI. Use /model to select a model.
    **Set Model Preference**
    **Current (OpenCode default):** \`deterministic-provider/deterministic-v2\`
    Select a provider:
    **xAI**
    - Work ⋅ work@example.com ⋅ **active**
    - Old ⋅ email unknown, same user as Work ⋅ token expired <t:1700000000:R>
    -# Expired tokens refresh on next use unless the login was revoked.
    -# Fallback blocks unknown: the fallback plugin is not loaded.
    http://127.0.0.1/authorize
    Enter the test authorization code.
    OpenAI OAuth connected. Use /model to select a model."
  `)
  const info = await (await server.client()).integration.get({ integrationID: 'openai', location: { directory: server.projectDirectory } })
  expect(info.data.connections.some((connection) => connection.type === 'credential' && connection.method === 'oauth')).toBe(true)
})

test('/login Grok keeps the native subscription and API-key methods separate', async () => {
  const { discord, channelId } = twin
  const user = discord.channel(channelId).user(TEST_USER_ID)
  await user.runSlashCommand({ name: 'login' })
  const provider = await waitForSelectMenu({ discord, channelId, prefix: 'login_provider:' })
  expect(provider.select.options).toContainEqual({ label: 'xAI (Grok)', value: 'xai' })
  await user.selectMenu({ messageId: provider.message.id, customId: provider.select.custom_id, values: ['xai'] })
  const method = await waitForSelectMenu({ discord, channelId, prefix: provider.select.custom_id.replace('login_provider:', 'login_method:') })
  expect(method.message.content).toMatchInlineSnapshot(`"Connect xAI"`)
  expect(method.select.options).toEqual([
    { label: 'Manually enter API Key', value: 'key' },
    { label: 'SuperGrok Subscription', value: 'oauth:device' },
    { label: 'Activate Work', value: expect.stringMatching(/^credential:/) },
    { label: 'Activate Old', value: expect.stringMatching(/^credential:/) },
  ])
})
