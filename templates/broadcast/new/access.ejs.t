---
to: src/infrastructure/broadcast/broadcast-access.interface.ts
force: true
---
<%- typeof generatedBanner !== 'undefined' ? generatedBanner : '' %>
import type { RequesterContext } from '<%= tenantContextImport %>'

/**
 * May this caller join this channel? The app answers; there is no default (BCAST-1).
 *
 * `requester` is what the app's `IUserContext` made of the socket's handshake, the same as on an HTTP request. A caller
 * nobody can identify is refused before this is asked. It runs as that caller, with what their roles grant: a repository it
 * reads is scoped, and `new Access<Permission>().allows('order.read')` answers.
 *
 * The generated channels (`Channels`: <%= channelNames.join(', ') %>) carry every tenant's events, so in an app with tenants answer no for
 * them, as this example does, and publish on channels that name the tenant.
 *
 * @example
 * ```typescript
 * // Channels are `<topic>:<tenant id>`, and a caller joins its own tenant's.
 * @Injectable()
 * export class TenantChannels implements BroadcastAccess {
 *   async mayJoin(requester: RequesterContext, channel: string): Promise<boolean> {
 *     const [, tenantId] = channel.split(':')
 *     return tenantId !== undefined && tenantId === requester.tenantId
 *   }
 * }
 * ```
 */
export interface BroadcastAccess {
  mayJoin(requester: RequesterContext, channel: string): Promise<boolean>
}

export const BROADCAST_ACCESS = Symbol('BROADCAST_ACCESS')
