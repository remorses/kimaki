// Phase 4 tests: interactions (slash commands, replies, deferred responses, follow-ups).
// Validates that discord.js Client can receive INTERACTION_CREATE events and
// respond via interaction callback, webhook follow-up, and edit endpoints.

import { describe, test, expect, beforeAll, afterAll } from 'vitest'
import {
  Client,
  GatewayIntentBits,
  ChannelType,
  ComponentType,
  InteractionType,
  MessageFlags,
} from 'discord.js'
import type {
  ChatInputCommandInteraction,
  Interaction,
  ButtonInteraction,
  TextChannel,
} from 'discord.js'
import { DigitalDiscord } from '../src/index.js'

describe('interactions', () => {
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

  test('modal file fields hydrate uploaded attachments in discord.js', async () => {
    const received = new Promise<Interaction>((resolve) => client.once('interactionCreate', resolve))
    await discord.channel(channelId).user(testUserId).submitModal({
      customId: 'upload-modal', fields: [], files: [{ customId: 'files', attachments: [{
        id: '200000000000000999', filename: 'logo.txt', size: 4, url: 'data:text/plain;base64,bG9nbw==', proxy_url: 'data:text/plain;base64,bG9nbw==',
      }] }],
    })
    const interaction = await received
    expect(await discord.channel(channelId).text()).toMatchInlineSnapshot(`""`)
    if (!interaction.isModalSubmit()) throw new Error('Expected a modal')
    expect(interaction.fields.getUploadedFiles('files', true).map((file) => ({ name: file.name, size: file.size }))).toMatchInlineSnapshot(`
      [
        {
          "name": "logo.txt",
          "size": 4,
        },
      ]
    `)
  })

  test('bot multipart message uploads preserve attachment bytes', async () => {
    const channel = await client.channels.fetch(channelId)
    if (!channel?.isSendable()) throw new Error('Expected a sendable channel')
    const message = await channel.send({ files: [{ attachment: Buffer.from('report'), name: 'report.txt' }] })
    expect(await discord.channel(channelId).text()).toMatchInlineSnapshot(`
      "--- from: assistant (TestBot)
      [attachment: report.txt]"
    `)
    const file = message.attachments.first()
    expect(file?.name).toBe('report.txt')
    expect(await (await fetch(file!.url)).text()).toBe('report')
    await message.delete()
  })

  test('simulateInteraction dispatches interactionCreate to client', async () => {
    const received = new Promise<Interaction>((resolve) => {
      client.once('interactionCreate', (i) => {
        resolve(i)
      })
    })

    const { id } = await discord.simulateInteraction({
      type: InteractionType.ApplicationCommand,
      channelId,
      userId: testUserId,
      data: {
        id: '1234567890',
        name: 'test-command',
        type: 1,
      },
    })

    const interaction = await received
    expect(await discord.channel(channelId).text()).toMatchInlineSnapshot(`""`)
    expect(interaction.id).toBe(id)
    expect(interaction.type).toBe(InteractionType.ApplicationCommand)
    expect(interaction.isChatInputCommand()).toBe(true)
  })

  test('user actor helper can run slash command and wait for ack', async () => {
    const commandName = 'actor-ack-test'

    const interactionHandled = new Promise<void>((resolve) => {
      client.once('interactionCreate', async (interaction) => {
        if (!interaction.isChatInputCommand()) {
          return
        }
        if (interaction.commandName !== commandName) {
          return
        }
        await interaction.reply({ content: 'ack via actor' })
        resolve()
      })
    })

    const interaction = await discord.channel(channelId).user(testUserId).runSlashCommand({
      name: commandName,
    })

    const response = await discord.channel(channelId).waitForInteractionAck({
      interactionId: interaction.id,
    })

    await interactionHandled
    expect(await discord.channel(channelId).text()).toMatchInlineSnapshot(`
      "--- from: assistant (TestBot)
      ack via actor"
    `)
    expect(response.acknowledged).toBe(true)
    expect(response.messageId).toBeTruthy()
  })

  test('interaction.reply() creates a message via callback endpoint', async () => {
    const received = new Promise<ChatInputCommandInteraction>((resolve) => {
      client.once('interactionCreate', (i) => {
        if (i.isChatInputCommand()) {
          resolve(i)
        }
      })
    })

    const { id } = await discord.simulateInteraction({
      type: InteractionType.ApplicationCommand,
      channelId,
      userId: testUserId,
      data: {
        id: '1234567891',
        name: 'reply-test',
        type: 1,
      },
    })

    const interaction = await received
    await interaction.reply({ content: 'Reply from bot' })

    const response = await discord.channel(channelId).getInteractionResponse(id)
    expect(response).toBeDefined()
    expect(response!.acknowledged).toBe(true)
    expect(response!.messageId).toBeTruthy()

    expect(await discord.channel(channelId).text()).toMatchInlineSnapshot(`
      "--- from: assistant (TestBot)
      ack via actor
      Reply from bot"
    `)
    const messages = await discord.channel(channelId).getMessages()
    const replyMsg = messages.find((m) => m.content === 'Reply from bot')
    expect(replyMsg).toBeDefined()
    expect(replyMsg!.application_id).toBe(discord.botUserId)
  })

  test('interaction.deferReply() posts a thinking message that editReply() fills in', async () => {
    const received = new Promise<ChatInputCommandInteraction>((resolve) => {
      client.once('interactionCreate', (i) => {
        if (i.isChatInputCommand()) {
          resolve(i)
        }
      })
    })

    const { id } = await discord.simulateInteraction({
      type: InteractionType.ApplicationCommand,
      channelId,
      userId: testUserId,
      data: {
        id: '1234567892',
        name: 'defer-test',
        type: 1,
      },
    })

    const interaction = await received
    await interaction.deferReply()

    // Like Discord, deferring posts an "is thinking..." message (Loading flag)
    const ch = discord.channel(channelId)
    const afterDefer = await ch.getInteractionResponse(id)
    expect(afterDefer!.acknowledged).toBe(true)
    expect(await ch.text()).toMatchInlineSnapshot(`
      "--- from: assistant (TestBot)
      ack via actor
      Reply from bot
      [bot is thinking]"
    `)

    const edited = await interaction.editReply({ content: 'Deferred then edited' })
    // The discord.js cache sees the cleared flag too
    expect(edited.flags.bitfield).toBe(0)

    // The edit fills in the same message, without marking it as edited
    expect(await ch.text()).toMatchInlineSnapshot(`
      "--- from: assistant (TestBot)
      ack via actor
      Reply from bot
      Deferred then edited"
    `)
    const afterEdit = await ch.getInteractionResponse(id)
    expect(afterEdit!.messageId).toBe(afterDefer!.messageId)
    const msg = (await ch.getMessages()).find((m) => m.id === afterDefer!.messageId)
    expect({ content: msg?.content, flags: msg?.flags ?? 0, edited: msg?.edited_timestamp }).toMatchInlineSnapshot(`
      {
        "content": "Deferred then edited",
        "edited": null,
        "flags": 0,
      }
    `)
    expect(msg?.interaction_metadata).toMatchObject({ id, type: InteractionType.ApplicationCommand, user: { id: testUserId } })
  })

  test('interaction.deleteReply() removes the message', async () => {
    const received = new Promise<ChatInputCommandInteraction>((resolve) => {
      client.once('interactionCreate', (i) => {
        if (i.isChatInputCommand()) {
          resolve(i)
        }
      })
    })

    await discord.simulateInteraction({
      type: InteractionType.ApplicationCommand,
      channelId,
      userId: testUserId,
      data: {
        id: '1234567893',
        name: 'delete-test',
        type: 1,
      },
    })

    const interaction = await received
    await interaction.reply({ content: 'To be deleted' })
    const reply = await interaction.fetchReply()
    expect(reply.content).toBe('To be deleted')

    await interaction.deleteReply()

    expect(await discord.channel(channelId).text()).toMatchInlineSnapshot(`
      "--- from: assistant (TestBot)
      ack via actor
      Reply from bot
      Deferred then edited"
    `)
    const messages = await discord.channel(channelId).getMessages()
    const found = messages.find((m) => m.id === reply.id)
    expect(found).toBeUndefined()
  })

  test('interaction.followUp() creates an additional message', async () => {
    const received = new Promise<ChatInputCommandInteraction>((resolve) => {
      client.once('interactionCreate', (i) => {
        if (i.isChatInputCommand()) {
          resolve(i)
        }
      })
    })

    await discord.simulateInteraction({
      type: InteractionType.ApplicationCommand,
      channelId,
      userId: testUserId,
      data: {
        id: '1234567894',
        name: 'followup-test',
        type: 1,
      },
    })

    const interaction = await received
    await interaction.reply({ content: 'Initial reply' })
    const followUp = await interaction.followUp({
      content: 'Follow-up message',
    })

    expect(followUp.content).toBe('Follow-up message')

    expect(await discord.channel(channelId).text()).toMatchInlineSnapshot(`
      "--- from: assistant (TestBot)
      ack via actor
      Reply from bot
      Deferred then edited
      Initial reply
      Follow-up message"
    `)
    const messages = await discord.channel(channelId).getMessages()
    expect(messages.some((m) => m.content === 'Initial reply')).toBe(true)
    expect(messages.some((m) => m.content === 'Follow-up message')).toBe(true)
  })

  test('interaction.fetchReply() returns the original reply', async () => {
    const received = new Promise<ChatInputCommandInteraction>((resolve) => {
      client.once('interactionCreate', (i) => {
        if (i.isChatInputCommand()) {
          resolve(i)
        }
      })
    })

    await discord.simulateInteraction({
      type: InteractionType.ApplicationCommand,
      channelId,
      userId: testUserId,
      data: {
        id: '1234567895',
        name: 'fetch-test',
        type: 1,
      },
    })

    const interaction = await received
    await interaction.reply({ content: 'Fetch this reply' })
    const fetched = await interaction.fetchReply()

    expect(await discord.channel(channelId).text()).toMatchInlineSnapshot(`
      "--- from: assistant (TestBot)
      ack via actor
      Reply from bot
      Deferred then edited
      Initial reply
      Follow-up message
      Fetch this reply"
    `)
    expect(fetched.content).toBe('Fetch this reply')
    expect(fetched.author.id).toBe(discord.botUserId)
  })

  test('double reply is guarded by discord.js (interaction.replied = true)', async () => {
    const received = new Promise<ChatInputCommandInteraction>((resolve) => {
      client.once('interactionCreate', (i) => {
        if (i.isChatInputCommand()) {
          resolve(i)
        }
      })
    })

    await discord.simulateInteraction({
      type: InteractionType.ApplicationCommand,
      channelId,
      userId: testUserId,
      data: {
        id: '1234567896',
        name: 'double-reply-test',
        type: 1,
      },
    })

    const interaction = await received
    await interaction.reply({ content: 'First reply' })

    // discord.js guards against double reply client-side
    expect(await discord.channel(channelId).text()).toMatchInlineSnapshot(`
      "--- from: assistant (TestBot)
      ack via actor
      Reply from bot
      Deferred then edited
      Initial reply
      Follow-up message
      Fetch this reply
      First reply"
    `)
    expect(interaction.replied).toBe(true)
  })

  test('editReply() edits existing message content', async () => {
    const received = new Promise<ChatInputCommandInteraction>((resolve) => {
      client.once('interactionCreate', (i) => {
        if (i.isChatInputCommand()) {
          resolve(i)
        }
      })
    })

    const { id } = await discord.simulateInteraction({
      type: InteractionType.ApplicationCommand,
      channelId,
      userId: testUserId,
      data: {
        id: '1234567897',
        name: 'edit-existing-test',
        type: 1,
      },
    })

    const interaction = await received
    await interaction.reply({ content: 'Original reply' })
    await interaction.editReply({ content: 'Edited reply' })

    expect(await discord.channel(channelId).text()).toMatchInlineSnapshot(`
      "--- from: assistant (TestBot)
      ack via actor
      Reply from bot
      Deferred then edited
      Initial reply
      Follow-up message
      Fetch this reply
      First reply
      Edited reply"
    `)
    const response = await discord.channel(channelId).getInteractionResponse(id)
    const messages = await discord.channel(channelId).getMessages()
    const msg = messages.find((m) => m.id === response!.messageId)
    expect(msg?.content).toBe('Edited reply')
    expect(msg?.edited_timestamp).toBeTruthy()
  })

  test('editReply() twice correctly updates the message', async () => {
    const received = new Promise<ChatInputCommandInteraction>((resolve) => {
      client.once('interactionCreate', (i) => {
        if (i.isChatInputCommand()) {
          resolve(i)
        }
      })
    })

    const { id } = await discord.simulateInteraction({
      type: InteractionType.ApplicationCommand,
      channelId,
      userId: testUserId,
      data: {
        id: '1234567898',
        name: 'double-edit-test',
        type: 1,
      },
    })

    const interaction = await received
    await interaction.deferReply()

    // First edit creates the message
    await interaction.editReply({ content: 'First edit' })

    // Second edit changes ONLY embeds
    await interaction.editReply({ embeds: [{ title: 'Test Embed' }] })

    const response = await discord.channel(channelId).getInteractionResponse(id)
    const messages = await discord.channel(channelId).getMessages()
    const msg = messages.find((m) => m.id === response!.messageId)

    expect(await discord.channel(channelId).text()).toMatchInlineSnapshot(`
      "--- from: assistant (TestBot)
      ack via actor
      Reply from bot
      Deferred then edited
      Initial reply
      Follow-up message
      Fetch this reply
      First reply
      Edited reply
      First edit
      [embed: "Test Embed"]"
    `)
    expect(msg?.content).toBe('First edit')
    expect(msg!.embeds.length).toBe(1)
    expect(msg!.embeds[0]!.title).toBe('Test Embed')
  })

  test('UpdateMessage component interaction updates the original message', async () => {
    // First create a message that the component is attached to
    const channel = client.channels.cache.get(channelId) as TextChannel
    const targetMsg = await channel.send({ content: 'Target message' })
    expect(targetMsg).toBeDefined()

    const received = new Promise<ButtonInteraction>((resolve) => {
      client.once('interactionCreate', (i) => {
        if (i.isButton()) {
          resolve(i)
        }
      })
    })

    const { id } = await discord.simulateInteraction({
      type: InteractionType.MessageComponent,
      channelId,
      userId: testUserId,
      messageId: targetMsg!.id,
      data: {
        custom_id: 'test-button',
        component_type: 2,
      },
    })

    const interaction = await received
    await interaction.update({ content: 'Updated by component' })

    expect(await discord.channel(channelId).text()).toMatchInlineSnapshot(`
      "--- from: assistant (TestBot)
      ack via actor
      Reply from bot
      Deferred then edited
      Initial reply
      Follow-up message
      Fetch this reply
      First reply
      Edited reply
      First edit
      [embed: "Test Embed"]
      Updated by component"
    `)
    const response = await discord.channel(channelId).getInteractionResponse(id)
    expect(response!.messageId).toBe(targetMsg!.id)

    const messages = await discord.channel(channelId).getMessages()
    const msg = messages.find((m) => m.id === targetMsg!.id)
    expect(msg?.content).toBe('Updated by component')
    expect(msg?.edited_timestamp).toBeTruthy()
  })

  test('deferUpdate() followed by editReply() updates the original message', async () => {
    const channel = client.channels.cache.get(channelId) as TextChannel
    const targetMsg = await channel.send({ content: 'Message for deferUpdate' })

    const received = new Promise<ButtonInteraction>((resolve) => {
      client.once('interactionCreate', (i) => {
        if (i.isButton()) {
          resolve(i)
        }
      })
    })

    const { id } = await discord.simulateInteraction({
      type: InteractionType.MessageComponent,
      channelId,
      userId: testUserId,
      messageId: targetMsg.id,
      data: {
        custom_id: 'defer-update-button',
        component_type: 2,
      },
    })

    const interaction = await received
    await interaction.deferUpdate()
    await interaction.editReply({ content: 'Edited after deferUpdate' })

    expect(await discord.channel(channelId).text()).toMatchInlineSnapshot(`
      "--- from: assistant (TestBot)
      ack via actor
      Reply from bot
      Deferred then edited
      Initial reply
      Follow-up message
      Fetch this reply
      First reply
      Edited reply
      First edit
      [embed: "Test Embed"]
      Updated by component
      Edited after deferUpdate"
    `)
    const response = await discord.channel(channelId).getInteractionResponse(id)
    expect(response!.messageId).toBe(targetMsg.id)

    const messages = await discord.channel(channelId).getMessages()
    const msg = messages.find((m) => m.id === targetMsg.id)
    expect(msg?.content).toBe('Edited after deferUpdate')
    expect(msg?.edited_timestamp).toBeTruthy()
  })

  test('modal submitted from a message component can update that message', async () => {
    const channel = client.channels.cache.get(channelId) as TextChannel
    const targetMsg = await channel.send({ content: 'Question with an Other option' })

    const received = new Promise<Interaction>((resolve) => {
      client.once('interactionCreate', (i) => {
        if (i.isModalSubmit()) resolve(i)
      })
    })
    await discord.channel(channelId).user(testUserId).submitModal({
      customId: 'answer-modal',
      messageId: targetMsg.id,
      fields: [{ customId: 'answer', value: 'custom answer' }],
    })
    const interaction = await received
    if (!interaction.isModalSubmit() || !interaction.isFromMessage()) throw new Error('expected a modal from a message')
    expect(interaction.fields.getTextInputValue('answer')).toBe('custom answer')
    await interaction.update({ content: 'Answered: custom answer', components: [] })

    const messages = await discord.channel(channelId).getMessages()
    expect(messages.find((m) => m.id === targetMsg.id)?.content).toBe('Answered: custom answer')
  })

  test('guild commands are listed and autocomplete returns the bot choices', async () => {
    await client.application!.commands.set(
      [
        {
          name: 'resume',
          description: 'Resume a session',
          options: [{ name: 'session', description: 'Session', type: 3, required: true, autocomplete: true }],
        },
        { name: 'abort', description: 'Abort' },
      ],
      discord.guildId,
    )
    expect((await discord.getRegisteredCommands()).map((command) => command.name)).toEqual(['abort', 'resume'])
    expect(await discord.getRegisteredCommands({ guildId: null })).toEqual([])

    const handler = (interaction: Interaction) => {
      if (!interaction.isAutocomplete()) return
      const focused = interaction.options.getFocused(true)
      void interaction.respond([{ name: `${focused.name}: ${focused.value}`, value: 'ses_1' }])
    }
    client.on('interactionCreate', handler)
    const choices = await discord.channel(channelId).user(testUserId).autocomplete({
      name: 'resume',
      options: [{ name: 'session', type: 3, value: 'fix' }],
      focused: 'session',
    })
    client.off('interactionCreate', handler)
    expect(choices).toEqual([{ name: 'session: fix', value: 'ses_1' }])
  })

  // Each test below uses its own channel, so its snapshot shows only its messages.
  const freshChannel = async (name: string) => {
    return (await client.guilds.cache.get(discord.guildId)!.channels.create({ name })) as TextChannel
  }
  const nextInteraction = () => new Promise<Interaction>((resolve) => client.once('interactionCreate', resolve))
  const callback = ({ id, token, body }: { id: string; token: string; body: unknown }) => {
    return fetch(`${discord.restUrl}/v10/interactions/${id}/${token}/callback`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    })
  }

  test('the first follow-up after a deferral replaces the thinking message', async () => {
    const channel = await freshChannel('defer-follow-up')
    const received = nextInteraction()
    await discord.channel(channel.id).user(testUserId).runSlashCommand({ name: 'defer-follow-up' })
    const interaction = (await received) as ChatInputCommandInteraction
    await interaction.deferReply({ flags: MessageFlags.Ephemeral })
    // Like Discord, the deferral decides visibility, not the follow-up flags
    const answer = await interaction.followUp({ content: 'Answer', flags: MessageFlags.SuppressNotifications })
    expect(answer.flags.has(MessageFlags.Ephemeral)).toBe(true)
    await interaction.followUp({ content: 'Second message' })
    expect(await discord.channel(channel.id).text()).toMatchInlineSnapshot(`
      "--- from: assistant (TestBot)
      Answer
      Second message"
    `)
  })

  test('callbacks check the token, refuse a second acknowledgement and stay open after a failure', async () => {
    const channel = await freshChannel('callbacks')
    const target = await channel.send({ content: 'Soon gone' })
    const { id, token } = await discord.simulateButtonClick({ channelId: channel.id, userId: testUserId, messageId: target.id, customId: 'gone' })
    await target.delete()
    const statuses = async (bodies: unknown[], callToken = token) => {
      const responses = await Promise.all(bodies.map((body) => callback({ id, token: callToken, body })))
      return Promise.all(responses.map(async (response) => `${response.status} ${response.status === 204 ? '' : (await response.json()).code}`))
    }
    expect({
      wrongToken: await statuses([{ type: 6 }], 'wrong-token'),
      updateOfDeletedMessage: await statuses([{ type: 7, data: { content: 'updated' } }]),
      twoAtOnce: await statuses([{ type: 4, data: { content: 'answered' } }, { type: 4, data: { content: 'answered twice' } }]),
    }).toMatchInlineSnapshot(`
      {
        "twoAtOnce": [
          "204 ",
          "400 40060",
        ],
        "updateOfDeletedMessage": [
          "404 10008",
        ],
        "wrongToken": [
          "404 10062",
        ],
      }
    `)
    expect(await discord.channel(channel.id).text()).toMatchInlineSnapshot(`
      "--- from: assistant (TestBot)
      answered"
    `)
  })

  test('an expired interaction is unknown to a late acknowledgement; an acknowledged one does not expire', async () => {
    const channel = await freshChannel('expiry')
    const late = await discord.simulateButtonClick({ channelId: channel.id, userId: testUserId, messageId: (await channel.send('a')).id, customId: 'late' })
    expect(await discord.expireInteraction(late.id)).toBe(true)
    expect((await callback({ ...late, body: { type: 6 } })).status).toBe(404)
    const prompt = await discord.simulateButtonClick({ channelId: channel.id, userId: testUserId, messageId: (await channel.send('b')).id, customId: 'prompt' })
    expect((await callback({ ...prompt, body: { type: 6 } })).status).toBe(204)
    expect(await discord.expireInteraction(prompt.id)).toBe(false)
  })

  test('webhook routes only reach the messages of their own interaction', async () => {
    const channel = await freshChannel('webhook-scope')
    const other = await channel.send({ content: 'Not part of the interaction' })
    const received = nextInteraction()
    await discord.channel(channel.id).user(testUserId).runSlashCommand({ name: 'scoped' })
    const interaction = (await received) as ChatInputCommandInteraction
    await interaction.reply({ content: 'Reply' })
    const followUp = await interaction.followUp({ content: 'Follow-up' })
    const secondReceived = nextInteraction()
    await discord.channel(channel.id).user(testUserId).runSlashCommand({ name: 'scoped-other' })
    const second = (await secondReceived) as ChatInputCommandInteraction
    await second.reply({ content: 'Other reply' })
    const otherReply = await second.fetchReply()
    const url = (messageId: string) => `${discord.restUrl}/v10/webhooks/${discord.botUserId}/${interaction.token}/messages/${messageId}`
    const patch = async (messageId: string) => {
      const response = await fetch(url(messageId), { method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ content: 'edited' }) })
      return response.status
    }
    expect({
      other: await patch(other.id),
      otherInteraction: await patch(otherReply.id),
      followUp: await patch(followUp.id),
    }).toMatchInlineSnapshot(`
      {
        "followUp": 200,
        "other": 404,
        "otherInteraction": 404,
      }
    `)
    expect(await discord.channel(channel.id).text()).toMatchInlineSnapshot(`
      "--- from: assistant (TestBot)
      Not part of the interaction
      Reply
      edited
      Other reply"
    `)
  })

  test('user options and user selects carry the picked users in data.resolved', async () => {
    const channel = await freshChannel('resolved')
    const command = nextInteraction()
    await discord.channel(channel.id).user(testUserId).runSlashCommand({ name: 'who', options: [{ name: 'user', type: 6, value: testUserId }] })
    const commandInteraction = (await command) as ChatInputCommandInteraction
    const menu = await channel.send({ content: 'Pick someone' })
    const select = nextInteraction()
    await discord.channel(channel.id).user(testUserId).selectMenu({ messageId: menu.id, customId: 'pick', values: [testUserId], componentType: ComponentType.UserSelect })
    const selectInteraction = await select
    if (!selectInteraction.isUserSelectMenu()) throw new Error('Expected a user select')
    expect({
      option: commandInteraction.options.getUser('user')?.username,
      member: Boolean(commandInteraction.options.getMember('user')),
      select: selectInteraction.users.map((user) => user.username),
    }).toMatchInlineSnapshot(`
      {
        "member": true,
        "option": "TestUser",
        "select": [
          "TestUser",
        ],
      }
    `)
  })
})
