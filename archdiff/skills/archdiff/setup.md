# Writing a repo's first architecture.mmd

The baseline is read many times, by the user and by every change diagram. Spend the
time to make it right: detailed, accurate, and stable.

## 1. Inventory the repo

Read before drawing. Never draw from file names alone.

- `AGENTS.md`, `README.md`, `docs/` architecture notes
- the workspace list and each package entry point (`bin`, `main`, `src/index.ts`)
- deploy configs: `wrangler.jsonc`, `fly.toml`, `Dockerfile`, CI workflows. Each one is
  a **hosted boundary**
- schemas and stores: `schema.ts`, `schema.prisma`, migrations, zustand stores, KV and
  Durable Object bindings. Each one is **state**
- routers, CLI definitions, slash commands, plugin hooks. Each one is an **API surface**
- outgoing calls to third parties: `fetch(` to other domains, SDK clients

Write the inventory down as hosts, then per host the modules in data-flow order, then
state, APIs, third parties and test infrastructure.

## 2. Draft from this skeleton

```
---
title: myrepo architecture
---
flowchart TB
  %% Baseline for archdiff. Keep node ids stable, never rename them.
  %% stat routes: rg -c "app\.(get|post)\(" server/src/routes.ts
  %% stat tables: rg -c "sqliteTable\(" server/src/schema.ts

  user(["fa:fa-user Browser user"]):::green

  subgraph worker[Cloudflare Worker · api]
    router["fa:fa-route routes.ts<br/>42 routes"]:::pink
    auth["fa:fa-shield-check auth.ts<br/>session middleware"]:::blue
    loop["fa:fa-repeat agent.ts · agent loop<br/>tool calls until stop"]:::blue
    tools["fa:fa-wrench tools/*.ts<br/>side effects: fetch, db writes"]:::blue
  end

  subgraph doHost[Durable Object · per chat]
    chatState[("fa:fa-message-square chat state · DO SQLite<br/>persisted: messages, cursor")]:::amber
  end

  db[("fa:fa-postgresql Postgres · persisted<br/>12 tables")]:::amber
  cache{{"fa:fa-key-round token cache · in-memory<br/>per isolate: userId to token"}}:::teal
  llm["fa:fa-openai OpenAI API"]:::purple
  legacy{v1 payload?<br/>yes: legacy adapter<br/>no: v2 handler}:::red

  user -->|HTTPS| router
  router --> auth
  auth -->|read, refresh| cache
  router --> legacy
  legacy -->|v2 request| loop
  loop -->|messages| llm
  loop -->|tool calls| tools
  tools -->|writes| db
  loop -->|append, read| chatState
  worker ~~~ doHost
```

## 3. Level of detail

- **25 to 60 nodes.** One node per module or tight group of modules. More than 60:
  split into `architecture/<layer>.mmd` files plus an overview.
- **Label = file(s) + role** in a few words: `effects.ts<br/>only Discord writer`.
- **Every edge has a label** that says what flows or which call: `session.prompt`,
  `writes thread_sessions`, `SSE events`. Unlabeled edges only for obvious ownership.
- **An icon in every label** (`fa:fa-<lucide or simple-icons name>`) and a brand
  logo for every third party; see "Icons" in SKILL.md.
- **Fixed width**: stack layers with `~~~` and keep at most 4 nodes side by side;
  see "Layout" in SKILL.md.
- **Data-flow order**: declare nodes in the order data moves through them; pele lays
  them out in that order.
- **Counts** in labels for the numbers the user tracks (tables, routes, commands),
  each with a `%% stat` comment holding the command that recomputes it.
- **Test infrastructure** (fakes, digital twins, scripted providers) in its own
  subgraph with dotted `-.->|stands in for|` edges to what it replaces.

## 4. Render and iterate

```bash
archdiff render architecture.mmd -o tmp/architecture.webp
```

Look at the image. Fix crossing edges by reordering declarations, moving a node into
the subgraph that owns it, or splitting a crowded subgraph. Check every count against
its `%% stat` command. Then commit `architecture.mmd` and mention it in `AGENTS.md` so
future agents keep it current.

A full real example: `architecture.mmd` at the root of https://github.com/remorses/kimaki.
