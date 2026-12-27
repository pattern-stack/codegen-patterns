---
to: src/infrastructure/broadcast/broadcast.module.ts
force: true
---
<%- typeof generatedBanner !== 'undefined' ? generatedBanner : '' %>
import { Module } from '@nestjs/common'
import { WebSocketBroadcastBackend } from './websocket-broadcast.backend'
import { MemoryBroadcastBackend } from './memory-broadcast.backend'
import { BroadcastBridgeListener } from './broadcast-bridge.listener'
import { BROADCAST_BACKEND } from './broadcast-backend.interface'

/**
 * Broadcast module providing WebSocket-based real-time event broadcasting.
 *
 * This module:
 * - Exposes a WebSocket gateway at <%= websocketPath %> for client connections
 * - Bridges domain events (from EventEmitter2) to WebSocket clients
 * - Forwards them on channels every tenant shares: <%= channelNames.join(', ') %>
 *
 * Usage (the app does not start without both providers):
 * ```typescript
 * @Module({
 *   imports: [EventEmitterModule.forRoot(), BroadcastModule], // no listener hears an event without the first
 *   providers: [
 *     { provide: AUTH_USER_CONTEXT, useClass: AppUserContext }, // who is connecting
 *     { provide: BROADCAST_ACCESS, useClass: TenantChannels }, // which channels they may join
 *   ],
 * })
 * export class AppModule {}
 * ```
 *
 * Client protocol:
 * ```
 * // Subscribe to channels, on every connect
 * socket.emit('subscribe', { channels: ['orders:acme'] })
 *
 * // Refused: one channel you may not join refuses the whole list
 * socket.on('exception', (error) => console.log(error.message))
 *
 * // Receive broadcasts
 * socket.on('broadcast', (msg) => {
 *   console.log(msg.channel, msg.event, msg.payload)
 * })
 *
 * // Unsubscribe
 * socket.emit('unsubscribe', { channels: ['orders:acme'] })
 * ```
 */
@Module({
  providers: [
    WebSocketBroadcastBackend,
    MemoryBroadcastBackend,
    BroadcastBridgeListener,
    {
      provide: BROADCAST_BACKEND,
      useExisting: WebSocketBroadcastBackend,
    },
  ],
  exports: [
    WebSocketBroadcastBackend,
    MemoryBroadcastBackend,
    BROADCAST_BACKEND,
  ],
})
export class BroadcastModule {}
