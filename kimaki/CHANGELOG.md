# Changelog

## 1.14.0

1. **Every OpenCode automation run gets its own Discord thread.** An automation starts an agent on an MCP event (for example a new Strada error) or on a timer. Ask for one in any session:

   ```
   Watch new Strada errors of my-app. For each one, find the root cause and mention me when it needs a fix.
   ```

   Every run that starts a subagent now opens its own thread in the channel and shows what triggered it. Before, only its tool lines showed in the thread of the session that made the automation, and its answer never showed.

   ```
   -# ◼︎ automation *Strada errors* triggered by strada/issue.alert
   -# ┣ **New issue: TypeError in checkout**
   -# ┣ project: my-app ⋅ reason: first_seen ⋅ exception type: TypeError
   -# ┣ count: 3
   -# ┗ prompt: Find the root cause...
   ```

   - Reply in the thread to continue the run. `/abort` in it stops only that run, and `/abort` in the thread that made the automation leaves its runs alone.
   - You are not added to every thread: the agent mentions you when something matters. When a run waits for a permission or a question, Kimaki adds you.
   - An automation without a subagent target runs in its session, which now shows the same trigger lines before the answer.
   - Runs that started while Kimaki was stopped get their threads on the next start (last 24 hours, 5 newest per automation).
   - Kimaki pauses an automation that starts more than 10 runs in 10 minutes and tells you.
   - In a coordinator channel a failed run wakes the coordinator, a successful one does not.

   Automations made in a session outside Kimaki get no thread. Docs: https://kimaki.dev/docs/features/automations

2. **Kimaki markup looks clean in other OpenCode clients** (TUI, desktop, web, iOS). They show the same session text, and the old XML-like tags showed as raw text, or in the desktop app hid the callout text completely.

   | Markup | Before | Now |
   | --- | --- | --- |
   | callout | `<callout accent="#f59e0b">…</callout>` | GitHub alert `> [!WARNING]` |
   | coordinator reply target | `<reply-to message-id="1490"/>` | `[//]: # (reply-to 1490)` |
   | coordinator has nothing to say | `IDLE` | `[//]: # (idle)` |

   ```md
   [//]: # (reply-to 1490)

   Fixed the login test.

   > [!WARNING]
   > `pnpm test` still fails in `auth.e2e.test.ts`.
   ```

   - Callouts are GitHub alerts. Discord still shows an accented container: `[!NOTE]` blue, `[!TIP]` green, `[!IMPORTANT]` purple, `[!WARNING]` amber, `[!CAUTION]` red. Tables and code blocks work inside, with `>` on every line.
   - `[//]: # (...)` is a markdown comment: OpenCode clients render nothing for it, and Kimaki removes it before posting to Discord.
   - The old forms still work, so existing sessions keep rendering correctly. Replaying a coordinator session (`/resume`, `/fork`) no longer posts its `IDLE` answers.

3. **Queue status shows as reactions on your message instead of extra messages.**

   | Reaction | Meaning |
   | --- | --- |
   | ⏳ | waits in the queue |
   | 🗑️ | removed with `/clear-queue` or `/abort` |
   | 🔒 | you edited a message that already ran, the edit was not applied |

   Editing a queued message still replaces its queued text (it moves to the end of the queue), now silently. When a queued message starts, the ⏳ goes and Kimaki replies `-# Queued message sent` to it, so it is clear where the answer starts. Prompts queued from `kimaki send`, routines or the OpenCode TUI post their text once, and the reactions and the reply go to that message.

4. **A question that blocks a queued message expires after 10 minutes.** The agent's `question` tool stops the run until someone answers, so a message queued with `/queue` or `. queue` never ran while a question waited. Now:

   ```
   **Color**
   Which color do you prefer?
   ✗ _expired after 10 minutes: a queued message runs instead_
   ↳ -# Queued message sent
   working on the queued message
   ```

   The queued message runs in the same run, and the agent reads that the question expired. A question with nothing queued still waits for your answer. Meanwhile Kimaki keeps the prompt cache warm, so the queued message reads a warm cache.

5. **`kimaki send --notify-only` works with `--thread` and `--session`**: it adds the prompt to that session as a note without starting a model run.

   ```bash
   kimaki send --thread <thread-id> --prompt 'FYI: docs/plan.md moved to https://gist.github.com/...' --notify-only
   ```

   The note shows in the thread as `» CLI note: ...` and waits in the session inbox. The session reads it at the start of its next run, or at its next step when it is running. A note never makes the session answer it alone. `--model`, `--variant` and `--wait` are rejected with `--notify-only`, and so is a note to a btw session.

6. **The coordinator knows every prompt of its channel's threads**, also the ones it did not send. The first prompt of a thread or fork you start yourself reaches it as a silent `<session-started prompt="other">` note with the prompt text. Later prompts in a worker thread, also from `kimaki send` in another project or a routine, reach it as a silent `<thread-prompt>` note. The notes never wake the coordinator: it reads them with your next message.

7. **`/session-id` shows an Open in OpenCode link** next to the TUI attach command. The link goes to a kimaki.dev page that opens `opencode://session/<id>` in the OpenCode desktop, iOS and Android apps, then closes its tab. It also shows a download link and the `opencode --session` command when the app is missing. The desktop app needs a December 2026 or newer build.

8. **The footer shows the context size in tokens** instead of a percent of the model's window, rounded to the nearest 10k. It now also shows for models without a known context limit.

   ```
   -# *fix-login ⋅ 2m 30s ⋅ 71% ⋅ claude-opus-4-6*        <- before
   -# *fix-login ⋅ 2m 30s ⋅ 410k ⋅ claude-opus-4-6*       <- now
   ```

9. **Markdown horizontal rules** (`---`, `***`, `___`) render as native Discord dividers. The text around them stays full width.

10. **A btw reply shows at once.** After a `. btw` or `/btw` question Kimaki posts `-# starting side chat...` as a reply right away, then edits it into the answer. A long answer continues in more replies, and a failure turns it into `✗ btw failed: ...`. A reply to a `/btw` echo sent right after the command now always continues that btw and never interrupts the main session.

11. **Local file links in answers open on GitHub** at the linked checkout's current branch, with the label and line range kept. If Kimaki cannot resolve the file or the GitHub remote, only the label shows.

12. **Sessions are marked read in OpenCode only when Kimaki sent their latest prompt.** You can use Discord and OpenCode on the same session:

    | Latest prompt of the run | OpenCode TUI tabs and app |
    | --- | --- |
    | Discord or Kimaki CLI | read, the answer is already in Discord |
    | OpenCode TUI, app or another client | unread until you open it there |

    This also covers btw sessions, which stayed unread before.

13. **Idle compaction applies only to coordinators.** OpenCode 2.6 caps Claude models at 432k tokens, so they compact on their own near 367k, and Kimaki's 500k idle threshold for other sessions could no longer be reached. Coordinators still compact from 100k tokens when their channel goes idle. To keep the full 1M window for one Claude model, override its limit in your OpenCode config:

    ```json
    { "providers": { "anthropic": { "models": { "claude-opus-5-5": { "limit": { "context": 1000000 } } } } } }
    ```

14. **`/abort` stops all detached work.** It stops the thread's root, its subagents and side chats, cancels background jobs and shells, and drains completion notices before confirming. A late background result no longer restarts work after the stop. `kimaki session abort <btw-session-id>` does the same for that side chat only. Kimaki now requires OpenCode 2.5.0 or later for reliable Code Mode cancellation. If cleanup fails or takes over 30 seconds, Kimaki reports an incomplete stop.

15. **The bot survives network drops and crashes.** A gateway handshake timeout no longer stops the bot with `Opening handshake has timed out`; it keeps reconnecting. When the bot crashes, the `kimaki` command starts it again after 1 second, waiting longer on repeated crashes, up to 60 seconds. A first start that fails (wrong flag, no credentials) still exits.

16. **Fixed a message that got no answer** when you sent it while the agent waited for a question. Since OpenCode 2.6.5 dismissing a question also stops the run, which could drop the new message.

17. **Fixed dropped events after a bot restart** (`dropping N events of thread ... (no project channel)`). Pending questions, permissions and the queue show again in running threads.

