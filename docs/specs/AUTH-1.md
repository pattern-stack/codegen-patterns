# AUTH-1: an OAuth connect is finished by the browser that started it, and the person who did

**Status:** implemented · **Follows:** ADR-031, ADR-043, S-2 · **Next:** AUTH-2 gave a Hono app the two routes, over the
same check

## The fault

`GET /auth/:provider/connect` makes a random `state`, stores it with the user who asked, and sends the browser to the
provider. `GET /auth/:provider/callback` looks the `state` up and saves the account that was approved into that user's
connection. Nothing ties the two requests to one browser. So when the provider's link is opened by somebody else, and
they approve, **their** tokens are saved into the connection of the person who started it. It makes no difference
whether they are signed in: the callback is `@Public()`, and never asks.

Two smaller faults are in the same two handlers:

- `connect?redirect=` is stored as given and followed at the end, so a link to this app can end on any other site.
- A `state` that is unknown, expired or already used answers 500, because nothing turns the store's error into an
  answer.

## The fix

`connect` makes a second random value, the **browser key**. The state record keeps its hash, and the browser keeps the
value, in a cookie. The callback takes the state (single use, as before), and requires the browser that arrives to hold
the key. Anything else is refused with a 403, before the provider is called and before anything is saved. So is somebody
else who is signed in to that browser by then ([below](#the-same-browser-is-not-the-same-person)).

One file owns it, `runtime/subsystems/auth/runtime/oauth-connect.ts`, exported from the Nest-free `auth/core`:

| Function | Who calls it | What it does |
|---|---|---|
| `startOAuthConnect(store, { provider, callbackUrl, userId, redirect })` | the connect route | checks `redirect` and that `userId` is the requester's, stores the state with the requester's tenant, returns `{ state, setCookie }` |
| `finishOAuthConnect(store, { provider, callbackUrl, state, cookies })` | the callback route | takes the state, checks the browser and who is signed in, returns `{ userId, redirect, storeAs }` or throws the 403 |
| `forgetOAuthConnect({ callbackUrl, state })` | the callback route | the `Set-Cookie` that removes this connect's cookie |

They take strings, and read who is signed in from the requester context, so they know no HTTP framework. So a route calls
`startOAuthConnect` inside the requester, where the tenant is read, and saves the account inside `access.runAs(storeAs, …)`.
Nest's `AuthController` calls them. A pattern-stack app's `auth` system already has the two things they need, `auth.oauthState` and
`auth.callbackUrl(provider)`, so its routes are the same calls: AUTH-2 built them, and moved the two handlers' bodies into
`runtime/connect-account.ts`, which `AuthController` and the Hono routes both call.

### The cookie

`__Host-oauth-connect-<id>=<browser key>; Path=/; HttpOnly; SameSite=Lax; Max-Age=600; Secure`

- **One per connect.** `<id>` is the first 16 characters of the state's SHA-256, so the callback can find its own cookie
  and two connects started at once both finish. A single cookie for the browser would lose one of them when both start
  before either answer arrives.
- **`__Host-` and `Path=/` on https**, not the path of the auth routes, which looks tidier. A page on another subdomain
  can set a cookie for the whole domain, and so could plant the key of a connect it started. A browser accepts a
  `__Host-` name only from the host itself, over https, and only with `Path=/`. It also means a global prefix, or a
  proxy that strips one, needs no setting. The cost is about 100 bytes on this browser's other requests, for at most the
  state's lifetime.
- **On http** (local development) the name has no `__Host-` and there is no `Secure`: a browser would drop both. So on
  http another subdomain can still plant the cookie, which is why the docs ask for https outside development. https is
  read from the callback URL, so from `redirectUriBase`.
- **`SameSite=Lax`**: the provider sends the browser back with a top-level GET, which carries a Lax cookie. `Strict`
  would lose it.
- **`Max-Age` is the state's own lifetime**, which the store now says (`IOAuthStateStore.ttlMs`).
- Cleared at every callback that names a state: finished, refused, or sent back with no code because the person said no
  at the provider.
- **They can pile up.** Another site can open many connects in a signed-in browser. 200 in one popup left 175 cookies, about
  14.5 KB on each request, until they expired. Node still answered; a proxy with a lower limit may not, for up to ten
  minutes. It is a nuisance, and the price of one cookie per connect.
- **The name is compared after a space or a tab is taken off, and nothing else.** `trim()` also drops characters that a
  browser counts as part of the name, and so lets another subdomain set.
- Set with the response's own `header` / `append` and read from `req.headers.cookie`, so no cookie middleware is needed.
  Express's `header` replaces a cookie the app set earlier in the request, so its `append` is used; Fastify has no
  `append`, and its `header` adds.

### The record

`OAuthStateRecord` gains `browserKeyHash`, and `auth_oauth_state` gains `browser_key_hash text NOT NULL DEFAULT ''`.

- **The hash, not the value.** The state is stored as it is, so whoever can read the table (a backup, a replica) has it.
  With the key beside it they could finish somebody's connect. The key is 256 random bits, so a plain SHA-256 is enough.
- **The hash covers the provider's name**, so a state made for one provider cannot be finished at another's callback.
  Until now it could. It costs no column.
- **Not null, with a default of `''`**, which matches no key. A row that an older release wrote, before the column or while
  both releases run, is refused like any other. So the upgrade is the one statement drizzle-kit writes, on a table with
  rows in it, and the older release still works on the new table.
- The two hashes are compared with `timingSafeEqual`.
- The state is taken before the browser is checked, so a refused callback uses it up. The link that was sent on is dead.

**The tenant, in a second step.** `OAuthStateRecord` gains `tenantId`, and `auth_oauth_state` gains `tenant_id text`: the tenant
the connect was started in, which its account is saved in ([below](#the-same-browser-is-not-the-same-person)).

- **Three answers, in one nullable column.** An id; `null`, the partition with no tenant, which is stored as `''`; and
  `undefined`, none was named, which is NULL. NULL has to be the last one, because it is what an older release's row has: read as
  the partition, that row would put a tenant's connection there without an error.
- The record's field is required, though it may be `undefined`, so `tsc` names a store that forgets to give it back.

### The refusal

One answer for every reason, `403`:

```json
{ "statusCode": 403, "error": "Forbidden", "code": "oauth_connect_refused",
  "message": "this connect was started in another browser or by somebody else, or it has expired or been used: start the connect again" }
```

It does not say which, so it tells nobody whether a state they hold was real. The log does: one `warn` line with the
provider and the reason, and never a state, a code, a key or a token. When every connect is refused, the usual cause is
the address connects start on (below), so the line names the one they must start on.

### `redirect`

`connect` takes a path on this site and stores it as a URL parser reads it. Everything else is a `400`
(`code: "redirect_not_a_path"`) before a state is made: another origin, `//host`, `/\host`, a tab or newline that a
browser would drop, a relative path, a repeated parameter. The check compares what a parser makes of the value, not how
it is spelled, because browsers read several spellings as another host.

## Flows where a cookie changes something

The repo documents one way to connect: send the browser to `/auth/:provider/connect`. That keeps working, from a link on
another origin and in a popup too, because in both the browser itself opens the page.

| Flow | After this step | What the app does |
|---|---|---|
| A link or button on another origin (`app.` links to `api.`) | works | nothing; to come back to `app.`, see `redirect` below |
| A popup (`window.open`) | works, also from an embedded page | nothing |
| Connect opened on another host than the callback's (through a proxy at `app.`, or `127.0.0.1` with a callback on `localhost`) | refused | open connect on `redirectUriBase`'s host, or make that base the host people use |
| Connect opened over `http` with an `https` `redirectUriBase` | refused: the browser drops the cookie | send http to https before the route |
| The whole flow inside a cross-site iframe | refused: the browser keeps no Lax cookie there | open it in a popup |
| The app fetches the provider's link itself and opens it elsewhere: a native app with an API token, a link sent by mail | refused. It cannot be told apart from the fault: one client starts, another browser finishes | open `/auth/:provider/connect` in the browser that will approve, with the person signed in there. Don't put a sign-in token in that link: whoever opens it would connect their account to its owner |
| The provider's mobile app returns to another browser than the one that started | refused | start again from that browser |

A front end on another origin used to be able to pass its own URL as `redirect`. It now passes a path on the API's site
that sends people on, which the app writes. A list of allowed origins in `AuthModule.forRoot` is the alternative; nothing
needs it yet.

### The same browser is not the same person

Ann starts a connect on a shared computer, Bob signs in there, and the provider sends the browser back with Bob's account. The
browser holds the key. The row scope (USER-1) alone answered that badly: a plain user got a 500, after the code was
exchanged, and an org admin's or a superuser's account was saved into Ann's connection. So the last check is who is asking:

| The requester at the callback | What happens |
|---|---|
| somebody else, whatever their scope; a key with a role and no person too | the same 403, before the provider is called |
| the starter, whom somebody else acts as (`actedBy`, ACCESS-2b-2) | the same 403 |
| anything else: the starter, in that tenant or another, nobody, a tenant alone, the app's own work | saved as the starter, in the tenant they started in and with the roles they had there (ACCESS-2b-2), and with nothing of the callback's requester |

**The tenant is the connect's, never the callback's.** It matters to an app that made `connection` `tenant_scoped`; the starter's
own is not. Ann may have switched workspace in another tab, or a step the app wrote in `main.ts` may
give a request nobody is signed in for the tenant of its host or a cookie. A tenant's jobs read every connection in it, so there
they would sync with Ann's tokens. And with no session there was no tenant at all, which failed after the exchange.

**A connect started with no tenant keeps none.** A connection without a tenant column is saved as ever. A `tenant_scoped` one is not
saved: the callback answers 500, after the exchange. That is what a route of an app's own gets when it calls `startOAuthConnect`
outside the requester, every time; there the two users can't be compared either. The shipped `connect` is behind the guard, so it
always has a requester.

**Nor may an admin start one while they act as somebody.** The account comes from the browser, so it is the admin's own, and it would be
saved as the other person's, in the place of theirs. `startOAuthConnect` refuses with a 403 `acting_as_another` before a state is made, so a
connect route of an app's own does too. It knows from the sign-in's `actedBy`, and keeps knowing inside a scope helper, a `runAs` or a
step's `enterRequest` that doesn't say it. A sign-in that lets an admin act as somebody and doesn't set it is not seen.

**The state keeps the starter's roles too** (`roles`, since ACCESS-2b-2), and the account is saved through the access step
(`access.runAs(storeAs, …)`), so what is behind the grant sink can ask for a permission. `[]` is a person with no role and stays
that; a row an older release wrote has none, and gets the app's default role.

**What it can't see:** a person whose session doesn't come back with the provider's redirect. No requester arrives, so nobody is
refused. If Ann signs out and Bob approves with another account in that browser within ten minutes, it is saved as Ann's when:

- Bob never signs in to the app;
- the app's own session cookie is `SameSite=Strict`: the redirect comes from another site, so the browser leaves it out, whoever
  is signed in. **Use `Lax` for it**, as for the connect's own cookie;
- the `IUserContext` throws for that request.

Requiring a session at the callback would close that, and would refuse everybody whose session doesn't come back.

**A `tenantId` of `''` is not a tenant.** The Drizzle store keeps `''` for the partition with no tenant, so an `IUserContext` that
says `''` for "no workspace" has its connects saved there. Say `null` for the partition, or leave the tenant out.

## What an app does on upgrade

1. **Refresh the runtime.** Vendored: `codegen subsystem install auth --force`. Package mode: the new version.
2. **Add the column before the new release starts**, when the state store is `'drizzle'`. `drizzle-kit generate` writes it:
   ```sql
   ALTER TABLE "auth_oauth_state" ADD COLUMN "browser_key_hash" text DEFAULT '' NOT NULL;
   ```
   The table is in `<generated>/schema.ts` once auth is installed, under every wiring and in both runtime modes
   ([SCHEMA-1](SCHEMA-1.md)). A Nest app that made the table by hand has no migration for it: its first one says
   `CREATE TABLE`. Bring drizzle's history in line before the upgrade, as SCHEMA-1's step 3 says; then the
   next migration has the statement above and nothing to stop on.

   Every connect started before the upgrade is refused, and is started again. A state is refused ten minutes after it was
   made, but nothing deletes the row of a connect nobody finished. That is not new:
   `DELETE FROM auth_oauth_state WHERE expires_at < now()` is safe at any time.
3. **Add the tenant's column too, before the release that has it starts.** It is a step of its own, on top of the one above:
   ```sql
   ALTER TABLE "auth_oauth_state" ADD COLUMN "tenant_id" text;
   ```
   It goes in with rows in the table, and the release before it works on the new table. An app that takes both at once gets one
   migration with both statements.

   A connect under way during that deploy names no tenant. It finishes as before when `connection` has no tenant, as the
   starter's has none. When the app made it `tenant_scoped`, nothing is saved: the callback answers 500, and the person starts
   again.
4. **A state store of your own** (`oauthStateStore: { useClass }`): keep `browserKeyHash` and `tenantId` with the record (`null`
   and `undefined` are two answers), and say the lifetime as `ttlMs`. `tsc` names all three.
5. **Check how your app starts a connect** against the table above, and that every `redirect` it passes is a path.
6. **An `IUserContext` that lets an admin act as somebody sets `actedBy`** to the admin's id, or the account the admin approves is saved as that
   person's. Any other has nothing to do. Until ACCESS-2b-2 it had to name the same user there as in
   `getCurrentUserId`, or `connect` answered 500. Now `connect` takes the request's requester and asks the sign-in nothing: the
   connection belongs to the user that names, and is refused while somebody else acts as them.
7. **The app's session cookie is `SameSite=Lax`**, not `Strict`, or the callback can't see who is signed in.
8. **Connect routes of your own** call `startOAuthConnect` inside the requester, where the tenant is read, and save the account
   inside `access.runAs(storeAs, …)`, with what `finishOAuthConnect` returns.

## Tests

- `src/__tests__/runtime/subsystems/auth/oauth-connect.http.spec.ts`: real Nest apps over HTTP, on Express and on Fastify,
  with the real `AuthModule`, a stand-in provider, and a browser with a cookie jar that follows `Path`, `Secure`,
  `__Host-` and host. The right browser; a stranger, signed in, signed out and with a connect of their own; no cookie; a
  wrong value; two at once; a second callback; another provider's state; https, http and a prefix; the app's own
  cookies; the redirect; the answers and the log; the same browser with a user, an org admin and a superuser signed in who is
  not the starter; a `tenant_scoped` connection when nobody is signed in, when the request names another tenant and when the
  starter switched; a sign-in that only works with the app's own reach. A refused callback never calls the provider.
- `oauth-connect.spec.ts`: the check itself, with the header a server hands a route: a character in front of the cookie's
  name, and a state kept without a hash. Who an account is saved as, for each pair of a requester at the start and one at the
  callback, over both state stores.
- The same app was run once in a real headless Chrome, with the provider on another site, over https and http, on both
  adapters (by hand; not a gate). The browser that started the connect finished it. One that was sent the link got the
  403. Over https, a cookie that another subdomain planted never reached the callback; over http it did.
- The Nest app was run once over the Drizzle store on Postgres, on both adapters (by hand). The new column goes in with
  rows in the table. A row written without the column, before or after it was added, and a stranger got the 403. One
  callback sent five times at once was answered once, and the provider was called once.
- The tenant's column was tried on Postgres by hand: drizzle-kit's own statement with rows in the table, a row that the release
  before it wrote, that release's store on the new table, and the three answers there and back.
- `auth.controller.spec.ts` keeps the controller's own cases, and `state-store.*.spec.ts` the stores'.
- `auth-oauth-state-schema.test.ts` holds the table an install writes to the runtime's.
- `test-smoke` boots the vendored runtime and runs a connect through it, and a stranger's.
- `test-smoke-pattern-stack`'s `crud-check` starts and finishes connects over the `auth` system's store. Its Postgres half
  (`auth_oauth_state` with the new columns, a second person in the browser, and the tenant kept) runs in the integration job.

Run on the first step's last commit: the type check and the unit suite. Run before the review's changes: `test-smoke-subsystems`,
`test-smoke`, and the pattern-stack smoke with its Postgres half. Left to CI: `test-all` and `test-integration`.
