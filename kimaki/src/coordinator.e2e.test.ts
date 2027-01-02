// Coordinator channels: the channel is the conversation of one long session, it
// starts worker threads with `kimaki send --parent-session`, and a finished
// worker wakes it with a <session-finished> note.

import fs from 'node:fs'
import path from 'node:path'
import { afterAll, beforeAll, expect, test } from 'vitest'

import type { PromptSection } from './builtin-skills.ts'
import type { BotHandle } from './main.ts'
import { send } from './prompt.ts'
import { readSessionMarkdown } from './session-events.ts'
import {
  TEST_USER_ID,
  afterToolCall,
  isFooter,
  scriptedTurn,
  seedProjectChannel,
  startOpencodeTestServer,
  startTestBot,
  startTwin,
  tempDataDir,
  textParts,
  toolParts,
  waitFor,
  waitForFooter,
  warmUp,
  type OpencodeTestServer,
  type TestTwin,
} from './test/harness.ts'

let server: OpencodeTestServer
let twin: TestTwin
let bot: BotHandle
const dataDir = tempDataDir()

beforeAll(async () => {
  // The twin first: the delegating matcher needs its channel ID.
  twin = await startTwin()
  server = await startOpencodeTestServer({
      matchers: [
        { id: 'hello', priority: 100, when: { latestUserTextIncludes: 'hello-marker' }, then: { parts: textParts('Hello from the coordinator.') } },
        // The coordinator delegates: one shell call to `kimaki send`, then IDLE (the new thread already shows).
        ...scriptedTurn({
          marker: 'delegate-marker',
          steps: [{
            id: 'call-send-worker',
            tool: 'shell',
            input: {
              command: `kimaki send --channel ${twin.channelId} --name 'Worker task' --prompt 'worker-marker do the job' --parent-session "$OPENCODE_SESSION_ID"`,
              description: 'Start the worker thread',
              hasSideEffect: true,
            },
          }],
          finalText: 'IDLE',
        }),
        // The default: the coordinator waits for the worker in the same shell call.
        ...scriptedTurn({
          marker: 'waitjob-marker',
          steps: [{
            id: 'call-send-wait',
            tool: 'shell',
            input: {
              command: `kimaki send --channel ${twin.channelId} --name 'Waited task' --prompt 'waited-worker-marker do the job' --parent-session "$OPENCODE_SESSION_ID" --wait`,
              description: 'Run the worker and wait',
              hasSideEffect: true,
            },
          }],
          finalText: 'The waited worker is done.',
        }),
        { id: 'waited-worker', priority: 100, when: { latestUserTextIncludes: 'waited-worker-marker' }, then: { parts: textParts('Waited job done.') } },
        // A bounded wait runs out; the coordinator is still busy when the worker ends, so the note must still come.
        ...scriptedTurn({
          marker: 'boundedwait-marker',
          steps: [
            {
              id: 'call-send-bounded',
              tool: 'shell',
              input: {
                command: `kimaki send --channel ${twin.channelId} --name 'Bounded task' --prompt 'boundedwait-job-marker do the job' --parent-session "$OPENCODE_SESSION_ID" --wait 0.1`,
                description: 'Start the worker, wait briefly',
                hasSideEffect: true,
              },
            },
            { id: 'call-stay-busy', tool: 'shell', input: { command: 'sleep 2', description: 'Stay busy', hasSideEffect: false } },
          ],
          finalText: 'IDLE',
        }),
        { id: 'bounded-worker', priority: 100, when: { latestUserTextIncludes: 'boundedwait-job-marker' }, then: { parts: textParts('Bounded job done.'), defaultPartDelayMs: 100 } },
        { id: 'woken-by-bounded', priority: 345, when: { latestUserTextRegex: '<session-finished[\\s\\S]*Bounded job done' }, then: { parts: textParts('The bounded job finished.') } },
        // The user interrupts this shell call while it waits for the slow worker.
        ...scriptedTurn({
          marker: 'interrupted-send-marker',
          steps: [{
            id: 'call-send-interrupted',
            tool: 'shell',
            input: {
              command: `kimaki send --channel ${twin.channelId} --name 'Interrupted task' --prompt 'slow-job-marker interrupted job' --parent-session "$OPENCODE_SESSION_ID" --wait 5`,
              description: 'Start the worker and wait',
              hasSideEffect: true,
            },
          }],
          finalText: 'IDLE',
        }),
        // Slow enough that the delegating run ends first: the note then wakes an idle coordinator.
        { id: 'worker', priority: 100, when: { latestUserTextIncludes: 'worker-marker' }, then: { parts: textParts('Job done in the worker.'), defaultPartDelayMs: 300 } },
        // A worker that uploads a screenshot; session read lists its URL, the note does not.
        ...scriptedTurn({
          marker: 'upload-marker',
          steps: [{ id: 'call-upload', tool: 'shell', input: { command: 'kimaki upload-to-discord shot.png', description: 'Upload the screenshot', hasSideEffect: true } }],
          finalText: 'Took the screenshot.',
        }),
        { id: 'woken-with-media', priority: 320, when: { latestUserTextRegex: '<session-finished[\\s\\S]*Took the screenshot' }, then: { parts: textParts('Here is the screenshot.') } },
        { id: 'user-steer', priority: 100, when: { latestUserTextIncludes: 'user-steer-marker' }, then: { parts: textParts('Steered job done.') } },
        // A run the user started in a worker thread fails: the error wakes the coordinator.
        // A content policy error is not retried by OpenCode, so the run fails at once.
        { id: 'worker-fails', priority: 100, when: { latestUserTextIncludes: 'fail-marker' }, then: { parts: [{ type: 'error', error: { message: 'Request blocked by content filtering policy fail-error' } }] } },
        // A silent note of a run the coordinator did not prompt, when a step of a coordinator run
        // takes it: it stays quiet. Below the specific markers, so a note promoted together with
        // another prompt does not swallow it; above woken-by-fork, which matches any later note
        // once the fork is in the history.
        { id: 'woken-by-other', priority: 315, when: { latestUserTextIncludes: 'prompt="other"' }, then: { parts: textParts('IDLE') } },
        // Anchored: the coordinator role text quotes this note shape too.
        { id: 'woken-by-failure', priority: 370, when: { latestUserTextRegex: '^<session-finished[^>]*state="error"' }, then: { parts: textParts('The worker failed, continuing it.') } },
        { id: 'follow-up', priority: 100, when: { latestUserTextIncludes: 'follow-up-marker' }, then: { parts: textParts('Follow-up done.') } },
        { id: 'woken-by-follow-up', priority: 340, when: { latestUserTextRegex: '<session-finished[\\s\\S]*Follow-up done' }, then: { parts: textParts('The follow-up finished.') } },
        { id: 'fork', priority: 100, when: { latestUserTextIncludes: 'fork-marker' }, then: { parts: textParts('Fork job done.') } },
        { id: 'slow-job', priority: 100, when: { latestUserTextIncludes: 'slow-job-marker' }, then: { parts: textParts('Slow job done.'), defaultPartDelayMs: 500 } },
        { id: 'woken-by-slow-job', priority: 330, when: { latestUserTextRegex: '<session-finished[\\s\\S]*Slow job done' }, then: { parts: textParts('The slow job finished.') } },
        { id: 'woken-by-fork', priority: 310, when: { latestUserTextIncludes: '<session-finished', rawPromptIncludes: 'Fork job done.' }, then: { parts: textParts('The fork finished the job.') } },
        { id: 'btw', priority: 100, when: { latestUserTextIncludes: 'btw-marker' }, then: { parts: textParts('Side answer.') } },
        { id: 'side', priority: 100, when: { latestUserTextIncludes: 'side-marker' }, then: { parts: textParts('Side check done.') } },
        // The note of the side thread is in the history only when it arrived.
        { id: 'recap-seen', priority: 200, when: { latestUserTextIncludes: 'recap-marker', rawPromptIncludes: 'side-marker' }, then: { parts: textParts('A side thread finished meanwhile.') } },
        { id: 'recap-unseen', priority: 150, when: { latestUserTextIncludes: 'recap-marker' }, then: { parts: textParts('Nothing new.') } },
        { id: 'woken', priority: 300, when: { latestUserTextIncludes: '<session-finished' }, then: { parts: textParts('The worker finished the job.') } },
        // A thread the user follows: its note is silent, the coordinator reads it at its next prompt.
        { id: 'followed-job', priority: 100, when: { latestUserTextIncludes: 'followed-job-marker' }, then: { parts: textParts('Followed job done.') } },
        // `kimaki send --wait` for a thread the user follows: the output carries <shown-to-user>.
        ...scriptedTurn({
          marker: 'followed-wait-marker',
          steps: [{
            id: 'call-send-followed-wait',
            tool: 'shell',
            input: {
              command: `kimaki send --channel ${twin.channelId} --name 'Followed waited task' --prompt 'followed-job-marker quick one' --user '${TEST_USER_ID}' --parent-session "$OPENCODE_SESSION_ID" --wait`,
              description: 'Run a followed worker and wait',
              hasSideEffect: true,
            },
          }],
          finalText: 'IDLE',
        }),
        { id: 'stale-wake', priority: 350, when: { latestUserTextIncludes: 'stale-wake-marker' }, then: { parts: textParts('Woke on the stale role text.') } },
        // A worker whose <session-finished> note wakes the coordinator into a two-step run.
        { id: 'role-worker', priority: 100, when: { latestUserTextIncludes: 'role-job-marker' }, then: { parts: textParts('Role job done role-job-answer.') } },
        {
          id: 'role-wake-tool',
          priority: 380,
          when: { latestUserTextIncludes: 'role-job-answer' },
          then: { parts: toolParts({ toolCallId: 'call-role-wake', toolName: 'shell', input: { command: 'echo checked', description: 'Check the result', hasSideEffect: false } }) },
        },
        // Above the note matchers: the role text it gets quotes the note shapes.
        { id: 'queued-role', priority: 390, when: { latestUserTextIncludes: 'queued-role-marker' }, then: { parts: textParts('Queued answer.') } },
        { id: 'role-wake-final', priority: 381, when: afterToolCall({ marker: 'role-job-answer', toolCallId: 'call-role-wake' }), then: { parts: textParts('Role wake done.') } },
      ],
  })
  await seedProjectChannel({ dataDir, channelId: twin.channelId, guildId: twin.discord.guildId, directory: server.projectDirectory })
  await warmUp({ server })
  bot = await startTestBot({ dataDir, twin, server, coordinator: true })
}, 60_000)

