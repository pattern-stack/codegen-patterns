# BCAST-1: a socket joins a channel only when the app says it may

**Status:** Implemented. **Governed by:** ADR-043 (closed by default; one way to say who is calling)

## The problem

`broadcast new` generates a Socket.IO gateway whose `subscribe` handler adds any socket to any channel it names. It
never asks who is connecting. A socket with no credentials subscribes to `session`, or to a channel named for another
tenant, and receives every payload sent there. HTTP is closed by default (ADR-043), but Nest does not run the global
`AuthenticatedGuard` on a gateway, so this way in stayed open with auth installed.

## The one port

Who is connecting is already answered by the app's `IUserContext` (`AUTH_USER_CONTEXT`). The gateway asks it, through
the same function the HTTP boundary uses (`REQUESTER_OF` since ACCESS-2b-2), with the handshake request. The new port answers the rest:

```ts
export interface BroadcastAccess {
  mayJoin(requester: RequesterContext, channel: string): Promise<boolean>
}
export const BROADCAST_ACCESS = Symbol('BROADCAST_ACCESS')
```

`mayJoin` runs inside `access.runAs(requester, …)`, so a repository it reads is scoped as it is on an HTTP request, and a
permission it asks for is answered (ACCESS-2b-2). The requester is what `IUserContext` returned, with what their roles grant.

## What refuses, and when

| When | What happens |
|---|---|
| The app starts without `BROADCAST_ACCESS` or `AUTH_USER_CONTEXT`, or with one bound to nothing | It refuses to start (`onModuleInit` throws). The message names both providers and `mayJoin`. There is no default. |
| `subscribe`, and nobody is signed in (`IUserContext` throws, or names neither a user nor a role) | The socket gets Nest's `exception` event. It joins nothing. |
| `subscribe`, and `mayJoin` answers anything but `true` for a channel in the list | The same event. The whole list is refused. |
| `mayJoin` throws a 401 or a 403, as `Access.require` does | The refusal, as for `false`. |
| `mayJoin` throws anything else | Nest's "Internal server error" event. It joins nothing. |

- The refusal repeats the name the client sent, and is the same whether or not that channel exists.
- Nothing joins on connect, and a reconnect is a new socket that must subscribe again, so `subscribe` is the one door.
- Who is calling is worked out again on each `subscribe`, so an expired token joins nothing new.
- `mayJoin` is asked once per name, one at a time. An `unsubscribe` or a disconnect that arrives meanwhile wins: the
  name is not joined, its answer is ignored, and names not yet asked about never are.
- The memory backend has no clients: `subscribe(channel, handler)` on either backend is the app's own code.
- `runtime: package` imports from `@pattern-stack/codegen`; `vendored` from `@shared/*`, with no subsystem installed (ACCESS-2b-2).

## What an upgrading app writes

A class with `mayJoin`, bound in `AppModule` under `BROADCAST_ACCESS`: `consumer-skills/subsystems/broadcast.md`.

## An app that already has a gateway

`broadcast new` writes the gateway into the app, once, and no other command writes it again. The old files import only each other, so after an upgrade they went on
compiling, and any socket went on joining any channel, with nothing said. So `entity validate`, `entity new`, `--dry-run` and `junction new` stop (the one pre-flight,
CLI-2) when `websocket-broadcast.backend.ts` is there and doesn't import `broadcast-access.interface.ts`, or that file is not there:

```
websocket-broadcast.backend.ts — anybody can join any channel with this broadcast gateway as it was generated (src/infrastructure/broadcast/websocket-broadcast.backend.ts), and gets everything
sent there, another tenant's too. It is from before a socket was asked who it is. What to do:
   • if you wrote or changed this file yourself, move your version to another file name first: the next step writes over it
   • run 'HYGEN_TMPLS=node_modules/@pattern-stack/codegen/templates bunx --bun hygen broadcast new --yaml broadcast.yaml': it writes over the old files
   • say who may join: in src/app.module.ts, provide '{ provide: BROADCAST_ACCESS, useClass: YourChannels }', a class whose 'mayJoin(requester, channel)' answers true for a
     channel that caller may join. There is an example in src/infrastructure/broadcast/broadcast-access.interface.ts. The app does not start until this and AUTH_USER_CONTEXT are bound
   • or, if the app doesn't use it any more, delete src/infrastructure/broadcast
```

- The rule is `broadcastGatewayRejections` (`src/cli/shared/broadcast-check.ts`). Both files, and their folder, come from the templates' own `to:`, the only place that says where `broadcast
  new` writes. It looks under the project and, in a monorepo, under the backend's package.
- `--yaml` is the one the old file's banner names. With `runtime: vendored` and no auth subsystem, it says to install that first.
- The new command writes over every file the old one wrote, and adds the port. So the next run passes, and the app then refuses to start until the port is bound.
- It looks at that one file. **A gateway under another name or in another folder isn't looked at,** so an app that moves its own there answers for who may join.
- A gateway the app secured by its own check is stopped too, because nothing in the file says it is safe. Moving it is the way out.

## Not in it

- **The generated bridge is not split by tenant.** It sends every tenant's events on one shared channel per topic
  (`session`), and the events it knows carry no tenant. The port can only let a caller into all of `session` or none of
  it. An app with tenants refuses the shared names and publishes on a channel named for the tenant.
- Losing access does not remove a socket already in a channel. A `subscribe` may carry any number of different names.
- Checking a handshake's `Origin`. Socket.IO's `cors` does not, so cookie sign-in needs `SameSite`.
- Pattern-stack wiring: `broadcast new` has only a Nest output.

## Tests

`src/__tests__/templates/broadcast-access.test.ts`: both runtime modes, over real sockets, with the guide's examples.
`src/__tests__/cli/broadcast-gateway-check.test.ts`: an old gateway stops every command, the printed command is run as printed, and the next run passes over the new files.
