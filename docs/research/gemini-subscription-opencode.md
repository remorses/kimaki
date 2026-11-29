---
title: Gemini subscriptions in OpenCode
description: Which OpenCode plugins use a Google Gemini or Antigravity subscription, how they authenticate, what Google allows, and what the fork audit found. Researched 2026-11-27.
---

# Gemini subscriptions in OpenCode

**No OpenCode plugin can use a personal Google AI Pro, Ultra or Antigravity subscription in
a way Google allows.** Every plugin either reuses the Antigravity OAuth token against private
Cloud Code endpoints (explicitly banned) or wraps `agy acp` inside OpenCode (rejected on
personal logins by a forum reply, not by a confirmed Google policy page).

The supported ways to use Gemini in OpenCode today are pay per use:

| route | works in OpenCode | uses your subscription | allowed |
| --- | --- | --- | --- |
| Google AI Studio API key (built-in `google` provider) | yes | no | yes |
| Vertex AI / Gemini Enterprise credentials | yes | no | yes |
| `agy acp` with API key or agent-platform auth (system1970 plugin) | yes | no | yes, per forum reply |
| `agy acp` with `oauth-personal` inside an editor (Zed, JetBrains) | no, editor only | yes | yes |
| `agy acp` with `oauth-personal` wrapped by OpenCode | yes | yes | no, per forum reply |
| Raw Antigravity or Gemini CLI OAuth plugins | yes | yes | no, bans ongoing |

Logan Kilpatrick said "On December 2, we're taking the first step" toward Gemini subscriptions
in other agents. Nothing is published yet. Recheck after 2026-12-02 before building anything.

## Google's rules

