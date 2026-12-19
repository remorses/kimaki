// Recorded OpenCode V2 streams (docs/opencode-v2-events) replayed through the
// reducer: what Discord gets for tools, subagents and interrupts (spec 29.3).

import { expect, test } from 'vitest'

import { queuedItems } from './queue.ts'
import { emptyView, isBusy, jobEvent, type ThreadEvent } from './thread-reducer.ts'
import { effectLines, loadFixture, replay } from './test/replay.ts'

test('tools: names from tool.input.started, failed tool lines, read-only tools hidden, one footer', () => {
  const { effects } = replay({ events: loadFixture('tools.events.jsonl') })
  expect(effectLines(effects)).toMatchInlineSnapshot(`
    [
      "-# » **user:** Do these steps with tools, one by one: 1) run \`ls cli/src | head -5\` with bash, 2) write a file tmp-events/hello.txt containing "hello", 3) edit that file to replace hello with "hello world", 4) glob for **/*.txt under tmp-events, 5) read the file. Then reply with one short line.",
      "[typing on]",
      "-# *using openai/gpt-6-luna low ⋅ build*",
      "-# ┣ shell _ls cli/src \\| head -5_",
      "-# ┣ shell",
      "-#  ⨯  shell _Invalid arguments for tool "shell":_",
      "-# ┣ shell",
      "-#  ⨯  shell _Invalid arguments for tool "shell":_",
      "-# ┣ shell _mkdir -p tmp-events && printf 'hello' > tmp-events/hello.txt_",
      "-# ┣ shell _python3 -c "from pathlib import Path; p=Path('tmp-events/hello.txt'); p.write\\_t…_",
      "\\nDone. \`tmp-events/hello.txt\` contains \`hello world\`.",
      "[typing off]",
      "-# *main ⋅ 17s ⋅ 6% ⋅ gpt-6-luna#low*",
    ]
  `)
})

test('tools at text verbosity: text, edits and errors only', () => {
  const { effects } = replay({
    events: loadFixture('tools.events.jsonl'),
    prefs: { verbosity: 'text', models: {} },
  })
  expect(effectLines(effects)).toMatchInlineSnapshot(`
    [
      "-# » **user:** Do these steps with tools, one by one: 1) run \`ls cli/src | head -5\` with bash, 2) write a file tmp-events/hello.txt containing "hello", 3) edit that file to replace hello with "hello world", 4) glob for **/*.txt under tmp-events, 5) read the file. Then reply with one short line.",
      "[typing on]",
      "-# *using openai/gpt-6-luna low ⋅ build*",
      "-#  ⨯  shell _Invalid arguments for tool "shell":_",
      "-#  ⨯  shell _Invalid arguments for tool "shell":_",
      "\\nDone. \`tmp-events/hello.txt\` contains \`hello world\`.",
      "[typing off]",
      "-# *main ⋅ 17s ⋅ gpt-6-luna#low*",
    ]
  `)
})

test('task-subagent: child tool lines labelled with the agent, no child text, footer after the parent', () => {
  const { effects, view } = replay({ events: loadFixture('task-subagent.events.jsonl') })
  expect(effectLines(effects)).toMatchInlineSnapshot(`
    [
      "-# » **user:** Use the subagent tool with agent "general" to find which file defines the Drizzle SQLite schema in cli/src (the subagent should use glob and read). Then read the first 10 lines of that file yourself with the read tool and answer in 2 short sentences.",
      "[typing on]",
      "-# *using openai/gpt-6-luna low ⋅ build*",
      "-# ┣ general **Find SQLite schema file**",
      "\\nThe Drizzle SQLite schema is defined in \`cli/src/schema.ts\`. Its first lines confirm it defines tables for Kimaki’s local SQLite database.",
      "[typing off]",
      "-# *main ⋅ 12s ⋅ 6% ⋅ gpt-6-luna#low*",
    ]
  `)
  expect(view.children).toMatchInlineSnapshot(`
    {
      "ses_f0dfdb26dffe4pYPLk3KuNpf4C": {
        "agent": "general",
        "background": false,
        "description": "Find SQLite schema file",
        "running": false,
      },
    }
  `)
})

