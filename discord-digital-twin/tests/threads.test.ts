// Phase 3 tests: channels, threads, thread members, archiving.
// Validates that discord.js Client can create threads, send messages in them,
// archive them, and manage thread members through the DigitalDiscord server.

import { describe, test, expect, beforeAll, afterAll } from 'vitest'
import { Client, DiscordAPIError, GatewayIntentBits, ChannelType, MessageType } from 'discord.js'
import type { Message, TextChannel, ThreadChannel } from 'discord.js'
import { DigitalDiscord } from '../src/index.js'

describe('threads and channels', () => {
  let discord: DigitalDiscord
  let client: Client
  let channelId: string
  let testUserId: string
  let createdThreadId: string

  beforeAll(async () => {
    discord = new DigitalDiscord({
      guild: { name: 'Test Server' },
      channels: [
        {
          name: 'general',
          type: ChannelType.GuildText,
          topic: 'test channel',
        },
      ],
      users: [{ username: 'TestUser' }],
    })
    await discord.start()

    const channels = await discord.prisma.channel.findMany()
    channelId = channels[0]!.id
    const users = await discord.prisma.user.findMany({ where: { bot: false } })
    testUserId = users[0]!.id

    client = new Client({
      intents: [
        GatewayIntentBits.Guilds,
        GatewayIntentBits.GuildMessages,
        GatewayIntentBits.MessageContent,
      ],
      rest: {
        api: discord.restUrl,
        version: '10',
      },
    })

    await client.login(discord.botToken)
    await new Promise<void>((resolve) => {
      if (client.isReady()) {
        resolve()
        return
      }
      client.once('ready', () => {
        resolve()
      })
    })
  }, 15000)

  afterAll(async () => {
    client?.destroy()
    await discord?.stop()
  })

  test('GET channel returns channel data', async () => {
    const channel = await discord.channel(channelId).getChannel()
    expect(channel).toBeDefined()
    expect(channel!.name).toBe('general')
  })

  test('create thread from message via startThread()', async () => {
    const guild = client.guilds.cache.first()!
    const channel = guild.channels.cache.find(
      (c) => c.name === 'general',
    ) as TextChannel

    const message = await channel.send('Thread starter message')

    const threadCreatePromise = new Promise<ThreadChannel>((resolve) => {
      client.once('threadCreate', (thread) => {
        resolve(thread as ThreadChannel)
      })
    })

    const thread = await message.startThread({
      name: 'test-thread',
      autoArchiveDuration: 1440,
    })
    createdThreadId = thread.id

    expect(await discord.channel(channelId).text()).toMatchInlineSnapshot(`
      "--- from: assistant (TestBot)
      Thread starter message"
    `)
    expect(thread.name).toBe('test-thread')
    expect(thread.parentId).toBe(channelId)
    expect(thread.type).toBe(ChannelType.PublicThread)

    // Verify thread persisted in DB
    const dbThread = await discord.prisma.channel.findUnique({
      where: { id: thread.id },
    })
    expect(dbThread).toBeDefined()
    expect(dbThread!.name).toBe('test-thread')
    expect(dbThread!.type).toBe(ChannelType.PublicThread)
    expect(dbThread!.parentId).toBe(channelId)

    // Verify THREAD_CREATE event fired on the client
    const createdThread = await threadCreatePromise
    expect(createdThread.id).toBe(thread.id)
  })

  test('send message in thread', async () => {
    const thread = client.channels.cache.get(createdThreadId) as ThreadChannel

    const sent = await thread.send('Message in thread')
    expect(sent.content).toBe('Message in thread')

    expect(await discord.thread(createdThreadId).text()).toMatchInlineSnapshot(`
      "--- from: assistant (TestBot)
      Thread starter message
      Message in thread"
    `)
    const messages = await discord.thread(createdThreadId).getMessages()
    expect(messages.some((m) => m.content === 'Message in thread')).toBe(true)
  })

  test('archive thread via setArchived(true)', async () => {
    const thread = client.channels.cache.get(createdThreadId) as ThreadChannel

    const archived = await thread.setArchived(true)
    expect(archived.archived).toBe(true)

    // Verify archived flag in DB
    const dbThread = await discord.prisma.channel.findUniqueOrThrow({
      where: { id: createdThreadId },
    })
    expect(dbThread.archived).toBe(true)
    expect(dbThread.archiveTimestamp).toBeTruthy()
  })

  test('unarchive and add thread member', async () => {
    const thread = client.channels.cache.get(createdThreadId) as ThreadChannel

    // Unarchive first so we can modify the thread
    await thread.setArchived(false)

    await thread.members.add(testUserId)

    const members = await discord.prisma.threadMember.findMany({
      where: { channelId: createdThreadId },
    })
    // Bot (auto-added at creation) + TestUser
    expect(members).toHaveLength(2)
    expect(members.some((m) => m.userId === testUserId)).toBe(true)
    expect(members.some((m) => m.userId === discord.botUserId)).toBe(true)
  })

  test('fetch and remove one thread member', async () => {
    const thread = client.channels.cache.get(createdThreadId) as ThreadChannel
    const member = await thread.members.fetch({ member: testUserId, force: true })
    expect(member.id).toBe(testUserId)

    await thread.members.remove(testUserId)
    expect(await discord.thread(createdThreadId).getMemberIds()).toEqual([discord.botUserId])
    const missing = await thread.members.fetch({ member: testUserId, force: true }).catch((error: DiscordAPIError) => error)
    expect(missing instanceof DiscordAPIError && [missing.status, missing.code]).toEqual([404, 10007])
    await thread.members.add(testUserId)
  })

  test('user renames thread: THREAD_UPDATE and a CHANNEL_NAME_CHANGE message', async () => {
    const updated = new Promise<ThreadChannel>((resolve) => {
      client.once('threadUpdate', (_old, thread) => resolve(thread as ThreadChannel))
    })
    const created = new Promise<Message>((resolve) => {
      client.once('messageCreate', resolve)
    })
    await discord.thread(createdThreadId).user(testUserId).renameThread({ name: 'renamed-thread' })

    expect((await updated).name).toBe('renamed-thread')
    const message = await created
    expect(message.type).toBe(MessageType.ChannelNameChange)
    expect(message.system).toBe(true)
    expect(message.content).toBe('renamed-thread')
    expect(await discord.thread(createdThreadId).text()).toMatchInlineSnapshot(`
      "--- from: assistant (TestBot)
      Thread starter message
      Message in thread
      --- from: user (TestUser)
      [renamed thread to: renamed-thread]"
    `)
  })

  test('create standalone thread via channel.threads.create()', async () => {
    const guild = client.guilds.cache.first()!
    const channel = guild.channels.cache.find(
      (c) => c.name === 'general',
    ) as TextChannel

    const thread = await channel.threads.create({
      name: 'standalone-thread',
      autoArchiveDuration: 1440,
      type: ChannelType.PublicThread,
    })

    expect(thread.name).toBe('standalone-thread')
    expect(thread.parentId).toBe(channelId)

    // Verify in DB
    const dbThread = await discord.prisma.channel.findUnique({
      where: { id: thread.id },
    })
    expect(dbThread).toBeDefined()
    expect(dbThread!.name).toBe('standalone-thread')
    expect(dbThread!.type).toBe(ChannelType.PublicThread)
  })

  test('a thread started from a message has its ID and the starter message carries it', async () => {
    const guild = client.guilds.cache.first()!
    const channel = await guild.channels.create({ name: 'starters', type: ChannelType.GuildText })
    const message = await channel.send('Starter')
    const thread = await message.startThread({ name: 'from-message' })
    const starter = await thread.fetchStarterMessage()
    const fetched = await channel.messages.fetch({ message: message.id, force: true })
    const rename = await discord.channel(channel.id).user(testUserId).renameThread({ name: 'not a thread' }).catch(() => null)
    const errorCode = (promise: Promise<unknown>) => promise.then(() => 'ok', (error: { code?: number }) => error.code)
    expect({
      sameId: thread.id === message.id,
      starter: starter?.content,
      hasThread: fetched.hasThread,
      fetchedThread: fetched.thread?.name,
      secondThread: await errorCode(client.rest.post(`/channels/${channel.id}/messages/${message.id}/threads`, { body: { name: 'again' } })),
      fromSystemMessage: rename && (await errorCode(client.rest.post(`/channels/${channel.id}/messages/${rename.id}/threads`, { body: { name: 'x' } }))),
    }).toMatchInlineSnapshot(`
      {
        "fetchedThread": "from-message",
        "fromSystemMessage": 50021,
        "hasThread": true,
        "sameId": true,
        "secondThread": 160004,
        "starter": "Starter",
      }
    `)
    expect(await discord.thread(thread.id).text()).toMatchInlineSnapshot(`
      "--- from: assistant (TestBot)
      Starter"
    `)
  })

  test('join and leave with @me, archived threads, and GUILD_CREATE lists only active threads', async () => {
    const guild = client.guilds.cache.first()!
    const channel = await guild.channels.create({ name: 'thread-lists', type: ChannelType.GuildText })
    const active = await channel.threads.create({ name: 'active' })
    const archived = await channel.threads.create({ name: 'archived' })
    await archived.setArchived(true)
    await active.leave()
    const afterLeave = await discord.thread(active.id).getMemberIds()
    await active.join()
    const fresh = new Client({ intents: [GatewayIntentBits.Guilds], rest: { api: discord.restUrl, version: '10' } })
    const ready = new Promise<void>((resolve) => fresh.once('clientReady', () => resolve()))
    await fresh.login(discord.botToken)
    await ready
    const cached = fresh.guilds.cache.first()!.channels.cache
    fresh.destroy()
    expect({
      afterLeave,
      afterJoin: (await discord.thread(active.id).getMemberIds()).map((id) => (id === discord.botUserId ? 'bot' : id)),
      archivedList: (await channel.threads.fetchArchived()).threads.map((thread) => thread.name),
      guildCreate: { active: cached.has(active.id), archived: cached.has(archived.id), parent: cached.has(channel.id) },
    }).toMatchInlineSnapshot(`
      {
        "afterJoin": [
          "bot",
        ],
        "afterLeave": [],
        "archivedList": [
          "archived",
        ],
        "guildCreate": {
          "active": true,
          "archived": false,
          "parent": true,
        },
      }
    `)
  })

  test('deleting a category keeps its channels; deleting a channel deletes its threads', async () => {
    const guild = client.guilds.cache.first()!
    const category = await guild.channels.create({ name: 'category', type: ChannelType.GuildCategory })
    const child = await guild.channels.create({ name: 'child', type: ChannelType.GuildText, parent: category.id })
    const thread = await child.threads.create({ name: 'child-thread' })
    const events: string[] = []
    client.on('channelUpdate', (_old, channel) => events.push(`update ${'name' in channel ? channel.name : ''} parent=${'parentId' in channel ? channel.parentId : ''}`))
    client.on('threadDelete', (deleted) => events.push(`thread delete ${deleted.name}`))
    client.on('channelDelete', (deleted) => events.push(`delete ${'name' in deleted ? deleted.name : ''}`))
    await discord.simulateChannelDelete({ channelId: category.id })
    await discord.simulateChannelDelete({ channelId: child.id })
    await expect.poll(() => events.length).toBe(4)
    client.removeAllListeners('channelUpdate').removeAllListeners('threadDelete').removeAllListeners('channelDelete')
    expect({ events, threadGone: !(await discord.prisma.channel.findUnique({ where: { id: thread.id } })) }).toMatchInlineSnapshot(`
      {
        "events": [
          "update child parent=null",
          "delete category",
          "thread delete child-thread",
          "delete child",
        ],
        "threadGone": true,
      }
    `)
  })

  test('getThreads returns threads for parent channel', async () => {
    const threads = await discord.channel(channelId).getThreads()
    expect(threads.length).toBeGreaterThanOrEqual(2)
    const names = threads.map((t) => t.name)
    expect(names).toContain('renamed-thread')
    expect(names).toContain('standalone-thread')
  })
})
