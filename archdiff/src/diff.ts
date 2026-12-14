// Structural diff of two architecture flowcharts. The base is the committed
// architecture.mmd; next is an edited copy that describes the architecture after
// a change. Everything new in next is `added`; a label, shape or parent change is
// `changed`; anything deleted from the copy comes back from the base as `removed`.
// Explicit `class x added|changed|removed|breaking` lines always win, and nodes
// with the `note` class (annotations) are never diffed. Sources in, new model out.

import * as errore from 'errore'
import { parse, type FlowchartModel } from 'pele'

type FlowNode = FlowchartModel['nodes'] extends Map<string, infer T> ? T : never
type FlowEdge = FlowchartModel['edges'][number]

// Order is precedence when an element has more than one status class.
export const STATUSES = ['breaking', 'removed', 'changed', 'added'] as const
export type Status = (typeof STATUSES)[number]
export const NOTE_CLASS = 'note'
export const CONTEXT_CLASS = 'context'

export type Change = {
  status: Status
  kind: 'node' | 'edge' | 'subgraph'
  id: string
  label: string
  explicit: boolean
}

export class DiagramError extends errore.createTaggedError({
  name: 'DiagramError',
  message: '$reason',
}) {}

export function errorMessage(error: Error): string {
  return error.message
}

// Parses a flowchart for diffing. Other diagram types have no stable node ids to diff.
export function parseFlowchart(source: string): DiagramError | FlowchartModel {
  const model = errore.try(() => parse(source), (error) => new DiagramError({ reason: errorMessage(error) }))
  if (model instanceof Error) return model
  if (model.type !== 'flowchart') return new DiagramError({ reason: `Expected a flowchart, got a ${model.type} diagram. Architecture files must start with \`flowchart TB\` or \`flowchart LR\`.` })
  return model
}

export function explicitStatus(classes: readonly string[]): Status | undefined {
  return STATUSES.find((status) => classes.includes(status))
}

// Maps every node and subgraph id to the id of the subgraph that directly contains it.
function parents(model: FlowchartModel): Map<string, string> {
  return new Map(model.subgraphs.flatMap((subgraph) => subgraph.nodes.map((id) => [id, subgraph.id] as const)))
}

function nodeLabel(node: FlowNode): string {
  return plainText(node.text ?? node.id)
}

function edgeLabel(edge: FlowEdge): string {
  return `${edge.start} -> ${edge.end}${edge.text ? ` (${plainText(edge.text)})` : ''}`
}

function plainText(text: string): string {
  return text.replace(/fa:fa-[\w-]+\s*/g, '').replace(/<br\s*\/?>|\n/gi, ' / ').replace(/\s+/g, ' ').trim()
}

function edgeKey(edge: FlowEdge): string {
  return `${edge.start}\u0000${edge.end}`
}

