// A stdio MCP server with one event type (MCP Events beta, SEP-3415): the first stream of each
// project gets one `issue.alert`, once the file `after` exists (a test decides when). Raw JSON-RPC: the SDK has no server side for it yet.
import fs from 'node:fs'
import readline from 'node:readline'
import { setTimeout as sleep } from 'node:timers/promises'

const send = (message: object) => process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`)
const sent = new Set<string>()

const ALERTS: Record<string, object> = {
  default: { title: 'TypeError: x is undefined', stack: 'at checkout.ts:12' },
  // Recorded from Strada.
  'strada-website': {
    title: 'Regression: TypeError is back',
    org: 'Personal',
    orgId: '01KPVECMNCQ94HVTE1SJD2DWSX',
    project: 'strada-website',
    investigate: 'strada issues view bb59ffa8a4e30b2a21d7ee902e9503d6 -p strada-website --org 01KPVECMNCQ94HVTE1SJD2DWSX',
    reason: 'regression',
    fingerprint: 'bb59ffa8a4e30b2a21d7ee902e9503d6',
    service: 'strada-website',
    exceptionType: 'TypeError',
    count: 3,
    windowMinutes: 60,
    usualPerHour: 0,
    usersImpacted: 0,
    firstSeenAt: '2026-09-30T13:19:49.512Z',
  },
}

readline.createInterface({ input: process.stdin }).on('line', async (line) => {
  const { id, method, params } = JSON.parse(line)
  if (id === undefined) return
  const reply = (result: object) => send({ id, result: { resultType: 'complete', ...result } })
  const notify = (type: string, params: object) =>
    send({ method: `notifications/events/${type}`, params: { ...params, _meta: { 'io.modelcontextprotocol/subscriptionId': id } } })
  switch (method) {
    case 'server/discover':
      return reply({
        _meta: { 'io.modelcontextprotocol/serverInfo': { name: 'errors', version: '1.0.0' } },
        supportedVersions: ['2026-07-28'],
        capabilities: { extensions: { 'io.modelcontextprotocol/events': {} } },
      })
    case 'events/list':
      return reply({ events: [{ name: 'issue.alert', description: 'A new error', delivery: ['push'], inputSchema: { type: 'object' }, payloadSchema: { type: 'object' } }] })
    case 'events/stream': {
      const project = params.arguments?.project ?? 'default'
      notify('active', { cursor: null, heartbeatMs: 30_000 })
      if (sent.has(project)) return
      sent.add(project)
      while (params.arguments?.after && !fs.existsSync(params.arguments.after)) await sleep(20)
      return notify('event', {
        eventId: `alert-${project}`,
        name: 'issue.alert',
        timestamp: '2026-12-26T10:00:00Z',
        data: ALERTS[project],
        cursor: null,
      })
    }
    default:
      return send({ id, error: { code: -32601, message: `Method not found: ${method}` } })
  }
})
