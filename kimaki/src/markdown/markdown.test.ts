// Snapshot tests of the markdown pipeline on realistic model outputs.

import { execFile } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { promisify } from 'node:util'
import { ComponentType, MessageFlags } from 'discord.js'
import dedent from 'string-dedent'
import { expect, test } from 'vitest'

import { markdownPayloads, segmentPayloads } from './components.ts'
import { renderModelMarkdown } from './file-links.ts'
import { renderMarkdown } from './render-markdown.ts'

test('only Markdown thematic breaks become full-width dividers', () => {
  const literal = 'Title\n---\n\n`---`\n\n```md\n---\n```'
  expect(markdownPayloads(literal)).toEqual([{ content: literal }])
  expect(markdownPayloads('First\n\n---\nSecond\n* * *\nThird\n___')).toEqual([
    {
      flags: MessageFlags.IsComponentsV2,
      components: [
        { type: ComponentType.TextDisplay, content: 'First' },
        { type: ComponentType.Separator },
        { type: ComponentType.TextDisplay, content: 'Second' },
        { type: ComponentType.Separator },
        { type: ComponentType.TextDisplay, content: 'Third' },
        { type: ComponentType.Separator },
      ],
    },
  ])
  const pages = markdownPayloads('a\n***\n'.repeat(21))
  expect(pages).toMatchObject([{ components: { length: 40 } }, { components: { length: 2 } }])
})

test('GFM table with links and inline code becomes a table segment and components', () => {
  const text = dedent`
    Here is the summary:

    | File | Change |
    | --- | --- |
    | \`src/a.ts\` | added [docs](https://kimaki.dev) link |
    | \`src/b.ts\` | removed \`x \\| y\` escaping |

    Done.
  `
  expect(renderMarkdown(text)).toMatchInlineSnapshot(`
    [
      {
        "kind": "text",
        "markdown": "Here is the summary:",
      },
      {
        "header": [
          "File",
          "Change",
        ],
        "kind": "table",
        "rows": [
          [
            "\`src/a.ts\`",
            "added [docs](https://kimaki.dev) link",
          ],
          [
            "\`src/b.ts\`",
            "removed \`x | y\` escaping",
          ],
        ],
      },
      {
        "kind": "text",
        "markdown": "Done.",
      },
    ]
  `)
  expect(markdownPayloads(text)).toMatchInlineSnapshot(`
    [
      {
        "content": "Here is the summary:",
      },
      {
        "components": [
          {
            "components": [
              {
                "content": "**File** \`src/a.ts\`
    **Change** added [docs](https://kimaki.dev) link",
                "type": 10,
              },
              {
                "type": 14,
              },
              {
                "content": "**File** \`src/b.ts\`
    **Change** removed \`x | y\` escaping",
                "type": 10,
              },
            ],
            "type": 17,
          },
        ],
        "flags": 32768,
      },
      {
        "content": "Done.",
      },
    ]
  `)
})

test('callout shapes: own lines, no blank line, single line, list before close', () => {
  const text = dedent`
    <callout accent="#f59e0b">
    ## Tests not fully green

    - \`pnpm test\` failed in \`cli.test.ts\`
    </callout>

    <callout accent="#3b82f6">
    **Gist:** everything works
    </callout>

    <callout accent="#e44">one line callout</callout>

    <callout accent="9133302">decimal accent</callout>

    <callout accent="8b5cf6">
    hex without # is not a valid accent, so this stays text
    </callout>
  `
  expect(renderMarkdown(text)).toMatchInlineSnapshot(`
    [
      {
        "accent": 16096779,
        "kind": "callout",
        "segments": [
          {
            "kind": "text",
            "markdown": "## Tests not fully green

    - \`pnpm test\` failed in \`cli.test.ts\`",
          },
        ],
      },
      {
        "accent": 3900150,
        "kind": "callout",
        "segments": [
          {
            "kind": "text",
            "markdown": "**Gist:** everything works",
          },
        ],
      },
      {
        "accent": 15615044,
        "kind": "callout",
        "segments": [
          {
            "kind": "text",
            "markdown": "one line callout",
          },
        ],
      },
      {
        "accent": 9133302,
        "kind": "callout",
        "segments": [
          {
            "kind": "text",
            "markdown": "decimal accent",
          },
        ],
      },
      {
        "kind": "text",
        "markdown": "<callout accent="8b5cf6">
    hex without # is not a valid accent, so this stays text
    </callout>",
      },
    ]
  `)
})

