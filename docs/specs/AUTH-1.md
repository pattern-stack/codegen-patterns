# AUTH-1: an OAuth connect is finished by the browser that started it

**Status:** implemented · **Follows:** ADR-031, ADR-043, S-2 · **Next:** the pattern-stack OAuth routes (H-2) use the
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
the key. Anything else is refused with a 403, before the provider is called and before anything is saved.

One file owns it, `runtime/subsystems/auth/runtime/oauth-connect.ts`, exported from the Nest-free `auth/core`:

| Function | Who calls it | What it does |
|---|---|---|
| `startOAuthConnect(store, { provider, callbackUrl, userId, redirect })` | the connect route | checks `redirect`, stores the state, returns `{ state, setCookie }` |
| `finishOAuthConnect(store, { provider, callbackUrl, state, cookies })` | the callback route | takes the state, checks the browser, returns `{ userId, redirect }` or throws the 403 |
| `forgetOAuthConnect({ callbackUrl, state })` | the callback route | the `Set-Cookie` that removes this connect's cookie |

They take strings and return strings, so they know no HTTP framework. Nest's `AuthController` calls them. A
pattern-stack app's `auth` system already has the two things they need, `auth.oauthState` and
`auth.callbackUrl(provider)`, so its routes will be the same three calls. This step does not build those routes.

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

### The refusal

One answer for every reason, `403`:

```json
{ "statusCode": 403, "error": "Forbidden", "code": "oauth_connect_refused",
  "message": "this connect was started in another browser, or it has expired or been used: start the connect again" }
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

**The same browser is not the same person.** If somebody starts a connect, signs out, and another person finishes it in that
browser within ten minutes, the second person's account goes to the first. This step does not cover that: it checks the
browser, not who is signed in when it comes back.

A front end on another origin used to be able to pass its own URL as `redirect`. It now passes a path on the API's site
that sends people on, which the app writes. A list of allowed origins in `AuthModule.forRoot` is the alternative; nothing
needs it yet.

## What an app does on upgrade

1. **Refresh the runtime.** Vendored: `codegen subsystem install auth --force`. Package mode: the new version.
2. **Add the column before the new release starts**, when the state store is `'drizzle'`. `drizzle-kit generate` writes it:
   ```sql
   ALTER TABLE "auth_oauth_state" ADD COLUMN "browser_key_hash" text DEFAULT '' NOT NULL;
   ```
   A Nest app's `drizzle.config.ts` reads only the entity tables until you add this one (#284), and drizzle-kit then says
   there is nothing to change. [How to add it](../consumer/auth.md#the-state-table), in both runtime modes. Under
   pattern-stack wiring it is there already. If the table was made by hand, run the statement by hand.

   Every connect started before the upgrade is refused, and is started again. A state is refused ten minutes after it was
   made, but nothing deletes the row of a connect nobody finished. That is not new:
   `DELETE FROM auth_oauth_state WHERE expires_at < now()` is safe at any time.
3. **A state store of your own** (`oauthStateStore: { useClass }`): keep `browserKeyHash` with the record, and say the
   lifetime as `ttlMs`. `tsc` names both.
4. **Check how your app starts a connect** against the table above, and that every `redirect` it passes is a path.

## Tests

- `src/__tests__/runtime/subsystems/auth/oauth-connect.http.spec.ts`: real Nest apps over HTTP, on Express and on Fastify,
  with the real `AuthModule`, a stand-in provider, and a browser with a cookie jar that follows `Path`, `Secure`,
  `__Host-` and host. The right browser; a stranger, signed in, signed out and with a connect of their own; no cookie; a
  wrong value; two at once; a second callback; another provider's state; https, http and a prefix; the app's own
  cookies; the redirect; the answers and the log. A refused callback never calls the provider.
- `oauth-connect.spec.ts`: the check itself, with the header a server hands a route: a character in front of the cookie's
  name, and a state kept without a hash.
- The same app was run once in a real headless Chrome, with the provider on another site, over https and http, on both
  adapters (by hand; not a gate). The browser that started the connect finished it. One that was sent the link got the
  403. Over https, a cookie that another subdomain planted never reached the callback; over http it did.
- The Nest app was run once over the Drizzle store on Postgres, on both adapters (by hand). The new column goes in with
  rows in the table. A row written without the column, before or after it was added, and a stranger got the 403. One
  callback sent five times at once was answered once, and the provider was called once.
- `auth.controller.spec.ts` keeps the controller's own cases, and `state-store.*.spec.ts` the stores'.
- `auth-oauth-state-schema.test.ts` holds the table an install writes to the runtime's.
- `test-smoke` boots the vendored runtime and runs a connect through it, and a stranger's.
- `test-smoke-pattern-stack`'s `crud-check` starts and finishes connects over the `auth` system's store. Its Postgres half
  (`auth_oauth_state` with the new column) runs in the integration job.

Run on the last commit: the type check and the unit suite. Run before the review's changes: `test-smoke-subsystems`,
`test-smoke`, and the pattern-stack smoke with its Postgres half. Left to CI: `test-all` and `test-integration`.
