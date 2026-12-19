// Plain prose uses classic content. Prose with rules uses top-level Text
// Displays and Separators. Tables and callouts use V2 containers: one
// TextDisplay per table row ("**Header** value" lines) with a Separator
// between rows. Limits: 40 components and 4000 text chars per message, so
// big tables and callouts spill into more messages with the same accent.
// https://discord.com/developers/docs/components/reference

import {
  ComponentType,
  MessageFlags,
  type APIContainerComponent,
  type APISeparatorComponent,
  type APITextDisplayComponent,
} from 'discord.js'

import { renderMarkdown, type Block, type Segment, type TableSegment } from './render-markdown.ts'

const MAX_COMPONENTS = 40
const MAX_TEXT_CHARS = 4000

export type DiscordPayload =
  | { content: string }
  | { flags: MessageFlags.IsComponentsV2; components: Array<APIContainerComponent | Child> }

type Child = APITextDisplayComponent | APISeparatorComponent

const separator: APISeparatorComponent = { type: ComponentType.Separator }

function tableRows(table: TableSegment): string[] {
  return table.rows.map((row) =>
    row
      .map((cell, index) => {
        const header = table.header[index]
        return header ? `**${header}** ${cell}` : cell
      })
      .join('\n'),
  )
}

// A TextDisplay holds at most MAX_TEXT_CHARS; longer rows use several.
function textDisplays(content: string): APITextDisplayComponent[] {
  return Array.from({ length: Math.max(1, Math.ceil(content.length / MAX_TEXT_CHARS)) }, (_, index) => ({
    type: ComponentType.TextDisplay,
    content: content.slice(index * MAX_TEXT_CHARS, (index + 1) * MAX_TEXT_CHARS),
  }))
}

function children(segments: Block[]): Child[][] {
  // Groups that must stay together; separators go between table rows.
  return segments.flatMap((segment): Child[][] => {
    if (segment.kind === 'separator') return [[separator]]
    if (segment.kind === 'text') return textDisplays(segment.markdown).map((display) => [display])
    return tableRows(segment).flatMap((row, index) =>
      textDisplays(row).map((display, part) => (index > 0 && part === 0 ? [separator, display] : [display])),
    )
  })
}

function textLength(group: Child[]): number {
  return group.reduce((sum, child) => sum + (child.type === ComponentType.TextDisplay ? child.content.length : 0), 0)
}

function pack({ groups, container }: { groups: Child[][]; container?: { accent_color?: number } }): DiscordPayload[] {
  if (groups.length === 0) return []
  const messages: Child[][] = [[]]
  for (const group of groups) {
    const current = messages[messages.length - 1]!
    const count = current.length + group.length + (container ? 1 : 0)
    const chars = textLength(current) + textLength(group)
    if (current.length > 0 && (count > MAX_COMPONENTS || chars > MAX_TEXT_CHARS)) {
      // Only a table row loses its leading divider at a page boundary.
      messages.push(group.length > 1 && group[0]?.type === ComponentType.Separator ? group.slice(1) : [...group])
      continue
    }
    current.push(...group)
  }
  return messages.map((components) => ({
    flags: MessageFlags.IsComponentsV2,
    components: container ? [{ type: ComponentType.Container, ...container, components }] : components,
  }))
}

export function segmentPayloads(segments: Segment[]): DiscordPayload[] {
  const messages: DiscordPayload[] = []
  const prose: Block[] = []
  function flush() {
    if (prose.some((block) => block.kind === 'separator')) {
      messages.push(...pack({ groups: children(prose) }))
    } else {
      for (const block of prose) {
        if (block.kind === 'text') messages.push({ content: block.markdown })
      }
    }
    prose.length = 0
  }
  for (const segment of segments) {
    if (segment.kind === 'text' || segment.kind === 'separator') {
      prose.push(segment)
      continue
    }
    flush()
    const blocks = segment.kind === 'table' ? [segment] : segment.segments
    const container = segment.kind === 'table' ? {} : { accent_color: segment.accent }
    messages.push(...pack({ groups: children(blocks), container }))
  }
  flush()
  return messages
}

// Model markdown -> Discord messages, in order.
export function markdownPayloads(markdown: string): DiscordPayload[] {
  return segmentPayloads(renderMarkdown(markdown))
}
