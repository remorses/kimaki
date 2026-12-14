#!/usr/bin/env node
// archdiff CLI: the imperative shell around render.ts and diff.ts. Reads files,
// resolves git revisions for --base, writes the image, prints its path.

import { execFile } from 'node:child_process'
import path from 'node:path'
import { promisify } from 'node:util'
import { createRequire } from 'node:module'
import { goke, UserError, type GokeConsole, type GokeFs } from 'goke'
import dedent from 'string-dedent'
import { diffArchitecture, type Change } from './diff.ts'
import { DEFAULT_MAX_WIDTH, renderDiagram, type DiagramTheme, type OutputFormat } from './render.ts'
import { z } from 'zod'

const require = createRequire(import.meta.url)
const packageJson = require('../package.json') as { version: string }
const GIT_TIMEOUT_MS = 10_000

const cli = goke('archdiff')

async function readSource({ fs, file, cwd }: { fs: GokeFs; file: string; cwd: string }): Promise<string> {
  const source = await fs.readFile(path.resolve(cwd, file), 'utf8').catch((error: Error) => error)
  if (!(source instanceof Error)) return typeof source === 'string' ? source : Buffer.from(source).toString('utf8')
  // `<rev>:<path>` reads the file as committed in a git revision, like `git show`.
  const revision = file.match(/^([^:]+):(.+)$/)
  if (!revision) throw new UserError(`Cannot read ${file}: ${source.message}`)
  const shown = await promisify(execFile)('git', ['show', `${revision[1]}:./${revision[2]}`], { cwd, timeout: GIT_TIMEOUT_MS, maxBuffer: 16 * 1024 * 1024 }).catch((error: Error) => error)
  if (shown instanceof Error) throw new UserError(`Cannot read ${file} from git: ${shown.message.split('\n').find(Boolean)}`)
  return shown.stdout
}

async function writeImage({ fs, console, input, output, theme, maxWidth, cwd }: { fs: GokeFs; console: GokeConsole; input: Parameters<typeof renderDiagram>[0]; output: string; theme: DiagramTheme; maxWidth: number; cwd: string }): Promise<string> {
  const resolved = path.resolve(cwd, output)
  const format = FORMATS[path.extname(resolved).toLowerCase()]
  if (!format) throw new UserError(`Unsupported image extension in ${output}. Use .webp (smallest), .png, .svg or .html (zoomable page): -o ${output.replace(/(\.\w+)?$/, '.webp')}`)
  const image = await renderDiagram(input, { theme, format, maxWidth })
  if (image instanceof Error) throw new UserError(image.message)
  await fs.mkdir(path.dirname(resolved), { recursive: true })
  await fs.writeFile(resolved, image.data)
  if (image.width > maxWidth) {
    console.error(dedent`
      warning: the diagram is ${image.width}px wide, over --max-width ${maxWidth}: its text gets too small when the image fits a screen.
      Make it grow down instead: stack top-level subgraphs with \`a ~~~ b\`, give subgraphs \`direction TB\`,
      keep at most 4 nodes side by side, or split the file into layers. See "Layout" in the archdiff skill.
    `)
  }
  return resolved
}

const FORMATS: Record<string, OutputFormat | undefined> = { '.webp': 'webp', '.png': 'png', '.svg': 'svg', '.html': 'html' } satisfies Record<string, OutputFormat>

function defaultOutput(file: string): string {
  return file.replace(/(\.\w+)?$/, '.webp')
}

function formatChanges(changes: readonly Change[]): string {
  const rows = changes.map((change) => [change.status, change.kind, change.id, change.label, change.explicit ? '(marked)' : ''])
  const widths = [0, 1, 2].map((column) => Math.max(...rows.map((row) => row[column]!.length)))
  return rows.map((row) => row.map((cell, column) => cell.padEnd(widths[column] ?? 0)).join('  ').trimEnd()).join('\n')
}

