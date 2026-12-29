---
to: src/infrastructure/broadcast/websocket-broadcast.backend.ts
force: true
---
<%- typeof generatedBanner !== 'undefined' ? generatedBanner : '' %>
import { Inject, Injectable, Logger, type OnModuleInit } from '@nestjs/common'
import { ModuleRef } from '@nestjs/core'
import {
  WebSocketGateway,
  WebSocketServer,
  SubscribeMessage,
  OnGatewayConnection,
  OnGatewayDisconnect,
  ConnectedSocket,
  MessageBody,
  WsException,
} from '@nestjs/websockets'
import type { Server, Socket } from 'socket.io'
import type { GrantResolver } from '<%= accessImport %>'
import { namesNobody } from '<%= tenantContextImport %>'
import { ACCESS, AUTH_USER_CONTEXT, REQUESTER_OF } from '<%= tokensImport %>'
import { statusOf } from '<%= errorsImport %>'
import { crashLine } from '<%= databaseStepsImport %>'
import type { RequesterOf } from '<%= nestAccessImport %>'
import { BROADCAST_ACCESS, type BroadcastAccess } from './broadcast-access.interface'
import type {
  BroadcastBackend,
  BroadcastHandler,
} from './broadcast-backend.interface'

interface SubscribePayload {
  channels: string[]
}

interface UnsubscribePayload {
  channels: string[]
}

interface BroadcastMessage {
  channel: string
  event: string
  payload: Record<string, unknown>
}

const ACCESS_REQUIRED = `[broadcast] Not starting: the app must say who is connecting and which channels they may join.
Provide both in your AppModule:
  { provide: AUTH_USER_CONTEXT, useClass: YourUserContext }  // IUserContext, the one your HTTP routes use
  { provide: BROADCAST_ACCESS, useClass: YourChannelAccess } // BroadcastAccess: async mayJoin(requester, channel) => boolean
There is an example in broadcast-access.interface.ts.`

/**
 * WebSocket-based broadcast backend using Socket.IO.
 * Clients connect and subscribe to channels to receive real-time domain events. `BroadcastAccess` decides which
 * channels a client may join; a refusal arrives as Nest's `exception` event.
 *
 * Protocol:
 *   Client → Server: 'subscribe' { "channels": ["orders:acme"] }
 *   Client → Server: 'unsubscribe' { "channels": ["orders:acme"] }
 *   Server → Client: 'broadcast' { "channel": "orders:acme", "event": "order.placed", "payload": {...} }
 */
