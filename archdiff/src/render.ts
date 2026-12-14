// Renders Mermaid source, or a diffed flowchart model, to PNG or SVG. pele
// (https://pele.run) lays out the diagram as SVG in pure JS; resvg rasterizes it
// with the bundled Geist fonts. Style and colors match `kimaki diagram`
// (kimaki/src/diagram.ts): the claude-style light palette and the Vercel dark one.

import fs from 'node:fs'
import path from 'node:path'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
import { Resvg } from '@resvg/resvg-js'
import * as errore from 'errore'
import type { ChildNode } from 'domhandler'
import { DomUtils, parseDocument } from 'htmlparser2'
import { detectType, render, type FlowchartModel } from 'pele'
import postcss from 'postcss'
import sharp from 'sharp'
import dedent from 'string-dedent'
import valueParser, { type Node as ValueNode } from 'postcss-value-parser'
import { CONTEXT_CLASS, DiagramError, NOTE_CLASS, STATUSES, errorMessage, explicitStatus, statusCounts, type Status } from './diff.ts'

const FONTS_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'assets', 'fonts')
const SCALE = 2
const PADDING = 24
// Inherited by every shape without its own width, edges included.
const STROKE_WIDTH = 1.5
// Changed elements get a thicker border so they stand out of the muted context.
const STATUS_STROKE_WIDTH = '2.5px'
// Share of the hue in a color class border; the rest is its fill, for soft borders.
const BORDER_HUE = 0.5
// Share of the status hue in a status fill; the rest is the background.
const STATUS_FILL_HUE = 0.14

export type ColorName = 'blue' | 'green' | 'purple' | 'pink' | 'amber' | 'red' | 'teal'
type Palette = { readonly [name in ColorName]: { fill: string; stroke: string } }

// Category hues, built in as classDefs so diagrams only write `node:::blue`.
const LIGHT_COLORS: Palette = {
  blue: { fill: '#edf5fb', stroke: '#5290c8' },
  green: { fill: '#eef6f0', stroke: '#5f9a6d' },
  purple: { fill: '#f3effa', stroke: '#8a72c2' },
  pink: { fill: '#fbeef3', stroke: '#c4688a' },
  amber: { fill: '#fbf5e8', stroke: '#c99a3e' },
  red: { fill: '#fbeeee', stroke: '#c8524f' },
  teal: { fill: '#ebf6f4', stroke: '#3f9a8f' },
}

const DARK_COLORS: Palette = {
  blue: { fill: '#0b1f38', stroke: '#1d68c5' },
  green: { fill: '#1a2c1e', stroke: '#49a45f' },
  purple: { fill: '#251931', stroke: '#8955a7' },
  pink: { fill: '#371523', stroke: '#c14c70' },
  amber: { fill: '#4c3d20', stroke: '#f2b342' },
  red: { fill: '#3c1618', stroke: '#e5484d' },
  teal: { fill: '#0d2d2a', stroke: '#12a594' },
}

export type DiagramTheme = 'light' | 'dark'

type Theme = {
  colors: Palette
  // Hues of change diagrams: green added, yellow changed, red removed and breaking.
  status: { added: string; changed: string; removed: string }
  vars: ReadonlyMap<string, string>
}

// pele's CSS variables (https://pele.run/theming).
function theme({ colors, status, base }: Omit<Theme, 'vars'> & { base: Record<string, string> }): Theme {
  const vars = new Map(Object.entries({
    ...base,
    '--pele-radius': '10px',
    '--pele-font': 'Geist, sans-serif',
    '--pele-font-mono': 'Geist Mono, monospace',
    '--pele-series-1': colors.blue.stroke,
    '--pele-series-2': colors.amber.stroke,
    '--pele-series-3': colors.green.stroke,
    '--pele-series-4': colors.pink.stroke,
    '--pele-series-5': colors.purple.stroke,
    '--pele-series-6': base['--pele-accent']!,
    '--pele-series-7': colors.red.stroke,
    '--pele-series-8': colors.teal.stroke,
  }))
  return { colors, status, vars }
}

