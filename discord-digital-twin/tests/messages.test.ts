// Phase 2 tests: messages, edits, deletes, and reactions.
// Validates that discord.js Client can send/receive messages through the
// DigitalDiscord server and that state is correctly persisted in the DB.

import { describe, test, expect, beforeAll, afterAll } from 'vitest'
import { Client, GatewayIntentBits, ChannelType, Events, Partials } from 'discord.js'
import type { Message as DjsMessage, TextChannel } from 'discord.js'
import { ComponentType } from 'discord-api-types/v10'
import { DigitalDiscord, getMessageVisibleText } from '../src/index.js'

describe('messages and reactions', () => {
  let discord: DigitalDiscord
  let client: Client
  let channelId: string
  let testUserId: string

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

    // Resolve seeded IDs from DB
    const channels = await discord.prisma.channel.findMany()
    channelId = channels[0]!.id
    const users = await discord.prisma.user.findMany({ where: { bot: false } })
    testUserId = users[0]!.id

    client = new Client({
      intents: [
        GatewayIntentBits.Guilds,

        GatewayIntentBits.MessageContent,
        GatewayIntentBits.GuildMessageReactions,
      ],
      rest: {
        api: discord.restUrl,
        version: '10',
      },
      partials: [Partials.Message],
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

  test('simulateUserMessage dispatches messageCreate to client', async () => {
    const received = new Promise<DjsMessage>((resolve) => {
      client.once('messageCreate', (msg) => {
        resolve(msg)
      })
    })

    await discord.simulateUserMessage({
      channelId,
      userId: testUserId,
      content: 'Hello from user!',
    })

    const msg = await received
    expect(await discord.channel(channelId).text()).toMatchInlineSnapshot(`
      "--- from: user (TestUser)
      Hello from user!"
    `)
    expect(msg.content).toBe('Hello from user!')
    expect(msg.author.bot).toBe(false)
    expect(msg.author.username).toBe('TestUser')
  })

  test('user actor helper can send a message and wait helper can observe it', async () => {
    const content = 'Actor helper message'

    await discord.channel(channelId).user(testUserId).sendMessage({
      content,
    })

    const observed = await discord.channel(channelId).waitForMessage({
      predicate: (message) => {
        return message.content === content
      },
    })

    expect(await discord.channel(channelId).text()).toMatchInlineSnapshot(`
      "--- from: user (TestUser)
      Hello from user!
      Actor helper message"
    `)
    expect(observed.content).toBe(content)
    expect(observed.author.id).toBe(testUserId)
  })

  test('user actor helper can delete a message and dispatch messageDelete', async () => {
    const message = await discord.channel(channelId).user(testUserId).sendMessage({
      content: 'Delete actor helper message',
    })
    const deleted = new Promise<string>((resolve) => {
      client.once(Events.MessageDelete, (msg) => {
        resolve(msg.id)
      })
    })

    await discord.channel(channelId).user(testUserId).deleteMessage({
      messageId: message.id,
    })

    expect(await deleted).toBe(message.id)
    expect(await discord.channel(channelId).text()).toMatchInlineSnapshot(`
      "--- from: user (TestUser)
      Hello from user!
      Actor helper message"
    `)
    const messages = await discord.channel(channelId).getMessages()
    const found = messages.find((item) => item.id === message.id)
    expect(found).toBeUndefined()
  })

  test('channel.send stores message in DB', async () => {
    const guild = client.guilds.cache.first()!
    const channel = guild.channels.cache.find(
      (c) => c.name === 'general',
    ) as TextChannel

    const sent = await channel.send('Hello from bot!')
    expect(sent.content).toBe('Hello from bot!')

    expect(await discord.channel(channelId).text()).toMatchInlineSnapshot(`
      "--- from: user (TestUser)
      Hello from user!
      Actor helper message
      --- from: assistant (TestBot)
      Hello from bot!"
    `)
    const messages = await discord.channel(channelId).getMessages()
    const found = messages.find((m) => m.content === 'Hello from bot!')
    expect(found).toBeDefined()
    expect(found?.author.bot).toBe(true)
  })

  test('typing endpoint events are tracked for channel scope', async () => {
    const guild = client.guilds.cache.first()!
    const channel = guild.channels.cache.find(
      (c) => c.name === 'general',
    ) as TextChannel

    const ch = discord.channel(channelId)
    ch.clearTypingEvents()

    const start = Date.now()
    await channel.sendTyping()

    const typingEvent = await ch.waitForTypingEvent({
      timeout: 1000,
      afterTimestamp: start - 1,
    })

    expect(typingEvent.channelId).toBe(channelId)
    expect(typingEvent.timestamp).toBeGreaterThanOrEqual(start)

    await ch.waitForTypingToStop({
      timeout: 1000,
      idleMs: 100,
      afterTimestamp: typingEvent.timestamp,
    })
  })

  test('message edit updates content and edited_timestamp', async () => {
    const guild = client.guilds.cache.first()!
    const channel = guild.channels.cache.find(
      (c) => c.name === 'general',
    ) as TextChannel

    const sent = await channel.send('Original content')
    const edited = await sent.edit('Edited content')
    expect(edited.content).toBe('Edited content')

    expect(await discord.channel(channelId).text()).toMatchInlineSnapshot(`
      "--- from: user (TestUser)
      Hello from user!
      Actor helper message
      --- from: assistant (TestBot)
      Hello from bot!
      Edited content"
    `)
    const messages = await discord.channel(channelId).getMessages()
    const found = messages.find((m) => m.id === sent.id)
    expect(found?.content).toBe('Edited content')
    expect(found?.edited_timestamp).toBeTruthy()
  })

  test('message delete removes from DB', async () => {
    const guild = client.guilds.cache.first()!
    const channel = guild.channels.cache.find(
      (c) => c.name === 'general',
    ) as TextChannel

    const sent = await channel.send('To be deleted')
    const sentId = sent.id
    await sent.delete()

    expect(await discord.channel(channelId).text()).toMatchInlineSnapshot(`
      "--- from: user (TestUser)
      Hello from user!
      Actor helper message
      --- from: assistant (TestBot)
      Hello from bot!
      Edited content"
    `)
    const messages = await discord.channel(channelId).getMessages()
    const found = messages.find((m) => m.id === sentId)
    expect(found).toBeUndefined()
  })

  test('reactions can be added via message.react', async () => {
    const guild = client.guilds.cache.first()!
    const channel = guild.channels.cache.find(
      (c) => c.name === 'general',
    ) as TextChannel

    const sent = await channel.send('React to me')
    await sent.react('🔥')

    expect(await discord.channel(channelId).text()).toMatchInlineSnapshot(`
      "--- from: user (TestUser)
      Hello from user!
      Actor helper message
      --- from: assistant (TestBot)
      Hello from bot!
      Edited content
      React to me
      [reactions: 🔥]"
    `)
    const reactions = await discord.prisma.reaction.findMany({
      where: { messageId: sent.id },
    })
    expect(reactions).toHaveLength(1)
    expect(reactions[0]!.emoji).toBe('🔥')
    expect(reactions[0]!.userId).toBe(discord.botUserId)
  })

  test('reactions show in fetched messages and text, and only changes dispatch events', async () => {
    const guild = client.guilds.cache.first()!
    const channel = await guild.channels.create({ name: 'reactions', type: ChannelType.GuildText })
    const dispatched: string[] = []
    const onRaw = (packet: { t: string | null; d: { message_id?: string; emoji?: { name: string } } }) => {
      if (packet.t?.startsWith('MESSAGE_REACTION_')) dispatched.push(`${packet.t} ${packet.d.emoji?.name}`)
    }
    client.on('raw', onRaw)
    const sent = await channel.send('Queued prompt')
    await channel.messages.react(sent.id, '⏳')
    // Discord answers 204 to a reaction the bot already has, or removes one it never put, and dispatches nothing.
    await channel.messages.react(sent.id, '⏳')
    await client.rest.delete(`/channels/${channel.id}/messages/${sent.id}/reactions/${encodeURIComponent('🗑️')}/@me`)
    // Two identical reactions at once: one row, one event.
    const user = discord.channel(channel.id).user(testUserId)
    await Promise.all([user.react({ messageId: sent.id, emoji: '👍' }), user.react({ messageId: sent.id, emoji: '👍' })])
    await user.react({ messageId: sent.id, emoji: '⏳' })
    expect(await discord.channel(channel.id).text()).toMatchInlineSnapshot(`
      "--- from: assistant (TestBot)
      Queued prompt
      [reactions: ⏳ 2, 👍]"
    `)
    const fetched = await channel.messages.fetch({ message: sent.id, force: true })
    expect(fetched.reactions.cache.map((reaction) => ({ emoji: reaction.emoji.name, count: reaction.count, me: reaction.me }))).toMatchInlineSnapshot(`
      [
        {
          "count": 2,
          "emoji": "⏳",
          "me": true,
        },
        {
          "count": 1,
          "emoji": "👍",
          "me": false,
        },
      ]
    `)
    await client.rest.delete(`/channels/${channel.id}/messages/${sent.id}/reactions/${encodeURIComponent('⏳')}/@me`)
    await channel.messages.react(sent.id, '▶️')
    await discord.channel(channel.id).waitForBotReaction({ messageId: sent.id, emoji: '▶️' })
    expect(await discord.channel(channel.id).text()).toMatchInlineSnapshot(`
      "--- from: assistant (TestBot)
      Queued prompt
      [reactions: 👍, ⏳, ▶️]"
    `)
    client.off('raw', onRaw)
    expect(dispatched).toMatchInlineSnapshot(`
      [
        "MESSAGE_REACTION_ADD ⏳",
        "MESSAGE_REACTION_ADD 👍",
        "MESSAGE_REACTION_ADD ⏳",
        "MESSAGE_REACTION_REMOVE ⏳",
        "MESSAGE_REACTION_ADD ▶️",
      ]
    `)
  })

  test('quoted footers normalize duration and context without changing raw messages', async () => {
    const guild = client.guilds.cache.first()!
    const channel = await guild.channels.create({ name: 'quoted-footers', type: ChannelType.GuildText })
    const content = '> *project ⋅ main ⋅ 2m 30s ⋅ 410k tok ⋅ model*'
    await channel.send(content)
    expect(await discord.channel(channel.id).text()).toMatchInlineSnapshot(`
      "--- from: assistant (TestBot)
      > *project ⋅ main ⋅ Ns ⋅ Nk tok ⋅ model*"
    `)
    expect(await discord.channel(channel.id).text({ deterministicFooters: false })).toContain(content)
  })

  test('showReplies names the message a reply answers', async () => {
    const guild = client.guilds.cache.first()!
    const channel = await guild.channels.create({ name: 'replies', type: ChannelType.GuildText })
    const question = await discord.channel(channel.id).user(testUserId).sendMessage({ content: 'What is the answer?' })
    await channel.send({ content: '42', reply: { messageReference: question.id } })
    expect(await discord.channel(channel.id).text({ showReplies: true })).toMatchInlineSnapshot(`
      "--- from: user (TestUser)
      What is the answer?
      --- from: assistant (TestBot)
      [reply to TestUser: What is the answer?]
      42"
    `)
  })

  test('message routes stay in their channel, bots edit only their own messages and edits keep attachments', async () => {
    const guild = client.guilds.cache.first()!
    const channel = await guild.channels.create({ name: 'scoped', type: ChannelType.GuildText })
    const elsewhere = await guild.channels.create({ name: 'elsewhere', type: ChannelType.GuildText })
    const userMessage = await discord.channel(channel.id).user(testUserId).sendMessage({ content: 'mine' })
    const sent = await channel.send({ content: 'with file', files: [{ attachment: Buffer.from('a'), name: 'a.txt' }] })
    const errorCode = (promise: Promise<unknown>) => promise.then(() => 'ok', (error: { code?: number }) => error.code)
    expect({
      fetchFromOtherChannel: await errorCode(elsewhere.messages.fetch(sent.id)),
      editUserMessage: await errorCode(client.rest.patch(`/channels/${channel.id}/messages/${userMessage.id}`, { body: { content: 'x' } })),
      editKeepsFile: (await sent.edit({ content: 'edited' })).attachments.map((file) => file.name),
      editDropsFile: (await sent.edit({ attachments: [] })).attachments.size,
    }).toMatchInlineSnapshot(`
      {
        "editDropsFile": 0,
        "editKeepsFile": [
          "a.txt",
        ],
        "editUserMessage": 50005,
        "fetchFromOtherChannel": 10008,
      }
    `)
    expect(await discord.channel(channel.id).text()).toMatchInlineSnapshot(`
      "--- from: user (TestUser)
      mine
      --- from: assistant (TestBot)
      edited"
    `)
  })

  test('pins and mentions', async () => {
    const guild = client.guilds.cache.first()!
    const channel = await guild.channels.create({ name: 'pins', type: ChannelType.GuildText })
    const received = new Promise<DjsMessage>((resolve) => client.once('messageCreate', resolve))
    const message = await discord.channel(channel.id).user(testUserId).sendMessage({ content: 'pin me' })
    await received
    await (await channel.messages.fetch(message.id)).pin()
    const announce = await discord.simulateUserMessage({ channelId: channel.id, userId: testUserId, content: '@everyone lunch', mentionEveryone: true })
    expect({
      pins: (await channel.messages.fetchPins()).items.map((pin) => pin.message.content),
      everyone: announce.mention_everyone,
    }).toMatchInlineSnapshot(`
      {
        "everyone": true,
        "pins": [
          "pin me",
        ],
      }
    `)
    expect(await discord.channel(channel.id).text()).toMatchInlineSnapshot(`
      "--- from: user (TestUser)
      pin me
      --- from: assistant (TestBot)
      [pinned a message]
      --- from: user (TestUser)
      @everyone lunch"
    `)
  })

  test('getMessageVisibleText flattens Separator and TextDisplay', () => {
    expect(
      getMessageVisibleText({
        content: '',
        components: [
          { type: ComponentType.Separator },
          { type: ComponentType.TextDisplay, content: 'cv2 body' },
        ],
      }),
    ).toMatchInlineSnapshot(`
      "---
      cv2 body"
    `)
  })
})
