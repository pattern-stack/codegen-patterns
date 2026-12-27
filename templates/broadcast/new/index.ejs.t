---
to: src/infrastructure/broadcast/index.ts
force: true
---
<%- typeof generatedBanner !== 'undefined' ? generatedBanner : '' %>
// Interfaces
export type { BroadcastBackend, BroadcastHandler } from './broadcast-backend.interface'
export { BROADCAST_BACKEND } from './broadcast-backend.interface'
export type { BroadcastAccess } from './broadcast-access.interface'
export { BROADCAST_ACCESS } from './broadcast-access.interface'

// Backends
export { MemoryBroadcastBackend } from './memory-broadcast.backend'
export { WebSocketBroadcastBackend } from './websocket-broadcast.backend'

// Channel API
export { Channel, ChannelFactory, Channels } from './channel'
export type { ChannelName } from './channel'

// Bridge
export { BroadcastBridgeListener } from './broadcast-bridge.listener'

// Module
export { BroadcastModule } from './broadcast.module'
