<!-- managed by @pattern-stack/codegen — re-run `codegen skills install` to refresh. Edit the package source, not this vendored copy. -->

# Subsystem wiring & registration order

The exact `forRoot` signatures and a complete `app.module.ts` example. All
modules are `global: true` — register once here; inject the token anywhere.

## Complete `app.module.ts`

```ts
import { Global, Module } from '@nestjs/common';
import { DatabaseModule } from './shared/database/database.module';
import { GENERATED_MODULES } from './generated/modules';
import { OPENAPI_REGISTRY, OpenApiRegistry } from './shared/openapi';

import { EventsModule } from '@shared/subsystems/events';
import { JobsEngineModule } from '@shared/subsystems/jobs';
import { jobDefinitions } from './generated/jobs';
import { jobLimiters, jobsInProcessOptions } from './generated/app-config';
import { CacheModule } from '@shared/subsystems/cache';
import { StorageModule } from '@shared/subsystems/storage';
import { IntegrationModule } from '@shared/subsystems/integration';
import { BridgeModule } from '@shared/subsystems/bridge';
import { ObservabilityModule } from '@shared/subsystems/observability';

@Global()
@Module({
  providers: [{ provide: OPENAPI_REGISTRY, useValue: new OpenApiRegistry() }],
  exports: [OPENAPI_REGISTRY],
})
class OpenApiModule {}

@Module({
  imports: [
    // 1. database first — provides DRIZZLE
    DatabaseModule,
    // 2. openapi registry singleton
    OpenApiModule,
    // 3. events
    EventsModule.forRoot({ backend: 'drizzle' }),
    // 4. jobs — @pattern-stack/jobs: the registry, the limiters, the in-process executor (worker: true = embedded)
    JobsEngineModule.forRoot({ definitions: jobDefinitions, worker: true, limiters: jobLimiters, inProcess: jobsInProcessOptions }),
    // 5. cache / storage / integration
    CacheModule.forRoot({ backend: 'drizzle' }),
    StorageModule.forRoot({ backend: 'local' }),
    IntegrationModule.forRoot({ backend: 'drizzle' }),
    // 6. bridge — AFTER events + jobs
    BridgeModule.forRoot({ backend: 'drizzle', multiTenant: false }),
    // 7. observability — LAST (composes the siblings above)
    ObservabilityModule.forRoot({ reporters: { bridgeMetrics: true } }),
    // 8. your generated entity modules
    ...GENERATED_MODULES,
  ],
})
export class AppModule {}
```

## Per-subsystem `forRoot`

