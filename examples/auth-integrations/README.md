# auth-integrations starter

Canonical OAuth2 connection storage for apps using the
`@pattern-stack/codegen` auth subsystem (ADR-031 / `runtime/subsystems/auth/`).

The auth subsystem ships the abstract OAuth2 plumbing — `OAuth2RefreshStrategy`,
`AuthController`, `withAuthRetry`, encryption, error types, and a set of narrow
hexagonal ports for connection storage. It deliberately doesn't ship the
concrete `connections` table or the adapters that satisfy those ports, because
every consumer would need to fork them. **This starter is what plugs that gap.**

## What ships here

```
examples/auth-integrations/
  definitions/
    entities/
      connection.yaml                      # canonical entity (run cdp entity new)

  runtime/connections/                     # vendored next to the codegen-emitted
                                            #   connection entity module — i.e.
                                            #   <backend_src>/modules/connections/
                                            #   (override via paths.modules_dir).
    adapters/
      connection-reader.adapter.ts         # IConnectionReader impl
      connection-token-writer.adapter.ts   # IConnectionTokenWriter impl
      connection-grant-sink.adapter.ts     # IConnectionGrantSink impl
    facade/
      connections.service.ts               # consumer-facing facade
    oauth/
      use-cases/
        create-or-update-from-oauth-grant.use-case.ts
        mark-connection-requires-reauth.use-case.ts
        disconnect-connection.use-case.ts
        list-user-connections.use-case.ts
    connection-rows.ts                     # ConnectionRows: the rows the classes
                                            #   read and write (the generated
                                            #   repository satisfies it)
    connection-store.ts                    # createConnectionStore(rows, key):
                                            #   every class above, built once
    connections-auth.module.ts             # Nest only: @Global() — binds the three
                                            #   AUTH_CONNECTION_* tokens to the store's parts.
```

The classes are plain (no decorators), and `createConnectionStore` is the one place they are constructed. Under Nest,
`ConnectionsAuthModule` calls it with the generated `ConnectionRepository` and `ENCRYPTION_KEY`. Under
`target.wiring: pattern-stack` (S-2) the module isn't vendored: the generated `connections` system calls it with the same
repository and the `auth` system's key, and each provider's factory receives the store (its `reader` and
`tokenWriter` are what an `OAuth2RefreshStrategy` takes).

## How to install

```bash
codegen subsystem install auth               # one-time
codegen project upgrade-auth                 # Nest: AuthModule.forRoot(...) into app.module.ts
codegen subsystem install auth-integrations
codegen entity new connection                # emits the entity module next to the starter
```

Then, under Nest, add `ConnectionsAuthModule` to `AppModule.imports` after `AuthModule`, as the TODO in `app.module.ts` shows.

The `auth-integrations` install:
- copies `definitions/entities/connection.yaml` into your entities
  directory (`paths.entities`, default `entities/`).
- copies `runtime/connections/**` to `<backend_src>/modules/connections/`
  (override via `paths.modules_dir`), in both runtime modes: these files are
  yours to change. Their imports of the auth subsystem, and of `Access`, are
  pointed at the ones your app uses:

  | | Nest | `wiring: pattern-stack` |
  |---|---|---|
  | `runtime: package` (the default) | `@pattern-stack/codegen/subsystems` | `@pattern-stack/codegen/runtime/subsystems/auth/core` |
  | `runtime: vendored` | `<backend_src>/shared/subsystems/auth`, by relative path | `…/shared/subsystems/auth/core`, by relative path |

- lists `connection.read` and `connection.disconnect` under `access.nobody` in `codegen.config.yaml`: the store doesn't need
  them. A page that lists somebody's accounts asks for the first (`listByUser`), and one that ends them for the second
  (`disconnect`): take them out of `nobody`, and grant them to whoever uses that page. Each reaches the accounts the
  requester's scope does: their own, unless your app gave them `'org'` or `'superuser'` scope.
- appends a TODO to `<backend_src>/app.module.ts` reminding you to register
  `ConnectionsAuthModule` AFTER `AuthModule.forRoot(...)` (Nest only).
- under pattern-stack wiring: needs `auth` installed first, and skips
  `connections-auth.module.ts`.

