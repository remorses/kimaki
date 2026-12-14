---
title: Grok Bot access with X checkmark subscriptions
description: Which X subscriptions (Basic, Premium, Premium+, The X Subscription tiers, Premium Business gold checkmark, Premium Organizations grey checkmark, and their affiliates) include Grok Bot, with what limits, and how each one signs in to Grok Bot. Research from official X and Grok docs, Dec 13, 2026.
---

# Grok Bot access with X checkmark subscriptions

Research from Dec 13, 2026. Read-only: no purchase, no account change. Sources are official
X Help Center and Grok docs pages, linked on every row. Rows marked **unconfirmed** are my
inference from the docs, not a statement in them.

## Answer in short

**Yes for every checkmark that comes with Premium+ level benefits. No for Basic and plain Premium.**

| X account | Checkmark | Grok Bot? | How |
| --- | --- | --- | --- |
| X Premium **Basic** (legacy) | none | **No** | Upgrade to The X Subscription Premium or higher |
| X Premium **Premium** (legacy) | blue | **No** | Same |
| X Premium **Premium+** (legacy) | blue | **Yes** | Link the X Premium+ through a Grok account in the Grok Bot app |
| The X Subscription **Plus** ($8) | blue | **No** | Upgrade to Premium |
| The X Subscription **Premium / Super / Ultra** ($30 / $100 / $200) | blue | **Yes** | Included, shared weekly usage pool |
| **Premium Business** org account (gold, Full Access or Basic) | gold | **Yes** | Claim The X Subscription Premium for free in Premium Hub |
| **Affiliate** of a Premium Business (individual or brand account) | blue or gold + org badge | **Yes** | Claim The X Subscription Premium for free in Premium Hub |
| **Premium Organizations** (grey, governments) and affiliates | grey or blue + badge | **Probably yes, unconfirmed** | Premium+ benefits per X; the free claim is documented only for Premium Business |

Sign-in is always the shared SpaceXSI (xAI) sign-in that Grok Build (Cursor) uses. Grok Bot has
no separate login. You can pick **Sign in with X** there.

## Where each statement comes from

### Legacy X Premium tiers (Basic, Premium, Premium+)

