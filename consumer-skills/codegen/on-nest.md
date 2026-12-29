<!-- managed by @pattern-stack/codegen — re-run `codegen skills install` to refresh. Edit the package source, not this vendored copy. -->

# codegen on NestJS

Read `SKILL.md` first. This file is for an app whose `codegen.config.yaml` has no `target.wiring`, or says `nest`.

## What you own and what codegen writes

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
- **In a controller of your own, give out public columns**: a service's `get` and `page` do; put any other row (a
  write's, `list`, `findById`, a query) through `publicContact(row)` and its like, from `src/generated/public.ts`
  ([how](https://github.com/pattern-stack/codegen-patterns/blob/main/docs/CONSUMER-SETUP.md#what-a-route-of-your-own-gives-out)).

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
  that is for everybody (below). A blank user id or role is nobody.
- `AuthModule.forRoot` binds `AuthenticatedGuard` globally, for the app's own
  routes too. Any route not marked `@Public()` returns 401 when the request has
  no authenticated requester.
- **An app with entity routes, relationship routes or a live feed and no sign-in doesn't start**, on
  either target: no `IUserContext` under `AUTH_USER_CONTEXT`, or no `requester`
  and no identity on Hono. Nothing in `main.ts` does it and no config key turns it
  off. A worker or a script starts. The ways out are in
  [CONSUMER-SETUP.md, An app nobody can sign in to](https://github.com/pattern-stack/codegen-patterns/blob/main/docs/CONSUMER-SETUP.md#an-app-nobody-can-sign-in-to): the app's own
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
  `main.ts` doesn't see it: [CONSUMER-SETUP.md](https://github.com/pattern-stack/codegen-patterns/blob/main/docs/CONSUMER-SETUP.md), "A session or parsed cookies on Nest".

**Upgrading from before 0.30.0:** after bumping the package, run
`codegen project update`, then `codegen project upgrade-auth`. The latter is
idempotent: it wires `AuthModule` into `app.module.ts`. An older `main.ts`'s own
check for a sign-in no longer compiles: delete it. Then bind your own `IUserContext`, backed by your session or
JWT scheme.

## The browser's code

`generate: { frontend: true }` writes it: `browser.md`.

## Config, wiring and tokens

- **Your app never reads `codegen.config.yaml`.** The keys it needs at boot —
  `openapi.*`, `jobs.pools`, the worker's
  `jobs.backend` / `jobs.extensions.*` — are validated and written into
  `src/generated/app-config.ts` (`openapiConfig`, `jobPools`,
  `jobWorkerOptions`), which `main.ts`, the subsystem barrel and `worker.ts`
  import. `worker.ts` holds no config value — never edit options into it.
  After editing one, regenerate (`codegen entity new --all` or any
  `codegen subsystem install`); a bad value fails there, naming the key.
- **Barrels are wired once.** After the first `entity new`, add
  `...GENERATED_MODULES` to `app.module.ts` and `export * from
  './generated/schema'` to your schema root. Codegen keeps the barrel contents
  fresh; you never re-touch `app.module.ts` for new entities.
- **Do not declare a fresh `DRIZZLE` token.** Import the one the generated
  `database.module.ts` imports: `@pattern-stack/codegen/runtime/constants/tokens`
  in package mode, `@shared/constants/tokens` in vendored mode. A second token has
  a different identity, and DI won't resolve it.