// Reminders the kimaki plugin stored in a session (plugin/coordinator.ts), oldest first.
async function roleTexts(sessionID: string, tag = 'kimaki-coordinator'): Promise<string[]> {
  const client = await server.client()
  const messages = await client.message.list({ sessionID, order: 'desc', limit: 100 })
  return [...messages.data].reverse().flatMap((message) => (message.type === 'synthetic' && message.text.includes(`<${tag}>`) ? [message.text] : []))
}

// Synthetic notes of the coordinator: those in its history (oldest first), then those still
// pending in its inbox. A silent note stays pending until the next prompt promotes it.
async function coordinatorNotes(sessionID: string): Promise<{ history: string[]; pending: string[] }> {
  const client = await server.client()
  const [messages, inbox] = await Promise.all([client.message.list({ sessionID, order: 'desc', limit: 30 }), client.session.inbox.list({ sessionID })])
  return {
    history: [...messages.data].reverse().flatMap((message) => (message.type === 'synthetic' ? [message.text] : [])),
    pending: inbox.flatMap((item) => (item.type === 'synthetic' ? [item.payload.text] : [])),
  }
}

// Token counts and run times differ between runs.
function usageless(note: string): string {
  return note.replace(/ context="[^"]+"/, ' context="N tokens"').replace(/ duration="[^"]+"/, ' duration="Ns"').replace(/ ended="[^"]+"/, ' ended="T"')
}

afterAll(async () => {
  await bot?.stop()
  await twin?.stop()
  await server?.stop()
  fs.rmSync(dataDir, { recursive: true, force: true })
})

test('channel messages go to one session that replies in the channel', async () => {
  const { discord, channelId } = twin
  await discord.channel(channelId).user(TEST_USER_ID).sendMessage({ content: 'Say hi hello-marker' })
  await waitForFooter({ discord, threadId: channelId })
  await discord.channel(channelId).user(TEST_USER_ID).sendMessage({ content: 'Again hello-marker once-marker' })
  await waitForFooter({ discord, threadId: channelId, count: 2 })

  expect(await discord.channel(channelId).text({ showReplies: true })).toMatchInlineSnapshot(`
    "--- from: user (tommy)
    Say hi hello-marker
    --- from: assistant (TestBot)
    -# *using deterministic-provider/deterministic-v2 ⋅ build*
    -# Coordinator mode is on: this channel is one session that starts and manages project threads for you. Use /new-session for a thread without it. Turn it off with /toggle-coordinator or start kimaki with \`--coordinator false\`.
    [reply to tommy: Say hi hello-marker]
    Hello from the coordinator.
    -# *main ⋅ Ns ⋅ Nk ⋅ deterministic-v2*
    --- from: user (tommy)
    Again hello-marker once-marker
    --- from: assistant (TestBot)
    [reply to tommy: Again hello-marker once-marker]
    Hello from the coordinator.
    -# *main ⋅ Ns ⋅ Nk ⋅ deterministic-v2*"
  `)
  expect(await discord.channel(channelId).getThreads()).toHaveLength(0)
  // The role text reaches the model once per request, also when the plugin checks the request.
  const request = server.model.requests.findLast((item) => item.latestUserText.includes('once-marker'))
  expect(request?.raw.split('## coordinator: you coordinate').length).toBe(2)
  // The coordinator role comes from the plugin, once: not from the frozen instructions entry.
  const root = bot.store.getState().roots[channelId]!
  const roles = await roleTexts(root)
  expect(roles).toHaveLength(1)
  expect(roles[0]).toContain('## coordinator: you coordinate this channel')
  expect(roles[0]).toContain(`--parent-session ${root}`)
  const entries = await (await server.client()).session.instructions.entry.list({ sessionID: root })
  expect(JSON.stringify(entries)).not.toContain('## coordinator')
})

