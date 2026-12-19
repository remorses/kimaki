---
title: Free scale-to-zero Postgres for agent branches
description: Platforms where an agent can create a Postgres database or copy-on-write branch per git branch through an API or CLI, compared on free tier, scale to zero, speed, TTL and price. Checked 2026-12-15.
---

# Free scale-to-zero Postgres for agent branches

**Goal**: an agent works on a git branch and needs its own Postgres in seconds. It should cost nothing while idle and delete itself when the branch dies.

**Short answer**: use **Neon**. It is the only platform that has all of these on a free plan: copy-on-write branches in about a second, scale to zero with a wake time of a few hundred ms, a branch TTL (`expires_at`), and a full API, CLI and MCP. Use **Prisma Postgres** when you only need an empty database (no parent data) with no cold start.

All facts were checked on 2026-12-15. Every row links its source.

## Ranked table

| # | Platform | Free tier (for this use case) | Scale to zero / wake | Create speed | CoW from parent | TTL / auto-delete | Past free |
|---|---|---|---|---|---|---|---|
| 1 | **Neon** | 100 projects, 10 branches/project, 100 CU-h/project/mo, 1 GB/project | yes, after 5 min; wake "a few hundred ms" | "about a second", any size | **yes** | **yes**, `expires_at` | $0.106/CU-h, $0.35/GB-mo, extra branch $1.50/mo |
| 2 | **Prisma Postgres** | 50 DBs, 2 GB, 200k ops/mo per workspace | no cold starts (always available) | seconds (`npx create-db`) | no, empty DB | only for unclaimed DBs: `--ttl` 30m to 72h | $10/mo Starter, 1,000 DBs |
| 3 | **Aurora PostgreSQL branching** (preview) | AWS Free Tier: $200 credits for 6 months, 10 branches/cluster | yes, 0 ACU; resume ~15 s | "fast", no number | **yes** | **yes**, required 1h to 90d | Aurora Serverless rates, no branch fee |
| 4 | **Nile** | unlimited DBs, 1 GB, 50M query tokens | never pauses, no cold start | not stated | no ("coming soon") | no | $15/mo Pro |
| 5 | **CockroachDB Basic** | 50M RUs + 10 GiB per org per month | yes, serverless | not stated | no | no | usage based |
| 6 | **Databricks Lakebase** (Free Edition) | 1 Lakebase project per account | yes | Neon engine | yes | not stated | Databricks usage pricing |
| 7 | **StolonDB** (preview) | 1 DB, up to 10 live branches | not stated | "instant" | yes, merge back as diff | not stated | not published |
| 8 | **Koyeb** | 1 DB, 5 compute hours/mo, 1 GB | yes, after 5 min; "minor delay" | not stated | no | no | $0.04/h Small |
| 9 | **Railway** | $5 usage/mo, 1 project, 3 services, 0.5 GB volume | yes, sleeps after 5 to 10 min idle | container start | no (PR envs start empty) | PR env deleted on merge | Hobby $5/mo |
| 10 | **Xata** | trial only; published pricing withdrawn | yes, 15 min to 3 h idle | "seconds even for TB-scale" | **yes** | GitHub App deletes on PR close | contact sales (joined ClickHouse) |
| 11 | **Supabase** | branching **not** on Free | Free projects pause after 1 week | up to minutes (health step waits 2 min) | no, schema from migrations, data-less | preview branches deleted on PR close | Pro $25/mo + $0.01344/h per Micro branch |
| 12 | **Tiger Data** | 30-day trial only | not stated | "in minutes" (Fluid) | yes (Fluid, preview) | not stated | Fluid from $39/mo |

