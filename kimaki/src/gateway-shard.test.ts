// Gateway sockets that discord.js dropped and that fail later. Vitest fails the run on an
// uncaught error, so these tests only check that the shard reconnects.

import { once } from 'node:events'
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import type { Duplex } from 'node:stream'
import { WebSocketManager } from '@discordjs/ws'
import { REST } from 'discord.js'
import { GatewayOpcodes } from 'discord-api-types/v10'
import { expect, onTestFinished, test, vi } from 'vitest'
import { WebSocketServer } from 'ws'

import { GatewayShardingStrategy } from './gateway-shard.ts'

// REST and gateway on one port. `onUpgrade` gets every connection attempt; ignoring one leaves it connecting.
async function connectShard({ helloTimeout, handshakeTimeout, onUpgrade }: {
  helloTimeout: number
  handshakeTimeout: number
  onUpgrade: (upgrade: { attempt: number; request: http.IncomingMessage; socket: Duplex; head: Buffer }) => void
}) {
  const gateway = { attempts: 0 }
  const server = http.createServer((_request, response) => {
    response.setHeader('content-type', 'application/json')
    response.end(JSON.stringify({
      url: `ws://127.0.0.1:${port}`,
      shards: 1,
      session_start_limit: { total: 1000, remaining: 1000, reset_after: 0, max_concurrency: 1 },
    }))
  })
  server.on('upgrade', (request, socket, head) => onUpgrade({ attempt: ++gateway.attempts, request, socket, head }))
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const { port } = server.address() as AddressInfo
  const manager = new WebSocketManager({
    token: 'token',
    intents: 0,
    rest: new REST({ api: `http://127.0.0.1:${port}` }).setToken('token'),
    helloTimeout,
    handshakeTimeout,
    buildStrategy: (manager) => new GatewayShardingStrategy(manager),
  })
  onTestFinished(async () => {
    await manager.destroy()
    server.close()
  })
  // Never settles: no shard gets ready.
  void manager.connect().catch(() => undefined)
  return gateway
}

test('a handshake that times out after the shard dropped the socket is not an uncaught error', async () => {
  const gateway = await connectShard({ helloTimeout: 50, handshakeTimeout: 100, onUpgrade: () => undefined })
  // The third attempt starts after the first two sockets timed out.
  await vi.waitFor(() => expect(gateway.attempts).toBeGreaterThanOrEqual(3), { timeout: 5_000, interval: 20 })
})

test('a broken frame on a socket that is closing is not an uncaught error', async () => {
  const wss = new WebSocketServer({ noServer: true })
  const gateway = await connectShard({
    helloTimeout: 5_000,
    handshakeTimeout: 5_000,
    onUpgrade: ({ attempt, request, socket, head }) => {
      if (attempt > 1) return
      wss.handleUpgrade(request, socket, head, (client) => {
        client.send(JSON.stringify({ op: GatewayOpcodes.Hello, d: { heartbeat_interval: 40_000 } }))
        // Identify: ask for a reconnect while the shard waits for Ready, which destroys the shard twice.
        client.once('message', () => {
          client.send(JSON.stringify({ op: GatewayOpcodes.Reconnect, d: null }))
          // Unread close frame: the shard's socket stays closing until the frame with invalid RSV bits.
          socket.pause()
          setTimeout(() => socket.write(Buffer.from([0xf0, 0x00])), 50)
        })
      })
    },
  })
  await vi.waitFor(() => expect(gateway.attempts).toBe(2), { timeout: 5_000, interval: 20 })
})