test('a worker started with --parent-session gets a thread and wakes the coordinator when done', async () => {
  const { discord, channelId } = twin
  const footers = (await discord.channel(channelId).getMessages()).filter(isFooter)
  await discord.channel(channelId).user(TEST_USER_ID).sendMessage({ content: 'Fix it delegate-marker' })
  const thread = await discord.channel(channelId).waitForThread({ timeout: 8_000 })
  await waitForFooter({ discord, threadId: thread.id })
  await waitFor({
    label: 'woken reply',
    check: async () => (await discord.channel(channelId).text()).includes('The worker finished the job.') || null,
  })
  // The dispatch turn answered IDLE after its tool line: only the woken report gets a footer.
  await waitForFooter({ discord, threadId: channelId, count: footers.length + 1 })

  // Only the first answer text of a user prompt replies to it: never tool lines, the wake answer or a worker thread.
  expect((await discord.channel(channelId).text({ showReplies: true })).replaceAll(thread.id, 'worker-thread')).toMatchInlineSnapshot(`
    "--- from: user (tommy)
    Say hi hello-marker
    --- from: assistant (TestBot)
    -# *using deterministic-provider/deterministic-v2 ⋅ build*
    -# Coordinator mode is on: this channel is one session that starts and manages project threads for you. Use /new-session for a thread without it. Turn it off with /toggle-coordinator or start kimaki with \`--coordinator false\`.
    [reply to tommy: Say hi hello-marker]
    Hello from the coordinator.
    -# *main ⋅ Ns ⋅ Nk ⋅ deterministic-v2*
    --- from: user (tommy)
    Again hello-marker once-marker
    --- from: assistant (TestBot)
    [reply to tommy: Again hello-marker once-marker]
    Hello from the coordinator.
    -# *main ⋅ Ns ⋅ Nk ⋅ deterministic-v2*
    --- from: user (tommy)
    Fix it delegate-marker
    --- from: assistant (TestBot)
    -# ┣ shell _Start the worker thread_
    The worker finished the job.
    -# *main ⋅ Ns ⋅ Nk ⋅ deterministic-v2*"
  `)
  expect(await discord.thread(thread.id).text({ showReplies: true })).toMatchInlineSnapshot(`
    "--- from: assistant (TestBot)
    -# » **CLI:** worker-marker do the job
    -# *using deterministic-provider/deterministic-v2 ⋅ build*
    Job done in the worker.
    -# *main ⋅ Ns ⋅ Nk ⋅ deterministic-v2*"
  `)
  expect(thread.name).toBe('Worker task')
  const workerRoles = await roleTexts(bot.store.getState().roots[thread.id]!)
  expect(workerRoles).toHaveLength(1)
  expect(workerRoles[0]).toContain(`## worker of a coordinator`)
  expect(workerRoles[0]).toContain(`kimaki session read ${channelId}`)
  // The coordinator knows the thread it started even when the output of its `kimaki send` is lost (interrupt).
  const coordinatorMessages = await (await server.client()).message.list({ sessionID: bot.store.getState().roots[channelId]!, order: 'desc', limit: 30 })
  const started = coordinatorMessages.data.flatMap((message) => (message.type === 'synthetic' && message.text.startsWith('<session-started') ? [message.text] : []))
  expect(started.map((text) => text.replaceAll(thread.id, 'worker-thread').replace(/ses_\w+/g, 'ses_worker')).join('\n\n')).toMatchInlineSnapshot(`
    "<session-started sessionID="ses_worker" threadID="worker-thread" title="Worker task" prompt="yours">
    Your \`kimaki send\` started this thread, also when the command was interrupted or printed nothing. Never start it a second time: send new input to it as a follow-up (kimaki send --thread worker-thread).
    </session-started>"
  `)
})

test('a fork of a worker sent with --parent-session wakes the coordinator when done', async () => {
  const { discord, channelId } = twin
  const root = bot.store.getState().roots[channelId]!
  const worker = (await discord.channel(channelId).getThreads()).find((candidate) => candidate.name === 'Worker task')
  if (!worker) throw new Error('no Worker task thread')
  const footers = (await discord.channel(channelId).getMessages()).filter(isFooter).length
  // What the coordinator runs: kimaki send --thread <worker> --prompt '... fork' --parent-session <coordinator>
  const forked = await send(bot, { threadId: worker.id, prompt: 'fork-marker related job. fork', parentSessionId: root, senderSessionId: root })
  if (forked instanceof Error) throw forked
  await waitForFooter({ discord, threadId: forked.threadId })
  await waitForFooter({ discord, threadId: channelId, count: footers + 1 })

  const text = await discord.channel(channelId).text()
  expect(text.slice(text.lastIndexOf('The worker finished the job.'))).toMatchInlineSnapshot(`
    "The worker finished the job.
    -# *main ⋅ Ns ⋅ Nk ⋅ deterministic-v2*
    The fork finished the job.
    -# *main ⋅ Ns ⋅ Nk ⋅ deterministic-v2*"
  `)
  const fork = await (await server.client()).session.get({ sessionID: forked.sessionId! })
  expect(Reflect.get(Object(fork.metadata?.['kimaki']), 'parentSessionId')).toBe(root)
  expect((await roleTexts(fork.id)).at(-1)).toContain('## worker of a coordinator')
})

test('session read lists the Discord URL of a file a worker uploaded; its note does not', async () => {
  const { discord, channelId } = twin
  const root = bot.store.getState().roots[channelId]!
  fs.writeFileSync(path.join(server.projectDirectory, 'shot.png'), 'png')
  const footers = (await discord.channel(channelId).getMessages()).filter(isFooter).length
  const started = await send(bot, { channelId, name: 'Screenshot task', prompt: 'upload-marker take a screenshot', parentSessionId: root, senderSessionId: root })
  if (started instanceof Error) throw started
  await waitForFooter({ discord, threadId: started.threadId })
  await waitForFooter({ discord, threadId: channelId, count: footers + 1 })

  const text = await discord.channel(channelId).text()
  expect(text.slice(text.lastIndexOf('-# *main', text.lastIndexOf('-# *main') - 1))).toMatchInlineSnapshot(`
    "-# *main ⋅ Ns ⋅ Nk ⋅ deterministic-v2*
    Here is the screenshot.
    -# *main ⋅ Ns ⋅ Nk ⋅ deterministic-v2*"
  `)
  const client = await server.client()
  const messages = await client.message.list({ sessionID: root, order: 'desc', limit: 10 })
  const note = messages.data.find((message) => message.type === 'synthetic' && message.text.includes('Screenshot task'))
  expect(note?.type === 'synthetic' && usageless(note.text.replaceAll(started.sessionId!, 'ses_worker').replaceAll(started.threadId, 'worker-thread'))).toMatchInlineSnapshot(`
    "<session-finished sessionID="ses_worker" threadID="worker-thread" state="completed" title="Screenshot task" context="N tokens" duration="Ns" ended="T" prompt="yours" wake="true">
    Took the screenshot.
    More: kimaki session read ses_worker
    The user sees nothing else about this. When it is work they asked for, a failure or a decision they must make, tell them the outcome in a few plain sentences, with the thread link <#worker-thread> once. Otherwise reply exactly \`[//]: # (idle)\`.
    </session-finished>"
  `)
  const read = await readSessionMarkdown({ client, sessionId: started.sessionId! })
  expect(read instanceof Error ? read : read.slice(read.indexOf('Took the screenshot.'), read.indexOf('Only prompts'))).toMatchInlineSnapshot(`
    "Took the screenshot.

    Media uploaded to Discord:
    - data:application/octet-stream;base64,cG5n

    "
  `)
  // --full and transcripts hide tool outputs but keep the uploaded media on the tool line.
  const full = await readSessionMarkdown({ client, sessionId: started.sessionId!, full: true, thinking: true })
  expect(full instanceof Error ? full : full.slice(full.indexOf('tool shell'), full.indexOf('finish: tool-calls')).trim()).toMatchInlineSnapshot(`
    "tool shell [completed] {"command":"kimaki upload-to-discord shot.png","description":"Upload the screenshot","hasSideEffect":true}
    Media uploaded to Discord:
    - data:application/octet-stream;base64,cG5n"
  `)
})

