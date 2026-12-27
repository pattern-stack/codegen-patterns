# ACCESS-2b-2 — a request is somebody or nobody

**Status:** built, 23 December 2026. Where the code differs from the reviewed spec: "What building it changed", below
**Depends on:** ACCESS-2b-1 (`runAs`, `systemActor`), WAYS-1 (`resolveRequester`, `requesterStep`), ADR-043 (the Nest guard
and `@Public()`)
**Sits on, besides ACCESS-2b-1:** USER-1 (a user-tracked row is read as its user, or refused), AUTH-1 (#1017: only the
browser that started an OAuth connect can finish it) and BCAST-1 (a socket joins a broadcast channel only when the app says
it may). Each changes files this step changes
**Next:** ACCESS-2c (every service checks, and coverage becomes an error). Both halves have landed: `ACCESS-2c-1.md`, `ACCESS-2c-2.md`

## What this step does

Every HTTP request, on Nest and on Hono, runs as whoever signed in, with their grants, or as **nobody**, which is now said
rather than left out. After it, every way in carries an actor.

It changes who is asking, not who may. The answers that change are the ones that were a crash, or named the wrong side,
because nobody had said who was asking.

## Today

| Way in | What happens today | Where |
|---|---|---|
| Nest HTTP, auth wired | The requester is set as `IUserContext` returns it, with no grants, so asking for a permission is a 500. When nobody is signed in, the request goes on with **no** requester | `auth/middleware/requester-context.ts` |
| Nest HTTP, a vendored app without `project upgrade-auth` | Nothing sets a requester. The scaffold's `main.ts` has only a comment | `init-scaffold.ts`: `mainTsContent` |
| Hono, a port or identity | Resolved, with grants, on every route that runs a command. A route the author mounts has no requester | `http/hono.ts`: `requesterStep` |
| Hono, neither | Commands run with no requester | `http/hono.ts`: `noRequesterStep` |
| The code that finds out who is asking | No requester, on both. So a sign-in that reads an API key from a user-tracked entity is refused, since USER-1 | `principalOf`, `IUserContext`, an app's own port |
| The OAuth callback (Nest) | A public route, for the browser that started the connect (AUTH-1). It saves the connection for the person its state names: as whoever is signed in, or, with nobody signed in, as that person, by their id alone (USER-1) | `auth/controllers/auth.controller.ts` |
| A socket on the generated broadcast gateway (Nest) | Each `subscribe` asks the app's `IUserContext` who the handshake is from, and runs the app's `mayJoin` as them, **with no grants** (BCAST-1). So a `mayJoin` that asks for a permission throws `MissingGrantsError`, and nobody joins | `broadcast/new/websocket-backend.ejs.t`: `assertMayJoin` |

## Who is asking

`tenant-context.ts` gains the requester of a request nobody signed:

```ts
/** Nobody is signed in: somebody looked. It holds nothing and names nobody. */
export const NOBODY: RequesterContext = { roles: [], grants: new Map() };
/** Run the rest of a request as whoever it is from. Where a request arrives, inside `withNoRequester`: its context may be another's. */
export function enterRequest<T>(requester: RequesterContext, fn: () => PromiseLike<T> | T): Promise<T>;
```

Its grants are there and empty, so `allows` says no and `require` is a 401 without anybody resolving them.

**Finding out who is asking is the app's own work.** On both targets that code runs as `systemActor(undefined)`: a sign-in
may read a user-tracked entity, whoever's rows. It is in no tenant, so a tenant-scoped one throws: it is read inside `withTenantScope`, or
`withAllTenants` when the key says the tenant, and the answer is built after that call. It is one function, `signedIn(access,
lookUp)` in `runtime/requester.ts`, entered fresh, whatever context the request started in. ACCESS-2b-1 already does this for
identity's membership lookup.

**What a sign-in returns is never the app itself.** The role `system` grants something only to an actor `systemActor(…)`
made: `withGrants` goes by the mark that function leaves (`isTheAppItself`, ACCESS-2b-1), not by a role's name and not by
`kind`. So the lookup holds what `system` is granted, because the HTTP layer runs it as that actor, and the requester it
hands back does not: with the role `system` or `kind: 'system'` copied from a token, it holds nothing from either, and that
is logged.

