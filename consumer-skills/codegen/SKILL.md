---
name: codegen
description: >-
  Load when working in a project that uses @pattern-stack/codegen to scaffold a
  NestJS + Drizzle backend from YAML — i.e. when the request is to add or change
  an entity / module / CRUD resource, generate code from `entities/*.yaml`, run
  the `codegen` (aka `cdp`) CLI, install or wire an infrastructure subsystem, or
  refresh the project after a package upgrade. This is the entry-point router;
  it points at the focused `modelling`, `entities`, `subsystems`, `jobs`, `events`,
  `bridge` and `integration` skills for deep work.
allowed-tools: Read, Write, Edit, Glob, Grep, Bash
user-invocable: false
---

<!-- managed by @pattern-stack/codegen — re-run `codegen skills install` to refresh. Edit the package source, not this vendored copy. -->

# Using @pattern-stack/codegen in this project

This project generates its backend (domain entities, repositories, services,
controllers, DTOs, use cases, Drizzle schemas, NestJS modules) from YAML entity
definitions — one NestJS module folder per entity. You author small YAML files and run
the `codegen` CLI; the generator owns a few directories and never touches the
rest of your app.

The CLI binary is `codegen` (alias `cdp`). Every noun supports `--json` for
machine-readable output and `--cwd <path>` to target another project root.

## Mental model

- **You own**: `entities/*.yaml`, `events/*.yaml`, `app.module.ts`, `main.ts`,
  `database.module.ts`, `codegen.config.yaml`, and your hand-written use cases /
  adapters.