test('a worker the user follows (--user): its answer comes with <shown-to-user> in a silent note and the --wait output, and the coordinator posts nothing', async () => {
  const { discord, channelId } = twin
  const root = bot.store.getState().roots[channelId]!
  const client = await server.client()
  const footers = () => discord.channel(channelId).getMessages().then((messages) => messages.filter(isFooter).length)
  const before = await footers()
  const isNoteOf = (threadId: string) => (text: string) => text.startsWith('<session-finished') && text.includes(threadId)
  // The <session-finished> note of a thread, pending in the inbox: it starts no coordinator run.
  const silentNote = async (threadId: string) => {
    const note = await waitFor({ label: `silent note of ${threadId}`, check: async () => (await coordinatorNotes(root)).pending.find(isNoteOf(threadId)) ?? null })
    for (let i = 0; i < 10; i++) {
      await new Promise((resolve) => setTimeout(resolve, 20))
      expect((await client.session.active())[root]).toBeUndefined()
      expect((await coordinatorNotes(root)).pending.some(isNoteOf(threadId))).toBe(true)
    }
    return usageless(note.replaceAll(threadId, 'worker-thread').replace(/ses_\w+/g, 'ses_worker'))
  }

  // What the coordinator runs: kimaki send --channel ... --user <id> --parent-session ...
  const started = await send(bot, { channelId, name: 'Followed task', prompt: 'followed-job-marker review it', user: [TEST_USER_ID], parentSessionId: root, senderSessionId: root })
  if (started instanceof Error) throw started
  await waitForFooter({ discord, threadId: started.threadId })
  expect(await discord.thread(started.threadId).text()).toMatchInlineSnapshot(`
    "--- from: assistant (TestBot)
    -# » **CLI:** followed-job-marker review it
    -# *using deterministic-provider/deterministic-v2 ⋅ build*
    Followed job done.
    -# *main ⋅ Ns ⋅ Nk ⋅ deterministic-v2*"
  `)
  expect(await silentNote(started.threadId)).toMatchInlineSnapshot(`
    "<session-finished sessionID="ses_worker" threadID="worker-thread" state="completed" title="Followed task" context="N tokens" duration="Ns" ended="T" prompt="yours" wake="false">
    Followed job done.
    More: kimaki session read ses_worker
    <shown-to-user threadID="worker-thread">
    The user follows this thread in Discord and already read this answer there. Do not repeat or summarize it in your reply. Link the thread <#worker-thread> instead, and only when you have something new to add.
    </shown-to-user>
    This note did not wake you. Check it against the goal when it matters for what you do next.
    </session-finished>"
  `)

  // Screenshot task started without --user; a follow-up that adds the user makes it followed too.
  const screenshot = (await discord.channel(channelId).getThreads()).find((candidate) => candidate.name === 'Screenshot task')
  if (!screenshot) throw new Error('no Screenshot task thread')
  const followUp = await send(bot, { threadId: screenshot.id, prompt: 'followed-job-marker check it again', user: [TEST_USER_ID], senderSessionId: root })
  if (followUp instanceof Error) throw followUp
  expect(await silentNote(screenshot.id)).toContain(`<shown-to-user threadID="worker-thread">`)
  // No wake: nothing new in the channel.
  expect(await footers()).toBe(before)

  // A followed worker answered within `kimaki send --wait`: no note, the command output says the user saw it.
  await discord.channel(channelId).user(TEST_USER_ID).sendMessage({ content: 'Quick check followed-wait-marker' })
  const waited = await waitFor({
    label: 'wait output to the model',
    check: async () => server.model.requests.find((request) => request.raw.includes('Run a followed worker and wait') && request.raw.includes('finished its run')) ?? null,
  })
  const output = waited.raw.slice(waited.raw.lastIndexOf('finished its run'))
  expect(output).toContain('Followed job done.')
  expect(output).toContain('<shown-to-user threadID=')
  await waitFor({ label: 'coordinator idle', check: async () => (root in (await client.session.active()) ? null : true) })
  expect(await footers()).toBe(before)
  // The next prompt took both silent notes into the coordinator's history.
  const notes = await coordinatorNotes(root)
  expect(notes.pending).toEqual([])
  expect(notes.history.filter(isNoteOf(started.threadId))).toHaveLength(1)
  expect(notes.history.filter(isNoteOf(screenshot.id)).at(-1)).toContain('<shown-to-user')
})

test('a run the user prompts in a worker thread: a silent prompt note, then a silent short note; a follow-up the coordinator sends wakes it with the answer', async () => {
  const { discord, channelId } = twin
  const root = bot.store.getState().roots[channelId]!
  const client = await server.client()
  const worker = (await discord.channel(channelId).getThreads()).find((candidate) => candidate.name === 'Worker task')
  if (!worker) throw new Error('no Worker task thread')
  const footers = () => discord.channel(channelId).getMessages().then((messages) => messages.filter(isFooter).length)
  const before = await footers()
  const workerFooters = (await discord.thread(worker.id).getMessages()).filter(isFooter).length
  await discord.thread(worker.id).user(TEST_USER_ID).sendMessage({ content: 'Also check the logs user-steer-marker' })
  await waitForFooter({ discord, threadId: worker.id, count: workerFooters + 1 })
  const notes = await waitFor({
    label: 'notes of the steered run',
    check: async () => {
      const { history, pending } = await coordinatorNotes(root)
      // The note of the steered run is silent: it waits in the inbox.
      if (!pending.some((text) => text.startsWith('<session-finished') && text.includes(worker.id))) return null
      return [...history, ...pending].filter((text) => text.includes(worker.id))
    },
  })
  expect(notes.map((text) => usageless(text.replaceAll(worker.id, 'worker-thread').replace(/ses_\w+/g, 'ses_worker'))).join('\n\n')).toMatchInlineSnapshot(`
    "<session-started sessionID="ses_worker" threadID="worker-thread" title="Worker task" prompt="yours">
    Your \`kimaki send\` started this thread, also when the command was interrupted or printed nothing. Never start it a second time: send new input to it as a follow-up (kimaki send --thread worker-thread).
    </session-started>

    <session-finished sessionID="ses_worker" threadID="worker-thread" state="completed" title="Worker task" context="N tokens" duration="Ns" ended="T" prompt="yours" wake="true">
    Job done in the worker.
    More: kimaki session read ses_worker
    The user sees nothing else about this. When it is work they asked for, a failure or a decision they must make, tell them the outcome in a few plain sentences, with the thread link <#worker-thread> once. Otherwise reply exactly \`[//]: # (idle)\`.
    </session-finished>

    <thread-prompt sessionID="ses_worker" threadID="worker-thread" title="Worker task" username="tommy" kind="steer">
    The user sent it in Discord, not you. The worker of that thread handles it.
    Also check the logs user-steer-marker
    </thread-prompt>

    <session-finished sessionID="ses_worker" threadID="worker-thread" state="completed" title="Worker task" context="N tokens" duration="Ns" ended="T" prompt="other" wake="false">
    More: kimaki session read ses_worker
    You did not prompt this run and it did not wake you: the user saw its answer in the thread. Read the session only when it changes what you do next, for example a step you planned after it.
    </session-finished>"
  `)
  // Not woken: no coordinator run, no new footer in the channel.
  for (let i = 0; i < 10; i++) {
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect((await client.session.active())[root]).toBeUndefined()
    expect(await footers()).toBe(before)
  }

  // What the coordinator runs: kimaki send --thread <worker> --prompt '...', from its own shell.
  const followed = await send(bot, { threadId: worker.id, prompt: 'Now the follow-up-marker', senderSessionId: root })
  if (followed instanceof Error) throw followed
  await waitForFooter({ discord, threadId: channelId, count: before + 1 })
  const text = await discord.channel(channelId).text()
  expect(text.slice(text.lastIndexOf('-# *main', text.lastIndexOf('-# *main') - 1))).toMatchInlineSnapshot(`
    "-# *main ⋅ Ns ⋅ Nk ⋅ deterministic-v2*
    --- from: user (tommy)
    Quick check followed-wait-marker
    --- from: assistant (TestBot)
    -# ┣ shell _Run a followed worker and wait_
    The follow-up finished.
    -# *main ⋅ Ns ⋅ Nk ⋅ deterministic-v2*"
  `)
})

