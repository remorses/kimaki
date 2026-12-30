// Model text -> typed Discord segments (spec section 8). Pure.
//
//   text ──splitCallouts (line level, fence aware)──▶ markdown | callout pieces
//        ──fromMarkdown(gfm)──▶ mdast
//        ├─ [//]: # (comment)    ──▶ dropped
//        ├─ table                ──▶ table segment (Components V2 later)
//        ├─ thematicBreak        ──▶ separator
//        ├─ heading depth > 3    ──▶ clamped to ###
//        ├─ list with code items ──▶ code lifted after its item
//        ├─ blockquote           ──▶ blank ">" lines removed
//        └─ other nodes          ──▶ original source slices, packed into ≤ limit
//
// Text is sliced from the original source by node offsets, never
// re-serialized, so the model's markdown reaches Discord unchanged. Only
// oversized nodes are split: code by lines (each piece a valid fence), lists
// by items, paragraphs by lines, sentences, then words.

import type { Code, List, ListItem, Nodes, Root, RootContent, Table } from 'mdast'
import { fromMarkdown } from 'mdast-util-from-markdown'
import { gfmFromMarkdown } from 'mdast-util-gfm'
import { gfm } from 'micromark-extension-gfm'

export const DISCORD_TEXT_LIMIT = 2000

export type TextSegment = { kind: 'text'; markdown: string }
export type TableSegment = { kind: 'table'; header: string[]; rows: string[][] }
export type Block = TextSegment | TableSegment | { kind: 'separator' }
export type CalloutSegment = { kind: 'callout'; accent: number; segments: Block[] }
export type Segment = Block | CalloutSegment

type Piece = { kind: 'markdown'; text: string } | { kind: 'callout'; accent: number; text: string }

const FENCE_OPEN_RE = /^ {0,3}(`{3,}|~{3,})/
const FENCE_CLOSE_RE = /^ {0,3}(`{3,}|~{3,})\s*$/

// CommonMark: a fence closes only with the same character, at least as many
// markers, and nothing else on the line.
function closesFence(line: string, open: string): boolean {
  const close = line.match(FENCE_CLOSE_RE)?.[1]
  return Boolean(close && close[0] === open[0] && close.length >= open.length)
}
const CALLOUT_OPEN_RE = /^\s*<callout(\s+[^>]*)?>/i
const CALLOUT_CLOSE_RE = /<\/callout>\s*$/i

export function parseAccent(attributes: string): number | null {
  const match = attributes.match(/accent\s*=\s*"([^"]*)"|accent\s*=\s*'([^']*)'/i)
  const value = (match?.[1] ?? match?.[2] ?? '').trim()
  if (/^#[0-9a-f]{6}$/i.test(value)) return Number.parseInt(value.slice(1), 16)
  if (/^#[0-9a-f]{3}$/i.test(value)) {
    const [r, g, b] = value.slice(1).split('')
    return Number.parseInt(`${r}${r}${g}${g}${b}${b}`, 16)
  }
  if (/^\d+$/.test(value) && Number(value) <= 0xffffff) return Number(value)
  return null
}

// GitHub alerts: a quote that starts with `> [!WARNING]` is a callout with that type's accent.
// OpenCode clients show it as a plain quote, so models use it instead of <callout> tags.
const ALERT_ACCENTS = new Map([
  ['note', 0x3b82f6],
  ['tip', 0x22c55e],
  ['important', 0x8b5cf6],
  ['warning', 0xf59e0b],
  ['caution', 0xef4444],
])
const ALERT_OPEN_RE = /^ {0,3}>[ \t]?\[!(note|tip|important|warning|caution)\][ \t]*(.*)$/i
const QUOTE_LINE_RE = /^ {0,3}>[ \t]?/

