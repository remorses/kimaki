# OpenCode automations in Discord (human asked)

- User, 2026-12-26: "There should be a way for automations created. By Kimaki to create threads on Discord so I can see them there. [...] Main use case is to get it working with MCP events". User approved `plans/automations.md` with its defaults ("proceed").
- (agent) OpenCode keeps the scheduler. The automation's own target decides where a run shows: `{ subagent }` = a new thread per run, none or `{ session }` = that session's conversation, code that sends nothing = nowhere. No Kimaki command, no table, no extra metadata on the automation.
- (agent, accepted default) Nobody is added to a run thread; the agent mentions the user. The owner session's users are added when the run waits for a permission or a question.
- (agent, accepted default) More than 10 run threads in 10 minutes pause the automation. OpenCode has no limit of its own.
- (agent, accepted default) The agent of a run is the current agent when its mode allows it, else `general`. Kimaki ships no agent for it.
- (agent) The thread opens when the prompt is accepted, not at `session.created`: OpenCode can still refuse the run between the two.
- (agent) `metadata.kimaki.automation` marks a run and names its session, because children and forks inherit the metadata. A run without a thread is marked too, so a restart does not open one.
- (agent) Never change a run session's permissions, location, parent or agent: OpenCode compares them with the owner's and refuses the run on a retry.
- (agent) Routines stay separate. They support worktrees, `--pre-run`, `--notify-only` and primary-only agents, and outlive the session that made them.
- (agent) Known limit: the run's Discord instructions arrive with its second step. A run that ends in one step never reads them.
- (agent, after the oracle review) Setup order is instructions, marker, binding. A failed setup restores the old metadata, so the next connect tries again. A run that failed while the bot was away shows its error in the replay and wakes the coordinator.
- User, 2026-12-26: "we need to log automation triggers in discord" and "lets use same unicode char as file edits for this". Every automation prompt shows `◼︎ automation *name* triggered by server/event`, the event title, its short fields, and the start of the prompt (`formatAutomation` in `format-parts.ts`), in new and existing threads.
- (agent) The event data comes from outside: Discord shows it without markdown, links or mentions, and skips IDs, long texts and nested data.
- User, 2026-12-26: "each line should have a unicode char". The detail lines start with `┣`, the last with `┗`, and stay under about 70 characters, because a wrapped line has no glyph.