test('a worker run that fails wakes the coordinator, even when the user prompted it', async () => {
  const { discord, channelId } = twin
  const root = bot.store.getState().roots[channelId]!
  const worker = (await discord.channel(channelId).getThreads()).find((candidate) => candidate.name === 'Worker task')
  if (!worker) throw new Error('no Worker task thread')
  const before = (await discord.channel(channelId).getMessages()).filter(isFooter).length
  await discord.thread(worker.id).user(TEST_USER_ID).sendMessage({ content: 'Break it fail-marker' })
  await waitForFooter({ discord, threadId: channelId, count: before + 1 })
  const text = await discord.channel(channelId).text()
  expect(text.slice(text.lastIndexOf('-# *main', text.lastIndexOf('-# *main') - 1))).toMatchInlineSnapshot(`
    "-# *main ⋅ Ns ⋅ Nk ⋅ deterministic-v2*
    The worker failed, continuing it.
    -# *main ⋅ Ns ⋅ Nk ⋅ deterministic-v2*"
  `)
  const client = await server.client()
  const messages = await client.message.list({ sessionID: root, order: 'desc', limit: 20 })
  const note = messages.data.find((message) => message.type === 'synthetic' && message.text.includes('state="error"'))
  expect(note?.type === 'synthetic' && usageless(note.text.replaceAll(worker.id, 'worker-thread').replace(/ses_\w+/g, 'ses_worker'))).toMatchInlineSnapshot(`
    "<session-finished sessionID="ses_worker" threadID="worker-thread" state="error" title="Worker task" context="N tokens" duration="Ns" ended="T" prompt="other" wake="true">
    Request blocked by content filtering policy fail-error
    More: kimaki session read ses_worker
    This run stopped with an error before it finished. Read the session, then continue the work if it should go on: a follow-up to the thread when the error was temporary, or a new worker. Tell the user in a few plain sentences, with the thread link <#worker-thread> once, only when they must act or the work cannot go on. Otherwise reply exactly \`[//]: # (idle)\`.
    </session-finished>"
  `)
})

test('a worker started with --wait answers through the wait, with no note', async () => {
  const { discord, channelId } = twin
  const footers = (await discord.channel(channelId).getMessages()).filter(isFooter)
  const threads = (await discord.channel(channelId).getThreads()).length
  await discord.channel(channelId).user(TEST_USER_ID).sendMessage({ content: 'Fix it waitjob-marker' })
  await waitForFooter({ discord, threadId: channelId, count: footers.length + 1 })
  const thread = (await discord.channel(channelId).getThreads()).find((candidate) => candidate.name === 'Waited task')
  if (!thread) throw new Error('no Waited task thread')
  await waitForFooter({ discord, threadId: thread.id })
  const root = bot.store.getState().roots[channelId]!
  const client = await server.client()
  // No note arrives: not in the inbox, no wake, no "finished" line.
  for (let i = 0; i < 10; i++) {
    await new Promise((resolve) => setTimeout(resolve, 20))
    const inbox = await client.session.inbox.list({ sessionID: root })
    expect(inbox.filter((item) => item.type === 'synthetic' && item.payload.text.startsWith('<session-finished') && item.payload.text.includes('Waited task'))).toHaveLength(0)
  }

  const text = (await discord.channel(channelId).text()).replaceAll(thread.id, 'worker-thread')
  // The answer of the busy prompt, then the queued one starts: its IDLE answer posts nothing.
  expect(text.slice(text.lastIndexOf('[reply to tommy: Take a while'))).toMatchInlineSnapshot(`"*"`)
  expect(await discord.channel(channelId).getThreads()).toHaveLength(threads + 1)
  const messages = await client.message.list({ sessionID: root, order: 'desc', limit: 20 })
  expect(messages.data.some((message) => message.type === 'synthetic' && message.text.startsWith('<session-finished') && message.text.includes('Waited task'))).toBe(false)
})

test('a worker that outlives a bounded --wait wakes the coordinator with a note', async () => {
  const { discord, channelId } = twin
  const footers = (await discord.channel(channelId).getMessages()).filter(isFooter)
  await discord.channel(channelId).user(TEST_USER_ID).sendMessage({ content: 'Do it boundedwait-marker' })
  await waitForFooter({ discord, threadId: channelId, count: footers.length + 1 })
  const text = await discord.channel(channelId).text()
  expect(text.slice(text.lastIndexOf('Do it boundedwait-marker'))).toMatchInlineSnapshot(`
    "Do it boundedwait-marker
    --- from: assistant (TestBot)
    -# ┣ shell _Start the worker, wait briefly_
    The bounded job finished.
    -# *main ⋅ Ns ⋅ Nk ⋅ deterministic-v2*"
  `)
  expect(server.model.requests.some((request) => request.raw.includes('is still running after 0.1s'))).toBe(true)
})

test('a user message interrupts a running kimaki send: the coordinator still knows the thread it started', async () => {
  const { discord, channelId } = twin
  const footers = (await discord.channel(channelId).getMessages()).filter(isFooter).length
  await discord.channel(channelId).user(TEST_USER_ID).sendMessage({ content: 'Start it interrupted-send-marker' })
  const thread = await waitFor({
    label: 'interrupted worker thread',
    check: async () => (await discord.channel(channelId).getThreads()).find((candidate) => candidate.name === 'Interrupted task') ?? null,
  })
  // The thread shows in Discord before the bot prompts it and sends the note: wait for the note, not only the thread.
  const root = bot.store.getState().roots[channelId]!
  await waitFor({
    label: 'session-started note of the interrupted worker',
    check: async () => {
      const { history, pending } = await coordinatorNotes(root)
      return [...history, ...pending].some((text) => text.startsWith('<session-started') && text.includes(thread.id)) || null
    },
  })
  // The worker still runs and the shell call still waits for it: this message interrupts the call, its output is lost.
  await discord.channel(channelId).user(TEST_USER_ID).sendMessage({ content: 'One more thing hello-marker late-marker' })
  // The late answer, then the worker ends and wakes the coordinator.
  await waitForFooter({ discord, threadId: channelId, count: footers + 2 })

  const text = await discord.channel(channelId).text()
  expect(text.slice(text.lastIndexOf('Start it interrupted-send-marker'))).toMatchInlineSnapshot(`
    "Start it interrupted-send-marker
    --- from: assistant (TestBot)
    -# ┣ shell _Start the worker and wait_
    --- from: user (tommy)
    One more thing hello-marker late-marker
    --- from: assistant (TestBot)
    Hello from the coordinator.
    -# *main ⋅ Ns ⋅ Nk ⋅ deterministic-v2*
    The slow job finished.
    -# *main ⋅ Ns ⋅ Nk ⋅ deterministic-v2*"
  `)
  const request = server.model.requests.findLast((item) => item.latestUserText.includes('late-marker'))
  // Native interrupted shell errors also keep partial stdout. Count the complete start note, not every ID in the request.
  expect(request?.raw).toContain('title=\\"Interrupted task\\" prompt=\\"yours\\">')
  const notes = await coordinatorNotes(root)
  const starts = [...notes.history, ...notes.pending].filter((text) => text.startsWith('<session-started') && text.includes(thread.id))
  expect(starts).toHaveLength(1)
  expect(starts[0]!.split(thread.id)).toHaveLength(3)
  expect(request?.raw.split(JSON.stringify(starts[0]).slice(1, -1))).toHaveLength(2)
})

