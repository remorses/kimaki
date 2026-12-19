---
title: PGlite in Durable Objects as free Postgres for agent branches
description: >
  Feasibility study (Dec 2026) of a DIY service that runs PGlite (Postgres in
  WASM) inside Cloudflare Durable Objects and exposes it over inbound TCP
  (Spectrum Worker origin), for disposable per-branch and per-agent databases.
  Covers the TCP path and TLS, PGlite limits in a DO, persistence options,
  cost per database, Postgres limitations, and existing projects (Duragres,
  postgres-please, pgbox). Hosted alternatives are in postgres-branch-platforms.md.
---

# PGlite in Durable Objects as free Postgres for agent branches

**Verdict: feasible, and other people already built it.** A real `psql` can talk to
PostgreSQL 18/19 running as PGlite inside one Durable Object (DO) per database, over
Cloudflare's new inbound TCP. Cost per database is close to zero when idle. The
limits are hard: one Postgres backend per database, about 64 to 100 MiB of working
memory, and a beta network path with unclear Spectrum pricing.

| Question | Short answer |
| --- | --- |
| Can raw Postgres TCP reach a DO? | Yes. Spectrum (Worker origin) → Worker `connect()` → DO `connect()`. Public beta since 2026-11-19. |
| Who does TLS? | You. No edge TLS on Pro/Business. Existing projects run Go `crypto/tls` as WASM in a Worker. |
| Does PGlite fit? | Yes, with a patched engine (64 MiB initial heap). Stock PGlite 0.6.3 still asks for 128 MiB. |
| Where is data stored? | DO SQLite, as 8 KiB Postgres pages, one row per page. Durable by default. |
| Idle DB cost | Storage only: about $0.002 to $0.008 per DB per month. |
| Active DB cost | About $0.006 per hour while a client connection is open. |
| Fixed cost | About $25/month (Workers Paid $5 + Pro zone $20) plus Spectrum bandwidth. |
| Build or reuse? | Reuse first: **Duragres** already has create-on-connect, branching, an Alchemy provider and an agent skill. |

Related: [postgres-branch-platforms.md](postgres-branch-platforms.md) compares hosted
platforms (Neon, Supabase, Xata) for the same use case.

## 1. Architecture

```
psql / ORM / agent
   │  TCP 5432, TLS (SSLRequest or psql 17+ direct TLS, ALPN "postgresql")
   ▼
Spectrum app (Pro zone, Worker origin, TLS pass-through, 1 port)
   │
   ▼
TLS Worker ── Go crypto/tls compiled to WASM, terminates TLS
   │  plaintext over a private service binding
   ▼
Gateway Worker ── reads StartupMessage, picks DO by database name, SCRAM auth
   │  stub.connect()
   ▼
Durable Object "db:<name>"  (one per database, SQLite-backed)
   ├── PGlite (Postgres 18.3 / 19 in WASM, single backend)
   └── virtual filesystem → 8 KiB pages as rows in DO SQLite (WAL + heap files)
```