**Not a fit**: Aiven, Render, PlanetScale, Fly.io, Crunchy Bridge, Tembo, Ghost. See [rejected platforms](#rejected-platforms).

## Recommendation for agent branches

**Neon, one project per repo, one branch per git branch.**

```bash
# agent on git branch feat-x: copy-on-write branch of main, deleted after 1 day
neon branches create --project-id $NEON_PROJECT_ID --name feat-x \
  --expires-at 2026-12-16T18:00:00Z
neon connection-string feat-x --project-id $NEON_PROJECT_ID
```

- **Free fits ~9 live agent branches per repo** (10 branches/project including the root). All branches share the project's 100 CU-hours. With scale to zero after 5 min, an idle branch costs nothing.
- **More repos**: 100 free projects, each with its own 100 CU-hours.
- **More branches**: the Launch plan has no monthly minimum. Branches past 10 cost $1.50/branch-month, prorated hourly (~$0.002/h).
- **No account at all**: `neon claim create --env-pull` gives an agent a project in seconds. It expires after 72 hours unless a human claims it (100 MB cap).

**Use Prisma Postgres instead** when the branch only needs migrations plus seed data, not a copy of the parent. It has no cold start and 50 free databases, but only 200k operations a month on the whole free workspace, so a busy test suite can hit the cap.

<details>
<summary>Caveats</summary>

- Neon cold starts can be worse than the docs say. An open issue reports 0.7 to 4.6 s on wake ([neondatabase/neon#12997](https://github.com/neondatabase/neon/issues/12997)).
- Neon free branches cannot go past 10 per project: "Extra branches are not available on the Free plan."
- Neon is now owned by Databricks; its Postgres is branded "Lakebase Postgres". Pricing could change.
- Aurora branching is a preview in 3 regions and needs Aurora PostgreSQL 17+. The ~15 s resume is slow for an agent loop.

</details>

## Platform details

### 1. Neon

- **Free plan**: "100 projects, each with 10 branches, 100 CU-hours, 1 GB storage, and 5 GB egress." [FAQ](https://neon.com/faqs/free-plan-limits-and-quotas)
- **Branch limit**: 10 branches/project including root; "Branch creation fails once you reach 10." Storage is 1 GB/project and 20 GB per account. [Plans](https://neon.com/docs/introduction/plans)
- **Scale to zero**: after 5 minutes, cannot be disabled on Free. [Plans](https://neon.com/docs/introduction/plans), [scale to zero guide](https://neon.com/docs/guides/scale-to-zero-guide)
- **Wake time**: "Activation generally takes a few hundred milliseconds", longer after 7+ idle days. [Compute lifecycle](https://neon.com/docs/introduction/compute-lifecycle)
- **No pausing of Free projects** for inactivity. [Pricing](https://neon.com/pricing)
- **Branch speed**: "A branch is typically ready in about a second, regardless of database size." [Lakebase page](https://neon.com/lakebase)
- **Copy-on-write**: "A new branch shares storage with its parent until it diverges." [API reference](https://neon.com/docs/reference/api/branches)
- **TTL**: `expires_at` in the API, `--expires-at` in the CLI; the branch is deleted when it expires. [Branch expiration](https://neon.com/docs/guides/branch-expiration), [CLI](https://neon.com/docs/cli/branches)
- **No-account projects**: Claimable Neon, 72 h expiry, 100 MB cap, Postgres 18. [Claimable Neon](https://neon.com/docs/reference/claimable-neon)
- **Paid**: Launch $0.106/CU-h, Scale $0.222/CU-h, storage $0.35/GB-mo, extra branches $1.50/branch-month, up to 5,000 branches/project. [Plans](https://neon.com/docs/introduction/plans)
- **Agent Plan** (for platforms that create thousands of DBs): unlimited projects, up to 1,000 branches/project. [Agent plan](https://neon.com/programs/agents)
- **Vercel**: the native integration can create a branch for each preview git branch. [Neon docs](https://neon.com/docs/guides/vercel-managed-integration)

### 2. Prisma Postgres

- **Free**: 50 databases, 2 GB, 200k operations/mo per workspace, no credit card; queries stop at the cap until next month (one 24 h grace period). [Pricing](https://www.prisma.io/pricing)
- **No cold starts**. [Free hosting page](https://www.prisma.io/postgres/free-postgresql-hosting)
- **No-account DBs**: `npx create-db@latest --json --ttl 1h`; TTL 30m to 72h, rate-limited per IP; claim to keep it on Free. [create-db docs](https://www.prisma.io/docs/postgres/npx-create-db), [GitHub](https://github.com/prisma/create-db)
- **API**: `POST /v1/databases` in the Management API. [Docs](https://www.prisma.io/docs/management-api/endpoints/databases/post-databases)
- **Branching**: none from a parent; each DB starts empty. ["Postgres branching compared"](https://postgreshosts.com/branching) lists Prisma as "No".
- **Paid**: Starter $10/mo (1M ops, 10 GB, 1,000 DBs), Pro $49, Business $129. [Pricing](https://www.prisma.io/pricing)

### 3. Aurora PostgreSQL branching (preview)

- Announced Dec 2, 2026; Aurora PostgreSQL 17+ in US East (Ohio), Frankfurt, Mumbai. "No additional charge for branching." [AWS announcement](https://aws.amazon.com/about-aws/whats-new/2026/12/aurora-postgresql-branching-preview/)
- Copy-on-write storage, own serverless compute per branch that "scales to zero", required TTL. [How it works](https://docs.aws.amazon.com/AmazonRDS/latest/AuroraUserGuide/aurora-branching-how-it-works.html)
- Limits: 10 branches/cluster on Free Tier (50 otherwise), 2,000 per account, one child level, TTL 1 h to 90 d, max 4 ACU on Free Tier. [Quotas](https://docs.aws.amazon.com/AmazonRDS/latest/AuroraUserGuide/aurora-branching-limitations.html)
- Resume from 0 ACU: "approximately 15 seconds", longer after 24 h paused. [Auto-pause docs](https://docs.aws.amazon.com/AmazonRDS/latest/AuroraUserGuide/aurora-serverless-v2-auto-pause.html)
- Free Tier: up to $200 credits; the account closes after 6 months or when credits run out. [AWS Free Tier](https://aws.amazon.com/free/)

### 4. Nile

- Free: unlimited databases and tenant DBs, 1 GB storage, 50M query tokens, 500 connections. "The db never pauses. We don't have any cold start time on the free tier." [Pricing](https://www.thenile.dev/pricing)
- Branching listed as "Coming soon" on all plans. Pro $15/mo. [Pricing](https://www.thenile.dev/pricing)

### 5. CockroachDB Basic

- "50 million RUs and 10 GiB storage free per month", compute and storage "that scales to zero". [Pricing](https://www.cockroachlabs.com/cockroachdb/pricing/)
- The free amount is per organization, shared across all Basic clusters. [Create a Basic cluster](https://docs.cockroachlabs.com/docs/cockroachcloud/create-a-basic-cluster)
- Postgres wire-compatible, not Postgres. Extensions and some behavior differ. No branching.

### 6. Databricks Lakebase Free Edition

- "One Lakebase project per account", scale-to-zero compute. [Free Edition limits](https://docs.databricks.com/aws/en/getting-started/free-edition-limitations)
- Lakebase supports branching. [Branches docs](http://docs.databricks.com/aws/en/oltp/projects/branches)
- Same engine as Neon ([Databricks answer page](https://answers.databricks.com/best-database-branching-tools-2026)). Neon's own free plan gives far more.

### 7. StolonDB (new, preview)

- "Postgres-compatible", branches "instant", merge back "as a diff you review", time travel queries. Free while in preview: 1 database, up to 10 live branches, 24 h history. Has a no-account create flow. [stolondb.com](https://stolondb.com/)
- Young product; scale to zero and limits are not documented. Watch, do not depend on it yet.

### 8. Koyeb

- One free DB: 0.25 vCPU, 1 GB RAM, 5 compute hours/mo, 1 GB storage. Sleeps after 5 min idle, wakes "with only a minor delay". Small is $0.04/h. [Databases docs](https://www.koyeb.com/docs/databases)
- Koyeb is joining Mistral AI (Feb 2026). [Koyeb blog](http://koyeb.com/blog/koyeb-is-joining-mistral-ai-to-build-the-future-of-ai-infrastructure)

### 9. Railway

- Free: $5 usage/mo, 1 project, up to 3 services, 0.5 GB volume. Services sleep after 5 to 10 min without outbound traffic; databases wake on the next connection. [Free plan](https://docs.railway.com/pricing/free-plan)
- PR environments copy services, not data (a separate Copy Volume Data feature exists). [Railway docs](https://docs.railway.com/guides/ship-on-merge-pr-canaries), [comparison](https://layerbase.com/blog/preview-environment-platforms)

### 10. Xata

- Copy-on-write at the storage layer, vanilla Postgres, child branch "in seconds even for terabyte-scale databases". Scale to zero after 15 min to 3 h idle (default 30 min). CLI `xata branch create --parent-branch main`, REST API. [Branching](https://xata.io/docs/core-concepts/branching), [scale to zero](https://xata.io/docs/core-concepts/scale-to-zero)
- "Xata recently joined ClickHouse... Published pricing no longer applies." [Pricing](https://xata.io/pricing.md)
- The open source engine is free to self-host (wake ~10 s per the [calculators page](https://xata.io/pricing/calculators)).

### 11. Supabase

- Free: 2 active projects, 500 MB DB, paused after 1 week idle, branching "Not included in free". [Pricing](https://supabase.com/pricing)
- Branches are "Data-less by default": schema comes from migrations, data from a seed file. Health step waits up to 2 min. Preview branches are deleted on PR merge or close. [Branching docs](https://supabase.com/docs/guides/deployment/branching)
- Each branch is a full stack billed per hour (Micro $0.01344/h), not covered by the spend cap. [Compute](https://supabase.com/docs/guides/platform/manage-your-usage/compute), [branching usage](https://supabase.com/docs/guides/platform/manage-your-usage/branching)

### 12. Tiger Data

- No free plan now; 30-day trial. Fluid (preview, AWS us-east-1) has copy-on-write branches, "branch production in minutes", Fluid from $39/mo. [Pricing](https://www.tigerdata.com/pricing), [Standard vs Fluid](https://tigerdata.com/docs/learn/tiger-cloud/standard-vs-fluid)

## Rejected platforms

| Platform | Why not |
|---|---|
| **Ghost** (Tiger Data) | Was the best fit (unlimited DBs and forks, 100 h/mo free, fork in 0.28 s). Now "winding down. We are no longer accepting new users." [ghost.build](https://ghost.build/) |
| **Aiven** | 1 free Postgres per org, 1 GB, "Cannot fork a service to a free plan". [Free tier](https://aiven.io/docs/products/postgresql/concepts/pg-free-tier) |
| **Render** | 1 free DB per workspace, expires 30 days after creation, then deleted after a 14 day grace. [Free docs](https://render.com/docs/free) |
| **PlanetScale Postgres** | No free plan; dev branch from $5/mo; new branches are empty unless restored from backup. [Plans](https://planetscale.com/docs/planetscale-plans), [branching](https://planetscale.com/docs/postgres/branching) |
| **Fly.io Managed Postgres** | Cheapest is the $4/mo Developer plan; no branching. [MPG docs](https://fly.io/docs/mpg/) |
| **Crunchy Bridge** | Plans start at $10/mo, no free tier. [Pricing](https://www.crunchydata.com/pricing) |
| **Tembo** | Shut down its managed Postgres in 2025. [tembo.io/postgres](https://www.tembo.io/postgres) |
| **YugabyteDB AMP** | Serverless, scale to zero, zero-copy branching, "Start free" for the first cluster, but free limits are not published and the product page blocks fetches. [Docs](https://docs.yugabyte.com/stable/yugabyte-cloud/serverless) |

## Self-hosted, free

For agents that run on our own machines, a local database avoids network and quotas:

| Option | How it branches | Notes |
|---|---|---|
| [DBLab Engine](https://github.com/postgres-ai/database-lab-engine) | ZFS thin clones in seconds | Open source; DBLab 5 pairs a git worktree with a branch ([blog](https://postgres.ai/blog/20261211-dblab-5-and-dblab-cloud)) |
| [Xata open source](https://xata.io/pricing/calculators) | CoW volumes on Kubernetes | Scale to zero, ~10 s wake |
| [PGlite](https://pglite.dev/docs/about) | copy the data dir | WASM Postgres in Node or Bun, no server |