const THEMES: { readonly [name in DiagramTheme]: Theme } = {
  light: theme({
    colors: LIGHT_COLORS,
    status: { added: '#4f9a5f', changed: '#d4a017', removed: '#c8524f' },
    base: {
      '--pele-bg': '#faf9f5',
      '--pele-fg': '#141413',
      '--pele-muted': '#72736e',
      '--pele-line': '#8c8b85',
      '--pele-surface': '#ffffff',
      '--pele-surface-alt': '#efeee5',
      '--pele-border': '#d1cfc5',
      '--pele-accent': '#d97757',
      '--pele-critical': LIGHT_COLORS.pink.stroke,
      '--pele-error': LIGHT_COLORS.red.stroke,
    },
  }),
  dark: theme({
    colors: DARK_COLORS,
    status: { added: '#49a45f', changed: '#f2c230', removed: '#e5484d' },
    base: {
      '--pele-bg': '#0a0a0a',
      '--pele-fg': '#ededed',
      '--pele-muted': '#8f8f8f',
      '--pele-line': '#878787',
      '--pele-surface': '#171717',
      '--pele-surface-alt': '#232323',
      '--pele-border': '#3d3d3d',
      '--pele-accent': '#4a8fe7',
      '--pele-critical': DARK_COLORS.pink.stroke,
      '--pele-error': DARK_COLORS.red.stroke,
    },
  }),
}

// resvg and librsvg do not support CSS custom properties, which pele uses for
// every color. This does the browser's job on the parsed SVG: custom properties
// inherit down the element tree, and every var() and color-mix() in attributes
// and inline styles is computed to a plain value. resvg also ignores rx/ry in
// style (pele writes rx:var(--_r)), so they move to attributes.
// TODO: drop this once resvg resolves var(). https://github.com/linebender/resvg/issues/821
export function computeCustomProperties(svg: string, vars: ReadonlyMap<string, string> = THEMES.light.vars): string {
  const document = parseDocument(svg, { xmlMode: true })
  for (const child of document.children) visit(child, vars)
  return DomUtils.getOuterHTML(document, { xmlMode: true })
}

function visit(node: ChildNode, inherited: ReadonlyMap<string, string>) {
  if (!DomUtils.isTag(node)) return
  const vars = new Map(inherited)
  const { style, ...attributes } = node.attribs
  if (style) {
    const declarations = postcss.parse(style).nodes.filter((child) => child.type === 'decl')
    // Custom properties first: they apply to this element's own declarations too.
    for (const decl of declarations) if (decl.prop.startsWith('--')) vars.set(decl.prop, computeValue(decl.value, vars))
    for (const decl of declarations) if (decl.prop === 'rx' || decl.prop === 'ry') node.attribs[decl.prop] = computeValue(decl.value, vars)
    const kept = declarations
      .filter((decl) => !decl.prop.startsWith('--') && decl.prop !== 'rx' && decl.prop !== 'ry')
      .map((decl) => `${decl.prop}:${computeValue(decl.value, vars)}`)
    if (kept.length > 0) node.attribs.style = kept.join(';')
    else delete node.attribs.style
  }
  for (const [name, value] of Object.entries(attributes)) node.attribs[name] = computeValue(value, vars)
  for (const child of node.children) visit(child, vars)
}

function computeValue(value: string, vars: ReadonlyMap<string, string>): string {
  if (!value.includes('var(') && !value.includes('color-mix(')) return value
  const parsed = valueParser(value)
  computeNodes(parsed.nodes, vars)
  return parsed.toString()
}

