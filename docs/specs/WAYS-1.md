# WAYS-1: who is asking, at the HTTP edge

**Status:** built · **Follows:** H-1 (routes as views of commands), ID-1 (the requester port), ID-1b (the workspace
commands) · **Next:** ACCESS-2 (roles on the requester), SYNC-2, tRPC and MCP (each a way in that needs this step)

> **Since ACCESS-2b-2** the question is asked once for *every* request, before any route (`whoIsAsking`), as the app itself, and a
> request the port refuses goes on as `NOBODY`. `requesterStep` answers the refusal where a command runs. What changed is written
> into the text below.

## Problem

Under `http: hono` nothing said who a request is. `RequesterPort` existed (ID-1) and no route called it, so every command
ran outside any requester: a read of a tenant-scoped entity threw and the caller got a 500. The workspace commands
(ID-1b) carried their routes and nothing mounted them, so no one could create a workspace over HTTP either.

## Decision

### One answer, for every way in: `runtime/requester.ts`

Framework-free (on the Nest-free list), because tRPC, MCP and the live feeds need the same answer:

```ts
/** The facts of a web `Request`. */
export function factsOf(request: Pick<Request, 'url' | 'headers'>): RequestFacts;
/** A refusal as the error every way in already knows how to answer. One table, reason → error. */
export function requesterError(refusal: RequesterRefusal): AppError;
/** Who a request is, or that error, thrown. The one call every way in makes before it runs anything. No port: a 401. */
export async function resolveRequester(port: RequesterPort | null, access: GrantResolver, facts: RequestFacts): Promise<RequesterContext>;
/** 400 `workspace_required` (`WORKSPACE_REQUIRED`): identity's own operations and `knownErrorAnswer` both build it here. */
export function workspaceRequired(instead?: string): BadRequestError;
```

A way in that is a Hono route takes `requesterStep(port, access)`. Any other: `const requester = await resolveRequester(port, access,
factsOf(request))` and `if (namesNobody(requester)) throw nobodySignedIn()`, because that call lets such a requester through, both inside `attempt` so a
refusal is an outcome, then `enterRequest(requester, …)` around the rest (ACCESS-2b-2: `withRequester` that also says this requester came from the
request), inside `withNoRequester` where the request arrives there. Under `createApp` it is handed the answer instead: a `WayInHandler`'s third argument.

| Refusal | Error | Status |
|---|---|---|
| `unauthenticated` | `UnauthorizedError` | 401 |
| `not-a-member` | `ForbiddenError` | 403 |
| `bad-workspace` | `BadRequestError` | 400 |

- The table is a `Record` over the refusal's reasons: a reason added later does not compile until it has its error. The
  body is `errorBody`'s, with the refusal's reason as its `code` and its `instead` in the message.
- **A port that answers with neither a requester nor a refusal throws.** `withRequester(undefined, …)` would run the
  request with no requester, which a user-scoped read takes as "no filter".
- `factsOf` decodes the path as the router does, so `/%77/<id>/…`, which reaches the route `/w/:workspaceId/…`, is read
  as naming that workspace too. A broken escape (`/%77/<id>%FF/…`) reaches the route as well, and is a 400 there, not a
  request that names no workspace. A test holds `factsOf` to the router's own path.
