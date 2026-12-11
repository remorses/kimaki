---
'discord-digital-twin': minor
---

Behave closer to real Discord in interactions, messages and threads, and add helpers for more user actions. Most of these come from a review of the twin copy in [Xipzer/vocorum](https://github.com/Xipzer/vocorum).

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
- `simulateChannelDelete()` also deletes the threads of the channel, and channels of a deleted category stay without a category.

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