cli
  .command(
    'render <file>',
    dedent`
      Render a Mermaid file to a lossless WebP image (PNG, SVG or a zoomable HTML page when \`--output\` ends with .png, .svg or .html).

      Use it for the static \`architecture.mmd\` of a repository, or any other
      diagram. Color classes \`blue green purple pink amber red teal\` and \`note\`
      are built in: write \`node:::blue\`. Icons: \`id@{ icon: "lucide:database", label: "SQLite" }\`
      (lucide.dev/icons) or \`si:discord\` (simpleicons.org); inside a label write
      \`fa:fa-database\`. Prints the path of the written image.
    `,
  )
  .option('-o, --output <path>', 'File to write: .webp, .png, .svg or .html (default: the input path with .webp)')
  .option('--max-width <px>', z.number().default(DEFAULT_MAX_WIDTH).describe('Widest readable diagram in CSS px; wider renders print a warning'))
  .option('--dark', 'Dark theme instead of light')
  .example('archdiff render architecture.mmd')
  .example('archdiff render architecture.mmd -o tmp/architecture.svg --dark')
  .example('archdiff render architecture.mmd -o tmp/architecture.html   # zoom and pan in a browser')
  .action(async (file, options, { fs, console, process }) => {
    const source = await readSource({ fs, file, cwd: process.cwd })
    const output = await writeImage({ fs, input: source, output: options.output ?? defaultOutput(file), theme: options.dark ? 'dark' : 'light', maxWidth: options.maxWidth, console, cwd: process.cwd })
    console.log(output)
  })

cli
  .command(
    'diff <file>',
    dedent`
      Render a change diagram: <file> is an edited copy of the base architecture
      that shows the architecture after a change.

      Compared to the base, every new node, edge and subgraph is green (added), a
      new label, shape or parent is yellow (changed), and anything deleted from the
      copy comes back red and dashed (removed). Mark the rest by hand with
      \`class id1,id2 changed\` (also \`added\`, \`removed\`, \`breaking\`). Nodes with
      the \`note\` class are annotations and never count as changes. Untouched parts
      are muted. Prints the image path, then one line per change.

      \`--base\` also takes a git revision: \`HEAD:architecture.mmd\`.
    `,
  )
  .option('--base <path>', 'Base architecture file, or <rev>:<path> (default: architecture.mmd)')
  .option('-o, --output <path>', 'File to write: .webp, .png, .svg or .html (default: the input path with .webp)')
  .option('--max-width <px>', z.number().default(DEFAULT_MAX_WIDTH).describe('Widest readable diagram in CSS px; wider renders print a warning'))
  .option('--dark', 'Dark theme instead of light')
  .example(dedent`
    # Change diagram of the working tree
    cp architecture.mmd tmp/change.mmd   # then edit tmp/change.mmd
    archdiff diff tmp/change.mmd
  `)
  .example(dedent`
    # The change also updated architecture.mmd: compare with the last commit
    archdiff diff architecture.mmd --base HEAD:architecture.mmd -o tmp/change.webp
  `)
  .action(async (file, options, { fs, console, process }) => {
    const [baseSource, nextSource] = await Promise.all([
      readSource({ fs, file: options.base ?? 'architecture.mmd', cwd: process.cwd }),
      readSource({ fs, file, cwd: process.cwd }),
    ])
    const diffed = diffArchitecture({ base: baseSource, next: nextSource })
    if (diffed instanceof Error) throw new UserError(diffed.message)
    const { model, changes } = diffed
    const output = await writeImage({ fs, input: model, output: options.output ?? defaultOutput(file), theme: options.dark ? 'dark' : 'light', maxWidth: options.maxWidth, console, cwd: process.cwd })
    console.log(output)
    console.log(changes.length > 0 ? formatChanges(changes) : 'No changes: the file matches the base.')
  })

cli.help()
cli.completions()
cli.version(packageJson.version)
await cli.parse()