- **A request that names no workspace** resolves to a requester with no tenant (ID-1). A tenant-scoped command then
  refuses with 400 `workspace_required`, not a 500: `knownErrorAnswer` (`runtime/known-errors.ts`, since ACCESS-2a; read
  by `refusalOf` and by Nest's filter) maps the request state's
  `MissingTenantIdError` (`tenant-context.ts`; the events, bridge and integration subsystems each throw another class of
  that name, which stay crashes), and only when it is the caller's to fix: when the requester where it was thrown is the one the request came in as. The
  error keeps that itself (`caller`, ACCESS-2b-2), because it is caught outside the call that threw it. Nobody signed in gets a 401 there instead.
- **What that 400 says.** From a command: `this needs a workspace: name the workspace this request acts in`, the same
  whether the port is identity's or the app's own, since a command doesn't know how a request names one. From identity's
  own operations, its workspace source's words: `this needs a workspace: send the workspace's id in the X-Workspace
  header`. Its code, `workspace_required`, is the same for both.

### The step, before every route that runs a command

`requesterStep(port, access)` in `runtime/http/hono.ts`. It is an argument of every `<entity>Routes(useCases, step)` and of
`commandRoutes(commands, app, step)`, and each route lists it before its handler. So a route can't be mounted without
saying what runs before it (`tsc` refuses). It is on the routes, never on a path pattern: it refuses nothing for a path nothing owns, so `/nope`, `GET /contacts/a/b` and `PUT /contacts` are still Nest's 404 with nobody signed
in, and the OpenAPI document stays public.

### Where the port comes from

- **Identity installed:** the composition's `requester` system. `createApp(app, { listenOn })` uses it, and has no `requester` option:
  passing one is a type error, so there is never a question of which wins.
- **Not installed:** the app passes its own, `createApp(app, { listenOn, requester })`. With neither, nobody can be signed in:
  every generated way in (REST, tRPC, MCP, the live feeds) answers 401 and runs nothing. The app still starts, and
  logs it once, except in the case below. No option opens it. A route the author mounts runs, as nobody (ACCESS-2b-2).
- **A port that names nobody** (a requester with no user and no role, or blank ones: `namesNobody`) gets the same 401 there, from
  `requesterStep` and from the `who` a `WayInHandler` is handed. `resolveRequester` lets it through as nobody, for the author's own routes.
- **Neither, and the rows of an entity a request can reach depend on who is asking:** `createApp` throws at startup, naming each entity and
  the two ways to fix it (`noRequesterStep`). The generator computes the names from each entity's scope (`scopeOfEntity`,
  the one its repository carries, never the YAML's `tenant_scoped:`, which a family's child has only on its base) and
  prints them into `http.ts`: the tenant or the user axis, its own or the one it follows through its base or its owner.
  Both axes, because with no requester an entity scoped by either refuses every read (since USER-1; one scoped by
  user alone read every user's rows until then). Every
  entity but an `api: false` one counts, as in the shapes: one with no routes of its own (`generate: { commands: false }`)
  is still read through a neighbour's. An app whose only scoped entity is `api: false` starts. An app that serves live
  feeds doesn't start without a port either, whatever its scopes (SYNC-2).

### What `<generated>/http.ts` mounts

- Each entity's routes, under the workspace source's `routePrefix` (`''` for `header`, `/w/:workspaceId` for `path`),
  read from the requester system. Their OpenAPI paths are registered under the same prefix, with its parameter
  (`pathsUnder`).
- Every command in `COMMANDS` that carries its own `http` (the workspace commands), through one runtime view
  (`commandRoutes`) that binds path, query and body by the command's `binding`, as the generated routes do. Their paths
  already hold the prefix (ID-1b).
- Those commands' OpenAPI operations (`registerCommandPaths`), with no second description of the input: the body is the
  command's own Zod input without the fields its path carries. The operation id is the command's name in camel case
  (`workspaceCreate`), its body component `<Name>Input`.

What the document does not say: a command describes no result, so these operations' success has no schema; and under
`workspace_from: header` no operation lists the `X-Workspace` header.

### The place for grants

What a requester may do is resolved between "resolved" and `enterRequest`, in one place: `resolveRequester`'s last step
awaits `access.withGrants(requester)` (ACCESS-2a), once per request, whichever port the app has, so every way in that has
a request runs with what it returns. `access` is the app's `access` system, which `createApp` prints beside the port. Work
with no request that acts for a person (a job's step, an agent) calls the `requester` system's `runAs`, which makes the
same check and ends in the same step (ACCESS-2b-1).

## Tests

- Unit: `src/__tests__/runtime/requester.spec.ts` (the table, the facts, a port that answers with neither);
  `commands.spec.ts` (`refusalOf` on a missing tenant, and each case that stays a crash, the insert inside
  `withAllTenants` and the three other classes included); `http/hono.spec.ts` (the step: refused before the route runs,
  once per request, never for an unowned route, requests at once, a crash in the port; the command routes and their
  document); `targets/http.test.ts` (the generated `createApp`, run with identity's real resolver: under
  `workspace_from: path` the unprefixed route is 404, the one under `/w/<id>` answers and is the one the document lists;
  `header`; and the refusal to start); `emitters/composition/http-requester.test.ts` (which entities are named: each axis,
  a family's child on each, a part, and none for `api: false`).
- `just test-smoke-hono`, two projects. The first has nothing that says who is asking, so its generated routes answer 401; given a tenant-scoped
  entity, its `main.ts` exits naming it. The second installs identity, and compiles.
- The second's Postgres leg (`fixtures-hono-usage/requester-check.ts`), over a real port, two workspaces:
  - nobody signed in is 401, a malformed workspace 400, another's workspace 403, each on six routes; no workspace named is
    400 `workspace_required` on what is in one, and answered on what isn't;
  - a person creates a workspace over HTTP, lists it, adds a member, and removes them (refused on the next request);
  - each workspace's list and search hold its own rows; another workspace's id answers as an id that doesn't exist: 404
    for a read, an update and a delete, which deletes nothing (until LAYER-3 a delete was a 200 either way);
  - sixty requests at once, half per workspace, each see their own;
  - an unowned path or verb is 404 and `/docs-json` answers, with nobody signed in.
- It fails on its own subject: with the step removed, with the requester resolved but not carried, with one route left
  without the step, and with one requester shared by requests in flight (`request 1 of 60 at once` reads the other
  workspace's rows).
- The parity gate holds these refusals equal on both targets since ACCESS-2b-2 (its "Gates").
