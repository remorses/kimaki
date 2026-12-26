# OpenCode automations in Discord plan

Status: **implemented, not committed**. The plugin part is in `dist` and live in OpenCode; the bot part needs a restart. Open: a run on real Discord with a real Strada event (Task 5).
Decisions: [automations](decisions/automations.md). Tests: `kimaki/src/automations.e2e.test.ts` ("e2e" below) and `automations.test.ts`.

An OpenCode automation created in a Kimaki session can run an agent on a timer or on an MCP event
(for example a new Strada error). Each such run gets its own Discord thread, which the user can read
and reply to. OpenCode keeps the scheduler. Kimaki only decides where a run shows.

```
MCP event / timer ─▶ OpenCode automation ─▶ action.to
                                              │
   { subagent: "general" } ── new child session ses_aut_<id>_<run> ──▶ NEW thread in the owner's channel
   nothing, or { session } ── prompt in that session ────────────────▶ that session's thread or channel
   code or shell, no send ── no session ─────────────────────────────▶ nothing (silent)
```

**The automation's own target is the choice.** No extra metadata, no Kimaki wrapper, no new table.

Check a box only when its evidence exists. Write the evidence next to the box.

## What works today

"Tested" is a throwaway e2e run on 2026-12-26: isolated OpenCode 2.6.7 (and 2.5.0), Discord twin,
timer automations fired with `automation.run`. "Source" is OpenCode 2.6.7 code.

| Question | Answer | Evidence |
|---|---|---|
| Do MCP events work in OpenCode? | Yes, since 2.4.0. Kimaki does not wait for anything. | Release notes. The Strada session started an agent from a real event on 2.6.7 |
| Which session does a `{ subagent }` run get? | A child of the session that created the automation, with ID `ses_aut_…_<run>` | Tested |
| Does the child know it belongs to Kimaki? | Yes. It inherits `metadata.kimaki`: channel, data dir, lock port | Tested |
| Can its agent call `kimaki`? | Yes, the shell gets the right bot and PATH | Tested |
| Where does it show now? | In the owner's thread, only as `┣ general ⋅ …` tool lines. **The answer never shows.** | Tested |
| What does a run in an existing thread show now? | The answer and footer, but no line that says why it ran | Tested on 2.6.7 |
| Can the `build` agent run it? | Only when its `mode` is `all`, like in the user's own config. OpenCode's built-in `build` is refused: "Agent build is primary-only" | Refusal tested. `mode: all` from source |
| Does the run know the Discord rules? | Not in its first step. An instruction entry the bot writes arrives in step 2 | Tested |

A real MCP event through Kimaki was tested later, with a small local MCP Events server and the Discord twin (e2e).

## What OpenCode Desktop does

Desktop has no special link for runs, so there is little to copy.

- It polls `experimental.automation.list`: every 5 s while the screen is open, 1 s during a run.
- It links the creator session and the target session by ID, and shows the last run and its output.
- It has run, pause, resume, edit and delete. It has no run history and does not open run children.
- OpenCode sends no automation events. A run is visible only through its session and inbox events.

Kimaki reuses the same API to find missed runs and to pause. It needs no polling: `session.created`
already arrives on the event stream.

## Options

| Option | For | Against |
|---|---|---|
| **A. Bot rule on `ses_aut_` (recommended)** | Works for timers, events and code `send`. The agent uses plain OpenCode automations. The run starts also when the bot is down | Tied to the owner session. Primary-only agents (the built-in `build`) are refused |
| B. Extra metadata on the automation | Explicit | OpenCode has no metadata field on automations. The inherited marker already holds what we need |
| C. A Kimaki function for automation code (`tools.kimaki.send`) | A normal top-level thread with `build`, worktrees and `--user` | Needs code for every automation. When the bot is down the code fails, and OpenCode moves past that event: **the event is lost** |
| D. `kimaki send` from the automation | No new code | Shell actions have a fixed command and do not get the event. `tools.shell` is not in Code Mode by default. Event text in a shell command is an injection risk |
| E. Upstream: automations start top-level sessions | Cleanest result | Not ours to schedule. Can replace part of A later |

