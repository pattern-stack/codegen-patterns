# SYNC-2: a feed is read through the app, by whoever is signed in

**Status:** built · **Follows:** SYNC-0 (the rule), SYNC-1 (the feeds), SYNC-4 (parts, kinds and links),
WAYS-1 (who is asking) · **Next:** SYNC-3 (the browser), SYNC-5 (levels) · **Issue:** #733

> **Revision, 2026-12-23.** As first built, a browser asked for a signed token for each feed, and whoever had one read the feed until it ended. Two things were wrong with it.
> Electric keeps one log for each rule and gives all of it to whoever asks from the start, so a colleague who joined today read the words of rows deleted last week. And a token said who
> had been a member up to 30 minutes ago. The tokens are gone, with their route, their secret and `jose`: every request asks again who is calling, and each person has a feed of their own.
> None of it was released.

## The idea

A browser never names a table or a filter, and never reaches Electric. It asks for a feed by name, signed in as for any other route. Each request works out, there and then, who is
asking, in which workspace, which rows that is, and what makes the feed that person's own. Electric is asked for that and nothing else.

```
browser ─ GET /sync/shape?feed=tasks&offset=… ─► the app's sign-in ─► openFeed: the feed's rule, columns, and the person's own mark ─► gateway ─► Electric
          POST, with a subset in the body ─────► the same, plus the subset, re-printed from its parse
```

It is access control. What isn't said is refused, never passed on.

## What is generated

`<generated>/sync/feeds.ts`, data only:

```ts
export const FEEDS = {
  tasks: { id: 'tasks', scope: SCOPES.tasks, columns: ['id', 'organization_id', …], load: 'on_demand', permissions: ['task.read'] },
} as const satisfies Feeds;
```

