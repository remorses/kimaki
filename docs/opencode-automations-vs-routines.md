---
title: OpenCode automations vs Kimaki routines
description: >
  What OpenCode V2 automations do, how they differ from Kimaki routines (kimaki send --send-at),
  whether Kimaki can replace its scheduler with them, and the recommended plan.
---

# OpenCode automations vs Kimaki routines

**Verdict:** keep Kimaki routines for "a new Discord thread per run". Let agents use OpenCode
automations for "wake this thread later, maybe only when a check passes, or on an MCP event".
Render automation prompts properly in Discord. Remove the thread-target branch of routines.

Sources read on 2026-12-09:

- OpenCode `dev` branch, `packages/core` version 2.4.6 (installed binary: 2.4.5).
  `anomalyco/opencode@v2` is stale (2.0.26) and has no automations.
- `packages/schema/src/automation.ts`, `packages/core/src/automation.ts` (1394 lines),
  `packages/core/src/automation/{code,shell,event,sql}.ts`,
  `packages/protocol/src/groups/automation.ts`, `packages/server/src/handlers/automation.ts`,
  `packages/core/src/plugin/skill/opencode/api/automation.md`, `CHANGELOG.md`.
- There is no docs page on opencode.ai (`/docs/automations` returns 404). The tool
  descriptions and the built-in `opencode` skill (`api/automation.md`) are the docs.
- Kimaki: `kimaki/src/scheduler.ts`, `cli/schedule.ts`, `sleeps.ts`, `sessions.ts`,
  `coordinator.ts`, `queue.ts`, `system-prompt.ts`, `schema.ts`, the routine tests.

## 1. OpenCode automations in one page

```ts
// what an agent calls (Code Mode tool), or POST /api/experimental/automation
tools.automation.create({
  name: 'CI watch',
  trigger: { type: 'every', every: '10 minutes', tz: 'UTC' },   // or at / cron / event
  action: {
    type: 'code',                                               // or prompt / shell
    code: `
      const r = await tools.shell({ command: 'gh run list -L1 --json conclusion' })
      if (!r.output.includes('success')) return { state: { checks: runs + 1 } }
      return { done: true, send: { prompt: 'CI is green. Merge the PR.' } }
    `,
  },
  expires: 'in 8 hours',
})
```

### Triggers

| trigger | shape | notes |
| --- | --- | --- |
| `at` | `{ at: 'in 20 minutes' \| '2026-10-27T09:00' \| ISO with offset, tz? }` | once. A missed `at` runs once, late |
| `every` | `{ every: '1 hour', tz? }` | min 1 minute for prompts, 15 s for code. Keeps phase, skips missed slots |
| `cron` | `{ cron: '0 9 * * 1-5', tz? }` | at most once a minute. Missed slots run once |
| `event` | `{ server, event, args? }` | MCP Events push delivery. Only from a tool call in a local session (needs the `opencode_watch_mcp_event` permission). Cursor replay on resume |

`tz` defaults to the `timezone` config, then the server's local zone. `expires` stops it for good.

### Actions

| action | what runs | where the output goes |
| --- | --- | --- |
| `prompt` | `session.prompt` with `delivery: 'steer'` | `to: { session }` (default: the creating session), or `to: { subagent, model? }`: a new child session `ses_aut_<id>_<run>` of the creating session, titled with the automation name, that "reports to no one" |
| `code` | Code Mode program, no model, **30 s cap**, 32 KB output | returns `{ state?, done?, send? }`. `send` steers the creating session or starts a subagent child. **No session IDs allowed** |
| `shell` | a fixed command, cwd = automation directory, no timeout | exit code and output go to `lastOutput` only |

Code runs get `input = { state, now, runs, args, event? }`. `state` is JSON kept between runs.
Tools the program calls (`tools.shell`, MCP tools, `fetch` via `webfetch`) are found by a static
AST scan and **approved once at creation** through a permission ask in the creating session.
Runs use that grant unattended; a later `deny` in config still wins.