// Finds <callout accent="..."> ... </callout> blocks and GitHub alerts outside code fences.
// Malformed callouts (no closing tag, bad accent) and empty alerts stay plain text.
// An alert ends at the first line without `>`; lazy continuation lines are not part of it.
export function splitCallouts(text: string): Piece[] {
  const lines = text.split('\n')
  const pieces: Piece[] = []
  const pending: string[] = []
  const fence: { marker: string | null } = { marker: null }
  const flush = () => {
    if (pending.length === 0) return
    pieces.push({ kind: 'markdown', text: pending.join('\n') })
    pending.length = 0
  }
  for (let index = 0; index < lines.length; index++) {
    const line = lines[index] ?? ''
    if (fence.marker) {
      if (closesFence(line, fence.marker)) fence.marker = null
      pending.push(line)
      continue
    }
    const opening = line.match(FENCE_OPEN_RE)?.[1]
    if (opening) {
      fence.marker = opening
      pending.push(line)
      continue
    }
    // Only the first line of a quote can be an alert marker.
    const alert = QUOTE_LINE_RE.test(lines[index - 1] ?? '') ? null : line.match(ALERT_OPEN_RE)
    if (alert) {
      const body = [alert[2] ?? '']
      for (let next = index + 1; next < lines.length && QUOTE_LINE_RE.test(lines[next] ?? ''); next++) {
        body.push((lines[next] ?? '').replace(QUOTE_LINE_RE, ''))
      }
      const alertText = body.join('\n').trim()
      if (alertText) {
        flush()
        pieces.push({ kind: 'callout', accent: ALERT_ACCENTS.get((alert[1] ?? '').toLowerCase()) ?? 0, text: alertText })
        index += body.length - 1
        continue
      }
    }
    const open = line.match(CALLOUT_OPEN_RE)
    const accent = open ? parseAccent(open[1] ?? '') : null
    if (!open || accent === null) {
      pending.push(line)
      continue
    }
    const afterOpen = line.slice(open[0].length)
    if (CALLOUT_CLOSE_RE.test(afterOpen)) {
      flush()
      pieces.push({ kind: 'callout', accent, text: afterOpen.replace(CALLOUT_CLOSE_RE, '').trim() })
      continue
    }
    const closeIndex = findCalloutClose(lines, index + 1)
    if (closeIndex === -1) {
      pending.push(line)
      continue
    }
    flush()
    const body = [afterOpen, ...lines.slice(index + 1, closeIndex), (lines[closeIndex] ?? '').replace(CALLOUT_CLOSE_RE, '')]
    pieces.push({ kind: 'callout', accent, text: body.join('\n').trim() })
    index = closeIndex
  }
  flush()
  return pieces
}

function findCalloutClose(lines: string[], from: number): number {
  const fence: { marker: string | null } = { marker: null }
  for (let index = from; index < lines.length; index++) {
    const line = lines[index] ?? ''
    if (fence.marker) {
      if (closesFence(line, fence.marker)) fence.marker = null
      continue
    }
    const opening = line.match(FENCE_OPEN_RE)?.[1]
    if (opening) {
      fence.marker = opening
      continue
    }
    if (CALLOUT_OPEN_RE.test(line)) return -1
    if (CALLOUT_CLOSE_RE.test(line)) return index
  }
  return -1
}

function parse(text: string): Root {
  return fromMarkdown(text, { extensions: [gfm()], mdastExtensions: [gfmFromMarkdown()] })
}

type FileLink = { start: number; end: number; label: string; url: string }

// Use source offsets, not node text, to retain formatting inside labels.
export function* fileLinks(source: string): Generator<FileLink> {
  const root = parse(source)
  const definitions = new Map<string, string>()
  for (const node of root.children) {
    if (node.type === 'definition' && /^file:/i.test(node.url)) definitions.set(node.identifier, node.url)
  }
  function* visit(node: Nodes): Generator<FileLink> {
    const start = node.position?.start.offset
    const end = node.position?.end.offset
    if (start === undefined || end === undefined) return
    if (node.type === 'definition' && definitions.has(node.identifier)) {
      yield { start, end, label: '', url: '' }
      return
    }
    if (node.type === 'link' || node.type === 'image' || node.type === 'linkReference' || node.type === 'imageReference') {
      const url = node.type === 'link' || node.type === 'image' ? node.url : definitions.get(node.identifier)
      if (!url || !/^file:/i.test(url)) return
      const raw = source.slice(start, end)
      const label = raw.startsWith('<') ? '' : raw.slice(raw.indexOf('[') + 1).split(/\]\(|\]\[|\]$/, 1)[0] ?? ''
      yield { start, end, label, url }
      return
    }
    if (node.type === 'text') {
      // CommonMark leaves bare URLs and unfinished destinations in text nodes.
      const pattern = /\[([^\[\]\n]*)\]\(\s*<?(file:\/[^\n)]*)\)?|\b(file:\/[^\s<>`]*[^\s<>`.,;:!?)])/gi
      for (const match of source.slice(start, end).matchAll(pattern)) {
        const at = start + match.index
        yield { start: at, end: at + match[0].length, label: match[1] ?? '', url: match[2] ?? match[3] ?? '' }
      }
      return
    }
    if ('children' in node) {
      for (const child of node.children) yield* visit(child)
    }
  }
  yield* visit(root)
}