// Replaces var() and color-mix() function nodes in place with word nodes.
function computeNodes(nodes: ValueNode[], vars: ReadonlyMap<string, string>) {
  for (const node of nodes) {
    if (node.type !== 'function') continue
    computeNodes(node.nodes, vars)
    if (node.value === 'var') {
      const [name, ...rest] = splitArgs(node.nodes)
      const fallback = rest.length > 0 ? rest.join(',') : undefined
      replaceWithWord(node, vars.get(name ?? '') ?? fallback ?? 'initial')
    } else if (node.value === 'color-mix') {
      const mixed = colorMix(splitArgs(node.nodes))
      if (mixed) replaceWithWord(node, mixed)
    }
  }
}

function splitArgs(nodes: ValueNode[]): string[] {
  const args: ValueNode[][] = [[]]
  for (const node of nodes) {
    if (node.type === 'div' && node.value === ',') args.push([])
    else args.at(-1)!.push(node)
  }
  return args.map((arg) => valueParser.stringify(arg).trim())
}

function replaceWithWord(node: ValueNode, value: string) {
  Object.assign(node, { type: 'word', value, nodes: undefined })
}

// color-mix(in srgb, <hex> [<pct>], <hex> [<pct>]): the only form pele emits.
function colorMix([space, first, second]: string[]): string | undefined {
  if (space !== 'in srgb' || !first || !second) return undefined
  const [colorA, percentA] = first.split(/\s+/)
  const [colorB, percentB] = second.split(/\s+/)
  const weightA = percentA ? parseFloat(percentA) / 100 : percentB ? 1 - parseFloat(percentB) / 100 : 0.5
  return mixHex({ a: colorA, b: colorB, weightA })
}

function mixHex({ a, b, weightA }: { a: string | undefined; b: string | undefined; weightA: number }): string | undefined {
  const channelsA = hexChannels(a)
  const channelsB = hexChannels(b)
  if (!channelsA || !channelsB) return undefined
  return `#${channelsA.map((channel, i) => Math.round(channel * weightA + channelsB[i]! * (1 - weightA)).toString(16).padStart(2, '0')).join('')}`
}