- **Codegen owns** (don't hand-edit — regenerated every run):
  - `src/generated/modules.ts` — the `GENERATED_MODULES` barrel
  - `src/generated/schema.ts` — every table the app has: the entities'
    (`entities-schema.ts`) and each installed subsystem's
    (`subsystems-schema.ts`). drizzle-kit reads this one file
  - `src/generated/app-config.ts` — the config values your app reads at boot
  - the per-entity module tree (`src/modules/<plural>/…`)

  If one of the generated barrels (including `subsystems.ts` /
  `subsystems-schema.ts`) cannot be written, the command exits 1 and names the
  file — fix that (a permission, a directory in the way) and re-run. Files
  that run already wrote (the entity module tree) stay; re-running converges.
- **Where the runtime comes from** depends on `runtime:` in
  `codegen.config.yaml` (ADR-037):
  - `package` (the default) — generated code imports the runtime straight from
    `@pattern-stack/codegen/subsystems` and `@pattern-stack/codegen/runtime/*`.
    Nothing is vendored. Project-specific generated code, such as the typed
    event bus (`TypedEventBus`), comes from `<paths.generated>` (e.g.
    `src/generated/events/bus`), never from the package.
  - `vendored` — the package copies its runtime (base classes, types, the
    `DRIZZLE` token, the Zod pipe, the OpenAPI registry) into `src/shared/**`
    and installed subsystems into `<subsystems-root>/<name>/`, imported via
    `@shared/*`. Treat those copies as generated output: don't hand-edit;
    subclass instead. `codegen update` refreshes them after a package bump.

  Check which mode this project uses before writing an import. Don't flip
  modes by accident.

The generation pipeline: `YAML → parse → analyze → templates → code`. After any
generation run the barrels are rewritten and you wire `GENERATED_MODULES` into
`app.module.ts` exactly once — codegen never edits that file again. Installed
subsystems are composed in `src/generated/subsystems.ts` (`SUBSYSTEM_MODULES`):
wire that once as well. Their tables need no wiring: they are in
`src/generated/schema.ts` as soon as the subsystem is installed, so the next
migration creates them.

## Authentication (ADR-043, 0.30.0+)

The generated data plane is **closed by default**:

- Every generated controller carries `@UseGuards(SignedInGuard)`: 401 unless
  somebody is signed in, with or without the auth subsystem. No option turns it
  off. A sign-in of the app's own is an `IUserContext` bound under
  `AUTH_USER_CONTEXT`; nothing goes in `main.ts` for it. A requester with a role
  is somebody, so never give a stranger one, but for the role `public` of an app
  that is for everybody (below).
- On Hono (`target.http: hono`) every generated way in asks one requester port:
  401 when it names nobody. Pass `createApp(app, { listenOn, requester })`
  (`listenOn` is `app.system('settings').http.listenOn`, the address `serve` is given)
  or install identity and say who is signed in, in its `principal-source.ts`
  (as written, nobody). A blank user id or role is nobody, on Nest too.
- `AuthModule.forRoot` binds `AuthenticatedGuard` globally, for the app's own
  routes too. Any route not marked `@Public()` returns 401 when the request has
  no authenticated requester.
- **An app with entity routes, relationship routes or a live feed and no sign-in doesn't start**, on
  either target: no `IUserContext` under `AUTH_USER_CONTEXT`, or no `requester`
  and no identity on Hono. Nothing in `main.ts` does it and no config key turns it
  off. A worker or a script starts. The ways out are in `docs/CONSUMER-SETUP.md`
  in the package's repository, › An app nobody can sign in to: the app's own
  sign-in, a fixed user for development, or, only when the user says that the app is for
  everybody, a role `public` under `access.roles` and a sign-in that answers
  `{ roles: ['public'] }`.
- **Every request is somebody or nobody.** The generated `AccessModule` asks the
  `IUserContext` before anything else, and again before the guards when that found
  nobody, and enters the request with that person's grants. Don't write a middleware for it. With nobody signed in,
  `tryGetRequester()` gives a requester that names nobody, never `undefined`: ask
  `namesNobody(requester)`. A `@Public()` route runs as whoever signed in, or as
  nobody. For nobody every method of a generated service is a 401 there, and so are
  a workspace's or a person's rows read through a repository.
- A step of the app's own that gives nobody a tenant (from the host) goes in
  `main.ts` after `NestFactory.create`, and calls `enterRequest({ ...requester,
  tenantId }, next)` only where `namesNobody(requester)`: without that a member of
  one tenant reads another's rows through its host.
- A WebSocket or message handler of the app's own has no requester: Nest runs no
  middleware there. `access.runAs(await requesterOf(client.request), fn)`, with
  `@Inject(REQUESTER_OF)` and `@Inject(ACCESS)`.
- An `IUserContext` runs as the app itself: return who signed in, never a copy of
  `requireRequester()`. A `tenant_scoped` key table throws: read it inside
  `withAllTenants(fn)`, and build the answer after that call, not in it. Share no
  batching loader between the sign-in and the routes. In an app's tests bind one too: `app.use(withRequester…)`
  before `app.init()` is dropped. A session set with `app.use` in `main.ts`, or in
  `AppModule`'s own `configure()`, is found; from another module it comes too late (401), and a handler mounted in
  `main.ts` doesn't see it: `CONSUMER-SETUP.md`, "A session or parsed cookies on Nest".
- Generated controllers do **not** read `x-user-id` / `x-tenant-id` headers.
  Use cases get the actor from the request context (`tryGetRequester()`).
  Don't add header-sourced identity back.
- To keep an entity internal (no REST, tRPC, MCP or Electric) while still
  generating its service and use cases, set `api: false` (or
  `api: { enabled: false }`) at the top level of its YAML. The entity's module
  barrel then exports the module, service and types, but no controller. To keep it out of one way in only, list the
  others: `expose: [rest]` (below, › Ways in).

**Upgrading from before 0.30.0:** after bumping the package, run
`codegen project update`, then `codegen project upgrade-auth`. The latter is
idempotent: it wires `AuthModule` into `app.module.ts`. An older `main.ts`'s own
check for a sign-in no longer compiles: delete it. Then bind your own `IUserContext`, backed by your session or
JWT scheme.

## Routing — load the focused skill for deep work

| Task | Read |
|---|---|
| Model a new app, feature or concept before any YAML: entities, parts, references, contexts | the `modelling` skill |
| Author / change an entity YAML (fields, families, queries, EAV, relationships, links) | the `entities` skill |
| Install or wire an infrastructure subsystem; get the `forRoot` registration order right | the `subsystems` skill |
| Write a background job (`defineJob` / `jobFactory`), configure pools, ordering | the `jobs` skill |
| Author a domain event, publish via the outbox, use the typed event bus | the `events` skill |
| React to an event with a durable async job (the event-to-job bridge) | the `bridge` skill |
| Pull/push data from an external system (`IChangeSource` / `IIntegrationSink`) | the `integration` skill |

## Frontend generation (`generate.frontend: true`)

When on, `entity new` (and `--all`) ends with a **whole-set frontend emitter**
(ADR-038): the complete data layer is rendered into
`locations.frontendGenerated` (default `apps/frontend/src/generated/`) from the
full entity set — REST api client, TanStack DB collections (per-entity
`sync: api | electric`), `createEntityHooks` wiring, field metadata
(`<camel>Metadata` carries the entity's `context` / `surface`, `string | null`), a
plural-keyed `createStore`, `config.ts`, `query-client.ts`, root barrel. Every
file is a complete write with a `@generated` banner; re-runs are byte-identical.

A Nest app gets it, and a `wiring: pattern-stack` app with `http: hono`, the same files; with `http: none` there is none.

Non-obvious bits:

- **The app writes no row type and no schema**: the generator prints them in `rows/` (below). The one module the
  app supplies is the auth module (below).
- **The consumer mounts two providers** in the app root, both from generated
  code: `QueryClientProvider(queryClient)` ▸ `EntityStoreProvider(store)`
  (`EntityStoreProvider` from `@pattern-stack/frontend-patterns`).
- **Version pairing**: the emitted imports require
  `@pattern-stack/frontend-patterns` + four TanStack packages — the exact
  ranges are listed in the generated `index.ts` header comment.
- **Path aliases are assumed**: default imports use `@/…` (and your
  `locations.*.import` values) — wire tsconfig `paths` + the bundler alias.
- **Providers catalog**: when `definitions/providers/` exists, the emitter also
  renders `providers.ts` — `PROVIDERS` (flat) + `PROVIDER_CATALOG` (grouped by
  each provider's `display.category` into `frontend.catalog.categories`).
  Providers are gen-time knowledge: the catalog is emitted, never queried, and
  never hand-duplicated in the frontend. `status: planned` provider YAMLs are
  roadmap stubs — catalog tile only, no auth/client needed, skipped by all
  backend emission.

### From the browser to the app

**The auth module** is the app's own file, `@/lib/collections/auth` (`locations.frontendCollectionsAuth`):

```ts
export function getAuthorizationHeader(): string {
  return `Bearer ${session.token}`; // your session
}

// With `identity:` only. `null` sends none, and the server decides.
export function getWorkspaceId(): string | null {
  return session.workspaceId;
}
```

The first is sent as `Authorization` on every request (`frontend.auth.function` renames it; `null` sends none). The
second says which workspace, by `identity.workspace_from`: the `X-Workspace` header, or `/w/<id>` in front of the path.

**The address.** The browser asks `/api/<entities>` (`frontend.sync.apiUrl`, default `/api`) and the app answers
`/<entities>`. In development, proxy it in `vite.config.ts` and take the prefix off:

```ts
server: {
  proxy: {
    '/api/': { target: 'http://127.0.0.1:3000', rewrite: (path) => path.replace(/^\/api/, '') },
  },
},
```

Keep the object form: it keeps `Host`. The string form (`'/api/': 'http://…'`) changes it, and then a write from a browser
that sends no `Sec-Fetch-Site` (Safari before 16.4, or plain http off localhost) is refused with 403 `foreign_page`.

Where the app is served otherwise, set `apiUrl` to where it answers: `''` for pages on the same server, or the app's own
address. Another origin needs `HTTP_ORIGINS` and CORS (`docs/CONSUMER-SETUP.md`, "A page on another origin"), and the
client sends no cookie there. `frontend.sync.apiBaseUrlImport` names a module that exports `API_BASE_URL`, for an address
that is only known at run time.

A live entity's collection asks your app for its feed by name, at the same address and with the same sign-in. No feed is
asked for until the page says whose rows it holds: `<Session of={user ? `${user.id} ${workspaceId}` : null}>` around the app,
or `setSession` outside React.

### Rows and dates

`rows/<entity>.ts` holds types only, printed from the YAML. A collection has no schema: the server validates what is
written. An encrypted column is in none of them.

| Type | What it is | Where you meet it |
|---|---|---|
| `Task` | a row of the table: what a live feed carries | a live entity's collection, hooks and graph; what a create and an update answer |
| `TaskReference` | the columns that name a row | nested in another row's answer |
| `TaskSummary` | what a list answers with | `taskApi.list` / `listAll` |
| `TaskDetailed` | what `get` answers with, related rows nested | `taskApi.get` |
| `TaskAsPart` | what its owner's answer nests (parts only) | inside the owner's answer |
| `TaskCached` | what is always there in a row read over REST and kept: the list's columns | a REST entity's collection and hooks, and lookups filled over REST |

A live entity's hooks say `Task`; a REST entity's say `TaskCached`, so ask `taskApi.get` for the rest. A kind's
(`inherits:`) `Summary`, `Detailed` and `Cached` are the flat row, its base's columns and its own.

**A date is a `Date`,** over REST and from a feed, and a write takes one. A time with no zone (`timezone: false`) is
read as UTC, and a `date` is its midnight in UTC: read it with the `getUTC…` methods. A decimal is a string. What you
add to a read with `include` is in no type, and its dates stay the text the server sent.

## Ways in: REST, tRPC, MCP (`expose:`)

An entity has every way in its project generates. `expose: [rest]` under `entity:` narrows that. REST comes with the
HTTP layer; `generate: { trpc: true }` in `codegen.config.yaml` adds a tRPC router, and `generate: { mcp: true }` an MCP
server. Both need `target: { wiring: pattern-stack, http: hono }` (Nest has no commands to view yet, and says so).

**To turn tRPC on:** set the key, `bun add @trpc/server@11`, `codegen project update` (vendored runtime only), then
`codegen entity new --all`, which names whatever is still missing. `createApp` mounts it at `/trpc`.

```ts
// A client imports the type alone, from the generated file.
import type { AppRouter } from '../generated/trpc';
const trpc = createTRPCClient<AppRouter>({ links: [httpBatchLink({ url: '/trpc' })] });
await trpc.workOrders.create.mutate({ title: 'fix the roof' });   // the router key is the plural, camel-cased
```

- Procedures: `find`, `list`, `search`, `create`, `update`, `delete` (and `findWithFields` / `listWithFields` with
  custom fields): the entity's commands, each checking what REST checks and seeing the rows REST sees. Never write a
  check in a procedure.
- With `workspace_from: path`, the client's url is `/w/<workspace id>/trpc`. At the root, only what needs no workspace answers.
- A refusal: `error.data.refusal` is `{ reason, detail, instead, body }`, `body` being what REST sends.
- Dates arrive as strings: a `datetime` as an ISO moment, a `date` as `2027-03-12`.
- **MCP** is turned on the same way, with `bun add @modelcontextprotocol/server@2`, and mounts at `/mcp`. It has six tools
  (`describe_entities`, `get_record`, `find_records`, `create_record`, `update_record`, `delete_record`) with the entity as
  a parameter, each running one command, so never write a tool per entity. Identity adds `create_workspace` and
  `list_my_workspaces`. An app's own hand-written commands can't be added yet. See `docs/consumer/mcp.md`.
- **An entity hidden from a way in can't be read there through a neighbour.** If `contact` refers to an `account` that
  says `expose: [rest]` and is itself in tRPC, `entity new` stops, naming both. Expose the account too, or hide it
  everywhere with `api: false`, which every read leaves out.
- **Custom fields (`eav: true`) belong to their owner.** `expose:` that hides `field_value` or `field_definition` from a way in
  the owner has is an error. `api: false` on either takes away their own routes only: custom fields are still read
  through the entity they belong to. To keep them out of a way in, leave that way out of the owner's `expose:`. No generated body
  takes `fields`, so writing one over the network is a route of the app's own (the `entities` skill, "EAV").
- **Hiding a kind doesn't hide its rows from its base.** `expose:` that hides a kind where its base is exposed is an error:
  expose the kind too, or hide the base. `api: false` on a kind is allowed, and its rows can still be listed, changed and
  deleted through the base.
- `expose:` beside `api: false` or `generate: { commands: false }`, `expose: []`, and a way in the project does not
  generate are errors.

## Streaming rows to the browser (`sync: electric`)

`entity.sync` is the one key: `api`, `electric`, or `{ mode: electric, load: on_demand }`. An entity without it takes
`frontend.sync.mode` in a project that emits a frontend, else it is `api`. `expose: [electric]` and
`integration.electric` are gone, and each is an error naming `sync:`.

**Live feeds are off until somebody asks.** `frontend.sync.mode` is `api` unless the config says `electric`; then every entity
with routes and no `sync:` of its own is a feed. A junction is one when both the entities it joins are. `entity new` names each
feed.

- **Apply `<generated>/sync/electric.sql` after every migration.** `entity new` writes it whenever an entity syncs. It
  sets the replica identity, the grant and the publication for every table a feed reads, which includes tables with no
  feed of their own (the owner of a part, the base of a kind). Skip it for a new table and that feed never moves, with
  no error anywhere. It can be run again safely. Never edit it; don't copy its lines into a migration.
- **It also takes back this project's own tables that no feed reads any more:** they leave Electric's publication, and Electric's login loses the
  `SELECT` it was given on them. So apply it again when an entity stops being a feed: screens of the version before lose that feed within about
  a minute. **After a rollback, wait until the feed answers with an error (`feed_busy`) before you apply that version's file:** given back sooner, it misses what was
  written in between, and only starting Electric with an empty disk puts every feed right. When another app in the same database streams one of these tables, this closes its feed: write
  `sync: electric` on the entity in both, or keep it out of this YAML. Any other table, and
  that of an entity whose YAML was deleted, is left: the check names it, and the owner decides. When the last feed goes the file is removed: run the check
  once more, and the statements it prints.
- **Put `codegen project sync --check --database-url` in the deploy**, after it. It names each thing missing.
  With no `--database-url` it says `database not checked`: that is not a pass.
- An entity with `user_tracking`, or one that follows such a row, cannot be a feed: `entity new` stops and lists every
  entity to write `sync: api` on. Change all of them: a base and its kinds sync the same way.
  `api: false` with `sync: electric` contradicts itself and stops it too.
- **A relation from a live entity to one that isn't is left out of the client graph**, with a warning naming the
  `sync: electric` line that brings it in.
- **An `api: false` entity is not in the frontend**, and an edge to it is dropped with a warning.
- **A junction is a feed exactly when both the entities it joins are**, with no key to write and whatever the project's mode:
  the links whose two ends are both in sight, for whoever may read either end. To stream links, write `sync: electric` on both entities; to keep them
  out, `sync: api` on one. `entity new` names a link that only one end keeps out.
  A junction's feed sends its whole table, the fields you declared on it included.
- Run Electric with `ELECTRIC_MANUAL_TABLE_PUBLISHING=true`, as `electric_user`. The file makes that role with no login:
  a person sets its password, once, and `--check` fails until then.
- **That login stays on the server, and only Electric gets it.** It may replicate, so whoever holds it can follow the
  changes of every table in the database, not only the ones it was granted. Never put it in the app, a script or a
  browser. `--check` fails on a table it may read, or that is published, and no feed reads, and says how to end it.

**The app serves the feeds** (`http: nest` and `http: hono`). `entity new` writes `<generated>/sync/feeds.ts` and the route:
`GET /sync/shape?feed=<name>`, for whoever holds the permission the entity's service asks for, beside the entities' routes. Never
point a browser at Electric, and never write a route that proxies it.

- Set `ELECTRIC_URL` (no user or password in it) and `ELECTRIC_SECRET`;
  `codegen project settings --check` names what is missing. The app doesn't start without them. `ELECTRIC_INSECURE=true` in place of the
  secret is for an Electric on a machine nobody else reaches: it answers any web page open in a browser there. Never set it for a user
  who didn't ask. `HTTP_ORIGINS` names the pages on another origin that may read the feeds; on Hono,
  that may send the app anything.
- On Nest, `SyncModule` is in `GENERATED_MODULES`, and the app's guards are on the route as on any other: leave them there. On Hono the app needs identity, or its own requester port.
- A client sends each feed request what it sends to every other route: the sign-in, and the workspace. It leaves `liveSse` off: event streams are refused.
- Each person has a feed of their own, so what was deleted before they opened it isn't in it. They can read back four hours of their own. **Give each person a `userId` of their own.**
- Run Electric with `ELECTRIC_MAX_SHAPES` far above people × feeds × 7, and start it with an empty disk now and then: it tidies up nothing by itself.
- **A feed doesn't run the app's services, use cases or controllers. Everybody in the workspace who holds the entity's `read` can read all of
  it:** a part's is its owner's, a link's either end's, and anybody else gets a 403 `not_granted`. A grant for only some rows opens none.
  If the app's own code narrows who may see an entity further, write `sync: api` on it; its links stay out with it. Look for such a check before you write
  `sync: electric`, or `mode: electric`, which makes every entity with routes and no `sync:` of its own a feed.
- Which rows a feed gives is the entity's own read scope. Don't filter a feed anywhere else: change the entity's YAML.
- Somebody taken out of a workspace is refused as soon as the app's sign-in says so: at once when it looks the membership up on each request, not when it reads the
  workspace out of a signed session. Look it up.
- `load: on_demand` lets the browser ask for a subset: quoted columns compared with `$n` parameters, and a plain list to
  sort by. A function or two columns compared is a 400.
- **Don't write `load: on_demand` on a part, a kind of a base, or a base whose kind has an owner:** in the client's on-demand mode a row stays on the page after the row it follows is hidden. A junction's feed is always loaded whole.
- The guide is `docs/consumer/sync-gateway.md` in the codegen repository.

## CLI quick reference

```bash
# Project lifecycle
codegen init                       # scaffold this project's shared layer + config + skills
codegen project scan               # detect framework/ORM/architecture → propose config
codegen project config             # print the resolved codegen.config.yaml
codegen project access             # who can do what: permissions, roles, where each grant comes from
codegen project access --check     # exit 1 on any problem, a warning included. A permission no role is granted also stops `entity new`, which prints the lines to paste
codegen project sync               # what streams to the browser: feeds, the tables each reads, the permission that opens it
codegen project sync --check --database-url "$DATABASE_URL"  # exit 1 when that Postgres is missing something a feed needs
codegen update                     # re-sync vendored runtime + subsystems + skills after a package bump (when a release moves Drizzle, that comes first: see below)
codegen project upgrade-auth       # wire the ADR-043 auth guard (idempotent)

# Entities
codegen entity new entities/<file>.yaml   # generate one entity
codegen entity new --all                  # regenerate every entity in entities/
codegen entity new --all --dry-run        # preview
codegen entity list                       # tabular list
codegen entity validate --strict          # the check for CI: all `entity new` refuses, and more; writes nothing (warnings fail)
codegen junction new --all                # junctions/*.yaml — the old way to write a link; see the `entities` skill's links.md

# Subsystems (see the `subsystems` skill for wiring + order)
codegen subsystem                  # summary: installed vs available
codegen subsystem install <name>   # vendor a subsystem's runtime + inject its config block
codegen subsystem list
codegen subsystem remove <name>

# Skills
codegen skills install             # (re)vendor these consumer skills into .claude/skills
codegen skills list
```

**Junctions need their own command.** `entity new --all` renders each parent's junction fan-out
(`attach…` / `…List` on the parent service), but it does **not** write the junction modules
themselves (entity, repository, service, module; `between: [deal, contact]` lands in
`<modules_dir>/deal-contacts/`). Run `codegen junction new --all` as well, in either order. It
writes the junction modules, re-renders both parents and regenerates the barrels and relations
manifest, so the two commands together are idempotent:

```bash
codegen entity new --all && codegen junction new --all
```

In a git repository each stops on uncommitted changes where it writes, except files codegen wrote itself and nobody has
touched since. It names them: commit them. `--force` writes over generated files that were edited, never over an
uncommitted file codegen didn't make.

## Non-obvious rules

- **`codegen.config.yaml` is validated strictly.** An unknown or removed key (a
  typo, or `paths.entities_dir` — use `paths.entities`) stops every `codegen`
  command with an error naming the key and the keys expected there. Fix the
  key; there is no flag to skip validation. Block reference: `docs/CONSUMER-SETUP.md`
  › `codegen.config.yaml`.
- **Keys deleted with the `clean` pipeline fail that way too.** `generate.architecture`
  and its four toggles (ARCH-0), then `naming:`, `database:`, `behaviors:`, the 14
  `locations.backend*` names and `locations.dbSchemaServer` / `dbSchemaClient` /
  `dbMigrations` / `dbContextEngine` (ARCH-1). In **entity YAML**: `folder_structure:`,
  `file_grouping:`, `behavior_strategy:`. Delete the lines — backend emits one
  module folder per entity with fixed file names, so none of them had a meaning left.
  `expose:` lists ways in (`rest`, `trpc`, `mcp`); `repository` and `electric` are errors that say what to write.
- **Your app never reads `codegen.config.yaml`.** The keys it needs at boot —
  `openapi.*`, `jobs.pools`, the worker's
  `jobs.backend` / `jobs.extensions.*` — are validated and written into
  `src/generated/app-config.ts` (`openapiConfig`, `jobPools`,
  `jobWorkerOptions`), which `main.ts`, the subsystem barrel and `worker.ts`
  import. `worker.ts` holds no config value — never edit options into it.
  After editing one, regenerate (`codegen entity new --all` or any
  `codegen subsystem install`); a bad value fails there, naming the key.
- **`entity new` refuses to generate from a broken shared input.** A job
  YAML (`definitions/jobs/`), an app-pattern file your `patterns:` globs match
  or a provider YAML (`definitions/providers/`) that does not load or validate
  stops the whole run before anything is written — exit 1, the file and reason
  printed (`--json`: `failed[]`, `stopped: 'pre-flight'`) — whatever
  `--continue-on-error` says: every entity's output depends on them. So does
  a provider that serves a surface in a `runtime: vendored` project without
  `codegen subsystem install integration` (its adapter imports that subsystem's files), and
  everything else generation can't do: an index name Postgres would cut, a
  trigger on an event nobody declares, a role granted a permission that does
  not exist, a live feed of rows it can't keep to their owner. Only an `emits:`
  or `roles:` error skips its own entity and goes on (exit 1 at the end). Fix
  the file and re-run. **Run `codegen entity validate` in CI.** It writes
  nothing, refuses everything `entity new` refuses, and is the stricter of the
  two: `entity new` and its `--dry-run` accept a `queries:` entry on a field
  that isn't there, a `has_many` / `has_one` to an entity that isn't there, a
  metric over no measure, and a field an app pattern already adds as a column.
  A valid job YAML stops the run the same way when the integration
  subsystem is not installed — every arm's `read:` block types against it —
  naming the job, the arm and `codegen subsystem install integration`.
  `orchestration gen` stops the same way on a pattern file it cannot
  load; `entity validate` and `project inspect --kind analyze` report it as
  an error and exit 1.
- **YAML is `snake_case`; generated TS properties are `camelCase`.** The
  templates derive `accountId` from `account_id`. Entity names are singular
  `snake_case` (`opportunity`).
- **One backend layout.** Every entity is a module folder under
  `paths.modules_dir` (`src/modules/[<context>/]<plural>/`). There is no
  `generate.architecture` key; a config that sets it is rejected.
- **Barrels are wired once.** After the first `entity new`, add
  `...GENERATED_MODULES` to `app.module.ts` and `export * from
  './generated/schema'` to your schema root. Codegen keeps the barrel contents
  fresh; you never re-touch `app.module.ts` for new entities.
- **`drizzle.config.ts` names `./src/generated/schema.ts`** (`project init`
  writes it) **and any file with tables the app wrote by hand.** A hand-written
  file left out means the next migration drops its tables, and drizzle-kit
  doesn't ask. Don't add `subsystems-schema.ts` or a subsystem's schema
  file beside it: a table read twice is "duplicate column name". An older
  config that does gets a warning from `entity new`, `junction new` and
  `subsystem install` with the line to write. Run `entity new --all` before you change it, or the
  next migration drops the subsystems' tables.
- **Push with `codegen project database --push`, never a bare `drizzle-kit push`**: it also does what the schema can't
  say (`<generated>/database.sql`). A push is dev-loop-only, and one that fails halfway isn't undone: where the rows matter,
  `drizzle-kit generate` and `migrate`, or reviewable SQL with Atlas
  (`atlas migrate diff` → review → `atlas migrate apply`), then `codegen project database --apply`, and end the deploy
  with `--check`, which names every key that isn't in the database as generated.
- **`[database] not as generated: …` in the app's log** names a key a migration or a push never brought, or
  `database.sql` not applied. The line says which command fixes it.
- **When a release moves Drizzle, do that first and alone,** with the codegen you have (from 0.37.1; from an older one, take both in one step).
  1. With the old kit, `bunx drizzle-kit generate`: it must find nothing, or commit and apply what it writes.
  2. Exact `drizzle-orm` and `drizzle-kit`, no `^`, then `bunx drizzle-kit up` and `bunx drizzle-kit generate`, which must find nothing. Read the app's own queries against the
     guide's list. Commit.
  3. The new codegen, `codegen entity new --all`, and `codegen junction new --all` if there are junctions: the app doesn't start without them. Commit, and deploy both commits at once.

  The guide, with what to do when `up` refuses:
  https://github.com/pattern-stack/codegen-patterns/blob/main/docs/consumer/drizzle.md#moving-up-from-an-earlier-release-candidate
- **Upgrades need a re-sync.** After `bun add @pattern-stack/codegen@latest`, run
  `codegen update`. Without it, the installed subsystems and skills (and in
  vendored mode, `src/shared/**`) are stale against the new package. Crossing
  0.30.0 also needs `codegen project upgrade-auth` (see Authentication).
- **A field's `unique: true` means unique when present**, and per tenant under `tenant_scoped` (#511): any number of rows
  may have no value. A `queries:` entry's `unique: true` is a finder hint (single row) and emits no DDL (#484, #821).
- **Two empty values never collide, except that rows with no tenant count as one tenant**; write
  `nulls_not_distinct: true` on a `unique_indexes:` entry to make every empty value equal, or `false` to make none equal
  (PostgreSQL 15+). So a composite rule is freed by any one empty column. Entries also take `where:` (partial); see the
  entity YAML reference.

## Do not

- **Do not hand-edit anything under `src/generated/`** or the vendored
  `src/shared/**` runtime files — the next `entity new` / `codegen update`
  overwrites them. Need different behavior? Subclass the base in your own module.
- **Do not declare a fresh `DRIZZLE` token.** Import the one the generated
  `database.module.ts` imports: `@pattern-stack/codegen/runtime/constants/tokens`
  in package mode, `@shared/constants/tokens` in vendored mode. A second token has
  a different identity, and DI won't resolve it.
- **Do not add tables directly to `src/generated/schema.ts`.** Hand-authored
  tables go in your own file and are combined in the schema root re-export.
