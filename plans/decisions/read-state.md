# OpenCode read state (human asked)

- User, 2026-12-25: "change so that we mark read in opencode only when prev user prompt is from kimaki or kimaki cli. not other places like opencode directly. so i can still use both."
- (agent) The origin is `metadata.discord` of the run's latest user message, read from OpenCode when the run ends (`answersKimaki` in `queue.ts`). No origin state in the bot, so it holds after a restart. Unknown origin stays unread.
- (agent) Synthetic messages (background results, coordinator notes) and `--notify-only` notes do not count as prompts: the prompt before them decides. In a run with several prompts (steer, queue) the last delivered one decides.
- (agent) Known limit: `session.command` stores no metadata, so the view keeps the start time of Kimaki's last OpenCode command (`commandAt`). A bot restart during such a run loses it and the run stays unread. Goes away when the command payload accepts metadata.