This is the shape of both
[postgres-please](https://github.com/southpolesteve/postgres-please) and
[Duragres](https://github.com/jaypopat/duragres).

## 2. The TCP feature today

**Status: public beta** since 2026-11-19
([changelog](https://developers.cloudflare.com/changelog/post/2026-11-19-inbound-tcp/)).
It was announced in private beta on 2026-08-03
([blog](https://blog.cloudflare.com/grpc-workers/)).

- A Worker exports `connect(socket, env, ctx)`. It can pipe the socket to a DO with
  `stub.connect()`, and the DO has its own `connect()` handler
  ([connect handler docs](https://developers.cloudflare.com/workers/runtime-apis/handlers/connect/)).
- **Plans:** Pro and Business zones get **one Worker-origin app per zone, on one TCP
  port**. Free zones are not supported. More apps or ports need Spectrum Enterprise
  ([protocols per plan](https://developers.cloudflare.com/spectrum/protocols-per-plan/)).
- **No TLS at the edge** without Spectrum Enterprise, and `socket.startTls()` is not
  supported on inbound sockets. STARTTLS-style protocols must be proxied to
  something that does TLS itself
  ([route TCP to a Worker](https://developers.cloudflare.com/spectrum/how-to/route-tcp-traffic-to-a-worker/)).
- `remoteAddress` gives the client IP, so per-IP rate limits work.
- 10 Spectrum IPv4 hostnames per account by default. Several names can CNAME to one
  Spectrum app
  ([Spectrum limitations](https://developers.cloudflare.com/spectrum/reference/limitations/)).

### TLS and routing per database

Postgres starts with a plaintext `SSLRequest` and then upgrades, which is like
STARTTLS. Spectrum cannot do that, so TLS must run in a Worker:

- **Go `crypto/tls` in WASM.** postgres-please's
  [tls-ingress/main.go](https://github.com/southpolesteve/postgres-please/blob/main/tls-ingress/main.go)
  is about 120 lines. Duragres uses the same idea and accepts both `SSLRequest` and
  libpq 17 direct TLS (`sslnegotiation=direct`, ALPN `postgresql`).
- **Certificate:** a normal public cert (for example Let's Encrypt DNS-01) stored as
  Worker secrets. A Cloudflare Origin CA cert does not work for public clients.
- **Routing:** route by the **database name** in the StartupMessage. This needs one
  hostname only. SNI routing (`<db>.pg.example.com`) also works, because the TLS
  Worker sees the SNI, and many names can CNAME to the one Spectrum app. Routing by
  name is simpler.
- **pg-gateway** ([supabase-community/pg-gateway](https://github.com/supabase-community/pg-gateway))
  handles framing and SCRAM, and has SNI support in Node. On Workers its TLS does
  not apply (no server TLS API), and in 0.3.0-beta.4 the extended query protocol is
  not implemented
  ([saul.link](https://saul.link/blog/postgres-on-cloudflare-workers), prototype 3).
  With PGlite you do not need it: raw wire bytes go straight into PGlite's
  `execProtocolRaw`.

## 3. PGlite inside a Durable Object

### Size

Spike on `@electric-sql/pglite@0.6.3` (PostgreSQL 19.0), measured locally:

| File | Raw | gzip |
| --- | --- | --- |
| `pglite.wasm` | 9.47 MB | 3.38 MB |
| `pglite.data` | 6.30 MB | 1.86 MB |
| `initdb.wasm` | 0.30 MB | 0.13 MB |

The Worker size limit is now **64 MiB uncompressed, no compressed limit**
([Workers limits](https://developers.cloudflare.com/workers/platform/limits/#worker-size)),
so size is no longer a problem. Older posts that fight a 10 MB gzip limit are out of
date. Global scope must still start in under 1 second, so boot PGlite in the handler.

### Memory: the 128 MiB trap

- A DO isolate has **128 MB** for the JS heap plus WASM memory
  ([memory limit](https://developers.cloudflare.com/workers/platform/limits/#memory)).
- `pglite.wasm` declares an `env.memory` import with a **minimum of 2048 pages = 128 MiB**.
  The spike confirms this is still true in 0.6.3. In production workerd, instantiation
  then hangs at 0% CPU
  ([saul.link](https://saul.link/blog/postgres-on-cloudflare-workers)).
- Fixes in use:
  - rebuild PGlite with `INITIAL_MEMORY=64MB`
    ([postgres-please engine](https://github.com/southpolesteve/postgres-please/blob/main/engine/README.md),
    Duragres `engine/patches`)
  - or patch 2 LEB128 bytes of the import to 48 MiB and cap growth at 64 MiB (saul.link)
  - lower `shared_buffers` (stock PGlite: 128 MB, spike) to about 8 MB, plus small
    `work_mem` and `wal_buffers`
    ([alc-staging-db](https://github.com/ippoan/alc-staging-db))
  - Duragres adds a `maxMemory` option so a big query fails with SQLSTATE 53200
    instead of killing the isolate. Its limit: queries above about 100 MiB fail.
- pgbox measured about 38 MB per database, 46 MB with pgvector loaded
  ([pgbox](https://github.com/aadit2805/pgbox)).

### Runtime quirks

From [saul.link](https://saul.link/blog/postgres-on-cloudflare-workers) and
[alc-staging-db](https://github.com/ippoan/alc-staging-db):

- **No runtime WASM compile.** Emscripten `addFunction` trampolines and `dlopen` of
  extension `.so` files must be compiled at build time and imported statically.
- **Frozen clocks.** `Date.now()` does not advance during synchronous execution, so
  Emscripten timers need a patch. `statement_timeout` and `clock_timestamp()` inside
  one long statement are not reliable.
- **Do not boot in `blockConcurrencyWhile`.** A slow boot can hit its 30 s limit and
  reset the object.
- **Skip `initdb` in production.** Ship a prebuilt empty data directory and load it.

### CPU and timing

- CPU per invocation: 30 s default, up to 5 min
  ([DO limits](https://developers.cloudflare.com/durable-objects/platform/limits/)).
  How this applies to one long TCP session is not documented. pgbox hit the 30 s
  CPU limit on large copies.
- Measured from Zurich, DO SQLite page store (saul.link, prototype 6):

| Measurement | Result |
| --- | --- |
| First connect of a new DB (expands bootstrap) | 3.94 s |
| Cold wake after idle eviction | 1.06 to 1.11 s |
| Warm connect | 0.35 s |
| `SELECT 1` round trip, warm | 16.4 ms |
| Autocommit `INSERT`, durable | 39.5 ms |
| 10,000 rows via `generate_series` | 0.67 s |
| Prepared statements (`$1`) | 100/100 |

- Duragres: 200,000-row bulk insert into large indexed tables takes about 24 s.

## 4. Persistence

**Yes, DO storage is the right place.** DO SQLite is synchronous, local and replicated.
Postgres expects a POSIX filesystem, so PGlite gets a virtual filesystem whose files
are stored as **8 KiB pages, one SQLite row per page**, plus file metadata
([postgres-please `sqlite-fs.js`](https://github.com/southpolesteve/postgres-please/blob/main/src/sqlite-fs.js),
Duragres `src/engine/page-fs.ts`).

| Option | Durability | Write latency | Notes |
| --- | --- | --- | --- |
| A. DO SQLite pages, flush WAL before every reply | Durable, crash tested | 39.5 ms autocommit | postgres-please, Duragres. Best default. |
| B. DO SQLite pages, eventual flush | Loses last N seconds on eviction or crash | Near in-memory | DIY. See below. |
| C. In-memory FS, snapshot on disconnect | Loses session on crash | Fast, but snapshots are slow | DB must fit in the ~64 MiB heap. Saul: one test suite wrote 31 tarballs (146 MB). |
| D. R2 base image + WAL ranges | Durable | 341 ms autocommit | Good for backups and branching, too slow as main store. |
| E. Volatile, rebuild from seed on wake | None | Fast | alc-staging-db does this for a shared staging DB. |

### Eventual consistency (option B)

You said you do not need strong durability. Two ways to cut write cost:

1. **Do not wait for storage before replying.** By default a DO holds outgoing
   network messages until earlier writes are confirmed (output gates). The KV
   `put()` API has `allowUnconfirmed: true` to skip that
   ([storage API](https://developers.cloudflare.com/durable-objects/api/sqlite-storage-api/)).
   The SQL API has no such option. So store pages with KV `put()` and
   `allowUnconfirmed`, or batch SQL writes on a timer.
2. **Batch page writes.** Keep dirty pages in memory and write them every few seconds
   or when the session goes idle. A page changed 100 times is then written once,
   which also cuts the rows-written bill.

One rule stays: **write WAL pages before the data pages they describe**. If not,
Postgres crash recovery can see a torn database. With ordered flushing, a crash only
loses the last seconds of commits. Also set `synchronous_commit = off`.

The gain is mostly latency (39.5 ms → a few ms per commit). In-process PGlite did
1,000 autocommit inserts in 39 ms in the spike, so storage confirmation is the main
cost per commit.

### Storage limits

From [DO limits](https://developers.cloudflare.com/durable-objects/platform/limits/):

- **10 GB per DO**, so 10 GB per database including WAL and catalogs.
- SQL row, string or BLOB: **8 MB** (it was 2 MB before). An 8 KiB page row is far below it.
- KV key + value: 8 MB combined.
- Unlimited number of DOs and unlimited storage per account on Workers Paid.

### Branching and backups

- Duragres: `CREATE DATABASE "x" TEMPLATE "mydb"` copies committed data into a new DO.
- pgbox: HTTP copy endpoint, a 204 MB database copies in about 8 s. It also exports
  and imports gzipped data directories.
- saul.link: R2 conditional puts as compare-and-swap give O(1) branch creation
  over immutable snapshots.

## 5. Cost per database

Prices from [DO pricing](https://developers.cloudflare.com/durable-objects/platform/pricing/),
[Workers pricing](https://developers.cloudflare.com/workers/platform/pricing/),
[Cloudflare plans](https://www.cloudflare.com/plans/).

### Fixed cost

| Item | Monthly |
| --- | --- |
| Workers Paid | $5 |
| Pro zone (needed for Spectrum Worker origin) | $20 annual billing, $25 monthly |
| Spectrum on Pro | 5 GB included, then $1/GB (see warning) |

> [!WARNING]
> Cloudflare has not published Spectrum pricing for Worker-origin apps. The Worker-origin
> guide only says to review your Spectrum subscription. The older
> [Billing for Spectrum](https://cloudflare.zendesk.com/hc/en-us/articles/360041721872-Billing-for-Spectrum)
> article lists Pro: 5 GB, then $1/GB, **maximum 10 concurrent connections**
> (Business: 10 GB, 100 connections). If that connection cap applies to Worker
> origins, a Pro zone serves at most 10 open connections across **all** databases.
> Check this in the dashboard before building.

### Per database

| State | What is billed | Cost |
| --- | --- | --- |
| Idle (no connection) | Storage only. The DO is evicted, no duration. | 10 to 40 MB per empty DB × $0.20/GB-month = **$0.002 to $0.008/month** |
| Connected | DO duration at 128 MB, wall clock, for the whole time the socket is open | 0.128 GB × 3600 s = 460.8 GB-s/hour × $12.50/M = **$0.0058/hour**, $4.15/month if always connected |
| Writes | Each 8 KiB page written = 1 row written | 50M rows/month included, then $1/M |
| Reads | Rows read | 25B/month included, then $0.001/M |
| Traffic | Spectrum bandwidth | $1/GB after the included GB (unconfirmed) |
| TLS Worker CPU | Go TLS handshake and encryption | 30M CPU-ms included, then $0.02/M |

- Empty data directory size: **40.6 MB** stock PGlite 0.6.3 (spike, 16 MB WAL
  segment). Smaller with `--wal-segsize=1` and no `template0`/`template1`. pgbox
  shows a 10.5 MB database in its list example.
- First 5 GB storage and 400,000 GB-s per month are included: about **125 to 500
  empty DBs** and **868 connected DB-hours** per month at no extra cost.
- **Open TCP sockets prevent hibernation.** A DO bills duration while a socket or
  outbound connection is open
  ([lifecycle](https://developers.cloudflare.com/durable-objects/concepts/durable-object-lifecycle/)).
  There is no TCP equivalent of WebSocket hibernation. A preview app with a
  connection pool that never closes keeps its DO billed 24/7. Use idle timeouts:
  postgres-please closes idle sessions after 60 s, pgbox after 10 min.

### Example

200 branch databases, 30 MB each, each with a client connected 2 hours a day:

| Line | Math | Monthly |
| --- | --- | --- |
| Fixed | Workers Paid + Pro | $25 |
| Storage | 6 GB − 5 GB included = 1 GB × $0.20 | $0.20 |
| Duration | 200 × 60 h × 460.8 GB-s = 5.53M GB-s − 0.4M included = 5.13M × $12.50/M | $64 |
| Writes | usually inside 50M rows | $0 |
| Total | | **about $90, or $0.45 per database** |

The same 200 databases with short connections (10 min a day) cost about **$27 total**.
**Connection time drives cost, not database count.**

## 6. Postgres limitations vs real Postgres

1. **One backend per database.** postgres-please allows one client per database.
   Duragres shares one backend between connections like PgBouncer transaction mode:
   a transaction blocks all other connections, an idle transaction is ended after 5 s
   if someone waits, and plain `SET`, temp tables, `LISTEN` and session advisory locks
   are shared by all connections. Set ORM pools to `max: 1`.
2. **Memory.** About 64 MiB start heap and about 100 MiB per query. Large sorts,
   hash joins and index builds fail with SQLSTATE 53200.
3. **No parallelism and slow bulk loads.** One WASM thread. About 24 s for 200k rows.
4. **Extensions only if prebundled.** Runtime `dlopen` compile is forbidden. PGlite
   ships contrib (`pgcrypto`, `pg_trgm`, `hstore`, `uuid-ossp`, `ltree`, `citext`, ...)
   and [pgvector](https://pglite.dev/extensions/) as a separate package. pgbox has
   pgvector. postgres-please has no PL/pgSQL; Duragres has PL/pgSQL and Snowball only.
   No PostGIS or TimescaleDB in these builds.
5. **COPY.** `COPY ... FROM STDIN` fails in Duragres (`TO STDOUT` works). Restore with
   `pg_dump --inserts`.
6. **No replication**, logical decoding, read replicas, `pg_cron` or background jobs.
7. **Auth is the gateway's job.** Roles inside one database are not a security
   boundary in Duragres, because all connections share one session.
8. **Prisma `migrate dev`** needs a shadow database. pgbox cannot create one. Duragres
   supports `CREATE DATABASE ... TEMPLATE`, so it may work there (untested).
9. **Location.** A DO stays near where it was created. Far clients pay network round trips.
10. **Clock.** `clock_timestamp()` and timeouts are unreliable inside long CPU-bound
    statements (frozen clock).
11. **Platform beta.** Inbound TCP is public beta. Limits and pricing can change.

Fine for: agent scratch databases, preview branches, CI, small apps, migration tests.
Not fine for: concurrent production traffic, large data, heavy analytics.

## 7. Existing projects

| Project | What it is | Notes |
| --- | --- | --- |
| [jaypopat/duragres](https://github.com/jaypopat/duragres) | `psql` straight into a DO. PG 19 via patched PGlite. | Create on connect, 72 h TTL unless claimed with a password, `CREATE DATABASE ... TEMPLATE` branching, Alchemy v2 provider for per-PR DBs, agent skill, Go TLS Worker. Live: `psql 'postgres://demo@duragres.jaypopat.me/mydb'`. **Closest to what we want.** |
| [southpolesteve/postgres-please](https://github.com/southpolesteve/postgres-please) | "Vending machine" for disposable Postgres. PG 18.3 in a DO. | Steve Faulkner (Cloudflare). Origin of the 64 MiB engine, page store and Go TLS Worker. 24 h leases, one client per DB. |
| [aadit2805/pgbox](https://github.com/aadit2805/pgbox) | PGlite per name in a DO, over HTTP and MCP | pgvector, scoped tokens, copy, export/import, idle expiry. Local TCP proxy script for psql. |
| [ippoan/alc-staging-db](https://github.com/ippoan/alc-staging-db) | Shared volatile staging Postgres in a DO | Private, DO-to-DO `connect()` only. Good notes on fitting 128 MB. |
| [saul.link blog](https://saul.link/blog/postgres-on-cloudflare-workers) | 8 prototypes with production numbers | Best measurements. The 2-byte memory patch. Code is private. |
| [electric-sql/pglite-cloudflare-worker-example](https://github.com/electric-sql/pglite-cloudflare-worker-example) | Official minimal example | In-Worker PGlite, no TCP. |
| [supabase-community/pg-gateway](https://github.com/supabase-community/pg-gateway) | Postgres wire server library | SNI and SCRAM. Used by database.build live share. |
| [@dotdo/postgres](https://www.npmjs.com/package/@dotdo/postgres) | PGlite fork and server for Workers/DOs | Repo link returns 404. Not checked. |

News: [AGI Hunt summary of the Duragres launch](https://agihunt.info/en/p/1a223b2944cc18e98bc5935f217) (2026-11-29).

## 8. Recommendation

1. **Try Duragres first.** It already solves TLS, auth, branching, TTL and per-PR
   provisioning. Self-host it on our own Pro zone if we want our own endpoint.
2. **Before any build, settle Spectrum billing** for a Worker-origin app on Pro: the
   per-GB price and whether the 10-connection cap applies.
3. If we build our own, add:
   - an HTTP query endpoint (Neon-serverless style), so serverless previews do not hold
     TCP sockets open and DOs can hibernate between queries
   - eventual page flush (option B) only after crash-injection tests
   - R2 export for backups and moving databases off a DO

## Not verified

- No deploy was done. All production numbers come from the linked projects.
- Spectrum pricing and connection caps for Worker origins.
- How the per-invocation CPU limit applies to one long TCP session.
- `allowUnconfirmed` behavior with SQLite-backed DO storage.
- Empty DB size after a trimmed `initdb` (estimated 10 to 30 MB).