// The result is the model of `next`, marked in place: pele only renders the exact
// object parse() returned (it keys its parse state by object identity).
// TODO: parse once and clone if pele render() ever accepts copied models.
export function diffArchitecture({ base: baseSource, next: nextSource }: { base: string; next: string }): DiagramError | { model: FlowchartModel; changes: Change[] } {
  const base = parseFlowchart(baseSource)
  if (base instanceof Error) return new DiagramError({ reason: `Base: ${base.message}`, cause: base })
  const next = parseFlowchart(nextSource)
  if (next instanceof Error) return next
  const model = next
  const changes: Change[] = []
  const baseParents = parents(base)
  const nextParents = parents(next)
  const baseSubgraphs = new Map(base.subgraphs.map((subgraph) => [subgraph.id, subgraph]))
  const isBaseNote = (id: string) => base.nodes.get(id)?.classes.includes(NOTE_CLASS) ?? false
  const isNote = (id: string) => model.nodes.get(id)?.classes.includes(NOTE_CLASS) ?? false

  for (const subgraph of model.subgraphs) {
    const before = baseSubgraphs.get(subgraph.id)
    const explicit = explicitStatus(subgraph.classes)
    const status = explicit ?? (!before ? 'added' : before.title !== subgraph.title || baseParents.get(subgraph.id) !== nextParents.get(subgraph.id) ? 'changed' : undefined)
    subgraph.classes = status ? [status] : []
    if (status) changes.push({ status, kind: 'subgraph', id: subgraph.id, label: plainText(subgraph.title), explicit: Boolean(explicit) })
  }

  const subgraphIds = new Set(model.subgraphs.map((subgraph) => subgraph.id))
  for (const node of model.nodes.values()) {
    node.styles = []
    // pele adds a placeholder node for a subgraph that an edge points to: the subgraph carries the status.
    if (subgraphIds.has(node.id)) {
      node.classes = []
      continue
    }
    if (node.classes.includes(NOTE_CLASS)) {
      node.classes = [NOTE_CLASS]
      continue
    }
    const before = base.nodes.get(node.id)
    const explicit = explicitStatus(node.classes)
    const moved = baseParents.get(node.id) !== nextParents.get(node.id)
    const status = explicit ?? (!before ? 'added' : nodeLabel(before) !== nodeLabel(node) || before.type !== node.type || moved ? 'changed' : undefined)
    node.classes = [status ?? CONTEXT_CLASS]
    if (status) changes.push({ status, kind: 'node', id: node.id, label: nodeLabel(node), explicit: Boolean(explicit) })
  }

  // Deleted subgraphs and nodes come back from the base. Base order lists inner
  // subgraphs before outer ones, and they all go before the kept subgraphs, so
  // every container still follows its children like pele expects.
  const removedSubgraphs: FlowchartModel['subgraphs'] = base.subgraphs
    .filter((subgraph) => !model.subgraphs.some((kept) => kept.id === subgraph.id))
    .map((subgraph) => ({ ...structuredClone(subgraph), classes: ['removed'], nodes: [] }))
  const removedNodes: FlowNode[] = [...base.nodes.values()]
    .filter((node) => !model.nodes.has(node.id) && !baseSubgraphs.has(node.id) && !node.classes.includes(NOTE_CLASS))
    .map((node) => ({ ...structuredClone(node), classes: ['removed'], styles: [] }))
  model.subgraphs = [...removedSubgraphs, ...model.subgraphs]
  for (const item of [...removedSubgraphs, ...removedNodes]) {
    const parent = model.subgraphs.find((subgraph) => subgraph.id === baseParents.get(item.id))
    parent?.nodes.push(item.id)
  }
  for (const subgraph of removedSubgraphs) changes.push({ status: 'removed', kind: 'subgraph', id: subgraph.id, label: plainText(subgraph.title), explicit: false })
  for (const node of removedNodes) {
    model.nodes.set(node.id, node)
    changes.push({ status: 'removed', kind: 'node', id: node.id, label: nodeLabel(node), explicit: false })
  }

  // Edges have no stable ids. Identical edges (endpoints, label, arrow) match first, so
  // a new parallel edge cannot steal the match of an old one; the rest pair by endpoints.
  const unmatched = new Map<string, FlowEdge[]>()
  for (const edge of base.edges) {
    if (isBaseNote(edge.start) || isBaseNote(edge.end)) continue
    unmatched.set(edgeKey(edge), [...(unmatched.get(edgeKey(edge)) ?? []), edge])
  }
  const sameEdge = (a: FlowEdge, b: FlowEdge) => a.text === b.text && a.type === b.type && a.stroke === b.stroke
  const edges = model.edges.filter((edge) => {
    edge.style = undefined
    if (!isNote(edge.start) && !isNote(edge.end)) return true
    edge.classes = [NOTE_CLASS]
    return false
  })
  const matches = new Map<FlowEdge, FlowEdge>()
  for (const edge of edges) {
    const candidates = unmatched.get(edgeKey(edge)) ?? []
    const index = candidates.findIndex((candidate) => sameEdge(candidate, edge))
    if (index >= 0) matches.set(edge, candidates.splice(index, 1)[0]!)
  }
  for (const edge of edges) {
    const [before] = matches.has(edge) ? [] : (unmatched.get(edgeKey(edge)) ?? []).splice(0, 1)
    if (before) matches.set(edge, before)
  }
  for (const edge of edges) {
    const before = matches.get(edge)
    const explicit = explicitStatus(edge.classes)
    const status = explicit ?? (!before ? 'added' : !sameEdge(before, edge) ? 'changed' : undefined)
    edge.classes = [status ?? CONTEXT_CLASS]
    if (status) changes.push({ status, kind: 'edge', id: edge.id ?? edgeKey(edge), label: edgeLabel(edge), explicit: Boolean(explicit) })
  }
  const exists = (id: string) => model.nodes.has(id) || model.subgraphs.some((subgraph) => subgraph.id === id)
  const removedEdges = [...unmatched.values()].flat().filter((edge) => exists(edge.start) && exists(edge.end))
  for (const [index, edge] of removedEdges.entries()) {
    const id = `removed-edge-${index}`
    model.edges.push({ ...structuredClone(edge), id, isUserDefinedId: false, classes: ['removed'], style: undefined })
    changes.push({ status: 'removed', kind: 'edge', id, label: edgeLabel(edge), explicit: false })
  }

  return { model, changes }
}

// Nodes, edges and subgraphs per status of a diffed model, for the legend.
export function statusCounts(model: FlowchartModel): { readonly [status in Status]: number } {
  const classes = [...model.nodes.values(), ...model.edges, ...model.subgraphs].map((item) => item.classes)
  const count = (status: Status) => classes.filter((list) => explicitStatus(list) === status).length
  return { added: count('added'), changed: count('changed'), removed: count('removed'), breaking: count('breaking') }
}