## Behavior

**New thread**
- **Name:** the automation name plus the event title. The thread starts with the trigger lines
  (`-# ◼︎ automation *Strada errors* triggered by strada/issue.alert`, the event title, its short fields, the
  start of the prompt; `formatAutomation`). Then the usual banner, tool lines, text and footer.
- **Channel:** the `channelId` in the inherited marker, so it still works after `/reset-coordinator`.
- **Discord refuses the thread:** the run shows in the owner's thread as today, and the log says why.

**Who sees it**
- Like routines, the user is not added to every run. The agent mentions them when it finds something.
- When a run waits for a permission or a question, the bot adds the owner thread's followers, because
  nobody else can unblock it.

**Reply, `/abort`, footer**
- A reply continues the run's session like any thread. `/agent` can then switch it to `build`.
- `/abort` in the run's thread stops only that run. `/abort` in the owner's thread must no longer stop
  runs that have their own thread, or their background jobs.
- Questions are allowed in run threads. The plugin denies them for other child sessions.
- Runs stay unread in OpenCode, because Kimaki did not send the prompt (`decisions/read-state.md`).

**Coordinator**
- A finished run adds one silent `<session-finished automation="…">` note. A failed run wakes the
  coordinator. No `<session-started>` note, so frequent events do not fill its context.
- An automation without `to`, created by the coordinator, runs in the channel itself.

**Bot restart and missed runs**
- A bound run keeps its thread: the binding is a normal `thread_sessions` row.
- Runs that started while the bot was down get a thread on connect, with their history replayed. Limit:
  last 24 hours, 5 newest per automation. The IDs are predictable, so no stored state is needed.
- OpenCode down: a missed timer runs once, late. A watch continues from its last event, as far back as
  the MCP server keeps events (Strada: 1 hour).

**Owner session**
- **Archived thread:** no effect.
- **Deleted session:** OpenCode also deletes its run sessions, and pauses the automation at its next run.
  Nobody is told, because the notice goes to the deleted session. A reply in an old run thread then starts a replacement session, as Kimaki already does.
- **Agent, directory or project changed:** OpenCode pauses an event watch and tells the owner session.
- So the best owner is a long-lived session: the coordinator, not a short worker thread.

**Event storms**
- OpenCode starts one run per event, with no limit. The main protection is a code action that filters and
  keeps `state`, for example one run per issue per day. The system prompt teaches this.
- Safety net: more than 10 run threads of one automation in 10 minutes pauses it, with one line in the
  owner's conversation. Runs already started finish in the owner's thread, without a new thread.

**Automations made outside Kimaki**
- Created in the OpenCode app from a normal session: **not shown**. Its owner has no Kimaki marker.
- Created in the app from a Kimaki session: shown, same rule.
- Any automation that prompts a Kimaki session: shown in that session's thread.

**Routines stay as they are**

| Use | For |
|---|---|
| `kimaki send --send-at` | Schedules that need a primary-only agent, a worktree, `--pre-run`, `--notify-only`, or must outlive the session that made them |
| OpenCode automation | MCP events, code filters with state, and timers that belong to one session |

Do not build routines on automations: that loses the left column. Look again if option E ships.

**System prompt:** one short section next to routines. It covers the three targets, this table, which agents
are allowed (`mode` `all` or `subagent`), a self-contained prompt, code filters for events, event data as untrusted
text, a long-lived owner, and approval once at creation. Run sessions get a "you are an automation run"
section with the user's ID for mentions, like routine sessions have now.

**Database:** no schema change and no migration.

## Task 1: test against current OpenCode

- [x] `@opencode/client`, `plugin` and `cli` move from 2.5.0 to 2.6.7. Pass when `pnpm build` and the full suite pass.
      **Done** 2026-12-26. Found and fixed: dismissing a question dropped the next message.
