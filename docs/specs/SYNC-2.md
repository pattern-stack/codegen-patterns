# SYNC-2: a signed rule per feed, and the gateway in front of Electric

**Status:** built · **Follows:** SYNC-0 (the rule), SYNC-1 (the feeds), SYNC-4 (parts, kinds and links),
WAYS-1 (who is asking) · **Next:** SYNC-3 (the browser), SYNC-5 (the permission) · **Issue:** #733

## The idea

A browser never names a table or a filter, and never reaches Electric. It asks for feeds by name. The backend decides who is
asking and which rows, and signs that. A gateway passes to Electric only what was signed.

```
browser ─(1) POST /sync/tokens { feeds: ["tasks"] } ──► mint: who is asking → feedRule → sign { table, where, params, columns }
        ◄──── { tokens: { tasks: { token, url, expiresAt } }, refused: {} }
        ─(2) GET  <url>, Bearer token ──────────────► gateway: verify; build the upstream request FROM THE TOKEN ──► Electric
        ─(3) the same, asking for a subset ─────────► gateway: the same, plus the subset, re-printed from its parse ► Electric
```

It is access control. What isn't said is refused, never passed on.

## What is generated

`<generated>/sync/feeds.ts`, data only:

```ts
export const FEEDS = {
  tasks: { id: 'tasks', scope: SCOPES.tasks, columns: ['id', 'organization_id', …], load: 'on_demand', permissions: ['task.read'] },
} as const satisfies Feeds;
```