test('task-parallel: footer counts a running child after OpenCode detaches its call', () => {
  const { effects, view } = replay({ events: loadFixture('task-parallel.events.jsonl') })
  expect(effectLines(effects)).toMatchInlineSnapshot(`
    [
      "-# » **user:** In a single step, call the subagent tool twice in parallel, both with agent "general": one to count the .ts files in cli/src/commands using a shell command, one to list the top-level folders of the repo with a shell command. Then reply with both results in 2 lines.",
      "[typing on]",
      "-# *using openai/gpt-6-luna low ⋅ build*",
      "-# ┣ general **Count command TypeScript** (background)",
      "-# ┣ general **List repo folders** (background)",
      "-# general finished: Count command TypeScript",
      "\\nBoth tasks are running. I’ll report the two results when they finish.",
      "\\n-# ┣ general **List repo folders**",
      "\\n\`.ts\` files in \`cli/src/commands\`: 49  
    Top-level folders: waiting for the second result.",
      "-# *main ⋅ 10s ⋅ 6% ⋅ gpt-6-luna#low ⋅ 1 bg task*",
    ]
  `)
  expect({ busy: isBusy(view), children: view.children }).toMatchInlineSnapshot(`
    {
      "busy": true,
      "children": {
        "ses_f0dfd7229ffemyliaApRoLQLQ3": {
          "agent": "general",
          "background": true,
          "description": "List repo folders",
          "running": true,
        },
        "ses_f0dfd79e4ffeOWczD5TWjb4IuK": {
          "agent": "general",
          "background": true,
          "description": "Count command TypeScript",
          "running": false,
        },
      },
    }
  `)
})

test('abort: no error line for the aborted tool, no footer, next turn is normal', () => {
  const events = loadFixture('abort.events.jsonl')
  const { effects } = replay({ events })
  expect(effectLines(effects)).toMatchInlineSnapshot(`
    [
      "-# » **user:** Run \`sleep 30 && echo never\` with bash, then summarize.",
      "[typing on]",
      "-# *using openai/gpt-6-luna low ⋅ build*",
      "-# ┣ shell _sleep 30 && echo never_",
      "[typing off]",
      "-# » **user:** Say only: resumed after abort.",
      "[typing on]",
      "resumed after abort",
      "[typing off]",
      "-# *main ⋅ 1s ⋅ 6% ⋅ gpt-6-luna#low*",
    ]
  `)
  const nativeInterrupted = events.map((event) => event.type === 'session.tool.failed'
    ? { ...event, data: { ...event.data, error: { type: 'tool.execution', message: 'Partial shell output. Command interrupted by the user.' }, metadata: { interrupted: true } } }
    : event)
  expect(effectLines(replay({ events: nativeInterrupted }).effects)).toEqual(effectLines(effects))
})

test('a child found by the parentID walk can be counted without its tool progress events', () => {
  const events = loadFixture('task-parallel.events.jsonl')
  const children = events.filter((event) => event.type === 'session.created' && event.data.parentID)
  const child = children[children.length - 1]
  if (child?.type !== 'session.created') throw new Error('fixture has no child session')
  // The bot restarted after the child was created: no session.created, no tool.progress link.
  const afterRestart = events.flatMap((event): ThreadEvent[] => {
    if (event === child) return [{ type: 'kimaki.child', sessionId: child.data.sessionID, agent: 'general', parentId: child.data.parentID ?? '' }]
    if (event.type === 'session.tool.progress' && event.data.metadata['sessionID'] === child.data.sessionID) return []
    return [event]
  })
  const { effects } = replay({ events: afterRestart })
  expect(effectLines(effects).find((line) => line.includes('bg task*'))).toMatchInlineSnapshot(
    `"-# *main ⋅ 10s ⋅ 6% ⋅ gpt-6-luna#low ⋅ 1 bg task*"`,
  )
})

test('parallel children created out of call order get the right label and mode', () => {
  const events = loadFixture('task-parallel.events.jsonl')
  const root = events.find((event) => event.type === 'session.created' && !event.data.parentID)
  const calls = events.filter(
    (event) =>
      (event.type === 'session.tool.input.started' && event.data.name === 'subagent') ||
      (event.type === 'session.tool.called' && event.data.input['background'] === true),
  )
  const [childA, childB] = events.filter((event) => event.type === 'session.created' && event.data.parentID)
  const progress = events.filter((event) => event.type === 'session.tool.progress' && event.data.metadata['sessionID'])
  const [progressA, progressB] = progress
  if (!root || !childA || !childB || !progressA || !progressB) throw new Error('fixture changed')
  // Both calls first, then child B is created and linked before child A.
  const { view } = replay({ events: [root, ...calls.slice(0, 4), childB, progressB, childA, progressA] })
  expect(view.children).toMatchInlineSnapshot(`
    {
      "ses_f0dfd7229ffemyliaApRoLQLQ3": {
        "agent": "general",
        "background": true,
        "description": "List repo folders",
        "running": false,
      },
      "ses_f0dfd79e4ffeOWczD5TWjb4IuK": {
        "agent": "general",
        "background": true,
        "description": "Count command TypeScript",
        "running": false,
      },
    }
  `)
})

