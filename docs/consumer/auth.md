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

## Connect Google for mail and calendar

For a Hono app on Postgres (`--wiring pattern-stack --http hono`). When you are done, a person clicks a link, approves at
Google, and your code gets an access token to read their mail and calendar.

You need a generated app with a sign-in that **the browser sends by itself, so a cookie**
([Who is asking](../CONSUMER-SETUP.md#who-is-asking); with identity, [a cookie sign-in](../../consumer-skills/codegen/on-hono.md#who-is-asking)).
A browser that opens a link sends no header of yours.

This page is written for an app with households (`codegen subsystem install identity`, a household being a workspace): each
connection, email and meeting belongs to one household. The link has to name the household, so set
`identity.workspace_from: path`. An app without households leaves out every `tenant_scoped: true`.

### 1. Install

```bash
codegen subsystem install auth
codegen subsystem install auth-integrations   # the connections and their tokens
codegen subsystem install integration         # without it a vendored app stops at start
bun add @pattern-stack/codegen-mail @pattern-stack/codegen-calendar
```

### 2. Set up Google

In [Google's console](https://console.cloud.google.com/), in a project of your own:

1. In the API Library, enable the **Gmail API** and the **Google Calendar API**.
2. Under **Google Auth Platform**, fill in **Branding**. Under **Audience**, pick **External** and add your own Google account
   as a test user: while the app is in "Testing", only test users can approve.
3. Under **Data Access**, add the scopes `openid`, `https://www.googleapis.com/auth/gmail.readonly` and
   `https://www.googleapis.com/auth/calendar.readonly`.
4. Under **Clients**, create a client of type **Web application**. As its authorized redirect URI enter
   `<AUTH_REDIRECT_URI_BASE>/auth/google/callback`, for example `http://localhost:3000/auth/google/callback`. It must match
   to the letter: scheme, host, port, case, trailing slash. Google takes `http` only for localhost. Copy the client secret
   now: it is shown once.

Gmail's read scope is one Google calls **restricted**, so a public app has to pass Google's verification. The console says
what each scope needs.

### 3. Settings

```bash
# .env
AUTH_REDIRECT_URI_BASE=http://localhost:3000      # where people reach this app, no trailing slash
INTEGRATION_TOKEN_ENCRYPTION_KEY=                  # openssl rand -base64 32; tokens are stored encrypted with it
GOOGLE_CLIENT_ID=
GOOGLE_CLIENT_SECRET=
```

`entity new` lists every setting in `.env.example`.

### 4. The files

The strategy and the YAML are found by the alias `@app`. Add it to `compilerOptions.paths` in `tsconfig.json`:

```json
"@app/*": ["./src/*"]
```

`definitions/providers/google.yaml`:

```yaml
# One provider for Gmail and Google Calendar: a person approves once, for both.
slug: google
display_name: Google
auth:
  type: oauth2
  strategy: '@app/integrations/providers/google/strategy#GoogleStrategy'
  # The same list as `GOOGLE_SCOPES` in the strategy, which is what Google is asked for.
  scopes:
    - openid
    - https://www.googleapis.com/auth/gmail.readonly
    - https://www.googleapis.com/auth/calendar.readonly
client:
  class: '@app/integrations/providers/google/strategy#GoogleClient'
  base_url: https://www.googleapis.com
surfaces: [mail, calendar]
settings:
  client_id: { description: The client ID of your web application in Google's console }
  client_secret: { secret: true, description: The client secret of that application }
```

`src/integrations/providers/google/strategy.ts`:

```ts
// Google sign-in for one account: the consent page, the exchange of the code, and the refresh.
import {
  OAuth2RefreshStrategy,
  type AuthCredentials,
  type ExchangedTokens,
  type OAuth2RefreshStrategyOptions,
  type ParsedRefreshResponse,
} from '@pattern-stack/codegen/runtime/subsystems/auth/core';

const AUTHORIZE_URL = 'https://accounts.google.com/o/oauth2/v2/auth';
const TOKEN_URL = 'https://oauth2.googleapis.com/token';

/** What Google is asked for. `openid` says which account it is. Keep `auth.scopes` in google.yaml the same. */
export const GOOGLE_SCOPES = [
  'openid',
  'https://www.googleapis.com/auth/gmail.readonly',
  'https://www.googleapis.com/auth/calendar.readonly',
];

/** google.yaml has to name a client class. A mail and calendar provider has no shared client, so it is empty. */
export class GoogleClient {}

export interface GoogleStrategyOptions extends OAuth2RefreshStrategyOptions {
  clientId: string;
  clientSecret: string;
}

interface TokenResponse {
  access_token: string;
  expires_in: number;
  refresh_token?: string;
  scope: string;
  id_token?: string;
}

export class GoogleStrategy extends OAuth2RefreshStrategy {
  protected readonly provider = 'google';
  protected readonly defaultExpiresInSec = 3600;

  constructor(private readonly options: GoogleStrategyOptions) {
    super(options);
  }

  buildAuthorizeUrl({ state, redirectUri }: { state: string; redirectUri: string }): string {
    const url = new URL(AUTHORIZE_URL);
    url.search = String(
      new URLSearchParams({
        response_type: 'code',
        client_id: this.options.clientId,
        redirect_uri: redirectUri,
        state,
        scope: GOOGLE_SCOPES.join(' '),
        // A refresh token, so the app can read while the person is away.
        access_type: 'offline',
        // `consent`: ask every time, so a second connect gets a refresh token too. `select_account`: let them pick.
        prompt: 'consent select_account',
      }),
    );
    return url.href;
  }

  async exchangeCodeForTokens({ code, redirectUri }: { code: string; redirectUri: string }): Promise<ExchangedTokens> {
    const answered = await this.fetchImpl(TOKEN_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: String(
        new URLSearchParams({ grant_type: 'authorization_code', code, redirect_uri: redirectUri, ...this.refreshBodyExtras() }),
      ),
    });
    if (!answered.ok) throw new Error(`Google refused the code: ${answered.status} ${await answered.text()}`);
    const tokens = (await answered.json()) as TokenResponse;
    return {
      accessToken: tokens.access_token,
      refreshToken: tokens.refresh_token,
      expiresAt: new Date(this.now() + tokens.expires_in * 1000),
      externalAccountId: accountOf(tokens.id_token),
      // What the person granted, which can be less than what was asked.
      scope: tokens.scope.split(' '),
    };
  }

  protected tokenEndpoint(): string {
    return TOKEN_URL;
  }

  protected refreshBodyExtras(): Record<string, string> {
    return { client_id: this.options.clientId, client_secret: this.options.clientSecret };
  }

  protected parseRefreshResponse(raw: unknown): ParsedRefreshResponse {
    const tokens = raw as TokenResponse;
    return { accessToken: tokens.access_token, refreshToken: tokens.refresh_token, expiresInSec: tokens.expires_in };
  }

  protected buildCredentials(accessToken: string): AuthCredentials {
    return { accessToken };
  }
}

/** The account's `sub`: the id Google never changes or reuses. */
function accountOf(idToken: string | undefined): string {
  const payload = idToken?.split('.')[1];
  if (!payload) throw new Error('Google sent no id token: is `openid` among the scopes?');
  // The signature is not checked: this token came straight from Google's token endpoint over HTTPS, in the answer to a
  // request with the client secret, and Google says it can be trusted then. Check it if it ever comes another way.
  const { sub } = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')) as { sub?: string };
  if (!sub) throw new Error('Google sent an id token with no `sub`');
  return sub;
}
```

`src/integrations/providers/google/google.provider.factory.ts`:

```ts
// @codegen-scaffold-once
// Yours: `entity new` writes this file once and leaves it alone after that.
import { GoogleStrategy } from '@app/integrations/providers/google/strategy';
import type { Settings } from '../../../generated/settings';
import type { ConnectionStore } from '../../../modules/connections/connection-store';

export interface GoogleProvider {
  auth: GoogleStrategy;
}

export function createGoogleProvider(settings: Settings['google'], connections: ConnectionStore): GoogleProvider {
  return {
    auth: new GoogleStrategy({
      clientId: settings.clientId,
      clientSecret: settings.clientSecret,
      connectionReader: connections.reader,
      tokenWriter: connections.tokenWriter,
    }),
  };
}
```

A vendored app (`runtime: vendored`) imports the runtime from `src/shared/`. In the strategy and in the two files of step 7,
replace `@pattern-stack/codegen/runtime/` with the relative path to `src/shared/` (`./shared/` from `src/`,
`../../../shared/` from the strategy).

A provider needs an entity on each surface it names. If you have none yet, these two are enough.

**Give them `user_tracking`**: a row then belongs to the person whose account it came from, and nobody else reads it.
Without it, whoever may read `email` reads everybody's mail. **And `tenant_scoped`** puts the row in one household. Add
`tenant_scoped: true` to `entities/connection.yaml` too, which `auth-integrations` copied into your app.

`entities/email.yaml`:

```yaml
# An entity on the `mail` surface. A provider's surface must have at least one. Use your own if you have one.
entity:
  name: email
  plural: emails
  context: work
  surface: mail
  pattern: Integrated

# A row also belongs to a household. In an app without households, delete this line.
tenant_scoped: true

# A row belongs to the person whose account it came from, and nobody else reads it.
behaviors:
  - timestamps
  - user_tracking

fields:
  subject:
    type: string
    required: true
    max_length: 255
```

`entities/meeting.yaml`:

```yaml
# An entity on the `calendar` surface. A provider's surface must have at least one. Named `meeting`, its adapter starts from the
# calendar package's `CanonicalMeeting`; under another name the adapter file declares a type for you to fill in.
entity:
  name: meeting
  plural: meetings
  context: work
  surface: calendar
  pattern: Integrated

# A row also belongs to a household. In an app without households, delete this line.
tenant_scoped: true

# A row belongs to the person whose account it came from, and nobody else reads it.
behaviors:
  - timestamps
  - user_tracking

fields:
  title:
    type: string
    required: true
    max_length: 255
```

Then:

```bash
codegen entity new --all        # stops until your new entities are granted to a role, and prints the lines
# adds `connections` and `auth_oauth_state` to a development database. Rows you keep: write a migration instead
# (../CONSUMER-SETUP.md#migrations)
bunx codegen project database --push
```

`entity new` keeps your factory, and `<generated>/http.ts` now has the connect and callback routes. There is nothing to
register.

**To test without Google,** give the strategy a made-up `fetch`, its option of that name:
`new GoogleStrategy({ …, fetch: madeUp })`. It answers in place of the token endpoint.

### 5. The link

```html
<a href="/auth/google/connect?redirect=/settings">Connect Google</a>
```

`redirect` is the page of your site where they end up. With `identity.workspace_from: path` the link is
`/w/<workspaceId>/auth/google/connect`; the redirect URI you gave Google stays as it is.

### 6. See that it worked

The browser lands on your `redirect` page, and there is one row:

```sql
select provider, status, external_account_id, scopes from connections;
```

`status` is `active`, `external_account_id` is Google's id for the account, and `scopes` is **what the person granted**. They
can untick one and still approve. So look in `scopes` before you call an API, and if the one you need is missing, send them
to the link again: Google asks again.

### 7. Use the token

`src/google-token.ts`:

```ts
// An access token for calling Google as one of your users. Run it inside a request of theirs, or in `runAs` in a job.
import { ConnectionBrokenError } from '@pattern-stack/codegen/runtime/subsystems/auth/core';
import type { composeApp } from './compose';

/** `null` means: send this person to `/auth/google/connect`. */
export async function googleToken(app: ReturnType<typeof composeApp>, userId: string) {
  const { connections } = app.system('connections');
  const connection = await connections.findByUserAndProvider(userId, 'google');
  if (!connection || connection.status !== 'active') return null;
  try {
    const { accessToken } = await app.system('googleProvider').auth.resolve(connection.id);
    // `scopes` is what they granted: look before you call an API.
    return { accessToken, scopes: connection.scopes ?? [] };
  } catch (error) {
    // Google took the refresh token back, or there is none: only the person can mend that.
    if (!(error instanceof ConnectionBrokenError)) throw error;
    await connections.markRequiresReauth(connection.id);
    return null;
  }
}
```

It finds the connections the person asking may see: their own, unless your app gave them `'org'` scope. So pass the signed-in
person's id, never one that came in the request. Send the token as `Authorization: Bearer <accessToken>`. It is refreshed for
you when it is about to run out.

**In a job** nobody is signed in, and the job has to say which household it is in. This one goes through the households one by
one and runs as each.

`src/google-job.ts`:

```ts
// A job over every connected Google account, for an app with households: one household at a time, running as it.
import { systemActor, withAllTenants } from '@pattern-stack/codegen/runtime/base-classes/tenant-context';
import type { composeApp } from './compose';
import { googleToken } from './google-token';

type App = ReturnType<typeof composeApp>;

export interface GoogleAccount {
  userId: string;
  accessToken: string;
  /** What the person granted. */
  scopes: string[];
}

/**
 * Runs `work` once for each account, as its household: what it reads and writes stays in that household. An account that fails
 * doesn't stop the others: they are all tried, and then it throws.
 */
export async function forEveryGoogleAccount(app: App, work: (account: GoogleAccount) => Promise<void>): Promise<void> {
  const access = app.system('access');
  const { workspace, membership } = app.module('identity').repositories;
  const households = await access.runAs(systemActor(null), () => withAllTenants(() => workspace.list()));
  const failed: unknown[] = [];
  for (const household of households) {
    await access.runAs(systemActor(household.id), async () => {
      const members = new Set((await membership.findByWorkspaceId(household.id)).map((member) => member.userId));
      const connections = await app.module('entities').repositories.connection.findByProviderAndStatus('google', 'active');
      for (const { userId } of connections) {
        // Somebody who left the household is still connected in it until you disconnect them: leave their account alone.
        if (!members.has(userId)) continue;
        try {
          const google = await googleToken(app, userId);
          if (google) await work({ userId, ...google });
        } catch (error) {
          failed.push(error);
        }
      }
    });
  }
  if (failed.length > 0) throw new AggregateError(failed, `${failed.length} Google account(s) failed`);
}

/** Saves the meetings you read from one account's calendar. Call it inside `forEveryGoogleAccount`. */
export async function saveMeetings(app: App, account: GoogleAccount, events: ReadonlyArray<{ id: string; title: string }>) {
  const meetings = app.module('work').repositories.meeting;
  for (const event of events) {
    // Two people at one meeting get the same event id from Google. The person in front keeps their rows apart: without
    // it, the second person's sync writes over the first person's row. Do the same for everything you save from Google.
    const externalId = `${account.userId}:${event.id}`;
    await meetings.integrationUpsertOne({ externalId, title: event.title, userId: account.userId }, 'google');
  }
}
```

Call `forEveryGoogleAccount(app, work)`. In `work`, read Google with `account.accessToken`, then hand what you read to
`saveMeetings(app, account, events)`, each event as `{ id, title }`. When `meeting` has more columns of yours, pass them
in that write too: its type asks for them, a nullable one as well (`startsAt: null`).

**Which way to save.** A job of your own that calls `integrationUpsertOne`, as here, is right when reading and saving is
all you need: the adapter and sink `entity new` scaffolded stay unused, and their "not implemented" never runs. Fill
those in and start the generated `integrations` run instead when you want it to work out what changed, keep a cursor
and keep a log of each run.

**Save each thing from Google under the person's id and Google's id together**, as `saveMeetings` does. Google gives two
people at one meeting the same event id, and two people of one household are two syncs into one household's rows.

**When somebody leaves a household, disconnect them.** The job above stops reading their account, but their tokens stay stored until
you call `app.system('connections').connections.disconnect(connectionId)`. It takes only the caller's own connection, so for somebody
who left run it as the app: `app.system('access').runAs(systemActor(<workspaceId>), …)`. The app may do that once you take
`connection.disconnect` out of `access.nobody` in `codegen.config.yaml` and grant it to the role `system`:
`{ entity: connection, actions: [disconnect] }`.

An app without households needs no such job: call `googleToken` in `app.system('access').runAs(systemActor(null), …)`.

### What goes wrong

| What you see | What it means |
|---|---|
| A job finds no account: `googleToken` answers `null`, with no error | It ran as no household (`systemActor(null)`), and the connections belong to households. Nothing is thrown, no connection is listed and the row stays `active`. Run it as the household: `systemActor(<workspaceId>)`. |
| Two people of one household have the same meeting, and there is one row | It was saved under Google's event id alone. The row stays the first person's and holds what the second person's sync wrote; the second person sees nothing. Nothing is thrown. Put the person's id in front, as `saveMeetings` does. |
| The job throws an `AggregateError` | Some accounts failed; the others were read. What went wrong with each is in its `errors`. |
| Google: `redirect_uri_mismatch` | The address registered at Google isn't `<AUTH_REDIRECT_URI_BASE>/auth/google/callback` to the letter. |
| It works, then after 7 days `requires_reauth` (`googleToken` marks it; your own code has to call `markRequiresReauth`) | The app is External and in "Testing": its refresh tokens end after 7 days. Publish it ("In production"). Until Google has verified it, people see an unverified-app warning and there is a cap on how many can approve. If only you will connect: Google's **Personal** user type has neither the 7 days nor the warning, and only the account that made the project can approve. You choose it when you set the project up, and can't change it. |
| `requires_reauth` at another time | The person took access away, changed their password, didn't use it for six months, or got more than 100 refresh tokens for your client. A company's Google admin can also block the app. Send them to the link again. |
| 400 `Missing 'code' query param` | The person said no at Google. Nothing is saved. |
| 403 `oauth_connect_refused` | Another browser finished the connect than the one that started it, or the link was opened on another host than `AUTH_REDIRECT_URI_BASE`, or over `http` when that is `https`. |
| 403 `foreign_host` | Behind a proxy: put the public name in `HTTP_HOSTS`. |

**Never put Google in `HTTP_ORIGINS`.** Its redirect needs nothing there, and naming it would let Google's pages send your app
requests.

A person has **one account per provider**: connecting a second one replaces the first.

**Signing in with Google is something else.** Signing in says who somebody is; connecting lets your app read their mail and
calendar. `/auth/google/callback` belongs to connecting. If people also sign in to your app with Google, give the sign-in another
address, `/sign-in/google/callback` say, and register both at Google.

### Implement a provider strategy

Auth strategies are per-provider (Salesforce, HubSpot, Gmail, …) and live
in the integration module, not the subsystem. Each extends
`OAuth2RefreshStrategy` and overrides four hooks.

**A provider a person connects needs two more methods**, which the two routes call: `buildAuthorizeUrl({ state, redirectUri })`
(the consent page) and `exchangeCodeForTokens({ code, redirectUri })` (the tokens). On Hono the routes take the `auth` your
`<slug>.provider.factory.ts` returns, and a strategy without them doesn't compile. On Nest, put the strategy in the
`STRATEGY_REGISTRY` map under its slug. [Google's strategy](#connect-google-for-mail-and-calendar) is a whole one.

The four hooks, for a provider nobody connects (on Hono, `auth.connect: false` in its YAML):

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