**One copy would beat the mark, and only from this step on.** The sign-in now runs as the app's own actor, and a spread keeps
the mark. So `{ ...requireRequester(), userId, roles }`, returned from a port, would be the app itself with a person's name on
it (tried: it holds all that `system` holds, and reads every user's rows). **A sign-in's answer is
copied field by field, and only what a sign-in may say comes through**, in one function both targets use, marked or not (`fromSignIn`, called by
`signedIn`): `resolveRequester` on Hono, and Nest's boundary and `REQUESTER_OF`. The list is a `Record` over the requester's fields, so
a new field doesn't compile until somebody has decided it:

| Field | What comes through |
|---|---|
| `userId` | a person's id; an empty one, or the app's own, names nobody |
| `actedBy` | as said, whoever it names: left out, it would let through what refuses somebody who acts as another; empty says nobody does |
| `organizationId`, `orgUserIds` | as said |
| `tenantId` | as said; a blank one names no tenant, so it is left out, and what is in one answers 400 `workspace_required` |
| `scope` | as said, but `superuser` only from an answer that is no copy of the app's actor: neither its mark nor its `kind`, which is what a copy kept as JSON still has |
| `tenantScope` | never: every tenant's rows is no request's reach |
| `roles` | without `system`. The default role applies only when they are left out, or when the actor's own copy still says `system` and nothing else. `[]` is none, on a copy too, and an untyped `null` is read as `[]` |
| `kind` | anything but `system` |
| `grants` | never: resolved from the roles after this |

The same function refuses a tenant that is one of a run's two words, which `resolveRequester` does since
ACCESS-2b-1.

### Nest: the boundary comes with the generated modules

`AccessModule` (in `GENERATED_MODULES` since ACCESS-2a) installs it, so an app gets it by regenerating and can't forget it:

1. The app's `IUserContext`, when one is bound under `AUTH_USER_CONTEXT`, says who is asking. One that names nobody, or
   throws, means `NOBODY`. What it throws is logged unless it is a 401, so a database outage doesn't look like everybody
   signing out.
2. The rest of the request runs inside `withGrants` of that: the guard, the handler, the exception filter.

**It is installed when the module is constructed**, on the HTTP adapter itself. That is inside `NestFactory.create`, before
any line of `main.ts` after it, so a handler the author mounts there (a tRPC router, a webhook) has the requester, as it
has today with `installRequesterContext`. A middleware of the module's own would run after it (tried: such a handler has no
requester). A test app gets its adapter later, so the module's `configure()` is the fallback. A second step, a middleware of the module's own, asks
again where nobody was found: it comes before the guards, and after a session set up in `main.ts` or in AppModule's own `configure()`. One that
another module sets up comes too late.

- The first request that arrives with a requester already set is logged, once: `app.listen()` was called inside one, or something
  starts requests inside another's context. The requester is dropped (the requester fix, kept).
- `installRequesterContext`, `makeRequesterContextMiddleware`, `resolveRequesterContext`, `resolveUserContext` and the
  `onUnresolved` option are deleted, with `auth/middleware/requester-context.ts`. No unscoped request is left for an option
  to allow.
- **`REQUESTER_OF`**, exported by the module, answers for code that has a request the boundary never saw, such as a socket's
  handshake: `(request: unknown) => Promise<RequesterContext>`, with grants, or `NOBODY`. It is the one function for a Nest
  author with a request in hand, and the generated broadcast gateway is its first caller.
- **The live feeds' route** (`/sync/shape`, SYNC-2) is asked about like any other, on every poll: it is signed in as the other routes are.
- `IUserContext` moves to `runtime/user-context.ts` and `AUTH_USER_CONTEXT` to `constants/tokens.ts`. ADR-043 §3 says an app
  may bind its own without our auth subsystem; a vendored app without it has no file to import them from today. The auth
  entry goes on exporting both, because its controller takes them.
- **`AuthenticatedGuard`** asks `namesNobody`, the rule `require` uses, instead of `userId`: an API key that resolves to a
  role and no person is signed in. Its 401 has Hono's body, and is still a Nest `UnauthorizedException`, so an app without
  `KnownErrorsModule` answers it too.
- **`SignedInGuard`** (`runtime/nest-signed-in.guard.ts`), printed on every generated controller, asks and answers the same, with `AuthModule` or
  without it. It reads what the boundary entered. `@Public()` is there, one definition for both guards.