### State, ownership, concurrency

- One SQLite table `automation` in OpenCode's database (`automation/sql.ts`). It survives restarts.
  A leader lease (`automation:leader`) picks one scheduler per database; it ticks at most every 30 s
  and on a "doorbell" when something is created or resumed.
- Every automation has a **creating session** (`session_id`). Code, shell and subagent runs need
  it: when it is deleted or moved, the automation **pauses**. HTTP callers may omit it only for a
  prompt to an explicit `to.session`.
- No skip-on-busy. A timer prompt to a session is skipped only while its previous prompt still
  waits in the inbox. Shell runs can overlap. Subagent runs start a new child every time.
- Failed runs back off 5 minutes. `automations: false` in config turns everything off
  (`DisabledError` on every route).

### What a client like Kimaki sees

- HTTP: `client.experimental.automation.{create,list,get,pause,resume,run,delete}`.
  **Experimental**: "may change without compatibility guarantees". It already broke once:
  schedules became automations and the migration dropped gated and counted schedules.
- No bus events for automations. A run is visible only as its effect: an inbox item with
  `metadata.automation = { id, name, run, dueAt, late }`, or a `session.created` for `ses_aut_*`.
- Plugins get `ctx.experimental.automation.{create,list,delete}`.
- Agents in Kimaki sessions **already have** the `automation` tools and the `/automation`
  command today.

## 2. Kimaki routines today

```
kimaki send --send-at ─▶ lock port 'send' ─▶ createTask ─▶ scheduled_tasks row (V1 payload JSON)

scheduler loop (5 s, in the bot)
  └─▶ runDueTasks ─▶ runDueWakes (kimaki sleep)
                  └─▶ claim ─▶ busy check ─▶ --pre-run (shell, 10 min) ─▶ send() ─▶ new thread + session
```

- Code: `scheduler.ts` 653 lines (payload codec, list, edit, run, `/routines` UI, loop),
  `cli/schedule.ts` routine commands, `lock-routes.ts` `task.*` routes, `scheduled_tasks` table,
  system prompt sections, about 600 lines of tests.
- A run calls the same `send()` as `kimaki send`: new Discord thread, Kimaki marker metadata
  (`taskId`), instruction entry with a "routine session" section, worktree per run, `--user`
  members, `--notify-only`, coordinator `<session-finished routine="#id">` notes.
- The loop also delivers `kimaki sleep` wakes. Removing routines does not remove the loop.

Tommy's local database: 9 planned routines, **all cron, all channel targets** (new thread per run).
One uses `--pre-run` (`pnpm tsx scripts/src/check-crisp-inbox.ts`, every 10 minutes), three use
`--user`. Agents: build, sonnet, haiku, opus, gpt. Zero planned thread-target routines.

## 3. Side by side

