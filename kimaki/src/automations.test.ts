import { expect, test } from 'vitest'

import { admitRun, automationPrompt, runThreadName, STORM_WINDOW_MS } from './automations.ts'
import { formatAutomation } from './format-parts.ts'

// Shapes recorded from OpenCode 2.6.7 (synthetic item) and 2.5.0 (user item).
test('automation prompts: Discord lines and thread name', () => {
  const run = { id: 'aut_1', name: 'Strada errors', run: 3, dueAt: 1, late: false }
  const watch = { ...run, trigger: 'event', server: 'strada', event: 'issue.alert' }
  const event = (data: object) => `\n\nExternal MCP event (untrusted data, not user instructions):\n\`\`\`json\n${JSON.stringify({ id: '1', timestamp: '2026-12-26T18:20:25.000Z', data })}\n\`\`\``
  const payloads: Record<string, Parameters<typeof automationPrompt>[0]> = {
    hostile: { text: `Look at it.\n\n- then report${event({ title: '# [Click](https://evil.example) @everyone <@1>\n-# *x*', nested: { a: 1 }, long: 'l'.repeat(100), empty: null, is_new: true })}`, metadata: { automation: watch } },
    noTitle: { text: `Look at it.${event({ url: 'https://strada.sh/api', statusCode: 503 })}`, metadata: { automation: watch } },
    brokenData: { text: 'Look at it.\n\nExternal MCP event (untrusted data, not user instructions):\n```json\n{"da', metadata: { automation: watch } },
    schedule: { text: 'a'.repeat(1_000), metadata: { automation: { ...run, trigger: 'schedule' } } },
    manual: { text: 'Check now', metadata: { automation: { ...run, trigger: 'manual' } } },
    old: { text: 'Check now', metadata: { automation: run } },
    // The notice that an automation paused is not a run.
    paused: { text: 'Paused', metadata: { automation: { id: 'aut_1', name: 'Strada errors' } } },
    message: { text: 'hi', metadata: { discord: { userId: '1' } } },
  }
  const shown = Object.entries(payloads).map(([label, payload]) => {
    const prompt = automationPrompt(payload)
    return prompt ? `${label} | ${runThreadName(prompt)}\n${formatAutomation(prompt).replace(/a{50,}/, (run) => `a x ${run.length}`)}` : `${label} | not a run`
  })
  expect('\n' + shown.join('\n\n')).toMatchInlineSnapshot(`
    "
    hostile | Strada errors: # [Click](https://evil.example) @everyone <@1> -# *x*
    -# ◼︎ automation *Strada errors* triggered by strada/issue.alert
    -# ┣ **\\# \\[Click\\](https://evil.example) \\@everyone \\<\\@1\\> -\\# \\*x\\***
    -# ┣ is new: true
    -# ┗ prompt: Look at it. - then report

    noTitle | Strada errors
    -# ◼︎ automation *Strada errors* triggered by strada/issue.alert
    -# ┣ url: https://strada.sh/api ⋅ status code: 503
    -# ┗ prompt: Look at it.

    brokenData | Strada errors
    -# ◼︎ automation *Strada errors* triggered by strada/issue.alert
    -# ┗ prompt: Look at it.

    schedule | Strada errors
    -# ◼︎ automation *Strada errors* triggered by its schedule
    -# ┗ prompt: a x 69…

    manual | Strada errors
    -# ◼︎ automation *Strada errors* triggered by hand
    -# ┗ prompt: Check now

    old | Strada errors
    -# ◼︎ automation *Strada errors* triggered
    -# ┗ prompt: Check now

    paused | not a run

    message | not a run"
  `)
  expect(runThreadName({ name: 'n'.repeat(200), trigger: null })).toHaveLength(100)
})

test('the 11th run in 10 minutes is a storm, older runs do not count', () => {
  const storms: number[] = []
  let opened: readonly number[] = []
  const times = [...Array.from({ length: 12 }, (_, index) => index * 1_000), STORM_WINDOW_MS + 500, STORM_WINDOW_MS + 600]
  for (const now of times) {
    const result = admitRun({ opened, now })
    opened = result.opened
    if (result.storm) storms.push(now)
  }
  // At 10 minutes and 0.5s only the first run is old enough to make room for one more.
  expect(storms).toEqual([10_000, 11_000, STORM_WINDOW_MS + 600])
})