- **Antigravity FAQ** ([faq](https://antigravity.google/docs/faq)): "Using third-party software,
  tools, or services to access Antigravity is a violation of our Terms of Service … Such actions
  can result in suspension or termination of your account." It also says wrapping `agy` in
  third-party agents, or automating account rotation, "is not supported under consumer plans".
- **Antigravity Terms §6** ([terms](https://antigravity.google/terms)): "using OpenClaw with
  Antigravity OAuth is a breach of this Agreement".
- **Gemini CLI terms** ([tos](https://geminicli.com/docs/resources/tos-privacy/)): accessing the
  Code Assist service with third-party software is a violation.
- **Gemini CLI consumer login is gone.** Since 2026-06-18 Gemini CLI no longer serves AI Pro,
  Ultra or free accounts ([blog](https://developers.googleblog.com/an-important-update-transitioning-gemini-cli-to-antigravity-cli),
  [deprecation](https://developers.google.com/gemini-code-assist/docs/deprecations/code-assist-individuals)).
  Only Code Assist Standard and Enterprise licenses remain. This kills the Gemini CLI OAuth
  plugins and the Zed + Gemini CLI route for personal accounts.
- **Detection is explicit.** The Gemini CLI team announced "more robust detection for
  policy-violating use cases (e.g. using Gemini CLI oAuth with third-party software)"
  ([discussion #22970](https://github.com/google-gemini/gemini-cli/discussions/22970)).
- **`agy acp` in OpenCode**: a forum reply on 2026-11-20 says wrapping `agy acp` in a harness
  that injects system instructions, tool definitions or replayed context "is **not** permitted
  on `oauth-personal`—even without extracting OAuth tokens"
  ([reply](https://discuss.ai.google.dev/t/tos-clarification-is-opencode-antigravity-acp-official-agy-acp-in-opencode-permitted-under-the-antigravity-terms-of-service/202970/2)).
  We could not confirm the author is Google staff.
- **`agy acp` in editors is official** ([ACP docs](https://antigravity.google/docs/ide/extensions/acp/)).
  The editor is a thin client and Antigravity is the agent. OpenCode is an ACP agent, not an ACP
  client, so it cannot take that role without a wrapper plugin.

## Bans

| date | report |
| --- | --- |
| 2026-02 to 2026-05 | Pro and Ultra users get instant 403 after trying the OpenCode Antigravity plugin ([forum](https://discuss.ai.google.dev/t/paid-pro-subscriber-banned-instantly-for-testing-opencode-oauth/124403)) |
| 2026-11-14 | Google returns 429 on the OpenCode V2 prompt shape ([#622](https://github.com/NoeFabris/opencode-antigravity-auth/issues/622)) |
| 2026-11-16 | Account-level `TOS_VIOLATION` 403 on `streamGenerateContent`, open ([#626](https://github.com/NoeFabris/opencode-antigravity-auth/issues/626)) |

## NoeFabris/opencode-antigravity-auth

Read at v2.1.2 (main, last push 2026-11-13, 11,104 stars, 145 direct forks).

- **Auth**: ships the Antigravity desktop app's OAuth client ID and secret (`src/constants.ts`)
  and stores refresh tokens for many accounts in `~/.config/opencode/antigravity-accounts.json`.
- **Endpoints**: private `daily-cloudcode-pa.googleapis.com` and `cloudcode-pa.googleapis.com`.
- **Client identity**: sends the Antigravity Hub User-Agent
  (`antigravity/hub/<version> (aidev_client; ...)`), `ideType: ANTIGRAVITY`, and for the Gemini
  CLI quota path a copied `google-api-nodejs-client` User-Agent and `Client-Metadata`.
- **Evasion**: `src/plugin/fingerprint.ts` generates random device fingerprints "for rate limit
  mitigation", ported from antigravity-claude-proxy, and `plugin.ts` regenerates the fingerprint
  after capacity errors. `rotation.ts` and `accounts.ts` rotate across accounts.
- Its own troubleshooting doc warns about "shadow bans" and says use at your own risk.

Every one of these is a behavior the FAQ names: third-party access, impersonating the official
client, and account rotation.

## Fork audit

`scripts/github-fork-audit.ts` walked every public fork of the four main plugins up to depth 3,
compared all branches against upstream, and scanned commit messages and added diff lines.
Full output: [gemini-plugin-forks-audit.md](./gemini-plugin-forks-audit.md).

| upstream | forks listed | forks with own commits |
| --- | --- | --- |
| NoeFabris/opencode-antigravity-auth | 148 | 58 |
| jenslys/opencode-gemini-auth | 121 | 24 |
| system1970/opencode-antigravity-acp | 9 | 6 |
| DylanLIiii/opencode-antigravity-bridge | 20 | 8 |

**The most active Antigravity forks move toward deeper impersonation, not compliance.** Examples:

- [chrisb09](https://github.com/chrisb09/opencode-antigravity-auth): "clone agy 1.5.7 request
  behavior", "strip OpenCode harness session headers for full agy wire parity", "pass new
  Antigravity backend gates (CLI 1.5.11 UA + systemInstruction scan)".
- [SuperBypassUdinnn](https://github.com/SuperBypassUdinnn/opencode-antigravity-auth):
  "neutralize competing-client fingerprints in the system prompt", "send the Hub build
  changelist in the User-Agent", "warm free accounts before they fall out of rotation".
- [Qssaf desktop](https://github.com/Qssaf/opencode-antigravity-auth-desktop): "send requests
  the way the Antigravity CLI does", "rotate accounts by default".
- [pieliesdie](https://github.com/pieliesdie/opencode-antigravity-auth): "model-aware account
  rotation", "strict header allowlist".

These commits show Google now scans system instructions and client headers. Matching
official headers more closely hides the third-party client better; it does not make the use
authorized, and a working request today says nothing about the next detection wave.

The Gemini CLI auth forks are mostly stale (newest unique commit 2026-10-06), as expected after
the June shutdown. [shekohex/opencode-google-antigravity-auth](https://github.com/shekohex/opencode-google-antigravity-auth)
(374 stars) is archived since 2026-02.

The ACP forks are small and recent (all 0 stars). They add tool bridging and model options on
top of `agy acp`; none changes the auth model.

## Alternatives

| repo | stars | last push | auth |
| --- | --- | --- | --- |
| [JoshRob297/opencode-antigravity-auth](https://github.com/JoshRob297/opencode-antigravity-auth) | 60 | 2026-11-25 | raw OAuth, `User-Agent: antigravity`, sandbox and autopush hosts. Not a GitHub fork, so the audit missed it |
| [jenslys/opencode-gemini-auth](https://github.com/jenslys/opencode-gemini-auth) | 1,778 | 2026-09-23 | Gemini CLI OAuth. README says consumer login no longer works since June |
| [system1970/opencode-antigravity-acp](https://github.com/system1970/opencode-antigravity-acp) | 32 | 2026-11-23 | spawns official `agy acp`, no token reads. "Pure ACP" mode sends only the latest prompt |
| [DylanLIiii/opencode-antigravity-bridge](https://github.com/DylanLIiii/opencode-antigravity-bridge) | 81 | 2026-11-25 | `agy acp`, plus multi-account and OAuth token reads for metadata |
| [router-for-me/CLIProxyAPI](https://github.com/router-for-me/CLIProxyAPI) | 59,552 | 2026-11-26 | proxy around Antigravity OAuth tokens |

## Recommendation

1. **Best plugin today: none for a personal subscription.** For Gemini in OpenCode, use the
   built-in `google` provider with an AI Studio API key, or Vertex credentials.
2. **If the goal is the subscription itself**, use Antigravity directly, or `agy acp` from an
   editor Google lists (Zed, JetBrains). That is the only documented subscription path for a
   third-party client.
3. **Closest to compliant in OpenCode**: system1970/opencode-antigravity-acp in pure ACP mode.
   It never touches tokens. Use it with an API key or agent-platform auth; on `oauth-personal`
   it is still disallowed per the forum reply.
4. **Do not use** NoeFabris/opencode-antigravity-auth or any of its forks. They copy the
   official client identity, randomize device fingerprints and rotate accounts, which Google
   names as violations, and bans were still reported on 2026-11-16.
5. Recheck after the 2026-12-02 announcement. If Google publishes an approved login or partner
   program, add it to the existing `kimaki` plugin rather than a new plugin.

## Audit script

```bash
bun scripts/github-fork-audit.ts NoeFabris/opencode-antigravity-auth jenslys/opencode-gemini-auth \
  system1970/opencode-antigravity-acp DylanLIiii/opencode-antigravity-bridge \
  --depth 3 --all-branches --json tmp/gemini-plugin-forks.json \
  --md docs/research/gemini-plugin-forks-audit.md
```

Read only. Uses `GITHUB_TOKEN` or `gh auth token`. The run above took about 4 minutes.

| flag | default | meaning |
| --- | --- | --- |
| `--depth` | 2 | levels of forks of forks to list |
| `--all-branches` | off | compare every branch, not only the default branch |
| `--max-commits` | 500 | commits read per branch |
| `--max-patch-commits` | 30 | commits per fork whose diffs are scanned |
| `--concurrency` | 4 | forks audited in parallel |
| `--json`, `--md` | stdout | output files |

**Coverage limits**:

- Only public GitHub forks are listed. Copies that are not GitHub forks (JoshRob297), private,
  deleted or DMCA-disabled forks are missing.
- Commits on any upstream branch and merge commits are excluded. Rebased copies of upstream
  commits get new SHAs and count as unique.
- Signals are regex hits on messages and added lines. The `evasion` signal is noisy (it matches
  any rotation or account-pool code). Read the commit before drawing conclusions.
- Only the newest 30 unique commits per fork get diff scans.