test('another thread of the channel adds a silent short note; the coordinator reads it at the next prompt', async () => {
  const { discord, channelId } = twin
  const footers = (await discord.channel(channelId).getMessages()).filter(isFooter)
  const started = await send(bot, { channelId, prompt: 'side-marker check something' })
  if (started instanceof Error) throw started
  await waitForFooter({ discord, threadId: started.threadId })
  const client = await server.client()
  const root = bot.store.getState().roots[channelId]!
  await waitFor({
    label: 'silent note of the side thread in the coordinator inbox',
    check: async () => (await coordinatorNotes(root)).pending.some((text) => text.includes(started.threadId) && text.includes('prompt="other" wake="false"')) || null,
  })
  // The note has the context size against the model's limit and the local end time.
  const note = (await coordinatorNotes(root)).pending.find((text) => text.startsWith('<session-finished') && text.includes(started.threadId)) ?? ''
  expect(note).toMatch(/ context="\d+k? \/ [\d.]+[kM]? tokens" duration="[^"]+" ended="\d{4}-\d\d-\d\dT\d\d:\d\d[+-]\d\d:\d\d" /)
  // A follow-up from another project's session: not this coordinator, so it learns the prompt too.
  const threadFooters = (await discord.thread(started.threadId).getMessages()).filter(isFooter).length
  const followUp = await send(bot, { threadId: started.threadId, prompt: 'side-marker from another project', senderSessionId: 'ses_other_project' })
  if (followUp instanceof Error) throw followUp
  await waitForFooter({ discord, threadId: started.threadId, count: threadFooters + 1 })
  const notes = await waitFor({
    label: 'notes of the side thread',
    check: async () => {
      const found = (await coordinatorNotes(root)).pending.filter((text) => text.includes(started.threadId))
      return found.filter((text) => text.startsWith('<session-finished')).length === 2 ? found : null
    },
  })
  expect(notes.filter((text) => !text.startsWith('<session-finished')).map((text) => text.replaceAll(started.threadId, 'side-thread').replaceAll(started.sessionId!, 'ses_side')).join('\n\n')).toMatchInlineSnapshot(`
    "<session-started sessionID="ses_side" threadID="side-thread" title="side-marker check something" username="CLI" kind="steer" prompt="other">
    \`kimaki send\` outside a session (a terminal, a routine or a button click) started it, not you. Its worker handles this first prompt.
    side-marker check something
    </session-started>

    <thread-prompt sessionID="ses_side" threadID="side-thread" title="side-marker check something" username="CLI" kind="steer" senderSessionID="ses_other_project">
    Session ses_other_project sent it with \`kimaki send\`, not you. The worker of that thread handles it.
    side-marker from another project
    </thread-prompt>"
  `)
  // Not woken: no coordinator run, no new footer in the channel until the user writes.
  expect((await client.session.active())[root]).toBeUndefined()
  expect((await discord.channel(channelId).getMessages()).filter(isFooter)).toHaveLength(footers.length)
  await discord.channel(channelId).user(TEST_USER_ID).sendMessage({ content: 'What happened? recap-marker' })
  await waitForFooter({ discord, threadId: channelId, count: footers.length + 1 })

  const text = await discord.channel(channelId).text()
  expect(text.slice(text.lastIndexOf('--- from: user'))).toMatchInlineSnapshot(`
    "--- from: user (tommy)
    What happened? recap-marker
    --- from: assistant (TestBot)
    A side thread finished meanwhile.
    -# *main ⋅ Ns ⋅ Nk ⋅ deterministic-v2*"
  `)
})

test('a fork of the coordinator is a worker: no coordinator timers', async () => {
  const { discord, channelId } = twin
  const before = (await discord.channel(channelId).getThreads()).length
  await discord.channel(channelId).user(TEST_USER_ID).sendMessage({ content: 'Why that choice btw-marker. fork' })
  const thread = await waitFor({
    label: 'fork thread',
    check: async () => (await discord.channel(channelId).getThreads()).slice(before).find((candidate) => candidate.name?.startsWith('fork:')) ?? null,
  })
  await waitForFooter({ discord, threadId: thread.id })
  const client = await server.client()
  const fork = await client.session.get({ sessionID: bot.store.getState().roots[thread.id]! })
  expect(Reflect.get(Object(fork.metadata?.['kimaki']), 'coordinator')).toBeUndefined()
  // The fork copied the coordinator role; its own worker role comes after it.
  const roles = await roleTexts(fork.id)
  expect(roles.map((text) => (text.includes('## worker of a coordinator') ? 'worker' : 'coordinator'))).toEqual(['coordinator', 'worker'])
  // The coordinator never saw this prompt: it gets it as a silent start note.
  const started = await waitFor({
    label: 'start note of the fork',
    check: async () => {
      const { history, pending } = await coordinatorNotes(bot.store.getState().roots[channelId]!)
      return [...history, ...pending].find((text) => text.startsWith('<session-started') && text.includes(thread.id)) ?? null
    },
  })
  expect(started).toContain(`kind="fork" forkOf="${channelId}" prompt="other">`)
  expect(started).toContain('Why that choice btw-marker')
})

test('a btw in the coordinator channel answers there as a reply: no thread, never the coordinator', async () => {
  const { discord, channelId } = twin
  const before = (await discord.channel(channelId).getThreads()).length
  const asked = await discord.channel(channelId).user(TEST_USER_ID).sendMessage({ content: 'And the other choice btw-marker. btw' })
  await waitFor({
    label: 'btw answer',
    check: async () => (await discord.channel(channelId).getMessages()).find((message) => message.message_reference?.message_id === asked.id && message.content === 'Side answer.') ?? null,
  })
  expect((await discord.channel(channelId).getThreads()).length).toBe(before)
  const btw = Object.entries(bot.store.getState().btws).find(([, conversation]) => conversation === channelId)?.[0]
  if (!btw) throw new Error('no btw session bound to the channel')
  const fork = await (await server.client()).session.get({ sessionID: btw })
  expect(Reflect.get(Object(fork.metadata?.['kimaki']), 'btw')).toBe(true)
  // Its marker names the channel like the coordinator's, but the plugin makes it a worker.
  const roles = await roleTexts(btw)
  expect(roles.map((text) => (text.includes('## worker of a coordinator') ? 'worker' : 'coordinator'))).toEqual(['coordinator', 'worker'])
})

// The role text an older Kimaki stored: after an update (new plugin code) it is the latest one in the history.
const staleRole = (marker = '') => `<system-reminder>\n<kimaki-coordinator>\nold-role-v0 ${marker}\n</kimaki-coordinator>\n</system-reminder>`
// How often the model saw the current role text after the stale one.
const rolesAfterStale = (raw: string) => raw.slice(raw.lastIndexOf('old-role-v0')).split('## coordinator: you coordinate this channel').length - 1