function hexChannels(color: string | undefined): number[] | undefined {
  if (!color || !/^#[0-9a-f]{6}$/i.test(color)) return undefined
  return [1, 3, 5].map((i) => parseInt(color.slice(i, i + 2), 16))
}

function mix({ a, b, weightA }: { a: string; b: string; weightA: number }): string {
  return mixHex({ a, b, weightA }) ?? a
}

// Annotation nodes: a dashed sticky note in both static and change diagrams.
function noteStyle({ vars }: Theme): string {
  return `fill:${vars.get('--pele-surface-alt')},stroke:${vars.get('--pele-muted')},stroke-dasharray:5 4,color:${vars.get('--pele-fg')}`
}

// Diagram types whose grammar accepts classDef lines.
const CLASS_DEF_TYPES = new Set(['flowchart', 'swimlane', 'state', 'class', 'er', 'requirement'])

// Appends a classDef per color (and `note`) the source does not define itself.
export function withColorClasses(source: string, theme: DiagramTheme = 'light'): string {
  const type = detectType(source)
  if (!type || !CLASS_DEF_TYPES.has(type)) return source
  const current = THEMES[theme]
  const defined = new Set(source.split('\n').flatMap((line) => line.trim().match(/^classDef\s+(\S+)/)?.[1]?.split(',') ?? []))
  const colors = Object.entries(current.colors).map(([name, { fill, stroke }]) => [name, `fill:${fill},stroke:${mix({ a: stroke, b: fill, weightA: BORDER_HUE })},color:${current.vars.get('--pele-fg')}`])
  const lines = [...colors, [NOTE_CLASS, noteStyle(current)]]
    .filter(([name]) => !defined.has(name!))
    .map(([name, style]) => `  classDef ${name} ${style}`)
  return [source.trimEnd(), ...lines].join('\n')
}

// Styles a diffed model (see diff.ts) in place: status classDefs for nodes and
// subgraphs, the muted `context` look for everything the change did not touch,
// and inline edge styles, which pele writes after class styles, so their
// `fill:none` wins over a classDef fill that would fill the edge path.
export function withDiffStyles(model: FlowchartModel, theme: DiagramTheme = 'light'): FlowchartModel {
  const current = THEMES[theme]
  const { vars, status } = current
  const bg = vars.get('--pele-bg')!
  const fg = vars.get('--pele-fg')!
  const hue: { readonly [name in Status]: string } = { added: status.added, changed: status.changed, removed: status.removed, breaking: status.removed }
  const nodeStyles = {
    [CONTEXT_CLASS]: [`fill:${vars.get('--pele-surface')}`, `stroke:${vars.get('--pele-border')}`, `color:${vars.get('--pele-muted')}`],
    [NOTE_CLASS]: noteStyle(current).split(','),
    added: [`fill:${mix({ a: hue.added, b: bg, weightA: STATUS_FILL_HUE })}`, `stroke:${hue.added}`, `stroke-width:${STATUS_STROKE_WIDTH}`, `color:${fg}`],
    changed: [`fill:${mix({ a: hue.changed, b: bg, weightA: STATUS_FILL_HUE })}`, `stroke:${hue.changed}`, `stroke-width:${STATUS_STROKE_WIDTH}`, `color:${fg}`],
    removed: [`fill:${bg}`, `stroke:${hue.removed}`, `stroke-width:${STATUS_STROKE_WIDTH}`, 'stroke-dasharray:6 4', `color:${hue.removed}`],
    breaking: [`fill:${mix({ a: hue.breaking, b: bg, weightA: STATUS_FILL_HUE * 2 })}`, `stroke:${hue.breaking}`, 'stroke-width:3.5px', `color:${fg}`],
  }
  const edgeStyles = {
    [CONTEXT_CLASS]: [`stroke:${mix({ a: vars.get('--pele-line')!, b: bg, weightA: 0.6 })}`],
    [NOTE_CLASS]: [`stroke:${vars.get('--pele-muted')}`, 'stroke-dasharray:3 4'],
    added: [`stroke:${hue.added}`, `stroke-width:${STATUS_STROKE_WIDTH}`],
    changed: [`stroke:${hue.changed}`, `stroke-width:${STATUS_STROKE_WIDTH}`],
    removed: [`stroke:${hue.removed}`, `stroke-width:${STATUS_STROKE_WIDTH}`, 'stroke-dasharray:6 4'],
    breaking: [`stroke:${hue.breaking}`, 'stroke-width:3.5px'],
  }
  model.classes = new Map(Object.entries(nodeStyles).map(([id, styles]) => [id, { id, styles, textStyles: [] }]))
  for (const edge of model.edges) {
    const name = explicitStatus(edge.classes) ?? (edge.classes.includes(NOTE_CLASS) ? NOTE_CLASS : CONTEXT_CLASS)
    edge.style = [...edgeStyles[name]!, 'fill:none']
  }
  return model
}

export type OutputFormat = 'webp' | 'png' | 'svg' | 'html'

// Top padding, 16px swatches, then pele's own padding below.
const LEGEND_HEIGHT = 44
const LEGEND_FONT_SIZE = 16
// Geist at 16px averages under 9px per character; only used to space legend items.
const LEGEND_CHAR_WIDTH = 9

// Adds a row above a change diagram that names each color with its count, so the
// image explains itself in any chat or PR. The viewBox grows upward to make room.
function withLegend({ svg, model, theme }: { svg: string; model: FlowchartModel; theme: DiagramTheme }): string {
  const { vars } = THEMES[theme]
  const counts = statusCounts(model)
  const styles = new Map([...model.classes.values()].map((classDef) => [classDef.id, classDef.styles.join(';')]))
  const items = STATUSES.toReversed()
    .filter((status) => status !== 'breaking' || counts.breaking > 0)
    .map((status) => ({ status, text: `${counts[status]} ${status}` }))
  const document = parseDocument(svg, { xmlMode: true })
  const root = document.children.find(DomUtils.isTag)
  if (!root) return svg
  const [minX = 0, minY = 0, width = 0, height = 0] = (root.attribs.viewBox ?? '').split(/\s+/).map(Number)
  const top = minY - LEGEND_HEIGHT + PADDING
  let x = minX + PADDING
  const markup = items.map(({ status, text }) => {
    const item = `<rect x="${x}" y="${top}" width="16" height="16" rx="4" style="${styles.get(status)}"/><text x="${x + 24}" y="${top + 13}" font-size="${LEGEND_FONT_SIZE}" fill="${vars.get('--pele-fg')}">${text}</text>`
    x += 24 + text.length * LEGEND_CHAR_WIDTH + 24
    return item
  })
  const legendWidth = Math.max(width, x - minX)
  root.attribs.viewBox = `${minX} ${minY - LEGEND_HEIGHT} ${legendWidth} ${height + LEGEND_HEIGHT}`
  root.attribs.width = String(legendWidth)
  root.attribs.height = String(height + LEGEND_HEIGHT)
  const legend = parseDocument(`<g class="archdiff-legend">${markup.join('')}</g>`, { xmlMode: true }).children.find(DomUtils.isTag)
  if (legend) DomUtils.appendChild(root, legend)
  return DomUtils.getOuterHTML(document, { xmlMode: true })
}

// PNG gets its background from resvg; an SVG file needs it on the root element.
function withBackground(svg: string, color: string): string {
  const document = parseDocument(svg, { xmlMode: true })
  const root = document.children.find(DomUtils.isTag)
  if (root) root.attribs.style = [`background:${color}`, root.attribs.style].filter(Boolean).join(';')
  return DomUtils.getOuterHTML(document, { xmlMode: true })
}

const PELE_VERSION = (createRequire(import.meta.url)('pele/package.json') as { version: string }).version
// Flowchart labels use only these; the mono font would add 200 KB for nothing.
const HTML_FONTS = [{ file: 'Geist-Regular.ttf', weight: 400 }, { file: 'Geist-Bold.ttf', weight: 700 }]
// Largest zoom, where 1 is the natural size (16px labels).
const HTML_MAX_SCALE = 3

function escapeHtml(text: string): string {
  return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')
}

// One self-contained page for big diagrams: the SVG inline (real text, sharp at every
// zoom) with Geist embedded, and pele's own zoom (https://pele.run/api#zoom) from jsDelivr.
function diagramHtml({ svg, theme }: { svg: string; theme: DiagramTheme }): string {
  const { vars } = THEMES[theme]
  const document = parseDocument(svg, { xmlMode: true })
  const titleNode = DomUtils.findOne((element) => element.attribs.class?.split(' ').includes('pele-title') ?? false, document.children)
  const title = (titleNode ? DomUtils.textContent(titleNode) : '').trim() || 'archdiff'
  const fonts = HTML_FONTS.map(({ file, weight }) => {
    const data = fs.readFileSync(path.join(FONTS_DIR, file)).toString('base64')
    return `@font-face{font-family:Geist;font-weight:${weight};font-display:block;src:url(data:font/ttf;base64,${data}) format('truetype')}`
  })
  const cssVars = [...vars].map(([name, value]) => `${name}:${value}`).join(';')
  return dedent`
    <!doctype html>
    <html lang="en">
    <head>
    <meta charset="utf-8">
    <meta name="viewport" content="width=device-width, initial-scale=1">
    <title>${escapeHtml(title)}</title>
    <style>
    ${fonts.join('\n')}
    html, body { margin: 0; height: 100%; overflow: hidden; background: ${vars.get('--pele-bg')}; color: ${vars.get('--pele-fg')}; font-family: Geist, sans-serif; }
    body { ${cssVars} }
    #diagram { position: fixed; inset: 0; display: flex; align-items: center; justify-content: center; }
    #diagram > svg { flex: none; }
    #hint { position: fixed; left: 12px; bottom: 10px; font-size: 13px; color: ${vars.get('--pele-muted')}; pointer-events: none; }
    </style>
    </head>
    <body>
    <div id="diagram">${svg}</div>
    <div id="hint">Scroll or pinch to zoom · drag to pan · double-click to zoom in or reset</div>
    <script type="module">
    import { enableZoom } from 'https://cdn.jsdelivr.net/npm/pele@${PELE_VERSION}/dist/esm/core.js'
    const box = document.getElementById('diagram')
    const svg = box.querySelector('svg')
    const width = svg.width.baseVal.value
    const height = svg.height.baseVal.value
    // pele zooms from the size the diagram is shown at: start with the whole diagram in view.
    const fit = () => {
      const scale = Math.min(1, box.clientWidth / width, box.clientHeight / height)
      svg.style.width = width * scale + 'px'
      svg.style.height = height * scale + 'px'
    }
    fit()
    await document.fonts.ready
    const zoom = enableZoom(box, { always: true, maxScale: ${HTML_MAX_SCALE} })
    addEventListener('resize', () => { zoom.reset(); fit(); zoom.refresh() })
    // pele needs Ctrl or ⌘ with the wheel so pages can scroll; this page has nothing to scroll.
    box.addEventListener('wheel', (event) => {
      if (event.ctrlKey || event.metaKey) return
      event.preventDefault()
      svg.dispatchEvent(new WheelEvent('wheel', { deltaY: event.deltaY, clientX: event.clientX, clientY: event.clientY, ctrlKey: true, bubbles: true, cancelable: true }))
    }, { passive: false })
    </script>
    </body>
    </html>
  `
}

// Icon sets for `@{ icon: "lucide:database" }` nodes: lucide (ISC) for concepts and
// simple-icons (CC0) for brands, both 24x24. pele parses inline label icons only as
// `fa:fa-<name>`, so that form looks the name up in lucide, then simple-icons.
const ICON_SETS = { lucide: '@iconify-json/lucide/icons.json', si: '@iconify-json/simple-icons/icons.json' } as const
type IconSet = { icons: Record<string, { body: string } | undefined>; aliases?: Record<string, { parent: string } | undefined> }
const loadedIconSets = new Map<keyof typeof ICON_SETS, IconSet>()

function iconSet(prefix: keyof typeof ICON_SETS): IconSet {
  const loaded = loadedIconSets.get(prefix)
  if (loaded) return loaded
  const set = createRequire(import.meta.url)(ICON_SETS[prefix]) as IconSet
  loadedIconSets.set(prefix, set)
  return set
}

function iconBody({ prefix, name }: { prefix: keyof typeof ICON_SETS; name: string }): string | undefined {
  const set = iconSet(prefix)
  return set.icons[name]?.body ?? set.icons[set.aliases?.[name]?.parent ?? '']?.body
}

export function resolveIcon(id: string): string | undefined {
  const [prefix, name = ''] = id.split(':')
  if (prefix === 'lucide' || prefix === 'si') return iconBody({ prefix, name })
  if (prefix !== 'fa' || !name.startsWith('fa-')) return undefined
  const short = name.slice('fa-'.length)
  return iconBody({ prefix: 'lucide', name: short }) ?? iconBody({ prefix: 'si', name: short })
}

// At 1800px, 16px labels stay about 13px when the image fills a 1440px wide screen. pele cannot narrow a wide
// graph by itself (it only wraps labels), so wider results come back with their width
// and the CLI asks to restructure the diagram.
export const DEFAULT_MAX_WIDTH = 1800

export type RenderedDiagram = { data: Buffer; width: number; height: number }

// Renders Mermaid source (any diagram type) or a diffed model to WebP, PNG, SVG or HTML bytes.
// pele syntax errors already include the line and a pointer.
export async function renderDiagram(
  input: string | FlowchartModel,
  { theme = 'light', format = 'webp', maxWidth = DEFAULT_MAX_WIDTH }: { theme?: DiagramTheme; format?: OutputFormat; maxWidth?: number } = {},
): Promise<DiagramError | RenderedDiagram> {
  const { vars } = THEMES[theme]
  const source = typeof input === 'string' ? withColorClasses(input, theme) : withDiffStyles(input, theme)
  const missingIcons = new Set<string>()
  const icons = (id: string) => {
    const body = resolveIcon(id)
    if (!body) missingIcons.add(id)
    return body
  }
  const options = { fontFamily: 'Geist', fontFamilyMono: 'Geist Mono', padding: PADDING, responsive: false, links: false, images: false, icons }
  const result = errore.try(
    () => {
      const natural = render(source, { ...options, autoDirection: false })
      if (natural.width <= maxWidth) return natural
      // Wrapped labels and `LR` turned into `TB` (https://pele.run/api#narrow-screens).
      const narrow = render(source, { ...options, maxWidth, autoDirection: true, directionBreakpoint: Infinity })
      return narrow.width < natural.width ? narrow : natural
    },
    (error) => new DiagramError({ reason: errorMessage(error) }),
  )
  if (result instanceof Error) return result
  if (missingIcons.size > 0) {
    return new DiagramError({ reason: `Unknown icon ${[...missingIcons].map((id) => `"${id}"`).join(', ')}. Use lucide:<name> (https://lucide.dev/icons) or si:<name> (https://simpleicons.org, lowercase slug).` })
  }
  const computed = computeCustomProperties(result.svg.replace('<svg ', `<svg stroke-width="${STROKE_WIDTH}" `), vars)
  const svg = typeof source === 'string' ? computed : withLegend({ svg: computed, model: source, theme })
  const size = svgSize(svg)
  if (format === 'svg') return { ...size, data: Buffer.from(withBackground(svg, vars.get('--pele-bg')!)) }
  if (format === 'html') return { ...size, data: Buffer.from(diagramHtml({ svg, theme })) }
  const fontFiles = fs.readdirSync(FONTS_DIR).filter((file) => file.endsWith('.ttf')).map((file) => path.join(FONTS_DIR, file))
  const image = errore.try(
    () => {
      const resvg = new Resvg(svg, {
        background: vars.get('--pele-bg'),
        fitTo: { mode: 'zoom', value: SCALE },
        font: { loadSystemFonts: false, fontFiles, defaultFontFamily: 'Geist', sansSerifFamily: 'Geist', monospaceFamily: 'Geist Mono' },
      })
      return resvg.render()
    },
    (error) => new DiagramError({ reason: `Rasterizing failed: ${errorMessage(error)}`, cause: error }),
  )
  if (image instanceof Error) return image
  if (format === 'png') return { ...size, data: image.asPng() }
  // Lossless WebP: flat colors and text compress about 4x smaller than PNG, with no
  // JPEG-style artifacts around labels. Effort above 4 gave the same size, only slower.
  const webp = await errore.tryAsync(
    () => sharp(image.pixels, { raw: { width: image.width, height: image.height, channels: 4 } }).webp({ lossless: true, effort: 4 }).toBuffer(),
    (error) => new DiagramError({ reason: `WebP encoding failed: ${errorMessage(error)}`, cause: error }),
  )
  if (webp instanceof Error) return webp
  return { ...size, data: webp }
}

// Size in CSS pixels (before the 2x raster scale), legend included.
function svgSize(svg: string): { width: number; height: number } {
  const root = parseDocument(svg, { xmlMode: true }).children.find(DomUtils.isTag)
  return { width: Math.round(Number(root?.attribs.width ?? 0)), height: Math.round(Number(root?.attribs.height ?? 0)) }
}