`ConnectionsAuthModule` is `@Global()` because `AuthController` (inside
`AuthModule`'s injector) resolves the `AUTH_CONNECTION_*` providers exposed
by it.

## On a Hono app

Nothing to register: `<generated>/http.ts` mounts the connect and callback routes from your provider YAMLs. The steps
for one provider, start to end: [Connect Google for mail and calendar](../../docs/consumer/auth.md#connect-google-for-mail-and-calendar).

## Whose account gets saved

A person has one account per provider: a second connect replaces the first.

`AUTH_CONNECTION_GRANT_SINK` saves an account for the person who started the connect. The auth subsystem makes sure it is
theirs: only the browser that opened `GET /auth/:provider/connect` can finish it. Any other gets a 403 before the
provider is called, and so does somebody else who is signed in to that browser by then. Your part:

- Send the person's own browser to that route, on the same host as `redirectUriBase` (a link, a button or a popup), and pass
  `redirect` as a path on that site.
- Use `SameSite=Lax` for your app's own session cookie. With `Strict` the callback can't see who is signed in.
- If you write your own connect routes, build them on `startOAuthConnect` and `finishOAuthConnect` from the auth subsystem. Call
  the first inside the requester, because the tenant is read there, and save inside `access.runAs(storeAs, …)`.

If you made `connection` `tenant_scoped`, an account is saved in the tenant its connect was started in. See `docs/specs/AUTH-1.md`.
If some people sign in with no tenant (your sign-in says `tenantId: null` for them), write `tenant_scoped: { nullable: true }`:
with `true` their callback ends in a `TenantRequiredError` and the account isn't saved. A sign-in that leaves `tenantId` out
is refused with both, so say `null`.

## Whose connection it is

A connection belongs to the user who made it (`user_tracking`), and it holds that user's encrypted tokens. So it has no way in
from outside: `api: false` (no route, no OpenAPI schema), no generated write or command, and no Electric shape. Only the
store's classes write it, because only they encrypt. To show a user their connections, write a route of your own over
`ConnectionsService.listByUser`, which leaves the encrypted tokens out.

Every read and write runs as someone, or throws:

| Path | Runs as |
|---|---|
| the OAuth callback | whoever started the connect, in the tenant they started it in; when somebody else is signed in, it is refused with a 403 |
| the facade, from one of your routes | the caller: another user's id finds nothing |
| the reader and the token writer, from a job (a background refresh) | the job, which reads every user's |
| the reader and the token writer, from a request | the caller, so a request can't call out with someone else's connection |

A connection that one user shares with others needs `'org'` scope around the call.

The generated frontend has nothing for `connection`, as for every `api: false` entity. Build a settings page over your own route.

An app that vendored `connection.yaml` earlier: `entity new` stops on it, because its routes give out both encrypted columns.
Delete its `user_id` field and add `user_tracking`, `api: false`,
`generate: { writes: false, commands: false, lifecycle_events: false }` and `sync: api`, as this copy has them, then run
`entity new connection`. The table doesn't change; the `/connections` routes go. Delete what they leave on disk
(`connection.controller.ts`, and the create, update and delete use cases), and take this copy's `connection-rows.ts`, its token
writer, its three use cases and, under Nest, its `connections-auth.module.ts`: with `writes: false` the generated service can't
save a refreshed token, so the store takes the repository. Once that is deployed, and only then, delete the tokens the event table was given:
`DELETE FROM domain_events WHERE type LIKE 'connection.%'`.

`codegen subsystem install auth-integrations --force` makes all of those edits: it writes the YAML and the starter's files again,
over yours. Read the diff and put your own changes back.

## Two interfaces, two purposes

The auth subsystem requires three narrow ports:

| Token                            | Port                       | Used by                        |
| -------------------------------- | -------------------------- | ------------------------------ |
| `AUTH_CONNECTION_READER`        | `IConnectionReader`       | `OAuth2RefreshStrategy.resolve` |
| `AUTH_CONNECTION_TOKEN_WRITER`  | `IConnectionTokenWriter`  | `OAuth2RefreshStrategy.resolve` |
| `AUTH_CONNECTION_GRANT_SINK`    | `IConnectionGrantSink`    | `AuthController.callback`       |

These stay narrow on purpose — a non-codegen consumer with a hand-rolled
connections table can satisfy them without pulling in the rest of this
starter.

The starter's `ConnectionsService` is **a separate, richer interface** that
your app code (controllers, handlers, frontend-facing routes) talks to
directly. It composes the use cases, applies encryption, and exposes
consumer-shaped methods like `findByUserAndProvider`, `listByUser`,
`createOrUpdateFromOAuthGrant`, `markRequiresReauth`, and `disconnect`.

Same precedent as EAV: `FieldValueService.upsertFieldsTransactional` is
wider than `IFieldValueRepository.upsertCurrentValues`.

## No generated routes

`connection.yaml` says `api: false` and `generate: { commands: false }`. A generated `GET /connections` would answer with
every user's rows, the token ciphertexts among the columns. `ConnectionsService` is the way in, and `listByUser` strips them.

## `scopes` is `json`, not `string_array`

This is deliberate. The codegen `string_array` field type currently emits
`z.unknown()` in generated DTOs (open bug #281). Storing as `json` keeps the
column shape correct (`jsonb` holding `string[]`) without DTO regressions.
Once #281 lands, the field can be re-typed to `string_array` without behavior
change.

**Do not "clean up" to `string_array` until #281 ships.**

## `provider` is `string`, not `enum`

Adding a new provider (`google`, `gusto`, …) should be a code change (a new
`IProviderStrategy` registered in `STRATEGY_REGISTRY`), not a YAML/migration
change. The string column matches the strategy registry's key type and
supports any provider slug your app cares about.

## Smoke checklist

After install:

- [ ] `ConnectionsService.findByUserAndProvider(userId, 'hubspot-crm')`
      returns `null` for missing rows, decrypted-creds for present rows.
- [ ] `createOrUpdateFromOAuthGrant({ userId, provider, accessToken, ... })`
      upserts on `(user_id, provider)`. Re-running with a different access
      token replaces the prior token; omitting `refreshToken` keeps the
      existing ciphertext, unless both grants name an `externalAccountId` and
      they differ.
- [ ] Start a connect, copy the provider's link into a private window and approve there: the callback answers 403 and
      nothing is saved.
- [ ] `markRequiresReauth(connectionId)` flips status to `requires_reauth`.
- [ ] `disconnect(connectionId)` flips status to `revoked` and clears the
      stored ciphertexts. Another user's id changes nothing, as an id that
      names no row does.
- [ ] `OAuth2RefreshStrategy.resolve()` end-to-end refresh works against a
      provider-strategy you've registered (out of scope — provider strategies
      are consumer-side per ADR-031).

## Related

- ADR-031 — auth subsystem (Accepted)
- #285 — this starter (tracking issue)
- #286 — `AuthController` + connection-store ports (merged in PR #289)
- #287 — `cdp subsystem install auth-integrations` template (follow-up)
