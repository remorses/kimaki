// Gateway shards that survive a slow or dead network. discord.js removes the `error` listener
// of a socket it drops, also when that socket still connects or closes. A later error of the
// socket then throws and kills the bot:
//
//   connecting, no Hello in 60s ──▶ dropped ──▶ `ws` handshake timeout ──▶ uncaught error
//
// The handshake timeout is 30s, but it counts idle time, so it can fire after the Hello timeout.
//
// TODO: delete this file, `ws.buildStrategy` in main.ts and the @discordjs/ws and
// @discordjs/collection dependencies once WebSocketShard.destroy() closes a connecting socket
// itself. https://github.com/discordjs/discord.js/issues/11716

import { EventEmitter } from 'node:events'
import { Collection } from '@discordjs/collection'
import {
  managerToFetchingStrategyOptions,
  SimpleContextFetchingStrategy,
  WebSocketShard,
  WebSocketShardEvents,
  type IShardingStrategy,
  type WebSocketManager,
  type WebSocketShardDestroyOptions,
} from '@discordjs/ws'
import type { GatewaySendPayload } from 'discord-api-types/v10'
import type { WebSocket } from 'ws'

import { createLogger } from './logger.ts'

const logger = createLogger('GATEWAY')

// Only the `ws` package throws on an unhandled error. Bun uses the global WebSocket, an EventTarget.
function isNodeSocket(value: unknown): value is WebSocket {
  return value instanceof EventEmitter
}

class GatewayShard extends WebSocketShard {
  override destroy(options?: WebSocketShardDestroyOptions): Promise<void> {
    // `connection` is private in the types.
    const socket: unknown = Reflect.get(this, 'connection')
    if (isNodeSocket(socket) && socket.readyState !== socket.CLOSED) {
      socket.on('error', (error) => logger.warn('dropped gateway connection failed', error))
      // The shard opens a new connection; nobody would handle a late open of this one.
      if (socket.readyState === socket.CONNECTING) socket.once('open', () => socket.terminate())
    }
    return super.destroy(options)
  }
}

// SimpleShardingStrategy of @discordjs/ws, which cannot take another shard class.
export class GatewayShardingStrategy implements IShardingStrategy {
  readonly #manager: WebSocketManager
  readonly #shards = new Collection<number, GatewayShard>()

  constructor(manager: WebSocketManager) {
    this.#manager = manager
  }

  async spawn(shardIds: number[]) {
    const options = await managerToFetchingStrategyOptions(this.#manager)
    for (const shardId of shardIds) {
      const shard = new GatewayShard(new SimpleContextFetchingStrategy(this.#manager, options), shardId)
      for (const event of Object.values(WebSocketShardEvents)) {
        shard.on(event, (payload: object) => this.#manager.emit(event, { ...payload, shardId }))
      }
      this.#shards.set(shardId, shard)
    }
  }

  async connect() {
    await Promise.all(this.#shards.map((shard) => shard.connect()))
  }

  async destroy(options?: Omit<WebSocketShardDestroyOptions, 'recover'>) {
    await Promise.all(this.#shards.map((shard) => shard.destroy(options)))
    this.#shards.clear()
  }

  async send(shardId: number, payload: GatewaySendPayload) {
    const shard = this.#shards.get(shardId)
    // The manager API reports failures by rejecting.
    if (!shard) throw new RangeError(`Shard ${shardId} not found`)
    await shard.send(payload)
  }

  async fetchStatus() {
    return this.#shards.mapValues((shard) => shard.status)
  }
}
