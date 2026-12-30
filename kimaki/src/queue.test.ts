import type { JsonValue, SessionMessageInfo } from '@opencode/client'
import { expect, test } from 'vitest'
import { answersKimaki, formatEcho } from './queue.ts'
import { markdownPayloads } from './markdown/components.ts'

test('echo puts block markdown on the line below the prefix', () => {
  const texts = ['plain text', '# Title', '> quote', '- item', '1. step', '```ts\ncode\n```', '---', '| a | b |', '-# small', 'use #hashtag', '5 > 3', '**bold** start']
  expect(texts.map((text) => formatEcho({ username: 'CLI', text }))).toMatchInlineSnapshot(`
    [
      "-# » **CLI:** plain text",
      "-# » **CLI:**
    -# **Title**",
      "-# » **CLI:**
    -# > quote",
      "-# » **CLI:**
    -# - item",
      "-# » **CLI:**
    -# 1. step",
      "-# » **CLI:**
    \`\`\`ts
    code
    \`\`\`",
      "-# » **CLI:**
    -# ---",
      "-# » **CLI:**
    -# | a | b |",
      "-# » **CLI:**
    -# small",
      "-# » **CLI:** use #hashtag",
      "-# » **CLI:** 5 > 3",
      "-# » **CLI:** **bold** start",
    ]
  `)
})

test('echo is subtext, code blocks stay as they are', () => {
  const text = '## Plan\n\n- read `queue.ts`\n- run tests\n\n> quoted\n>\n> second\n\n```ts\nconst a = 1\n\nconst b = 2\n```\n-# already small\nlast line'
  expect('\n' + formatEcho({ username: 'CLI', text })).toMatchInlineSnapshot(`
    "
    -# » **CLI:**
    -# **Plan**
    -# - read \`queue.ts\`
    -# - run tests
    -# > quoted
    -# > second
    \`\`\`ts
    const a = 1

    const b = 2
    \`\`\`
    -# already small
    -# last line"
  `)
})

test('long subtext echo splits into messages that keep subtext on every line', () => {
  const text = Array.from({ length: 120 }, (_, index) => `line ${index} of a long prompt sent from the CLI`).join('\n')
  const payloads = markdownPayloads(formatEcho({ username: 'CLI', text }))
  const lines = payloads.flatMap((payload) => String(Reflect.get(payload, 'content') ?? 'not text').split('\n'))
  expect(payloads.length).toBeGreaterThan(1)
  expect(lines.filter((line) => line !== '' && !line.startsWith('-# '))).toEqual([])
})

test('a run answers Kimaki when its latest real prompt came from Kimaki', () => {
  const message = (created: number, metadata?: Record<string, JsonValue>) => ({ id: `msg_${created}`, type: 'user' as const, text: 'hi', time: { created }, metadata })
  const kimaki = (created: number, extra = {}) => message(created, { discord: { messageId: '1' }, ...extra })
  const answers = (prompts: SessionMessageInfo[], commandAt: number | null = null) => answersKimaki({ prompts, idle: 100, commandAt })
  expect({
    kimakiAfterTui: answers([kimaki(20), message(10)]),
    tuiAfterKimaki: answers([message(20), kimaki(10)]),
    otherMetadata: answers([message(20, { source: 'app' })]),
    noPrompt: answers([]),
    // Delivered after the run ended: it belongs to the next run.
    laterKimaki: answers([kimaki(101), message(20)]),
    laterTui: answers([message(101), kimaki(20)]),
    noteAfterTui: answers([kimaki(30, { note: true }), message(20)]),
    // Its own expanded prompt has no metadata.
    command: answers([message(20)], 20),
    subagentCommandAfterTui: answers([message(20)], 30),
    tuiAfterCommand: answers([message(20)], 10),
  }).toMatchInlineSnapshot(`
    {
      "command": true,
      "kimakiAfterTui": true,
      "laterKimaki": false,
      "laterTui": true,
      "noPrompt": false,
      "noteAfterTui": false,
      "otherMetadata": false,
      "subagentCommandAfterTui": true,
      "tuiAfterCommand": false,
      "tuiAfterKimaki": false,
    }
  `)
})
