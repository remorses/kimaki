---
name: archdiff
repo: remorses/kimaki
description: |
  archdiff keeps a static architecture diagram of a repository in `architecture.mmd`
  (Mermaid flowchart at the repo root) and renders change diagrams: an edited copy of
  that file is diffed against it and rendered to a lossless WebP image with added parts green, changed
  parts yellow, removed parts red dashed and everything else muted. Users read what a
  diff did to the architecture (components, boundaries, state, APIs, infra, counts)
  instead of raw code. CLI: `archdiff render` and `archdiff diff`, built with goke.
  ALWAYS load this skill when the user asks for an architecture diagram, a change or
  diff diagram, "show what changed in the architecture", a visual summary of a commit,
  branch, PR or session, or mentions archdiff or architecture.mmd. Load setup.md here
  before writing a repo's first architecture.mmd.
---

# archdiff

Every repo keeps one **static** diagram, `architecture.mmd`, that the user learns once.
A change diagram is that same diagram, edited to show the architecture after a change,
then diffed against the original. The user recognizes the layout and only reads the
colored parts.

```
architecture.mmd ──cp──▶ tmp/change.mmd ──edit──▶ archdiff diff tmp/change.mmd ──▶ WebP + change list
 (static, committed)      (after the change)        green added, yellow changed, red removed
```

Read the full help first. Never truncate it with head, tail or sed:

```bash
archdiff --help
```

No `architecture.mmd` in the repo yet? Read [setup.md](setup.md) and write it first.

## Change diagram workflow

1. **Read the whole change**: `git diff`, `git show <sha>` or the branch diff. List the
   moving parts with the table in "What to show" below.
2. **Copy the base**: `cp architecture.mmd tmp/archdiff-<slug>.mmd` (any gitignored or
   temp folder). Set the frontmatter `title:` to the change (`a61adafd · fix wake race`).
3. **Edit the copy so it describes the architecture after the change.**
   - New component, state, edge or subgraph: add it. archdiff colors it green.
   - Removed one: delete it from the copy. archdiff brings it back red and dashed.
   - Changed one: edit its label (`+ isFinishing(channelId)`, `15 → 16 tables`) and it
     turns yellow. A change with no label edit needs a mark at the end of the file:
     `class lockApi,main changed`.
   - Edges need an id to be marked: `plugin e1@-->|session.warmup| lockApi`, then
     `class e1 changed`. Write the id between the source and the arrow.
   - `breaking`: an API or contract change that breaks callers (red, thick).
   - **Never rename a node id.** A rename reads as removed plus added.
4. **Zoom in where the change happens.** When the base shows the touched area as one
   node, add a sub-node for the part that moved (a closure Map, a route, a table, a
   hook) and connect it to its parent. If that part existed before the change, mark it
   `changed` explicitly, so it does not read as new code.
5. **Annotate.** Add `:::note` nodes linked with `-.-` that name new functions, classes,
   routes and fields, and say why in one sentence. Notes are never counted as changes.
6. **Render and check**: `archdiff diff tmp/archdiff-<slug>.mmd`. It prints the image
   path, then one line per change. Every line must match a real change; fix the copy
   until it does. Look at the image before sending it.
7. **Send the image** (upload it to the chat, PR or issue) with two or three lines built
   from the change list.
8. **Update the baseline** only when the change adds durable architecture: a process,
   a store, a table count, an API surface, a deployment. Edit `architecture.mmd` in the
   same change, without notes or status classes. Diff it against the last commit with
   `archdiff diff architecture.mmd --base HEAD:architecture.mmd -o tmp/change.webp`.

## What to show

Draw every **moving part** the change touches, and in the baseline every one that
matters. A moving part is something with its own lifecycle, host or contract.

| Moving part | How to draw it |
| --- | --- |
| **Hosted boundary**: process, server, Worker, Durable Object, fly app, browser tab, extension background page, CI job | a `subgraph` per host, title says where it runs and the runtime: `subgraph botProc[kimaki bot process · Node]` |
| **Abstraction boundary**: agent loop, event loop, pure core vs side-effect shell, plugin | own node; edges to its inputs, outputs and side effects, labeled with what flows: `reducer -->\|effects\| effects` |
| **State** read or written by more than one component | amber cylinder `[( )]` if persisted, teal hexagon `{{ }}` if in memory. Label the kind (SQLite, KV, Durable Object storage, zustand store, closure Map, chrome.storage), persisted or in memory, and its key fields |
| **API surface**: HTTP routes, CLI commands, slash commands, RPC, events, plugin hooks | pink node with the count: `32 routes`. In a change, add new routes or fields as sub-nodes; `breaking` for breaking changes |
| **Infrastructure**: new worker, deployment, queue, cron, bucket, secret store | node in the subgraph of its host or provider |
| **Big conditional** that changes behavior across the system: legacy path vs new path, mode switch, feature flag | decision node `{ }` with the branches in the label. A new big if/else in a change gets one |
| **Third-party service** | purple node outside our subgraphs |
| **Numbers**: tables, models, commands, routes, endpoints | count in the label, plus a `%% stat <name>: <command>` comment that recomputes it. In a change: `15 → 16 tables` and the new table as a child node |