- [x] `MIN_OPENCODE_VERSION` stays 2.5.0. Run IDs are the same there. The prompt is a user item instead of a
      synthetic one, so the renderer accepts both. Pass when a fixture of each version renders the same line.
      **Done:** 8 of 9 e2e tests pass unchanged with the 2.5.0 binary. In the MCP event test only the prompt line differs: 2.5.0 has no event summary, so the line and the thread name show the automation name alone.

## Task 2: show why a run started (sequential, after Task 1)

- [x] An automation prompt in an existing thread or coordinator channel shows its line before the answer.
      Pass when the reducer fixture and an e2e thread snapshot show it.
      **Done** for a coordinator channel: e2e "without its own target".

## Task 3: a thread per run (sequential, after Task 2)

- [x] A `{ subagent }` run of a Kimaki session opens its own thread with prompt line, banner, answer and footer.
      Events that arrive before the thread exists are held, not lost. Pass when the e2e snapshot shows all four and
      the owner's thread stays unchanged.
      **Done:** e2e "opens its own thread".
- [x] A reply continues the run, also after a bot restart. Pass in the same e2e test.
      **Done:** e2e, also after two restarts.
- [x] The run can ask a question and request a permission, and the owner's followers are added then.
      **Question** done in e2e. A permission takes the same code path (`waitsForUser`) and has no test of its own.
- [x] `/abort` in the owner's thread leaves a run and its background shell alive. `/abort` in the run's thread
      stops both. Pass in `abort-background.e2e.test.ts`.
      **Done:** e2e "/abort in the owner conversation".
- [x] A failed run wakes the coordinator, a successful one adds one silent note.
      **Done:** e2e.
- [x] A run of an unmarked session creates no thread.
      **Done:** e2e.

## Task 4: restarts and storms (sequential, after Task 3)

- [x] A run that finished while the bot was down gets one thread on start, and none on the next start.
      **Done:** e2e.
- [x] The 11th run in 10 minutes pauses the automation and posts one line. Pure limit function, unit tested with
      given times.
      **Done:** e2e and unit test.

## Task 5: prompt, docs, real event (sequential, after Task 4)

- [x] System prompt sections, a docs page next to `routines.mdx`, changeset (`minor`), AGENTS.md architecture,
      `architecture.mmd`, and `plans/decisions/automations.md` with the user's answers.
      **Done.**
- [ ] A real Strada preview `issue.alert` opens a thread, and a reply works. Use a test bot with its own data dir
      and OpenCode service. Pass when a screenshot shows the thread.

## Scope

- **New:** `kimaki/src/automations.ts` (which sessions are runs, thread name, limit, open, catch up) and
  `automations.e2e.test.ts`. Recorded event streams go to `docs/opencode-v2-events/`.
- **Changed in `kimaki/src`:** `event-loop.ts` (route), `sessions.ts` (bind a run), `queue.ts` (prompt line),
  `abort.ts`, `coordinator.ts` (note), `plugin/index.ts` and `plugin/coordinator.ts` (a run counts as a root
  session), `system-prompt.ts`.
- **Not in scope:** a `kimaki automation` command. `/automation-cmd` already exists in Discord.

## Risks

- The `ses_aut_` prefix and `experimental.automation` are OpenCode internals that can change. Keep the prefix
  check in one function. OpenCode exports the same check as `Automation.isRunSession`.
- A run that ends in one step never reads the Discord instructions. It also made no tool call, so little is lost.
- After the upgrade, runs from the last 24 hours get threads once.

## Decisions for the user

1. **Who joins a run thread?** Default: nobody, the agent mentions you when it matters. Alternative: add the owner's
   followers to every run, so all of them show in your sidebar.
2. **Storm limit?** Default: pause after 10 threads in 10 minutes. Alternative: no limit.
3. **Which agent?** Default: the current agent when its mode allows it, else `general`. Kimaki ships no agent of its own.

## Done

- [ ] In one test channel: a Strada error opens a thread, the user replies and the agent continues, a storm pauses the
      automation, and a bot restart loses no run.

Decisions: [coordinator](decisions/coordinator.md), [read-state](decisions/read-state.md), [btw-and-fork](decisions/btw-and-fork.md)