test('malformed callouts stay text: missing close, inside a code fence, nested', () => {
  const text = dedent`
    \`\`\`md
    <callout accent="#ef4444">
    inside a fence
    </callout>
    \`\`\`

    <callout accent="#ef4444">
    never closed
  `
  expect(renderMarkdown(text)).toMatchInlineSnapshot(`
    [
      {
        "kind": "text",
        "markdown": "\`\`\`md
    <callout accent="#ef4444">
    inside a fence
    </callout>
    \`\`\`

    <callout accent="#ef4444">
    never closed",
      },
    ]
  `)
  const nested = dedent`
    <callout accent="#ef4444">
    outer
    <callout accent="#3b82f6">
    inner
    </callout>
  `
  expect(renderMarkdown(nested)).toMatchInlineSnapshot(`
    [
      {
        "kind": "text",
        "markdown": "<callout accent="#ef4444">
    outer",
      },
      {
        "accent": 3900150,
        "kind": "callout",
        "segments": [
          {
            "kind": "text",
            "markdown": "inner",
          },
        ],
      },
    ]
  `)
})

test('callout with a table renders rows inside the accented container', () => {
  const text = dedent`
    <callout accent="#8b5cf6">
    ## Action required

    | Step | Command |
    | --- | --- |
    | build | \`pnpm build\` |
    | test | \`pnpm test\` |
    </callout>
  `
  expect(markdownPayloads(text)).toMatchInlineSnapshot(`
    [
      {
        "components": [
          {
            "accent_color": 9133302,
            "components": [
              {
                "content": "## Action required",
                "type": 10,
              },
              {
                "content": "**Step** build
    **Command** \`pnpm build\`",
                "type": 10,
              },
              {
                "type": 14,
              },
              {
                "content": "**Step** test
    **Command** \`pnpm test\`",
                "type": 10,
              },
            ],
            "type": 17,
          },
        ],
        "flags": 32768,
      },
    ]
  `)
})

test('GitHub alerts become accented callouts; markdown comments are dropped', () => {
  const text = dedent`
    [//]: # (a comment for OpenCode clients)

    Intro.

    > [!WARNING]
    > Tests fail.
    >
    > | file | status |
    > | --- | --- |
    > | auth.ts | fails |
    >
    > \`\`\`bash
    > pnpm test
    > \`\`\`
    After the alert.

    > [!note] Gist on the marker line.

    > [!TIP]

    > Plain quote
    > [!CAUTION]
    > not an alert

    > [!HINT]
    > unknown type

    \`\`\`md
    > [!IMPORTANT]
    > inside code
    \`\`\`
  `
  expect(renderMarkdown(text)).toMatchInlineSnapshot(`
    [
      {
        "kind": "text",
        "markdown": "Intro.",
      },
      {
        "accent": 16096779,
        "kind": "callout",
        "segments": [
          {
            "kind": "text",
            "markdown": "Tests fail.",
          },
          {
            "header": [
              "file",
              "status",
            ],
            "kind": "table",
            "rows": [
              [
                "auth.ts",
                "fails",
              ],
            ],
          },
          {
            "kind": "text",
            "markdown": "\`\`\`bash
    pnpm test
    \`\`\`",
          },
        ],
      },
      {
        "kind": "text",
        "markdown": "After the alert.",
      },
      {
        "accent": 3900150,
        "kind": "callout",
        "segments": [
          {
            "kind": "text",
            "markdown": "Gist on the marker line.",
          },
        ],
      },
      {
        "kind": "text",
        "markdown": "> [!TIP]

    > Plain quote
    > [!CAUTION]
    > not an alert

    > [!HINT]
    > unknown type

    \`\`\`md
    > [!IMPORTANT]
    > inside code
    \`\`\`",
      },
    ]
  `)
})

