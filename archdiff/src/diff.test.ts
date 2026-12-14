import { expect, test } from 'vitest'
import { diffArchitecture, statusCounts } from './diff.ts'
import { renderDiagram } from './render.ts'

function diff({ base, next }: { base: string; next: string }) {
  const result = diffArchitecture({ base, next })
  if (result instanceof Error) throw result
  return result
}

const BASE = `flowchart LR
  user[User]:::green
  subgraph bot[Bot process]
    ingress[Ingress]:::blue
    reducer[Reducer]:::blue
    subgraph legacy[Legacy]
      v1[V1 importer]:::blue
    end
  end
  db[(SQLite<br/>14 tables)]:::amber
  user --> ingress
  ingress -->|events| reducer
  reducer --> db
  v1 --> db
  ingress -.- tip[old note]:::note
`

test('diffs nodes, edges and subgraphs against the base', () => {
  const next = `flowchart LR
  user[User]:::green
  subgraph bot[Bot process]
    ingress[Ingress]:::blue
    reducer[Reducer]:::blue
    queue[Queue]:::teal
  end
  subgraph web[Website]
    api[HTTP API]:::blue
  end
  db[(SQLite<br/>15 tables)]:::amber
  user --> ingress
  ingress -->|events + acks| reducer
  ingress --> queue
  reducer --> db
  api --> db
  api -.- why["new: POST /api/send"]:::note
  class user breaking
`
  const { model, changes } = diff({ base: BASE, next })
  expect(changes.map((change) => `${change.status} ${change.kind} ${change.id}: ${change.label}${change.explicit ? ' (marked)' : ''}`)).toMatchInlineSnapshot(`
    [
      "added subgraph web: Website",
      "breaking node user: User (marked)",
      "added node queue: Queue",
      "added node api: HTTP API",
      "changed node db: SQLite / 15 tables",
      "removed subgraph legacy: Legacy",
      "removed node v1: V1 importer",
      "changed edge L_ingress_reducer_0: ingress -> reducer (events + acks)",
      "added edge L_ingress_queue_0: ingress -> queue",
      "added edge L_api_db_0: api -> db",
      "removed edge removed-edge-0: v1 -> db",
    ]
  `)
  // Removed elements come back inside their old containers; notes and context stay unmarked.
  expect(model.subgraphs.map((subgraph) => `${subgraph.id} [${subgraph.classes}]: ${subgraph.nodes.join(' ')}`)).toMatchInlineSnapshot(`
    [
      "legacy [removed]: v1",
      "bot []: ingress reducer queue legacy",
      "web [added]: api",
    ]
  `)
  expect([...model.nodes.values()].map((node) => `${node.id}: ${node.classes}`)).toMatchInlineSnapshot(`
    [
      "user: breaking",
      "ingress: context",
      "reducer: context",
      "queue: added",
      "api: added",
      "db: changed",
      "why: note",
      "v1: removed",
    ]
  `)
  expect(statusCounts(model)).toMatchInlineSnapshot(`
    {
      "added": 5,
      "breaking": 1,
      "changed": 2,
      "removed": 3,
    }
  `)
})

test('a moved node is changed and an unchanged copy has no changes', () => {
  expect(diff({ base: BASE, next: BASE }).changes).toEqual([])
  const moved = BASE.replace('    ingress[Ingress]:::blue\n', '').replace('  db[(', '  ingress[Ingress]:::blue\n  db[(')
  expect(diff({ base: BASE, next: moved }).changes.map((change) => `${change.status} ${change.id}`)).toMatchInlineSnapshot(`
    [
      "changed ingress",
    ]
  `)
})

test('parallel edges, arrow changes and edges to subgraphs', () => {
  const lines = (base: string, next: string) => diff({ base, next }).changes.map((change) => `${change.status} ${change.kind} ${change.label}`)
  const parallel = 'flowchart LR\n  a -->|read| b\n  a -->|write| b'
  expect(lines(parallel, parallel.replace('flowchart LR', 'flowchart LR\n  a -->|new| b'))).toMatchInlineSnapshot(`
    [
      "added edge a -> b (new)",
    ]
  `)
  expect(lines('flowchart LR\n  a --> b', 'flowchart LR\n  a <--> b')).toMatchInlineSnapshot(`
    [
      "changed edge a -> b",
    ]
  `)
  const grouped = 'flowchart LR\n  subgraph outer[Outer]\n    a\n  end\n  b'
  expect(lines(grouped, `${grouped}\n  outer --> b`)).toMatchInlineSnapshot(`
    [
      "added edge outer -> b",
    ]
  `)
  const { model, changes } = diff({ base: `${grouped}\n  outer --> b`, next: `${grouped}\n  outer --> b\n  class outer breaking` })
  expect(changes.map((change) => `${change.status} ${change.kind} ${change.id}`)).toMatchInlineSnapshot(`
    [
      "breaking subgraph outer",
    ]
  `)
  expect(statusCounts(model).breaking).toBe(1)
})

test('renders a change diagram to webp, png and svg', async () => {
  const { model } = diff({ base: BASE, next: BASE.replace('14 tables', '15 tables') })
  const webp = await renderDiagram(model)
  if (webp instanceof Error) throw webp
  expect(webp.data.subarray(8, 12).toString()).toBe('WEBP')
  const png = await renderDiagram(model, { format: 'png' })
  if (png instanceof Error) throw png
  expect(png.data.subarray(1, 4).toString()).toBe('PNG')
  const svg = await renderDiagram(model, { format: 'svg' })
  if (svg instanceof Error) throw svg
  expect(svg.data.toString()).not.toContain('var(')
})

test('resolves lucide and simple-icons names, and rejects unknown icons', async () => {
  const icons = 'flowchart TB\n  db@{ icon: "lucide:database", label: "SQLite" }\n  chat["fa:fa-discord Discord"]'
  const rendered = await renderDiagram(icons, { format: 'svg' })
  if (rendered instanceof Error) throw rendered
  expect(rendered.data.toString().match(/data-icon="[^"]+"/g)).toMatchInlineSnapshot(`
    [
      "data-icon="lucide:database"",
      "data-icon="fa:fa-discord"",
    ]
  `)
  const unknown = await renderDiagram('flowchart TB\n  x@{ icon: "lucide:not-an-icon", label: "X" }', { format: 'svg' })
  expect(unknown instanceof Error ? unknown.message : 'rendered').toMatchInlineSnapshot(`"Unknown icon "lucide:not-an-icon". Use lucide:<name> (https://lucide.dev/icons) or si:<name> (https://simpleicons.org, lowercase slug)."`)
})