| Module | Signature | Notes |
|---|---|---|
| `EventsModule` | `forRoot({ backend, multiTenant?, pools? })` | `backend: 'drizzle' \| 'memory'`. `pools` restricts this process's drain loop to specific event lanes. |
| `JobsEngineModule` | `forRoot({ definitions, worker, limiters?, inProcess? })` | `@pattern-stack/jobs` on the app's Postgres (JOBS-3). `definitions` = the generated `jobDefinitions` (plain jobs and job factories, whose dependencies it resolves from any module); `worker` runs the executor here; `limiters` / `inProcess` come from the generated app-config. |
| `CacheModule` | `forRoot({ backend })` | optionally registers a cleanup job when jobs is present. A key names everything its value depends on, the tenant and the user included: two callers of one key share one value, and `getOrSet` computes it as whoever called first. |
| `StorageModule` | `forRoot({ backend })` | `backend: 'local' \| 'memory'`. Implement S3/GCS by implementing the storage protocol. |
| `IntegrationModule` | `forRoot({ backend, multiTenant? })` | wires the cursor store / run recorder / differ ports — NOT the orchestrator (that's per-entity; see the `integration` skill). |
| `BridgeModule` | `forRoot({ backend, multiTenant?, registry? })` | must come after events + jobs; its drain hook starts runs with `JobStarter`. |
| `ObservabilityModule` | `forRoot({ reporters? })` | read-only facade; `reporters.bridgeMetrics: true` opts into the 60s bridge sampler. Register last. |
| `AuthModule` | `forRoot({ encryptionKey, oauthStateStore, enableController?, redirectUriBase? })` | `global: true`; provides `ENCRYPTION_KEY` + `OAUTH_STATE_STORE`. `oauthStateStore: 'memory' \| 'drizzle'` (or your own provider). `enableController: true` mounts the OAuth routes below. Register before `ConnectionsAuthModule`. |

## Connecting a provider account (auth)

A Hono app (`target.http: hono`) has both routes below in `<generated>/http.ts` once `auth` and the connections starter are
installed: nothing to register, and no `AuthModule`. Start to end, with Google's files:
https://github.com/pattern-stack/codegen-patterns/blob/main/docs/consumer/auth.md#connect-google-for-mail-and-calendar

With `enableController: true`, `AuthController` serves two routes:

- `GET /auth/:provider/connect?redirect=/settings/connections`: for someone signed in. Sends their browser to the
  provider.
- `GET /auth/:provider/callback`: where the provider sends that browser back. Saves the tokens, then sends the browser to
  `redirect`.

**Only the browser that started a connect can finish it.** `connect` sets a cookie, and `callback` answers 403
(`oauth_connect_refused`) to a browser without it, and to somebody else who is signed in to that browser by then. That stops
one person's account from being saved as another's. The account is saved as the person who started the connect, in the tenant and
with the roles they had there. So:

- **Send the browser itself to `/auth/:provider/connect`**: a link, a button, or a popup. Never fetch it and open the
  provider's link somewhere else (a native app, an email): that is refused.
- **Open it on `redirectUriBase`'s own host, over `https` when that is.** The cookie is that address's only. If every connect
  is refused, this is why, and the log says where they must start.
- **Use an `https` `redirectUriBase` outside development.** Only then can no other subdomain set the cookie.
- **`redirect` is a path on this site.** Another site's address is a 400 (`redirect_not_a_path`). To end on a front end
  with its own origin, redirect to a route of yours that sends people there.
- **Your app's own session cookie is `SameSite=Lax`.** A browser leaves a `Strict` one out of the provider's redirect, so
  `callback` can't see that somebody else is signed in, and saves their account as the starter's.
- **Your own `IOAuthStateStore`** keeps every field of the record, `browserKeyHash`, `tenantId` and `roles` included (`null`
  and `undefined` are two answers, and so are `[]` and none), and says its `ttlMs`.
- **Your own connect routes.** On Hono you write none: they are generated. `auth.connect: false` in a provider's YAML is for a
  provider nobody connects, or whose routes are your own. Routes of your own call `startOAuthConnect` / `finishOAuthConnect` /
  `forgetOAuthConnect` from the auth subsystem, not the state store. Call `startOAuthConnect` inside the requester, because the
  tenant and the roles are read there, and save the account inside `access.runAs(storeAs, …)`, which `finishOAuthConnect` returns.
- **A connect is for the request's requester.** With `resolveRequester` in your `IUserContext`, that is the user it names;
  `getCurrentUserId` is asked only where the first isn't there. **If an admin can act as one of your users, set `actedBy`** to the
  admin's id there: `connect` then answers 403 `acting_as_another`. Without it the admin's own account is saved as that user's.

**The state table.** `oauthStateStore: 'drizzle'` keeps its states in `auth_oauth_state`. Once auth is installed, in either
runtime mode, the table is in `src/generated/schema.ts`, which `drizzle.config.ts` reads. Don't list a file for it there
too: drizzle-kit stops on a table it reads twice.

**Upgrading an app that already has the table:** run `codegen subsystem install auth --force` (vendored runtime), then
`bunx drizzle-kit generate` (if it asks for `drizzle-kit up`, an older drizzle-kit made the migrations folder: run `bunx drizzle-kit up`, commit
the snapshots, and generate again), and apply the migration before the new release starts. It adds `browser_key_hash`, `tenant_id` and `roles`,
or those of them the app doesn't have. When it adds the first, connects under way are started again.

## Pool configuration (jobs)

Pools live in `codegen.config.yaml` and are generated into `app-config.ts` as limiters, not written in `forRoot`:

```yaml
jobs:
  worker_mode: embedded
  pools:
    batch: { concurrency: 10 }     # interactive (20) and batch (5) always exist
    reports: { concurrency: 2 }
```

A step names its pool as `step({ limiter: 'reports' })`. Every executor runs every pool; scale by adding processes
(`worker_mode: standalone` + `bun src/worker.ts`). See the `jobs` skill.

## Multi-tenancy opt-in (events / integration / bridge)

Three coordinated steps — never a runtime-only toggle:

1. Flip the config flag, e.g. `events.multi_tenant: true` in
   `codegen.config.yaml`.
2. With `runtime: vendored`, re-run the install to re-emit the tenancy-aware schema:
   `codegen subsystem install <name> --force`.
   It writes over that subsystem's runtime files and its schema file and keeps your config block (commit first).
   (Not `--force-config`: it replaces your whole block with the default one.)
3. Pass `multiTenant: true` to that subsystem's `forRoot(...)`, and migrate for
   the new `tenant_id` column(s): `drizzle-kit generate`, read the SQL, `drizzle-kit migrate`.

With `multiTenant: true`, the enforcement sites throw a `MissingTenantIdError`
when a tenant id is required but absent (explicit `null` is allowed for
tenant-less / cross-tenant work). An event takes its requester's tenant when it
names none.

**For events it isn't opt-in in an app that has tenants.** Once an entity is `tenant_scoped`, `entity new` stops until
`events.multi_tenant` is on, and prints the line: a handler has no tenant otherwise, and can't read that entity.
`subsystem install events` turns it on in such a project, and `subsystem install identity` in an app that has events.
`integration.multi_tenant` is the same: refused off in such an app, and turned on by the same two installs.

## Why ordering matters (the dependency graph)

- **bridge → events + jobs.** The bridge's drain hook runs inside the events
  outbox drain and starts runs with the jobs subsystem's `JobStarter`. Without
  events + jobs registered it has nothing to consume and nothing to start.
  (A job run's tenant is its start's; jobs has no `multi_tenant` flag. In an app with a `tenant_scoped` entity a start has
  to name one: `start(key, input, { tenantId })`.)
- **observability → events/jobs/bridge/integration (optional).** It composes the read
  ports of whatever siblings exist, via optional DI. Register it last so those
  ports are already bound; missing siblings are simply omitted from its output.
- **auth-integrations → auth.** The integration adapters need the encryption key
  + token provided by `AuthModule`. A connection belongs to its user: it has no route of
  its own, and each read of one runs as somebody (the starter's README has the table).

Until the CLI enforces this graph, treat this file as the source of truth and
keep `app.module.ts` in the order above.