### State: name it with these terms

State used by several components is where bugs and hacks hide, so make its shape
visible. One label per store: kind, persistence, fields.

```
store{{store.ts · zustand · in-memory<br/>roots, sessionThreads, threads, verbosity}}:::teal
tabColors{{per-tab color · chrome.storage.session · persisted<br/>tabId to color}}:::amber
```

- **Single store / atom**: one centralized store all components read. Good.
- **Event log**: append-only events, state derived by a pure fold (`reducer`). Good.
- **Derived**: computed from other state, not stored. Draw as an edge label, not a store.
- **Encapsulated**: a Map or timer inside one closure. Show it only when a change adds
  it or other components reach it through a method (`isFinishing(channelId)`).
- **Mirrored or duplicated state**: the same fact kept in two places, or flags that
  cache what events already say. Flag it with a note (`mirrors thread_sessions, derive
  instead?`) so the user sees the smell.

When a change adds fields to a shared store, list the new fields in its label with `+`.

## Colors and shapes

Built-in classes, used as `node:::blue`. In a change diagram they are all muted; only
the status classes are colored.

| Class or shape | Meaning |
| --- | --- |
| `green` + `([ ])` | people and clients: users, browsers, agent shells |
| `blue` | our code: processes, modules |
| `purple` | third-party services |
| `amber` + `[( )]` | persisted state |
| `teal` + `{{ }}` | in-memory state |
| `pink` | API surfaces |
| `red` | legacy paths kept for compatibility |
| `note` | annotations, dashed |
| `added` `changed` `removed` `breaking` | status classes for change diagrams |

`{{ }}` is only for state. A list of jobs or a config file is not in-memory state.

### Icons: one per node

Same-shaped boxes are hard to remember. Give **every node an icon** that says what it
is at a glance. Put it at the start of the label:

```
ingress["fa:fa-inbox ingress.ts<br/>Discord input to Route"]:::blue
discord["fa:fa-discord Discord API"]:::purple
sqlite[("fa:fa-database kimaki.db · SQLite<br/>15 tables")]:::amber
```

- `fa:fa-<name>` looks up `<name>` in [lucide](https://lucide.dev/icons) (concepts:
  `inbox`, `database`, `brain`, `alarm-clock`, `plug`, `bot`, `terminal`) and then in
  [simple-icons](https://simpleicons.org) (brands, lowercase slug: `discord`,
  `cloudflare`, `flydotio`, `slack`, `stripe`, `apple`). Use the brand logo for every
  third-party service and host.
- An icon-only node, label below: `id@{ icon: "lucide:database", label: "SQLite" }`
  (or `si:discord`). Use it for actors and big external systems.
- Unknown names fail the render with a message; pick another name.
- Pick distinct icons: two nodes with the same icon defeat the purpose.
- More shapes, all from Mermaid: `id@{ shape: docs, label: "..." }` for files and
  documents, `shape: cloud` for a hosted service, `shape: hourglass` for timers. Keep
  the meanings of the table above.

## Layout: fixed width, grow down

The image must be readable when it fits a laptop screen and the reader scrolls down.
`render` and `diff` warn when the diagram is wider than `--max-width` (1800 px). pele
cannot narrow a wide graph by itself, so shape the source:

- `flowchart TB`. Group by layer in top-level subgraphs, then stack them in reading
  order with invisible links: `machine ~~~ hosted`, `hosted ~~~ external`.
- Split a wide subgraph into stacked inner subgraphs, for example an input path above
  an output path: `inPath ~~~ outPath`.
- At most 4 nodes side by side. Nodes with no incoming edge all go to the top row of
  their subgraph; push one down with an invisible link from a node above: `ingress ~~~ scheduler`.
- Long edges back up the page are routed around the whole diagram and make it wide.
  Remove edges that only restate a label (`twin` stands in for Discord: write it in
  the twin's label) or move the two nodes closer.
- Shorten labels to 2 lines of about 35 characters.

## Rules and gotchas

- Mermaid `flowchart` only. archdiff renders with pele (https://pele.run), not mermaid.js.
- Never write `style`, `linkStyle` or your own `classDef` in `architecture.mmd`. The
  change diagram replaces all styles.
- A color change is not a change: diff mode ignores the category classes.
- Line breaks with `<br/>`. Quote labels with parentheses, colons or `#`:
  `n["new: POST /api/send (v2)"]`.
- Edges have no ids in the base, so they match by their two endpoints, then by label.
  Editing an edge label makes the edge `changed`.
- `--base` accepts `<rev>:<path>`, read with `git show`.
- Output is lossless WebP (about 4x smaller than PNG, text stays sharp) at 2x scale.
  `-o x.png` writes a PNG for tools without WebP. `-o x.svg` writes an SVG.
- **Big diagrams: share a web page, not an image.** `-o x.html` writes one self-contained
  page (inline SVG, Geist embedded, pele zoom: scroll to zoom, drag to pan). Chat apps
  shrink a 10000 px image until it is unreadable. Host the page and send the URL.
- Over about 60 nodes, split by layer: an overview `architecture.mmd` plus
  `architecture/<layer>.mmd`. Diff only the layers the change touches.
