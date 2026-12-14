# Changelog

## 0.3.0

1. **Behave closer to real Discord in interactions, messages and threads, with helpers for more user actions.** Most of these come from a review of the twin copy in [Xipzer/vocorum](https://github.com/Xipzer/vocorum).

   **Interactions**

   - `deferReply()` posts Discord's "is thinking..." message (`MessageFlags.Loading`). The first `editReply()` or `followUp()` fills in that same message, with no edited timestamp. `text()` shows a reply that was never filled in as `[bot is thinking]`.
   - Interaction tokens are random. The callback checks its token, and only one of two callbacks at the same time is accepted (the other gets `40060`). A callback that fails leaves the interaction open for another answer.
   - Webhook routes reach only their own interaction's messages: the original reply, the clicked message, or follow-ups. Other messages get `10008 Unknown Message`.
   - Replies carry `interaction_metadata` (and `interaction` for slash commands).
   - User, role, mentionable, channel and attachment options, and user, role, mentionable and channel selects, carry `data.resolved`:

     ```ts
     await discord.channel(channelId).user(userId).selectMenu({
       messageId, customId: 'pick', values: [otherUserId], componentType: ComponentType.UserSelect,
     })
     ```

   - `expireInteraction(id)` closes the 3 second window, so a late acknowledgement gets `10062`.
   - `getRegisteredCommands()` returns `default_member_permissions`.
   - The guild of an interaction comes from its channel, not always from the default guild.

   **Messages**

   - A message ID only reaches a message in the channel of the route (`10008` otherwise).
   - Bots cannot edit messages of other users (`50005`). An edit keeps the old attachments unless `attachments` says which ones stay.
   - Pin routes (`/messages/pins` and the older `/pins`), with `CHANNEL_PINS_UPDATE` and the "pinned a message" system message.
   - `simulateUserMessage()` accepts `flags`, `nonce`, `mentions`, `mentionEveryone` and `mentionRoles`.

   **Threads and channels**

   - A thread started from a message has the message's ID, like on Discord. The starter message carries `thread` and the `HasThread` flag. System messages cannot start threads (`50021`).
   - `GUILD_CREATE` lists threads in `threads`, only the active ones, and no longer in `channels`.
   - Channels send `topic: null` and `parent_id: null` instead of leaving them out.
   - `thread.join()` and `thread.leave()` (`/thread-members/@me`) work, and the member count is counted again on each change.
   - `GET /channels/:id/thread-members/:user_id` returns one thread member, or `404` with `10007 Unknown Member`.
   - `GET /channels/:id/threads/archived/public|private`.

   **New user actions**

   ```ts
   await discord.channel(channelId).user(userId).react({ messageId, emoji: '👍' })
   await discord.channel(channelId).user(userId).pinMessage({ messageId })
   await discord.channel(channelId).user(userId).startThread({ messageId, name: 'topic' })
   await discord.thread(threadId).user(userId).joinThread()
   await discord.simulateThreadArchive({ channelId: threadId, archived: true })

   const role = await discord.createRole({ name: 'Kimaki' })
   await discord.setMemberRoles({ userId, roles: [role.id] })
   await discord.deleteRole({ roleId: role.id })
   await discord.addGuildMember({ userId })
   ```

   `setUserVoiceChannel()` accepts `selfMute` and `selfDeaf`.

   **Reliability**

   - The server listens on `127.0.0.1` only.
   - `stop()` closes keep-alive connections and terminates gateway sockets, so it no longer waits for peers that do not answer.

2. **New `simulateChannelDelete({ channelId })`**, a channel deleted in the Discord UI: `CHANNEL_DELETE`, then 404 Unknown Channel. The threads of the channel are deleted too, and channels of a deleted category stay without a category.

3. **Channel positions.** `PATCH /guilds/{guild.id}/channels` updates channel positions, and `DigitalDiscord.getGuildChannels()` reads the resulting order:

   ```ts
   const channels = await discord.getGuildChannels()
   ```

## 0.2.0

1. **Voice channels.** The twin runs a Discord voice server. Users join, leave and talk in voice channels, and tests can read what the bot sends:

   ```ts
   await discord.channel(voiceChannelId).user(userId).joinVoice()
   await discord.channel(voiceChannelId).user(userId).speak({ opusPackets })
   const stream = await discord.waitForVoiceStream({ channelId, userId: botUserId })
   ```

2. **Thread renames.** `discord.thread(id).user(userId).renameThread({ name })` sends THREAD_UPDATE and the CHANNEL_NAME_CHANGE system message like real Discord. `thread(id).text()` shows it as `[renamed thread to: <name>]`.

3. **Registered slash commands and autocomplete.** `getRegisteredCommands()` returns the commands a bot registered, and `channel(id).user(id).autocomplete(...)` sends an autocomplete interaction and returns the choices.

4. **Voice messages, modal file uploads and multipart messages** for attachment flows: `channel(id).user(id).sendVoiceMessage(...)` and file inputs in modals.

5. **Gateway proxy mode.** `authorizeGatewayClient({ token, guildIds })` and `revokeGatewayClient()` emulate gateway-proxy client auth, with the same route scoping (`resolveRouteScope`) for guild-scoped and read-only global REST routes.

6. **More snapshot options.** `text()` accepts `showReplies` and `showInteractions`, and `thread(id).getMemberIds()` lists thread members.

## 0.1.2

1. **Include Components V2 text in message snapshots.** `getMessageVisibleText()` walks nested components, including `Separator` as `---`, so e2e snapshots show Discord layout that lives in components instead of `content`.

## 0.1.1

1. **`deleteMessage()` on user actors** — simulates real Discord `MESSAGE_DELETE` gateway events in e2e tests, enabling tests for queue-on-delete and similar message lifecycle flows.

## 0.1.0

- Added scoped actor API accessors for clearer test ergonomics (`channel(...)`, `thread(...)`, `user(...)`).
- Added richer deterministic text snapshots: typing markers, footer placeholders, and stable message ordering.
- Expanded gateway compatibility (Twilight `/gateway/` path support, multi-guild behavior, and configurable gateway URL).
- Improved interaction + wait flows for e2e reliability, including deterministic footer/typing tracking and better parallel test stability.
- Upgraded Prisma toolchain to `7.4.2`.
- Updated published package layout to ship built `dist` output, include `schema.prisma`, and run `generate + build` in `prepublishOnly`.

## 0.0.1

Initial release.

- Local Discord API twin (REST + Gateway WebSocket) for testing discord.js bots
- In-memory state with Prisma + libsql
- Full message lifecycle: create, edit, delete, reactions
- Thread management: create, archive, unarchive, thread members
- Interaction flows: slash commands, buttons, select menus, modals
- Guild management: channels, roles, members, active threads
- Playwright-style actor API: `discord.user(id).sendMessage(...)`, `.runSlashCommand(...)`, etc.
- Wait helpers: `waitForThread`, `waitForMessage`, `waitForBotReply`, `waitForInteractionAck`