X Help Center, [About X Premium](https://help.x.com/en/using-x/x-premium):

- **Basic**: edit posts, longer posts, bookmark folders and similar. No checkmark, no Grok Bot.
- **Premium**: adds the checkmark and "increased usage limits on Grok". No Grok Bot.
- **Premium+**: "SuperGrok access, Grok Bot, ad-free timelines, ..." and in the Premium+ only
  section: "SuperGrok: Higher limits on the latest Grok models ..., plus access Grok Bot".
- The same page says X Premium "is now part of The X Subscription". Existing subscribers keep
  their plan until they switch.

Grok docs confirm the Premium+ path, [Grok Bot FAQ](https://docs.grok.com/grok-bot/faq):
"you can also link an individual SuperGrok, SuperGrok Plus, SuperGrok Heavy, or X Premium+
account". Usage: "Legacy Pro, SuperGrok, and X Premium+ are the same tier".

### The X Subscription (new plans since Oct 2026)

[Pricing](https://docs.grok.com/x-subscription/pricing) and [x.ai/pricing](https://x.ai/pricing)
(redirects to grok.com/pricing):

| Plan | Price | Included usage | Grok Bot | X benefits |
| --- | --- | --- | --- | --- |
| Free | $0 | Limited | No | Standard X |
| Plus | $8/mo | Base | **No** | Checkmark, creator tools, fewer ads |
| Premium | $30/mo | 4x Plus | **Yes** | Full X Premium+ benefits |
| Super | $100/mo | 15x Plus | **Yes** | Full X Premium+ benefits |
| Ultra | $200/mo | 50x Plus | **Yes** | Full X Premium+ benefits |

- [Grok Bot on The X Subscription](https://docs.grok.com/x-subscription/grok-bot): "Grok Bot is
  included on Premium, Super, and Ultra plans. The Plus plan doesn't include Grok Bot."
- **Limits**: one weekly pool per seat, shared by Grok chat, Grok Build and Grok Bot. No separate
  Grok Bot quota. The absolute size of "Base" is not published. Past the pool, prepaid top-ups pay
  for more ([Usage limits](https://docs.grok.com/x-subscription/usage-limits)).
- X benefits for each tier: [X Premium customers](https://docs.grok.com/x-subscription/x-premium).
- Team seats: Premium $30, Super $100, Ultra $200 per seat, every paid seat includes Grok Bot
  ([Grok Bot FAQ](https://docs.grok.com/grok-bot/faq#is-grok-bot-available-to-teams-and-enterprises)).

### Premium Business (gold checkmark) and its affiliates

X Help Center, [Premium Business](https://help.x.com/en/using-x/premium-business):

- Two tiers: **Full Access** ($1,000/mo, plus $50/mo per extra affiliate in the US) and
  **Basic** ($200/mo). Both list **Premium+** in their features. Only Full Access can add
  affiliates.
- "All accounts (the main account and its affiliates) subscribed to Premium Business will receive
  all the benefits of X Premium+. You'll get access to features like SuperGrok, ..."
- An affiliate gets "verification (denoted by either a Premium or gold checkmark) as well as an
  affiliate badge". So both kinds of affiliates (a person with the blue check, or a brand or
  sub-account with the gold check) get the same Premium+ benefits.

X Help Center FAQ, [About X Premium](https://help.x.com/en/using-x/x-premium): "All Premium
Business and Premium Organization accounts, as well as their affiliates, will receive Premium+
included with their main subscription. This also includes access to SuperGrok".

Grok docs, [Unification eligibility](https://docs.grok.com/x-subscription/eligibility) (last row)
and [X Premium customers](https://docs.grok.com/x-subscription/x-premium):

> Premium Business accounts and their affiliates can claim The X Subscription on the Premium plan
> at no extra charge. On X, go to Premium Hub (x.com/i/premium), tap **Unlock the X
> Subscription**, and complete the steps, including the terms and conditions. If you already have
> The X Subscription, you can still accept an invite to become an affiliate.

The free claim is the **Premium** plan, so Grok Bot is included with the **4x Plus** weekly pool.
More usage needs top-ups or a paid upgrade to Super or Ultra (unconfirmed how an upgrade works on
a claimed plan; the docs do not say).

**Unconfirmed:**

- The docs do not split the claim by tier. Basic tier org accounts get Premium+ per X, so they
  should be able to claim too, but no page says it outright.
- An affiliate keeps the free plan only while affiliated. Removal of the affiliation most likely
  ends it, but no page says what happens.

### Premium Organizations (grey checkmark) and its affiliates

X Help Center, [Premium Organizations](https://help.x.com/en/using-x/premium-organizations):
Full Access includes "All the benefits Premium+ (including access to SuperGrok)", and affiliates
get the same Premium+ per the [X Premium FAQ](https://help.x.com/en/using-x/x-premium).

**Unconfirmed**: the Grok docs name only Premium Business for the free claim of The X
Subscription. A grey checkmark account most likely gets Grok Bot through its Premium+ (the legacy
X Premium+ link below), but I found no page that says it.

## How to sign in to Grok Bot

Grok Bot uses your **Grok Build account** (Grok Build is the renamed Cursor; the plugin still
calls `cursor.com` and `api2.cursor.sh`). There is no separate Grok Bot login
([Grok Bot sign-in](https://docs.grok.com/x-subscription/grok-bot-sign-in)).

```
Grok Bot app ──▶ browser ──▶ shared SpaceXSI sign-in page ──▶ pick a method:
                              ├─ Sign in with X        (works for any X account)
                              ├─ Google / Apple / email
                              ├─ SSO (company)
                              └─ Sign in with Grok     (Grok Business seat)
```

The sign-in page offers **Sign in with X**
([Why does signing in look different?](https://docs.grok.com/x-subscription/sign-in)). Signing in
only authenticates you. It does not link accounts or change plans.

Then access depends on where the plan lives:

| Access comes from | Steps |
| --- | --- |
| The X Subscription Premium, Super, Ultra (paid or claimed) | Sign in with the same account that holds the plan. Nothing to link. |
| Free claim from Premium Business or affiliate | 1. In X, open Premium Hub (x.com/i/premium), tap **Unlock the X Subscription**, accept the terms. 2. Open Grok Bot and sign in with the same account (Sign in with X is the simplest choice). |
| Legacy X Premium+ (individual) | 1. On grok.com, **Settings → Account → Connect your X Account** so Grok sees the X subscription ([Grok FAQ](https://docs.grok.com/grok/faq)). 2. In Grok Bot, sign in, then **Link Grok Account** on the Get Started page (cursor.com/bot/onboarding) or the phone access screen. |
| Legacy SuperGrok | Same **Link Grok Account** step ([Get started](https://docs.grok.com/grok-bot/get-started#2-sign-in)). |
| Grok Business seat | **Sign in with Grok** with the Grok account that holds the seat. |

Notes from the docs:

- A link is **permanent**. Linking to the wrong Grok Build account needs support to fix
  ([Grok Bot FAQ](https://docs.grok.com/grok-bot/faq)).
- Each X account can be combined with only one Grok account
  ([Unification eligibility](https://docs.grok.com/x-subscription/eligibility)).
- Unification is permanent and cancels the old subscriptions with a prorated refund.
- Mobile (iPhone): Continue with Google, Sign in with Apple, email, or **Continue as** the account
  signed in to the X or Grok app on the same phone ([Grok Bot for mobile](https://docs.grok.com/grok-bot/mobile)).
- Grok Bot needs cloud storage, so Privacy Mode (Legacy) must be off.

### Org accounts and affiliates: what to watch

- A business org account has no person behind it. **Sign in with X** with the org handle is the
  natural way to give it its own Grok Build account. Unconfirmed: no doc shows an org account
  signing in to Grok Bot step by step.
- Chatting with Bots inside **X Chat** "works only for personal accounts. It isn't available when
  your email is on a domain your company manages, that account is on a team, or it's on a legacy
  request-based plan" ([Message and collaborate](https://docs.grok.com/grok-bot/chat-and-collaboration#chat-in-x-chat)).
  The desktop and phone apps are not limited this way.
- **Tagging @bot on X** is not available for X accounts based in the EU, UK, Australia, Iceland,
  Liechtenstein or Norway ([Tag @bot on X](https://docs.grok.com/grok-bot/tag-on-x),
  [About @bot](https://help.x.com/en/using-x/about-bot)). An Italian account cannot use it yet.

## How this maps to the opencode-grok-bot plugin

The plugin signs in with `cursor.com/loginDeepControl` (PKCE) and polls `api2.cursor.sh/auth/poll`
(`opencode-grok-bot/src/grok-bot.ts`). That is the same Grok Build account sign-in, so any account
above that has Grok Bot access should work with `/connect` → **Grok Bot account (browser
sign-in)**. **Unconfirmed**: only tested with Tommy's own account, not with an X-login account,
a claimed Premium Business plan, or an affiliate.