18. **Requires `zod` 4.6.6 or newer** and resolves `ws` 8.23 in the lockfile, the first releases patched for two memory exhaustion advisories ([GHSA-mrhx-c7xc-m3w5](https://github.com/advisories/GHSA-mrhx-c7xc-m3w5), [GHSA-37g9-w4hg-h9qr](https://github.com/advisories/GHSA-37g9-w4hg-h9qr)). Kimaki was not reachable through either path. To refresh `ws` in an existing install, reinstall Kimaki.

## 1.13.0

1. **`. btw` now answers in the same thread, as a reply. The old new-thread behavior is `. fork`.**

   End a message with `. btw` (or run `/btw`) and Kimaki forks the session to answer that one question. The answer is a Discord reply to your message, in the same thread (or coordinator channel). The main session keeps running, is never interrupted and never sees it. No new thread is created.

   ```
   you:      why did you pick zod here? btw
   kimaki:   ↳ reply to you: zod gives typed errors and ...      (the btw)
   kimaki:   ... main session output continues ...
   you:      ↳ reply to that answer: and valibot?
   kimaki:   ↳ reply to you: valibot is smaller, but ...         (same btw)
   you:      looks good, continue                                (main session)
   ```

   - **Reply to continue.** Use Discord's reply on any btw message (your question or an answer) and the prompt goes to that btw session, not the main one. A message that replies to nothing still goes to the main session. The binding is stored in SQLite, so it survives a bot restart.
   - **Compact output.** A btw posts only its answer text as replies: no banner, no tool lines, no footer. A failure shows `✗ btw failed: ...`. Questions and permission requests of a btw show with the label `btw`.
   - **`/abort`** stops the main run and every running btw of the thread.
   - **CLI:** `kimaki send --thread <id> --prompt 'why? btw' --wait 60` prints the btw answer. `kimaki send --session <btw session ID>` continues a btw.

   **`. fork`** is what `. btw` used to do: fork the whole context into a new `fork:` thread with your prompt, while the source keeps running. Voice messages can pick either route ("by the way" or "fork this").

   ```
   add a logout test. fork      ──▶  new thread "fork: add a logout test"
   ```

   `btw:` threads are no longer created. Use `. fork` where you used `. btw` before to get a thread.

2. **Agents can ask questions with OpenCode's `question` tool again, but only in top-level sessions.** A thread's own session, a coordinator, a `. fork` thread, a btw or a resumed session can show questions as Discord dropdowns: single choice, multi-select, several questions in one form, and an "Other" answer typed in a modal. Subagents never get the tool, because nobody answers them in Discord. They report open questions to the session that started them.

   ```
   thread session (root)      ──▶ question tool ──▶ Discord dropdowns ──▶ answer
     └─ subagent (child)      ──▶ no question tool
   ```

   Kimaki no longer sets a `question` rule on its sessions, so your OpenCode permission config decides. OpenCode's `build` and `plan` agents allow it. To turn it off, deny it in your config or per session with `kimaki send --permission question:deny`:

   ```jsonc
   // opencode.jsonc
   { "permissions": [{ "action": "question", "resource": "*", "effect": "deny" }] }
   ```

   Before, every Kimaki session had the tool turned off and agents could only offer choices with `kimaki buttons`. Buttons are still the way to offer 1 to 3 next steps at the end of a turn. Sessions created by older Kimaki versions keep their old deny rule.

3. **The coordinator reads a finished thread before it reports on it** when the `<session-finished>` note alone does not explain what the thread was about. It runs `kimaki session read <id>`, and also reads the session that started the thread when relevant, so it does not tell you something based on a guess.

4. **A queued message after a Kimaki update or a `KIMAKI.md` edit no longer starts an extra model turn.** Before, the updated coordinator or worker instructions were queued as their own input, so the session answered them alone before your message. Now that turn gets the updated instructions directly, and the next normal message stores them in the session.

## 1.12.0

1. **Pick the thinking level of a session with `kimaki send --variant`.** Use it alone to keep the model the session would use anyway, or with `--model`. OpenCode's `provider/model#variant` shorthand works too:

   ```bash
   # the channel's model, with the high thinking level
   kimaki send --channel <channel-id> --prompt 'Review this migration' --variant high

   # another model and its thinking level (same as --model openai/gpt-5.4 --variant xhigh)
   kimaki send --channel <channel-id> --prompt 'Review this migration' --model 'openai/gpt-5.4#xhigh'

   # a follow-up: the session keeps the new thinking level for its later turns
   kimaki send --thread <thread-id> --prompt 'Try again, think harder' --variant max
   ```

   - Works for new sessions, follow-ups with `--thread` or `--session`, `. btw` forks (only the fork changes) and routines with `--send-at`. `kimaki routine edit <id> --variant <name>` changes it later, and `kimaki routine list` shows it.
   - With `--agent`, the variant applies to the model that agent brings.
   - An unknown variant fails before the prompt is sent, with the list of the model's variants: `` `openai/gpt-5.4` has no thinking level `max`. Available: `low`, `medium`, `high`, `xhigh` ``.
   - `kimaki channel model provider/model#variant` also accepts the shorthand.

   Fixes #270

2. **Leave a worker thread and the coordinator reports its answers to you.** Kimaki used to remember only that it added you to a thread with `kimaki send --user`, so the coordinator stayed quiet about its answers even after you left it. Now Kimaki asks Discord whether you are still in the thread when each run ends. If you left, the coordinator wakes up and tells you the answer in the channel, with the thread link. `kimaki send --wait` and `kimaki session wait` print the same reminder after the answer.

   The coordinator can also take you out of a thread when you ask it to follow a thread only through the channel:

   ```bash
   kimaki thread remove-user <thread_id> --user <user_id>
   ```

3. **Images uploaded together form one swipeable gallery.** `kimaki upload-to-discord a.png b.png c.png` put each image in its own Media Gallery, so in Discord you had to close one image and tap the next. Now consecutive images and videos share one gallery with one numbered label (`1. a.png · 2. b.png · 3. c.png`), and the Discord viewer swipes between them. Files that are not images still get their own label and card, in argument order.

4. **Better coordinator and sleep habits.**

   - The coordinator does steps that come after workers finish ("commit when done", "then deploy") itself, waiting with `kimaki session wait` in a background shell, instead of pushing them into a running worker. It sends a follow-up only to the thread a message is clearly about, and asks instead of guessing an older thread.
   - Agents use `kimaki sleep` or a background watch command instead of a routine when they only need to check something later in the same session, like a reply or a specific email. Routines stay for recurring work.
   - Before a sleep longer than 45 minutes with a large context (over about 100k tokens), agents run `kimaki session compact` first, then `kimaki sleep`. Shorter sleeps keep the prompt cache warm; longer ones let it expire, so without compaction the wake would write the whole context to the cache again.

5. **Fixed missing `/<agent>-agent`, `/<cmd>-cmd` and `/<skill>-skill` commands**, and the endless `Discord rate limited command creates` warnings. OpenCode unloads the global config location after 60 idle minutes. The next catalog read could come back empty, and Kimaki then deleted every catalog shortcut from Discord. Creating them again used up Discord's limit of 200 command creates per day per guild, so the shortcuts never came back. Kimaki now skips a catalog with no primary agent and waits for the next catalog event. Missing commands come back as Discord's daily budget refills.

6. **A thread whose OpenCode session no longer exists continues in a new session.** When OpenCode lost a session (its data folder was reset, for example a Docker or Fly container without a persistent volume, or the session was deleted), every message in that thread failed with `OpenCode read session directory failed: Session not found`. Now the next message starts a new session in the same thread and posts:

   ```
   -# Session ses_... no longer exists in OpenCode. Continuing in a new session.
   ```

   The new session gets the path of the old session's transcript (`<dataDir>/transcripts/<session id>.md`), so the agent can read the earlier messages when you refer to them.

7. **A worker's completion note no longer races automatic compaction.** Kimaki keeps the coordinator warm while it delivers the note, so the report in the channel is not lost or delayed.

## 1.11.0

1. **Coordinator answers are Discord replies to the message they answer.** In a coordinator channel the answers of many requests interleave: a worker report can arrive after you sent other messages. Now the model starts each answer with a tag on its own line, and Kimaki hides the tag and posts the text as a reply to that message:

   ```
   <reply-to message-id="1490"/>

   Fixed in #fix-flaky-login: the test now waits for the session cookie.
   ```

   One text can answer several requests: each tag at the start of a line begins a new reply.

   - Every text without a tag replies to the message that started the turn, also text written after a tool call. A report after a wake has no such message.
   - A tag inside a code block, or after other text on its line, stays as written.
   - A long answer split into several Discord messages replies only with its first message.
   - A tag with an ID that is not a Discord message ID (a `kimaki send` prompt) is removed, and the default reply applies.
   - A reply with only `IDLE` or nothing after the tag posts nothing.

   The coordinator instructions are also reorganized into numbered sections with more examples. Running coordinators learn the tag at their next prompt.

2. **The coordinator no longer wakes up for answers you already saw.** When a thread you follow finishes, or a run the coordinator did not prompt ends (a message you wrote in a worker thread, another thread of the channel, a routine), the `<session-finished>` note is now silent. It waits in the coordinator's inbox and reaches its history with your next message. These wakes almost always ended in `IDLE`, so each one was a paid generation for nothing.

   | run ends | before | now |
   | --- | --- | --- |
   | coordinator prompted it, you do not follow the thread | wakes | wakes |
   | coordinator prompted it, you follow the thread | wakes | silent note with the answer |
   | you or a routine prompted it | wakes | silent note |
   | run failed with an error | wakes | wakes |

3. **Agents see real times and how full a session is**, so they can tell when a follow-up would hit a cold, expensive prompt cache.

   - Every Kimaki user message carries the local time it was sent, instead of the time since the last reply:

     ```
     [sent at 2026-12-03T18:42+01:00]
     ```

   - `<session-finished>` notes show the context size against the model's limit and when the run ended:

     ```
     <session-finished ... context="162k / 1M tokens" duration="2m 5s" ended="2026-12-03T18:42+01:00" ...>
     ```

   - `kimaki session read` shows the last active time in the local timezone.

   The coordinator starts a new worker instead of continuing one that is idle for more than 10 minutes with over 400k tokens, or close to its context limit. The times live in message text, never in the system prompt, so the prompt cache stays stable.

4. **A deleted project channel is replaced instead of failing** with `Discord fetch channel ... failed`. Kimaki creates a new channel for the same folder in this machine's `Kimaki <machine>` category and moves the channel's model, agent, verbosity, coordinator, worktree and mention settings and its routines to it. This applies to `kimaki session resume <id>`, `kimaki send --project <dir>`, `kimaki send --channel <id>` (also scheduled routine runs), and `kimaki worktree ...` / `kimaki channel ...` without `--channel`. Fixes #268

5. **Sessions whose working directory was deleted work again.** When a worktree was removed by another session or by hand, every message and slash command in that thread failed with `OpenCode integration.list failed: Location not found`. Now Kimaki moves the session back to the channel's project folder on the next message or command and posts `-# Working directory changed to ...`.

6. **`/fork` lists past user messages newest first.** The picker shows the 25 most recent user messages, latest at the top, so recent turns of a long session are always there. The `1.`, `2.` prefixes are gone. Fixes #267
## 1.10.0

1. **The coordinator no longer repeats answers you already read.** When it starts a worker with `kimaki send --user`, or sends a follow-up to a thread you started, you follow that thread in your sidebar and read its answer there. The coordinator still gets the answer to check it and plan the next step, marked with a `<shown-to-user>` block. It now stays quiet in the channel, or posts one short line with the thread link when it adds something new. `kimaki send --wait` and `kimaki session wait` print the same block after the answer of a thread you follow.

2. **The coordinator no longer starts the same worker twice.** A message you send in a coordinator channel interrupts its running `kimaki send`, so the new thread in the command output was lost and the coordinator sent the task again. It now gets every thread it starts as a silent `<session-started>` note, also after an interrupt, and sends your new message to that thread as a follow-up.

3. **`q` is a short alias of the `queue` suffix.** End a message with `. q`, `! Q` or `q` on its own last line to queue it after the current run. `btw q` forks like `btw queue`. Case does not matter, and a word that only ends in q, like `faq`, does not match:

   ```bash
   kimaki send --thread <thread_id> --prompt 'Run the tests after your current work. q'
   ```

4. **`/agent` takes the agent as an inline option** with autocomplete, so picking an agent is one step. In a thread it switches the session agent; in a project channel it sets the agent for new sessions:

   ```
   /agent name:plan
   ```

5. **`/clear-queue` and `/abort` list every queued message they removed.** Before, the reply only gave a count, so an older queued message could be removed without notice:

   ```
   -# Cleared 2 queued messages
   -# » Also add the app icon to the headline
   -# » Make the left mascot smaller
   ```

   `kimaki session queue clear` and `kimaki session abort` return the removed texts in `cleared` (an array, before a number).

6. **The footer counts background shells started inside Code Mode scripts.** When a `tools.shell` call in an `execute` script outlives its timeout and moves to the background, the footer now shows it:

   ```
   -# *main ⋅ 2s ⋅ claude-opus-5-5#high ⋅ 1 bg shell*
   ```

7. **`kimaki buttons` and `kimaki upload-request` work from Code Mode again.** Newer OpenCode versions give each call inside `execute` its own call ID, and the commands failed after 10 seconds with `No running shell call observed`. The buttons now appear right after the `execute` line.

## 1.9.0

1. **The coordinator knows what you write in worker threads.** Each message you send directly in a worker thread reaches the coordinator at once as a silent `<thread-prompt>` note that names the thread and session. It does not make the coordinator reply, and steers that interrupt each other are no longer lost. Every finished or failed thread run now wakes the coordinator. Runs it did not start come with a short note and no answer, which keeps its context small: it reads the session when it needs the result, and continues the work after an error.

2. **The footer shows background work that is still running.** When a turn ends while background shells or tasks run, the footer counts them. Counts of zero are left out. The context percent shows again when the bot's model catalog has no context limit for the model, because Kimaki asks OpenCode again before posting the footer:

   ```
   -# *fix-login ⋅ 2m 30s ⋅ 71% ⋅ claude-opus-4-6 ⋅ 2 bg shells ⋅ 1 bg task*
   ```

3. **`kimaki session wait` waits for background shells.** It keeps waiting while a session or one of its subagents has a running background shell, even after the model turn ends. `kimaki session list --active` also lists these sessions and their parents. Shell ownership comes from OpenCode, so unrelated work in the same folder does not block a wait.

4. **Code Mode works in Discord.** OpenCode 2 agents can run many tools from one JavaScript script with `execute`. Kimaki now shows the whole script as one line with the `description` the agent writes, like a shell command, instead of one line per inner call:

   ```
   -# ┣ execute _Look up models and MCP resources_
   ```

   A failure line shows only when the script throws. `kimaki buttons` and `kimaki upload-request` also work from `tools.shell(...)` inside `execute`. Before, they failed with `No running shell call observed` after a 10 second wait.

5. **`kimaki buttons` and `kimaki sleep` tell the agent if its answer reached Discord.** Some providers record text written before the command as hidden reasoning, so Discord showed only the buttons. Both commands now say whether the turn has shown any text, and ask for the full answer when it has not.

6. **`/new-session` opens the thread at once.** Kimaki creates and links the Discord thread without waiting for OpenCode. Messages you send while the session starts are handled when it is ready. Agents also get a short, specific thread title with `kimaki session title`.

7. **Grok is easier to find in `/login`.** It shows as **xAI (Grok)**, with the login methods OpenCode provides, including **SuperGrok Subscription** on OpenCode versions that support it. The first page of providers follows current OpenRouter usage rankings.

8. **Agents reply with a neutral style.** The system prompt asks for concise, clear and direct answers whose length fits the request, instead of strict rules for the fewest words and 2-line paragraphs.

## 1.8.0

Kimaki now requires **OpenCode 2.0.29 or later**.

1. **Manage MCP servers from Discord.** Run `/mcp` in a project channel or session thread to connect, disconnect, or retry a server. The change applies to the session's folder, including a worktree, and does not edit `opencode.json`. See [MCP setup](https://kimaki.dev/docs/configuration/mcp).

2. **Set instructions for your Discord sessions.** Put `KIMAKI.md` in your Kimaki data folder to give all Kimaki sessions the same instructions. Put coordinator-only instructions in `KIMAKI_COORDINATOR.md`. Edits reach existing sessions on the next message without clearing the prompt cache.

   ```bash
   echo 'Always reply in Italian.' > ~/.kimaki/KIMAKI.md
   ```

3. **Put recently used project channels first.** Start Kimaki with `kimaki --sort-channels`. A message or slash command in a project channel or one of its threads moves that channel to the top of this machine's category. The option is off by default.

4. **See saved logins and sign in from another device.** An owner or administrator can run `/accounts` to see the active login, known email addresses, and expired tokens or fallback blocks. `/login` puts popular providers first. For **Sign in with ChatGPT** on another device, copy the URL of the failed `127.0.0.1` page and choose **Paste redirect URL**.

5. **Retry voice messages without recording them again.** Kimaki retries temporary transcription failures and shows when it will try again. If it gives up, click **Retry**. If the bot was offline and never replied, reply `retranscribe` to the original voice message. Discord now shows its inline player for audio sent with `kimaki upload-to-discord`.

6. **Large idle sessions use less prompt cache.** Kimaki compacts sessions over 500k tokens, including workers, before their prompt cache expires. Coordinators still compact from 100k tokens. If OpenCode's `warming` is on, Kimaki waits for it to end. Active sessions and sessions started in the OpenCode TUI are not compacted by Kimaki.

7. **Claude Pro and Max send less data.** Kimaki compresses requests with gzip and uploads each image or PDF once until the upload expires. Later requests reference the file instead of sending it again. API key connections and custom base URLs are unchanged.

8. **Slash commands survive restarts.** Kimaki waits for OpenCode plugins to load before reading the catalog. It only writes changed commands to Discord, and a Discord rate limit no longer blocks startup.

9. **Discord notices no longer look like agent replies.** Fork notices, status messages, and errors use small subtext. The agent's reply stays full-width.

10. **Diagnose prompts that did not run.** Kimaki reports OpenCode plugin failures even after the plugin was previously active. `kimaki.log` records up to 4,000 characters of each incoming prompt so you can recover it if a session fails to start. Check the log for private prompt text before sharing it.

Thanks @Xipzer for `retranscribe`.

Fixes https://github.com/remorses/kimaki/issues/259

Closes https://github.com/remorses/kimaki/issues/263

## 1.7.1

1. **New worktrees start much faster.** Kimaki no longer installs dependencies when it creates a worktree (`/new-worktree`, `kimaki send --worktree`, automatic worktrees), so a slow or failed install no longer blocks the session. Submodules are still initialized. Sessions that run in a worktree get a short instruction to install dependencies and build what is needed before they run scripts, builds or tests.

2. **`/<agent>-agent` without a prompt switches the coordinator's agent** in a coordinator channel, instead of starting a new empty thread. With a prompt it still starts a new thread with that agent, and the coordinator keeps its own agent and model:

   ```
   /thinker-agent                      switches the coordinator to thinker
   /thinker-agent prompt:fix the bug   starts a new thread with thinker
   ```

## 1.7.0

1. **`/btw` takes an optional `agent` option** with autocomplete of the project's agents. The forked session answers with that agent; without it the fork keeps the source session's agent. An unknown agent fails before the `btw:` thread is created.

2. **The footer shows the model variant (thinking level)** as `modelid#variant`. Sessions without a variant keep the plain model ID:

   ```
   -# *fix-login ⋅ 2m 30s ⋅ 71% ⋅ claude-opus-4-6#high*
   ```

3. **Coordinator workers use the coordinator's own agent**, so they run on the same model as the coordinator. It no longer picks a stronger or cheaper agent by task difficulty. Forks (`. btw`) and follow-ups keep the agent and model of their thread. A different agent or model is used only when you name one.

4. **Multi-paragraph quotes render as one quote block.** Discord shows an empty `>` line as a literal `>` that breaks the quote, so Kimaki now drops blank lines inside quotes. This applies to model output and to prompts Kimaki posts in a thread (`kimaki send`, routines, TUI prompts):

   ```md
   > first paragraph
   >
   > second paragraph
   ```

   now posts as:

   ```md
   > first paragraph
   > second paragraph
   ```

5. **Voice calls and ChatGPT transcription skip "ChatGPT token sharing" logins.** OpenAI rejects them with `401 rejected_by_access_enforcement` on GPT-Live and dictation, so Kimaki uses only a Codex login of OpenCode (`chatgpt-browser` or `chatgpt-headless`). An expired Codex login no longer hides a valid one, and the voice call error says which login to add:

   ```bash
   kimaki login openai --method chatgpt-browser
   ```

## 1.6.0

1. **`KIMAKI_WHISPER_TIMEOUT` for slow local Whisper servers.** The 2 minute transcription limit is too short for long voice messages on CPU-only hardware. Raise it in seconds; it applies only when `KIMAKI_WHISPER_URL` is set and the default is unchanged:

   ```bash
   KIMAKI_WHISPER_URL=http://127.0.0.1:8000/v1 KIMAKI_WHISPER_TIMEOUT=600 kimaki
   ```

2. **`/<agent>-agent` without a prompt starts a new thread in a coordinator channel.** Before, it switched the coordinator session to that agent, so the next channel message ran the coordinator on the wrong agent. Now the thread waits for your first message and the coordinator keeps its own agent and model:

   ```
   /thinker-agent              ─▶ new thread "Send a message to start working." (thinker agent)
   /thinker-agent prompt:...   ─▶ new thread that runs the prompt (thinker agent)
   ```

   Inside a thread, and in channels with coordinator mode off, the command works as before.

3. **Renaming a thread in Discord no longer prompts the agent.** Discord posts a system message with only the new name, and Kimaki sent it to the agent as user text. Now system messages (renames, pins, member joins, boosts) never become prompts, and a rename sets the OpenCode session title:

   ```
   rename thread in Discord ─▶ CHANNEL_NAME_CHANGE message ─▶ session.update({ title })   (no prompt)
   ```

## 1.5.0

1. **Coordinator channels, on by default.** A project channel is now a chat with one long coordinator session: you write in the channel, it answers in the channel, and it starts a worker thread for each piece of work.

   ```
   #my-app
     you: fix the flaky login test
     (thread "Fix flaky login test" starts)
     Fixed in #fix-flaky-login-test: the test now awaits the session cookie.
   ```

   Turn it off for one channel with `/toggle-coordinator` (the choice is saved), or for every channel without its own choice:

   ```bash
   kimaki --coordinator false
   ```

   - Workers start silently. When a run the coordinator prompted ends, its answer wakes the coordinator, which reports the outcome with the thread link and the critique diff URLs. It reviews each diff (`<critique url>.patch`) before it reports.
   - Every `kimaki send` of the coordinator waits up to 5 seconds, so quick runs are reported at once. It speaks before a run ends only for an answer, a decision or a blocker. A turn with nothing for you answers `IDLE`, which Kimaki hides with no footer.
   - The channel shows the typing indicator while any of its worker threads runs.
   - The coordinator keeps its prompt cache warm while it or a worker runs (at most 1.5 hours after its last turn), and is compacted while still warm once its context passes 100k tokens. New coordinator and worker instructions reach existing sessions after an upgrade, without breaking the cache.
   - It reads the repo itself and delegates edits, builds, tests and long research to visible worker threads. Worker prompts quote your words verbatim. Project memory lives in a tracked `MEMORY.md`.
   - When you write in a worker thread yourself, the coordinator is not woken; it gets a silent note it reads at your next message.
   - An agent pick in the channel (`/<agent>-agent` with a prompt, or a voice message naming an agent) starts a new thread with that agent. The coordinator keeps its own agent and model; change it with `/agent`, `/model` or `/<agent>-agent` without a prompt.
   - `/reset-coordinator` starts a fresh coordinator at the next message. The old session stays in OpenCode.
   - Your first answer to each message is a Discord reply to it (no ping), so you can see where each answer starts.
   - Onboarding answers in the `#kimaki` channel instead of a thread.

2. **Diagrams as images.** Agents draw diagrams with the new `kimaki diagram` command instead of ASCII art, then post the PNG with `kimaki upload-to-discord`:

   ```bash
   kimaki diagram flow.mmd -o flow.png
   kimaki diagram flow.mmd -o flow.png --dark
   ```

   It renders Mermaid (flowchart, sequence, state, ER, gitGraph, mindmap, charts and more) locally in Node with [pele](https://pele.run) and resvg, no browser needed. Diagrams are light by default with color classes like `:::blue`, and Kimaki picks the layout closest to square so Discord does not shrink the text. The `--disable-prompt` section `ascii-diagrams` is now called `diagrams`.

3. **Local Whisper transcription.** Set `KIMAKI_WHISPER_URL` and voice messages go to your own Whisper server instead of a cloud provider:

   ```bash
   KIMAKI_WHISPER_URL=http://127.0.0.1:8000/v1 kimaki
   ```

   Any server with the standard `/v1/audio/transcriptions` API works (speaches, faster-whisper-server, whisper.cpp server, LocalAI). When the URL is set it is the only transcriber, so audio never goes to a cloud provider. Optional: `KIMAKI_WHISPER_MODEL` (default `whisper-1`) and `KIMAKI_WHISPER_API_KEY`. Contributed by [@Xipzer](https://github.com/Xipzer) in #248.

4. **`kimaki session wait` takes many sessions and says why each one returned.**

   ```bash
   kimaki session wait ses_abc 1495130000000000000 https://discord.com/channels/<guild>/<thread>

   # wait for every other running session, in every project
   kimaki session wait $(kimaki session list --all --active | awk '{print $1}')
   ```

   Each session starts with a header line, so agents no longer treat a paused session as done:

   ```
   === ses_abc finished its run ===
   === ses_def is paused: it waits for the user to answer a question, so its work is not done ===
   === ses_ghi is paused: it showed buttons (Commit, Discard) and waits for the user to click one, so its work may not be done ===
   ```

   With `--timeout`, sessions that still run get an `is still running after 30m` header and the command exits 1.

5. **`kimaki send --wait` takes an optional number of seconds.** Bare `--wait` works like before (up to 1 day).

   ```bash
   kimaki send --thread <thread_id> --prompt 'Did the tests pass?' --wait 5
   # still running: === ses_abc is still running after 5s. Run kimaki session wait ses_abc to wait for the rest ===
   ```

6. **New `kimaki session compact [id]`**, so agents can compact a session like `/compact`. It runs after the current turn ends.

   ```bash
   kimaki session compact              # the calling session
   kimaki session compact <thread ID>  # another thread
   ```

7. **Context size and run time of sessions.** `kimaki session read` prints a usage line, and agents use it to start a fresh session instead of waking a cold long one (more than 400k tokens and idle for over 10 minutes):

   ```
   context: 412k tokens, last run took 12m 30s, last active 23m ago (2026-10-31T10:00:00.000Z)
   ```

   `kimaki session read` now prints only prompts and final answers. Use `--full` for every tool call, or `--thinking` for tool calls and reasoning. Agents read Discord session links with `--thinking`.

8. **`/context-usage` shows whether the session is still working**, from OpenCode's message timestamps:

   ```
   **Status:** running for 4m 12s, running shell for 3m 50s
   **Last activity:** 3m 50s ago, shell
   ```

9. **`/new-session` no longer needs a prompt.** Without one it creates an empty thread; your first message there starts the session with the agent picked in the command. The agent renames the thread on its first turn.

   ```
   /new-session agent:plan
   ```

10. **The model knows how much time passed** since its last reply. Prompts after an assistant reply reach the model with a note like `[2h 5m since your last message]`. The gap is stored in the prompt metadata, so the prompt cache keeps hitting and the TUI shows the clean prompt.

11. **New `kimaki -V` / `kimaki --version`.**

12. **New `--no-autostart` flag, and no more stray autostart Terminal windows.** The plugin now opens `autostart.command` only when the bot port refuses a TCP connection, so a busy bot no longer counts as missing. Bots run by launchd, systemd or pm2 can turn autostart off:

    ```bash
    kimaki --no-autostart
    ```

13. **Sleeping sessions.**
    - A `kimaki sleep` of 45 minutes or less keeps the prompt cache warm until the wake (one keep-alive request every 4 minutes), so the wake reads the cache instead of writing it again.
    - When an agent needs you to do something outside the chat (a sudo or permission dialog, a login), it asks, sleeps 5 minutes and checks again, so the work continues even if you forget to reply.
    - Agents no longer lose their answer when a turn ends with `kimaki sleep` or `kimaki buttons`: they run the command first and write the answer right after it.

14. **More concise replies.** Agents lead with the answer and write short, plain, complete sentences instead of fragments and "label: value" lines. After creating or editing a routine, the agent quotes its exact prompt with the schedule, agent and model.

15. **Shorter footers.** The branch shows only when it is not the repo's default branch, the folder only when the session works outside the channel's project folder, and the agent only when it differs from the channel's default agent. Turns that posted nothing visible get no footer.

    ```
    -# *kimakivoice ⋅ main ⋅ 2m 30s ⋅ 71% ⋅ claude-opus-5-5 ⋅ opus*   <- before
    -# *2m 30s ⋅ 71% ⋅ claude-opus-5-5*                               <- now, on main
    -# *kimaki-fix-login ⋅ fix-login ⋅ 40s ⋅ 12% ⋅ claude-opus-5-5 ⋅ plan*   <- worktree on another agent
    ```

16. **Prompts in threads are grey subtext and shown in full.** `kimaki send` prompts, follow-ups sent with `kimaki send --thread`, routines, TUI prompts, voice transcriptions and slash command prompts show as `-# » **CLI:** ...`. Long prompts and voice transcripts are split into several messages instead of being cut at 1900 characters (voice part by [@Xipzer](https://github.com/Xipzer) in #250). Queued prompts are shown once: when one starts, Kimaki replies `Queued message sent` to it instead of posting its text again.

17. **Model and agent switches show in the thread**, for example `-# Switched model to Claude Opus 5.5 (high)`. A session also keeps the model picked with `/model` when a message names its current agent again (#249 by [@Xipzer](https://github.com/Xipzer)).

18. **Quieter status lines.** After an automatic compaction the thread shows `context compacted to 179k tokens (18%)`. `prompt cache miss` shows only when a step wrote at least 50% of its prompt to the cache. Status lines no longer start with ⬦.

19. **Discord media links show their preview** (`cdn.discordapp.com`, `media.discordapp.net`), for example an image uploaded in another thread.

20. **`kimaki send` starts sessions about 3x faster**: the model starts right after the thread exists, while member adds and the prompt line are posted in the background.

21. **`kimaki session list --active` includes sessions in linked worktrees** of the same project.

22. **A stuck voice transcription no longer blocks the thread.** It gives up after 2 minutes (attachment downloads after 1 minute) and shows the error.

23. **The `kimaki` command keeps working in agent shells after a Node upgrade** (`brew upgrade node`): the shim uses the `node` on `PATH` instead of a versioned Cellar path.

24. **Windows agent shells work** in PowerShell, cmd.exe and Git Bash: env vars instead of a POSIX `export` prefix, a Git Bash `kimaki` script, and double quotes in `kimaki.cmd`.

## 1.4.0

1. **New `--disable-prompt <section>` flag** removes static parts of the Kimaki system prompt from new sessions. Repeat the flag or pass a comma separated list:

   ```bash
   kimaki --disable-prompt critique-diffs --disable-prompt discord-callouts
   kimaki --disable-prompt markdown-formatting,ascii-diagrams,search-result-urls
   ```

   Sections: `discord-permissions`, `kimaki-debugging`, `file-upload-requests`, `action-buttons`, `session-sleep`, `session-abort`, `cross-project-commands`, `waiting-sessions`, `critique-diffs`, `markdown-formatting`, `discord-callouts`, `search-result-urls`, `ascii-diagrams`. `kimaki --help` lists them. Use it to drop rules you replace with your own AGENTS.md, for example a different diff tool than critique. Existing sessions keep their prompt.

   The tunnel hint moves out of the system prompt into the `kimaki-tunnel` skill description, so `--disable-skills kimaki-tunnel` now removes all tunnel instructions.

2. **Removed the `kimaki --message-tool` mode** added in 1.3.0. Agents no longer get a `send_message` tool, and Discord shows the agent's normal text replies again. Remove `--message-tool` from your start command.

3. **`kimaki tunnel` works with Vite without `server.allowedHosts`.** Requests now go through a small loopback proxy that sets `Host: localhost:<port>`, like traforo did. Vite HMR WebSockets go through the proxy too. The public host is still available to the app:

   ```
   Host:              localhost:5173
   X-Forwarded-Host:  my-app.<id>.opentunnel.xyz
   X-Forwarded-Proto: https
   ```

   You can remove `allowedHosts: ['.opentunnel.xyz']` from your Vite config.

4. **`kimaki tunnel` accepts traforo-style tunnel IDs and fails fast on conflicts.**
   - `-t` names and tuistory session IDs map to a valid subdomain. `-t My_App` gives `https://my-app.<id>.opentunnel.xyz`, so a tuistory session like `Holocron_Dev` keeps `holocron-dev` across restarts.
   - `-t <id>` fails at once when another process already serves that ID, instead of waiting 60 seconds.
   - `--kill` works on Windows (`netstat`).
   - Agents are told to validate with the `Local:` URL, which is much faster than the tunnel URL.

5. **Searchable transcripts hold more of each session** (`<data-dir>/transcripts/<session id>.md`): thinking text, tool inputs up to 5000 chars, and readable compaction summaries, synthetic and system messages. Tool outputs stay out. Rewrite old transcripts once:

   ```bash
   kimaki session sync --all --rebuild
   ```

6. **Fewer prompt cache misses.** Compaction and OpenCode `warming` requests now get the same prompt changes as normal turns. You can enable session warming in `opencode.json` to keep the Anthropic cache alive between messages:

   ```json
   { "warming": { "duration": "30 minutes" } }
   ```

7. **Blockquotes with empty lines stay one quote in Discord**, instead of showing literal `>` characters between quote blocks.

## 1.3.0

1. **New `kimaki --message-tool` mode.** Discord shows only a concise reply that the agent sends with a `send_message` tool. Off by default.

   ```bash
   kimaki --message-tool
   ```

   The agent still writes its normal text, so the session stays fully readable in the OpenCode TUI. Threads skip "I'll read the file" narration and show only real updates and results.

   ```
   model text             ──▶ OpenCode TUI (hidden in Discord)
   send_message({ text }) ──▶ Discord message, rendered as markdown
   ```

   - Only root sessions of the thread get the tool. Subagents and your own OpenCode TUI sessions never see it.
   - The tool list and system text stay the same for the whole session, so the prompt cache keeps hitting.
   - If a turn ends without a `send_message` call, Kimaki posts the last plain text, so a turn is never silent.
   - Autostart and `kimaki restart` keep the flag.

2. **`kimaki tunnel` uses [opentunnel.xyz](https://opentunnel.xyz) instead of traforo.** TLS ends on your machine, so the relay never sees the traffic.

   ```bash
   kimaki tunnel -- pnpm dev
   # Local:  http://localhost:5173
   # Tunnel: https://3f9c2a71d04be6e8.7bnpwpr25iaa.opentunnel.xyz
   ```

   - URLs are `https://<name>.<machine id>.opentunnel.xyz`. `-t <name>` sets a fixed name.
   - The child process gets `KIMAKI_TUNNEL_URL`. `TRAFORO_URL` is still set to the same URL, so existing setups keep working:

     ```bash
     kimaki tunnel -- sh -c 'BETTER_AUTH_URL=$KIMAKI_TUNNEL_URL exec pnpm dev'
     ```

   - The first run on a machine creates its tunnel and waits up to a minute for a certificate. The identity is shared with the `opentunnel` CLI (`~/.local/share/opentunnel/default`).
   - Vite rejects unknown `Host` headers: set `server.allowedHosts: ['.opentunnel.xyz']`.

3. **Bots with the Kimaki role can use Kimaki again**, as in 0.31 and as the docs say. This restores multi-agent setups where one bot sends prompts to Kimaki.
   - A bot needs the `Kimaki` role. Administrator, Manage Server and `--allow-all-users` do not let a bot in, so notifier bots never start sessions by accident.
   - The `no-kimaki` role still blocks a bot.
   - Webhook messages and Kimaki's own messages are still ignored, except `kimaki send` remote envelopes.

## 1.2.0

1. **`--allow-all-users` is back.** Every member of the server can use the bot, without the Kimaki role, Administrator or Manage Server. Useful for public demo servers:

   ```bash
   kimaki --allow-all-users
   ```

   The `no-kimaki` role still blocks a user. `/login` and `/transcription-key` stay limited to the server owner and Administrators. The flag is also kept in the autostart script.

## 1.1.0

1. **Session transcripts you search with `rg`** (replaces `kimaki session search`). Kimaki writes one markdown file per session to `<data-dir>/transcripts/<session id>.md` when a run ends: user messages, assistant text and short tool inputs. No tool outputs, no thinking.

   ```bash
   rg -il 'auth timeout' ~/.kimaki/transcripts          # sessions that mention it; the file name is the session ID
   rg -i -C3 'auth timeout' ~/.kimaki/transcripts/ses_xxx.md
   ```

   Sessions Kimaki did not run, and old sessions, are written by the new sync command. It skips current transcripts, so running it again is cheap:

   ```bash
   kimaki session sync                # last 14 days
   kimaki session sync --days 60
   kimaki session sync --all          # every session, any age
   kimaki session sync --rebuild      # write all again
   ```

2. **Exact file and image order, numbered.** `kimaki upload-to-discord` takes many files in one call and posts them in argument order, each with a numbered label, so you and the agent can point at "image 2":

   ```bash
   kimaki upload-to-discord before.png report.pdf after.png
   ```

   Files you attach to a Discord message reach the model as one numbered `<attachments>` list in the order you attached them, inline images included.

3. **Built-in `kimaki-debug` and `kimaki-tunnel` skills, and `--disable-skills`.** The debugging docs (logs, profiling, `kimaki login`, bug reports) and the `kimaki tunnel` docs moved out of the agent prompt into skills that load on demand. Built-in skills do not show as Discord slash commands.

   ```bash
   kimaki --disable-skills kimaki-tunnel   # turn off one
   kimaki --disable-skills all             # turn off all
   ```

4. **`/model` shows the real OpenCode default.** When no channel or global model is set, `/model` shows `Current (OpenCode default): provider/model` instead of a vague "OpenCode default".
5. **Fixed autostart on Node 22.** The bot crashed with `SyntaxError: Unexpected identifier 'cleanup'`. The autostart window now also explains why it opened, which Node it uses and how to stop the bot. If the Node that last ran the bot was removed, autostart falls back to `node` from `PATH`.
6. **Fixed `/model` saying "No providers with credentials found"** the first time it runs for a project that OpenCode has not loaded yet.
7. **One plugin less in your OpenCode config folder.** The `OpenCode session ID: ses_...` line now comes from the `kimaki` plugin. On start the bot removes the old `~/.config/opencode/plugins/kimaki-session-id` shim. If you listed `kimaki/dist/plugin/session-id` in `opencode.json`, remove that entry.
8. **OpenCode 1 error points to the older Kimaki** (`npx kimaki@0`) for users who must stay on OpenCode 1.
9. **OpenCode client and plugin packages updated to 2.0.29.**

## 1.0.0

Kimaki 1.0 is a rewrite on top of **OpenCode 2**. The Discord side looks the same as before: one channel per project, one thread per session, same footer, same slash commands. What changed is underneath, and most of it is good news for your sessions, your cache and your OpenCode setup. A few things were removed, listed at the end.

> **OpenCode 1 is no longer supported.** To stay on OpenCode 1, pin `npm i -g kimaki@0.31`.

## The big change: Kimaki is a client of your OpenCode

Kimaki 0.x started and owned its own OpenCode server and polled it for state. Kimaki 1.0 does not run a server. It connects to the **OpenCode 2 background service** of your machine, the same one the `opencode` TUI and CLI use, and renders what OpenCode reports.

```
Kimaki 0.x   Discord ◀──▶ kimaki ──spawns & owns──▶ private opencode server (one per bot)

Kimaki 1.0   Discord ◀──▶ kimaki ──HTTP + one event stream──┐
                                                            ├──▶ your OpenCode 2 service
             terminal ──▶ opencode TUI ─────────────────────┘     (sessions, queue, forms,
                                                                   permissions, event log)
```

What that gives you:

1. **Restarting Kimaki keeps your sessions running.** Runs, queues, questions and permissions live in OpenCode, not in the bot. `kimaki restart`, a crash, an update or a reboot of the bot do not stop a running turn. When the bot is back it reads the state from OpenCode, reconnects the event stream and carries on. Messages sent in Discord while the bot was down are handled when it reconnects. Output the bot missed while it was away may not be in the thread; `kimaki session read <thread>` prints the full session.
2. **Every Kimaki session is a normal OpenCode session.** Run `/session-id` in a thread and open it in the TUI: `opencode /path/to/project --session ses_abc123`. Continue it there, and the thread shows your message (`» **user:** ...`) and the reply. Sessions you already read in Discord are marked as read in OpenCode. `/resume` and `kimaki session resume` bring a TUI session into a Discord thread.
3. **One shared server for all projects.** No second OpenCode process per bot, no port and password to configure, no `--opencode-hostname` or `--opencode-port`. If the service is not running, Kimaki starts it (`opencode serve --service`). Restart it with `opencode service restart`; Kimaki reconnects by itself.
4. **Your OpenCode config is used as is.** Agents, commands, skills, MCP servers, providers and plugins come from `~/.config/opencode` and the project, exactly like in your TUI. Log in to providers with `kimaki login <provider>` or with OpenCode itself.
5. **One event stream, recovered after any gap.** The bot follows a single OpenCode event stream and rebuilds thread state from OpenCode after a reconnect (sleep, network, service restart). A silent stream is detected after 45 seconds and reconnected.

### Requirements and upgrade

```bash
npm i -g kimaki@latest
kimaki
```

- **OpenCode 2.0.19 or later.** Kimaki looks for `OPENCODE_PATH`, then `opencode`, `~/.opencode/bin/opencode`, then `opencode2`. If none exists it installs OpenCode 2 with `curl -fsSL https://opencode.ai/v2/install | bash` (asks first in a terminal).
- **OpenCode 1 found:** Kimaki stops with the install command and never replaces or restarts your OpenCode. It also never pins a version, because that would restart the shared service and kill your TUI sessions.
- **Starting the new bot stops the old one.** If Kimaki 0.x runs, the new `kimaki` stops it and takes the lock port. To run a second bot, give it its own port and data folder: `KIMAKI_LOCK_PORT=31001 kimaki --data-dir ~/.kimaki-test`.
- **Your data is imported.** On first start Kimaki imports `~/.kimaki/discord-sessions.db` into a new `~/.kimaki/kimaki.db`: bot credentials, channels, thread bindings, routines (scheduled tasks), model and verbosity settings, your global model. The V1 file is opened read-only and never changed, so going back to 0.31 works. No onboarding again.
- Kimaki starts by itself when OpenCode starts (see below).

## How Kimaki plugs into OpenCode

Kimaki needs a few hooks inside the OpenCode process. It installs them as **plugin shims** in your OpenCode config folder, not in `opencode.json`:

```
~/.config/opencode/plugins/
├── kimaki/                  Kimaki sessions only: Discord user context, tools, shell env, file-edit log
├── kimaki-anthropic/        Claude Pro/Max login, all sessions
└── kimaki-session-id/       tells the model its own session ID, all sessions
```

- **It should not change how you use OpenCode.** The `kimaki` plugin checks a marker on the session that the bot writes at creation, and does nothing for sessions without it: your TUI sessions get no Discord context, no extra tools, no changed prompts, shells or files. Subagents of marked sessions count as marked.
- **Two plugins are global on purpose.** `kimaki-anthropic` adds Claude Pro/Max login methods (browser callback and headless paste). `kimaki-session-id` adds one stable line to the system prompt: `OpenCode session ID: ses_...`. Both apply to all your sessions, TUI included. You can load them without the bot by listing `node_modules/kimaki/dist/plugin/anthropic` or `.../session-id` in `opencode.json` `plugins`. When your global config lists a Kimaki plugin folder, the bot skips its own shim, so OpenCode never shows `Duplicate plugin ID`.
- **Shims point at the built plugin of the running Kimaki** (`dist/plugin/`), and are only rewritten when their content changes, because OpenCode reloads plugins on any change in that folder.
- **Sessions Kimaki creates carry a permission rule** that disables the OpenCode `question` tool. The agent offers choices with `kimaki buttons` instead, which work from any client. Forms from OpenCode itself (like the web search setup) still show as dropdowns. Pass `--permission question:allow` to `kimaki send` to allow the tool for one session.
- Nothing else in your OpenCode setup is edited. The Kimaki system prompt is an instruction entry on Kimaki sessions only.

## Sessions are cheaper: the prompt cache keeps hitting

OpenCode 2 freezes a session's system prompt until compaction and appends later changes as small messages at the end. Kimaki is built around that:

```
before: [tools][system + cwd + branch + Discord user][history ........]  any change = full re-read
after:  [tools][system (stable)             ][history ........][delta]  a change = only the delta
```

- The Kimaki system prompt is one **instruction entry**, written once per session.
- The Discord user, thread and attachment paths go to the model through prompt **metadata**. The stored prompt is exactly what you typed, so the OpenCode TUI and other clients no longer show `<discord-user ... />` blocks.
- A moved working directory or a new git branch no longer rewrites the system prompt. The branch is a note placed before your prompt, only when it changed.
- `-# ⬦ prompt cache miss: 0 of 85k tokens cached, 12m 3s after the last request` appears in the thread when the cache is read less than before (expired after about 5 minutes idle on Anthropic, a model switch, or a changed prefix).
- `/btw`, `/fork` and `. btw` forks reuse the cache of the source session.

## Messages, queue and interrupts are native

OpenCode 2 has a durable inbox, so Kimaki dropped its own queue, abort plugin and replay logic.

| You do | What happens |
|---|---|
| send a message while the agent works | interrupts the current step and **steers**: your message goes in at once |
| `message. queue` or `/queue` | OpenCode runs it when the current turn and earlier queued items end; delete the Discord message to remove it |
| `message. btw` or `/btw` | forks the session into a new `btw:` thread |
| `/abort` | stops the run, clears the queue, cancels questions and permissions, kills running `!` shells |
| `!command` | runs in the project, output **streams live** into one edited message, 10 minute timeout; add `. queue` to run it after the turn |

- Queued messages survive bot restarts, because OpenCode holds them.
- Each queued answer gets its own footer, and the notification only fires for the last one.
- `/undo` and `/redo` rewind the conversation only. They no longer touch your files.
- A message while a question or permission is pending cancels it and steers. Voice messages do the same.
- Messages that cannot be shown inline to the model (zip, mp4, HEIC, non-voice audio, files over 20 MB) are saved on disk and listed as local paths, instead of failing the message.

## What the thread looks like

The renderer was rebuilt as a pure fold over OpenCode events, so what you see is what OpenCode did, including after a reconnect.

- Text is full width, never quoted. Reasoning is never shown. Two verbosity levels: `tools` (default, hides read-only tools) and `text`.
- Tool lines keep their format. New: loaded skill names (`┣ skill _zele_`), MCP and plugin tool inputs, background shell commands and their finish line, and OpenCode 2 Code Mode calls:

  ```
  -# ┣ execute _Move session to the new worktree_
  -# ┣ execute.opencode.session_move _/repo-wt_
  ```

- Subagents show their tool lines in the parent thread, and their questions and permissions too.
- The banner shows the variant (`using anthropic/claude-opus-5-5 high ⋅ opus`).
- Notifications are quiet by default: model text, tool lines, queue acks and banners are silent, and no link previews. The footer at the end of a run, errors, questions, permission requests and buttons notify. Footers of `kimaki sleep` turns are silent.
- Every OpenCode form shows in Discord as dropdowns or a text modal, including the first `websearch` provider choice.
- Question titles keep their full text, and plan text appears before the dropdown.
- Prompts typed outside Discord (TUI, phone) show as `» **user:** text`.

## New in 1.0

### Voice calls

Join the **Kimaki voice** channel and talk. **GPT-Live** answers on your ChatGPT subscription and a fast backend model (`gpt-6-luna`) runs the `kimaki` CLI to start and read your threads. You can interrupt it, everyone in the call is heard, and finished threads are announced.

```
you ──voice──▶ Kimaki voice ──WebRTC──▶ GPT-Live ──request──▶ backend ──shell──▶ kimaki send / session list
                    ▲                      │   ◀──result──────┘
                    └─────── speech ───────┘
```

Sign in once with `kimaki login openai` (Sign in with ChatGPT). Pick the voice with `kimaki --voice juniper` (saved). Voice **messages** also use your ChatGPT subscription now, after an OpenAI key and before Gemini; a provider blocked by a content filter falls through to hosted Whisper on gateway installs. Details: https://kimaki.dev/docs/features/voice-calls

### Working directories and worktrees

- `/cwd` and `kimaki session cwd [dir]` show or change the folder of a session, at a safe boundary.
- `/new-worktree`, `kimaki send --worktree [name] --base-branch <ref>`, `/worktrees`, `/merge-worktree` and `kimaki worktree list|create|merge|remove`. Automatic worktrees with `--worktrees` or `channel worktrees on`.
- Dependencies install with frozen lockfiles; merge and delete keep branch refs.

### Autostart with OpenCode

After setup, opening OpenCode brings the bot back: Kimaki writes `~/.kimaki/autostart.command`, and the plugin opens it in your default terminal when OpenCode starts and no bot answers on the lock port. It never stops a running bot, and runs once per OpenCode process. Flags `--worktrees`, `--no-analytics` and `--machine-name` are kept.

### CLI

- `kimaki restart`, `kimaki status`, `kimaki logs`, `kimaki profile cpu|heap`. The root process supervises the bot and starts it again with the code on disk.
- Every command that takes a session accepts a **session ID, a Discord thread ID or a thread URL**.
- `kimaki send` works without a local bot (CI) with `KIMAKI_BOT_TOKEN`; `--user` is repeatable.
- `kimaki session list --active` never lists the calling session and exits `1` when none remain, `64` on errors:

  ```bash
  until kimaki session list --active; [ $? -eq 1 ]; do sleep 5; done
  ```

- Subcommands start in about 0.06s and 70 MB (was 0.46s and 330 MB).
- Scheduled tasks are now **routines**: `kimaki routine list|edit|run|delete`, `/routines`, https://kimaki.dev/docs/features/routines. Existing V1 tasks keep working.
- `/model` has an **All channels** scope (`kimaki channel model provider/model --global`) and reset buttons.
- Agent selection also selects the agent's model and thinking level, like the TUI.
- Logs are colored, show every incoming message and run (duration, model, tokens), and keep the previous run in `kimaki.previous.log`.
- Optional companion packages: `@kimaki/plugin-fallback` (below) and `@kimaki/automode` 1.0.

### Keep sessions alive on rate limits: `@kimaki/plugin-fallback`

An OpenCode 2 plugin replacing the old subrouter. On a rate limit, quota or overload error it switches to your next account or model and retries the same step, without abort or replay:

```jsonc
{ "plugins": [{ "package": "@kimaki/plugin-fallback", "options": { "models": ["anthropic/claude-opus-5-5", "openai/gpt-6-sol#high"] } }] }
```

## Removed or changed from 0.x

| Gone | Use instead |
|---|---|
| OpenCode 1 support | OpenCode 2, or pin `kimaki@0.31` |
| Kimaki-owned OpenCode server, `--opencode-hostname`, `--opencode-port`, `/restart-opencode-server` | the shared service, `opencode service restart` |
| OpenCode auto-install of v1, pinned versions | install OpenCode 2 (Kimaki does it when missing) |
| Self-upgrade (`kimaki upgrade`, `/upgrade-and-restart`, background upgrade) | `npm i -g kimaki@latest`, then `kimaki restart` |
| External session sync (`--enable-sync`, `Sync:` threads) | `/resume`, `kimaki session read` |
| Subrouter and built-in OAuth account rotation | `@kimaki/plugin-fallback`, OpenCode credentials |
| Prompt injection guard, `--injection-guard` | none yet |
| `/share` | `/diff` for a shareable diff |
| `@kimaki/opencode-plugin` (v1 plugin) | built into Kimaki |
| Thinking lines, the third verbosity level, context % and large-output notices, footer mentions, TUI toasts | footer %, `/context-usage` |
| Thread rename from OpenCode title, permission timeout | `kimaki session title` |
| History replay in `/fork` and `/resume` | link to the source thread |
| Bundled skills, image optimizer, kitty graphics plugin | not ported yet |
| `/tasks`, `kimaki task ...` | `/routines`, `kimaki routine ...` (old commands still work, hidden) |

Behavior differences to know:

- A session belongs to one thread; `/resume` moves it.
- TUI sessions appear in Discord only when you resume them (`/resume`), because background sync is gone.
- Pending questions and permissions are held by OpenCode in memory: restarting the OpenCode service cancels them (restarting Kimaki does not).
- `!command` runs in the project without a model turn. Reply to its output message to show it to the model.

## Fixes and hardening

- Voice transcription handles MP3 files labeled `audio/mpeg3` and `.m4a` files labeled `video/mp4`. Fixes #235
- A failed database init is retried instead of cached forever. Fixes #225
- Question dropdowns work on OpenCode 2 with full titles and text before them. Fixes #208
- A 401 from the gateway no longer leaves the bot without a token until restart.
- Slash commands are registered again when another Kimaki on the same Discord app overwrote them. Agent, command and skill shortcuts come from your global OpenCode catalog and stay under Discord's 100 command limit; the rest is reachable through `/agent`, `/skill` and `/command` autocomplete.
- Ctrl+C stops the bot in about half a second.
- `kimaki upload-to-discord` waits for Discord and reports failures; uploads split into messages under 25 MiB.
- OpenCode server logs no longer leak into terminals started from agent shells.
- Security: the data folder is owner-only, Anthropic OAuth state is validated, forks are limited to the current thread tree, revoked Discord members can no longer edit queued messages, new OpenCode services bind to loopback, and permission overrides are rejected where they would be silently ignored.

## 0.31.0

1. **Queue a side question until the current turn ends.** In a session thread, end a message with `btw queue`, or use `/queue` with a `btw` prompt, or end a `/btw` prompt with `. queue`. Kimaki waits for earlier queued prompts, then forks the **updated** session into a new thread. The side question never starts a turn in the source thread:

   ```
   Explain the error. btw queue
   ```

   Queued side questions support the normal queue controls: edit or delete the Discord message before it starts. A side question sent from a `btw:` thread can also queue another fork.

2. **Forks reuse the source session's prompt cache.** `. btw`, `/btw` and `/fork` forks used to rebuild the system prompt with new IDs and run the default agent, so the provider processed the whole copied history again. On a 150k-token session the first reply took about 11 seconds and paid a full cache write. Now:

   - The system prompt is **pinned per session**. Data that changes later (for example a `--parent-session` added after the first turn) goes into the per-turn context at the end of the user message.
   - Same-directory forks (`/btw`, `/fork`) reuse the pinned system prompt of their source. `/new-worktree` forks run in another directory, so they cannot share the cache.
   - A fork keeps the **agent** of its fork point, not only the model and variant.
   - Cache misses are visible in `btw` threads: the first reply compares its cache reads with the copied history. Cache-miss notices also show how many minutes passed since the previous assistant message, to separate an expired cache from a changed prompt.

   Changes to channel topic, agent list, or Kimaki prompt text now apply to new sessions only.

3. **`. btw` answers at once.** Kimaki replies right away while it forks the session, then edits the same message with the thread link or the error:

   ```
   -# Forking session to answer this side question...
   ```

   The fork and the Discord thread are created at the same time and setup steps run in parallel. Discord REST rate limits and per-step `[BTW TIMING]` lines are logged to `kimaki.log`.

4. **Estimated input mix in `/context-usage`.** A new line shows the share of visible system instructions, tool calls and results per tool, and other context:

   ```
   Estimated input mix: tool read 42.0% (21) · system 20.0% (10) · other 38.0% (19) tokens
   ```

   Percentages use the latest reported input including cached input. It is an estimate: OpenCode does not expose exact per-part token counts.

5. **`queue` and `btw` suffixes work on every `kimaki send` path.** `kimaki send --channel` and messages with embeds, polls or forwards used to send the literal `queue` word to the model. Long prompts uploaded as `prompt.md` now keep the suffix working too. `/new-session` accepts the suffix, and `/queue` strips it. A `. btw` fork now gets the message's text and image attachments and adds the `--user` from `kimaki send` to the fork thread.

   ```bash
   kimaki send --thread 123456789 --prompt 'Run the tests again. queue'          # wait for current turn
   kimaki send --thread 123456789 --prompt 'What does this error mean? btw'       # fork now
   kimaki send --thread 123456789 --prompt 'Summarize what you changed. btw queue' # fork after the run
   ```

   `kimaki send --help` and the agent system prompt document the suffixes, so agents append `. queue` instead of interrupting a busy thread. Editing a queued message now also keeps its text attachments.

6. **Queued prompts start with a silent reply** instead of reposting the whole prompt. Kimaki replies to the message that queued it (your message, or the `/queue` confirmation) with no ping:

   ```
   -# Executing queued prompt
   ```

7. **Shorter agent instructions.** Duplicated rules and repeated examples are removed. A typical thread session prompt drops from about 10.7k to 8.7k tokens, and every command form, flag, and safety rule stays. The archive and thread-reminder commands are now directly copyable. Agents are told to show found sessions as clickable Discord thread links. Existing sessions keep their pinned prompt; start a new session to use it.

8. **Proactivity rules removed from the system prompt.** Agents are no longer told "Be proactive... Do NOT stop to ask for confirmation". Your own `AGENTS.md` or opencode instructions now decide how eager the agent is, which makes it easier to get root cause analysis before a fix. The `question` tool rules stay. Fixes [#230](https://github.com/remorses/kimaki/issues/230).

9. **More reliable voice transcription.** Kimaki retries up to 3 times on transient Gemini or OpenAI failures: responses with no candidates or a bad finish reason like `MALFORMED_FUNCTION_CALL`, cut-off responses, network errors, and HTTP 408, 409, 429 and 5xx. Invalid API keys and content filter blocks fail at once. Errors now show the HTTP status, the block or finish reason, and the start of the body. Transcription and `kimaki tts` call the REST APIs with `fetch`, so the `@ai-sdk/*` dependencies are removed. Gemini TTS audio gets the correct WAV header for `audio/L16;codec=pcm;rate=24000`.

10. **Lighter install.** Anonymous analytics use the zero-dependency `@strada.sh/sdk`, which removes about 12 MB of OpenTelemetry dependencies. The SDK no longer installs its own `uncaughtException` handler that could exit the bot before Kimaki's crash handler finished.

11. **Fixed short final replies that stayed quoted.** One-line progress updates stay quoted while the run is active, then the final reply goes back to full width. Multi-line replies are full width from the start.

12. **Fixed wrong `task-1` prefixes on subagent tool calls** when a child session starts before its task metadata arrives. Tool lines now show the agent name and the correct task number.

## 0.30.1

1. **`/abort` now also clears the thread `/queue`**, like `/clear-queue` does. Before, queued messages survived an abort: they were sent right after it, or restored from SQLite and sent after a Kimaki restart. Now abort removes them from memory and from the database, and the reply says how many were dropped:

   ```
   Request **aborted**, cleared 2 queued messages
   ```

2. **Child threads link back to their parent thread.** Threads started with `kimaki send --parent-session` show `Parent thread: #thread-name` as a clickable link in the starter message embed, so you can jump back to the thread that spawned the session. Works for direct sends and scheduled `--send-at` tasks. The link appears only when the parent session is bound to a thread on the same machine.

   ```bash
   kimaki send --channel <channel_id> --prompt 'Fix the auth bug' --parent-session ses_xxx
   ```

3. **Tool calls, thinking, and task lines are now dimmed as Discord subtext**, so assistant text stands out. Bot status lines (banner, footer, context usage, queue notices, retries) are plain subtext with no glyph. Only tool-related status lines like `bash returned N tokens` keep the `⬦` glyph, so it lines up with the `┣` and `◼︎` tool prefixes.

   ```
   -# *using openai/gpt-5.6-sol ⋅ build*
   -# ┣ skill _changesets_
   -# ◼︎ apply_patch *thread-session-runtime.ts* (+14-10)
   -# ⬦ bash returned 12k tokens
   -# Queued message (position 1)
   -# *kimakivoice ⋅ main ⋅ 2m 30s ⋅ 71% ⋅ gpt-5.6-sol*
   ```

4. **`prompt cache missed` notice now shows for every real cache miss**, right after the first reply to a new user message. Before, many misses were hidden: the check used the last reply of a turn (which reads back the cache the turn just wrote), a second Anthropic miss in a row was skipped, an aborted reply hid the next notice, and any slightly smaller prompt was treated as pruning. Now only real pruning and compaction hide the notice, and `/undo` does not show a false miss.

## 0.30.0

1. **Footer mentions are now opt-in.** Final session footers no longer ping the thread creator by default. Pass `--enable-footer-mentions` to get the old behavior:

   ```bash
   kimaki --enable-footer-mentions
   ```

   The old `--skip-footer-mentions` flag is removed. If you used it, just drop it, since no mention is now the default.

2. **Silent notice when prompt cache is lost mid-session.** Kimaki compares `tokens.cache.read` on consecutive completed assistant messages of the same model. If cached input drops while the prompt did not shrink, it posts a silent line:

   ```
   -# prompt cache missed (20k → 0), system +4 -1
   ```

   `system +4 -1` appears when the OpenCode system prompt changed. The full unified diff is written to `~/.kimaki/cache-rewrites/<time>-<session>.patch`, so you can see which plugin or agent prompt broke the cache. The check is skipped on the first assistant message, model changes, aborts, compaction, pruning, and any smaller prompt.

3. **`kimaki session read` is much cheaper for agents to load.** Thinking is omitted unless you pass `--thinking`. Compact tool lines truncate input to 80 characters (change it with `--tool-input-max-chars`). `--verbose` still dumps full tool YAML.

   ```bash
   kimaki session read ses_xxx > ./tmp/session.md
   kimaki session read ses_xxx --thinking --verbose
   ```

   Headings and tool lines use stable prefixes with no emoji: `### user`, `### assistant`, `tool:`, `tool-error:`. Compact `read` lines show the file base name, `task` lines keep the description and child `ses_` id, and `bash` lines show the command when it fits, otherwise the description. Agents are told to read the whole transcript when it is under 100 KB.

4. **`kimaki session wait` and `send --wait` stop at pending questions.** A session waiting on a `question` tool never finishes on its own, so waits now return the transcript at that point. `kimaki session list` shows these sessions as `status: showing-question`, and `--active` excludes them.

5. **Discord system lines use `-# ` subtext.** The new-session model banner, turn footer, queue notices, context usage, retries, and sleep wake now start with `-# ` instead of a quote or diamond. When a turn ends, the last assistant text is edited back to full width. Short status text stays quoted only while the turn is still running.

   ```
   -# *using openai/gpt-5.6-sol ⋅ gpt5*

   I'll inspect the file.

   -# *kimakivoice ⋅ main ⋅ 2m 30s ⋅ 71% ⋅ gpt-5.6-sol*
   ```

6. **Clean up local state when Discord channels and threads are deleted.** Kimaki removes stale project mappings, channel preferences, forum sync config, queued messages, pending interactions, sleeps, and scheduled deliveries that can no longer reach Discord, and stops active runtimes of the deleted threads. On startup it also removes saved channel mappings that Discord confirms no longer exist. Temporary API failures keep the mapping.

7. **Fixed Claude Pro/Max sessions with Anthropic.** Kimaki and the bundled Subrouter now advertise Claude Code `2.1.280`, so Anthropic no longer rejects newer models with `Claude Code 2.1.257 does not support this model`. Login and token refresh no longer fail with `Authorization code was invalid or expired` (the token endpoint returned a fake 429 to the OpenCode user-agent). If `auth.json` loses its `anthropic` entry, sessions now report that the login is missing instead of crashing with `undefined is not an object (evaluating 'auth.type')`. Run `/login` and pick **Claude Pro/Max** to log in again.

8. **Fixed voice transcription.** OpenAI voice notes no longer fail with `Invalid JSON response`. Transcription now uses `gpt-audio-1.5` for OpenAI and `gemini-flash-latest` for Gemini.

9. **Fixed Kimaki failing to start with `Port 29988 still in use after eviction`.** Ctrl+C, `SIGTERM`, or closing the terminal during startup was ignored, so the old process kept the lock port. Now:

   - stop signals end the bot cleanly at any point of startup
   - a new `kimaki` start force-kills an old instance that does not exit within 20 seconds
   - if the restart wrapper dies, the bot process exits too instead of staying orphaned on the port

10. **Fixed `. queue` messages interrupting a running `task` subagent.** Queued follow-ups now wait until the parent task actually finishes.

11. **Fixed question answers lost after an abort in another client.** If the session was aborted elsewhere, answering the Discord dropdown now resumes the session with your answers instead of silently dropping them.

12. **Subrouter cooldown fallback notices show as silent Discord lines** and never enter the model context. OpenAI WebSocket `1006` drops now retry on the same subscription instead of rotating the account.

13. **Quieter scheduled tasks.** Autonomous scheduled runs stay out of your Discord sidebar by default. The agent mentions you only when it completed work worth reviewing, found an issue, or needs a decision. Runs with no work archive themselves.

## 0.29.0

1. **Continue a thread on another computer with `kimaki thread list`.** Session IDs live only in the SQLite database and OpenCode server of the machine that created them, but Discord thread IDs work everywhere. Find a remote channel, list its threads, then send by thread ID:

   ```bash
   kimaki project list --all --json
   kimaki thread list --channel <channel_id> --json
   kimaki send --thread <thread_id> --prompt 'continue the work'
   ```

   The command lists active and recently archived public threads. Use `--thread`, not `--session`, for threads created on another machine. The system prompt now teaches agents to resolve a remote channel with `kimaki project list --all --json` (remote rows have no local directory, so `--project` and `--session` do not work for them).

2. **Each Kimaki machine gets its own Discord group.** New project channels now go into a Discord category bound to this machine by snowflake id, stored in local SQLite. A second install in the same server creates another **Kimaki** group instead of sharing the first one. You can rename those groups; Kimaki still uses the stored id. Existing installs adopt the parent of channels they already created, so current projects stay put.

3. **`/queue` messages now survive bot restarts.** Queued messages live in SQLite. After a restart, Kimaki restores them and sends the next one when the session is idle, keeping FIFO order. Remove-from-queue buttons still work after restart. This also fixes a startup crash on existing databases whose `thread_queue_items` table still used the old `queue_id` primary key (`SQLITE_ERROR: no such column: id`); Kimaki rebuilds that table before creating the new index.

4. **Richer `kimaki session list`.** Every row now shows `status: working` or `status: idle`, plus `tokens: N` when available (read straight from the session object, so the command stays fast). New `--all` flag lists sessions across every locally registered project. `--json` output gains `status`, `model`, and `tokens`.

   ```
   ses_abc | Fix auth timeout | /path/to/repo | 2026-01-01T00:00:00Z | (kimaki) | status: working | tokens: 84k | thread: 123456789012345678
   ```

5. **`/session-id` now shows the Discord thread ID** next to the OpenCode session ID, so you can attach to the session from any machine.

   ```
   **Session ID:** `ses_abc`
   **Thread ID:** `123456789012345678`
   ```

6. **Discord tool lines appear as soon as a tool starts.** Kimaki used to hold every part after unfinished assistant text, so a running tool waited for that text to end. Progress flush now holds only the open text part, so tool messages such as `┣ bash` show up immediately. Short text before sleep, question, or action-button tools still stays full width after those tools are sent.

7. **Fixed Discord replies disappearing behind Subrouter provider notices.** Kimaki keeps assistant text, tool calls, and completion output attached to the active user turn while still hiding internal notice messages from turn selection.

8. **Synthetic user prompt context no longer leaks into Discord.** Injected parts such as `[current git branch is main]` and `<discord-user />` stay hidden. Subrouter fallback notices still post as silent bot messages.

9. **Fixed `kimaki upload-to-discord` posting into the parent thread from `/btw` and `/fork` sessions.** Forked sessions copy the parent system prompt, so `--session` still names the parent. Bash now injects the live OpenCode session ID and upload prefers it, and each turn repeats the live session ID and Discord thread ID in synthetic context.

   ```bash
   # still write --session; bash uploads to the current thread anyway
   kimaki upload-to-discord --session ses_parent /tmp/shot.png
   ```

10. **Keep OpenCode subagents working when a model invents an invalid `task_id`.** Kimaki now strips task resume IDs that lack OpenCode's `ses` prefix before the `task` tool runs, so valid sessions still resume. Works around [anomalyco/opencode#49599](https://github.com/anomalyco/opencode/issues/49599), where Grok supplies random UUIDs for the optional field.

## 0.28.0

1. **Make Discord turns easier to scan.** Assistant text no longer starts with a diamond. Text and tools stay full width. When the part kind changes, Kimaki starts the next part with a blank line. Consecutive same-kind parts stay adjacent.

   Short completed text (at most two lines, no callout) is quoted as soon as it ends. Longer text, callouts, and text flushed for a question, sleep, or action-button tool stay full width. The new-session model banner and the completion footer are quoted too.

   ```
   > *using openai/gpt-5.6-sol ⋅ gpt5*

   I'll inspect the file.

   ┣ bash ls
   ◼︎ src/foo.ts

   Done.

   > *kimakivoice ⋅ main ⋅ 2m 30s ⋅ 71% ⋅ claude-opus-4-6*
   ```

   Line prefixes:

   ```
   ┣  tools and thinking
   ◼︎  file edits, writes, patches
   ⬦  status, context, worktree
   »  queued user input
   ```

   Long bash commands show a short **description** in Discord instead of the full command. Tool calls flush while the turn is still running. Agents are told to stay quiet between tool calls, so Discord no longer fills with "I'll read the file" narration.

2. **Search past sessions across projects, limited to recent work by default.** `kimaki session search` now scans the last **14 days**. Pass `--days 0` for all time, or `--all` to search every locally registered project.

   ```bash
   kimaki session search "auth timeout"
   kimaki session search "auth timeout" --days 0
   kimaki session search "/panic|crash/i" --all --json
   ```

   `--all` cannot be combined with `--project` or `--channel`. Missing or unreachable projects are skipped. `--json` includes the `days` field used for the scan. Titles prefixed `btw:` are side-question forks, not duplicate sessions.

3. **Set thinking level when you switch agents.** `/plan-agent`, `/build-agent`, and other `xxx-agent` slash commands now take an optional **variant** after **prompt**. Autocomplete lists the thinking levels for that agent's model.

   ```
   /plan-agent variant: high
   /build-agent prompt: fix the login bug variant: max
   ```

4. **Capture a CPU profile from a running bot.** In the terminal where Kimaki is running, type `cpuprof` and press Enter. Type it again to stop, or wait 20 seconds for auto-stop. The profile is written to `~/.kimaki/cpu-profiles/` (or `<data-dir>/cpu-profiles/`). Open the `.cpuprofile` file in Chrome DevTools or with `bunx profano`. Stdin must be a TTY. Heap snapshots still use `kill -SIGUSR1`.

5. **Keep scheduled work out of the Discord sidebar when you want it quiet.** Omit `--user` on `kimaki send --send-at`. Clear a stored user without deleting the task:

   ```bash
   kimaki send --channel <id> --prompt 'Read tasks/daily-digest.md' --send-at '0 21 * * *'
   kimaki task edit 11 --user ''
   ```

   A `-` in `kimaki task list` still means nobody is added when the task fires. Scheduled-task sessions also get a system-message section with the task ID, cron expression, and an instruction not to use `kimaki_sleep` between runs.

6. **Route voice into a side chat or a fresh session only when you ask.** Conversational phrases such as "by the way" no longer create a thread. Say you want a new chat, session, or thread. A plain new-chat request starts without history. A contextual side chat still needs a source session. Pending questions, permissions, and action buttons stay in the source chat. Long request overflow stays in the destination thread.

7. **Keep `/btw` from freezing the original thread.** `/btw` still does not abort the parent OpenCode run. The fork no longer fills the parent's 1000-event buffer with the clone flood. Kimaki buffers only the current thread session and its task/subagent children, binds the child session id before the SSE listener starts, and drops scoped events until that id exists.

8. **Keep Discord as the only writer for live Kimaki threads.** Finished Discord sessions are no longer re-posted as if they were OpenCode TUI sessions. Compaction user messages and compaction summaries stay out of Discord ownership and mirroring. Delegated task child sessions are ignored by parentID, so the parent thread no longer gets the subagent's full internal response. Compaction summaries also stay out of reply rendering so the real assistant continuation can finish. Fixes [#213](https://github.com/remorses/kimaki/issues/213).

9. **Reject OpenCode 2.x at bot start.** Kimaki still talks to OpenCode 1.x. If `opencode --version` reports `2.x.x`, Kimaki exits with:

   ```
   Kimaki is not compatible with OpenCode version 2.0.0. Install an OpenCode 1.x release.
   ```

10. **Restore session footers after every completed assistant turn.** Completed turns again post `folder ⋅ branch ⋅ duration ⋅ context% ⋅ model`. The final footer mentions the first human thread member, not the bot. Intermediate footers stay silent while the queue still has work. Sleep-turn waiting footers stay silent. Use `--skip-footer-mentions` if you want the footer without a ping.

11. **Keep Subrouter fallback notices visible without aborting work.** Display-only plugin notices such as `Subrouter: Using openai/gpt-5.6-sol because xai/grok-4.6 is rate limited.` post as silent bot messages. They no longer abort a busy session, including oracle subagents. `/model` and footers show the live Subrouter model, for example `subrouter/build (opencode-go/fake-model)`. Claude Pro and Max requests now use the current Claude Code client identity.

12. **Keep Discord arrival order for one-shot agent and command slash calls.** `/plan-agent` then an immediate text no longer races the previous agent. The same order applies to one-shot `/foo-cmd` and `/foo-skill`. `/model`, `/agent`, and `/compact` are not held on this queue.

13. **Make `kimaki project add` fail when the folder is already registered.**

    ```
    kimaki project add /path/to/repo
    Channel already exists for this directory: /path/to/repo
    Channel ID: 123
    Remove the mapping first: kimaki project remove 123
    ```

14. **Show the OpenCode SDK error when session create fails.** Discord now includes the OpenCode error name, message, and log ref instead of `session.create returned empty data`:

    ```
    Failed to create session: UnknownError: Unexpected server error. Check server logs for details. (err_58d6c6cf)
    ```

15. **Clean leftover `part_messages` rows** when a Discord thread mapping is gone. Fixes [#207](https://github.com/remorses/kimaki/issues/207).

16. **Keep OpenCode callout markup out of Discord thread names.** Fixes [#209](https://github.com/remorses/kimaki/issues/209).

17. **Stop treating a `kimaki_sleep` tool result as a wake.** Write one short waiting line, then stop. Keep waiting until a later Discord message that starts with **Woke after sleeping until**. A new user message cancels the sleep. If the later wake is still needed, call `kimaki_sleep` again with the original `until` time.

18. **Soften the tunnel system prompt** so wrapping a dev server in `kimaki tunnel` is a preference, not a hard ALWAYS/NEVER rule.

## 0.27.0

1. **Pool all AI subscriptions with Subrouter:** `/login` now shows **Subrouter** first. Add multiple accounts from multiple providers, then use `subrouter/default` or a custom preset. Subrouter first rotates accounts inside one provider, then moves to the next provider.

   ```text
     model: subrouter/default
          │
          ▼
     anthropic/claude-opus-4-6 ──429──▶ second Claude account
                                                │
                                                ▼
                                      openai/gpt-5.5
                                                │
                                         exhausted
                                                ▼
                                         xai/grok-4.6
   ```

   Cooldowns are shared by all sessions on the machine. Subrouter uses `retry-after` or `retry-after-ms` when the provider sends one, including zero. Without a usable retry delay, the fallback is five minutes. A `402` balance-exhausted response uses a six-hour cooldown.

   ```bash
   npx -y @subrouter/cli status
   npx -y @subrouter/cli cooldown clear

   npx -y @subrouter/cli preset create fast \
     --models 'anthropic/claude-opus-4-6,xai/grok-4.6'
   ```

   Kimaki also shows the current routed model in `/model` and final footers. Published builds register the exact `@subrouter/opencode` package identity, so OpenCode deduplicates Kimaki and user plugin declarations. Rate-limited task subagents stay active so Subrouter can finish account rotation or cross-provider failover. Existing `kimaki multioauth` commands remain available as legacy single-provider rotation.

2. **Put sessions to sleep and resume them later:** the new `kimaki_sleep` tool lets a session pause for hours or days, go idle without using tokens, and wake in the same session with its full conversation history.

   Ask for it in plain language:

   > deploy is running, check back in 2 hours and confirm it went green

   The tool accepts either a relative `duration` or an absolute UTC `until` value:

   ```text
   duration: 30s | 10m | 2h | 1d
   until:    2030-01-01T09:00:00Z
   reason:   waiting for the deploy
   ```

   Sleeps survive bot restarts because they are stored in SQLite. Delivery uses a stable Discord-compatible nonce and retries safely. A new chat message, `/queue`, `/abort`, a slash command that starts a new turn, or `kimaki send` cancels the pending sleep. `/btw` does not cancel it because `/btw` starts a separate side conversation.

3. **Merge worktrees with rebase or squash:** `/merge-worktree` now offers **Keep commits (rebase)** and **Squash into one commit** strategies. Squash mode rebases first, then creates one target commit, so the existing agent-assisted conflict flow still works.

   ```text
   /merge-worktree strategy:Squash into one commit target-branch:main
   ```

   The same merge pipeline is available from the root CLI:

   ```bash
   kimaki merge-worktree --strategy squash --target-branch main
   ```

   If a rebase has conflicts, Kimaki asks the agent to resolve them, continue the rebase, and retry the command. A successful retry clears the worktree marker from the Discord thread title. Completion messages include the source commit count.

4. **Coordinate concurrent sessions from the CLI:** active-session filtering, file editor attribution, and explicit title updates make parallel agent work easier to manage.

   ```bash
   kimaki session list --active

   while kimaki session list --active \
     --exclude "$CURRENT_SESSION_ID"; do
     sleep 5
   done

   kimaki session editors src/cli.ts
   kimaki session editors src/cli.ts --json

   kimaki session title 'Fix queue draining' --session ses_xxx
   ```

   `--active` includes each selected session status and exits with status `1` when no matching active sessions remain. Editor tracking records successful `edit`, `write`, and `apply_patch` calls. Session title updates change the OpenCode title, and the mapped Discord thread follows it.

5. **Expose the OpenCode server for remote attachment:** add `--opencode-hostname` and `--opencode-port` for remote OpenCode clients.

   ```bash
   OPENCODE_SERVER_PASSWORD=replace-me \
     kimaki --opencode-hostname 0.0.0.0 --opencode-port 4096

   opencode attach http://YOUR_VPS_IP:4096 --password replace-me
   ```

   These flags only control the OpenCode child server. Kimaki's lock and Hrana servers remain on `127.0.0.1`. Kimaki refuses a non-loopback OpenCode bind if `OPENCODE_SERVER_PASSWORD` is missing. `OPENCODE_SERVER_USERNAME` defaults to `opencode`. Without these flags, Kimaki explicitly binds OpenCode to `127.0.0.1` on a random free port.

6. **Validate CLI model IDs before work starts:** Kimaki now validates `--model` against OpenCode's live provider and model list before sending prompts, creating or editing tasks, and starting sessions.

   ```bash
   kimaki send \
     --model anthropic/claude-opus-4-6 \
     --prompt 'review this'

   kimaki task edit 12 --model openai/gpt-5.4
   ```

   Invalid values fail immediately with provider or similar-model hints. The required format is `provider/model`. An empty `--model` value on `task edit` still clears the task override.

7. **Notify thread creators when final work completes:** the final session footer now mentions the thread creator, which creates a Discord completion notification. Intermediate footers stay silent while queued messages remain.

   Use the new root flag to keep final footers visible without mention notifications:

   ```bash
   kimaki --skip-footer-mentions
   ```

   Footer mentions remain enabled by default.

8. **Add a ground-truth bug-report workflow:** the public guide covers event-stream export, logs, session Markdown, exact prompts, exact model IDs, and secret gists.

   ```bash
   kimaki session export-events-jsonl \
     --session ses_xxx \
     --out ./tmp/ses_xxx.jsonl

   kimaki session read ses_xxx > ./tmp/ses_xxx.md
   kimaki --version
   ```

   `kimaki session read` now includes the exact `providerID/modelID` in each assistant heading.

9. **Repair incomplete `kimaki@0.26.0` npm installations:** standard npm installs now declare `@subrouter/opencode` as a runtime dependency. The generated `schema.sql` also matches every table in the current Drizzle schema and includes `session_sleeps`. Regression tests cover both package contracts. Fixes [#199](https://github.com/remorses/kimaki/issues/199).

10. **Keep AskUserQuestion prompts available and correctly ordered:** AskUserQuestion dropdowns no longer expire after ten minutes. A question remains active until the user answers it, sends a newer message, or runs `/abort`.

    Assistant text emitted before a question now appears before the dropdown and before a queued `» user:` handoff. If Kimaki restarts and retains an old unanswered `question.asked` event, a newer user turn makes that old question inactive. `/abort` clears the pending dropdown. If Discord cannot send the dropdown, Kimaki clears its context and aborts the blocked OpenCode session. Permission prompts still keep their configurable timeout. Fixes [#192](https://github.com/remorses/kimaki/issues/192).

11. **Keep worktree creation bound to the correct checkout:** worktree setup now binds each request to the exact registered project checkout and resolved commit SHA. Kimaki verifies the Git common directory, linked-worktree identity, requested `HEAD`, and submodule ownership before the session starts. A mismatch is cleaned up and reported instead of starting work in an independent clone of the same remote.

    Kimaki also copies the source model, applies permissions, and binds the forked OpenCode session before the worktree becomes usable. An immediate message can no longer race setup and start a replacement session with the channel default model.

12. **Recover from Discord outages and stuck self-restarts:** Discord connect timeouts and temporary Undici socket errors now use a temporary-failure exit code. The restart wrapper retries with progressive backoff and does not count a long network outage as a crash loop.

    Self-restarts also have a 15-second exit deadline. If cleanup finishes but Node hangs while joining native worker threads, Kimaki force-kills the correct child generation and continues the restart. Thanks [@Cyberlane](https://github.com/Cyberlane) for [#190](https://github.com/remorses/kimaki/pull/190).

13. **Show delegated tasks when they start:** Kimaki now posts each delegated task line as soon as OpenCode marks it running. It no longer waits for a child session ID, so large task batches show tasks that are waiting for an OpenCode subagent slot.

    OpenAI task names can come from `state.title` instead of `input.description`; Kimaki supports both:

    ```text
    ┣ general **Classify pending changes**
    ```

    Completed task events do not post a late duplicate after the agent's follow-up text.

14. **Route resumed sessions to the current Discord thread:** `/resume` can map one OpenCode session to several historical Discord threads. Reverse lookup now selects the most recently bound thread. `kimaki_file_upload`, `kimaki_action_buttons`, sleep wakes, and other session-to-thread operations no longer post into an old thread and wait for interaction there.

15. **Keep sessions running when threads are archived:** archiving a Discord thread no longer aborts its mapped OpenCode session. Active work and queued prompts continue in order.

    To stop the run explicitly:

    ```bash
    kimaki session abort <session-id>
    ```

16. **Keep video uploads out of voice transcription:** `.mov`, `.mp4`, and other video attachments are no longer treated as voice notes only because Discord includes a duration. Voice notes and uploaded audio (`.ogg`, `.m4a`, `.mp3`, `.wav`, `.oga`, `.opus`) still transcribe.

17. **Render compact callouts correctly:** single-line callout blocks now render as Discord Components V2 containers instead of showing raw tags.

    ```html
    <callout accent="#f59e0b">Confidence: high.</callout>
    ```

    Callout syntax inside fenced code remains literal. Nested, adjacent, or malformed one-line callouts remain plain text instead of producing an incorrect container.

18. **Show useful worktree merge failures:** `/merge-worktree` and `kimaki merge-worktree` now show the failed Git command, exit code, stderr, stdout when useful, and remaining cause details. When the final local target update fails after a successful rebase, Kimaki explains that the worktree rebase is preserved, the local target branch was not updated, and no push to origin occurred.

19. **Count delegated task tokens accurately:** Strada `tokens_used` events now include billed usage from task child sessions, not only the parent session. Child idle events report their own usage, while the parent reports any remaining child delta without double-counting.

## 0.26.0

1. **xAI (Grok) multi-account OAuth rotation** — kimaki now rotates xAI accounts the same way it already rotates Anthropic and OpenAI accounts.

   When an xAI account hits its usage limit (402 "balance exhausted" or 403 "spending-limit"), kimaki switches to the next account in the rotation pool and resumes the session.

   ```bash
   # List all xAI accounts in the rotation pool
   kimaki multioauth xai list

   # Show the current active account
   kimaki multioauth xai current

   # Remove an account by index or email
   kimaki multioauth xai remove 2

   # Test all accounts for usage limits
   kimaki multioauth xai check
   ```

   New accounts are detected automatically when you log in via `/login` in Discord. The rotation pool is stored at `~/.local/share/opencode/xai-oauth-accounts.json`.

   This release also enables the OpenAI rotation plugin, which existed but was never wired into the plugin loader.

2. **Conditional and non-overlapping scheduled tasks** — use `--pre-run` to run a shell command in the project directory before each scheduled occurrence. Exit code 0 starts the session and adds stdout to its prompt. Any other exit code skips the occurrence. Stdout and stderr stay in the Kimaki log.

   ```bash
   kimaki send --channel <channel-id> \
     --send-at '*/5 * * * *' \
     --pre-run 'tsx scripts/should-run.ts' \
     --prompt 'Handle the support request from the pre-run output.'
   ```

   Recurring tasks now avoid overlapping sessions by default. If one occurrence still has an active session, Kimaki skips the next tick. Add `--allow-concurrency` to opt into parallel runs from the same task.

   ```bash
   kimaki task edit <id> --pre-run 'tsx scripts/should-run.ts'
   kimaki task edit <id> --allow-concurrency true
   ```

3. **`kimaki tunnel` now prints both the localhost URL and the public tunnel URL** after it connects.

   Never use the tunnel URL for local testing. Use localhost instead; it is much faster. The CLI still prints the tunnel URL so people who are not on the same machine can open the app.

   ```
   Connected with Traforo!

   Local:  http://localhost:5173
   Tunnel: https://abc123-tunnel.kimaki.dev

   NEVER use the tunnel URL for local testing. Use the local URL instead; it is much faster.
   Always show both URLs to the user. The local URL works when they are on the same machine.
   ```

4. **Refresh the agent model when you run `/agent` or `/xxx-agent`**, even if that agent is already selected.

   This matters when the agent file changed, or when a leftover thread `/model` override is still pinned. The command now clears the session model copy and shows which model will be used next, plus **why**:

   ```
   Using **plan** agent for this session
   Model: *anthropic/claude-sonnet-4* (agent "plan")
   The agent will change on the next message.
   ```

   If a **session** or **channel** `/model` override is the reason that model is selected, the reply tells you to run `/model` and press **Clear override** so the agent's own model can apply.

   `/model` on this thread still beats the agent model. The agent's model still beats a channel or global `/model`.

5. **Stop inlining large Discord text attachments into the model prompt.**

   Every text attachment is saved under `~/.kimaki/attachments/`. The prompt always includes the local path and Discord URL. Files over 64 KB omit the file contents and tell the agent to read the local path. Small text files and `prompt.md` from `kimaki send` still inline as before.

6. **`question`, `kimaki_action_buttons`, and `kimaki_file_upload` now run last**, after all text.

   Calling these tools first hid the assistant message behind Discord dropdowns and buttons.

7. **Show delegated task parts in Discord** when OpenAI provides the task description only as the completed tool title.

   Task calls now appear as `┣ general **Classify pending changes**` instead of being omitted from the thread.

8. **Keep raw Discord user IDs separate from usernames** when `kimaki send --user` and `kimaki task edit --user` create session metadata. Kimaki now includes `userId` without inventing a numeric `username` when only an ID or mention is available.

9. **Fix parallel `kimaki send` failures** when multiple long prompts are dispatched at once.

   Long prompts used to be written to a shared temp path and unlinked after upload. Concurrent sends from the same working directory could race on create/cleanup and fail with `ENOENT` before the Discord thread was created.

   Long prompt attachments now build `prompt.md` in memory and upload it directly. No temp file is created, so parallel sends cannot delete each other's attachments.

   ```bash
   # safe to run many long prompts at once
   kimaki send --channel <id> --prompt "$(cat long-task-1.md)" &
   kimaki send --channel <id> --prompt "$(cat long-task-2.md)" &
   wait
   ```

## 0.25.0

1. **Allow every directory by default, remove `/add-dir`** — OpenCode's `external_directory` permission defaulted to `ask`, so reading anything outside the project put an approval prompt in the thread. That prompt fired constantly for ordinary work (reading a sibling repo, a config file, a cached dependency), and if nobody clicked it within the permission timeout the tool call was rejected. Kimaki worked around it with a growing allow-list, an `/add-dir` command, and auto-granting directories from `#channel` mentions.

   All of that is gone. **External directory access is now `allow` for every path.**

   Kimaki writes `"external_directory": { "*": "allow" }` into its generated config. To protect specific folders, put `deny` or `ask` rules in your own `opencode.json`. Project config merges on top of that wildcard and the last matching rule wins, so your rules take priority while unlisted paths stay allowed:

   ```json
   {
     "$schema": "https://opencode.ai/config.json",
     "permission": {
       "external_directory": {
         "~/.ssh": "deny",
         "~/.ssh/*": "deny",
         "~/Documents/*": "ask"
       }
     }
   }
   ```

   **New `--restrict-directories` flag** restores the old behaviour if you want it globally:

   ```bash
   kimaki --restrict-directories
   ```

   The agent is then limited to the session working directory plus a few known-safe paths (`/tmp`, `~/.config/opencode`, `~/.opensrc`, `~/.kimaki`, and common toolchain caches). Everything else asks for approval in the thread.

   **Removed:**

   - `/add-dir` slash command. It only existed to widen a session past the `ask` default, which no longer applies.
   - Auto-granting a referenced project's directory when you mention `#channel` in a message. Mentions still resolve normally; they just no longer carry permission side effects.

   Worktree threads still deny the original checkout with or without the flag. That rule is directory isolation, not prompt avoidance: it keeps the agent from editing the main repo after the thread moved to a worktree. It is applied at session level so it also beats your `opencode.json`; only an explicit `--permission 'external_directory:allow'` on that session can override it.

2. **Free Whisper transcription fallback for gateway-mode installs** — voice message transcription now works out of the box, even with no OpenAI or Gemini API key configured.

   When a gateway-mode bot has no transcription key set, the CLI falls back to a free Whisper transcription endpoint on `kimaki.dev`, backed by Cloudflare Workers AI (`@cf/openai/whisper-large-v3-turbo`). This is authenticated with the same `clientId:clientSecret` credentials already used for gateway-proxy calls, so no extra setup is needed.

   ```
   gateway-mode bot, no API key
           │
           ▼
   kimaki.dev /api/transcribe  ──►  Cloudflare Workers AI (Whisper)  ──►  transcription text
   ```

   If this free fallback is rate-limited or unavailable, the CLI still falls back to the existing "add API key" button so you can bring your own OpenAI/Gemini key for full context-aware transcription (which supports detecting `/queue` and agent hints spoken in the voice message — the free fallback does not).

   Self-hosted bot installs are unaffected; this only applies to gateway mode, since it requires a registered `client_id`.

3. **Restored `/model-variant` and `/clear-queue` slash commands** — they were removed in favor of buttons attached to `/model` and `/queue` replies, but a direct command is still handy when you already know what you want to change without waiting for a reply message:

   ```bash
   /model-variant          # pick a thinking level for the current model
   /clear-queue             # clear all queued messages in this thread
   /clear-queue position:2  # clear only the message at queue position 2
   ```

   The button-based flows on `/model` ("Change thinking level") and `/queue` ("Remove from queue") still work as before.

4. **Fixed `sendMessage` failing with a Discord 400 error when rendering long markdown tables.** Tables with many rows and long cell values (for example `/worktrees` or `/tasks` output with long paths) could stay under Discord's 40-component budget while still exceeding the 4000-character total text limit for Components V2 messages. That combination silently failed to send. Table rows are now chunked by both the component count budget and the text size budget, splitting large tables across multiple messages when needed. A single row whose own content exceeds 4000 characters is also clamped instead of being sent as-is.

## 0.24.0

1. **Anonymous usage analytics via Strada** — Kimaki now measures install activity, projects, sessions, and turns without collecting personal data. A random install id is stored in `~/.kimaki/install-id` (or your `--data-dir`), and only these product events are emitted:

   - `bot_started` when the Discord bot is ready
   - `project_registered` when a project channel is mapped (`user` vs `default`)
   - `session_created` when a new OpenCode session is created
   - `turn_started` when OpenCode accepts a prompt or command (with `source` so retries can be excluded from DAU)
   - `turn_completed` on natural visible completions

   No Discord IDs, paths, prompts, or secrets are sent. Metrics are **active installs**, not people. Disable with `kimaki --no-analytics` or `KIMAKI_STRADA_ENABLED=0`.

2. **`KIMAKI_NO_DEFAULT_CHANNEL` env var for managed deployments** — disable automatic creation of the default Kimaki channel, welcome message, and tutorial thread when your deployment provisions project channels itself:

   ```bash
   KIMAKI_NO_DEFAULT_CHANNEL=1 kimaki
   ```

   Fixes [#175](https://github.com/remorses/kimaki/issues/175).

3. **Fewer Discord slash commands, same functionality** — secondary actions moved onto parent message buttons to free up command slots:

   | Removed | Replacement |
   |---|---|
   | `/screenshare-stop` | **Stop screen share** button on `/screenshare` reply |
   | `/model-variant` | **Change thinking level** button on `/model` |
   | `/unset-model-override` | **Clear session/channel override** button on `/model` |
   | `/toggle-worktrees` | **Turn on/off** auto-worktrees control in `/worktrees` |
   | `/clear-queue` | **Remove from queue** button on each `/queue` confirmation |

   `/vscode` also gained a **Stop VS Code** button. When Discord's 100-command limit is hit, registration priority is now: built-ins → agents (`*-agent`) → user commands → MCP prompts → skills (trimmed first).

4. **Scheduled tasks show who gets notified** — `kimaki task list` now prints `userId`, `agent`, and `model` columns, so you can spot tasks that notify nobody:

   ```
   id | status | message | channelId | userId | projectName | folderName | agent | model | ...
   5  | planned | Reply to unread emails | 1422... | - | my-project | GitHub | - | -
   19 | planned | Run daily news desk | 1532... | 5359... | chiavarinews | GitHub | - | opencode-go/deepseek-v4-flash
   ```

   A `-` in `userId` means no thread member gets added when the task fires, so it may go unseen.

   `kimaki task edit` can now set user, model, and agent on an existing task instead of delete + recreate:

   ```bash
   kimaki task edit 5 --user '535922349652836367'
   kimaki task edit 19 --model 'opencode-go/deepseek-v4-flash' --send-at '0 4 * * *'
   # empty string clears the override
   kimaki task edit 19 --agent ''
   ```

   `kimaki send --user` also now works with `--thread` and `--session`, re-adding the user as a thread member so scheduled thread reminders resurface a thread you left, even if it auto-archived.

5. **`/create-new-project` works from inside a thread** — previously it only worked from a text channel and replied with `This command can only be used in a text channel` when run from a thread. Now `/create-new-project name: my-new-app` works from either place, without interrupting the thread you're currently working in.

6. **Voice notes resume automatically after saving an API key** — if Kimaki needs an OpenAI or Gemini API key to transcribe your first voice note, saving the key now transcribes and sends that same note instead of asking you to record it again.

7. **`/abort` is easier to find** — its searchable description now includes stop, terminate, and cancel. Fixes [#176](https://github.com/remorses/kimaki/issues/176).

8. **Fixed missing system prompt on the first turn of OpenCode commands** — slash commands and leading `/command` messages now correctly get the Discord context Kimaki injects on normal turns (session/thread IDs, upload helpers, etc), since OpenCode's `session.command` API has no `system` field on its own.

9. **Fixed source builds failing due to a missing file** — `cli/src/analytics.ts` was referenced but never committed, breaking `pnpm --filter kimaki build` and `pnpm tsc` on a clean checkout. Published npm builds were unaffected since they ship a prebuilt `dist/`. Fixes [#182](https://github.com/remorses/kimaki/issues/182), fixes [#183](https://github.com/remorses/kimaki/issues/183).

## 0.23.1

1. **Removed retired skills from the npm package** — the bundled `batch`, `security-review`, and `simplify` skills no longer remain in fresh installs after being removed from Kimaki's skill set.

## 0.23.0

1. **Web search is available by default** — every Kimaki OpenCode session now enables the built-in Exa-powered web search tool without extra configuration or an API key. You can still set `EXA_API_KEY` for authenticated access and higher limits.

2. **Scheduled task prompts stay short and maintainable** — agents now put detailed recurring task instructions in a project file such as `tasks/weekly-test-suite.md`, then schedule a concise prompt that points to it:

   ```bash
   kimaki send --channel <channelId> \
     --prompt 'Read tasks/weekly-test-suite.md and follow instructions' \
     --send-at '0 9 * * 1'
   ```

   Agents also edit an existing cron task instead of creating duplicates when a task needs to run more often. For example, `0 9,18 * * *` runs one task at 09:00 and 18:00 UTC.

3. **`/clear-queue` shows what it removed** — clearing a thread queue now returns a numbered list of the discarded prompts and commands instead of only reporting the count.

4. **Deleted default channels stay deleted** — Kimaki no longer recreates the default project channel on startup after you intentionally remove it. The deletion is tracked independently for each Discord server.

5. **Forked worktree sessions consistently use the worktree checkout** — `apply_patch`, reads, edits, writes, and terminal commands no longer split operations between the new worktree and the source checkout.

6. **CLI subcommands reuse the running OpenCode server** — commands such as `kimaki session list`, `kimaki session archive`, and `kimaki send --wait` discover and health-check the bot's existing server instead of starting a redundant `opencode serve` process. Restarts now wait for the global event stream to reconnect before dispatching prompts, preventing replies and completion footers from being missed. Fixes [#170](https://github.com/remorses/kimaki/issues/170).

7. **Anthropic OAuth rotation recovers from expired refresh tokens** — accounts rejected with `invalid_grant` are removed from the rotation pool, then Kimaki switches to the next account and retries. If no accounts remain, authentication is cleared so you can log in again. Rate-limited accounts are still retained and rotated normally.

8. **One-time scheduled tasks are deleted after running** — completed one-shot tasks no longer accumulate in the local database or task listings. Cron tasks continue to reschedule normally.

9. **No empty completion footers** — when a model intentionally produces no visible text or tool output, Kimaki no longer posts a standalone session footer in Discord.

10. **Clearer worktree merge guidance** — agents in worktree sessions now use `kimaki merge-worktree` and retry after resolving rebase conflicts instead of leaving the merge workflow ambiguous.

11. **Clearer OAuth fallback action** — the login button now says **Paste authorization code or callback url**, matching the modal's existing support for either input.

## 0.22.0

1. **`--file` option for `kimaki send`** — attach local files (images, text files, PDFs) to Discord messages when creating threads or sending to existing ones.

   ```bash
   # Attach a screenshot to a new thread
   kimaki send --channel <channelId> --prompt 'Review this screenshot' --file ./screenshot.png

   # Attach multiple files to an existing thread
   kimaki send --thread <threadId> --prompt 'Here are the logs' --file ./error.log --file ./trace.txt
   ```

   Files are uploaded as Discord attachments on the starter message. Images and PDFs are passed to the AI model as visual context; text files are inlined into the prompt. File size is validated against Discord's 25 MB limit before upload. Not compatible with `--send-at` (scheduled tasks store prompts as text).

2. **`/new-session` now works inside threads** — previously `/new-session` only worked in text channels. When used in a thread, the new session inherits the same working directory (worktree or workspace), and the new thread is created in the parent text channel.

3. **`--all` flag for `kimaki project list`** — when multiple kimaki instances share the same Discord server (different machines), `--all` scans the Kimaki category to discover text channels created by other instances.

   ```bash
   # Show local projects only (default)
   kimaki project list

   # Include remote projects from other machines
   kimaki project list --all

   # Machine-readable with is_local field
   kimaki project list --all --json
   ```

   Remote projects show as `[remote]` with `(Not registered on this machine)` instead of a directory path. Use `--guild <id>` to specify which guild to scan when no local projects exist yet.

4. **Auto-resolve remote ref for worktree base branches** — when creating a worktree with `--base-branch main`, kimaki now fetches the latest from `upstream` (then `origin`) and uses the remote ref if it's strictly ahead of the local branch. Avoids creating worktrees from stale local branches. Explicit remote refs like `origin/main` are passed through unchanged. Closes [#138](https://github.com/remorses/kimaki/issues/138)

5. **Fix `/btw` and `. btw` suffix using wrong directory in worktree threads** — sessions forked via `/btw` or the `. btw` suffix, and user-defined OpenCode commands, now correctly use the worktree path instead of the base project directory.

6. **Fix `kimaki send --channel` ignoring worktree toggle** — `kimaki send --channel` now auto-creates worktrees when `/toggle-worktrees` is enabled for the channel or when the global `--worktrees` flag is set. Previously, worktrees were only created when `--worktree` was explicitly passed.

7. **Fix queue items removed by embed-only message updates** — Discord fires `MESSAGE_UPDATE` for link preview unfurling even when the user didn't edit the message. These events (`editedTimestamp = null`) no longer cause queued messages to be spuriously removed.

8. **Channel column in `/tasks` output** — scheduled task listings now show the associated Discord channel as a clickable mention between the Status and Prompt columns.

9. **Session ID shown alongside thread ID in system message** — agents now see both `--thread <threadId>` (preferred for cross-machine) and `--session <sessionId>` (fallback) in the system message, so they can reference the current session using either method.

## 0.21.0

1. **Guild name and ID in `kimaki project list`** — project listings now show which Discord server each channel belongs to, making it easy to distinguish channels with the same name across different servers.

   Human-readable output shows the server name next to each channel:

   ```
   #kimaki (Personal Server)
      Folder: kimaki
      Directory: /Users/morse/.kimaki/projects/kimaki
      Channel ID: 1505879613723906048
      Guild ID: 1422625037164351591
   ```

   JSON output (`--json`) includes two new fields (`guild_id`, `guild_name`). A warning is printed when the same directory is registered in multiple channels across guilds.

2. **New `kimaki project remove <channel_id>` command** — removes a single channel mapping from the local database without deleting the Discord channel. Useful for cleaning up duplicate or stale entries from multi-server setups.

3. **Parent session ID forwarding** — sessions started via `kimaki send` now pass `--parent-session <id>` so child sessions know who started them and can message back when asked.

   ```bash
   kimaki send --channel <channelId> \
     --prompt 'Help with this task' \
     --agent build \
     --parent-session ses_current
   ```

   Child sessions receive the parent ID in their system message with instructions on how to reply back.

4. **Run now button for scheduled tasks** — `/tasks` now shows a **Run now** button next to planned tasks so you can fire them immediately instead of waiting for the scheduled time.

   | Action | Button |
   | --- | --- |
   | Run early | **Run now** (planned tasks) |
   | Remove | **Delete** (planned or running) |

5. **Queue message deletion** — deleting a Discord message that is still waiting in the local queue now removes it before it drains into OpenCode. Previously, only editing a queued message to empty would remove it.

6. **Fix `kimaki send` crash in read-only directories** — long prompts (attached as files) now use `os.tmpdir()` instead of `process.cwd()/tmp`, so `kimaki send` works from read-only directories like `/var/www/`. Fixes [#159](https://github.com/remorses/kimaki/issues/159)

7. **Retry on Discord TLS certificate errors** — transient TLS failures like `unable to verify the first certificate` now exit with code 1 instead of 64 (`EXIT_NO_RESTART`), so the auto-restart wrapper recovers with backoff instead of stopping permanently.

8. **Fix setup commands in multi-machine mode** — `create-new-project` and `add-project` now work from any channel when multiple machines are connected to the same Discord server. Previously these commands were incorrectly blocked by the ownership check.

9. **Remove critique review instructions from system prompt** — the system prompt no longer includes the `bunx critique review --web` section (39 lines of instructions and 6 example commands), reducing prompt size.

## 0.20.1

1. **Fix user-defined commands not creating worktrees** — `-cmd`, `-skill`, and `-mcp-prompt` slash commands now correctly create worktrees in channels with worktrees enabled. Previously, running a command like `/review-cmd` would create a plain thread without a worktree, even though regular messages and `/agent` commands already respected the per-channel worktree setting.

2. **Fix bot not restarting after gateway reconnect limit without wrapper** — when running with `tsx src/cli.ts` (local dev, no `bin.ts` wrapper), the previous fallback used a detached `spawn()` + `process.exit(0)` which was unreliable. Now `selfRestart` always exits with code 1; the `bin.ts` wrapper catches it and restarts with exponential backoff and crash-loop detection. Running without the wrapper logs a warning suggesting `bin.ts`.

3. **Fail fast on oversized Discord file uploads** — `uploadFilesToDiscord` now checks each file's size before reading it into memory. If a file exceeds the bot limit (25 MB default, higher for boosted servers), it throws immediately with a clear error instead of sending to Discord and waiting for rejection.

4. **Add `description` field to bash tool prompt** — the system prompt now instructs models to always send a short `description` with each bash call. The field is shown in Discord as context for what the command does. The instructions are structured as a TypeScript interface so models follow the schema more reliably.

5. **Fix truncated bash commands missing ellipsis** — multiline commands displayed only the first line but without any visual indicator that the command was longer. Now always appends "..." when showing a partial command.

## 0.20.0

1. **Mention-prefixed messages now visible to the agent** — when a user sends a message in a thread that starts with `@mention` to another user (not the bot), it's added to the session context without triggering an AI response. The agent sees user-to-user conversation on the next turn, giving it better context about what's being discussed. Channel-level messages with leading mentions to other users are still ignored (no thread creation).

2. **Custom tools, MCP tools, and plugin tools shown in default verbosity** — the default `text_and_essential_tools` verbosity used a whitelist of known tool names, hiding any tool not in the list. Now the logic is flipped: only known read-only built-in tools (`read`, `glob`, `grep`, `describe-media`, `todoread`) are hidden. Everything else is shown by default.

3. **Fix `project add` and `project create` selecting wrong guild in gateway mode** — the guild selection heuristic fetched the most recent channel from the database, but that channel could belong to a different bot instance (e.g. old self-hosted bot). In gateway mode the proxy rejected the REST call and the fallback non-deterministically picked the wrong guild. Now multiple existing channels are tried before falling back to the guild cache, which in gateway mode is already filtered to authorized guilds.

4. **Fix quick agent commands not creating worktrees** — `/plan-agent <prompt>`, `/build-agent <prompt>` and other quick agent slash commands now correctly create worktrees when used from a project channel with worktree mode enabled. Previously these created plain threads without a worktree.

5. **Fix bash tool rendering with missing description** — newer opencode versions removed the `description` field from the bash tool schema, causing multiline or long commands to render as just `┣ bash` with no context. Now the first line of the command is shown truncated with `…` when no description is available.

## 0.19.0

1. **Compact session markdown export** — `kimaki session read` now renders tool calls as compact one-liners by default, showing the tool name, key parameters, and output line count instead of full YAML inputs and raw output blocks. This makes exported sessions much more readable and smaller, especially for sessions with many file reads and grep results.

   ```
   > 🛠️ **bash** command=echo hello, description=Print greeting (2 lines)
   > 🛠️ **read** filePath=src/config.ts (124 lines)
   ```

   Use `--verbose` to get the full tool output when you need it:

   ```bash
   kimaki session read <session-id> --verbose
   ```

2. **Fix `kimaki send` failing in CI/headless environments** — `kimaki send --channel <id> --prompt "..."` no longer requires a local SQLite database with channel-to-directory mappings. Previously, this mapping (populated when the bot runs locally) was required unconditionally, making it impossible to use `kimaki send` from CI runners or GitHub Actions. Now the local project directory mapping is only required for `--send-at`, `--wait`, and `--cwd`. The basic flow (post message, create thread, let the remote bot pick it up) works with just `KIMAKI_BOT_TOKEN`.

3. **Fix `--wait` and `--send-at` erroring after message was already sent** — the channel config requirement check now runs before posting the Discord message, so these flags fail early with a clear error instead of posting the message and then crashing.

## 0.18.0

1. **New `kimaki bot token` command** — prints the bot token for CI and automation use. In self-hosted mode it prints the Discord bot token; in gateway mode it prints the `clientId:clientSecret` credential.

   ```bash
   # Print your token (works in both self-hosted and gateway modes)
   kimaki bot token

   # Store it as a GitHub Actions secret
   kimaki bot token | gh secret set KIMAKI_BOT_TOKEN
   ```

   Set the output as `KIMAKI_BOT_TOKEN` in your CI environment to let `kimaki send` and other CLI subcommands authenticate without interactive setup.

2. **Harden gateway reconnect restart for sustained network outages** — previously, when the gateway proxy was unreachable (DNS down, network outage), kimaki would hit the 50-reconnect limit, trigger self-restart, crash during cleanup from uncaught discord.js shard errors, and permanently exit. Now uncaught exceptions during shutdown are suppressed, client listeners are removed before destroy, transient network errors on initial connection allow the wrapper to retry, and progressive restart backoff (2s → 4s → 8s → 16s, capped at 30s) prevents hammering DNS. The existing crash loop detector (5 crashes in 60s) still acts as the ultimate circuit breaker.

3. **Fix slash commands handled by the wrong machine in multi-machine setups** — when kimaki is installed on multiple machines sharing the same Discord guild via gateway proxy, interactions (slash commands, buttons, select menus, modals) were processed by every machine regardless of channel ownership. Now the interaction handler checks if the channel has a project directory configured in the local SQLite database before processing; if not, the interaction is silently ignored so the correct machine handles it.

4. **Fix workspace worktree setup and cleanup** — worktree creation now correctly parses `.gitmodules` inside the plugin-safe workspace adaptor so submodules initialize. Deleting a worktree from `/worktrees` now removes the matching OpenCode workspace record through the workspace SDK before deleting the local thread mapping, keeping OpenCode workspace state, git worktrees, and Kimaki thread metadata in sync.

5. **Fix multi-question Discord dropdowns submitting incomplete answers** — duplicate select interactions on one dropdown could submit empty answers for later questions. Kimaki now derives question completion from the actual answered question indexes instead of incrementing a counter.

6. **Add `--no-auto-upgrade` CLI flag** — disables the background auto-upgrade check on startup. Useful for pinned deployments or air-gapped environments.

   ```bash
   kimaki --no-auto-upgrade
   ```

7. **Fix gateway install URL on Windows** — the Discord OAuth install URL now opens correctly on Windows during onboarding. Thanks @TheLonelyDevil9 for #152!

## 0.17.1

1. **Fix gateway onboarding flow silently failing** — the CLI would get stuck on "Still waiting..." after the user authorized the bot. Discord doesn't always include `guild_id` in the OAuth callback URL (e.g. when previously authorized). Now the `guild_id` is cached in KV before the callback, `prompt` is set to `consent` so the authorization screen always shows, and specific onboarding errors are surfaced to the CLI instead of a generic timeout.

2. **Fix `/worktrees` and `/last-sessions` exceeding Discord limits** — these commands could exceed Discord's 40-component limit or 4000-char text limit for large worktree/session lists. Components are now truncated intelligently (removing rows from containers instead of dropping entire containers) with a notice showing how many items were hidden.

3. **Stop adopting another instance's default channel in shared guilds** — when two kimaki installations (different `client_id`) connected to the same Discord guild via the gateway proxy, the second instance would claim the first instance's "kimaki" channel. Each instance now only manages channels it created itself.

4. **Skip joining voice channels without an API key** — the bot no longer joins Discord voice channels when no Gemini API key is configured. Previously it would join and immediately fail. Now it logs a message telling the user to set an API key via `/audio-api-key`.

5. **Fix silent interaction errors** — interaction handler now properly distinguishes `deferReply` vs `deferUpdate` when following up, preventing "Unknown Webhook" errors on component interactions.

## 0.17.0

1. **xAI Grok Composer 2.5 Fast model available by default** — the `grok-composer-2.5-fast` model from xAI is now registered in Kimaki's default opencode config, so all users can select it via `/model` without manual configuration. 256k context, 256k output, supports attachments and tool calls.

2. **Forked sessions preserve the source model** — when `/btw` forks a side-question thread or `/new-worktree` creates a worktree from an existing thread, the new session now uses the same model as the source session instead of falling back to the default.

3. **Clear worktree marker on empty merge** — `/merge-worktree` now removes the worktree marker from a thread title when there are no commits to merge (branch is already up to date), instead of leaving it marked as unmerged.

4. **Improved `/btw` fork behavior** — forked sessions no longer proactively suggest sending messages back to the parent session. The agent only does so when the user explicitly asks.

## 0.16.0

1. **Gateway mode re-enabled in onboarding wizard** — the "Gateway (pre-built Kimaki bot)" option is available again when running `kimaki` for the first time. Discord raised the privileged intent threshold from 100 servers to 10,000 users on June 10, 2026, so the shared bot no longer needs verification.

2. **Long `--notify-only` messages are split instead of attached as files** — when `kimaki send --notify-only` has a prompt over 2000 characters, the content is now split into multiple Discord messages using the same markdown-aware splitter used in threads. Previously it was sent as a `.md` file attachment, making the content harder to read directly in the channel.

## 0.15.0

1. **New `kimaki session abort` command** — stop a running session without archiving the thread. The thread stays visible in Discord so you can inspect what happened. A "Session aborted via CLI" message is posted in the thread.

   ```bash
   kimaki send --channel 123 --prompt 'wrong stuff'
   # Output:
   # Session: ses_abc123
   # https://discord.com/channels/...

   kimaki session abort ses_abc123
   ```

2. **`kimaki send` now prints the session ID** — alongside the thread URL. For new threads, the CLI polls the database for up to 15 seconds waiting for the bot to create the session. For existing threads, the session ID is looked up immediately.

3. **Allow `--agent` and `--model` with `--thread`/`--session` in `kimaki send`** — previously the CLI rejected these flags for existing threads with "Incompatible options with --thread/--session". Now they are accepted and included in the thread prompt marker so the bot picks them up. Fixes #146

   ```bash
   kimaki send --thread 123456 --prompt 'fix the bug' --agent plan
   kimaki send --session ses_abc --prompt 'run tests' --model anthropic/claude-sonnet-4-20250514
   ```

4. **Allow `kimaki send --notify-only` to target any Discord channel** — previously every channel had to have a project directory mapping. Now `--notify-only` on a non-project channel posts the message directly without creating a thread. Scheduled tasks (`--send-at`) also work.

5. **Auto-reject permission requests in subagent sessions** — permission prompts from Task/subtask agents are now automatically denied instead of showing buttons that nobody clicks. This prevents subagent sessions from hanging indefinitely on permission prompts.

6. **Filter disabled skills from Discord slash command registration** — `--disable-skill` and `--enable-skill` flags now also prevent the corresponding skill commands from being registered as Discord slash commands, freeing up slots for commands the user actually wants. Fixes #145

7. **Parallelize `/btw` and `/new-worktree` commands** — session lookup, opencode init, and parent channel resolve now run concurrently in both commands, reducing latency.

8. **Pass parent session ID into `/btw`-forked sessions** — the agent in a forked session can now send messages back to the parent session using `kimaki send --session <parent_id>`.

9. **Clickable source thread links in fork/btw messages** — `/fork` now includes a clickable `<#threadId>` link to the source thread in the "Forked session created" message.

10. **Self-restart on gateway reconnect limit** — after 50 consecutive failed Discord gateway reconnect attempts, the process self-restarts using the same spawn-and-exit pattern as SIGUSR2 instead of retrying forever.

11. **Fix stale permission buttons when plugin auto-rejects** — permission buttons from previous prompts are now dismissed when the plugin auto-rejects.

## 0.14.0

1. **Configurable permission timeout with model continuation on deny** — new `--permission-timeout-minutes <minutes>` flag controls how long permission buttons stay active before auto-rejecting (defaults to 10 minutes). When a permission times out or the user clicks Deny, the model now sees it as a tool error and continues working (tries alternatives or explains what happened) instead of the session going dead silent. The timeout message also tells the model to mention the thread owner if the tool call is essential.

   ```bash
   kimaki --permission-timeout-minutes 30
   ```

   Closes #140

2. **Single global SSE connection replaces per-thread listeners** — previously every Discord thread opened its own SSE connection to the opencode server. With 20+ idle threads, all connections disconnected and reconnected simultaneously, flooding logs with reconnect messages. Now a single `/global/event` connection broadcasts events to all thread runtimes, matching how the opencode TUI works. Fixes #126

3. **Queue edit and removal notifications** — when a user edits a queued message in Discord, the thread now shows `⬦ **username** edited queued message`. If the edit removes the queue suffix, it shows `⬦ **username** removed message from queue`. The queue confirmation also tells users they can edit the message to update it.

4. **User input indicators for buttons, dropdowns, and file uploads** — action button clicks, question dropdown answers, and file uploads now show the `» **username:** action` prefix in Discord threads, matching the existing pattern for queued messages and agent commands.

5. **Fix `/model` and `/model-variant` not updating current session for global/channel scope** — selecting "global" or "channel" scope previously persisted the preference but the running session kept the old model until the next message. All three scopes now update the current session and restart the request with the new model.

6. **Fix bot becoming permanently unresponsive after gateway proxy outages** — `@discordjs/rest` calls `setToken(null)` on any 401 response. When the gateway proxy returned transient 401s, this killed the REST token permanently and every subsequent API call failed. The fix blocks null token values so the bot recovers automatically when the proxy comes back.

7. **Fix stale interrupt timers aborting unrelated generations** — the interrupt plugin now clears pending timers on errored assistant messages and on session idle events, preventing timers from surviving across turns and aborting later work.

8. **Worktree base branch discovery in system message** — the agent now gets instructions for finding its worktree starting point via `git merge-base` and `git symbolic-ref`, useful for diffs and merge decisions.

9. **Fix OpenCode server auth passthrough** — when `OPENCODE_SERVER_PASSWORD` is set (e.g. inherited from a parent OpenCode process), the SDK client now sends Basic auth headers so `session.promptAsync` and `event.subscribe` work correctly. Thanks @Dxee-e for #139!

10. **Prevent `@username` pings in scheduled task prompts** — scheduled task prompts become Discord thread titles, so raw `@username` triggered real pings on every task run. The system message now instructs the model to use Discord user ID mentions instead.

## 0.13.1

1. **Fix session interrupts being silently dropped** — sending a new message while the bot was mid-run (e.g. during a long tool call) often failed to abort and replay the queued message. Two root causes: the plugin's `ctx.client` didn't make REST calls reliably (now builds its own SDK client from `ctx.serverUrl`), and abort confirmation now polls session status instead of waiting on events that sometimes never arrived.

2. **Fix `/new-worktree` in existing threads forking to a separate thread** — running `/new-worktree` inside an active thread no longer switches the current thread in-place. The original thread keeps its session and checkout; a new thread gets the worktree, the forked session context, and the metadata for `/merge-worktree`.

3. **Fix OpenAI voice transcription** — voice messages configured with an OpenAI API key work again. The deprecated `gpt-4o-audio-preview` model is replaced with the current `gpt-audio` chat model.

4. **Fix kimaki shim aborting with `.env: not found`** — the relocatable shim at `~/.kimaki/bin/kimaki` no longer leaks `--env-file` flags from the bot's startup args. Running `kimaki` subcommands from directories without a `.env` file no longer crashes.

5. **Upgrade `@opencode-ai/sdk` and `@opencode-ai/plugin` to 1.15.11** — adapts to the newer SDK event types (top-level `id` field on every event) and centralizes error message extraction across SDK response shapes.

## 0.13.0

1. **New `--allow-mention` CLI flag** — control which Discord mention types the bot can trigger. Default is `users` only, which prevents the bot from pinging `@everyone`, `@here`, or roles. Repeatable flag to allow additional types:

   ```bash
   kimaki --allow-mention users --allow-mention roles
   ```

   Valid values: `users`, `roles`, `everyone`.

2. **Support editing queued messages via Discord message edits** — when a user edits a Discord message that is still waiting in kimaki's local queue (messages ending with `. queue`), the queue item is updated with the new content. If the edit removes the queue suffix, the item is removed from the queue entirely.

   ```
   User sends:    "fix the bug. queue"     → queued at position 1
   User edits to: "fix it properly. queue" → queue item updated
   User edits to: "fix it properly"        → item removed from queue
   ```

   Messages that were already dispatched to opencode (dequeued) are unaffected by edits.

3. **Change `btw` shortcut from prefix to suffix detection** — now only triggers when preceded by punctuation or a newline (e.g. `fix the bug. btw check tests`), matching the same pattern as the queue suffix. The text before `btw` continues in the current session while the btw prompt forks to a new thread.

4. **Make state-changing slash commands non-ephemeral** — `/upgrade-and-restart`, `/abort`, `/undo`, `/redo`, `/restart-opencode-server` replies are now fully visible to all users and trigger normal Discord notifications. Error replies remain ephemeral.

5. **Fix interrupt replay after abort** — kimaki now waits for OpenCode's post-abort idle event before replaying the interrupting user message, so the replay is not queued behind the cancelled run and its assistant response is visible in Discord. Fixes #133

6. **Fall back to default agent when requested agent not found** — if `kimaki send --agent foo` references an agent that doesn't exist in the project's opencode config, it logs a warning and uses the default agent instead of failing. Closes #136

7. **Use `caffeinate -s` for lid-close keep-awake** — the Mac stays awake even with the lid closed when on AC power. On battery, macOS still sleeps normally to preserve charge.

## 0.12.0

1. **New `--disable-sync` flag** — turn off background mirroring of external OpenCode sessions into Discord:

   ```bash
   kimaki --disable-sync
   ```

   When enabled (default), sessions started from the OpenCode CLI or TUI automatically appear as Discord threads in the matching project channel. Use `--disable-sync` if you only use Kimaki through Discord and don't need the mirroring. The background sync loop also now uses per-directory timeouts with proper cancellation, so one slow or unresponsive OpenCode server cannot block syncing for other projects.

2. **Opencode is no longer bundled** — Kimaki no longer downloads and pins a specific opencode version. It requires opencode to be installed globally. On startup, the bot checks PATH and prompts to install if missing via `curl -fsSL https://opencode.ai/install | bash`. This avoids version skew issues where an older bundled opencode ran alongside a newer global one. The `kimaki opencode` passthrough command has been removed accordingly.

3. **Discord embeds, polls, and forwarded messages are now visible to the AI** — previously, Discord embeds (link previews, rich embeds), polls, and forwarded message snapshots were invisible to the AI model. Now they are serialized as structured text and included in the message context. This also works for replied-to messages.

4. **State-changing slash commands are now visible to all users** — `/model`, `/model-variant`, `/agent`, `/verbosity`, `/toggle-worktrees`, `/toggle-mention-mode`, and `/unset-model` responses are no longer ephemeral. Everyone in the channel can see when someone changes the model or agent. Error-only early returns and credential-sensitive commands remain ephemeral.

5. **Fix quick agent commands with inline prompts** — using `/plan-agent <prompt>` now correctly starts or continues the session with the `plan` agent instead of only borrowing that agent's model while OpenCode still ran the previous agent.

6. **Harden Discord permission checks** — messages from uncached guild members now fetch the member before deciding access, autocomplete no longer exposes project metadata to unauthorized users, and live voice audio is ignored unless the speaker has Kimaki access.

7. **Fix model/provider select menu crashes** — select menus no longer crash when a model name or provider name is undefined or exceeds Discord's character limits.

## 0.11.0

1. **New `kimaki tts` command for text-to-speech audio generation** — generate speech audio from text using OpenAI (`gpt-4o-mini-tts`) or Google Gemini (`gemini-2.5-flash-preview-tts`). Provider is auto-detected from the API key prefix (`sk-*` = OpenAI, otherwise Gemini).

   ```bash
   # Generate audio file
   kimaki tts "Hello world" --voice alloy --output greeting.mp3

   # Generate and upload directly to a Discord thread
   kimaki tts "Build summary" --session ses_xxx
   ```

   API keys are resolved from the database (same keys set via `/transcription-key`), then falls back to `OPENAI_API_KEY` / `GEMINI_API_KEY` env vars.

2. **New `--allow-all-users` flag** — bypass role and permission checks so any Discord member can start sessions and use slash commands without needing the Kimaki role, Administrator, or Manage Server permissions. The `no-kimaki` role still blocks access even when this flag is enabled. Credential-sensitive commands (`/login`, `/transcription-key`) remain restricted to admins.

   ```bash
   kimaki --allow-all-users
   ```

3. **One-shot prompts on quick agent commands** — `/plan-agent`, `/build-agent`, and other quick agent commands now accept an optional `prompt` argument. When provided, the prompt is sent with that agent as a temporary override without changing the persistent agent preference:

   ```
   /plan-agent prompt: fix the login bug
   ```

   In a thread this enqueues on the existing session; in a channel it creates a new thread.

4. **Clear stale global Discord commands on startup** — Kimaki registers slash commands as guild commands so updates are immediate. Startup now also bulk-clears global commands for self-hosted bots, removing older commands that are no longer registered and preventing duplicate stale entries from staying visible in Discord.

5. **Truncated session error messages in Discord** — provider error payloads can include enormous response bodies. Kimaki now truncates error messages to 400 characters, keeping them concise while still showing the important prefix and provider status.

## 0.10.2

1. **Pinned opencode binary to v1.14.41** — Kimaki now downloads the opencode binary from GitHub releases on first run instead of relying on a globally installed binary. The binary is cached at `~/.kimaki/bin/opencode-{version}` and old versions are cleaned up automatically. The `OPENCODE_PATH` env var still works as an explicit override. This prevents new opencode releases from unexpectedly breaking Kimaki for all users.

2. **Fixed infinite event stream reconnect loop** — the bot no longer locks up when the opencode SSE endpoint closes the connection normally. The listener loop now uses exponential backoff (500ms up to 30s) before reconnecting, and backoff only resets after the stream delivers at least one event.

## 0.10.1

1. **Fixed event stream reliability** — reverted to per-directory event subscription, avoiding spurious events from other sessions leaking into the active thread.

## 0.10.0

1. **Auto-grant cross-project directory access via channel mentions** — mention a registered project channel like `#website` in your message and Kimaki automatically grants the active session access to that project's directory. Works on both thread-starting messages and follow-ups, so cross-project requests can inspect referenced folders without a manual `/add-dir` step first.

2. **New `kimaki session wait <sessionId>` command** — wait on an existing session without passing a project path. The command resolves sessions from the local database, blocks until OpenCode is idle (including through permission prompts), and prints the final session markdown to stdout.

3. **`kimaki send --cwd` supports project subfolders** — scheduled and immediate sends can now target a subdirectory of the channel project as the OpenCode working directory. This lets you keep a restricted `opencode.json` in a subfolder and run recurring tasks there:

   ```bash
   kimaki send --project /repo --cwd /repo/restricted-task --send-at '0 9 * * 1' --prompt 'Run the restricted task'
   ```

4. **Migrated local database from Prisma to Drizzle** — the CLI now uses Drizzle/libSQL for all local SQLite operations. Same on-disk database, same startup migration behavior, but Prisma is no longer bundled in the published package. This reduces install size and simplifies the database layer.

5. **Fixed startup healthcheck hangs** — Kimaki no longer gets stuck forever at `Waiting for OpenCode server...` when the server accepts the TCP connection but delays the HTTP response. Each healthcheck request now has a timeout and keeps polling. Fixes #123

6. **Fixed Hrana SQLite schema bootstrap** — fresh databases created through the local Hrana HTTP bridge now receive the same schema bootstrap as direct file connections, preventing `no such table: bot_tokens` errors on first startup.

7. **Fixed OpenCode 1.14 event stream handling** — adapted to OpenCode's global event subscription API so session events dispatch correctly. Thanks @ian-pascoe for #125.

8. **Improved session routing guidance** — agents are now told to use the current channel by default, only target another project channel or checkout path when the user explicitly asks, and only create worktrees when explicitly requested.

## 0.9.1

1. **Fixed worktree sessions for non-git-root project folders** — when worktrees are enabled but the configured project folder is not the git repository root, Kimaki now falls back to a normal session in that folder instead of creating a broken worktree record that makes every follow-up message reply with a worktree error. Fixes #112

2. **`kimaki tunnel` auto-detects port without `--port`** — when running `kimaki tunnel -- <dev server>`, Kimaki now waits for the dev server to print a localhost URL or port line and detects the port automatically. The `--port` flag is still available for servers that don't print a detectable port.

## 0.9.0

1. **Multi-provider OAuth account rotation** — Kimaki now manages OAuth account pools for both Anthropic and OpenAI. Accounts are rotated on rate-limit retries, and OpenAI tokens display extracted identity metadata when available:

   ```bash
   kimaki multioauth list
   kimaki multioauth anthropic list
   kimaki multioauth anthropic current
   kimaki multioauth openai list
   kimaki multioauth openai current
   kimaki multioauth openai check
   ```

2. **`kimaki send --user` works without Server Members Intent** — the `--user` flag now accepts raw Discord IDs and mentions directly, so servers that lack the privileged intent can still target users from the CLI:

   ```bash
   kimaki send --channel 123 --prompt 'Review this' --user '535922349652836367'
   kimaki send --channel 123 --prompt 'Review this' --user '<@535922349652836367>'
   ```

   Onboarding now only requires Message Content Intent. If member lookup fails, Kimaki shows fallback guidance instead of crashing.

3. **Respect manual Discord thread renames** — if you rename a thread after Kimaki created it, future OpenCode title syncs and bot restarts will preserve your custom name instead of overwriting it. Fixes #115

4. **Preserve Anthropic project instructions** — the system prompt sanitizer now only strips the OpenCode identity block, keeping project instructions, skill instructions, and agent context intact. Fixes #116

5. **Clearer `/merge-worktree` failures** — when the target worktree has uncommitted changes, the error now tells you to commit or clean the main worktree first instead of showing a generic git push failure.

6. **Fix voice agent selection** — casual mentions of agent names (like "ask the build agent what changed") no longer accidentally switch the active agent. Only clear command phrases at the start of a message trigger agent selection.

7. **Handle unreadable Discord messages** — when Message Content Intent is unavailable and Discord withholds text, Kimaki now tells the user to mention the bot instead of creating empty threads. Also points to `--mention-mode` for intentional setups.

8. **Removed personal-only skills from npm package** — shipped skills now exclude workflow-specific tools like `jitter`, `proxyman`, `x-articles` that belong in personal config.

9. **Quieter `kimaki project add`** — removed redundant pre-create log message during channel creation.

## 0.8.1

1. **Fixed Bun crash on startup** — `bunx --bun kimaki@latest` crashed with `TypeError: null is not an object (evaluating 'body.pid')` during Hrana server startup because Bun's `response.json()` can return `null` instead of throwing. Added null guards across all fetch `.json()` call sites.

## 0.8.0

1. **New `/last-sessions` command** — list the 20 most recently active sessions across all projects, sorted by last activity. Shows a table with clickable thread links and project names:

   ```text
   /last-sessions
   ```

2. **Model and agent banner on new sessions** — when a new session thread is created, Kimaki now sends a silent status message showing the active model and agent (e.g. "using anthropic/claude-sonnet-4 · build"), so you always know which model is handling your request.

3. **`/add-dir` now applies to busy sessions immediately** — previously the permission update only took effect on the next turn. Now Kimaki aborts and restarts any active run in the affected session so OpenCode picks up the new permissions right away. Idle sessions are left untouched.

4. **Resume idle sessions after permission replies** — permission accepts that arrive after OpenCode has already gone idle (e.g. from auto-rejected or interrupted runs) now resume the session automatically. Expired permission prompts also update their Discord message to explain the expiry.

5. **CLI JSON output is pipe-safe** — logger diagnostics are now routed to stderr so subcommands like `kimaki project list --json` can safely pipe stdout to `jq` without noise.

6. **Fix: resolved model now passed correctly to opencode user commands** — custom opencode commands receive the correct model override instead of the default.

## 0.7.1

1. **Fix: Claude subagent sessions (Task tool) now work correctly** — the Anthropic auth plugin now handles the subagent prompt structure. Subagent sessions spawned via the Task tool use a different system prompt format ("You are powered by the model named…" + `<env>` block) instead of the main-session `OPENCODE_IDENTITY` marker. The plugin now strips both patterns correctly, so Claude API calls from subagents no longer fail with malformed/oversized system prompts.

2. **Fix: working directory extraction from updated OpenCode system prompt format** — OpenCode changed its environment block from `<environment><cwd>/path</cwd></environment>` to `<env>\nWorking directory: /path\n</env>`. The plugin now reads the new `Working directory:` format first and falls back to the old `<cwd>` tag for backwards compatibility. Fixes incorrect per-session directory in multi-session and worktree setups.

3. **Fix: callout blocks now render as colored containers** — `<callout>` tags were getting the `⬥` text prefix because `<` was not in the markdown starters list. The prefix is now skipped for callout tags so the Discord Components V2 parser sees them correctly and renders them as accent-colored containers.

## 0.7.0

1. **New `/fork-subagent` command** — fork an active subagent task session into its own Discord thread. Shows a dropdown of running subagent tasks with their prompt previews. The new thread inherits the full session context (memory, tool outputs, event history) so you can continue the subagent's work independently:

   ```text
   /fork-subagent
   ```

2. **Callout containers in Discord** — the bot now renders accent-colored callout blocks (warnings, tips, action-required notes) as Discord Components V2 containers. Callouts can recursively include tables and action buttons, making structured responses easier to scan. The system prompt includes color-coded callout types: orange for warnings, blue for TODOs, red for tool failures, purple for gist summaries.

3. **`/add-dir` directory option now optional** — omit the directory argument to default to `*` (all directories) for the current session. Explicit paths are still resolved against the active worktree when provided:

   ```text
   # Allow all directories (no argument needed)
   /add-dir

   # Allow a specific directory (still works)
   /add-dir ../shared-data
   ```

4. **Fix: Anthropic plugin per-session directory resolution** — the Anthropic auth plugin now extracts the per-session working directory from the OpenCode identity block instead of using the server's cwd. Fixes incorrect file paths in multi-session and worktree setups.

5. **Fix: faster startup when replacing a running instance** — the Hrana database server now polls the old process every second during eviction instead of sleeping a fixed 6 seconds. Startup is faster when the old instance shuts down promptly while still allowing graceful cleanup.

## 0.6.0

1. **Subagent rate-limit handling** — when a task-created child session hits a provider rate limit (HTTP 429), kimaki now automatically aborts the subagent session instead of letting the error cascade to the parent. The parent task session recovers on its own, keeping rate-limit noise out of your Discord threads.

2. **Bash tool for the voice assistant** — the GenAI worker now includes a shell execution tool that can run commands in the project directory. It also supports remote skill loading: skill SKILL.md files fetched from URLs are cached locally and their metadata is injected into the tool description so the model can discover specialized workflows.

3. **Common toolchain caches pre-allowed** — zig, cargo, go build, and go pkg cache directories under `~` are now pre-allowed as external directories. Agents using these toolchains no longer trigger permission prompts for inspecting downloaded modules and build artifacts.

4. **Fixed infinite abort-replay loop on large contexts** — when the LLM took >3 seconds to return the first token (e.g. 239K token prompts), the interrupt plugin would abort and replay the message in a tight loop every 3 seconds. Replayed message IDs are now tracked to break the cycle.

5. **Fixed unscoped Discord toasts** — global plugin toasts without a session-scoped marker were being forwarded into unrelated Discord threads. Toasts are now only rendered when they carry a session ID, preventing rate-limit and status toasts from spamming conversations.

6. **Fixed Anthropic OAuth identity in system prompt** — the Anthropic auth plugin now correctly rebrands the openc0de identity and allows `~/.config/openc0de` as a valid config directory, fixing repeated auth failures.

7. **Fixed home directory resolution bug** — corrected path resolution for the user's home directory in opencode startup.

## 0.5.0

1. **New `/add-dir` Discord command** — expand the current session's directory access permissions without restarting. In a thread with an active session, run `/add-dir <path>` to grant the AI access to a specific external directory, or `/add-dir *` to allow all directories:
   ```text
   /add-dir ../other-project
   /add-dir /tmp/shared-data
   /add-dir *
   ```

2. **Worktree sessions can no longer edit the main checkout** — when a thread moves into a git worktree, existing and newly created sessions automatically deny write access to the original repo path. This prevents the agent from accidentally modifying the main branch while working in a worktree.

3. **System prompt drift notices show inline diff snippets** — the "Context cache discarded" toast now includes a short markdown diff snippet directly in Discord, instead of writing a debug file to disk. Makes it immediately visible which parts of the system prompt changed.

4. **`kimaki tunnel` now injects `TRAFORO_URL` into the child process** — apps launched through `kimaki tunnel` can read `process.env.TRAFORO_URL` to wire OAuth callbacks, webhook URLs, and absolute links to the public tunnel instead of localhost:
   ```bash
   kimaki tunnel -- sh -c 'BETTER_AUTH_URL=$TRAFORO_URL exec pnpm dev'
   ```

5. **Fixed OpenCode directory resolution for worktree sessions** — agent, model, provider, and config calls now pass the worktree-aware directory instead of the client default, so worktree sessions resolve against the active checkout correctly.

6. **Fixed OpenCode log chunking** — stderr/stdout from the opencode server process is now read line-by-line instead of splitting raw chunks, preventing garbled or merged log lines.

## 0.4.104

1. **Queued messages now keep moving while question dropdowns are open** — if the assistant asks a dropdown question and you queue a follow-up message, kimaki now hands off the first queued item immediately instead of waiting for the dropdown to be answered. This keeps the visible `» user:` dispatch indicator moving and prevents queued work from feeling stuck behind interactive prompts.

## 0.4.103

1. **`btw` message shortcut for side-question forks** — type `btw fix the auth bug` directly in a thread to fork the session with full context, without using the `/btw` slash command. Supports punctuation separators like `btw. check this`, `btw, why is this broken`, `btw: look at that`. Thread titles preserve the `btw:` and `Fork:` prefixes when OpenCode renames them.

2. **`--enable-skill` / `--disable-skill` flags** — control which bundled skills get injected into the model's system prompt:
   ```bash
   # only load specific skills
   kimaki --enable-skill drizzle --enable-skill errore

   # hide noisy skills
   kimaki --disable-skill jitter --disable-skill termcast
   ```
   Flags are mutually exclusive (whitelist vs blacklist) and repeatable.

3. **`/worktrees` now shows all worktrees, not just kimaki-created ones** — uses `git worktree list` as source of truth, enriched with DB metadata (thread links, timestamps). Surfaces kimaki-created, opencode-created, and manually created worktrees in a single table with a Source column.

4. **Shorter worktree folder names** — worktrees now live under `<dataDir>/worktrees/<hash>/<basename>` instead of the deeply nested opencode paths with `opencode-kimaki-` prefix. Shorter paths make the agent less likely to accidentally operate on the wrong worktree.

5. **`kimaki anthropic current-account`** — prints the currently active Anthropic OAuth account email for quick inspection.

6. **Fixed Anthropic system prompt losing working directory** — `sanitizeAnthropicSystemText` was stripping the OpenCode identity block which contains environment context (cwd, OS). The model now retains awareness of the current working directory after the Anthropic rewrite.

7. **Fixed duplicate question dropdowns** — repeated `AskUserQuestion` tool requests no longer produce duplicate Discord select menus. Stale contexts are cleaned up on answer, cancel, or expiry.

8. **Fixed queue drain dumping all messages at once** — answering a dropdown question no longer flushes every locally queued message into OpenCode simultaneously. Only the next queued message is dispatched, preserving normal one-by-one Discord indicators.

9. **Fixed duplicate task start messages** — repeated tool updates for the same part no longer post the same Discord line twice.

10. **Skills from `~/.config/opencode/skills/` now load correctly** — fixed path resolution for user-installed skills outside the bundled skills directory.

## 0.4.102

1. **Fixed OpenCode plugin failing to load in the published npm package** — kimaki now loads `dist/kimaki-opencode-plugin.js` in published builds instead of the TypeScript source entrypoint, which imported `.js` sibling files that don't exist under `src/` in the npm tarball. Users running kimaki under PM2 or npx saw `ERR_MODULE_NOT_FOUND: Cannot find module 'ipc-tools-plugin.js'` on startup; this is now fixed.

2. **`~/.opensrc` is now pre-allowed in OpenCode permissions** — agents can inspect cached opensrc package checkouts without triggering interactive permission prompts.

## 0.4.101

1. **Claude Max login works again when Anthropic shows the new third-party app billing prompt** — kimaki now rewrites Anthropic's transformed system prompt in the hook Anthropic actually reads, so OAuth login keeps working when Claude shows messages like "Third-party apps now draw from your extra usage" instead of silently falling back to a broken prompt state.

2. **`MEMORY.md` heading overview is now frozen per session** — kimaki snapshots the condensed `MEMORY.md` table of contents on the first real user message and reuses that same overview for the rest of the session. Editing `MEMORY.md` mid-session no longer mutates the active system prompt or invalidates the session cache; starting a new session still picks up the latest headings.

3. **`/login` now surfaces `opencode` and `opencode-go` providers** — the provider picker prioritizes both entries so they are easier to find when signing in through Discord:
   ```text
   /login
   ```

## 0.4.100

1. **`/vscode` now opens reliably through the Kimaki tunnel** — the browser editor no longer depends on Coderaft's `?tkn=` connection-token redirect flow, which could fail and return `Forbidden` after passing through the public tunnel. Kimaki now launches Coderaft without a connection token and returns the unique tunnel URL directly:
   ```text
   /vscode
   ```
   The session still auto-stops after 30 minutes, and the generated tunnel host remains high-entropy and hard to guess.

## 0.4.99

1. **Existing gateway installs now auto-migrate to `kimaki.dev`** — on startup, kimaki rewrites saved gateway proxy URLs from `discord-gateway.kimaki.xyz` to `discord-gateway.kimaki.dev` in local SQLite for gateway mode. This prevents legacy endpoint drift that could cause Discord interactions to time out with "application did not respond".

## 0.4.98

1. **New `/vscode` Discord command** — open the current project or worktree in browser VS Code (Coderaft) through a private tunnel, with automatic 30-minute shutdown. This is useful for quick remote edits without leaving Discord:
   ```text
   /vscode
   ```

2. **`kimaki.dev` is now the default domain for new sessions and links** — default onboarding website URL, gateway proxy URL, and tunnel-based features now point to `kimaki.dev`. Existing `kimaki.xyz` routes remain supported during migration.

3. **System prompt drift notices are less noisy** — drift detection now waits until system-transform hooks finish mutating the prompt before comparing turns, reducing false positives in "Context cache discarded" toasts.

## 0.4.97

1. **Anthropic account CLI commands are now visible in help** — `kimaki anthropic account list/add/remove` commands appear in normal `--help` output. `remove` now accepts either a 1-based index or a stored email address for easier cleanup.

2. **Anthropic account identity persisted across OAuth rotation** — kimaki fetches your Anthropic profile email and account IDs during login and stores them alongside credentials. Account records are deduplicated by stable identity so rotating tokens doesn't create phantom duplicate entries.

3. **Anthropic plugin toasts scoped to the active session** — account-switch and rewrite warnings now appear only in the Discord thread that triggered the event instead of broadcasting to all threads.

4. **Worktrees now branch from current HEAD** — new worktrees start from whatever your local checkout is at, including commits that haven't been pushed yet. Previously, only the remote `origin/HEAD` was used as the base.

## 0.4.96

1. **System prompt drift toasts now route to the correct Discord thread** — toasts from the `systemPromptDriftPlugin` are now scoped to the active session's thread. A hidden session marker is appended in the plugin and stripped before rendering, so drift notices appear only in the thread that triggered the event instead of broadcasting globally.

2. **Simpler debug filenames for system prompt drift** — saved system prompt and diff files now share a timestamped basename (e.g. `2026-04-08T10-01.md` / `2026-04-08T10-01.diff`) instead of using the session ID, keeping the debug paths shorter and each event self-contained.

3. **Cleaner drift toast copy** — diff and latest-prompt paths are now shown as inline code; wording is lower-cased and the extra explanatory sentence is removed to keep the notice concise.

## 0.4.95

1. **Fixed Claude Max subscription prompt stripping** — instead of replacing the entire system prompt or splicing out the whole OpenCode identity block, kimaki now removes only the section from `"You are OpenCode…"` up to `"# Code References"`, preserving the rest of the prompt that Anthropic's API expects. This restores correct behaviour for Claude Pro/Max OAuth users. Shows a toast error if the expected marker is not found.

2. **Fixed discord.js CJS interop in plugin chain** — the plugin loader now uses a namespace import for discord.js to avoid CJS/ESM interop crashes when running inside the OpenCode plugin host process.

## 0.4.94

1. **Fixed Claude Max subscription support** — the error message "Third-party apps now draw from your extra usage, not your plan limits" no longer breaks authentication. Kimaki now correctly detects active Max subscriptions and continues using them without requiring a re-login.

2. **New `systemPromptDriftPlugin`** — detects when the effective system prompt changes between turns inside an OpenCode session. When drift is detected, it writes a unified diff to the Kimaki data directory and shows a Discord toast with addition/deletion counts, making it easy to spot which plugin is busting the prompt cache and driving up rate-limit usage.

3. **Log output is now capped at 1 000 characters per argument** — prevents runaway log files when tools return very large outputs. Truncated portions show a `… [truncated N chars]` suffix so nothing is silently dropped.

4. **Softer wording on worktree directory reminders** — the mid-session reminder injected when switching to a worktree now says "You should read, write, and edit files under …" instead of "You MUST …", reducing unnecessary alarm in the agent's context.

## 0.4.93

1. **Claude account rotation is now visible in Discord** — when Anthropic OAuth hits a rate limit or auth failure and kimaki rotates to another saved Claude account, the thread now shows a toast-style notice with the account labels so you can see which account it switched from and to.

2. **`/merge-worktree` conflict recovery now preserves both sides more reliably** — when a rebase conflict happens during merge, the follow-up AI instructions now explicitly walk through reading the merge base, both sides' commit history, and both diffs before editing conflicted files. This reduces the chance of the model dropping a fix or feature while resolving conflicts.

3. **Agent-switch replies now say when the change applies** — thread-scoped `/agent` and quick `/<agent>-agent` commands now tell you the new agent takes effect on the next message, instead of implying the running turn changed immediately.

4. **Footer keeps more of long folder and branch names** — kimaki now truncates footer folder and branch labels at 30 characters instead of 15, so project info stays readable without overflowing Discord.

## 0.4.92

1. **Fixed `/command-cmd` prompts being sent to the model when the bot starts up** — when using `kimaki send --prompt '/hello-test-cmd'` (or any `/commandname-cmd` prompt), the command was routed as plain text to the model instead of being executed via `session.command`. This happened because the registered commands list is empty during the gateway startup race (before `backgroundInit` completes). The detector now falls back to suffix-stripping (`-cmd`, `-skill`, `-mcp-prompt`) when the list is empty, so commands are correctly routed regardless of startup timing. Fixes [#97](https://github.com/remorses/kimaki/issues/97).

2. **Footer truncates long folder and branch names** — project directory names and branch names longer than 15 characters are now capped with a `…` suffix so the footer line stays compact in Discord.

3. **Subagent sessions excluded from external sync** — helper task sessions (whose title ends with `subagent)`) no longer create or update mirrored Discord threads in external sync, reducing noise.

## 0.4.91

1. **New `--cwd` flag for `kimaki send`** — start a session using an existing git worktree directory instead of the main project directory:
   ```bash
   kimaki send --channel <id> --prompt 'task' --cwd /path/to/worktree
   kimaki send --channel <id> --prompt 'task' --cwd /path/to/worktree --send-at '2026-04-07T09:00:00Z'
   ```
   The path is validated against `git worktree list` to ensure it belongs to the project. If `--cwd` points to the main project directory it is silently ignored.

2. **Discord reply context in prompts** — when you reply to a Discord message in a session thread, the agent now sees what message you replied to as part of the turn context. Useful for referencing earlier responses without quoting them manually.

3. **Fixed queued prompts being dropped after an interrupted session** — when OpenCode aborted a running turn (e.g. a long tool call), follow-up messages queued via `/queue` or the bot's queue mechanism were silently discarded or sent to the wrong model. The interrupt plugin now replays the original queued message with its full prompt parts, agent, and model context after abort.

4. **Fixed external sync session discovery** — the external sync poller reverted to per-directory session listing which reliably finds active sessions. The previous global endpoint caused sync to miss sessions and show stale state in linked channels.

5. **Fixed OpenCode plugin compatibility with recent OpenCode releases** — resolved plugin startup failures caused by clack logger imports and plugin logging isolation issues that broke after upstream OpenCode changes.

6. **OpenCode server warnings and errors now appear in kimaki logs** — opencode server log output at warning level and above is forwarded to `~/.kimaki/kimaki.log`, making it easier to debug server-side issues without checking separate log files.

7. **Removed automatic Kimaki Discord role management** — the bot no longer auto-creates or repositions a "Kimaki" role in your server on startup. Role management is left to server admins.

## 0.4.90

1. **Fixed `/btw` forked sessions continuing the parent task** — the forked thread now only answers the side question and does not resume or reference whatever the original session was working on. The prompt is wrapped with explicit framing so the model stays focused on the question.

2. **Fixed `external_directory` permission defaults being overridden** — kimaki was injecting a catch-all `'*': 'ask'` rule that silently overrode whatever you set in your project's `opencode.json`. The wildcard is now removed; only the specific directory allowlists (tmpdir, `~/.config/opencode`, `~/.kimaki`, project dir, worktree origin) are kept. Fixes [#90](https://github.com/remorses/kimaki/issues/90) and [#92](https://github.com/remorses/kimaki/issues/92).

3. **`kimaki project create` now respects `--projects-dir`** — the root command already accepted `--projects-dir` but the `project create` subcommand didn't, so running it standalone always used the default path. Now `kimaki project create my-app --projects-dir /custom/path` works as expected.

4. **Added CI workflow for integration tests** — automated test runs on every push to catch regressions early.

## 0.4.89

1. **New `--injection-guard` flag for `kimaki send`** — enable prompt-injection scanning only for the session you are starting, without turning it on globally for the whole project:
   ```bash
   kimaki send --prompt 'Review this repo safely' --injection-guard 'bash:*'
   kimaki send --thread <thread-id> --prompt 'Continue with web checks' --injection-guard 'webfetch:*'
   ```
   Patterns use the form `tool:argsGlob`, and you can repeat the flag multiple times to scan several tool families in one session.

2. **Fixed scheduled sends to existing sessions** — `kimaki send --session ... --send-at ...` now reliably wakes the target thread instead of posting a message that leaves the session idle.

3. **Fixed dynamic command threads losing their arguments** — when a slash command like `/<name>-cmd`, `/<name>-skill`, or `/<name>-mcp-prompt` starts a new thread, the starter message and thread title now include the full command invocation instead of dropping the arguments.

4. **Fixed worktree folder-switch reminders** — when a session moves into a new worktree, kimaki now reminds the model about the exact previous folder it must stop editing, reducing accidental reads or writes in the old directory.

## 0.4.88

1. **Built-in prompt injection guard** — kimaki now ships with `opencode-injection-guard`. Opt-in: create `.opencode/injection-guard.json` (even an empty `{}`) in your project to activate it. A fast LLM judge inspects tool call outputs before they reach the main agent, blocking injected instructions from hijacking your coding sessions.

2. **Fixed project-level `opencode.json` permissions being ignored** — kimaki's default permissions (like `external_directory: ask`) were overriding your project's `opencode.json` settings because they were injected via `OPENCODE_CONFIG_CONTENT` which loads last in opencode's config chain. Kimaki now writes its config to `~/.kimaki/opencode-config.json` and uses `OPENCODE_CONFIG` (file path), which loads before project config — so your project-level permission settings are correctly respected. Fixes [#90](https://github.com/remorses/kimaki/issues/90).

3. **Fixed `kimaki send` thread creation race causing DiscordAPIError[160004]** — `kimaki send` posts a starter message then creates the thread via REST. A recent change accidentally caused the bot's GuildText handler to also try calling `startThread()` on the same message, triggering a "thread already created" error. The GuildText handler now skips messages with a start marker.

4. **Updated OpenCode SDK to 1.3.7** — picks up latest OpenCode improvements.

## 0.4.87

1. **New `/btw` command** — fork the current session into a new thread and immediately send a prompt, without replaying past messages:
   ```
   /btw prompt: why is the auth module structured this way?
   ```
   Useful for side questions or tangents without polluting or blocking the original thread. The forked thread inherits the full session context and starts working right away.

2. **Fixed slash command registration exceeding Discord's 100-command limit** — with many agents, skills, and MCP prompts, the total could exceed Discord's hard cap and cause registration errors. Dynamic commands are now registered in priority order (agents → user commands → skills → MCP prompts) and trimmed at 100. Three rarely-used static commands were removed to free slots: `stop` (duplicate of `/abort`), `memory-snapshot` (use `kill -SIGUSR1` instead), and `toggle-mention-mode`.

## 0.4.86

1. **Fixed voice messages getting lost when a question dropdown is pending** — sending a voice message while the AI's question dropdown is showing no longer discards the voice content. Previously, `message.content` (empty for voice) was passed as the question answer, sending `""` to the model, and the early-return prevented transcription from ever running. Now the empty-content message properly unblocks OpenCode's question waiter and flows through normal transcription, arriving as the next user message after the model responds.

## 0.4.85

1. **Fixed infinite reconnect loop after gateway proxy restart** — after a failed RESUME, the proxy now sends an `INVALID_SESSION` payload and properly drains the WebSocket sink before teardown, so the client reconnects cleanly instead of looping indefinitely.

2. **Fixed `ClientReady` errors crashing the bot silently** — unhandled rejections thrown inside the `ClientReady` handler are now caught and logged instead of taking down the process.

3. **Fixed slash commands being mirrored by external sync** — slash commands like `/errore-skill` dispatched from Discord were missing the `<discord-user />` origin tag (because `session.command()` doesn't accept synthetic text parts), causing external sync to treat them as external messages and mirror them as `» user: …`. The tag is now appended to command arguments so origin detection works correctly.

4. **Fixed Discord origin detection in command-argument text** — the origin metadata parser previously only matched the tag when it was the entire string (anchored `^…$`) and only looked in synthetic text parts. It now matches the tag anywhere in text and checks all text parts (synthetic first, non-synthetic as fallback).

## 0.4.84

1. **New `--projects-dir` flag** — set a custom directory where new projects are created:
   ```bash
   kimaki --projects-dir ~/my-projects
   ```
   Defaults to `<data-dir>/projects` if not set. The directory is created automatically if it doesn't exist.

2. **`kimaki tunnel --kill` flag** — kill any existing process on the port before starting the tunnel:
   ```bash
   kimaki tunnel --kill
   kimaki tunnel -k
   ```
   All tunnel usage examples in the system message and onboarding tutorial now include `--kill` so agents always free stale ports automatically.

3. **Screenshare links are now private by default** — `/screenshare` replies ephemerally, the default lifetime is 30 minutes, and tunnel IDs use 128-bit random values so leaked hosts are much harder to guess.

4. **Fixed queued messages getting stuck after question dropdown answered** — when a user answered a pending question via the Discord select menu, queued messages could stay stranded indefinitely. Queued items are now handed off to OpenCode immediately after the question reply instead of waiting for a separate idle event.

5. **Fixed external sync treating kimaki-initiated sessions as external** — the external sync poller was mirroring sessions owned by kimaki itself, creating duplicate `Sync:` threads. Detection now uses a pure event-based check (presence of `<discord-user />` in the latest user message) instead of a DB lookup, so it's accurate even when the DB entry hasn't been written yet.

6. **Fixed external sync missing Discord origin when message-id is absent** — bot-initiated threads weren't passing `sourceMessageId` to the ingress path, causing the origin parser to return null and mistakenly mirror those turns as `» user: hi`. Both the parser and the ingress call are now fixed.

7. **Fixed gateway reconnection crashes** — the forced gateway relogin mechanism was interfering with discord.js's own exponential-backoff reconnect logic, causing uncaught exceptions on handshake timeouts that killed the process. discord.js reconnection now handles recovery on its own.

## 0.4.83

1. **External OpenCode session sync** — kimaki now mirrors OpenCode sessions started outside Discord (e.g. from the CLI or another editor) into tracked Discord project threads automatically. Sessions are polled every 5 seconds, a new thread is created prefixed with `Sync:`, and messages stream in just like a normal kimaki session. Typing indicators show while the external session is busy.

2. **Two-way external sync** — replies sent in the synced Discord thread are forwarded back into the external OpenCode session. If you switch back to the CLI to continue a conversation, kimaki detects the new CLI-originated messages and re-claims the thread so sync keeps flowing.

3. **Live voice sessions switched to Gemini 2.0 Flash Live** — Discord voice sessions now use Google's latest lower-latency live audio model for faster, more natural conversations.

4. **Fixed scheduled thread prompts not triggering** — tasks scheduled against an existing thread were posted as bot messages that the bot's own-message guard was silently ignoring. Scheduled tasks now use the canonical start-marker path so they fire correctly.

5. **Fixed abort race before next message** — when a user sent a new message while a permission prompt was pending, the abort was fire-and-forget and the new message could race with the dying run. The abort now waits for `session.idle` (up to 2s) before the next message is enqueued.

6. **Suppressed notifications for intermediate queue steps** — permission prompts, question dropdowns, and footer messages now send silently when the thread queue has pending items. Only the final message in a queue notifies the user.

7. **SQLite cleanup on channel deletion** — deleting a Discord channel now removes all orphan rows (`channel_directories` and children) from the local SQLite database. `kimaki project list` no longer shows ghost entries, and a new `--prune` flag removes any remaining stale entries.

8. **Fixed OpenCode server restart on bot shutdown** — SIGINT was not suppressing the auto-restart loop, causing orphan OpenCode server processes to spawn after the bot exited. Both SIGINT and the `shuttingDown` flag now correctly suppress restarts.

## 0.4.82

1. **`/restart-opencode-server` now re-registers slash commands** — after restarting the OpenCode server, kimaki immediately re-registers all Discord slash commands (built-in + user commands + agents). New or changed commands, agents, and plugins are picked up without a full bot restart.
2. **Buttons and dropdowns stay alive for 24 hours** — permission prompts, question dropdowns, and file upload dialogs previously expired after 5 minutes (IPC stale TTL) and thread runtimes were disposed after 1 hour. Both are now 24 hours, so users who return the next day can still click pending buttons and selects.

## 0.4.81

1. **Fixed bot ignoring worktree and bot-created threads** — threads created by `/new-worktree`, `/fork`, or `kimaki send` were silently ignored because the thread guard (GitHub #84) checked for a non-empty session ID in the DB, but `createPendingWorktree` writes an empty `session_id`. The bot now also checks `thread.ownerId` — if the bot created the thread, it always responds.
2. **New `/memory-snapshot` command** — write a V8 heap snapshot to disk on demand for debugging memory issues. The snapshot is saved to `~/.kimaki/heap-snapshots/`.
3. **Fixed Anthropic OAuth token exchange race** — moved OAuth token exchange and refresh to an isolated Node helper to avoid 429 rate-limit responses and duplicate token exchanges when the browser callback lands.
4. **Fixed OOM from unbounded `session.diff` event strings** — `session.diff` events carrying large patch payloads are now dropped from the event buffer, and all buffered event strings are recursively pruned to a safe max length.

## 0.4.80

1. **Built-in Anthropic OAuth authentication** — the Anthropic OAuth plugin now ships with kimaki and loads automatically. No need to manage a separate plugin file in `~/.config/opencode/plugins/`. Log in with `/login` → Anthropic → OAuth and kimaki handles the PKCE flow, token refresh, and Claude Code request rewriting.

2. **New `kimaki task edit` CLI command** — edit the prompt and/or schedule of a planned task without deleting and recreating it:
   ```bash
   kimaki task edit <id> --prompt "Updated task description"
   kimaki task edit <id> --send-at "tomorrow at 9am"
   kimaki task edit <id> --prompt "New prompt" --send-at "every day at 8am"
   ```
   Only works on tasks in `planned` state.

3. **New `kimaki session discord-url` CLI command** — print the Discord thread URL for a given OpenCode session ID:
   ```bash
   kimaki session discord-url <session-id>
   kimaki session discord-url <session-id> --json
   ```
   `--json` returns `{ url, threadId, guildId, sessionId, threadName }` for scripting.

4. **Paginated select menus for `/model` and `/login`** — Discord caps select menus at 25 options, silently dropping anything beyond that. Providers like OpenRouter expose 162+ models, making many unreachable. Select menus now paginate with "← Previous page" / "Next page →" navigation so all providers and models are accessible.

5. **Fixed `/redo` to step forward one message at a time** — previously `/redo` jumped all the way back to the latest state in one shot. It now matches OpenCode TUI behavior: each `/redo` moves one user message forward (symmetric with `/undo`), so 3 undos require 3 redos to fully restore.

6. **Fixed OOM crash during long sessions** — assistant `message.updated` events were passing through the event buffer uncompacted, each carrying the full cumulative parts array (all tool outputs and text). With 1000 buffer entries, memory could exceed 4GB and trigger a V8 OOM kill. The buffer now strips `parts`, `system`, `summary`, and `tools` from all message events, keeping only the lightweight metadata needed for derivation.

7. **Fixed voice attachment detection and empty prompt guard** — improved detection handles cases where Discord omits `contentType` on uploaded audio files (checks duration, waveform, and file extension as fallbacks). Added a guard to skip sending empty prompts when voice transcription fails or produces no text.

8. **Fixed prompt.md wrapping in Discord file preview** — long-line prompts sent as file attachments are now word-wrapped at 120 chars before upload, so Discord's file viewer renders them readably instead of requiring horizontal scrolling.

9. **Fixed `/undo` and `/redo` error handling** — SDK errors on `session.get` and `session.messages` calls now bail early with the error message instead of silently proceeding with wrong behavior.

## 0.4.79

1. **New `/tasks` command** — list and cancel scheduled tasks created with `kimaki send --send-at`:
   ```
   /tasks        — show active scheduled tasks with Cancel buttons
   /tasks --all  — include completed and failed tasks
   ```
   Each row shows the task's schedule, next run time, status, and a Cancel button for active tasks.

2. **New `--permission` flag for `kimaki send`** — restrict which tools an OpenCode session can use on a per-send basis:
   ```bash
   kimaki send 'Fix the bug' --permission 'bash:deny'
   kimaki send 'Review only' --permission 'edit:deny' --permission 'write:deny'
   kimaki send 'Run tests'   --permission 'bash:git *:allow'
   ```
   Format is `tool:action` or `tool:pattern:action`. Rules are appended after base permissions so they take priority.

3. **Fixed `/undo`** — now correctly aligns with OpenCode's TUI behavior. Passes the last user message ID (not the assistant message ID) to `session.revert()`, and removes manual message deletion — cleanup happens automatically on the next prompt.

4. **Fixed error replies now trigger Discord notifications** — error messages from failed sessions, permission denials, and voice errors were using silent flags and easy to miss. They now send proper Discord notifications.

5. **Fixed bot responding to non-kimaki threads** — the bot was processing all threads in configured project channels, including user-created threads with nothing to do with kimaki. It now ignores threads that don't have an existing session unless explicitly @mentioned.

6. **Fixed `/login` code-mode OAuth** — when a provider returns `method="code"` (e.g. SSH-based flows), a "Paste authorization code" button now appears so users can complete the flow. Previously the context was deleted immediately, making code mode a dead end.

7. **Fixed queue messages not dispatching when action buttons are shown** — queued messages now dispatch immediately when the session becomes idle, even if action buttons are still visible. Previously the queue was blocked unnecessarily while buttons were on screen.

8. **Fixed cron task timezone** — cron schedules (e.g. `0 10 * * *`) are now always evaluated in UTC, matching what the system message tells the model. Previously they fired at the machine's local time, which was wrong when the server is in a different timezone.

9. **Startup time ~40% faster** — three optimizations reduce time-to-ready: OpenCode health poll interval dropped from 1000ms to 100ms, the OpenCode server now starts earlier (overlapping with Discord login), and `which opencode` / `which bun` checks run in parallel.

10. **Fixed `/login` error messages and stale context cleanup** — consistent error parsing across all login steps, and pending login contexts are now cleaned up on failure instead of lingering until TTL.

## 0.4.78

1. **New `/screenshare` command** — share your screen via noVNC directly in the browser. Works on macOS (uses built-in Remote Management) and Linux (spawns x11vnc):
   ```
   /screenshare        — start screen sharing, bot replies with a noVNC URL
   /screenshare-stop   — stop the active session
   ```
   Also available as `kimaki screenshare` from the CLI (runs until Ctrl+C). Sessions auto-stop after 1 hour. One active session allowed per guild. The in-process websockify bridge replaces the Python websockify dependency — no extra installs needed.

2. **Fixed plugin part IDs failing OpenCode validation** — OpenCode requires all part IDs to start with `prt_`. The plugin hooks (MEMORY.md injection, time-gap notice, memory save reminder, git branch injection, onboarding tutorial) were generating bare UUIDs, causing a ZodError at runtime. All five are now correctly prefixed.

3. **Fixed screenshare tunnel not cleaning up on connect failure** — if the tunnel failed to connect or timed out, the `TunnelClient` kept trying to reconnect in the background. It is now explicitly closed on error so no orphaned reconnect loops are left running.

4. **Fixed screenshare startup on Linux** — replaced a blind 1-second sleep after spawning x11vnc with a port-readiness poll (100ms interval, 3s max). The startup now fails immediately if x11vnc exits early instead of hanging.

## 0.4.77

1. **Fixed session hang after dismissing permission prompts** — when a user sent a new message while a permission prompt was blocking a previous run, the blocked run would hang indefinitely. Now pending permission requests are rejected immediately when a new message arrives, so the follow-up can proceed without waiting.

2. **`kimaki` available as a direct command inside OpenCode sessions** — agents can now call `kimaki` directly (without `npx` or `bunx`) inside OpenCode sessions. A small cross-platform shim is injected into the server PATH so `kimaki session archive`, `kimaki user list`, etc. work the same way regardless of whether kimaki was launched via a global install, npm, pnpm, or a transient npx/bunx invocation.

3. **Fixed selected model lost after interrupt/resume** — when a session was interrupted mid-run (e.g. via `/model` switch) and then resumed, the resumed run fell back to the default model instead of the user's selection. The interrupt plugin now captures and carries the chosen agent/model into the resume call.

4. **Fixed Windows opencode startup** — `where opencode` output is now normalized before picking a binary so Windows installs prefer npm shim paths over raw non-executable entries or multiline `OPENCODE_PATH` values. `.cmd` launches are routed through `cmd.exe` with `windowsVerbatimArguments` for correct argument quoting on Windows.

5. **Fixed voice message transcription for m4a/mp4 audio** — audio MIME values including m4a aliases are now normalized before provider handling. m4a files are transcoded to WAV via ffmpeg for OpenAI `input_audio` compatibility, while OGG/Opus conversion continues on its own path.

6. **Fixed opencode `tool-output` directory access** — the `tool-output` directory (used by opencode for file outputs) is now allowed by default so agents can write outputs without hitting permission errors.

## 0.4.76

1. **SSE wire format for programmatic gateway events** — `kimaki --gateway` in headless/non-TTY mode now emits events using the SSE wire format (`data: {...}\n\n`) instead of bare JSON lines. This lets consumers use the `eventsource-parser` npm package to reliably extract events even when log noise, warnings, or spinner output is interleaved on stdout:
   ```ts
   import { createParser } from 'eventsource-parser'
   const parser = createParser((event) => {
     if (event.type === 'event') {
       const e = JSON.parse(event.data) // ProgrammaticEvent
     }
   })
   // pipe kimaki stdout chunks into parser.feed(chunk)
   ```
   The event shape is unchanged (`install_url`, `authorized`, `ready`, `error`).

2. **Default channel and welcome message created in headless mode** — when spawning `kimaki --gateway` programmatically (non-TTY), the default `#kimaki` channel and onboarding welcome thread are now created automatically after the bot connects, matching what the interactive setup flow does.

3. **Fixed gateway `--gateway-callback-url` redirect** — the `--gateway-callback-url` CLI option was silently ignored: the OAuth callback hook returned a double-wrapped response object instead of a `302 Response`, so users always landed on `/install-success` regardless of the custom URL.

4. **Fixed question tool duplicate prompt on text answer** — when the model used the question tool and the user replied with a plain text message instead of using the dropdown, the message was sent both as a question answer and as a new prompt, causing repeated abort/retry cycles. Text answers now skip the re-enqueue path.

5. **Fixed question tool TTL expiry behavior** — when the 10-minute timeout expired on a pending question, the bot was sending `['Other']` as a fake answer — causing the model to act on a choice the user never made. On expiry it now aborts the session silently without faking a selection.

6. **Fixed race between question dropdown click and session abort** — deleting the pending question context before calling `session.abort()` prevents a late dropdown click during the async abort from being accepted and then immediately killed.

7. **More punctuation supported in `. queue` suffix** — `!`, `?`, `,`, `;`, `:` are now accepted before `queue` in addition to `.`, and a trailing period is optional. Patterns like `Fix the bug! queue` or `Do this? queue.` now work.

## 0.4.75

1. **Default Kimaki channel created on onboarding** — a `kimaki-{botName}` channel (or `kimaki` in gateway mode) is now automatically created in the Kimaki category for general-purpose tasks. It's not tied to a project — the backing directory is `~/.kimaki/projects/kimaki`, initialized with git. Idempotent: skipped if the channel already exists.

2. **Welcome message and onboarding tutorial** — the default channel gets a welcome message on first creation explaining what Kimaki is. Sending your first message triggers a built-in tutorial that guides you through building a 3D Space Dodge game with Three.js + kimaki tunnel.

3. **Non-TTY gateway mode with JSON event protocol** — `kimaki --gateway` now works in headless environments (cloud sandboxes, CI, Docker). Instead of interactive prompts, it emits structured JSON lines:
   ```json
   {"type":"install_url","url":"..."}
   {"type":"authorized","guild_id":"..."}
   {"type":"ready","app_id":"...","guild_ids":[...]}
   {"type":"error","message":"..."}
   ```
   This makes it easy to script gateway onboarding without a terminal.

4. **`kimaki bot` command group** — new CLI subcommands to manage bot presence:
   ```bash
   # set bot status
   kimaki bot status set "Working on your code" --type playing --status online

   # clear bot status
   kimaki bot status clear

   # print bot install URL
   kimaki bot install-url
   ```
   Note: status commands are blocked in gateway mode since presence is global (shared bot).

5. **`/model-variant` command** — quickly switch the thinking level for the current model without going through the full `/model` menu. Shows variant and scope pickers in a single reply.

6. **`/mcp` command** — list and toggle MCP servers for the current project:
   - Shows all configured MCP servers with their status (connected/disconnected/error)
   - Select a server from the dropdown to connect or disconnect it

7. **`. queue` suffix support** — append `. queue` to any regular text message to queue it for after the current session finishes, same as the `/queue` command:
   ```
   Fix the login bug. queue
   ```

8. **Queue drains after session errors** — messages stuck in the local queue are now dispatched even if the session ended with an error, preventing stuck voice transcriptions.

9. **Worktree action buttons in `/worktrees` table** — delete buttons now appear directly in the worktrees table rows. Force-remove works even when the worktree folder contains submodules. Base and target branch autocomplete added to worktree commands.

10. **Footer anchored to assistant completion** — the run footer (`kimakivoice ⋅ main ⋅ 2m 30s ⋅ 71% ⋅ ...`) is now sent immediately after the last text part instead of being delayed, preventing spurious footers from appearing after interruptions.

11. **Runtimes reconnect after shared server restart** — `/restart-opencode-server` now properly reconnects all active thread runtimes after the server comes back up.

12. **Common directories pre-allowed for permissions** — system paths like `~/.npm`, `~/.cargo`, `/tmp`, and similar build caches are automatically allowed at the guild level, reducing permission prompts for common tool operations.

13. **Voice `[inaudible audio]` for incomprehensible input** — very short or inaudible voice messages now return `[inaudible audio]` instead of triggering a transcription error.

14. **`--gateway-callback-url` CLI option** — customize the OAuth redirect URL after bot authorization, useful for self-hosted website deployments.

15. **Memory leak fixes** — comprehensive cleanup of runtime and pending-UI state when sessions end, preventing accumulation of stale state across long-running bot processes.

## 0.4.74

1. **`kimaki session archive` and `kimaki user list` CLI commands** — Discord REST operations previously done by plugin tools (`kimaki_archive_thread`, `kimaki_list_discord_users`) are now proper CLI subcommands. The plugin tools were silently broken in gateway mode because they had no way to route requests through the proxy:
   ```bash
   # archive a thread by session ID
   kimaki session archive --session ses_abc123
   # list Discord users in the guild (with optional search)
   kimaki user list --guild 123456789 --query alice
   ```
   `kimaki_mark_thread` was removed (unused). The plugin no longer receives `KIMAKI_BOT_TOKEN`, eliminating the credential leak into child processes.

2. **Fixed `kimaki send` failing with 401 in gateway mode** — `resolveBotCredentials` now reads from the database first (which correctly sets the gateway proxy URL), falling back to the `KIMAKI_BOT_TOKEN` env var only for headless/CI deployments. Previously, subcommands always sent credentials directly to discord.com instead of through the proxy.

3. **Fixed bot mode selection for subcommands** — `send`, `project list`, `upload-to-discord` and other short-lived subcommands now correctly detect whether gateway or self-hosted mode is active. The fix uses a persistent `last_used_at` timestamp on the bot token row that the main bot stamps at startup, giving cross-process subcommands a reliable source of truth without any in-memory flags.

4. **Fixed queued message interrupt timing** — queued follow-up messages now abort as soon as the current assistant turn hits a blocking step-finish, instead of waiting for a hard timeout. The interrupt plugin also correctly waits for the aborted assistant message to propagate before resuming, preventing race conditions where resume could fire before abort was fully settled.

5. **Fixed empty resume messages appearing as queued work** — the interrupt plugin's internal `promptAsync({ parts: [] })` resume calls are no longer mistakenly tracked as pending user messages.

6. **Worktree creation more resilient to broken submodule configs** — partially-removed submodules (deleted from the tree but still referenced in `.gitmodules`) no longer block worktree creation; the error is logged as a warning and the worktree is returned normally.

7. **`/worktrees` capped at 10 entries** — keeps the ephemeral response compact when many worktree sessions have accumulated.

## 0.4.73

1. **New `/worktrees` slash command** — list all active worktree sessions with branch, status, and age; handles deleted worktree folders gracefully
2. **New `/stop-opencode-server` command** — manually stop the OpenCode server for the current project channel
3. **OpenCode servers auto-stop after 2 hours of inactivity** — idle server processes are cleaned up automatically to free resources
4. **Agent name shown in thread messages** — messages now prefix with the active agent name (e.g. `[build-agent]`) instead of the generic `task` label
5. **Tool calls from previous sessions hidden** — resuming a session no longer replays tool call messages from earlier runs in the thread
6. **Stale action buttons cleaned up** — action buttons left over from ended sessions are properly removed
7. **Legacy global slash commands removed on startup** — outdated global commands are automatically cleaned up when the bot registers guild commands
8. **`--gateway` CLI flag** — force gateway mode even when self-hosted credentials are already saved, useful for switching between modes
9. **`/login` providers sorted by popularity** — most-used providers (Anthropic, OpenAI, etc.) are listed first
10. **`/verbosity` uses a dropdown** — replaced text input with a select menu for a better UX when setting output verbosity
11. **Fixed duplicate context usage notices** — context percentage no longer appears twice before the run footer
12. **Fixed queued message delivery timing** — queued messages now wait for the current run to fully complete before dispatching
13. **Bot explains unlinked channels** — when `@mentioned` in a channel not linked to a project, the bot now sends a helpful explanation
14. **Fixed typing indicator stuck after `/abort`** — typing indicator now properly clears when aborting a session
15. **Fixed interrupt messages showing `»` prefix** — messages after an abort no longer show the queue indicator prefix
16. **`/queue` confirmation delayed until dispatched** — queue echo is shown only after the message is actually placed in the queue
17. **Voice messages show queue position** — queued voice messages now display their queue position number
18. **`~/.kimaki` always accessible** — OpenCode sessions no longer trigger permission prompts when reading kimaki config files
19. **Smart bot auto-selection** — picks the correct bot configuration automatically when multiple bots are configured in the database
20. **`--restart-onboarding` flag renamed from `--restart`** — more descriptive name for the flag that re-runs the setup wizard

## 0.4.72

1. **Fixed plugin tools silently missing** — `kimaki_action_buttons`, `kimaki_file_upload`, `kimaki_mark_thread`, and other plugin tools were silently missing on some OpenCode versions due to a crash in the plugin loader; the root cause (an extra exported function confusing the loader) is now fixed
2. **Voice "queue this message" intent** — say "queue this message" (or similar) in a voice note while the AI is working and the message is queued instead of interrupting the current session
3. **Voice reliability fixes** — three race conditions fixed: active-session state is now snapshotted at message arrival so voice messages queue correctly even if the previous task finishes during transcription; transcription failures no longer send empty prompts; the "queued" label is only shown after the actual queuing decision
4. **Log file now at `~/.kimaki/kimaki.log`** — logs are written in all environments (was only written in dev mode before); the AI model is also told where to find the file for self-diagnosis
5. **Secrets scrubbed from logs and error reports** — API keys, Bearer tokens, and other credentials are now redacted from log output and Sentry payloads; non-sensitive identifiers like Discord IDs and channel names are preserved for debugging
6. **Fixed Discord permission checks for uncached members** — member role/permission lookups now handle both cached class instances and raw API payload shapes, fixing permission errors for users whose data wasn't in the bot's cache (thanks @ajoslin in #57)
7. **Fixed atomic worktree database writes** — worktree state is now written atomically to prevent rare race conditions (thanks @ajoslin in #58)
8. **New built-in skills: `simplify`, `batch`, `security-review`** — three skills extracted from Claude Code CLI are now available to the AI agent in every Kimaki session

## 0.4.71

1. **Fixed package.json dependency classification** — `opencode-deterministic-provider` moved from `dependencies` to `devDependencies` so it no longer appears as a runtime dependency in the published package

## 0.4.70

1. **Immediate interrupt handling** — sending a new message while the AI is working now aborts the running session at the next step boundary, so your follow-up is processed right away instead of waiting for the full response to finish
2. **Memory simplified to `MEMORY.md`** — the `--memory` flag and Discord forum-based memory infrastructure are removed; the agent now reads and updates a `MEMORY.md` file in your project root automatically, with no flags or setup required
3. **Agent descriptions in system prompt** — all configured agents and their descriptions are now injected into the session context so the AI can make smarter agent selection decisions
4. **Slash command name fixes** — user-defined commands containing slashes, colons, or other special characters now register and route correctly in Discord
5. **Voice transcription reliability** — voice messages are now processed in the correct order; the transcription model no longer accidentally answers user questions; stale transcriptions from previous sessions are no longer reused
6. **Worktree creation fixes** — worktree creation no longer fails due to broken dependency install steps (`ni` and `--frozen-lockfile` removed)
7. **Fork dropdown filtering** — the `/fork` message picker no longer shows internal synthetic messages, only real user and assistant turns
8. **Large tool output truncation** — tool call outputs exceeding 30k characters are truncated to prevent context window overflow during session reads
9. **Permission prompt suppression** — the agent no longer triggers permission prompts when accessing `MEMORY.md` and other config paths

## 0.4.69

### Patch Changes

- feat: **OpenAI voice transcription** — new `/transcription-key` command stores API key for voice message transcription; auto-detects provider from key prefix (`sk-*` → OpenAI, otherwise Gemini)
- feat: **`gpt-4o-audio-preview` transcription model** — uses the chat completions API with OGG-to-WAV conversion for high-quality voice-to-text; falls back gracefully on decode errors
- feat: **in-process Hrana v2 server** — replaces the 39 MB `sqld` Rust binary with a lightweight Node.js HTTP server speaking the [Hrana v2 protocol](https://github.com/tursodatabase/libsql/blob/main/docs/HTTP_V2_SPEC.md), backed by `libsql`; eliminates a large binary dependency and startup overhead
  ```
  Before: sqld child process (39 MB Rust binary)
  After:  in-process HTTP server on the lock port — same Prisma adapter, no separate process
  ```
- feat: **bot-to-bot sessions** — bots with the Kimaki role can now trigger OpenCode sessions; a self-message guard prevents infinite loops when the bot also has the Kimaki role
- feat: **action button TTL extended to 24 hours** — buttons no longer expire after 30 minutes, so late replies to pending confirmations still work
- feat: **auto-derive App ID from bot token** — no interactive prompt needed; when `KIMAKI_BOT_TOKEN` is set the App ID is extracted automatically
- feat: **thread ID in system prompt** — `threadId` is now injected into the OpenCode system prompt so agents can reference the current Discord thread for scheduling reminders (`--send-at`)
- feat: **termcast skill** — new built-in skill for building Raycast-style TUIs with React in the terminal via `termcast`/`opentui`
- feat: **memory forum auto-tags** — project tags are created automatically on the memory forum channel; embeds are suppressed in forum messages for cleaner appearance
- fix: **remove `/upgrade-and-restart` command** — the command caused confusion and is no longer needed (fixes #49)
- fix: **`/login` and `/model` dropdowns sorted** — provider and model options are now sorted alphabetically for easier scanning
- fix: **archive thread delay** — increased from 5 s to 10 s so the final bot message is readable before the thread hides from the sidebar
- fix: **project channel footer** — footer now survives the Discord 2000-char limit and falls back gracefully on empty body
- fix: **test isolation** — vitest runs now auto-isolate from the real `~/.kimaki/` database via `KIMAKI_VITEST` env var injected by `vitest.config.ts`
- fix: **`waitForServer` simplified** — all scripts now poll only `/api/health` (matching `opencode.ts`) and use `127.0.0.1` to avoid DNS/IPv6 ambiguity

## 0.4.68

### Patch Changes

- feat: **`kimaki_action_buttons` tool** - AI can now show Discord buttons for quick confirmations; buttons are dismissed automatically when user sends a new message
- feat: **persistent memory** - `--memory` flag enables a project-scoped memory folder synced as a Discord forum channel, with system prompt instructions injected each session
- feat: **global memory scope** - memory forum threads can be tagged as global to share context across all projects
- feat: **scheduled tasks** - `kimaki send --send-at` allows scheduling messages to run at a future UTC time, with cron-style recurring tasks supported
- feat: **forum markdown sync engine** - bidirectional sync between Discord forum channels and local markdown files, replacing `forum-sync.json` with SQLite-backed config
- feat: **session origin tracking** - track where sessions were started (slash command, message, scheduled task, etc.) for better diagnostics
- feat: **project list improvements** - `kimaki project list` now shows Discord channel name and folder name
- fix: **action button rendering** - render action buttons after stream flush and hide tool call output during button wait
- fix: **agent/model preference snapshots** - correctly snapshot thread agent and model preferences at session start
- fix: **archive-thread race** - parallelize footer async calls to eliminate archive-thread race condition
- fix: **session idle race** - resolve deferred session idle race in interactive flows (permissions, questions, file uploads)
- fix: **worktree parent row** - ensure `thread_sessions` parent row exists before creating worktree child row
- fix: **file attachments in bot-initiated threads** - read file attachments correctly when thread is started by the bot
- fix: **resume stuck forever** - fix `/resume` command getting stuck on "Loading N messages..." indefinitely
- fix: **interactive UI echo** - prevent user messages from being echoed back when flushing interactive UI state
- fix: **duplicate part output** - prevent duplicate part output on interrupted/replayed runs
- fix: **send-at UTC format** - require explicit UTC date format for scheduled task timestamps
- fix: **startup timeout errors** - include opencode stderr tail in startup timeout error messages for easier debugging
- perf: **non-blocking quick-start** - bot startup is now non-blocking so the ready message appears faster

## 0.4.67

### Patch Changes

- feat: **`/session-id` command** - new slash command shows current session ID and `opencode attach` command to connect directly from terminal
- fix: **harden opencode plugin hooks** - wrap `chat.message` and `event` hooks in `errore.tryAsync` to prevent unhandled rejections from crashing the plugin; log warnings instead
- fix: **file upload timeout** - replace `AbortSignal.timeout()` with explicit `AbortController` + `errore.tryAsync` for cleaner error handling in `kimaki_file_upload` tool
- fix: **suppress embed previews** in `/model` confirmation replies to avoid noisy link unfurls
- fix: **label voice transcriptions** - prepend `Voice message transcription from Discord user:` prefix so the model understands the message origin
- fix: **`/context-usage` format** - show percentage first (`95%, 12,345 / 13,000 tokens`) for quicker scanning
- docs: **`kimaki tunnel` help** - clarify that custom `--tunnel-id` is only safe for services meant to be public
- chore: **update tuistory skill** guidance from upstream
- chore: **bump traforo submodule** after Retry-After fix

## 0.4.66

### Patch Changes

- feat: **session search command** - add `kimaki session search <query>` CLI command to search past conversations with text or regex patterns
- feat: **plugin branch detection** - inject synthetic parts showing current branch and branch changes mid-session
- feat: **plugin idle-time awareness** - inject timestamp parts when >10min elapsed between messages
- feat: **skill tool visibility** - show skill invocations (playwriter, tuistory, jitter) in essential tools verbosity mode
- feat: **verbose OpenCode server flag** - add `--verbose-opencode-server` to forward server logs to kimaki.log for debugging
- feat: **skills infrastructure** - sync-skills script clones and discovers skills from remote repos, add skills paths to OpenCode config
- feat: **V8 heap snapshots** - inject `--heapsnapshot-near-heap-limit=3` to catch OOM crashes before SIGKILL
- feat: **CLI upgrade restart** - `kimaki upgrade` now automatically restarts the running bot after upgrading
- fix: **read-only explore permissions** - prevent explore subagents from inheriting global allow rules for edits and bash
- fix: **typing indicator lifecycle** - clear delayed typing restarts on session cleanup to prevent zombie typing
- fix: **detached git state warnings** - detect detached HEAD and detached submodule states in branch context
- fix: **message content truncation** - truncate unbounded error messages and AI text to prevent Discord API errors (fixes #38)
- fix: **archive delay** - increase from 3s to 5s so final messages are read before thread hides
- refactor: **migrate to SDK v2** - complete migration from @opencode-ai/sdk v1 to v2 flat parameter convention
- chore: **increase bash inline threshold** - raise from 50 to 100 chars for better command visibility
- chore: **bump errore to 0.12.0** - includes cleanup/cancellation docs and SuppressedError handling
- docs: add **traforo comprehensive guide**, essential tools filtering reference, plan-first guidance for cross-project prompts

## 0.4.65

### Patch Changes

- feat: **store model variant** in model tables with session/channel/global cascade for thinking level preferences
- perf: **parallelize session-handler** async operations for faster session initialization
- fix: **guard against non-hydrated guild members** in permission check to prevent crashes
- fix: **parallelization bugs** in session-handler affecting concurrent operations
- fix: **keep /fork customId under 100 chars** to comply with Discord's custom_id length limit
- fix: **remove decimal digits** from session duration in footer for cleaner display
- refactor: **replace deprecated ephemeral: true** with MessageFlags.Ephemeral
- style: **run oxfmt formatter** across src for consistent code style
- docs: add **tool permissions section** to README
- docs: clarify **--thread vs --session** usage
- docs: document **long --wait timeout** + fallback behavior
- docs: warn about **Discord custom_id length limit** in agents instructions

## 0.4.64

### Patch Changes

- feat: **search across all projects** in `kimaki session read` when session not found in current project
- feat: add **--no-critique flag** to disable automatic diff uploads to critique.work (addresses #37)
- fix: **improved Discord markdown rendering** - prevent list/code block concatenation that breaks Discord parsing
- fix: **silently remove permission buttons** on auto-reject instead of sending warning message
- fix: **abort all active sessions** before restarting OpenCode server to prevent orphaned requests
- refactor: **rely on marked AST** for list/code formatting instead of regex splitting

## 0.4.63

### Patch Changes

- fix: **pin Prisma to 7.3.0** to avoid startup crash in fresh installs (Prisma 7.4.x `reading 'graph'`)
- fix: **print stack traces** for unhandled errors and Prisma init failures to make install-time crashes debuggable
- fix: **avoid echoing shell command args** back into the channel
- fix: **remove expired permission messages** by silently removing buttons
- refactor: **remove Vercel AI SDK tool helper dependency** (keep a minimal local tool definition)
- style: use `*italic*` instead of `_italic_` in session completion messages

## 0.4.62

### Patch Changes

- feat: **show project folder and git branch** in session completion message for better context
- feat: **unify /model scope selection** for threads and channels - consistent UX
- feat: **enable SQLite WAL mode** with busy_timeout for better concurrency
- fix: **hide session cost line** in /context-usage when cost is zero

## 0.4.61

### Patch Changes

- feat: add **/context-usage** slash command to show token usage and context window percentage
- feat: add **/queue-command** slash command for queuing user commands
- feat: add **--wait flag** to `kimaki send` command
- feat: add **open-in-discord** subcommand to `kimaki project`
- feat: **improve quick agent command replies** with context and validation
- perf: **speed up agent quick commands** by skipping OpenCode server check
- fix: **show context percentage** for large tool outputs
- fix: **snapshot model and agent** at message arrival to prevent race conditions with `/agent` command
- fix: **fail fast** on invalid session agent
- refactor: **remove context usage breakdown** line from `/context-usage` command

## 0.4.60

### Patch Changes

- feat: **show current agent** in /agent command reply
- fix: **harden schema migration** SQL parsing to prevent startup crashes on malformed SQL
- fix: **keep only error reaction** on thread messages to reduce visual noise
- refactor: **reuse thread archive flow** in CLI and plugin for consistent behavior
- chore: **migrate CLI parser** to goke for better argument handling

## 0.4.59

### Patch Changes

- feat: **render tables as Discord Components V2** instead of code blocks for better readability
- feat: move session **list/read commands to CLI** (`kimaki session list`, `kimaki session read`) to save token usage
- feat: rename **add-project** CLI references to **project add**
- style: simplify **table keys** to bold only

## 0.4.58

### Patch Changes

- fix: **inline `tool()` helper** to avoid `@opencode-ai/plugin/tool` subpath import that fails in global npm installs (fixes #35)
- fix: remove double newlines from permission request messages
- fix: remove **opencode version check** at startup (replaced by background auto-upgrade)
- feat: **auto-upgrade opencode** in background on bot startup
- chore: update opencode deps to 1.1.53

## 0.4.57

### Patch Changes

- fix: move **@opencode-ai/plugin** from devDependencies to dependencies so it's available in global installs (fixes #35)
- feat: add **opencode version check** at startup - exits with clear message if installed opencode is older than 1.1.51
- feat: add **`project` subcommands** - `kimaki project list`, `kimaki project create`, `kimaki project add` (alias for `add-project`)
- feat: **`send` defaults to cwd** when neither `--channel` nor `--project` is provided
- feat: add **cross-project commands** documentation in system message
- fix: **strip mentions from thread titles** so `<@123>` doesn't appear in thread names
- fix: check **mention mode before permissions** to avoid sending permission errors to users who just didn't @mention the bot
- fix: `add-project` exits with **non-zero code** when channel already exists

## 0.4.56

### Patch Changes

- feat: add **emoji reactions** for thread marking (✅ for completion, 🌳 for worktrees)
- feat: add **archive thread** tool to close threads and remove them from Discord sidebar
- feat: add **/diff** command to view and share git diffs via web interface
- feat: enhance **permission buttons** with better styling (Success/Secondary/Danger)
- feat: change **default verbosity** to `text-and-essential-tools` to reduce noise
- fix: **resolve Discord mentions** to usernames in prompts and thread titles
- fix: skip logging **abort errors** as they are expected behavior
- fix: ensure **permission buttons** work correctly by removing dead code
- fix: proper handling of **thread closing** with timeouts

## 0.4.55

### Patch Changes

- feat: migrate database to **Prisma** for type-safe queries and better schema management
- fix: restore **idempotent schema** initialization to ensure database consistency on startup
- refactor: add **foreign key relations** to database schema

## 0.4.54

### Patch Changes

- feat: add **--domain** flag to tunnel command (defaults to `kimaki.xyz`)
- update **traforo** dependency with parametrizable base domain support

## 0.4.53

### Patch Changes

- feat: add **/login** command to authenticate with AI providers
- feat: show **current model info** in `/model` command response
- feat: show **task agent** name in Discord status/messages
- feat: add **worktree toggle** instead of enable/disable commands
- fix: **filter bash tools** by side effects to prevent accidental execution
- refactor: switch to **@xmorse/cac** for CLI parsing and add **npx kimaki tunnel** command
- refactor: consolidate resume commands to **/resume**

## 0.4.52

### Patch Changes

- feat: include **Discord CDN URLs** for image attachments in prompts so agents can fetch images if needed
- feat: always pass **explicit model** to OpenCode like TUI does for consistent behavior
- fix: check **config.model** before recent models for default model selection
- fix: add **suggestion to use CLI** for unlisted projects in add-project command
- update **errore** submodule

## 0.4.51

### Patch Changes

- feat: add **no-kimaki role** to block users from bot access even with owner/admin permissions (thanks @TotalLag for the suggestion)
- feat: disable **voice channels by default**, add `--enable-voice-channels` flag to opt-in

## 0.4.50

### Patch Changes

- feat: add **text-and-essential-tools** verbosity level - shows text + edits + custom MCP tools, hides read/search/navigation
- fix: **image handling** - send images as base64 data URLs with resizing, don't embed in prompt text
- fix: add **HEIC support** for image attachments

## 0.4.49

### Patch Changes

- fix **bracketed paste mode** causing setup to loop on macOS iTerm2 (thanks @ariane-emory for reporting)

## 0.4.48

### Patch Changes

- feat: add **discord username prefix** to AI prompts and ignore non-bot mentions
- feat: make **verbosity apply mid-session** and add `--verbosity` default flag
- fix: **gate session idle completion** to prevent premature session ends
- fix: **show apply_patch file names** from input instead of output
- fix: **filter hidden agents** from new-session autocomplete
- fix: **handle permission requests** from subtask sessions
- fix: log ignored errors and gate idle abort
- refactor: simplify waitForServer to check single health endpoint
- refactor: createNewProject extraction
- update **@clack/prompts** to latest

## 0.4.47

### Patch Changes

- add **/compact** command to trigger session context compaction
- add **caffeinate** spawn on macOS to prevent system sleep during sessions
- add **rate limit status** display in Discord when OpenCode is retrying
- add **apply_patch tool** display like edit with square icon and file summary
- add **uncommitted changes transfer** to worktree when using /new-worktree in threads
- fix **subtask separator** - use ⋅ and fix double spaces in tool output
- fix **stale session.idle events** ignored before content received
- fix **apply_patch tool** summaries defensive handling
- fix **abort reason** - pass Error to .abort() to prevent string leaking
- fix **whitespace normalization** in tool call arguments for Discord display
- fix **question tool answer** - send user message instead of 'cancelled'
- fix **blank lines** removed from command response messages
- refactor **log prefixes** shortened to max 8 chars with LogPrefix enum and picocolors

## 0.4.46

### Patch Changes

- fix **subtask output** hidden in text-only verbosity mode (thanks @xHeaven for reporting)
- fix **add users to threads** so they appear in sidebar
- fix **serialize discord event handlers** to prevent race conditions

## 0.4.45

### Patch Changes

- add **/verbosity** command for text-only mode toggle
- add **/new-worktree** support for existing threads
- fix **queued messages** sent after session completion
- fix **add-project --guild** flag for large Discord IDs
- fix **dedupe permission dropdowns** to prevent duplicate prompts
- fix **markdown chunk splitting** to prevent exceeding Discord limit
- refactor session event flow to use **errore** typed errors
- refactor **channel config** from XML topic to SQLite storage

## 0.4.44

### Patch Changes

- fix **send auto-start race condition** - use embed marker instead of database lookup
- add **/merge-worktree** command to merge worktree branch into main with ⬦ thread prefix
- add **/toggle-worktrees** command for channel settings
- add **--use-worktrees** flag for automatic worktree creation on new sessions
- add **add-project** CLI command with worktree submodule/deps init
- fix **merge-worktree** non-fast-forward handling, uncommitted changes check, detached HEAD support

## 0.4.43

### Patch Changes

- feat: handle **2000 char limit** in send command with automatic splitting
- fix: track **multiple pending permissions** per thread to prevent duplicates and hangs
- update **errore** to 0.9.0 (breaking: `_` → `Error` in matchError)

## 0.4.42

### Patch Changes

- fix **npx kimaki@latest** failing - update errore to 0.8.0 with fixed npm exports
- add **quick start mode** - skip OpenCode init when setup already done for faster bot startup
- refactor CLI into smaller helper functions for better maintainability

## 0.4.40

### Patch Changes

- add **/new-worktree** command to create git worktrees from Discord
- rename `/session` → **/new-session** for clarity
- fix **SSE deadlock** by increasing connection pool size
- fix **worktree thread creation** - check if worktree exists before creating thread
- fix **worktree message editing** - edit starter message when ready instead of sending new one
- send **multiple images in single message** for grid display
- migrate to **createTaggedError** factory for typed error handling
- update **errore** submodule to 0.7.1

## 0.4.39

### Patch Changes

- fix **0% token usage** race condition by fetching from API instead of relying on cached values
- display **subtask events** with indexed labels (explore-1, explore-2) for better tracking
- **filter hidden agents** from agent lists
- adopt **errore typed errors** across discord bot for better error handling

## 0.4.38

### Patch Changes

- fix **duplicate "kimaki"** in category names - now creates "Kimaki" instead of "Kimaki kimaki" when bot is named kimaki

## 0.4.37

### Patch Changes

- rename `start-session` → **`send`** command (alias kept for backwards compat)
- add **`--notify-only`** flag to create notification threads without starting AI session
- add **`app_id`** column to channel_directories for multi-bot support
- fix **JS number precision loss** for large Discord IDs in CLI arguments
- add **subfolder lookup** - walks up parent directories to find closest registered project
- fix **notification thread replies** to start new session with notification as context

## 0.4.36

### Patch Changes

- add **--project** option to `start-session` CLI command as alternative to `--channel`
- add **/remove-project** command to delete channels for a project from Discord
- add **agent** option to `/session` command for starting sessions with specific agent
- fix: use first option as **placeholder** in question tool dropdowns
- fix: limit Discord **command names to 32 characters**
- add **keep-running instructions** to CLI setup outro

## 0.4.35

### Patch Changes

- use **opencode from PATH** instead of hardcoded `~/.opencode/bin/opencode` path

## 0.4.34

### Patch Changes

- fix **numbered list code block unnesting** to avoid repeating numbers
- **send text parts immediately** when complete (time.end set)
- don't show typing indicator on question tool prompts
- instruct model to use **question tool on session end**
- fix(cli): **sanitize command names** by replacing colons with hyphens

## 0.4.33

### Patch Changes

- use **digit-with-period unicode** (⒈⒉⒊) for todo numbers instead of parenthesized digits
- add **heading depth limiter** for Discord markdown (converts h4+ to h3)

## 0.4.32

### Patch Changes

- feat: **flush pending text** before tool calls - ensures LLM text is shown before tools start
- feat: **show token usage** for large tool outputs (>3k tokens) with context percentage

## 0.4.31

### Patch Changes

- feat: **auto-create Kimaki role** on CLI startup for easier permission management
- feat: add **--install-url** CLI option to print bot invite URL without starting bot
- feat: **unnest code blocks from lists** for Discord compatibility
- perf: **parallelize CLI startup** operations for faster boot
- fix: **cancel pending question** when user sends new message
- fix: **flush pending text** before showing question dropdowns
- fix: **reply with helpful message** when user lacks Kimaki role
- fix: move **Kimaki role to bottom** position for easier assignment
- fix: prevent **infinite loop** in splitLongLine with small maxLength
- fix: context usage rendering with empty diamond symbol

## 0.4.30

### Patch Changes

- add **start-session** CLI command to programmatically create Discord threads and start sessions
- support **KIMAKI_BOT_TOKEN** env var for headless/CI usage
- add **ThreadCreate** handler to detect bot-initiated sessions with magic prefix
- add **channelId** to system prompt for session context
- add GitHub Actions example for automatic issue investigation
- docs: update README command table with /agent, /undo, /redo

## 0.4.29

### Patch Changes

- add **--data-dir** option for running multiple bot instances with separate databases
- **abbreviate paths** in project selection with `~` for home directory
- **filter out** `opencode-test-*` projects from channel creation lists
- docs: add multiple Discord servers section to README

## 0.4.28

### Patch Changes

- fix **Accept Always** not persisting - use v2 API (`permission.reply`) instead of deprecated v1 API

## 0.4.27

### Patch Changes

- replace `/accept`, `/accept-always`, `/reject` commands with **dropdown menu** for permission requests
- show Accept, Accept Always, and Deny options in a single dropdown

## 0.4.26

### Patch Changes

- add Discord dropdowns for AI question tool prompts
- add **/agent** command to set agent preference per channel or session
- add user-defined OpenCode slash command support
- add dev-mode file logging
- add abort-and-retry flow when switching models mid-session
- add graceful shutdown with SIGTERM before SIGKILL and **/stop** alias
- add image attachment downloads with prompt path inclusion
- add bot username to category names for multi-bot support
- fix OpenCode server startup reliability
- fix transcription errors sent to thread instead of channel
- fix long-line markdown splitting and inline markdown escaping
- fix `-cmd` command parsing
- chore: update **@opencode-ai/sdk** to 1.1.3 and gitignore tmp
- chore: simplify system prompt and silence noisy debug log
- refactor: update Discord message icons and formatting

## 0.4.25

### Patch Changes

- add **/queue** command to queue messages during active sessions
- add **/clear-queue** command to clear queued messages
- add **/undo** and **/redo** commands for session history navigation
- add **/fork** improvements - show last assistant message in selection
- feat: **auto-kill existing kimaki instance** instead of failing when another instance is running
- fix: **prevent killing own process** when checking for existing instance (use `-sTCP:LISTEN` flag)
- feat: **notification badge** on session completion message
- feat: **lowercase capitalization rules** in system prompt for Discord-style messaging
- refactor: extract commands into separate files with cleaner dispatcher

## 0.4.24

### Patch Changes

- add **test-model-id.ts** script for validating model ID format and provider.list API
- cleanup **pnpm-lock.yaml** - remove stale liveapi dependencies

## 0.4.23

### Patch Changes

- fix **command timeouts**: fixed issue where `/fork`, `/abort`, and `/share` commands would time out by deferring replies immediately
- fix **startup race condition**: fixed issue where interaction handlers were not registered if the client was already ready during startup
- add **/model command**: new command to set preferred model for a channel or session
- update **/model** to use dropdowns with models sorted by release date (newest first)
- improve **customId handling**: use hash keys for select menus to avoid Discord's 100-char limit on custom IDs

## 0.4.22

### Patch Changes

- add **table formatting** for Discord - markdown tables are converted to monospace code blocks for better readability
- add `formatMarkdownTables` utility and tests

## 0.4.21

### Patch Changes

- add **Manage Server** permission to allowed users (in addition to Owner/Admin)
- add **"Kimaki" role** support - users with a role named "Kimaki" (case-insensitive) can now interact with the bot
- add **model configuration** info to system prompt - explains how to change model via `opencode.json`
- update README with permissions and model configuration docs

## 0.4.20

### Patch Changes

- add **200ms debounce** after aborting interrupted sessions to prevent race conditions
- fix **race condition** where requests could hang if aborted between checks and async calls
- remove slow Discord API calls - use local SQLite for tracking sent parts instead of fetching messages
- move **⏳ reaction** to right before prompt (not on message arrival) so superseded requests don't leave orphaned reactions
- show **filename in italics** for edit/write tools: `◼︎ edit _file.ts_ (+5-3)`
- use **italics** for bash commands and tool titles instead of backticks

## 0.4.19

### Patch Changes

- add **single instance lock** to prevent running multiple kimaki bots
- add `/add-new-project` command to create project folder, init git, and start session
- add `/share` command to share current session as public URL
- show **tool running status** immediately instead of waiting for completion
- inform user that **bash outputs are not visible** in system prompt
- add README best practices for notifications, long messages, permissions

## 0.4.18

### Patch Changes

- mention long files as uploadable in system prompt

## 0.4.17

### Patch Changes

- remove misleading error message in upload-to-discord

## 0.4.16

### Patch Changes

- move upload-to-discord instructions to system prompt instead of separate command

## 0.4.15

### Patch Changes

- re-publish with CLI command fixes

## 0.4.14

### Patch Changes

- add `upload-to-discord` CLI command to upload files to Discord thread
- add `/upload-to-discord` OpenCode command for LLM-driven file uploads
- refactor system prompt to include session ID for LLM access
- remove plugin dependency - commands now instruct LLM to run CLI directly
- rename command files to support multiple commands

## 0.4.13

### Patch Changes

- bash tool displays actual command in inline code (`` `command` ``) instead of description when short (≤120 chars, single line)

## 0.4.12

### Patch Changes

- system prompt instruction for 85 char max code block width to prevent Discord wrapping

## 0.4.11

### Patch Changes

- preserve code block formatting when splitting long Discord messages
- add closing/opening fences when code blocks span multiple messages
- use marked Lexer for robust markdown parsing instead of regex

## 0.4.10

### Patch Changes

- show "Creating Discord thread..." toast at start of command
- update command description to clarify it creates a Discord thread

## 0.4.9

### Patch Changes

- improve error handling in OpenCode plugin, check stderr and stdout for error messages

## 0.4.8

### Patch Changes

- add `send-to-discord` CLI command to send an OpenCode session to Discord
- add OpenCode plugin for `/send-to-kimaki-discord` command integration

## 0.4.7

### Patch Changes

- add `/accept`, `/accept-always`, `/reject` commands for handling OpenCode permission requests
- show permission requests in Discord thread with type, action, and pattern info
- `/accept-always` auto-approves future requests matching the same pattern

## 0.4.6

### Patch Changes

- add support for images
- update discord sdk

## 0.4.5

### Patch Changes

- Batch assistant messages in resume command to avoid spamming Discord with multiple messages for single response
- Add SIGUSR2 signal handler to restart the process

## 0.4.4

### Patch Changes

- add used model info

## 0.4.3

### Patch Changes

- fix: truncate autocomplete choices to 100 chars in resume and add-project commands to avoid DiscordAPIError[50035]
- fix: filter out autocomplete choices in session command that exceed Discord's 100 char value limit

## 0.4.2

### Patch Changes

- Revert 0.4.1 changes that caused multiple event listeners to accumulate

## 0.4.1

### Patch Changes

- Separate abort controllers for event subscription and prompt requests (reverted in 0.4.2)

## 0.4.0

### Minor Changes

- hide the too many params in discord

## 0.3.2

### Patch Changes

- support DOMException from undici in isAbortError

## 0.3.1

### Patch Changes

- display custom tool calls in Discord with tool name and colon-delimited key-value fields
- add special handling for webfetch tool to display URL without protocol
- truncate field values at 100 chars with unicode ellipsis

## 0.3.0

### Minor Changes

- Fix abort errors after 5 mins. DIsable permissions.

## 0.2.1

### Patch Changes

- fix fetch timeout. restore voice channels

## 0.2.0

### Minor Changes

- simpler onboarding. do not ask for server id

## 0.1.6

### Patch Changes

- Check for OpenCode CLI availability at startup and offer to install it if missing
- Automatically install OpenCode using the official install script when user confirms
- Set OPENCODE_PATH environment variable for the current session after installation
- Use the discovered OpenCode path for all subsequent spawn commands

## 0.1.5

### Patch Changes

- Store database in homedir

## 0.1.5

### Patch Changes

- Move database file to ~/.kimaki/ directory for better organization
- Database is now stored as ~/.kimaki/discord-sessions.db

## 0.1.4

### Patch Changes

- Store gemini api key in database

## 2025-09-25

- Switch audio transcription from OpenAI to Gemini for unified API usage
- Store Gemini API key in database for both voice channels and audio transcription
- Remove OpenAI API key requirement and dependency
- Update CLI to only prompt for Gemini API key with clearer messaging

## 0.1.3

### Patch Changes

- Nicer onboarding

## 0.1.2

### Patch Changes

- fix entrypoint bin.sh

## 0.1.1

### Patch Changes

- fix woring getClient call

## 0.1.0

### Minor Changes

- init

## 2025-09-24 09:20

- Add comprehensive error handling to prevent process crashes from corrupted audio data
- Add error handlers to prism-media opus decoder to catch "The compressed data passed is corrupted" errors
- Add error handlers to all stream components in voice pipeline (audioStream, downsampleTransform, framer)
- Add error handling in genai-worker for resampler, opus encoder, and audio log streams
- Add write callbacks with error handling for stream writes
- Add global uncaughtException and unhandledRejection handlers in worker thread
- Prevent Discord browser clients' corrupted opus packets from crashing the bot

## 2025-09-23 14:15

- Update PCM audio logging to only activate when DEBUG environment variable is set
- Extract audio stream creation into `createAudioLogStreams` helper function
- Use optional chaining for stream writes to handle missing streams gracefully
- Simplify cleanup logic with optional chaining

## 2025-09-23 14:00

- Add PCM audio logging for Discord voice chats
- Audio streams for both user input and assistant output saved to files
- Files saved in `discord-audio-logs/<guild_id>/<channel_id>/` directory structure
- Format: 16kHz mono s16le PCM with FFmpeg-compatible naming convention
- Automatic cleanup when voice sessions end
- Add documentation for audio file playback and conversion

## 2025-09-22 12:05

- Fix event listener leak warning by removing existing 'start' listeners on receiver.speaking before adding new ones
- Add { once: true } option to abort signal event listener to prevent accumulation
- Stop existing voice streamer and GenAI session before creating new ones in setupVoiceHandling
- Prevent max event listeners warning when voice connections are re-established

## 2025-09-22 11:45

- Replace AudioPlayer/AudioResource with direct voice streaming implementation
- Create `directVoiceStreaming.ts` module that uses VoiceConnection's low-level APIs
- Implement custom 20ms timer cycle for Opus packet scheduling
- Handle packet queueing, silence frames, and speaking state directly
- Remove dependency on discord.js audio player abstraction for continuous streaming

## 2025-09-22 10:15

- Add tool support to `startGenAiSession` function
- Import `aiToolToCallableTool` from liveapi package
- Convert AI SDK tools to GenAI CallableTools format
- Handle tool calls and send tool responses back to session

## 2025-09-21

- Add `/resume` slash command for resuming existing OpenCode sessions
- Implement autocomplete for session selection showing title and last updated time
- Create new Discord thread when resuming a session
- Fetch and render all previous messages from the resumed session
- Store thread-session associations in SQLite database
- Reuse existing part-message mapping logic for resumed sessions
- Add session-utils module with tests for fetching and processing session messages
- Add `register-commands` script for standalone command registration

## 2025-01-25 01:30

- Add prompt when existing channels are connected to ask if user wants to add new channels or start server immediately
- Skip project selection flow when user chooses to start with existing channels only
- Improve user experience by not forcing channel creation when channels already exist

## 2025-01-25 01:15

- Convert `processVoiceAttachment` to use object arguments for better API design
- Add project file tree context to voice transcription prompts using `git ls-files | tree --fromfile`
- Include file structure in transcription prompt to improve accuracy for file name references
- Add 2-second timeout for thread name updates to handle rate limiting gracefully

## 2025-01-25 01:00

- Refactor message handling to eliminate duplicate code between threads and channels
- Extract voice transcription logic into `processVoiceAttachment` helper function
- Simplify project directory extraction and validation
- Remove unnecessary conditional branches and streamline control flow
- Update thread name with transcribed content after voice message transcription completes

## 2025-01-25 00:30

- Add voice message handling to Discord bot
- Transcribe audio attachments using OpenAI Whisper before processing
- Transform voice messages to text and reuse existing text message handler
- Support all audio/\* content types from Discord attachments

## 2025-01-25 00:15

- Update todowrite rendering to use unicode characters (□ ◈ ☑ ☒) instead of text symbols
- Remove code block wrapping for todowrite output for cleaner display

## 2025-01-24 23:30

- Add voice transcription functionality with OpenAI Whisper
- Export `transcribeAudio` and `transcribeAudioWithOptions` functions from new voice.ts module
- Support multiple audio input formats: Buffer, Uint8Array, ArrayBuffer, and base64 string

## 2025-01-24 21:10

- Refactor typing to be local to each session (not global)
- Define typing function inside event handler as a simple local function
- Start typing on step-start events
- Continue typing between parts and steps as needed
- Stop typing when session ends via cleanup
- Remove all thinking message code

## 2025-01-24 19:50

- Changed abort controller mapping from directory-based to session-based to properly handle multiple concurrent sessions per directory
