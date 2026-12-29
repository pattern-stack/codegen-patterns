# AUTH-2: a Hono app connects an outside account

**Status:** built, with the parity gate and the Hono smoke; the guide is a step of its own · **Follows:** AUTH-1, S-2, S-3, WAYS-1, ACCESS-2b-2, HONO-2

## Problem

A person connects an outside account (their mail, their calendar) over two routes: `GET /auth/:provider/connect` sends
their browser to the provider, `GET /auth/:provider/callback` takes it back and saves the tokens. Nest has both, in
`AuthController`. A Hono app has everything behind them (the `auth` system's state store and callback address, the
`connections` system's storage and refresh) and no route, so its author would have to write them by hand, with the order
of the checks that AUTH-1 is about.

## Decision

### One owner for what the two routes do

The controller's two bodies move out of Nest, into `runtime/subsystems/auth/runtime/connect-account.ts`, exported from the
Nest-free `auth/core`:

```ts
export interface ConnectPorts {
  /** Each provider a person can connect, by slug. */
  readonly strategies: ReadonlyMap<string, Pick<IProviderStrategy, 'buildAuthorizeUrl' | 'exchangeCodeForTokens'>>;
  readonly oauthState: IOAuthStateStore;
  readonly grantSink: IConnectionGrantSink;
  readonly access: GrantResolver;
  callbackUrl(provider: string): string;
}
/** Returns where to send the browser. `setCookie` is handed each `Set-Cookie` line as soon as it is due. */
export function openConnect(ports, { provider, redirect }, setCookie): Promise<string>;
export function closeConnect(ports, { provider, code, state, cookies }, setCookie): Promise<string>;
```

- They hold the whole order: unknown provider, who is asking, `startOAuthConnect`; and unknown provider, `state`, the cookie
  that goes, `code`, `finishOAuthConnect`, the exchange, `access.runAs(storeAs, …)` around the save, the address to go to.
- A caller's mistake is thrown as an application error (`runtime/errors.ts`), so each target answers it as it answers any
  other. Three answers on Nest were bare `HttpException`s (unknown provider, no `state`, no `code`): they keep their status
  and message, and gain the `error` key every other answer has.
- `setCookie` is a callback and not a return value, because a callback that is refused, or whose exchange fails, still
  removes its cookie. One for an unknown provider doesn't: nobody can have started that connect, so it has no cookie.
- A strategy is taken by the two methods the routes call. `IProviderStrategy` extends a class with protected members, so only
  its own subclasses fit it.

- **`closeConnect` refuses to run where nobody asked who is there** (`requireRequester`, a crash and not an answer). Its check of the person
  passes when there is no requester at all, so a route mounted before the look-up would let somebody else in without a word. Every
  request that did ask has a requester, `NOBODY` included.
- The authorize URL is given out as a URL parser writes it, so both servers send the same `Location`.
- `code`, `state` and `redirect` are `unknown`: a repeated parameter arrives as an array, and is refused as one.

`AuthController` and the Hono routes are views of these two: they read the request, set the cookies, send a 302. The controller still turns
an application error into Nest's own exception itself, because an app can use `AuthModule` without the filter that does it.

### The Hono routes

`runtime/http/connect.ts`: `connectRoutes(ports, { step, prefix })`, a `Hono` with

| Route | Runs before it |
|---|---|
| For each connected provider, `GET /auth/<slug>/connect`, and the same under the workspace's prefix (`/w/:workspaceId`) when a request names its workspace in the path | `requesterStep` |
| For each connected provider, `GET /auth/<slug>/callback` | nothing of its own: `whoIsAsking`, which `http.ts` puts before it |

`http.ts` mounts them after `http.use('*', whoIsAsking(…))`, with the entities' routes. (The live feeds are mounted before it.)

- **One pair of routes for each connected provider, and none for any other name.** An app may have its own sign-in at `/auth/github/callback`,
  or connect routes of its own for a provider that says `auth.connect: false`. The generated routes are mounted first, so one for
  `/auth/:provider/…` would answer in place of those.
- `step` is an argument, as for every other route the runtime ships, so it can't be mounted without saying what runs before it.
- `connect` under the prefix is how a connect gets a tenant: the state keeps the one it was started in. A browser that opens a
  link can't send a header, so an app that names its workspace in `X-Workspace` starts connects with none. That is right for
  the starter's `connection`, which belongs to a person. An app that made its own `tenant_scoped` needs
  `identity.workspace_from: path`, and sends people to the address under the workspace.
- The callback has one address, the one registered at the provider, so it isn't under a prefix. Its tenant is the state's.

### Who gets them

`<generated>/http.ts` mounts them when all of this holds, and says nothing about them otherwise:

- `target.http` has a layer; `auth` and `connections` are composed (S-2);
- at least one active provider that serves a surface has `auth.type: oauth2`, and doesn't say `auth.connect: false`. Its strategy is
  `app.system('<slug>Provider').auth`, what the author's factory returned.

The registry is printed from the provider YAMLs, so there is nothing to register by hand. An `oauth2` provider whose strategy
lacks `buildAuthorizeUrl` or `exchangeCodeForTokens` is a compile error in `http.ts` that names the method, beside a comment that names the
way out: **`auth.connect: false`** in the provider's YAML, for one that nobody connects (client credentials, or connect routes of the
app's own). `api-key` and
`app-password` providers have no page to send anybody to: they get no routes.

An app whose only route that needs somebody is `connect` doesn't start without a sign-in either: the start-up check counts it.

`http/connect.ts` is vendored only into an app that has the routes: the `hono` row of `HTTP_LAYERS` names it (`connect`), and one
function (`connectsOf`) says whether an app has them, to the composition, the vendoring and `project update`, which also removes it.

**Who may connect.** Any signed-in person, on both targets: saving an account asks for no permission, because it is theirs. What the app
then lets them see of it does (`connection.read`, `connection.disconnect`).

### What the callback means for the rest of the app

- **`HTTP_ORIGINS` needs nothing.** The provider sends the browser back with a redirect: a GET that names no page (no
  `Origin`; `Sec-Fetch-Site: cross-site`). HONO-2's check lets a GET without an origin pass. **Never put the provider's origin in
  `HTTP_ORIGINS`**: that would let its pages send this app requests. A provider that answers with a form instead
  (`response_mode=form_post`) can't be used: that is a POST from its page, refused by the check, and it brings no `Lax` cookie.
- **`HTTP_HOSTS` must hold the callback's host** when it is set, or when the app listens on this machine behind a proxy: the
  request arrives under the name in `AUTH_REDIRECT_URI_BASE`, or under the one a proxy that changes `Host` puts there. `localhost` and
  an address in digits always pass.
- **The connect's cookie comes along** because it is `SameSite=Lax` and the redirect is a top-level GET. The app's own session cookie
  must be `Lax` too, or the callback can't see that somebody else is signed in (AUTH-1).
- **The two cookies may come on two lines** (HTTP/2, some proxies). Bun's `node:http` keeps the last, so on Nest the request's boundary joins
  them before anything reads them (`joinCookieLines`, `runtime/nest-access.module.ts`, a step of its own).
- **The sign-in has to be one a browser sends by itself**, so a cookie. A token that the page's code puts in a header isn't sent when
  a browser opens `connect`: that is a 401. The same holds on Nest.
- **The callback asks for nobody.** It is `@Public()` on Nest and has no step here. The state, the cookie and who is signed in decide
  (AUTH-1), and the account is saved as the starter, with the roles they had.
- **A sign-in that turns somebody away makes them nobody at the callback**, as one that crashes does (AUTH-1, "What it can't see"). So a
  requester port of the app's own answers a request that names no workspace with the person alone, as identity does, and not with
  `not-a-member`: otherwise it can't be seen that somebody else is signed in.

### Not in the API document

The two addresses are opened by a browser and answer with a redirect, so no client calls them. Hono doesn't list them. Nest's
document listed them because it lists every controller; it no longer does. The controller carries swagger's own metadata key and doesn't
import `@nestjs/swagger`, which is optional for an app with auth.

### What differs from Nest, by name

- A 302 has no body on Hono; Express writes `Found. Redirecting to …`. Browsers show neither. Entries in `known-differences.ts`.
- A name that isn't connected: Nest's controller answers `Unknown provider '…'`, to somebody signed in; on Hono it is no route of these, so the
  app's own answers, or its 404 (`Cannot GET …`). Entries in `known-differences.ts`.
- A sign-in that throws something other than a 401: `connect` is a 401 on Nest and a 500 on Hono, as on every route that needs somebody
  (ACCESS-2b-2). Nobody gets in on either.

## Not in this step

- A page to show after "no, thanks" at the provider: the callback answers 400 `Missing 'code' query param`, as on Nest.
- A 400 before the provider's page when `connection` is `tenant_scoped` and the connect names no workspace. It fails after the person
  approved, as AUTH-1 says.
- Strategies for real providers: the app's (ADR-031). The guide that follows has Google's whole.

## Tests

- **One list, three servers.** `oauth-connect.http.spec.ts` runs on a third app beside Express and Fastify: Hono, put together from the
  runtime's own parts in `createApp`'s order. What can't be the same is said by name, in the list:

  | Case | On Hono |
  |---|---|
  | a global prefix | a proxy that strips `/api`, and a base that keeps it |
  | cookies the app's own code set | a middleware of the app's before the route |
  | a sign-in that only names a user (`IUserContext`) | skipped, with that reason |
  | a requester step of the app's own | a middleware after `whoIsAsking` |

- `connect-account.spec.ts`: the order; a refused callback never calls the provider; the cookie goes on every callback that names a known provider and a state,
  a refused and a crashed one too; no requester is a crash.
- Over a real socket: two `Cookie` lines, on Bun and on Node; `Host` with the public name, refused without `HTTP_HOSTS` and passed with it, on Bun.
- An app's own routes under `/auth/` for a name that isn't connected answer.
- Composition: mounted, and not, for each condition; the slugs; with and without a prefix, an entity route and a feed; the place, after the
  look-up; the start-up check; the vendored file comes and goes.
- `/docs-json` over the real `AuthController` doesn't have the two addresses.
- **The parity gate**, on Postgres. Its sender learns to stop at a redirect, to send a cookie, and to compare `Location` and `Set-Cookie`, their
  random parts masked by shape. Each connect step also states its own status and code, because two apps over one owner can be wrong
  alike. Cases: signed in, signed out, a key with a role and no person, an unknown provider, a `redirect` that leaves the app; no state, no
  code, no cookie, a used state, another person signed in; and one that finishes.
- **The Hono smoke**, on a real port and Postgres, over the generated `createApp`: a made-up provider is a server of its own on another port (a consent page and a token
  endpoint). A browser with a cookie jar connects an account; the row holds ciphertext; a refresh goes to the provider and is kept.
  A connect started under one workspace and finished while another is named is saved in the first (`tenant_scoped`).
- Broken once on purpose, each seen to fail: the cookie check, the person check, the step before `connect`, and the mount moved above
  `whoIsAsking` (only the smoke and the composition test can see that one). For nobody and for a key with no person, `openConnect` gives
  the same refusal as the step before it, so the parity gate sees a missing step only by a sign-in that fails: 500 with it.