test('queue-plain: acks with positions while busy, silent footer before each delivered item', () => {
  const { effects, view } = replay({ events: loadFixture('queue-plain.events.jsonl') })
  expect(effectLines(effects)).toMatchInlineSnapshot(`
    [
      "-# » **user:** Run \`sleep 6 && echo slow-done\` with bash, then say done.",
      "[typing on]",
      "-# *using openai/gpt-6-luna low ⋅ build*",
      "-# ┣ shell _sleep 6 && echo slow-done_",
      "[show queue:msg_0f20347e1001nsJ7W4hOvhBpQb] -# » **user:** QUEUED-1: reply with the word apple.
    -# Queued at position 1. Remove it with /clear-queue position:1",
      "[show queue:msg_0f20347e500196F4o0voD7LGMV] -# » **user:** QUEUED-2: reply with the word cherry.
    -# Queued at position 2. Remove it with /clear-queue position:2",
      "\\nDone.",
      "[silent] -# *main ⋅ 10s ⋅ 6% ⋅ gpt-6-luna#low*",
      "[edit queue:msg_0f20347e1001nsJ7W4hOvhBpQb] -# » **user:** QUEUED-1: reply with the word apple.",
      "[reply to queue:msg_0f20347e1001nsJ7W4hOvhBpQb] -# Queued message sent",
      "apple",
      "[silent] -# *main ⋅ 2s ⋅ 6% ⋅ gpt-6-luna#low*",
      "[edit queue:msg_0f20347e500196F4o0voD7LGMV] -# » **user:** QUEUED-2: reply with the word cherry.",
      "[reply to queue:msg_0f20347e500196F4o0voD7LGMV] -# Queued message sent",
      "cherry",
      "[typing off]",
      "-# *main ⋅ 2s ⋅ 6% ⋅ gpt-6-luna#low*",
    ]
  `)
  expect(view.inbox).toMatchInlineSnapshot(`[]`)
})

test('steer-queue: cancelled item edits its ack, interrupted run has no footer', () => {
  const { effects, view } = replay({ events: loadFixture('steer-queue.events.jsonl') })
  expect(effectLines(effects)).toMatchInlineSnapshot(`
    [
      "-# » **user:** Run \`sleep 8 && echo slow-done\` with bash, then say done.",
      "[typing on]",
      "-# *using openai/gpt-6-luna low ⋅ build*",
      "-# ┣ shell _sleep 8 && echo slow-done_",
      "[show queue:msg_0f200f884001tIpWlHhNB8Y5bv] -# » **user:** QUEUED-A: after everything, reply with the word apple.
    -# Queued at position 1. Remove it with /clear-queue position:1",
      "[show queue:msg_kimaki_queued_b_test1] -# » **user:** QUEUED-B: reply with the word banana.
    -# Queued at position 2. Remove it with /clear-queue position:2",
      "[show queue:msg_0f200f88a001SXny4FyIMuMPS6] -# » **user:** QUEUED-C: reply with the word cherry.
    -# Queued at position 3. Remove it with /clear-queue position:3",
      "[edit queue:msg_kimaki_queued_b_test1] -# » **user:** QUEUED-B: reply with the word banana.
    -# Removed from queue",
      "-# » **user:** STEER: actually also tell me the current date using bash \`date\`.",
      "[typing off]",
      "[typing on]",
      "-# ┣ shell _date_",
      "\\nDone. The current date is Wed Sep 30 2026.",
      "[typing off]",
      "-# *main ⋅ 3s ⋅ 6% ⋅ gpt-6-luna#low*",
    ]
  `)
  // The recorded order (prompt, then interrupt with resume) parks queued items.
  expect(queuedItems(view).map((item) => item.text)).toMatchInlineSnapshot(`
    [
      "QUEUED-A: after everything, reply with the word apple.",
      "QUEUED-C: reply with the word cherry.",
    ]
  `)
})