@Injectable()
@WebSocketGateway({
  path: '<%= websocketPath %>',
  cors: {
    origin: '<%= corsOrigin %>',
    credentials: <%= corsCredentials %>,
  },
})
export class WebSocketBroadcastBackend
  implements BroadcastBackend, OnModuleInit, OnGatewayConnection, OnGatewayDisconnect
{
  private readonly logger = new Logger(WebSocketBroadcastBackend.name)

  @WebSocketServer()
  private server!: Server

  /** channel -> set of subscribed sockets */
  private channelSubscribers = new Map<string, Set<Socket>>()

  /** socket -> set of channels subscribed to */
  private socketChannels = new Map<Socket, Set<string>>()

  /** socket -> the names left in each `subscribe` the app is still deciding */
  private undecided = new Map<Socket, Set<Set<string>>>()

  /** server-side handlers for channels */
  private handlers = new Map<string, Set<BroadcastHandler>>()

  private closed = false

  readonly supportsPush = true

  private channelAccess!: BroadcastAccess

  constructor(
    @Inject(ModuleRef) private readonly moduleRef: ModuleRef,
    @Inject(REQUESTER_OF) private readonly requesterOf: RequesterOf,
    @Inject(ACCESS) private readonly access: GrantResolver,
  ) {}

  /** Looked up across the whole app, so AppModule can provide them; the app does not start without them. */
  onModuleInit(): void {
    const find = <T>(token: symbol): T => {
      const bound = this.moduleRef.get<T>(token, { strict: false })
      if (!bound) throw new Error(`${String(token)} is bound to ${bound}`)
      return bound
    }
    try {
      find(AUTH_USER_CONTEXT)
      this.channelAccess = find<BroadcastAccess>(BROADCAST_ACCESS)
    } catch (cause) {
      throw new Error(`${ACCESS_REQUIRED}\n${cause}`, { cause })
    }
  }

  handleConnection(client: Socket): void {
    this.logger.log(`Client connected: ${client.id}`)
    this.socketChannels.set(client, new Set())
    this.undecided.set(client, new Set())
  }

  handleDisconnect(client: Socket): void {
    this.logger.log(`Client disconnected: ${client.id}`)

    // Remove client from all channel subscriptions
    const channels = this.socketChannels.get(client)
    if (channels) {
      for (const channel of channels) {
        const subscribers = this.channelSubscribers.get(channel)
        if (subscribers) {
          subscribers.delete(client)
          if (subscribers.size === 0) {
            this.channelSubscribers.delete(channel)
          }
        }
      }
    }
    this.socketChannels.delete(client)

    // Emptied, so the app is asked nothing more and nothing is joined
    for (const wanted of this.undecided.get(client) ?? []) wanted.clear()
    this.undecided.delete(client)
  }

  @SubscribeMessage('subscribe')
  async handleSubscribe(
    @ConnectedSocket() client: Socket,
    @MessageBody() data: SubscribePayload,
  ): Promise<{ subscribed: string[] }> {
    const undecided = this.undecided.get(client)
    if (!undecided) return { subscribed: [] } // already gone

    // Each name once. Unsubscribing or disconnecting takes a name out while the app is still deciding.
    const wanted = new Set(
      (data?.channels ?? []).filter((channel) => typeof channel === 'string' && channel.length > 0),
    )
    undecided.add(wanted)
    try {
      await this.assertMayJoin(client, wanted)
    } finally {
      undecided.delete(wanted)
    }

    for (const channel of wanted) {
      // Add to channel subscribers
      let subscribers = this.channelSubscribers.get(channel)
      if (!subscribers) {
        subscribers = new Set()
        this.channelSubscribers.set(channel, subscribers)
      }
      subscribers.add(client)

      // Track which channels this socket is subscribed to
      const socketChans = this.socketChannels.get(client)
      if (socketChans) {
        socketChans.add(channel)
      }

      this.logger.debug(`Client ${client.id} subscribed to channel: ${channel}`)
    }

    return { subscribed: [...wanted] }
  }

  /** Refuses unless the caller may join everything still `wanted`; a refusal never says whether a channel exists. */
  private async assertMayJoin(client: Socket, wanted: Set<string>): Promise<void> {
    // Asked for each message, as an HTTP request is asked for each request, and answered the same way
    const requester = await this.requesterOf(client.request)
    const nobody = namesNobody(requester)

    // A name taken out of the set is never reached
    for (const channel of wanted) {
      let allowed: boolean | undefined
      try {
        allowed = !nobody && (await this.access.runAs(requester, () => this.channelAccess.mayJoin(requester, channel)))
      } catch (error) {
        // A permission `mayJoin` requires and the caller doesn't hold (401, 403) is a no. An error about a name already
        // taken out no longer matters, as a refusal does not
        const refused = [401, 403].includes(statusOf(error) ?? 0)
        if (wanted.has(channel) && !refused) throw error
        if (refused) allowed = false
        this.logger.debug(`Client ${client.id} does not join channel ${channel}: ${error}`)
      }
      if (allowed !== true && wanted.has(channel)) {
        throw new WsException(`You may not join channel "${channel}"`)
      }
    }
  }

  @SubscribeMessage('unsubscribe')
  handleUnsubscribe(
    @ConnectedSocket() client: Socket,
    @MessageBody() data: UnsubscribePayload,
  ): { unsubscribed: string[] } {
    const channels = data?.channels ?? []
    const unsubscribedChannels: string[] = []

    for (const channel of channels) {
      if (typeof channel !== 'string' || channel.length === 0) {
        continue
      }

      // Remove from channel subscribers
      const subscribers = this.channelSubscribers.get(channel)
      if (subscribers) {
        subscribers.delete(client)
        if (subscribers.size === 0) {
          this.channelSubscribers.delete(channel)
        }
      }

      // Remove from what the app is still deciding
      for (const wanted of this.undecided.get(client) ?? []) wanted.delete(channel)

      // Remove from socket's channel list
      const socketChans = this.socketChannels.get(client)
      if (socketChans) {
        socketChans.delete(channel)
      }

      unsubscribedChannels.push(channel)
      this.logger.debug(
        `Client ${client.id} unsubscribed from channel: ${channel}`,
      )
    }

    return { unsubscribed: unsubscribedChannels }
  }

  async broadcast(
    channel: string,
    eventType: string,
    payload: Record<string, unknown>,
  ): Promise<void> {
    if (this.closed) {
      throw new Error('Broadcast backend is closed')
    }

    const message: BroadcastMessage = {
      channel,
      event: eventType,
      payload,
    }

    // Send to WebSocket clients
    const subscribers = this.channelSubscribers.get(channel)
    if (subscribers && subscribers.size > 0) {
      for (const socket of subscribers) {
        socket.emit('broadcast', message)
      }
      this.logger.debug(
        `Broadcast to ${subscribers.size} clients on channel "${channel}": ${eventType}`,
      )
    }

    // Call server-side handlers
    const channelHandlers = this.handlers.get(channel)
    if (channelHandlers && channelHandlers.size > 0) {
      const promises = Array.from(channelHandlers).map((handler) =>
        handler(eventType, payload).catch((error) => {
          this.logger.error(crashLine(`Handler error on channel "${channel}"`, error))
        }),
      )
      await Promise.all(promises)
    }
  }

  async subscribe(channel: string, handler: BroadcastHandler): Promise<void> {
    if (this.closed) {
      throw new Error('Broadcast backend is closed')
    }

    let channelHandlers = this.handlers.get(channel)
    if (!channelHandlers) {
      channelHandlers = new Set()
      this.handlers.set(channel, channelHandlers)
    }
    channelHandlers.add(handler)
  }

  async unsubscribe(channel: string): Promise<void> {
    this.handlers.delete(channel)
  }

  async healthCheck(): Promise<boolean> {
    return !this.closed && this.server !== undefined
  }

  async close(): Promise<void> {
    this.closed = true

    // Disconnect all clients
    for (const socket of this.socketChannels.keys()) {
      socket.disconnect(true)
    }

    this.channelSubscribers.clear()
    this.socketChannels.clear()
    this.handlers.clear()
  }

  /**
   * Get statistics about current connections (for monitoring)
   */
  getStats(): {
    totalConnections: number
    channelCounts: Record<string, number>
  } {
    const channelCounts: Record<string, number> = {}
    for (const [channel, subscribers] of this.channelSubscribers) {
      channelCounts[channel] = subscribers.size
    }

    return {
      totalConnections: this.socketChannels.size,
      channelCounts,
    }
  }
}