function slice(source: string, node: { position?: { start: { offset?: number }; end: { offset?: number } } }) {
  return source.slice(node.position?.start.offset ?? 0, node.position?.end.offset ?? 0)
}

function fenceFor(source: string, code: Code): string {
  const firstLine = slice(source, code).split('\n')[0] ?? ''
  const marker = firstLine.trimStart().match(/^(`{3,}|~{3,})/)?.[1]
  if (marker) return marker
  const longestRun = Math.max(0, ...(code.value.match(/`+/g) ?? []).map((run) => run.length))
  return '`'.repeat(Math.max(3, longestRun + 1))
}

function codeBlock({ fence, lang, value }: { fence: string; lang: string; value: string }): string {
  return `${fence}${lang}\n${value}\n${fence}`
}

// Every piece is a complete fence. Lines longer than the budget are cut.
function codeBlocks({ fence, lang, value, limit }: { fence: string; lang: string; value: string; limit: number }) {
  const budget = Math.max(1, limit - codeBlock({ fence, lang, value: '' }).length)
  const lines = value.split('\n').flatMap((line) => {
    if (line.length <= budget) return [line]
    return Array.from({ length: Math.ceil(line.length / budget) }, (_, index) =>
      line.slice(index * budget, (index + 1) * budget),
    )
  })
  return pack(lines, budget, '\n').map((chunk) => codeBlock({ fence, lang, value: chunk }))
}

function codePieces(source: string, code: Code, limit: number): string[] {
  const text = slice(source, code)
  const fence = fenceFor(source, code)
  const lastLine = text.split('\n').pop() ?? ''
  // Unclosed fences (cut-off model output) get their closing fence back.
  const closed = text.split('\n').length > 1 && closesFence(lastLine, fence)
  if (closed && text.length <= limit) return [text]
  return codeBlocks({ fence, lang: code.lang ?? '', value: code.value, limit })
}

// Lines first, then sentences, then words, then a hard cut.
function splitText(text: string, limit: number): string[] {
  if (text.length <= limit) return [text]
  // Every unit keeps its trailing whitespace, so packing joins them as they were.
  const units = text.split(/(?<=\n)/).flatMap((line) => (line.length <= limit ? [line] : line.split(/(?<=[.!?]\s+)(?=\S)/)))
  const byWords = units.flatMap((unit) => (unit.length <= limit ? [unit] : unit.split(/(?<=\s)(?=\S)/)))
  const parts = byWords.flatMap((unit) => {
    if (unit.length <= limit) return [unit]
    return Array.from({ length: Math.ceil(unit.length / limit) }, (_, index) => unit.slice(index * limit, (index + 1) * limit))
  })
  return pack(parts, limit, '')
}

function pack(parts: string[], limit: number, separator: string): string[] {
  const out: string[] = []
  for (const part of parts) {
    const last = out[out.length - 1]
    if (last !== undefined && last.length + separator.length + part.length <= limit) {
      out[out.length - 1] = `${last}${separator}${part}`
      continue
    }
    out.push(part)
  }
  return out
}

function listItemMarker(list: List, index: number): string {
  return list.ordered ? `${(list.start ?? 1) + index}. ` : '- '
}

function hasCodeInItems(list: List): boolean {
  return list.children.some((item) => item.children.some((child) => child.type === 'code'))
}