test('a changed role text reaches an existing coordinator: every request of a <session-finished> wake has it, the next prompt stores it once', async () => {
  const { discord, channelId } = twin
  const root = bot.store.getState().roots[channelId]!
  const client = await server.client()
  const current = (await roleTexts(root)).at(-1)!
  const footers = (await discord.channel(channelId).getMessages()).filter(isFooter).length
  // resume: false, so it waits in the inbox and reaches the history together with the wake note.
  await client.session.synthetic({ sessionID: root, text: staleRole(), resume: false })
  const started = await send(bot, { channelId, name: 'Role task', prompt: 'role-job-marker do it', parentSessionId: root, senderSessionId: root })
  if (started instanceof Error) throw started
  await waitForFooter({ discord, threadId: started.threadId })
  await waitForFooter({ discord, threadId: channelId, count: footers + 1 })
  const requests = server.model.requests.length
  await discord.channel(channelId).user(TEST_USER_ID).sendMessage({ content: 'After the update hello-marker' })
  await waitForFooter({ discord, threadId: channelId, count: footers + 2 })

  const text = await discord.channel(channelId).text()
  expect(text.slice(text.lastIndexOf('Role wake done.'))).toMatchInlineSnapshot(`
    "Role wake done.
    -# *main ⋅ Ns ⋅ Nk ⋅ deterministic-v2*
    --- from: user (tommy)
    After the update hello-marker
    --- from: assistant (TestBot)
    Hello from the coordinator.
    -# *main ⋅ Ns ⋅ Nk ⋅ deterministic-v2*"
  `)
  // Both steps of the wake run: the current role text once, at the same place, so the second step reads the first from the cache.
  const wake = server.model.requests.filter((item) => item.latestUserText.startsWith('<session-finished') && item.latestUserText.includes('role-job-answer'))
  expect(wake.map((item) => rolesAfterStale(item.raw))).toEqual([1, 1])
  expect(wake[1]!.raw.startsWith(wake[0]!.raw.slice(0, -1))).toBe(true)
  // A wake stores nothing: the next prompt does, once.
  const prompted = server.model.requests.slice(requests).find((item) => item.latestUserText.includes('After the update'))
  expect(rolesAfterStale(prompted!.raw)).toBe(1)
  const roles = await roleTexts(root)
  expect(roles.at(-1)).toBe(current)
  expect(roles.at(-2)).toContain('old-role-v0')
})

test('a queued prompt after a role change carries the role text in its own turn, with no turn for the role text alone', async () => {
  const { discord, channelId } = twin
  const root = bot.store.getState().roots[channelId]!
  const client = await server.client()
  const current = (await roleTexts(root)).at(-1)!
  const footers = (await discord.channel(channelId).getMessages()).filter(isFooter).length
  // A stale role text as the latest one in the history: it wakes the session.
  await client.session.synthetic({ sessionID: root, text: staleRole('stale-wake-marker') })
  await waitForFooter({ discord, threadId: channelId, count: footers + 1 })
  const requests = server.model.requests.length
  await discord.channel(channelId).user(TEST_USER_ID).sendMessage({ content: 'Queued queued-role-marker. queue' })
  await waitForFooter({ discord, threadId: channelId, count: footers + 2 })

  const text = await discord.channel(channelId).text()
  expect(text.slice(text.lastIndexOf('Woke on the stale role text.'))).toMatchInlineSnapshot(`
    "Woke on the stale role text.
    -# *main ⋅ Ns ⋅ Nk ⋅ deterministic-v2*
    --- from: user (tommy)
    Queued queued-role-marker. queue
    --- from: assistant (TestBot)
    Queued answer.
    -# *main ⋅ Ns ⋅ Nk ⋅ deterministic-v2*"
  `)
  const queued = server.model.requests.slice(requests)
  expect(queued.map((item) => item.latestUserText.split('\n')[0])).toEqual(['Queued queued-role-marker'])
  expect(rolesAfterStale(queued[0]!.raw)).toBe(1)
  expect((await roleTexts(root)).at(-1)).toContain('old-role-v0')
  // The next steered prompt stores it.
  await discord.channel(channelId).user(TEST_USER_ID).sendMessage({ content: 'Steered hello-marker' })
  await waitForFooter({ discord, threadId: channelId, count: footers + 3 })
  expect((await roleTexts(root)).at(-1)).toBe(current)
})

test('the coordinator shows typing while a worker runs in the background', async () => {
  const { discord, channelId } = twin
  const root = bot.store.getState().roots[channelId]!
  const footers = (await discord.channel(channelId).getMessages()).filter(isFooter).length
  discord.channel(channelId).clearTypingEvents()
  const started = await send(bot, { channelId, name: 'Slow task', prompt: 'slow-job-marker take your time', parentSessionId: root, senderSessionId: root })
  if (started instanceof Error) throw started
  await discord.channel(channelId).waitForTypingEvent()
  // Read when typing starts: it must come from the running worker, not from the wake after it.
  const workerAtTyping = await discord.thread(started.threadId).text()
  await waitForFooter({ discord, threadId: started.threadId })
  await waitForFooter({ discord, threadId: channelId, count: footers + 1 })

  const text = await discord.channel(channelId).text()
  expect(text.slice(text.lastIndexOf('-# *main', text.lastIndexOf('-# *main') - 1))).toMatchInlineSnapshot(`
    "-# *main ⋅ Ns ⋅ Nk ⋅ deterministic-v2*
    The slow job finished.
    -# *main ⋅ Ns ⋅ Nk ⋅ deterministic-v2*"
  `)
  expect(workerAtTyping).not.toContain('-# *main')
})

test('KIMAKI.md reaches every Kimaki session, KIMAKI_COORDINATOR.md only the coordinator; edits reach running sessions', async () => {
  const { discord, channelId } = twin
  const root = bot.store.getState().roots[channelId]!
  const userFile = path.join(dataDir, 'KIMAKI.md')
  const coordinatorFile = path.join(dataDir, 'KIMAKI_COORDINATOR.md')
  const say = async (content: string) => {
    const footers = (await discord.channel(channelId).getMessages()).filter(isFooter).length
    await discord.channel(channelId).user(TEST_USER_ID).sendMessage({ content })
    await waitForFooter({ discord, threadId: channelId, count: footers + 1 })
    return server.model.requests.findLast((item) => item.latestUserText.includes(content))?.raw ?? ''
  }
  fs.writeFileSync(userFile, 'Answer like a pirate. user-file-v1\n')
  fs.writeFileSync(coordinatorFile, 'Plan before you delegate. coordinator-file\n')
  try {
    const first = await say('Custom one hello-marker')
    const thread = await send(bot, { channelId, prompt: 'side-marker custom-thread-marker' })
    if (thread instanceof Error) throw thread
    await waitForFooter({ discord, threadId: thread.threadId })
    // The thread's end adds a silent note: let it arrive before the edits.
    await waitFor({
      label: 'silent note of the side thread',
      check: async () => (await coordinatorNotes(root)).pending.some((text) => text.includes(thread.threadId)) || null,
    })
    fs.writeFileSync(userFile, 'Answer like a pirate. user-file-v2\n')
    fs.rmSync(coordinatorFile)
    const edited = await say('Custom two hello-marker')
    fs.rmSync(userFile)
    await say('Custom three hello-marker')

    const text = await discord.channel(channelId).text()
    expect(text.slice(text.lastIndexOf('--- from: user (tommy)\nCustom one'))).toMatchInlineSnapshot(`
      "--- from: user (tommy)
      Custom one hello-marker
      --- from: assistant (TestBot)
      Hello from the coordinator.
      -# *main ⋅ Ns ⋅ Nk ⋅ deterministic-v2*
      --- from: user (tommy)
      Custom two hello-marker
      --- from: assistant (TestBot)
      Hello from the coordinator.
      -# *main ⋅ Ns ⋅ Nk ⋅ deterministic-v2*
      --- from: user (tommy)
      Custom three hello-marker
      --- from: assistant (TestBot)
      Hello from the coordinator.
      -# *main ⋅ Ns ⋅ Nk ⋅ deterministic-v2*"
    `)
    // Once per request, also when the plugin checks the request.
    expect(first.split('user-file-v1').length).toBe(2)
    expect(first).toContain('coordinator-file')
    // The thread's own request, not the coordinator's wake that names the thread title.
    const threadRequest = server.model.requests.findLast((item) => item.latestUserText.includes('custom-thread-marker') && !item.latestUserText.includes('<session-finished'))?.raw ?? ''
    expect(threadRequest).toContain('user-file-v1')
    expect(threadRequest).not.toContain('coordinator-file')
    expect(edited.slice(edited.lastIndexOf('<kimaki-user-instructions>'))).toContain('user-file-v2')
    expect(edited.slice(edited.lastIndexOf('<kimaki-user-instructions>'))).not.toContain('coordinator-file')
    const stored = (await roleTexts(root, 'kimaki-user-instructions')).map((reminder) => reminder.replaceAll(dataDir, '<dataDir>'))
    expect(stored).toMatchInlineSnapshot(`
      [
        "<system-reminder>
      <kimaki-user-instructions>
      The user's own instructions for Kimaki sessions, from these files. They replace any earlier user instructions. When they conflict with Kimaki's default instructions, follow these.

      <file path="<dataDir>/KIMAKI.md">
      Answer like a pirate. user-file-v1
      </file>

      <file path="<dataDir>/KIMAKI_COORDINATOR.md">
      Plan before you delegate. coordinator-file
      </file>
      </kimaki-user-instructions>
      </system-reminder>",
        "<system-reminder>
      <kimaki-user-instructions>
      The user's own instructions for Kimaki sessions, from these files. They replace any earlier user instructions. When they conflict with Kimaki's default instructions, follow these.

      <file path="<dataDir>/KIMAKI.md">
      Answer like a pirate. user-file-v2
      </file>
      </kimaki-user-instructions>
      </system-reminder>",
        "<system-reminder>
      <kimaki-user-instructions>
      The user removed their Kimaki instruction files: earlier user instructions no longer apply.
      </kimaki-user-instructions>
      </system-reminder>",
      ]
    `)
  } finally {
    fs.rmSync(userFile, { force: true })
    fs.rmSync(coordinatorFile, { force: true })
  }
})

