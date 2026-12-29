# Consumer Setup — Auth subsystem

> Part of the [Consumer Setup](../CONSUMER-SETUP.md) reference, split out for focused reading. In-project coding agents get the same material (progressively disclosed) from the `subsystems` skill (wiring) under `.claude/skills/`.

## Auth subsystem

The auth subsystem (ADR-031) ships `IAuthStrategy`, the abstract
`OAuth2RefreshStrategy` template-method base, `withAuthRetry`, token-at-rest
encryption (`IEncryptionKey` / `EnvEncryptionKey`), an OAuth state store, and
the two routes of an OAuth connect (`AuthController`).

### Install

```bash
codegen subsystem install auth
codegen project upgrade-auth     # adds AuthModule to AppModule, on the memory store
bunx drizzle-kit generate        # auth_oauth_state is in src/generated/schema.ts
```

The install adds the `auth:` block to `codegen.config.yaml` and puts the state table in the
schema. If `generate` asks for `drizzle-kit up`, an older drizzle-kit made your migrations: see
[Moving up](./drizzle.md#moving-up-from-an-earlier-release-candidate). With the vendored runtime it also copies the runtime and adds the two env vars.
`SUBSYSTEM_MODULES` does not compose auth, so `AppModule` registers it. **`AuthModule` is no sign-in:**
an app with entity routes or live feeds doesn't start until you bind an `IUserContext`
([An app nobody can sign in to](../CONSUMER-SETUP.md#an-app-nobody-can-sign-in-to)). For the connect and
callback routes, make the entry say this (vendored projects import from
`./shared/subsystems/auth`):

```ts
import { AuthModule } from '@pattern-stack/codegen/runtime/subsystems/auth/index';

@Module({
  imports: [
    DatabaseModule,
    AuthModule.forRoot({
      encryptionKey: 'env',        // or: { useClass: MyKmsEncryptionKey }
      oauthStateStore: 'drizzle',  // or: 'memory' (the default), { useClass: RedisOAuthStateStore }
      enableController: true,      // the connect and callback routes
      redirectUriBase: process.env.AUTH_REDIRECT_URI_BASE,
    }),
    // ... other subsystems + GENERATED_MODULES
  ],
})
export class AppModule {}
```

`AuthModule` is `global: true`. It provides `ENCRYPTION_KEY` and
`OAUTH_STATE_STORE` tokens. Defaults: `EnvEncryptionKey` (reads
`INTEGRATION_TOKEN_ENCRYPTION_KEY` from env) and `MemoryOAuthStateStore`.

### The state table

`oauthStateStore: 'drizzle'` keeps its states in `auth_oauth_state`. Once auth is installed,
in either runtime mode, the table is in `src/generated/schema.ts`, which
`drizzle.config.ts` reads: there is nothing to add to that config. If yours lists a file for
this table too, take it out. drizzle-kit stops on a table it reads twice.

A state is refused ten minutes after it was made. The row of a connect nobody
finished stays, and `DELETE FROM auth_oauth_state WHERE expires_at < now()` is safe
at any time.

### Env vars

- `INTEGRATION_TOKEN_ENCRYPTION_KEY` — 32-byte base64 string. Required when
  `encryptionKey: 'env'`. Generate with `openssl rand -base64 32`.
- `AUTH_REDIRECT_URI_BASE` — the public URL of this server, path prefix included.
  A provider sends people back to `<base>/auth/<provider>/callback`. Use `https`
  outside development.

### Environment setup

The memory store is for one process, in development: a state made by one process
is unknown to the next. Production uses `oauthStateStore: 'drizzle'` (the
`auth_oauth_state` table), or a store of your own as a provider:

```ts
AuthModule.forRoot({
  oauthStateStore: { useClass: RedisOAuthStateStore },
});
```

A store of your own keeps every field of the record, `browserKeyHash`, `tenantId` and
`roles` included, and says how long a state lives as `ttlMs`. A `tenantId` of `null` and one of
`undefined` are two answers, and so are `roles: []` and none, so keep them apart.

Same for `EnvEncryptionKey` — production wants a KMS-backed impl
(`{ useClass: KmsEncryptionKey }`). The subsystem ships the env-backed
default for local dev + CI.

### Connect and callback

| Route | Who opens it | What it does |
|---|---|---|
| `GET /auth/:provider/connect?redirect=/settings/connections` | someone signed in | sends their browser to the provider |
| `GET /auth/:provider/callback` | the provider, with that browser | saves the tokens, then sends the browser to `redirect` |

Only the browser that opened `connect` can finish it: `connect` sets a cookie, and
`callback` answers 403 to a browser without it. Otherwise somebody who was sent the
provider's link, and approved, would have their account saved as the sender's.
Somebody else who is signed in to that browser by then gets the 403 too, if their
session comes back with the provider's redirect. The account is saved in the tenant
the connect was started in.

- Send the person's own browser to `connect`: a link, a button or a popup, on the
  same host as `redirectUriBase`. Don't fetch it and open the provider's link
  somewhere else.
- `redirect` is a path on this site. Anything else is a 400.
- A 403 for everybody means that people open `connect` on another host than the
  callback's, or over `http` when the callback is `https`. The log names the
  address they must start on.
- Use `SameSite=Lax` for your app's own session cookie. A browser leaves a `Strict`
  one out of the provider's redirect, so `callback` can't see that somebody else is
  signed in, and saves their account as the starter's.
- The account is saved as the person who started the connect, in the tenant and with the roles
  they had there, whether or not they are signed in when they come back. That is the user your
  sign-in names for the request that opens `connect`.
- An admin who acts as one of your users can't connect an account: it would be the admin's own,
  saved as that user's. `connect` answers 403 `acting_as_another`, and `callback` refuses too, **when
  your sign-in sets `actedBy`** to the admin's id. Without it nobody can tell, and it is saved.

Who each request is from, what a public route runs as, and what your sign-in may read are in
[Who a request runs as](../CONSUMER-SETUP.md#who-a-request-runs-as). So is the step for an app that takes a tenant from the host: only
where nobody is signed in, or a member of one tenant could read another's rows through its host.

A live feed asks for the same permission as the entity's service ([What opens a feed](sync-gateway.md#what-opens-a-feed)). A link between two
entities has no permission of its own: whoever may read one end may read the link. Its feed gives them the link's own fields and the other end's id,
never the other end's row. **A list of links in your own code does give that row, whole**: `listAssoc` on the link's service, and the list a junction
puts on each end's service. No route calls either, so ask for the other end's `read` yourself before you send one on.

**A Hono app** (`target.http: hono`) has the same two routes once `auth` and the connections starter are installed: nothing to
register, `<generated>/http.ts` mounts them for every active `oauth2` provider that serves a surface, with the strategy your
`<slug>.provider.factory.ts` returns. For a provider that nobody connects (client credentials, or routes of your own), say
`connect: false` under `auth:` in its YAML. Every name under `/auth/` that isn't a connected provider's is yours. If people sign in
to your app with a provider they also connect, give the sign-in another callback, `/sign-in/google/callback` say.

`docs/specs/AUTH-1.md` has the flows this affects (another origin, popups, iframes,
native apps) and what an existing app does on upgrade.

### Implement a provider strategy

Auth strategies are per-provider (Salesforce, HubSpot, Gmail, …) and live
in the integration module, not the subsystem. Each extends
`OAuth2RefreshStrategy` and overrides four hooks:

```ts
import {
  OAuth2RefreshStrategy,
  type ParsedRefreshResponse,
  type DecryptedConnection,
  type AuthCredentials,
} from '@pattern-stack/codegen/runtime/subsystems/auth/index';

export class SalesforceAuthStrategy extends OAuth2RefreshStrategy {
  protected readonly provider = 'salesforce-crm';
  protected readonly defaultExpiresInSec = 7200;

  protected tokenEndpoint(): string {
    return `https://${this.config.authDomain}/services/oauth2/token`;
  }

  protected refreshBodyExtras(): Record<string, string> {
    return {
      client_id: this.config.clientId,
      client_secret: this.config.clientSecret,
    };
  }

  protected parseRefreshResponse(raw: unknown): ParsedRefreshResponse {
    const r = raw as { access_token: string; refresh_token?: string; expires_in?: number };
    return {
      accessToken: r.access_token,
      refreshToken: r.refresh_token,
      expiresInSec: r.expires_in,
    };
  }

  protected buildCredentials(
    accessToken: string,
    connection: DecryptedConnection,
    refreshRaw?: unknown,
  ): AuthCredentials {
    const raw = refreshRaw as { instance_url?: string } | undefined;
    return {
      accessToken,
      instanceUrl:
        raw?.instance_url ??
        (connection.providerMetadata?.['instanceUrl'] as string),
      apiVersion: this.config.apiVersion,
    };
  }
}
```

Register the strategy under a provider-specific token in your integration
module (there is no central `AUTH_STRATEGY` token):

```ts
export const SALESFORCE_AUTH_STRATEGY = Symbol('SALESFORCE_AUTH_STRATEGY');

@Module({
  providers: [
    {
      provide: SALESFORCE_AUTH_STRATEGY,
      useFactory: (reader, writer) =>
        new SalesforceAuthStrategy({
          connectionReader: reader,
          tokenWriter: writer,
          // ... provider config
        }),
      inject: [AUTH_CONNECTION_READER, AUTH_CONNECTION_TOKEN_WRITER],
    },
  ],
  exports: [SALESFORCE_AUTH_STRATEGY],
})
export class SalesforceAuthModule {}
```

### Connection-store ports — app-supplied

`OAuth2RefreshStrategy` depends on two narrow ports that read/write
connection rows. Consumers supply these as thin adapters over whatever
service owns the `connection` entity:

```ts
@Injectable()
export class ConnectionStoreAdapter
  implements IConnectionReader, IConnectionTokenWriter
{
  constructor(
    private readonly service: ConnectionService,
    private readonly refreshUseCase: RefreshConnectionUseCase,
  ) {}

  findByIdDecrypted(id: string) {
    return this.service.findByIdDecrypted(id);
  }

  persistRefresh(update: ConnectionTokenUpdate) {
    return this.refreshUseCase.execute(update);
  }
}

@Module({
  providers: [
    ConnectionStoreAdapter,
    { provide: AUTH_CONNECTION_READER, useExisting: ConnectionStoreAdapter },
    { provide: AUTH_CONNECTION_TOKEN_WRITER, useExisting: ConnectionStoreAdapter },
  ],
  exports: [AUTH_CONNECTION_READER, AUTH_CONNECTION_TOKEN_WRITER],
})
export class ConnectionStoreModule {}
```

Or install the starter, which has both ports and the callback's grant sink over a
`connection` entity of its own:

```bash
codegen subsystem install auth-integrations
codegen entity new connection
```

It copies the entity's YAML into `paths.entities` and its classes into
`src/modules/connections/`, in either runtime mode: they are your files. They import the
auth subsystem from where your app has it, `@pattern-stack/codegen/subsystems` or, in a
vendored project, `src/shared/subsystems/auth`. Then add `ConnectionsAuthModule` to
`AppModule`, after `AuthModule`:

```ts
import { ConnectionsAuthModule } from './modules/connections/connections-auth.module';
```

A connection belongs to its user and has no HTTP surface: the starter's
[README](../../examples/auth-integrations/README.md) says who each path runs as.

**A connection's tokens never leave the app.** `codegen entity new` stops on any entity
that would give out a column whose name ends in `_encrypted`, in any spelling, unless it is
a boolean, a number or a date. It does not look for `secret`, `api_key`, `token` or
`password`: don't trust it for those. If it stops on your own copy
of `connection.yaml`, you vendored the starter before it was closed, and your app has been
serving both tokens, encrypted, on `GET /connections`. Write in that file:

```yaml
api: false                                      # no route, procedure, tool or feed
generate: { writes: false, commands: false }    # only the store writes it, because only it encrypts
```

and `sync: api` in its `entity:` block. `/connections` is then gone. For a settings page,
write a route of your own over `ConnectionsService.listByUser`, which leaves the tokens out.
The starter's README lists the rest of what changed in the file, and what to delete.

### Retry-once on session-expired

`withAuthRetry` wraps an op with resolve → run → force-refresh-on-session-
expired → retry once → propagate. Provider error classes participate by
extending `SessionExpiredError` OR by setting
`isSessionExpired === true` on their instances (duck-typed marker):

```ts
import { withAuthRetry } from '@pattern-stack/codegen/runtime/subsystems/auth/index';

const result = await withAuthRetry(salesforceAuth, connectionId, (creds) =>
  salesforceClient.listOpportunities(creds),
);
```

A custom classifier is supported via the options third argument when the
marker isn't practical.