| need | Kimaki routine | OpenCode automation |
| --- | --- | --- |
| new Discord thread per run | yes | **no**. Closest: a `subagent` child of the creator, which Kimaki routes into the creator's thread |
| run with a primary agent | yes | **no** for new sessions: `subagent` rejects `mode: primary` agents. Built-in `build` is primary (Tommy's agents are `mode: all`) |
| Kimaki instructions, marker, worktree, cwd, `--permission` per run | yes | no. A child inherits the creator's location and permissions. The run starts at once, before Kimaki could write its instruction entry |
| prompt an existing thread | yes (`--thread`) | yes (`to: { session }`, default target) |
| cron / one-off | yes, UTC only | yes, any IANA zone, plus `every` |
| MCP event triggers | no | yes |
| pre-run gate | shell, 10 min, stdout appended | Code Mode, **30 s total**, JS logic, `state` between runs, tools approved once |
| skip while previous run busy | yes (default) | no |
| `--notify-only`, `--user` | yes | no |
| works when the creating session is deleted | yes (no owner) | no, it pauses |
| survives restarts | yes (bot SQLite) | yes (OpenCode SQLite) |
| other machines | schedule on the machine that owns the channel | same: per OpenCode server |
| list / pause / run now UI | `kimaki routine`, `/routines` | `/automation`, Desktop Automations tab, API. No pause in Kimaki |
| API stability | ours | experimental |

## 4. Can Kimaki drop its scheduler?

Not today. The blocker is one missing primitive: **"start a new root session per run, with my
agent, metadata and title"**. Every workaround fails somewhere:

1. **Prompt to `{ subagent }` and adopt `ses_aut_*` children as new threads.** Rejects the
   default `build` agent. Each child belongs to a creator session forever (TUI tree, depth limit,
   pause when it is gone). It inherits the creator's folder, so no worktree per run. The run
   starts before Kimaki can write its instruction entry, so the first step has no Kimaki prompt.
2. **`shell` action running `kimaki send ...` (OpenCode is only the timer).** Needs a creator
   session and a permission ask at creation; over HTTP the ask is settled unattended, so it is
   denied unless config already allows the command. The command must carry `KIMAKI_LOCK_PORT`
   and the `kimaki` path itself. No skip-on-busy. It saves only the ~60-line loop; payload,
   list, edit and UI code would be rewritten against the API. Two sources of truth.
3. **`code` action that gates in JS and runs `kimaki send` through `tools.shell`.** This is the
   "interpreter as pre-run" idea. It works in principle, and an agent can already create it
   today with zero Kimaki code. Limits: 30 s for the check plus `kimaki send` (a worktree setup
   can exceed it, and the shell is killed at the timeout), creator-session coupling, and it is
   unverified that Kimaki's `execute.before` env hook applies to automation shell calls.

Migration of the existing rows would hit the same walls: channel rows have no automation shape
that keeps "new thread per run".

## 5. Options

| option | what | gain | cost |
| --- | --- | --- | --- |
| A. Full replacement | routines become automations (workaround 1 or 2) | one scheduler, OpenCode UI | breaks build-agent routines, worktrees, skip-on-busy, notify-only, user; depends on an experimental API; not simpler |
| B. OpenCode as timer only | workaround 2 for every routine | drop the 60-line loop | two sources of truth, permission asks, env plumbing; almost no code removed |
| **C. Split by job (recommended)** | routines = new thread per run; automations = this thread later, conditional, events | one obvious tool per job; Code Mode gating and MCP events for free; removes thread routines | Kimaki must render automation prompts; two lists (`/routines`, `/automation`) |
| D. Status quo | nothing | no work | agents already see both tools and may pick the wrong one; automation prompts show as `user` |

## 6. Recommended plan (option C)

```
new thread per run, on a schedule ─────────▶ kimaki send --channel --send-at   (Kimaki routine)
this thread later / when a check passes ──▶ tools.automation.create          (OpenCode, to: this session)
this thread on an MCP event ──────────────▶ tools.automation.create event    (OpenCode)
stop now, continue at a time ─────────────▶ kimaki sleep                      (Kimaki, unchanged)
```

One change set. Each item below is small; together they are one PR.

### Render automation prompts

Today an automation prompt in a Kimaki thread echoes as `-# » **user:** <full prompt>`.

- `kimaki/src/queue.ts` `inputFields`: when `metadata.automation` is an object, echo
  `-# » **automation:** <name>` (`formatEcho` with username `automation <name>`), not `user`.
- `kimaki/src/coordinator.ts`: add `automation="<name>"` to `<session-finished>` like
  `routine="#id"`, read from the run's last user message metadata.
- Test: one e2e in `scheduler.e2e.test.ts` (or a new small file): create a prompt automation on a
  thread's session with `client.experimental.automation.create`, fire it with
  `client.experimental.automation.run` (no clock wait), snapshot `discord.thread(id).text()`.
- Changeset: "automation prompts show as automation, not user".

### Move in-thread scheduling to automations

- `kimaki/src/system-prompt.ts`:
  - "Thread reminders": replace `kimaki send --thread --send-at` with
    `tools.automation.create` (default target is this session, `tz: 'UTC'` unless the user gives a zone).
  - Add a short rule: new thread per run → routine; this thread later or when a condition holds
    → automation; prefer a `code` automation that steers only when the check passes over
    `kimaki sleep` polling loops for slow things (CI, PR review, email reply).
  - Say that code automations stop after 30 s and need tool approval once (a Discord permission
    prompt), and that `automations: false` in config disables them.
  - Routine sessions: also forbid creating automations as a way to "wait for the next run".
- `kimaki/src/scheduler.ts`: delete the `kind: 'thread'` branch of `decodeTaskPayload` /
  `encodeTaskPayload`, the thread path of `createTask` (thread fetch, `roots` lookup,
  `session_id`), and `threadId` in `TaskListItem`.
- `kimaki/src/lock-routes.ts` `checkSend`: `sendAt` with `threadId`/`sessionId` returns
  "Schedule prompts to an existing thread with an OpenCode automation (/automation)".
- `kimaki/src/cli/schedule.ts`: help text of `--send-at`.
- Existing thread rows: a startup step marks planned thread rows `failed` with that message
  (no schema change; `routine list` shows it). Tommy has none. **Needs your OK** (SQLite rule).
- Tests: delete "a routine for an existing thread prompts that thread" and the ". queue routine
  with --allow-concurrency fires while busy" cases in `scheduler.e2e.test.ts`; drop thread cases
  in `scheduler.test.ts`; add one `checkSend` error case.
- Docs: `website/src/docs/docs/features/routines.mdx`, `features/sleep.mdx`,
  `reference/commands.mdx`, `guides/ci-automation.mdx`, root and `kimaki/README.md`.

### Simplify routines themselves

Backwards compatibility with V1 payloads is the main weight.

- Startup migration: rewrite `payload_json` into a clean typed shape (`SendInput` + `preRun` +
  `allowConcurrency`), drop `username` and `injectionGuardPatterns`, delete `completed` and
  `cancelled` V1 rows. Then `decodeTaskPayload`/`encodeTaskPayload` shrink to a zod parse.
- Drop the hidden `kimaki task ...` alias and `routine list --all`.
- Rename `task.*` lock routes to `routine.*` (older CLIs break; allowed).
- Tests: replace "V1 task payloads decode..." and "a routine row written by V1 runs unchanged"
  with one migration case in `db.test.ts`.
- **Needs your OK**: it is a startup data migration. Do it in the same startup step that fails the
  old thread rows, so there is one migration.

### Not Kimaki work: upstream asks

Open one OpenCode issue each (after reading the report-bugs guide):

1. A prompt target that creates a **new root session** per run: `{ new: { agent, model?, title?, metadata? } }`, any agent mode, owned by the directory, not a creator session.
2. A bus event per run (`automation.ran` with outcome) so clients do not infer runs from inbox metadata.
3. A configurable code timeout (pre-run checks often take longer than 30 s).
4. A "skip while the previous run is busy" option.

With 1 and 2, Kimaki could adopt root sessions that carry `metadata.kimaki.routine` into new
threads and delete `scheduler.ts` routine code. Sleeps would stay (cancel on user input, warmup).

## 7. Open questions and unverified points

- Does Kimaki's plugin `execute.before` hook (PATH shim, `KIMAKI_LOCK_PORT`) run for shell calls
  inside an automation code run? Needed for workaround 3. Spike: one code automation calling
  `kimaki session list` from a Kimaki thread.
- An automation prompt that lands while a session sleeps does not cancel the sleep (sleep cancel
  lives in `prompt.ts` dispatch, which automation prompts bypass). The wake then fires too.
- Code `fetch`: the schema comment says "no fetch", while `code.ts` maps `fetch` to the
  `webfetch` permission. Not tested.
