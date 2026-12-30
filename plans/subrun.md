# Subrun: GrokBot CI from a website

Sign in with GrokBot, connect selected GitHub repositories, then set `runs-on: subrun-grok`. No machine pairing. See [decisions](decisions/subrun.md), [boundaries](subrun-boundaries.mmd) and [one job](subrun-job.mmd).

Deploy one Spiceflow website on Cloudflare Workers. Use PlanetScale Postgres through Hyperdrive for all persistent state. Run these stages in order. Record evidence beside each box. Stop on a failed prerequisite.

## 1. Prove feasibility on isolated accounts

- [ ] Verify provider permission for hosted login, credential custody and CI. Split the network part of `opencode-grok-bot/src/grok-bot.ts` from Node desktop helpers. Verify sign-in, identity, refresh, status and dispatch from a Cloudflare preview.
- [ ] Run one real job on a private personal repository with the official Linux x64 runner. Check repository JIT with group ID 1, HTTPS egress, checkout, tests, logs and runner removal.
- [ ] Measure ten launches and 10- and 14-minute tasks across the reported 13-minute tool limit. Record time to pickup, model usage, early returns and VM suspension. Set the supported duration from evidence.

## 2. Build the browser flow

- [ ] Follow Ghosthand's `website/src/server.tsx` and `website/src/db.ts` in `subrun-controller/`. Mount Better Auth at `/api/auth/*` and add a GrokBot approval flow. Test expired and replayed verification, wrong-browser completion, session revocation and reconnect.
- [ ] Use Ghosthand's Drizzle pattern for Better Auth tables. Keep encrypted provider grants, repository access and job history in the same Postgres database. Verify rotation, disconnect and purge. Reuse a dedicated muted bot.
- [ ] Connect GitHub separately. Test personal and organization accounts, spoofed callbacks, non-admins, removed repositories and cross-account requests. Show why Administration write is needed before installation.
- [ ] Show the one-line workflow change, queue position and GitHub logs. Distinguish blocked jobs, expired login, startup timeout and build failures. Make clear when GitHub still has a queued job.

## 3. Dispatch one job at a time

- [ ] Verify signed webhooks and persist eligible demand before acknowledging. Race two dispatchers on Postgres. Verify one active launch per account, concurrency across accounts and correct assignment when GitHub reverses two same-label jobs.
- [ ] Dispatch on enqueue and cleanup. Use a one-minute Cron Trigger on the same Worker for interrupted dispatch and missed events. Verify expired attempts are reconciled before another launch.
- [ ] Serve a versioned Node launcher from the Worker. Test tampered downloads, interrupted installs and cache reuse. Use one fixed foreground prompt with a single-use token and no repository input.
- [ ] Race two claims. Only one may request JIT. Test expiry, cancellation, wrong account routing, replay, uncertain responses and redaction. Document the pre-claim theft risk before launch.
- [ ] Test successful, failing and cancelled jobs, runner removal and cleanup. Reject stale or replayed cleanup receipts. Issue another launch only after reconciling outstanding runners and confirming cleanup.

## 4. Validate the product

- [ ] From a fresh browser, connect one trusted repository and complete two runs without local installation, manual wake or pairing. Check that the dashboard matches GitHub and disconnect stops future dispatch.
- [ ] Later, prove Codex independently. Add opt-in review of pinned diffs and redacted failures with separate permissions. Test malicious input before enabling comments or fixes.