test('queue-parked: parked item runs and echoes after the next prompt, with a footer between', () => {
  const { effects } = replay({ events: loadFixture('queue-parked.events.jsonl') })
  expect(effectLines(effects)).toMatchInlineSnapshot(`
    [
      "-# » **user:** Run \`sleep 6 && echo slow-done\` with bash, then say done.",
      "[typing on]",
      "-# *using openai/gpt-6-luna low ⋅ build*",
      "-# ┣ shell _sleep 6 && echo slow-done_",
      "[show queue:msg_0f2039909001oR0GJKPGqxOjml] -# » **user:** PARKED-1: reply with the word apple.
    -# Queued at position 1. Remove it with /clear-queue position:1",
      "[typing off]",
      "-# » **user:** NEW: reply with the word kiwi.",
      "[typing on]",
      "kiwi",
      "[silent] -# *main ⋅ 3s ⋅ 6% ⋅ gpt-6-luna#low*",
      "[edit queue:msg_0f2039909001oR0GJKPGqxOjml] -# » **user:** PARKED-1: reply with the word apple.",
      "[reply to queue:msg_0f2039909001oR0GJKPGqxOjml] -# Queued message sent",
      "apple",
      "[typing off]",
      "-# *main ⋅ 3s ⋅ 6% ⋅ gpt-6-luna#low*",
    ]
  `)
})

test('question: one dropdown per question, typing off while waiting, edited on reply', () => {
  const { effects, view } = replay({ events: loadFixture('question.events.jsonl') })
  expect(effectLines(effects)).toMatchInlineSnapshot(`
    [
      "-# » **user:** Use the question tool to ask me which color I prefer, with options red, green, blue (single choice), and in the same question tool call add a second question asking which fruits I like with options apple, pear, kiwi (multiple choice). After my answer, reply with one line.",
      "[typing on]",
      "-# *using openai/gpt-6-luna low ⋅ build*",
      "[typing off]",
      "[show form:frm_0f1ff0402001MIUy5ATcEElGcr] **Color**
    Which color do you prefer? {Red/Green/Blue/Other} | **Fruits**
    Which fruits do you like? {Apple/Pear/Kiwi/Other}",
      "[typing on]",
      "[edit form:frm_0f1ff0402001MIUy5ATcEElGcr] **Color**
    Which color do you prefer?
    ✓ _green_ | **Fruits**
    Which fruits do you like?
    ✓ _apple, kiwi_",
      "You prefer green, and you like apples and kiwi.",
      "[typing off]",
      "-# *main ⋅ 5s ⋅ 6% ⋅ gpt-6-luna#low*",
    ]
  `)
  expect(view.forms).toMatchInlineSnapshot(`{}`)
})

test('permission: two requests, the rejected one fails its tool call', () => {
  const { effects, view } = replay({ events: loadFixture('permission.events.jsonl') })
  expect(effectLines(effects)).toMatchInlineSnapshot(`
    [
      "-# » **user:** Run \`echo first\` with bash. Then run \`echo second\` with bash. Then reply with one line describing what happened.",
      "[typing on]",
      "-# *using openai/gpt-6-luna low ⋅ build*",
      "-# ┣ shell _echo first_",
      "[typing off]",
      "[show perm:per_0f202b5a4001acFP7sdJdnf7DQ] **Permission required**
    **Type:** \`shell\`
    **Pattern:** \`echo first\` {Accept, Accept Always, Deny}",
      "[typing on]",
      "[edit perm:per_0f202b5a4001acFP7sdJdnf7DQ] **Permission required**
    **Type:** \`shell\`
    **Pattern:** \`echo first\`
    ✓ _Accepted_",
      "-# ┣ shell _echo second_",
      "[typing off]",
      "[show perm:per_0f202be4b001DoNE0gpRKT1aa9] **Permission required**
    **Type:** \`shell\`
    **Pattern:** \`echo second\` {Accept, Accept Always, Deny}",
      "[typing on]",
      "[edit perm:per_0f202be4b001DoNE0gpRKT1aa9] **Permission required**
    **Type:** \`shell\`
    **Pattern:** \`echo second\`
    ✗ _Denied_",
      "-#  ⨯  shell _Unable to execute command: echo second_",
      "\\n\`echo first\` printed \`first\`; \`echo second\` failed to execute.",
      "[typing off]",
      "-# *main ⋅ 5s ⋅ 6% ⋅ gpt-6-luna#low*",
    ]
  `)
  expect(view.permissions).toMatchInlineSnapshot(`{}`)
})