// Discord cannot render fenced code inside list items: lift it after its item.
function unnestList(source: string, list: List, limit: number): string[] {
  return list.children.flatMap((item: ListItem, index) => {
    const text = item.children
      .filter((child) => child.type !== 'code')
      .map((child) => slice(source, child))
      .join('\n')
    const codes = item.children
      .filter((child): child is Code => child.type === 'code')
      .flatMap((code) => codeBlocks({ fence: fenceFor(source, code), lang: code.lang ?? '', value: code.value, limit }))
    return [...(text ? [`${listItemMarker(list, index)}${text}`] : []), ...codes]
  })
}

// Discord shows a blank ">" line (even "> ") as a literal ">" that breaks the
// quote, so paragraphs of one quote are joined with single line breaks.
export const BLANK_QUOTE_LINE = /^\s*>[>\s]*$/

function dropBlankQuoteLines(text: string): string {
  return text
    .split('\n')
    .filter((line) => !BLANK_QUOTE_LINE.test(line))
    .join('\n')
}

function nodePieces(source: string, node: RootContent, limit: number): string[] {
  if (node.type === 'heading' && node.depth > 3) {
    return splitText(slice(source, node).replace(/^\s*#{4,6}/, '###'), limit)
  }
  if (node.type === 'list' && hasCodeInItems(node)) {
    return unnestList(source, node, limit).flatMap((piece) => (piece.length <= limit ? [piece] : splitText(piece, limit)))
  }
  if (node.type === 'code') return codePieces(source, node, limit)
  const text = node.type === 'blockquote' ? dropBlankQuoteLines(slice(source, node)) : slice(source, node)
  if (text.length <= limit) return [text]
  if (node.type === 'list') {
    const items = node.children.map((item) => slice(source, item))
    return pack(
      items.flatMap((item) => (item.length <= limit ? [item] : splitText(item, limit))),
      limit,
      '\n',
    )
  }
  return splitText(text, limit)
}

function tableSegment(source: string, table: Table): TableSegment {
  const [head, ...body] = table.children
  // GFM: "\|" inside a cell (even in inline code) is a literal pipe.
  const cells = (row: typeof head) =>
    (row?.children ?? []).map((cell) =>
      slice(source, cell)
        .replace(/^\|?\s*|\s*\|?$/g, '')
        .replaceAll('\\|', '|')
        .trim(),
    )
  return { kind: 'table', header: cells(head), rows: body.map((row) => cells(row)) }
}

function markdownSegments(text: string, limit: number): Block[] {
  const root = parse(text)
  const segments: Block[] = []
  const chunk: { text: string } = { text: '' }
  const flush = () => {
    if (chunk.text.trim()) segments.push({ kind: 'text', markdown: chunk.text })
    chunk.text = ''
  }
  const previous: { end: number | null } = { end: null }
  for (const node of root.children) {
    // `[//]: # (text)` is a markdown comment: OpenCode clients hide it, Discord would show it.
    if (node.type === 'definition' && node.label === '//') continue
    const start = node.position?.start.offset ?? 0
    // Keep the original blank lines between nodes, e.g. "Steps:\n- a" stays tight.
    const between = previous.end === null ? '' : text.slice(previous.end, start)
    const gap = between.includes('\n') && !between.trim() ? between : '\n\n'
    previous.end = node.position?.end.offset ?? start
    if (node.type === 'table' || node.type === 'thematicBreak') {
      flush()
      segments.push(node.type === 'table' ? tableSegment(text, node) : { kind: 'separator' })
      continue
    }
    nodePieces(text, node, limit).forEach((piece, index) => {
      const separator = index === 0 ? gap : '\n'
      const joined = chunk.text ? `${chunk.text}${separator}${piece}` : piece
      if (joined.length <= limit) {
        chunk.text = joined
        return
      }
      flush()
      chunk.text = piece
    })
  }
  flush()
  return segments
}

export function renderMarkdown(text: string, options: { limit?: number } = {}): Segment[] {
  return renderPieces(splitCallouts(text), options)
}

export function renderPieces(pieces: Piece[], { limit = DISCORD_TEXT_LIMIT }: { limit?: number }): Segment[] {
  return pieces.flatMap((piece): Segment[] => {
    if (piece.kind === 'callout') {
      return [{ kind: 'callout', accent: piece.accent, segments: markdownSegments(piece.text, limit) }]
    }
    return markdownSegments(piece.text, limit)
  })
}
