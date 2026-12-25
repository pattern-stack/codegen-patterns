<!-- managed by @pattern-stack/codegen — re-run `codegen skills install` to refresh. Edit the package source, not this vendored copy. -->

# Broadcast: events to browsers over a WebSocket

`broadcast new` generates a Socket.IO gateway, a memory backend for tests, and a listener that forwards your domain
events, into `src/infrastructure/broadcast/`. It is a Nest output. It is not a `subsystem install`; run its template:

```bash
bun add @nestjs/websockets@^10 @nestjs/platform-socket.io@^10 socket.io@^4 @nestjs/event-emitter@^2
HYGEN_TMPLS=node_modules/@pattern-stack/codegen/templates bunx --bun hygen broadcast new --yaml broadcast.yaml
```

**`entity new` stops with "anybody can join any channel with this broadcast gateway"?** The app's gateway is from an older version, which
asked nobody. If somebody wrote or changed that file by hand, move their version to another file name first. Then run the command above again, with the same `--yaml`: it writes over the old files. Then do the next section. Never add
`broadcast-access.interface.ts` by hand to get past it: the gateway beside it still lets everybody in. A gateway under another file name isn't looked at.

## Say who may join a channel

A socket joins nothing until your app says it may. The app does not start until `AppModule` provides both answers:

| Token | Port | Question |
|---|---|---|
| `AUTH_USER_CONTEXT` | `IUserContext` | Who is connecting? The same one your HTTP routes use. |
| `BROADCAST_ACCESS` | `BroadcastAccess` | May they join this channel? |

```ts
import { Inject, Injectable, Module } from '@nestjs/common';
import { EventEmitterModule, OnEvent } from '@nestjs/event-emitter';
import { AUTH_USER_CONTEXT } from '@pattern-stack/codegen/runtime/constants/tokens'; // vendored: @shared/constants/tokens
import type { RequesterContext } from '@pattern-stack/codegen/runtime/base-classes/tenant-context'; // vendored: @shared/base-classes/tenant-context
import { AppUserContext } from './auth/app-user-context'; // yours: the IUserContext your HTTP routes use
import {
  BROADCAST_ACCESS,
  BROADCAST_BACKEND,
  BroadcastModule,
  type BroadcastAccess,
  type BroadcastBackend,
} from './infrastructure/broadcast';

// Channels are `<topic>:<tenant id>`, and a caller joins its own tenant's.
@Injectable()
export class TenantChannels implements BroadcastAccess {
  async mayJoin(requester: RequesterContext, channel: string): Promise<boolean> {
    const [, tenantId] = channel.split(':');
    return tenantId !== undefined && tenantId === requester.tenantId;
  }
}

// Your own listener: it sends each event to its tenant's channel.
@Injectable()
export class OrderBroadcast {
  constructor(@Inject(BROADCAST_BACKEND) private readonly backend: BroadcastBackend) {}

  @OnEvent('order.placed')
  async placed(event: { orderId: string; tenantId: string }): Promise<void> {
    await this.backend.broadcast(`orders:${event.tenantId}`, 'order.placed', { orderId: event.orderId });
  }
}

@Module({
  // Beside your DatabaseModule and ...GENERATED_MODULES, which the gateway needs. Without EventEmitterModule no listener hears an event.
  imports: [EventEmitterModule.forRoot(), BroadcastModule],
  providers: [
    { provide: AUTH_USER_CONTEXT, useClass: AppUserContext },
    { provide: BROADCAST_ACCESS, useClass: TenantChannels },
    OrderBroadcast,
  ],
})
export class AppModule {}
```

- `mayJoin` runs as the caller, so a repository it reads is scoped as on an HTTP request. To gate a channel on one row,
  read the row and answer whether it was found.
- It is asked once for each name in a `subscribe`. Only `true` lets the caller in.
- It can ask for a permission: `new Access<Permission>().allows('order.read')`. The caller has what their roles grant, as on
  an HTTP request. With `require`, whoever doesn't hold it is refused like anybody else.
- Nobody signed in is refused before it is asked. An API key that names a role and no person is asked about: check
  `requester.userId` if a channel is for people.

## Connect a client

```ts
import { io, type Socket } from 'socket.io-client';

export function watchOrders(url: string, token: string, tenantId: string): Socket {
  const socket = io(url, { path: '/ws/broadcast', extraHeaders: { authorization: `Bearer ${token}` } });
  // On every connect: a reconnect is a new socket, and starts in no channel.
  socket.on('connect', () => socket.emit('subscribe', { channels: [`orders:${tenantId}`] }));
  socket.on('broadcast', ({ channel, event, payload }) => console.log(channel, event, payload));
  socket.on('exception', (error) => console.warn('refused:', error.message));
  return socket;
}
```

- `path` is `websocket.path` in `broadcast.yaml`, `/ws/broadcast` unless you set it.
- One refused channel refuses the whole `subscribe`, and the message is the same whether or not the channel exists.
- To leave, `socket.emit('unsubscribe', { channels: [...] })`.

## Non-obvious rules

- **The generated listener's channels are shared by every tenant.** It sends all `session` events on `session`. In an
  app with tenants, answer no for those names, as `TenantChannels` does, and publish from your own listener.
- **`IUserContext` gets the raw handshake request:** its headers and cookies, with no Express session on it. A browser
  drops `extraHeaders` when `transports` is only `['websocket']`, and Socket.IO's own `auth` option is not a header.
- **Signing in with cookies? Set `SameSite`.** The gateway's `cors` setting does not stop another site's page from
  opening a WebSocket.
- **Losing access does not close a channel already joined.** `mayJoin` is asked only on `subscribe`, and the generated
  backend has no way to remove one socket. It stays until the client leaves or disconnects.
- `backend.subscribe(channel, handler)` is your own server code and is not checked.
