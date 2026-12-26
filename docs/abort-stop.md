---
title: Abort handling and the December 15 incident
description: Recorded evidence, stop ownership, and regression coverage for Kimaki abort.
---

# Abort handling

**`session.interrupt` stops one execution.** It acknowledges before cleanup ends. Detached jobs and subagents can still run and send notices that wake the session.

`kimaki/src/abort.ts` owns the stronger stop used by `/abort` and `kimaki session abort`:

1. Interrupt the target immediately, then clear queued prompts and pending UI.
2. Discover descendants through paginated OpenCode session queries.
3. Cancel background jobs and interrupt descendants until OpenCode reports no active executions or cleanup.
4. Remove shells whose `metadata.sessionID` belongs to the target tree, in every loaded location: a shell stays in the folder it started in after the session moves.
5. Clear completion notices and recheck jobs, inboxes, and active executions in that order. Kimaki notes stay: synthetic items with a `kimaki-*` source (coordinator history) and `--notify-only` prompts (`metadata.note`). They come from independent work and wait for the next run.

A btw deleted in OpenCode keeps its Kimaki binding. Its interrupt fails with `SessionNotFoundError`, so abort leaves it out of the stop instead of failing the whole tree.
6. Confirm the stop only when the tree is idle. Report an incomplete stop on error or timeout.

Slash abort includes the root and all bound btws, including idle btws with detached work. CLI abort of a btw includes only that btw and its descendants. A fork in another thread, an automation run with its own thread, and an unrelated session in the same folder are outside the stop scope.

Kimaki supports OpenCode **2.5.0** and later, the lowest release tested successfully. The client, plugin and test binary use 2.6.7. Releases 2.4.0 and 2.4.5 expose the job API but fail the detached Code Mode cancellation regression. Stable services must use 2.5.0 or later.

The installed service binary `0.0.0-dev-1441` passes all four abort regressions in an isolated service. The installed PATH CLI is 2.4.5: update it before Kimaki needs to start a new stable service. No live service was upgraded or restarted for this verification.

The dependency update also changes native subagents to always run in the background. Tests still verify child tool execution, permission approval, question restrictions, completion notices, and parent resumption. Catalog readiness now waits for published plugin activation rather than `model.default`, which no longer waits for catalogs.

## Incident evidence

**Thread:** `1582080213326635018`. **Root:** `ses_d8a7f05e1ffeaT4lj3qJTO89ta`.

Read from the recorded JSONL, Discord's stored command replies, the Kimaki log, and the live service registration on December 15, 2026. The incident service was `0.0.0-dev-1441`.

All times below are UTC:

| Time | Recorded observation |
| --- | --- |
| 22:34:54 | Fable child `ses_d8427d1acffezNPpNsrNahdBKk` starts. |
| 22:35:13.908 | Discord posts the first `Request **aborted**` acknowledgement, message `1582526476459180143`. |
| 22:35:14.216 | JSONL records shell job `sh_27bd405f10017raikTg1bwVPmp` with error status. |
| 22:35:14.221 | Code Mode job `cm_27bd3fe280014Ygz8ikMf3kEHs` has error status. Its error notice `msg_27bd3fe2a001siMy4q8FfWweCn` enters the root inbox. |
| 22:35:14.243 | Kimaki logs the root execution interrupted. |
| 22:35:14.255 | Kimaki logs a new root execution. The late Code Mode error notice is delivered. |
| 22:35:29.129 | Discord posts the second abort acknowledgement, message `1582526540300816427`. |
| 22:35:29.772 | Discord posts the tool line “Read remaining browser rules and create draft session”. |
| 22:35:29.908 | Kimaki logs the second execution interrupted. No further root execution starts until new user input. |
| 22:36:11 | The user sends the drafting request again. A new execution starts. |
| 22:36:30 | The user sends “stop”. Kimaki steers the root, so a new model turn handles that message. |
| 22:36:37 | The model calls `cancel`. The Fable child's interruption is recorded here, not at either slash abort. |
| 22:37:11 | The user sends “continue”. The next turn resumes the Fable child and drafts the tweets. |

The late Code Mode notice identifies job `cm_27bd3fe280014Ygz8ikMf3kEHs` and reports `Shell.NotFoundError` from its Midjourney shell call. This notice, not another user prompt, restarts the root after the first abort.

The ordering points to the old abort's shell removal causing that error while the owning Code Mode job still waited. There is no shell-removal request trace, so that part is an inference. The notice and resulting restart are recorded directly.

**Two separate faults explain the appearance of continued work:** abort left background work alive, and it confirmed success before interruption cleanup settled. The later explicit “continue” is new authorized input, not a failed abort.

Reproduce the evidence export without changing the session:

```sh
kimaki session events 1582080213326635018 > ./tmp/abort-events.jsonl
kimaki session read 1582080213326635018 --full > ./tmp/abort-session.md
```

## Validation and limits

`kimaki/src/abort-background.e2e.test.ts` uses an isolated OpenCode service and Discord digital twin. A controlled HTTP request keeps a Code Mode job alive without a timer. The regression fails on the previous abort because the job remains running after the acknowledgement.

Coverage includes detached completion, a background child missing from the rendered view, unrelated work in the same folder, scoped CLI btw abort, slash abort of an idle btw's shell, and repeated abort. Existing interrupt, shell, queue, and coordinator tests cover foreground turns and queued prompts.

The drain checks `session.active()` instead of awaiting `session.wait()`. Native wait follows successor executions too. A cancellation notice can start a successor during cleanup and keep wait blocked before the next interrupt. Active includes cleanup, so the drain can keep interrupting while it waits for the tree to settle.

**A stop does not undo completed side effects.** Cancellation notices can briefly start an execution while cleanup is in progress. Abort drains those executions before it confirms success. Discord can still deliver output already queued before the stop. Independent threads, recurring routines, and work submitted after the acknowledgement remain independent.

If the service disconnects or cleanup exceeds 30 seconds, Kimaki reports an incomplete stop. It does not claim that all work stopped. `kimaki session abort` waits 40 seconds, so that reason reaches the CLI before its own request timeout.