test('code inside a list is lifted after its item, headings deeper than 3 are clamped', () => {
  const text = dedent`
    #### Steps

    1. Install:
       \`\`\`bash
       pnpm install
       \`\`\`
    2. Run the tests
    - done
  `
  expect(renderMarkdown(text)).toMatchInlineSnapshot(`
    [
      {
        "kind": "text",
        "markdown": "### Steps

    1. Install:
    \`\`\`bash
    pnpm install
    \`\`\`
    2. Run the tests
    - done",
      },
    ]
  `)
})

test('3000-char code block splits into valid fences under 2000 chars', () => {
  const code = Array.from({ length: 100 }, (_, index) => `console.log("line ${index} with some padding text")`).join('\n')
  const text = `Intro paragraph.\n\n\`\`\`ts\n${code}\n\`\`\`\n\nOutro.`
  const segments = renderMarkdown(text)
  expect(
    segments.map((segment) => {
      if (segment.kind !== 'text') return segment.kind
      const lines = segment.markdown.split('\n')
      return {
        length: segment.markdown.length,
        first: lines[0],
        last: lines[lines.length - 1],
        fences: (segment.markdown.match(/^```/gm) ?? []).length,
      }
    }),
  ).toMatchInlineSnapshot(`
    [
      {
        "fences": 2,
        "first": "Intro paragraph.",
        "last": "\`\`\`",
        "length": 1995,
      },
      {
        "fences": 2,
        "first": "\`\`\`ts",
        "last": "\`\`\`",
        "length": 1987,
      },
      {
        "fences": 2,
        "first": "\`\`\`ts",
        "last": "Outro.",
        "length": 661,
      },
    ]
  `)
})

test('backticks inside a code block keep the original fence', () => {
  const text = dedent`
    \`\`\`\`md
    Use \`\`\`ts fences for code.
    \`\`\`\`
  `
  expect(renderMarkdown(text)).toMatchInlineSnapshot(`
    [
      {
        "kind": "text",
        "markdown": "\`\`\`\`md
    Use \`\`\`ts fences for code.
    \`\`\`\`",
      },
    ]
  `)
})

test('long paragraph splits by sentences, tight paragraph-list spacing is kept', () => {
  const sentence = 'This sentence is long enough to need a few of them before the limit is reached. '
  const text = `Steps:\n- one\n- two\n\n${sentence.repeat(30)}`
  expect(renderMarkdown(text, { limit: 500 }).map((segment) => segment.kind === 'text' && segment.markdown.length)).toMatchInlineSnapshot(`
    [
      500,
      480,
      480,
      480,
      480,
    ]
  `)
  expect(renderMarkdown('Steps:\n- one\n- two')).toMatchInlineSnapshot(`
    [
      {
        "kind": "text",
        "markdown": "Steps:
    - one
    - two",
      },
    ]
  `)
})

test('edge cases: 2500-char code line, fence info line inside a fence, oversized row, empty callout', () => {
  const longLine = `\`\`\`txt\n${'x'.repeat(2500)}\n\`\`\``
  expect(
    renderMarkdown(longLine).map((segment) => {
      if (segment.kind !== 'text') return segment.kind
      const lines = segment.markdown.split('\n')
      return { length: segment.markdown.length, first: lines[0], last: lines[lines.length - 1] }
    }),
  ).toMatchInlineSnapshot(`
    [
      {
        "first": "\`\`\`txt",
        "last": "\`\`\`",
        "length": 2000,
      },
      {
        "first": "\`\`\`txt",
        "last": "\`\`\`",
        "length": 522,
      },
    ]
  `)

  // "```not-a-close" cannot close a fence, so the callout stays inside the code block.
  const fenced = '```md\n```not-a-close\n<callout accent="#ef4444">\nstill code\n</callout>\n```'
  expect(renderMarkdown(fenced).map((segment) => segment.kind)).toMatchInlineSnapshot(`
    [
      "text",
    ]
  `)

  const bigRow = `| A |\n| --- |\n| ${'y'.repeat(4100)} |`
  expect(
    markdownPayloads(bigRow).flatMap((payload) =>
      'components' in payload
        ? payload.components.flatMap((container) =>
            container.type === ComponentType.Container
              ? container.components.map((child) => (child.type === ComponentType.TextDisplay ? child.content.length : child.type))
              : [],
          )
        : [],
    ),
  ).toMatchInlineSnapshot(`
    [
      4000,
      106,
    ]
  `)

  expect(markdownPayloads('<callout accent="#ef4444"></callout>')).toMatchInlineSnapshot(`[]`)
})

test('blank blockquote lines are removed so Discord keeps one quote', () => {
  const text = '**1. To a@b.com**\n\n> Hi Mohammad,\n>\n> Your subscription is cancelled.\n> \n> Tommy\n\nDone.\n\n> one\n>\n'
  const segments = renderMarkdown(text)
  expect(segments.map((segment) => ('markdown' in segment ? JSON.stringify(segment.markdown.split('\n')) : segment.kind)))
    .toMatchInlineSnapshot(`
      [
        "["**1. To a@b.com**","","> Hi Mohammad,","> Your subscription is cancelled.","> Tommy","","Done.","","> one"]",
      ]
    `)
})

test('model file links use each checkout before Discord packs messages', async ({ onTestFinished }) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kimaki-links-'))
  onTestFinished(() => fs.rmSync(root, { recursive: true, force: true }))
  const git = (cwd: string, ...args: string[]) => promisify(execFile)('git', args, { cwd, timeout: 5_000 })
  const nested = path.join(root, 'std')
  fs.mkdirSync(nested)
  for (const [cwd, remote] of [
    [root, 'git@github.com:org/stone.git'],
    [nested, 'https://github.com/org/law.git'],
  ] as const) {
    await git(cwd, 'init', '-q', '-b', 'feature/docs')
    await git(cwd, 'remote', 'add', 'origin', remote)
  }
  const file = (name: string) => {
    const target = path.join(root, name)
    fs.writeFileSync(target, '')
    return pathToFileURL(target).href
  }
  const agents = file('AGENTS.md')
  const readme = file('std/a #1(é).md')
  const literal = '[example](file:///example)'
  const text = [
    `- **Added [\`AGENTS.md\`](${agents}#L82-L89)** and [docs](https://example.org)`,
    `- [missing](${agents}.missing) [bad](file://host/a) [invalid](file:///%FF)`,
    `- \`${literal}\``,
    '',
    '<callout accent="#fff">',
    '| File |',
    '| --- |',
    `| [README](${readme}#L2) |`,
    '</callout>',
    '```md',
    literal,
    '```',
  ].join('\n')
  expect(segmentPayloads(await renderModelMarkdown(text))).toMatchInlineSnapshot(`
    [
      {
        "content": "- **Added [\`AGENTS.md\`](https://github.com/org/stone/blob/feature/docs/AGENTS.md#L82-L89)** and [docs](https://example.org)
    - missing bad invalid
    - \`[example](file:///example)\`",
      },
      {
        "components": [
          {
            "accent_color": 16777215,
            "components": [
              {
                "content": "**File** [README](https://github.com/org/law/blob/feature/docs/a%20%231%28%C3%A9%29.md#L2)",
                "type": 10,
              },
            ],
            "type": 17,
          },
        ],
        "flags": 32768,
      },
      {
        "content": "\`\`\`md
    [example](file:///example)
    \`\`\`",
      },
    ]
  `)
  await git(nested, 'remote', 'set-url', 'origin', 'ssh://git@github.com/org/other.git')
  await git(nested, 'symbolic-ref', 'HEAD', 'refs/heads/main')
  expect(await renderModelMarkdown(`[a](${readme})`)).toEqual([
    { kind: 'text', markdown: '[a](https://github.com/org/other/blob/main/a%20%231%28%C3%A9%29.md)' },
  ])
  await git(nested, 'remote', 'set-url', 'origin', 'https://example.org/org/other.git')
  expect(await renderModelMarkdown('[notes](file:///missing[1].md) and <file:///missing.md> or file:///missing.md')).toEqual([
    { kind: 'text', markdown: 'notes and missing.md or missing.md' },
  ])
  expect(await renderModelMarkdown(`[README](${readme}) and [unfinished](file:///private/path`)).toEqual([
    { kind: 'text', markdown: 'README and unfinished' },
  ])
})