From SYNC-1's derived feeds and the manifest's `SCOPES` (by the table's `schemaExport`: a link's is not its feed's name); the columns are SQL names. An entity with custom fields has `fields:` too, what
reads them: they are no column, so the server puts them in each row (`docs/specs/FIELDS-2.md`, "Live feeds").

**A feed carries what the output schema has.** Its columns are those of the schema the API documents (a REST route's answer holds the same columns since
HTTP-1; before it, the whole row was sent): `outputColumns` (`src/derived/tables/columns.ts`) says, for each thing that
makes a column, whether it leaves the server, and the schema's template and the feed both read it. Left out: `provider` and `provider_metadata`, which say where a synced row came
from; a tenant column codegen adds (one the YAML declares is a field like any other); and a `match:` column, a copy of the parent's. The rule may still read them: it is
Electric's to check, and never sent. A subset can name only what the feed carries, so it can't be used to ask about a hidden column either. A link has no output schema, and
carries its whole table, the junction's own fields included. The guide says so.

The file, the route and the settings below exist when at least
one entity syncs and the target has an HTTP layer (`http: none` has no way in for a browser, and SQLite has neither). An entity with `api: false` has no feed (SYNC-1 refuses it), so it is never in `FEEDS`.

**Nothing is a feed until somebody asks.** `frontend.sync.mode` defaults to `api` (it was `electric`). A feed is a way in that runs none of an app's own code, so an app
gets one by asking: `mode: electric` for every entity with routes and no `sync:` of its own, or `sync: electric` on one. `entity new` names every feed, those that only
follow the project's mode apart, and says the one line to write to a project with a frontend that mentions sync nowhere.

**A link is a feed exactly when both the entities it joins are** (`linkFeed`, SYNC-4 § 3), whatever the project's mode and whether it has a frontend or not. So `sync: api`
on an entity keeps its links out with it, which it has to: it is what an app writes when its own code decides who sees an entity, and a link says which rows it is joined
to. A link and an entity whose feeds would have one name are refused when generating, naming both (`feed_name`).

## `runtime/sync/open-feed.ts`: what one person may read, now

`openFeed({ feeds, id, requester, now })` → the table, the rule, its values, the columns, and by the feed's `load`, which log it is read with and what a subset may name. **It is the one place that says who may read what of a
feed,** asked on every request, a waiting one (`live=true`) too. A new rule about it belongs there: it has the requester and the feed's `permissions` in hand, and asks them (ACCESS-2c-2). Or a refusal, the body of which carries its reason as `code`:

| `code` | Status | When |
|---|---|---|
| `unauthenticated` | 401 | nobody is signed in: no user, or a blank one (`namesUser`, the rule of every way in; a role alone is no user). Or the id names no person (`personOf`: a job's actor, the app's own). What stands before it answers first: on Nest a guard, whose bare 401 gets these same words here (`NobodyFilter`); on Hono the step, in the words it has for every route |
| `unknown_feed` | 404 | the name is not in `FEEDS` (its own keys only: `constructor` is unknown) |
| `not_granted` | 403 | the requester holds none of the feed's `permissions` for every row of the workspace (`requireAnyOf`, ACCESS-2c-2). The body names the permission |
| `workspace_required` | 400 | the feed's rows belong to workspaces, and the requester names none, acts across them, or acts in the system partition |
| `not_available` | 404 | the printer has no rule for this table: its rows are one person's, or its scope is not all there. SYNC-1 gives neither a feed, so this is a project whose files are out of step. The server logs which and why |

None is a 409, a 429 or a 5xx: Electric's client takes the first for "start over", and asks again for the others by itself. The 403 came with ACCESS-2c-2, which
asks before the rule is printed. Which refusal each of the printer's becomes is a table over `FeedRefusal`, so a new one does not
compile until it is answered.

### A feed is one person's own, for four hours

Electric keeps a log for each rule: each row as it was written, changed and deleted, since somebody first opened the feed. Everybody with that rule shares it. So the rule has a mark beside
it, always true, that only this person's feed says:

```
(<the rule>) AND '<mark>' = '<mark>'        a feed with no rule: '<mark>' = '<mark>'
```

To Electric that is another feed. It begins when it is first opened, from the rows as they are then, so it holds none of what was deleted, changed, moved away or hidden before.

- **The mark is a digest of the person, the workspace, the feed and a window of four hours** (`FEED_WINDOW_MS`). The person is what keeps it apart from a colleague's: to leave them out, to have
  fewer feeds, brings the fault back. It has no key: only the server ever says it, and the client can't.
- **Each person's window starts at a time of its own,** by a digest of their id, so that not everybody's feeds turn at once. When one turns, the old handle is a 409, Electric's own "start over", and the client loads
  the rows again.
- **What can still be read back:** by the same person, what happened in their own feed since they first opened it in this window, four hours at most. Also if they were taken out and added again
  meanwhile: the membership is not in the mark (Left).
- **An id that several people share is one reader.** Nothing here can see that. The guide says it.
- **Every reload and every tab is the same feed.** That is why it isn't a feed for each opening: Electric forgets no feed by itself, and past `ELECTRIC_MAX_SHAPES` it dropped every part's feed at once, those in
  use too (run: 400 parts' feeds over a limit of 300).
- **A later Electric that read `'x' = 'x'` as true** would merge all of these feeds and say nothing. A case in `just test-electric` holds that two marks are two feeds.

## `runtime/sync/gateway.ts`: the gateway

`createShapeGateway(options)` → `(request, feed, gone?) => Promise<Response>`: `feed` is `openFeed`'s answer, and the gateway decides nothing of who may read what. Each line a test:

1. `GET` and `POST` only (405).
2. A subset is a `POST`, or any query parameter starting `subset__` (the pinned client sends it that way unless told to `POST`). Refused (400) when the feed
   has no `queryableColumns`. A `POST` that also carries `subset__` parameters is a 400.
3. A `POST` is JSON (415), at most 1 MiB **counted while reading** (413), an object with only the five keys below (400 naming the key).
   In the query they are the same five, `subset__` in front.
4. The upstream URL is built from `feed`. From the client only the names in the Electric client's own list of protocol parameters are copied, and
   never one the feed sets (`table`, `where`, `params`, `columns`, and anything that starts with one). Anything else in the query is dropped. No header of the
   client's is sent on. Electric's own secret is added here. A redirect is never followed.
5. **The log is the feed's own** (`LOADS`): `full` for one that is loaded whole, `changes_only` for one loaded on demand, sent on every request. To Electric the two are two feeds, so somebody who could ask for both would make twice as
   many. A request that says the other one is a 400 (`wrong_log`), and isn't put right: a page that expects the whole list would wait on `changes_only` for rows that never come. The client says `log` on every request, the same one from the first to the last,
   subsets included (read in `@electric-sql/client` 1.5.28; `@tanstack/electric-db-collection` 0.2.41 and 0.3.15 set it alike): `changes_only` in its on-demand mode, `full` in its eager one. So no page holds the handle of the other. Its third mode,
   `progressive`, reads the full log and asks for subsets as well: it can't be used on either kind of feed.
6. **No event streams:** `live_sse` and `experimental_live_sse` are a 400 (`no_event_stream`) that says to ask with `live=true`. One stays open for a minute, and who reads it is asked when it opens. A waiting request ends
   with the next change, or after some 20 seconds. The client (`@electric-sql/client` 1.5.28, run against such a refusal) asks for one only with `liveSse: true`, which is off by default. With it on,
   its first waiting request is refused, `onError` gets the 400, and the stream stops: it doesn't fall back to waiting requests by itself. So the option has to stay off.
7. The response body is passed through as a stream (`createFeedServer` holds it whole for an entity with custom fields alone, FIELDS-2); of the headers only a list is kept (the content type and the ones the Electric client reads), so none names
   the upstream, and none of Electric's own `access-control-*`, which let any page read, is passed on.
8. **`cache-control: no-store` on every answer,** a refusal and a crash included. Electric says a shared cache may keep its own, and a browser for a week. Who may read is asked on every request, which no cache does, and what
   was deleted would stay on the reader's disk.

### A subset: parsed, checked, re-printed

The client's text is never sent on. `runtime/sync/subset.ts` parses it, checks it against the feed's columns, and what is sent is printed from the parse. It is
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
column  := a double-quoted name, one of the feed's `queryableColumns`
```

Read from `@tanstack/electric-db-collection` (`sql-compiler.ts`, the same file in 0.2.41 and in the pinned 0.3.15). **Beyond "columns compared with parameters, AND, OR, IN,
IS NULL and parentheses", it really sends:** `true = true` for every query with no filter (without it, no unfiltered on-demand query loads); `= ANY($n)`, which is its
`IN`; `NOT (…)` and `IS NOT NULL` for `not(…)`; `LIKE` / `ILIKE`; and `true` / `false` for some comparisons with a boolean. Each compares one column with one parameter or says a constant.
**It can also send, and the gateway refuses:** a column compared with a column, and functions (`UPPER`, `LOWER`, `LENGTH`, `CONCAT`, `COALESCE`): a live query that uses
one on an on-demand feed gets a 400 naming what was not taken. Limits: 100 levels of parentheses.

The person's rule and the subset travel in different places: the rule is the feed's own `where`, in the URL, which the client has no part in; the subset is the
body. Electric gives the rows both allow, so a subset can only narrow. The end-to-end cases hold that on a real Electric. The printed `where` is also always in
parentheses, so an `OR` at its top narrows whatever joins the two.

**What Electric answers** is one table by status. `200`, `204` and `409` (start over) pass through. Anything else gets a body of ours, because Electric's own can quote the rule:
`400` stays a 400 (`feed_request_refused`) when it is about what the client sends: where it has read to. When Electric's `errors` name only what the app writes into every question (`table`, `where`, `params`, `columns`), it is a 503, `feed_not_ready`: a client gives up at a 4xx and its page drops the rows, and that is what every open page did after a migration that added a column to a live entity. Electric looks at its tables about once a minute, so it refuses the new column for that long (measured on 1.7.10: 42 to 50 seconds, asked every half second or every ten). It then answers 409, and the client starts the feed over. The log says it once for each feed, with the column's name. `429` and `503` stay as they are with `retry-after`, so the client waits; the rest, a refused secret and an unreachable Electric included, is a 502
that says the feed can't be read now and names no address. A refused secret is not a 401 to the browser: it would take that for nobody being signed in. The server logs the feed's name and the
status, or the kind of error; what Electric said only when `LOG_LEVEL` asks for debug lines, since it can hold a workspace's id or a value somebody filtered by.
The gateway asks that itself (`logLevelEnabled`), whichever logger is bound: Nest's own prints debug lines unless it is told not to, and doesn't read `LOG_LEVEL`.

**An answer that breaks off is not passed on as a whole one,** and never ends the app. When Electric breaks off half way the caller's connection is closed. **A known limit:** under `Bun.serve` it isn't: an answer that breaks off half way still arrives as a whole one, because Bun ends the stream properly. And Electric's client doesn't ask again after a broken body. The scaffolded `main.ts` serves through `@hono/node-server`, which closes the connection. When the caller leaves, Electric's side is let go. Under Nest
the answer is written by hand (`send`): Bun's `Readable.fromWeb` passes the failure of a web stream to nobody, and Bun ends a process for a failure nobody hears, so one page closed while a large feed loaded stopped the app.
Held on Bun and on Node: a caller who leaves half way, an Electric that breaks off, 24 MB byte for byte, and a slow reader, for whom the writing waits. On Bun a slow reader costs memory all the same: its `fetch` reads ahead whatever its reader does (run: all of
200 MB, by a plain `fetch` too). And Node's `fetch` takes a cut answer for a whole one when the server had said `connection: close`, which Electric doesn't.

## The route, on both HTTP targets

`GET` and `POST /sync/shape?feed=<name>`, where the entities' routes are: under the workspace source's `routePrefix` (`/w/<workspace>/sync/shape`) when requests name the workspace in the path, because the
route has to know it. One feed, once: anything else is a 400 (`feed_required`).

- **Hono:** `createApp` mounts it behind the step every other route has (`requesterStep`), before the 100 kB body limit, since it has its own. That is also before `whoIsAsking`, so here the step looks up
  who is asking itself, once, and the request starts with no requester (`runtime/sync/hono.ts`).
- **Nest:** one controller in one module (`runtime/sync/nest.ts`), which `<generated>/sync/sync.module.ts` gives the app's feeds and settings as `SyncModule`, listed in `GENERATED_MODULES`. It reads the request state the
  repositories read, which the generated `AccessModule` entered. It gets a web `Request` built from Express's, and the `Response` is streamed back.
- **On Nest a refusal that leaves its body unread closes its connection.** The route takes the request's stream for the gateway, so Node no longer reads away what nobody asked for, and the next request on the connection waited behind it for six seconds: behind a proxy, somebody else's. Closed rather than read away, which would let a caller send as much as they like. A Hono app does it for every route (`useCloseOnUnreadBody`, H-1). `src/__tests__/runtime/http/fixtures/serve-refused-body.ts` holds both on Node.
- **Its guard is `SignedInGuard`, the one on every generated controller,** so with the auth subsystem and without it nobody signed in is a 401 on every method, before the feed is looked at. `signedIn` still asks: a role alone gets past the guard and is no
  person, and so does the app's own id where a step of the app's entered it. A client is told one thing by both: a guard's 401 that says only "Unauthorized" goes out as `signedIn`'s, `code` and `no-store` included. A guard of the app's that says why (a session that ended) keeps its words.
- **The body limit under Nest.** Nest puts its 100 kB JSON parser before every route when the app initializes. The module's constructor runs before that, and marks the feeds'
  requests as read, so the gateway reads them itself. In a testing module the server is made after the modules, so there the parser goes first, and its limit holds.
- **A caller who leaves closes Electric's side.** It is heard on the caller's socket (`hangUp`): a Node server under Bun says it nowhere else. One who left before the
  route ran is found by the socket being closed already, and Electric is not asked.
- **It is not in the OpenAPI document**, on either target.

**What it costs the database:** the sign-in's own look-up, on every request, a waiting one too, and once more for a change that was waited for (below). Nothing else: `openFeed` reads the manifest and the clock. Counted on both generated apps over a waiting request: no statement but the sign-in's.

**Somebody taken out is refused as soon as the sign-in says so:** from the next request on when it looks the membership up each time. An app that reads the workspace out of a signed session goes on until that ends, and identity's `memory`
cache in more than one process up to 30 seconds. The guide says so.

**An answer that has waited is asked about again, just before it is sent** (28 December, `createFeedServer`). Who is asking is looked up when a request comes, and a waiting one is answered up to 20 seconds later, so somebody taken out meanwhile was still sent the next change.
- **When:** the look-up is older than a second (`LOOK_UP_HOLDS_MS`), and the answer may hold rows. That is a waiting request, and also a big first load or an answer with custom fields that waited for its turn. Not when Electric says `electric-has-data: false`, so a wait in vain costs nothing; and not for a
  change that comes at once, so a busy feed is not looked up twice for each change.
- **What:** the same look-up, and `openFeed` with what it says, so a permission that was taken away counts as a membership does. A refusal is this way in's own, the one their next request would get. Somebody still, but with other rows (their session went over to another workspace): `feed_unavailable`, and
  their client asks again and gets Electric's "start over". The answer is let go of, unread.
- **How each target asks:** Hono runs the route's own step again, after forgetting what `whoIsAsking` may have been told when the request came (`forgetWhoAsked`). Nest asks `REQUESTER_OF`, unless a step of the app's own has entered somebody since the sign-in did (`isWhoTheSignInSaid`): the sign-in alone would name somebody else, so there the first answer stands. A guard of the app's own isn't asked again either.
- **What is left:** the rows a page had already stand until its waiting request ends. Ending the wait when somebody is taken out needs the membership cache to tell the feeds.

**A sign-in's look-up that throws,** because the database is down say, is a 500 on Hono. On Nest it means nobody is signed in, as on every route there (ACCESS-2b-2): a 401, and the log says what failed.
Neither says "you are not a member".

**Another site's page reads nothing** (`runtime/http/origin.ts`, `foreignPage`). A browser sends the sign-in it holds with any page's request, and says in `Origin` which page asks. A request passes when it names none, when the page is in `HTTP_ORIGINS`, or when
the browser says `Sec-Fetch-Site: same-origin`, which no page can forge. When it says anything else there, that holds, though the page's host is the request's own `Host`: a proxy that drops the port makes another app on the same machine look like this one. Only
without that header (plain http to anywhere but localhost) is the page's host compared with `Host`. Any other is a 403 (`foreign_page`).

- **On Hono** it is asked in front of everything `createApp` serves, and the `Host` with it, before anybody is asked who they are (HONO-2). Another site's page is a 403, whoever is signed in.
- **On Nest** it is asked for the feeds alone, in `sync/nest.ts`, after the guard: another site's page is a 401 when nobody is signed in and a 403 when somebody is. The answer names nobody and carries no `access-control-*` of ours, so that page can't read
  which it was, unless the app's own CORS settings let it.

Local development uses the same path. There is no shortcut to Electric, or the gateway would never run where the code is written.

**Settings** (SET-1's table, present when an entity syncs): `sync.electricUrl` (`ELECTRIC_URL`, required; http or https, and with a user or a password in it the app does not start, because Node's `fetch` refuses such
an address in an error that quotes it whole; the refusal doesn't), `sync.electricSecret` (`ELECTRIC_SECRET`, secret), `sync.electricInsecure`
(`ELECTRIC_INSECURE`, `true` or `false`), `http.origins` (`HTTP_ORIGINS`, origins separated by commas; `*` is refused: the HTTP layer's own on Hono, and beside the feeds' on Nest, `SYNC_LAYERS`). `optional: true` is new in SET-1's table: unset, the setting loads as `undefined`
and is never a guess.

**An app goes without Electric's secret only when it says so.** An Electric with none answers whoever reaches it, any web page open in a browser on its machine included. So exactly one of `ELECTRIC_SECRET` and
`ELECTRIC_INSECURE=true` is there, or the app doesn't start: Electric 1.7.10's own rule, by its own two names (run: it stops with neither and with both), and stricter in one thing: a blank secret is none to the app, and Electric starts with one (run). The rule is `electricSecretProblem` in
`setting-checks.ts`. `loadSettings` and `project settings --check` read it from one table of rules over a group (`GROUP_RULES`), and `createFeedServer`, which both HTTP targets start with, holds it too.

**No requester, no feed.** On Hono an app that syncs anything and has no requester port does not start (WAYS-1's rule for a scoped entity with routes, widened to one with a
feed). A Nest app that syncs anything and binds no sign-in does not start either: ACCESS-2c-2 made it one check on both targets (`refuseToServeNobody`); as built here it started, and answered 401 to every feed request nobody signed. On either, a requester that names no
`userId`, or a blank one, is a 401 here: a role alone, as an API key has, is somebody on every other way in, and no person.

**Electric connects as the generated role** (`electric_user`), which SYNC-1 proves in the electric suite. The end-to-end cases here use whatever `test/integration/_electric.ts` starts.

**A repository may not know a rule the feed can't.** An app may narrow every read of an entity by overriding `scopeAndOn` on its repository class. The feed's rule is printed from the
manifest, which can't see that, so the feed would stream rows the repository hides. So the generated repository of an entity with a feed says so in one line of its constructor
(`claimFeedScope()`), and the base repository throws, as the app starts, when a class of the app's has its own `scopeAndOn`, or `scopeAnd`, `rootFilter` or `scopeConfigFor`, which
it is made of, or `baseQuery`, which a link's lists and finders all go through, written as a method or as a field; and when a subclass changes `behaviors`, the rule itself. A link's repository says the same when the link has a feed, by the rule the feeds are derived with (`linkFeed`). It names the class and the two ways out: say the rule in the YAML, or write `sync: api`. A subclass counts too: its override runs. What it doesn't see is an app
that filters in one read of its own (`findOpen()`), which is no rule about who may read, and two rare forms of `behaviors` (under Left).

**Which target emits what** is a typed table, one row per target: its runtime files in `SYNC_LAYERS` (`src/targets/sync.ts`), its files' text in `SYNC_RENDERERS`
(`src/emitters/sync/routes.ts`). `syncLayerOf` answers once, for every reader, whether a project serves feeds. The runtime files are vendored only with
feeds: `entity new` writes them with the first entity that syncs, `project update` refreshes or removes them. There is nothing to install.

## Tests

- Unit: the rule, its refusals and the mark (`open-feed.spec.ts`: not a colleague's, not another workspace's, not another feed's, turning every four hours at a time of its own); which pages may ask (`origin.spec.ts`); the gateway's
  lines over a fake upstream, and the subset's grammar with what it refuses, each checked to have sent nothing upstream.
- On sockets, over a fake Electric (`routes.spec.ts`): Nest, Nest with `AuthModule`, Nest in a testing module, and Hono. Nobody signed in (on every method and spelling of the path), somebody taken out a moment ago, a feed that was switched off or lost a column, another site's page, a database that is down, each on
  `GET` and `POST`; what Electric is asked for, whatever the request says; one look-up for each request, and one more for a change that was waited for: taken out, a right taken away, gone to another workspace, a look-up that fails, each with no row and Electric let go of; no log line that names a person or a workspace; and a stream, a caller who leaves, a body and its limit as before. And
  the app in a process of its own, which outlives a caller who leaves half way and an Electric that breaks off.
- **A generated Nest app with the auth subsystem and a feed** (`just test-smoke`, `verify-auth-boot.ts`): nobody signed in gets a 401, and somebody signed in reads the feed.
- **The same app's vendored runtime and generated files compile in a server project that names no browser** (`"lib": ["ES2024"], "types": ["node"]`): the smoke's usual compile
  can't see a browser's name, because Bun's types declare them.
- Commands (`src/__tests__/cli/feed-routes.test.ts`): what each target is given, that `http: none` and a project where nothing syncs get none of it, a change of target, and
  `project update`; that a link's feed can be opened when both its ends sync and is `unknown_feed` when one doesn't; that the generated repository of an entity or a link that syncs refuses an override of what decides its rows; and that every feed of two fixture
  projects has the columns of the Zod schema its entity answers with. The generated `createApp` under `workspace_from: path`, where a member of two workspaces reads in each path that workspace's feed and nothing of the other's, and its refusal to start with nobody to ask (`targets/http.test.ts`).
- **Each feed holds the rows, the columns and the values of the same person's REST list** (`test/integration/feeds-and-rest.integration.test.ts`, in `just test-electric`; the project is
  `test/fixtures/feeds-and-rest`, generated for each target). Five people in two workspaces: two who may read everything, one who reads one end of each link, one who reads notes and their parts, one who reads
  a base and one of its kinds. What each reads at the start is written by hand as well, because the list and the feed's rule come from one scope: a test lost in it leaves the two equal, and wrong.
  - After each of nine changes made in plain SQL and after each is undone, and after 25 steps of random ones (`FEEDS_SEED=<n>` makes the same again), every feed holds what REST gives then.
  - What a feed leaves out is a list by entity: a part's owner row, and for a kind its base's columns. A base's feed is refused to somebody who lacks the `read` of a kind that a grant on the base doesn't reach; REST gives them the base's list.
  - Somebody taken out, and a role that loses a right, while every feed waits: no answer after that has a row, and the longest wait is printed.
  - **The comparison can fail:** each feed without one test of its rule, for every test, holds a row REST doesn't give; so it is with a column nobody gets, and without the permission the feed asks for.
- **A generated app on each HTTP target, a real Postgres and a real Electric** (`test/integration/feeds.integration.test.ts`, in `just test-electric`; the project is
  `test/fixtures/feeds`, `project init`, `entity new` and `junction new` run for each target, and `tsc` over the result). Electric runs as `electric_user`, over what the
  generated `electric.sql` published:
  - **what was deleted, put away, changed, moved to another workspace or hidden with its owner, and a link that was cut, is in no answer a colleague can get who opens the feed afterwards**: from the start, and at the
    start, the first change, the end and "now" of the first reader's place, of the place everybody would share and of their own, each plain, waiting, with `log=full`, with `changes_only`, and by a subset in the body and in the query. **The same questions do read it** in the feed
    everybody with that rule would share, which is how the case would look without the mark;
  - a feed with no rule, the same; two marks are two feeds and one mark is one; inside a window a page that was away gets only what it missed, and after it the old handle is a 409 and the new feed holds nothing of before;
  - somebody else's place in a feed, a colleague's too, is a 409 with nothing in it; the log said or not said is the same feed, and the other one is refused;
  - a window that turns while a page waits is one "start over", and then the whole list, with a change in it that was written just before, just as and just after it turned;
  - somebody taken out while their request waits is refused when the next change comes, and from then on;
  - no `access-control-*` of Electric's comes through;
  - a request of a feed, the first, a later one or a waiting one, makes no statement of its own in the database;
  - two workspaces, each reads only its own rows, a deleted one excepted; a row made over REST arrives on the open feed, leaves it when it is deleted, and the other
    workspace's feed doesn't move;
  - a part leaves with its note, comes back with it, and is never the other workspace's; a link is there while both its ends are in sight, and one that joins two workspaces by
    nobody, on both targets;
  - a row carries the output schema's columns: no `provider`, no `provider_metadata`, and no tenant column that codegen added, though the rule reads it;
  - **every feed opened also sends another table, a filter that is always true, other columns and other parameters**, and gets the same ids;
  - another workspace's feed handle reads none of their rows;
  - a subset narrows the feed, from a body and from a query, over every form the grammar prints; it can't widen it (the other workspace's id, `OR true`, a deleted
    row); a column the feed doesn't carry is a 400, one its table has included; a feed read whole refuses any subset; a subset of 200 kB is read, while the app's other routes keep their 100 kB.
- **Shown to fail:** nobody asked for, the guard taken off Nest's route, the route made public, the app's own id or a blank one taken for a person, Hono's step left out, any page let in, the request's own `where` used, event streams let through, Electric's caching passed on, the step's answers
  kept, the mark without the person or without the workspace, and the answer under Nest streamed through `Readable.fromWeb`: each turned its cases red. On a real Electric, over a copy of the
  code: no mark in the rule turned six cases red, on both apps; the mark without the person two; a window that never turns two.

## Left

- **SYNC-3 (the browser).** The generated collections don't use this yet. The page asks for `/sync/shape?feed=<name>` where it asks for its entities, with the sign-in and the workspace header it sends to them, and leaves `liveSse` off. On a 401 it
  does what it does for any other route's. The library keeps the rows it has when a feed is refused, so the page has to empty the collection. A collection that sorts or filters with a function, or compares two columns, gets a 400 on an
  on-demand feed. The client's structured forms (`where_expr`, `order_by_expr`) are refused; the pinned collection doesn't send them. Its compiler also prints a two-armed
  `and(or(a, b), c)` without parentheses, `a OR b AND c`, which asks for more rows than the query: within the rule, and the query filters them again.
- **SYNC-5** is levels: grants for some of the rows. A feed asks for its permission (ACCESS-2c-2) but runs none of the app's use cases, controllers or guards.
  The guide and the skill say so, and to write `sync: api` on an entity whose own code narrows who reads it. **With it, the membership goes into the mark** (its id and when it last changed), so that somebody taken out and added again starts anew.
- **A request that is waiting when somebody is taken out** goes on until the next change or some 20 seconds: Electric answers by then. If it doesn't, the gateway ends the wait after 30 (`LONGEST_WAIT_MS`, 24 December) with
  `feed_unavailable`. It brings them no change any more ("An answer that has waited", above).
- **Electric can forget who asks for a feed while it makes it** (28 December; 1.7.10 and 1.8.1). It starts a process for the feed, which takes requests at once, and sets it up by a message; a request in between is noted, and the set-up writes over the note. It ends
  that request after 45 seconds. Asked again it answers at once. So a request that doesn't wait for a change is let go of and asked once more when nothing has begun to come after 3 seconds (`ASK_AGAIN_MS`). Each time is a line in the log with the count since the start, so an app sees how often it happens. Once, not again and again: an abandoned one holds its place among the 300 that Electric
  makes feeds for at a time. Measured on a real Electric: 1 in some 4,000 feeds that were asked for twice within 60 ms.
  **When it can go:** when Electric's `State.initialize` (`shapes/consumer/state.ex`) keeps those who wait. Seen from outside: ask for some 5,000 new feeds, each twice at once, and wait 45 seconds. An Electric with the fault logs `Failed to await snapshot start for shape: timeout`, one without it nothing.
- **Electric tidies up nothing by itself.** What was deleted stays on its disk until it is started with an empty one. The guide says how to run it.
- **On Nest the `Host` a request was sent to is not checked.** On Hono it is (HONO-2).
- **The guard misses `behaviors` in two rare forms:** set on an app's own base class when the entity's YAML declares no behavior and no tenant (the generated class then sets
  none of its own, and the base's is taken for the generated one); and changed in place in a constructor (`this.behaviors.userTracking = true`), since the guard closes the
  property and not the object. In both the repository reads less than the feed gives. The guide says so.