test('/toggle-coordinator turns coordinator mode off and on per channel; the choice survives a restart', async () => {
  const { discord, channelId } = twin
  const root = bot.store.getState().roots[channelId]
  const toggle = async () => {
    const { id: interactionId } = await discord.channel(channelId).user(TEST_USER_ID).runSlashCommand({ name: 'toggle-coordinator' })
    await discord.channel(channelId).waitForInteractionAck({ interactionId, timeout: 4_000 })
  }
  await toggle()
  const threads = new Set((await discord.channel(channelId).getThreads()).map((thread) => thread.id))
  await discord.channel(channelId).user(TEST_USER_ID).sendMessage({ content: 'Mode off hello-marker' })
  const thread = await discord.channel(channelId).waitForThread({ timeout: 8_000, predicate: (found) => !threads.has(found.id) })
  await waitForFooter({ discord, threadId: thread.id })
  expect(bot.store.getState().roots[channelId]).toBe(root)

  await toggle()
  // Started with coordinator mode off by default: the channel keeps its choice and its coordinator.
  await bot.stop()
  bot = await startTestBot({ dataDir, twin, server })
  const footers = (await discord.channel(channelId).getMessages()).filter(isFooter).length
  await discord.channel(channelId).user(TEST_USER_ID).sendMessage({ content: 'Mode on hello-marker' })
  await waitForFooter({ discord, threadId: channelId, count: footers + 1 })
  expect(bot.store.getState().roots[channelId]).toBe(root)

  const text = await discord.channel(channelId).text()
  expect(text.slice(text.lastIndexOf('Coordinator mode **off**'))).toMatchInlineSnapshot(`
    "Coordinator mode **off** for this channel. Each channel message starts a new thread.
    --- from: user (tommy)
    Mode off hello-marker
    --- from: assistant (TestBot)
    Coordinator mode **on** for this channel. Channel messages go to one long coordinator session that starts threads for the work. It continues the coordinator session this channel had before; /reset-coordinator starts a fresh one.
    --- from: user (tommy)
    Mode on hello-marker
    --- from: assistant (TestBot)
    Hello from the coordinator.
    -# *main ⋅ Ns ⋅ Nk ⋅ deterministic-v2*"
  `)
})

test('the coordinator survives a bot restart; /reset-coordinator starts a fresh one', async () => {
  const { discord, channelId } = twin
  const root = bot.store.getState().roots[channelId]
  await bot.stop()
  bot = await startTestBot({ dataDir, twin, server, coordinator: true })
  expect(bot.store.getState().roots[channelId]).toBe(root)

  const { id: interactionId } = await discord.channel(channelId).user(TEST_USER_ID).runSlashCommand({ name: 'reset-coordinator' })
  await discord.channel(channelId).waitForInteractionAck({ interactionId, timeout: 4_000 })
  expect(bot.store.getState().roots[channelId]).toBeUndefined()
  const footers = (await discord.channel(channelId).getMessages()).filter(isFooter).length
  await discord.channel(channelId).user(TEST_USER_ID).sendMessage({ content: 'Fresh start hello-marker' })
  await waitForFooter({ discord, threadId: channelId, count: footers + 1 })

  const fresh = bot.store.getState().roots[channelId]
  expect(fresh && fresh !== root).toBe(true)
  const text = await discord.channel(channelId).text()
  expect(text.slice(text.lastIndexOf('--- from: user'))).toMatchInlineSnapshot(`
    "--- from: user (tommy)
    Fresh start hello-marker
    --- from: assistant (TestBot)
    -# *using deterministic-provider/deterministic-v2 ⋅ build*
    -# Coordinator mode is on: this channel is one session that starts and manages project threads for you. Use /new-session for a thread without it. Turn it off with /toggle-coordinator or start kimaki with \`--coordinator false\`.
    Hello from the coordinator.
    -# *main ⋅ Ns ⋅ Nk ⋅ deterministic-v2*"
  `)
})

test('--disable-prompt critique-diffs removes critique from the coordinator and worker roles, also in existing sessions', async () => {
  const { discord, channelId } = twin
  const root = bot.store.getState().roots[channelId]!
  const worker = (await discord.channel(channelId).getThreads()).find((candidate) => candidate.name === 'Worker task')
  if (!worker) throw new Error('no Worker task thread')
  const workerSession = bot.store.getState().roots[worker.id]!
  const latestRoles = async () => [(await roleTexts(root)).at(-1)!, (await roleTexts(workerSession)).at(-1)!]
  // A prompt in both sessions stores the role text the plugin expects now.
  const promptBoth = async (marker: string) => {
    const channelFooters = (await discord.channel(channelId).getMessages()).filter(isFooter).length
    await discord.channel(channelId).user(TEST_USER_ID).sendMessage({ content: `Critique ${marker} hello-marker` })
    await waitForFooter({ discord, threadId: channelId, count: channelFooters + 1 })
    const threadFooters = (await discord.thread(worker.id).getMessages()).filter(isFooter).length
    await discord.thread(worker.id).user(TEST_USER_ID).sendMessage({ content: `Critique ${marker} follow-up-marker` })
    await waitForFooter({ discord, threadId: worker.id, count: threadFooters + 1 })
  }
  const restart = async (disabledPrompt: PromptSection[]) => {
    await bot.stop()
    bot = await startTestBot({ dataDir, twin, server, coordinator: true, disabledPrompt })
  }
  await promptBoth('enabled')
  const enabled = await latestRoles()
  expect(enabled.map((text) => text.includes('critique'))).toEqual([true, true])

  await restart(['critique-diffs'])
  await promptBoth('disabled')
  const disabled = await latestRoles()
  expect(disabled.map((text) => /critique/i.test(text))).toEqual([false, false])
  expect(disabled[1]!.split('\n').at(-3)).toMatchInlineSnapshot(`"In your final message, list the files you changed, and the commit hashes when you commit."`)

  await restart([])
  await promptBoth('enabled-again')
  expect(await latestRoles()).toEqual(enabled)
})