test('shell-background: background shell line even without side effects, finished line when its job ends', () => {
  const events = loadFixture('shell-background.events.jsonl')
  const view = emptyView({ sessionId: 'ses_ee56d6caeffech0rMI5NTnkky1', channelId: 'channel', directory: '/project', isNew: false, coordinator: false })
  const { effects, view: end } = replay({ events, view, prefs: { verbosity: 'tools', models: {} } })
  expect(effectLines(effects)).toMatchInlineSnapshot(`
    [
      "-# » **user:** start a task in background that runs sleep 100",
      "[typing on]",
      "-# ┣ shell _Run sleep 100 in background_ (background)",
      "\\nI started \`sleep 100\` in the background (shell ID \`sh_11a929cf5001mAukdL6rQFIbLg\`). It ends in about 100 seconds, and I get a notification when it does.",
      "[typing off]",
      "-# *main ⋅ 4s ⋅ claude-opus-5-5#medium ⋅ opus ⋅ 1 bg shell*",
      "-# » **user:** is it still running",
      "[typing on]",
      "Yes, it is still running (PID 47861). I have not had the completion notification yet.",
      "[typing off]",
      "-# *main ⋅ 5s ⋅ claude-opus-5-5#medium ⋅ opus ⋅ 1 bg shell*",
      "-# background shell finished: _Run sleep 100 in background_",
      "[typing on]",
      "\\nThe background \`sleep 100\` has finished. It printed no output.",
      "[typing off]",
      "-# *main ⋅ 2s ⋅ claude-opus-5-5#medium ⋅ opus*",
    ]
  `)
  expect(end.shells).toMatchInlineSnapshot(`{}`)

  // The finish notice can be lost while the bot is disconnected.
  const reconnected = events.map((event): ThreadEvent => (
    event.type === 'session.inbox.enqueued' && event.data.item.type === 'synthetic' && event.data.item.payload.metadata?.['source'] === 'shell'
      ? { type: 'kimaki.snapshot', at: event.created, directory: null, activeSessionIds: [], activeShellIds: [], sessions: [] }
      : event
  ))
  expect(effectLines(replay({ events: reconnected, view }).effects).filter((line) => line.startsWith('-# *main') && line.includes('bg shell'))).toHaveLength(2)
})

test('execute-background: a shell an execute script moved to the background counts in the footer', () => {
  // Code Mode inner calls get no tool events: only experimental.job.updated tells the shell started.
  const events = loadFixture('execute-background.events.jsonl').map((event): ThreadEvent => jobEvent(event) ?? event)
  const { effects, view } = replay({ events })
  expect(effectLines(effects)).toMatchInlineSnapshot(`
    [
      "-# » **user:** Call the execute tool exactly once with this code: const r = await tools.shell({ command: 'sleep 4; echo fixture-done', timeout: 500 }); return r.shellID. Then reply with one short line saying the shell runs in the background. When its background result arrives later, reply with one short line.",
      "[typing on]",
      "-# *using anthropic/claude-opus-5-5 high ⋅ build*",
      "-# ┣ execute",
      "\\nThe shell command runs in the background as \`sh_22ddf9d41001RvXCkEJY8ydeuC\`.",
      "[typing off]",
      "-# *main ⋅ 2s ⋅ claude-opus-5-5#high ⋅ 1 bg shell*",
      "-# background shell finished",
      "[typing on]",
      "\\nThe background shell finished and printed \`fixture-done\`.",
      "[typing off]",
      "-# *main ⋅ 1s ⋅ claude-opus-5-5#high*",
    ]
  `)
  expect(view.shells).toMatchInlineSnapshot(`{}`)
})

test('shell: user !cmd output while idle and while busy, synthetic items render nothing', () => {
  const { effects } = replay({ events: loadFixture('shell.events.jsonl') })
  expect(effectLines(effects)).toMatchInlineSnapshot(`
    [
      "-# $ echo user-shell-idle && git log --oneline -1",
      "\`\`\`
    user-shell-idle
    05de62d feat: make external opencode session sync opt-in via --enable-sync
    \`\`\`",
      "-# » **user:** CONTEXT ONLY: the deploy tag is v9.9.9",
      "-# » **user:** What did my shell command print, and what is the deploy tag? Also run \`sleep 5\` with bash first.",
      "[typing on]",
      "-# *using openai/gpt-6-luna low ⋅ build*",
      "-# ┣ shell _sleep 5_",
      "-# $ echo user-shell-busy",
      "\`\`\`
    user-shell-busy
    \`\`\`",
      "\\nYour shell command printed \`user-shell-idle\` and \`05de62d feat: make external opencode session sync opt-in via --enable-sync\`. The deploy tag is \`v9.9.9\`.",
      "[typing off]",
      "-# *main ⋅ 9s ⋅ 6% ⋅ gpt-6-luna#low*",
    ]
  `)
})