### The broadcast gateway

`assertMayJoin` calls `resolveRequesterContext`, which this step deletes, so the gateway moves in the same change: it takes
`REQUESTER_OF` and `ACCESS`, asks who `client.request` is from on each `subscribe`, as it does now, and calls the app's
`mayJoin(requester, channel)` inside `access.runAs`. Three things follow:

- **Nobody is refused before `mayJoin` is asked**, as BCAST-1 has it. `REQUESTER_OF` answers `NOBODY` where the old function
  answered nothing, so the gateway asks `namesNobody`; a check for "a requester is there" would let strangers through to
  the app's own code. A key with a role and no person is somebody, as for the guard, and is asked about.
- **A permission `mayJoin` asks for is answered.** With `allows` it returns the answer. With `require` it throws, and a 401 or
  403 thrown there is the same refusal as `false`, not Nest's "Internal server error". Any other error stays that.
- The gateway goes on refusing to start without `AUTH_USER_CONTEXT` and `BROADCAST_ACCESS`.

### Hono

`createApp` resolves who is asking for every request, before any route, and never refuses there: a request the port refuses
goes on as `NOBODY` (`whoIsAsking`). Two checks come before it and refuse without asking: which addresses the app answers at (HONO-2) and the
body limit. The API document and its page come after it, and need nobody. `requesterStep(port, access)`, on every route that runs a command, answers the refusal the port gave,
without asking again; and a requester that names nobody is a 401 there, as it is to Nest's guard. tRPC and MCP are handed the same answer
(`WayInHandler`'s third argument) and take no port. The live feeds' route is mounted before that look-up, because it has a body limit of its own, so there `requesterStep` asks, once, in a request that starts
with no requester. A route the author mounts on the app `createApp` returns has the same requester a Nest one does.
An unknown route is still a 404, and the OpenAPI document is still public.

A port that throws is a 500 on a command's route, as today; on any other route it is logged and is nobody.

**An app with no port** has nobody signed in, ever: `whoIsAsking(null, access)` makes every request `NOBODY`, and the `who` it hands tRPC and MCP throws the 401.
`requesterStep(null, access)` answers the same 401 before every generated route, whatever the entity. The author's own routes run, as nobody. This step built it
as `noRequesterStep`, which kept WAYS-1's refusal to start; ACCESS-2c-2 removed that, and such an app now starts only with no generated way in.

### An app's own tenant step

An app that takes a tenant from the host gives it only to a request nobody signed, or a member of one tenant could read another's through its
host. On Nest that is a step in `main.ts` after `NestFactory.create`: where `namesNobody(requester)`, `enterRequest({ ...requester, tenantId },
next)`. `enterRequest`, not `withRequester`: what the caller lacks is still theirs to fix, so a person's rows are a 401 there. The old step
asked `tryGetRequester()` and gives nobody a tenant any more, which refuses and never opens. On Hono the port returns it, `{ requester: {
tenantId, roles: [] } }`: the app's own routes have the tenant, and a command's route is still a 401.

### The ways in, for an author

These rows join ACCESS-2b-1's table:

| The code is | It runs as | The author writes |
|---|---|---|
| Behind a route, on either target; or a handler mounted in Nest's `main.ts` | Whoever signed in, or nobody | nothing |
| The generated broadcast gateway's `mayJoin` | Whoever the socket's handshake is from, with their grants. Nobody never gets there | nothing: `this.access.allows('order.read')`, or a read |
| A Nest gateway or message handler of your own | Nobody has said. Nest runs neither middleware nor the global guard there | `access.runAs(await requesterOf(client.request), fn)` |
| Something under `createApp` with its own answers (as tRPC, MCP over HTTP and the live feeds do) | Whoever signed in, or a refusal | A Hono route: `requesterStep(port, access)`. Anything else: `resolveRequester(port, access, factsOf(request))`, and refuses a requester who names nobody (`namesNobody`), which that call lets through |

One warning goes with it: on Hono, a `ReadableStream` that pulls after the handler has returned has lost the requester
(tried). Read first, or use Hono's `stream`.

## A public route

**It runs as whoever signed in, or nobody, on both targets.** There is one way to say it on each:

| | A public route is | A route that needs a person is |
|---|---|---|
| Nest | one of your own; once `AuthModule` is imported, one marked `@Public()` | every generated one; every other one too, once `AuthModule` is imported |
| Hono | a route mounted on the app `createApp` returns | every command's; your own takes `requesterStep(port, access)` |

To do the app's work it calls `runAs`. No generated route can be made public from the YAML: ADR-043 decided that.

## The answers

**An error says whose mistake it is, where it is thrown.** `MissingTenantIdError` and `MissingUserIdError` are the caller's
mistake only when the requester at the throw is **the one the HTTP layer entered: the same object**. Anything entered since
(a handler or a sign-in running as `system`, `withOrgScope`, `withAllTenants`) is a new object, and its mistake is the
app's. The two HTTP layers enter through `enterRequest`, which notes the object the context holds (`withRequester` may make
another one: for a tenant that is one of a run's two words, ACCESS-2b-1, or to add who is really there); the errors keep the verdict, because
whoever catches one is outside the call that threw it.

| The requester the HTTP layer entered | A missing tenant | A missing user |
|---|---|---|
| Nobody | 401 `unauthenticated` | 401 `unauthenticated` |
| Somebody, with no workspace named | 400 `workspace_required` | — |
| A role and no person (an API key) | 400 `workspace_required` | 403 `person_required`: `this needs a person: sign in as one` |
| Any other requester at the throw, or none | a crash | a crash |

- `nobodySignedIn()` and `personRequired()` join `workspaceRequired()`, in `requester.ts`. A live feed is one person's own,
  so one asked for by a key with no person is a 401 of the feed's (SYNC-2), not this 403. `Access.require`'s 401 takes the
  same `code`, so ACCESS-2c doesn't change what a client matches on.
- **Hono's `onError` asks `knownErrorAnswer` first.** Today every error thrown in a route the author mounted is a 500, an
  `UnauthorizedError` included, where Nest answers its status.

Each answer changes **once**, here or in ACCESS-2c:

| An anonymous request | Today | From this step | From ACCESS-2c |
|---|---|---|---|
| Any route that isn't public, on an app with a sign-in | 401 | 401; Nest's body becomes Hono's | — |
| A generated route, on an app with no sign-in | answered, or 500 where the rows are a tenant's or a user's | **401** | — |
| A public route reading a user-tracked entity | 500 (every user's rows, before USER-1) | **401** | — |
| The same, a tenant-scoped entity | 500 | **401** | — |
| The same, an entity that is neither | answered | answered | 401 |
| Nest, package mode, no sign-in | does not start | — | — |
| Hono, no sign-in, a routed entity that is either, or a live feed | does not start (WAYS-1, SYNC-2) | — | — |

So the part of ADR-049's "an anonymous request is refused" that arrives here is where the rows depend on who is asking. The
rest is the permission check. **A signed-in request that names no workspace** is a 400 `workspace_required` on both targets
since ACCESS-2a; this step tests it on both, over HTTP.

## The OAuth callback

The provider sends the browser back to a public route, and the single-use state says who started the connect. That it is
the same browser is AUTH-1's cookie to prove, before any of this. What this step settles is who the callback runs as:

- **Nobody is signed in, or the person who started it is:** as **the person the state names**, through `access.runAs`, with
  the tenant and roles kept there.
- **Anybody else is signed in** (a key with no person is somebody else too): **refused**, with AUTH-1's 403 and its one log
  line, before the provider is called and with nothing saved. The state is used up, as on every refusal. So is the starter
  themselves when somebody else acts as them (`actedBy`).

**An admin who acts as somebody can't connect an account.** `RequesterContext` gains `actedBy`, who is really there, which the sign-in
says. It grants nothing and filters nothing. On every other route acting as Ben does what Ben could do; here the account is the
one the browser is signed in to, the admin's, and it would take the place of Ben's. So `startOAuthConnect` refuses, 403
`acting_as_another`, before a state is made. Said once, it holds for the whole request: a requester entered inside it that doesn't say it
(`withUserScope`, `runAs`, a step's own `enterRequest`) gets it too, the app's own actor included. The steps where a request arrives enter it
inside `withNoRequester`, so the next request says its own. It is written into no event, job or OAuth state. A handler
that the memory bus runs inside the request still sees it, and so may the start of a job run in process; on another backend neither does, so
nothing may be decided by it there. A sign-in with `getCurrentUserId` alone, and identity's `PrincipalSource`, can't say it: the first writes
`resolveRequester`, and with identity the app enters it in a step before its connect route.

The cookie proves the browser, and this proves the person; both stay. AUTH-1 names the case only this catches: a person
starts a connect and signs out, another signs in to the same browser within ten minutes and finishes it. The cookie is
right, and the second person's account would be saved as the first's.

**It is one check, where the callback calls `finishOAuthConnect`.** AUTH-1 had it already for another person; it covers a key now,
and its other half, which kept the callback's own requester when it was the starter's, is gone: what is saved is always the state's.

**The state keeps their tenant and roles**, from `connect`, which is guarded. With only a person's id they would come back
with `default_role`, whatever they hold. AUTH-1 had brought `tenant_id` by the time this was built (its own word for the rows of no tenant
stays), so `auth_oauth_state` gains one column, `roles`, nullable: a migration for an app that uses the Drizzle store. A key with a role
and no person can't start a connect: 403 `person_required`.

## `auth.devAllowAnonymous` goes

It meant "serve everybody everything". Nothing replaces it: a development sign-in is a few lines in the app's own code, where
its condition is visible, and a switch that only an environment variable keeps out of production is not safe. (`bun build`
writes `NODE_ENV` in as `development` unless told otherwise.) The docs show one per target:

```ts
// Nest, in AppModule's providers
{ provide: AUTH_USER_CONTEXT, useValue: {
  getCurrentUserId: async () => DEV_USER,
  resolveRequester: async () => ({ userId: DEV_USER, roles: ['owner'] }),
} satisfies IUserContext }

// Hono, in main.ts
createApp(app, { listenOn, requester: { resolve: async () => ({ requester: { userId: DEV_USER, roles: ['owner'] } }) } })
```

With identity it is the header the scaffolded `principal-source.ts` already shows. `authConfig` had no other key, so it
leaves `app-config.ts`.

**`main.ts`.** Package mode refuses to serve when nobody could ever sign in (ADR-043 §4). That stays, as one call,
`assertSignIn(app)`, in place of the 25 lines and the install call; `project upgrade-auth` inserts the same line. `main.ts` is
the app's own file, so an existing app deletes the old block by hand. It no longer compiles, because
`installRequesterContext` and `authConfig` are gone; `upgrade-auth` only writes its line, and doesn't look for the old block. In a vendored `main.ts` the
line takes the place of the scaffold's hint, which it makes untrue. The line needs `AccessModule`, so `project init` writes the modules barrel
that `entity new` would write over no entity: a new app starts as soon as a sign-in is bound. ACCESS-2c-2 then moved the check into `AccessModule` and
deleted the call: `upgrade-auth` patches `app.module.ts` alone.

## What is refused

| When | Message |
|---|---|
| Startup, Nest: `assertSignIn` | `nobody can sign in to this app, so its generated routes would answer 401 and its own would answer strangers. Bind an IUserContext under AUTH_USER_CONTEXT (CONSUMER-SETUP.md shows one for development)`. ACCESS-2c-2 replaced it: `AccessModule` checks, with one message on both targets |
| Startup, Hono | WAYS-1's, unchanged. ACCESS-2c-2 replaced it with the one message on both targets (`refuseToServeNobody`) |
| Generation: `auth.devAllowAnonymous` | the config schema's unknown-key error, naming the key and the file |

## Decisions

| # | Decision | Alternative | To flip |
|---|---|---|---|
| 1 | Nest's boundary is installed by the generated `AccessModule` | Keep `installRequesterContext(app)` in `main.ts`. A vendored app without auth then has no boundary, so its anonymous requests can't be a 401 | One function moves back; every app's `main.ts` calls it |
| 2 | An anonymous request has a requester that names nobody | No requester, and "no requester" is a 401. A boundary somebody forgot would then look like a stranger | One constant and three call sites |
| 3 | An anonymous request on a public route that reads an entity nobody owns is answered until ACCESS-2c | Refuse it here, before there is a check to refuse it | One condition in each HTTP layer |
| 4 | No development switch | A named development actor in the config, refused unless `NODE_ENV` is `development` | A config key, a file and its two readers |
| 5 | Hono asks who is signed in on every request | Only on a command's route, as WAYS-1 has it. A public route is then nobody on Hono and somebody on Nest | One line in `createApp` |
| 6 | Whose mistake it is goes by the object the edge entered | By what the requester says of itself. Code inside `withOrgScope` then tells a person who named a workspace that they didn't | One comparison |
| 7 | The OAuth callback is refused when somebody other than the state's person is signed in | Run as the state's person whoever is asking. The second person's account is then saved as the first's | One comparison in the callback |

## What building it changed

| The spec said | What is there, and why |
|---|---|
| The mark comes off with `kind` and `scope` | Nothing is taken off: a list says what comes through. Taking off known fields missed `tenantScope`, which an answer built inside `withAllTenants` carried, and that request read every tenant's rows (the review's M1). A bare copy, or one with an empty id, is nobody |
| Who a command's route refuses | A requester that names nobody too, whatever the port called it. Nest's guard does |
| A sign-in that throws is logged | Without a failed query's parameters: Drizzle puts them in its message, and they are the key somebody sent (seen, on both targets) |
| "The role `system` is not declared" is logged for any role nobody declared | Not for the app itself: every sign-in runs as it now, so an app that grants its own work nothing would be told at its first request. Generation says it where the app has work of its own |
| A request enters once, before `main.ts` | A second step asks again, in Nest's own middleware, for a request the sign-in found nobody for: a session set with `app.use` in `main.ts` or in AppModule's own `configure()` is there only then, and one another module sets up is there too late: Nest runs modules' middleware by how deep each is imported, then by import order, and has no hook between theirs and the routes (a test holds the 401). The first answer that names somebody is final, so a sign-in that names them by a header and reads the rest from a session throws while there is none. What it finds is entered whole, never over what is there, because a step of the app's own may have given nobody its host's tenant. Nobody again changes nothing. Somebody the app entered in between stays. What the sign-in threw is logged when nobody was found in the end |
| `connect` asks `getCurrentUserId` | It takes the requester's `userId`, and asks the sign-in nothing. A sign-in runs as the app itself, and asked again in the handler it would run as the person: one that looks a key up in somebody else's rows worked on every route and failed there. So the user is always `resolveRequester`'s where there is one, and AUTH-1's 500 for a sign-in that names two users is gone |
| Vendored broadcast needs `subsystem install auth` | It doesn't: what it imports is in every Nest project |

## Where the code disagrees with the plan

1. **"Middleware runs `withRequester` when `IUserContext` resolves."** A vendored Nest app without `upgrade-auth` has no such
   middleware, so there was nowhere to add the grants step.
2. **The plan's table has no row for the OAuth callback**, nor for a sign-in's own reads.
3. **WAYS-1 asks who is asking only on a path a command owns.** Here every request asks, and only those paths refuse.

## Gates

**The parity gate** gets a sign-in on both apps: an API key looked up in a **user-tracked entity**, so the lookup itself is
under test. It adds a tenant-scoped and a user-tracked entity, and a public route on each app that reads both. New steps:
nobody, on every kind of route; signed in with no workspace; a key with a role and no person; two people in two tenants; the
public route signed in and not. Equal answers, `known-differences.ts` unchanged. It fails when the two targets answer a
stranger, or a public route, differently.

**The tripwire** (ACCESS-2b-1) is preloaded into both parity servers and every script the Hono smoke runs on Postgres, with no exception for
a sign-in. **The census** gains controllers, middleware, `@SubscribeMessage` and message handlers, and the list of callers of
`withRequester`: `runAs`, `enterRequest`, the scope helpers, `asActor`. The broadcast gateway's row names its `runAs`.

| Gate | What it holds | It fails when |
|---|---|---|
| `runtime/subsystems/auth/nest-access.module.http.spec.ts` (new; replaces the two `requester-context` specs) | Over HTTP, on Express and Fastify: the guard, the handler, the filter, and **a handler mounted in `main.ts`** see one requester with grants; a sign-in that returns the role `system`, or `kind: 'system'`, holds nothing from it; a test app too; a request enters once; two at once don't mix; an application context starts without it | The boundary is a middleware again, or loses its context on the way |
| `requester.spec.ts`, and the same case in `nest-access.module.http.spec.ts` | A sign-in that returns `{ ...requireRequester(), userId: 'ann', roles: ['system', 'member'] }` gives Ann what `member` holds: nothing of `system`'s, and her own rows only. A port that sets `scope` itself keeps it. On Nest, a tenant that is one of a run's two words is a 400 too | A copy of the app's actor is still the app, or still reads everybody's rows |
| `runtime/anonymous-answers.spec.ts` (new) | Every cell of the answers table on both targets, status and body equal, no row returned. The same through a generated route, tRPC and MCP. The same errors thrown inside `withOrgScope`, `withAllTenants`, or as `system` in a person's request, are a crash | A stranger gets a 500, a 200 or a 400; or the app's mistake is answered as the caller's |
| `http/hono.spec.ts` | A mounted route's requester, signed in and not; its `UnauthorizedError` is a 401 and its crash a 500; the port is asked once per request | |
| `auth.controller.spec.ts`, the state stores' specs | The connection is saved as the state's person, with the tenant and roles they had at `connect`, signed in or not; `roles: []` stays `[]`; a person with no tenant has none. With somebody else signed in, or a key with no person: AUTH-1's 403, the provider never called, nothing saved, the state used up | They come back with the default role, or in no tenant; or one person's account is saved as another's |
| A gateway spec | `REQUESTER_OF` over a handshake: somebody, nobody, a sign-in that throws | |
| `templates/broadcast-access.test.ts` (BCAST-1's, over real sockets, in both runtime modes) | A `mayJoin` that asks for a permission, with `allows` and with `require`: who holds it joins, who doesn't gets the refusal BCAST-1 gives, and nobody is refused without `mayJoin` being asked. BCAST-1's own cases still hold | The gateway enters a requester without grants, hands a stranger to `mayJoin`, or answers a refused permission as a crash |
| `project.test.ts`, `project-upgrade-auth.test.ts`, `config-census`, `app-config-generator.test.ts` | `assertSignIn` in the scaffold and the codemod (since ACCESS-2c-2 `main.ts` says nothing of a sign-in); the key is gone and has no reader | |
| `test-smoke` (its auth probe), `-junction` (a sign-in instead of the switch), `-hono`, `-pattern-stack`, `test-baseline`, `test-integration`; in CI, `test-post-publish` | It compiles and boots, vendored and from the package | |

## Docs changed in this branch

The README's and `CONSUMER-SETUP.md`'s "asking for a permission in your own code" lose their warning that Nest answers 500,
and gain the rows above, the public-route table and the two development sign-ins. Dated notes in ADR-043 (the boundary, the
guard's rule, §4's switch) and ADR-049 (the switch is settled). `ID-1.md`, `WAYS-1.md`, `ACCESS-2a.md`, `CFG-1.md`, `S-2.md`,
`USER-1.md` (the callback, and a public route's 500 that is now a 401). `CLAUDE.md`'s Access and Auth sections. The consumer
skills for codegen and subsystems, and the codegen skill. The upgrade steps for an existing Nest app, in the changelog: delete the old
`main.ts` block, drop the config key, bind a development sign-in, delete `subsystems/auth/middleware/`, add the
state column, ask `namesNobody` where the app asked whether there is a requester, and bind a sign-in in its tests. `CLAUDE.md`'s sentences wait for the owner's yes.

## What it costs

- **Every route waits for the sign-in** (decision 5): a health check goes on an outer app, or where the boundary isn't. The guide says so.
- **A sign-in that is down makes a signed-in person nobody on a public route**: a 401 where the rows need somebody, and a line in the log. A
  client that signs out on any 401 signs everybody out.
- **Work a look-up shares with a request can run as the app**, in a batching loader say. Nothing shipped batches; the guide warns.

## Left

**For ACCESS-2c, the check**

- **Done in ACCESS-2c-1 and 2c-2:** the check itself, coverage as an error, and with both, the 401 for an anonymous request on a public route that reads an entity nobody owns,
  through its service. A repository asks for nothing, so a public route that reads one there is answered still.
- **Done:** the connection store takes the repository under Nest too, so a token refresh inside a person's request doesn't need that person to hold
  `connection.update`.
- What `project init`'s `run(app)` in a plain pattern-stack `main.ts` shows as its first line.

**Not in this step**

- **What a broadcast channel carries.** The generated bridge sends every tenant's events on one channel per topic, so
  `mayJoin` can let a caller into all of a topic or none of it; and losing access doesn't close a channel already joined.
  Both are BCAST-1's, under its "Not in it".
- `kind: 'agent'` for a request: `kind` is a label, and nothing reads it.