From SYNC-1's derived feeds and the manifest's `SCOPES` (by the table's `schemaExport`: a link's is not its feed's name); the columns are SQL names.

**A feed carries what the output schema has.** Its columns are those of the schema the API documents (a REST route answers with the whole row and applies no schema, so there the
columns left out here are still sent): `outputColumns` (`src/derived/tables/columns.ts`) says, for each thing that
makes a column, whether it leaves the server, and the schema's template and the feed both read it. Left out: `provider` and `provider_metadata`, which say where a synced row came
from; a tenant column codegen adds (one the YAML declares is a field like any other); and a `match:` column, a copy of the parent's. The rule may still read them: it is
Electric's to check, and never sent. A subset can name only what the feed carries, so it can't be used to ask about a hidden column either. A link has no output schema, and
carries its whole table, the junction's own fields included. The guide says so.

The file, the routes and the settings below exist when at least
one entity syncs and the target has an HTTP layer (`http: none` has no way in for a browser, and SQLite has neither). An entity with `api: false` has no feed (SYNC-1 refuses it), so it is never in `FEEDS`.

**Nothing is a feed until somebody asks.** `frontend.sync.mode` defaults to `api` (it was `electric`). A feed is a way in that runs none of an app's own code, so an app
gets one by asking: `mode: electric` for every entity with routes and no `sync:` of its own, or `sync: electric` on one. `entity new` names every feed, those that only
follow the project's mode apart, and says the one line to write to a project with a frontend that mentions sync nowhere.

**A link is a feed exactly when both the entities it joins are** (`linkFeed`, SYNC-4 § 3), whatever the project's mode and whether it has a frontend or not. So `sync: api`
on an entity keeps its links out with it, which it has to: it is what an app writes when its own code decides who sees an entity, and a link says which rows it is joined
to. A link and an entity whose feeds would have one name are refused when generating, naming both (`feed_name`).

## `runtime/sync/tokens.ts`: the mint

`mintFeeds({ feeds, ids, requester, signer, now })` → `{ tokens, refused }`. **Every id asked for is in exactly one of the two,** so
a client never waits for one that will not come. A body that is not `{ feeds: [ids] }`, an empty list, a repeated id and more than 100 ids are a 400.

| Refused as | When |
|---|---|
| `unknown_feed` | the id is not in `FEEDS` (its own keys only: `constructor` is unknown) |
| `workspace_required` | the feed's rows belong to workspaces, and the requester names none, acts across them, or acts in the system partition |
| `not_available` | the printer has no rule for this table: its rows are one person's, or its scope is not all there. SYNC-1 gives neither a feed, so this is a project whose files are out of step. The server logs which and why |

Each is `{ reason, message }`. `forbidden` joins them with the check that decides it: ACCESS-2's `grantedLevels(requester, permission)` over the feed's `permissions` is one line here
(SYNC-5). Which refusal each of the printer's becomes is a table over `FeedRefusal`, so a new one does not compile until it is answered.

The token is a JWT, HS256, 30 minutes: `{ iss, sub: <feed id>, iat, exp, shape: { table, where, params, columns, queryableColumns? } }`.
- It carries the **resolved rule**, not the actor, so the gateway knows nothing about entities and can run on its own.
- `queryableColumns` (the feed's columns) is there only when `load` is `on_demand`. Without it a subset is refused.
- A library signs and verifies it (`jose`: web crypto, Bun, Node and edge workers). Nothing here writes its own.
- The secret is at least 32 bytes, checked at startup and by `codegen project settings --check`: the setting's format is `signing-secret`, a row of SET-1's
  table, and `feedSigner(secret)` refuses a shorter one through the same function.
- `url` is `/sync/shape?feed=<id>&u=<user digest>&d=<rule digest>`, **from the API's root**: the browser puts in front the base it puts before every other route.
  A server behind a proxy does not know its own public address. Both digests only keep two callers' or two rules' browser cache
  entries apart. The gateway reads neither, and neither is the user's id (they are keyed with the secret, so nobody can test a guess against one).

## `runtime/sync/gateway.ts`: the gateway

`createShapeGateway(options)` → `(request: Request) => Promise<Response>`. Web standards only, so it mounts in Hono, in Nest, or alone in an edge
worker. In order, each line a test:

1. `GET` and `POST` only (405).
2. Verify the token before reading a body: signature, algorithm (HS256 only), issuer, expiry (401, saying which: `token_expired` tells a client to ask
   again, `token_invalid` is everything else), and the shape's own form: a claim that is missing or of another type is invalid, never "no filter".
3. A subset is a `POST`, or any query parameter starting `subset__` (the pinned client sends it that way unless told to `POST`). Refused (400) when the token
   has no `queryableColumns`. A `POST` that also carries `subset__` parameters is a 400.
4. A `POST` is JSON (415), at most 1 MiB **counted while reading** (413), an object with only the five keys below (400 naming the key).
   In the query they are the same five, `subset__` in front.
5. The upstream URL is built from the token. From the client only the names in the Electric client's own list of protocol parameters are copied, and
   never one the token sets (`table`, `where`, `params`, `columns`, and anything that starts with one). Anything else in the query is dropped. No header of the
   client's is sent on. Electric's own secret is added here. A redirect is never followed.
6. The response body is passed through as a stream; of the headers only a list is kept (the content type and the ones the Electric client reads), so none names
   the upstream. An event stream is `no-store, no-transform`; a subset is `no-store`; anything else keeps Electric's caching **but `private`**.
7. A stream still open when its token expires is ended, and the client asks for a new one.

### A subset: parsed, checked, re-printed

The client's text is never sent on. `runtime/sync/subset.ts` parses it, checks it against the token's columns, and what is sent is printed from the parse. It is
always sent upstream one way, as the `POST` body, whichever way the client asked.

| Key | Taken | 
|---|---|
| `where` | the grammar below |
| `params` | an object of strings, `{ "1": "…" }`: exactly the `$n` that `where` uses, no more. Re-numbered from 1 |
| `order_by` | a list: each a column of the feed, then `ASC` or `DESC` or nothing, then `NULLS FIRST` or `NULLS LAST` or nothing |
| `limit`, `offset` | whole numbers, 0 or more |

`where_expr` and `order_by_expr`, like any other key, are a 400 naming the key.

```
or      := and ( OR and )*
and     := not ( AND not )*
not     := NOT "(" or ")" | "(" or ")" | test
test    := column cmp $n | $n cmp column | column (LIKE | ILIKE) $n | column = ANY "(" $n ")" | column IS [NOT] NULL
         | true | false | true = true
cmp     := = | < | <= | > | >=
column  := a double-quoted name, one of the token's queryableColumns
```

Read from the pinned `@tanstack/electric-db-collection` (0.2.41, `sql-compiler.ts`; 0.3.15 prints the same). **Beyond "columns compared with parameters, AND, OR, IN,
IS NULL and parentheses", it really sends:** `true = true` for every query with no filter (without it, no unfiltered on-demand query loads); `= ANY($n)`, which is its
`IN`; `NOT (…)` and `IS NOT NULL` for `not(…)`; `LIKE` / `ILIKE`; and `true` / `false` for some comparisons with a boolean. Each compares one column with one parameter or says a constant.
**It can also send, and the gateway refuses:** a column compared with a column, and functions (`UPPER`, `LOWER`, `LENGTH`, `CONCAT`, `COALESCE`): a live query that uses
one on an on-demand feed gets a 400 naming what was not taken. Limits: 100 levels of parentheses.

The token's rule and the subset travel in different places: the rule is the feed's own `where`, in the URL, which the gateway builds from the token alone; the subset is the
body. Electric gives the rows both allow, so a subset can only narrow. The end-to-end cases hold that on a real Electric. The printed `where` is also always in
parentheses, so an `OR` at its top narrows whatever joins the two.

**Why `private`.** Electric marks its answers `public` so that a CDN can share them. Here the right to read is in the token, and a shared cache does
not check it: it would answer the next caller who knows the URL. Only the caller's own browser may keep them.

**What Electric answers** is one table by status. `200`, `204` and `409` (start over) pass through. Anything else gets a body of ours, because Electric's own can quote the rule:
`400` stays a 400; `429` and `503` stay as they are with `retry-after`, so the client waits; the rest, a refused secret and an unreachable Electric included, is a 502
that says the feed can't be read now and names no address. A refused secret is not a 401 to the browser: it would ask for new tokens for ever. The server logs the feed's name and the
status, or the kind of error; what Electric said only when `LOG_LEVEL` asks for debug lines, since it can hold a workspace's id or a value somebody filtered by.
The gateway asks that itself (`logLevelEnabled`), whichever logger is bound: Nest's own prints debug lines unless it is told not to, and doesn't read `LOG_LEVEL`.

## Routes, on both HTTP targets

| Route | Who may call | |
|---|---|---|
| `POST /sync/tokens` | a resolved requester (WAYS-1's step; Nest: the request state the repositories read) | none is 401 |
| `GET`, `POST /sync/shape` | the holder of a token; no requester | exempt from the 100 kB body limit, since the gateway has its own |

`POST /sync/tokens` sits under the workspace source's `routePrefix`, as the entity routes do, so it can tell which workspace is asked for; `/sync/shape` does not need to. Hono mounts them in `createApp`, the gateway before the body limit. Under Nest they are one controller in one
module (`runtime/sync/nest.ts`), which `<generated>/sync/sync.module.ts` gives the app's feeds and settings as `SyncModule`, listed in `GENERATED_MODULES`. The gateway
gets a web `Request` built from Express's and its `Response` is streamed back.
- **The body limit under Nest.** Nest puts its 100 kB JSON parser before every route when the app initializes. The module's constructor runs before that, and marks the gateway's
  requests as read, so the gateway reads them itself. In a testing module the server is made after the modules, so there the parser goes first, and its limit holds.
- **A caller who leaves closes Electric's side.** It is heard on the caller's socket (`hangUp`): a Node server under Bun says it nowhere else. One who left before the
  route ran is found by the socket being closed already, and Electric is not asked.
- **Neither route is in the OpenAPI document**, on either target.

Local development uses the same path. There is no shortcut to Electric, or the gateway would never run where the code is written.

**Settings** (SET-1's table, present when an entity syncs): `sync.electricUrl` (`ELECTRIC_URL`, required; http or https, and with a user or a password in it the app does not start, because Node's `fetch` refuses such
an address in an error that quotes it whole; the refusal doesn't), `sync.electricSecret` (`ELECTRIC_SECRET`, secret, optional: an
Electric on a developer's machine may run without one), `sync.tokenSecret` (`SYNC_TOKEN_SECRET`, secret, required). `optional: true` is new in SET-1's table: unset, the setting loads as `undefined`
and is never a guess.

**No requester, no feed.** On Hono an app that syncs anything and has no requester port does not start (WAYS-1's rule for a scoped entity with routes, widened to one with a
feed). A Nest app has no such port to miss: it starts, and answers 401 to every token request made outside `withRequester`. On either, a requester that names no
`userId` is nobody: an app may set one for every request, signed in or not.

**Electric connects as the generated role** (`electric_user`), which SYNC-1 proves in the electric suite. The end-to-end cases here use whatever `test/integration/_electric.ts` starts.

**A repository may not know a rule the feed can't.** An app may narrow every read of an entity by overriding `scopeAndOn` on its repository class. The feed's rule is printed from the
manifest, which can't see that, so the feed would stream rows the repository hides. So the generated repository of an entity with a feed says so in one line of its constructor
(`claimFeedScope()`), and the base repository throws, as the app starts, when a class of the app's has its own `scopeAndOn`, or `scopeAnd`, `rootFilter` or `scopeConfigFor`, which
it is made of, or `baseQuery`, which a link's lists and finders all go through, written as a method or as a field; and when a subclass changes `behaviors`, the rule itself. A link's repository says the same when the link has a feed, by the rule the feeds are derived with (`linkFeed`). It names the class and the two ways out: say the rule in the YAML, or write `sync: api`. A subclass counts too: its override runs. What it doesn't see is an app
that filters in one read of its own (`findOpen()`), which is no rule about who may read, and two rare forms of `behaviors` (under Left).

**Which target emits what** is a typed table, one row per target: its runtime files and packages in `SYNC_LAYERS` (`src/targets/sync.ts`), its files' text in `SYNC_RENDERERS`
(`src/emitters/sync/routes.ts`). `syncLayerOf` answers once, for every reader, whether a project serves feeds. The files that import `jose` are vendored only with
feeds: `entity new` writes them with the first entity that syncs, `project update` refreshes or removes them. `jose` is an optional peer; `entity new` says so while
the project doesn't list it, and carries it as `packages` in the step's `--json`.

## Tests

- Unit, over a fake upstream: the seven lines; the subset's grammar, with what it refuses (each checked to have sent nothing upstream); a token signed with another secret, with `alg: none`, expired, or for another issuer; the mint's partition
  of ids; nothing in a URL or an error body that names the tenant, the user or Electric.
- On sockets, over a fake Electric (`src/__tests__/runtime/sync/routes.spec.ts`): Nest, Nest in a testing module, and Hono: a stream comes through as it is
  written, a caller who leaves is heard, reading or before the route ran, a body arrives as it was sent, which limit it is held to, and a path no URL can hold is a 404.
- Commands (`src/__tests__/cli/feed-routes.test.ts`): what each target is given, that `http: none` and a project where nothing syncs get none of it, a change of target, and
  `project update`; that a link's feed is minted when both its ends sync and is `unknown_feed` when one doesn't; that the generated repository of an entity or a link that syncs refuses an override of what decides its rows; and that every feed of two fixture
  projects has the columns of the Zod schema its entity answers with. The generated `createApp` under `workspace_from: path`, and its refusal to start with nobody to ask (`targets/http.test.ts`).
- **A generated app on each HTTP target, a real Postgres and a real Electric** (`test/integration/feeds.integration.test.ts`, in `just test-electric`; the project is
  `test/fixtures/feeds`, `project init`, `entity new` and `junction new` run for each target, and `tsc` over the result). Electric runs as `electric_user`, over what the
  generated `electric.sql` published:
  - two workspaces, each reads only its own rows, a deleted one excepted; a row made over REST arrives on the open feed, leaves it when it is deleted, and the other
    workspace's feed doesn't move; nobody signed in is 401;
  - a part leaves with its note, comes back with it, and is never the other workspace's; a link is read by whoever reads both its ends, and one that joins two workspaces by
    nobody, on both targets;
  - a row carries the output schema's columns: no `provider`, no `provider_metadata`, and no tenant column that codegen added, though the rule reads it;
  - **every feed opened also sends another table, a filter that is always true, other columns and other parameters**, and gets the same ids;
  - a body with a nested `subset`, or a `table`, is a 400; another caller's feed handle, sent with one's own token, reads none of their rows;
  - a subset narrows the feed, from a body and from a query, over every form the grammar prints; it can't widen it (the other workspace's id, `OR true`, a deleted
    row); a column the feed doesn't carry is a 400, one its table has included; a feed read whole refuses any subset; a subset of 200 kB is read, while the app's other routes keep their 100 kB.
- **Shown to fail:** the client's parameters copied over the token's (unit and end to end), a subset sent on as it was given, any algorithm or issuer accepted, a missing
  `where` read as "no filter", a subset taken for a whole feed, `public` left in the caching, Electric's own error sent on, a stream that outlives its token, a caller
  who leaves unheard, and Nest's parser left in place: each turned its cases red.

## Left

- **SYNC-3 (the browser).** The generated collections don't use this yet. A collection that sorts or filters with a function, or compares two columns, gets a 400 on an
  on-demand feed. The client's structured forms (`where_expr`, `order_by_expr`) are refused; the pinned collection doesn't send them. Its compiler also prints a two-armed
  `and(or(a, b), c)` without parentheses, `a OR b AND c`, which asks for more rows than the query: within the rule, and the query filters them again.
- **SYNC-5.** A feed runs none of the app's use cases, controllers or guards, so every signed-in member of a workspace may open every feed of it, whatever those would say.
  The guide and the skill say so, and to write `sync: api` on such an entity.
- **Removing somebody takes up to 30 minutes to reach their open feeds.** The token carries the resolved rule and the gateway asks nobody. Changing `SYNC_TOKEN_SECRET` ends
  every feed at once.
- **The guard misses `behaviors` in two rare forms:** set on an app's own base class when the entity's YAML declares no behavior and no tenant (the generated class then sets
  none of its own, and the base's is taken for the generated one); and changed in place in a constructor (`this.behaviors.userTracking = true`), since the guard closes the
  property and not the object. In both the repository reads less than the feed gives. The guide says so.
- The gateway alone in an edge worker is possible by construction (web standards, and only `jose` and `zod`), and not tested.
