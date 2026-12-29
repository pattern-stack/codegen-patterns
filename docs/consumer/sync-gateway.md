# Live feeds through your app

An entity that says `sync: electric` is a **feed**: Electric streams its rows as they change. A browser never reaches
Electric and never names a table. It asks your app for a feed by name, signed in as for any other route, and your app asks Electric.
The rows are the ones the entity's YAML gives that person: their workspace's, not deleted, a part only while its owner is in sight.

**A feed doesn't run your services, use cases or controllers, nor a guard on one of those controllers. Everybody in the workspace who holds the entity's `read` permission can read all
of it** ([What opens a feed](#what-opens-a-feed)). If your own code narrows that further, write `sync: api` on the entity. Its links stay out with it.

`entity new` writes all of it once something syncs, for `http: nest` (the default) and `http: hono`, and names each feed.
Nothing syncs until you say so: `sync: electric` on an entity, or `frontend: { sync: { mode: electric } }` for the whole
project. **With that line, every entity with routes and no `sync:` of its own is a feed,** the ones you add later included.
Either way, a junction is a feed when both the entities it joins are.

## Set it up

1. Set the values. `codegen project settings --check` names what is missing, and the app doesn't start without them:

   | Variable | |
   |---|---|
   | `ELECTRIC_URL` | Electric's address, `http://localhost:3000`, with no user or password in it. Only your app needs to reach it: keep it off the internet |
   | `ELECTRIC_SECRET` | Electric's own secret, the same one Electric is run with: `openssl rand -base64 32` |
   | `ELECTRIC_INSECURE` | `true` in place of `ELECTRIC_SECRET`, for an Electric that runs with no secret. **It then answers any web page open in a browser on its machine**, with the rows of every table the feeds read. Only on a machine nobody else reaches. Electric takes the same line. The app refuses to start with neither or with both, and takes an empty `ELECTRIC_SECRET` for none; Electric starts with an empty one |
   | `HTTP_ORIGINS` | optional: the pages on another origin that may read the feeds (on Hono, that may send the app anything), `https://app.example.com`, separated by commas. See [In production](#in-production) |

2. Say who is asking.
   - **Nest:** as for your other routes: your `IUserContext`, bound under `AUTH_USER_CONTEXT`. `SyncModule` is in `GENERATED_MODULES`, so there is nothing to
     import. The Express server is the one it runs on.
   - **Hono:** install identity, or pass your own requester port to `createApp`.

   On either, an app with a feed and no sign-in [doesn't start](../CONSUMER-SETUP.md#an-app-nobody-can-sign-in-to). With nobody signed in the answer is 401, and so
   it is for an API key that names a role and no person.
3. Grant the permission each feed asks for, in `access:` of `codegen.config.yaml`. An entity that people already read through its routes has it.

## What opens a feed

What the entity's service asks for. `codegen project sync` prints it for each feed, and `<generated>/ACCESS.md` says which roles have it.

| The feed of | Opens for whoever may read |
|---|---|
| an entity | it: `task.read` |
| a part (`part_of`), or a kind of a base that is one | its owner. A version, or a part that is `insert_only`, may have a `read` of its own, which then opens it alone. A kind asks for its own `read` as well when its base, a part, says `grant_children_automatically: false` |
| a base with kinds | it, and each kind that a grant on the base doesn't reach: its rows are the kinds' rows too |
| a junction | either end: `note.read` or `tag.read` |

- **Nobody gets a 401.** Somebody without the permission gets a **403 `not_granted`** that names it. Somebody signed in who named no workspace gets a
  **400 `workspace_required`**, where the rows or their roles come with one.
- **A feed sends every row of the workspace, so a grant for only some of the rows opens none.**
- **A junction's feed shows the link, never the row at its other end.** Whoever may read one end sees the link's own fields and the other end's id. The
  junction's service is wider: its list (`listAssoc`), which only your own code can call, gives the other end's rows whole.

## The route

**`GET /sync/shape?feed=tasks`**, by someone signed in, is the feed, in Electric's own protocol. It sits where the entities' routes do, under `/w/<workspace>` too when requests name the
workspace in the path. Give that address to an Electric client, with the headers your page sends to every other route: your sign-in, and the workspace when it goes in a header.

```ts
new ShapeStream({ url: `${api}/sync/shape`, params: { feed: 'tasks' }, headers: { Authorization: () => `Bearer ${signIn()}` } });
```

- **Every request asks again who is calling and what they may read,** a waiting one too, **by your sign-in.** So somebody taken out of the workspace is refused as soon as your sign-in says so: at once when it looks
  the membership up on each request, and not before their session ends when it reads the workspace out of a signed session. Look the membership up, or end the session with it. With identity installed and its `memory`
  cache in more than one process it can take 30 seconds; its `postgres` cache tells every process. A request that was already waiting is asked about once
  more when a change comes, just before it is sent, so nobody is sent a row that was written after they were taken out or lost the right. (Within a second of the first look-up it isn't asked again: that is no longer than any other request takes.)
  It costs what your sign-in's look-up costs, once for each request and once more for a change that was waited for; a wait that ends with nothing costs no more.
  - **What they had already stands on an open page until its waiting request ends:** with the next change, or after some 20 seconds, and never after 30. Nothing tells the page sooner. (A proxy between your app and Electric must not begin an answer before Electric does.)
  - **On Nest, a guard or a step of your own is asked when the request comes, and not again.** The second look-up is your `IUserContext`'s. Where a step of your own enters somebody (`enterRequest`, for a workspace the host names), there is
    no second look-up, and a waiting request can still bring one change.
- **A person's feed is their own, and starts anew every four hours.** The client then gets Electric's own "start over" and loads the rows again. Nothing to do.
- `table`, `where`, `columns` and `params` in the request do nothing.
- **How the feed is loaded decides how it is read.** One with `load: on_demand` is for the client's on-demand mode, any other for its eager one. The wrong one is a 400 (`wrong_log`) that names the right one. A client you write by hand for a
  `load: on_demand` feed starts with `offset=now&log=changes_only`, asks for its rows by [subsets](#asking-for-some-of-the-rows), and goes on from the offset and the handle it was given. A request with no `log` gets the feed's own.
- **Don't write `load: on_demand` on an entity whose rows count only while another row does:** a part, a kind of a base, or a base whose kind has an owner. In the client's on-demand mode such a row stays on the page after the other one is
  hidden, in every client version tried. Nobody is sent a row they may not read; one they had already stays. A junction's feed is always loaded whole.
- **There are no event streams.** Leave the client's `liveSse` off, as it is by default. With it on, the first waiting request is a 400 (`no_event_stream`), and the client hands you the error and stops.
- **When the client reports a refusal, empty the collection yourself:** the library keeps the rows it has.

| `code` | | |
|---|---|---|
| `unauthenticated` | 401 | nobody is signed in, or only a role with no `userId`: a feed is one person's own. A guard or a sign-in of yours may answer first, in its own words |
| `not_granted` | 403 | their roles don't have the permission that [opens the feed](#what-opens-a-feed); the body names it, as `permission`, or `permissions` where one of several is enough |
| `unknown_feed` | 404 | nothing that syncs has that name (it is the entity's `plural`, or the junction's: `note_tags`) |
| `workspace_required` | 400 | the rows belong to workspaces, and the request doesn't act in one |
| `not_available` | 404 | the feed can't be opened: the generated files are out of step. Your server's log says why; run `entity new --all` |
| `foreign_page` | 403 | the request comes from another site's page |
| `foreign_host` | 403 | on Hono: the request was sent to a name that isn't the app's. `HTTP_HOSTS` holds the names requests arrive with |
| `feed_not_ready` | 503 | Electric doesn't know the table as your app does. After a migration that adds a column to a live entity this lasts up to a minute, and generated pages keep their rows and go on by themselves. If it lasts longer, a migration or `electric.sql` has not run on this database: the server's log names the column, once |
| `feed_unavailable` | 502 | your app can't reach Electric, Electric refused it, or it left a waiting request without an answer for 30 seconds. The server's log says which feed, and which status or error. What Electric said is logged only with `LOG_LEVEL=debug` in the environment, whatever logger the app has, because it can quote the rule: a workspace's id, or a value somebody filtered by |

**When your database is down,** the answer is what your other routes give. On Hono a sign-in look-up that fails is a 500. On Nest it means nobody is signed in, so it is a 401, and your server's log says what failed: **a page must not take one 401 for being signed out or taken out** before it has asked again.

**A line in the server's log says `Electric had not begun to answer after 3000 ms and is asked once more (number 3 since the app started)`:** nobody has lost anything. Electric can forget a request that comes while it makes a feed, so your
server asks a second time, and waits for that answer as long as it takes. A few are normal. Many mean that Electric is slow to make feeds: look for a big table without an index for its rule.

**What can still be read back** of what was deleted is in [Streaming rows to the browser](sync.md).

## The generated frontend

### What a page does by itself

- A live entity's collection asks your app for its feed by name, at the address and with the sign-in of every other request.
- **The page holds one session's rows.** When the session changes, every generated collection, list, lookup, resolver cache, hook and graph accessor lets go of
  what it holds, also outside `<Session>`, and asks anew. The query client the hooks go through is emptied, yours too if you gave the page one.
- What the last session asked for is dropped when it arrives. A call of your own (`taskApi.create(…)`) then ends in `SessionOver`, and the write may have been made. A write still
  waiting to be sent is never sent. Changes you made to a collection that the server hasn't answered are rolled back.
- On a server nothing is kept, since it renders many people's pages: server-rendered HTML has no rows. A generated list doesn't render there; inside a `<Suspense>`, that part shows its fallback until the page has it.

### What you write

1. **The auth module,** `@/lib/collections/auth` (`locations.frontendCollectionsAuth`): `getAuthorizationHeader()`, sent as `Authorization` on every request, and with
   `identity:`, `getWorkspaceId()`.
2. **The session, around the page:**

   ```tsx
   <Session of={user ? `${user.id} ${workspaceId}` : null}>…</Session>
   ```

   `of` is any text that differs from person to person, and for one person from workspace to workspace; `null` when nobody is signed in. Put it around everything that reads generated
   data: what is inside is mounted anew for each session, so nothing it keeps in its own state goes on to the next. Outside React, `setSession(of)`.

   **A page that never says it keeps the last person's rows.** No feed is asked for, but what was read over REST stays when somebody else signs in. So it must say it.
   **One that said the first person and doesn't say the next** keeps the first one's rows too. A live entity's stay until its waiting request ends, up to some 20 seconds, and then the new person's come in their
   place, table by table, so the page can show both for a while. What was read over REST stays until it is asked for again.
3. **The address.** The browser asks under `frontend.sync.apiUrl`, `/api` unless you set it: `/api/tasks`, `/api/sync/shape`. In development, proxy `/api/` to your app and take the prefix
   off, keeping `Host` (in Vite, the object form of `server.proxy`). Or set `apiUrl`, or `apiBaseUrlImport`, to where the app answers.

### How many feeds a page holds

A page holds one feed for each live table it reads, however many hooks and queries read it, and a feed that is up to date waits for the next change in a request of up to 20 seconds. Over HTTP/1.1 a browser holds six
connections to one address, so there **at most four of them wait at once.** Each of the others pauses 5 seconds, asks without waiting, gets what is new, and pauses again. The two connections left are for lists, saves and those
short questions.

- A change shows at once in a waiting feed, and within about 5 seconds in one of the others. A place that comes free goes to whichever feed asks next.
- **Your own save waits the same way,** since no write is shown early: a created or changed row of a feed that takes turns shows up to about 5 seconds after the server said yes. A deleted one leaves `use<Entity>List` when
  that asks its list anew, and leaves a query over the collection when the feed says.
- Only a feed that is up to date takes turns: the first loading is as it was, six requests at a time, and a save made then waits for it.
- A page knows it is on HTTP/1.1 when the server's address is `http:`, and over TLS when the browser says so. The windows of an address share the four places through the browser's locks (`navigator.locks`).
- **Over a plain `http:` address that isn't `localhost`** the browser has no locks and a window can't see the others, so it takes two places. Two windows are fine; with three that show different tables, every request waits as it did without turns.

The ways out, where a change should always come at once:

- **Serve the app over HTTP/2,** which needs TLS, with a proxy or a load balancer in front of it. There every feed waits.
- **Or write `load: on_demand` on a big table.** Its entity is then read over REST, so it holds no feed.

A page says once, in the browser's console, which feeds are asked every 5 seconds. Over TLS, where the browser doesn't say which protocol it was, as for another address that sends no `Timing-Allow-Origin`, it is taken for
HTTP/2: no feed takes turns, and with six or more feeds open the console says that requests *may* wait.

### When somebody else signs in

**Change the sign-in first, then say the session.** Where a write may be waiting to be sent (a page that was offline), say `setSession(null)`, then change the sign-in, then say who. With `<Session>`, say nobody through it, `of={null}`:
it says `of` again only when that changes, so after a `setSession(null)` beside it the same person's page would stay empty. A write that goes out
between a new sign-in and the change of session is sent as the new person.

**What your app keeps itself is yours to empty:** state outside `<Session>`, such as a page number; a query cache you store in the browser; rows you wrote down. A query client of your own that no generated hook goes through:
`emptyWithSession(client)`. An `onError` of your own on a write that was dropped still runs, in the next session, with what the last person sent.

**The Back button.** A browser may freeze a page that is left and bring it back as it was, whoever has signed in since. The generated code lets go of its rows before that, and what is inside `<Session>` is mounted anew and asks with the
sign-in of now. What your app keeps in memory comes back as it was: a name in the header, and a sign-in too, so with a token held in a variable the page asks as the last person again. Ask who is signed in anew, or load the page anew, `addEventListener('pageshow', (event) => event.persisted && location.reload())`. A write that waits to
be sent (a page that is offline) is dropped as the page is frozen, for the same person too. No browser and no cache in between keeps an answer: your server says `cache-control: no-store` on each one, on Nest and on Hono, a refusal included, and the generated REST client asks for the same.

**An answer that may be kept says so itself:** a `cache-control` of your own on a route stands. Only give it to what is the same for everybody. The page's own files that Nest serves (`express.static`, `ServeStaticModule`) keep Express's header, or your `maxAge`.
Hono's `serveStatic` sets none, so files it serves from the same app are fetched anew each time, until you give them one: `app.use('/assets/*', async (c, next) => { await next(); c.header('cache-control', 'public, max-age=3600'); })`, before the `serveStatic`.

**When somebody loses a right on an open page,** the rows of live entities go with the feed's next request. What was read over REST stays as it was answered until the page asks for it again. If the
server refuses it then, a record goes, and so does a later page of a list; the list's first page stays, with the records on it, until it is answered again, the session changes or the page is loaded anew. A name you look up by its id (`createResolvers()`, `store.lookups.current`) is right when it is drawn, and isn't drawn again by itself: draw it inside `<Session>`, in a component that reads the rows it belongs to.

An entity called `Session`, `SessionOver`, `FeedProblem` or `FeedId` has that name at the root of the generated code: import the other from its own module, `session` or `sync/live`.

### When a feed fails

A live entity's `use<Entity>List` is a page the server sorted and counted. When the feed's rows change it is asked for again over REST, so what others add, rename and delete is on it: from each open page at once for the first change, then at most twice a second while rows
change, and none from a tab in the background. `useLiveQuery` over the collection has every row of the feed at once and asks the server for nothing more.

A live entity's `use<Entity>List` and `use<Entity>` say that its feed is refused or can't be reached (`isError`, `error`), the graph's accessors say it in `problem`, and `useFeedProblem('tasks')` says it beside a query you write yourself.
A feed that can't be reached is asked for again until it comes back, and the problem then goes. So is one whose first answer hasn't begun after 20 seconds: a very large table without an index for its rule can say `unavailable` for a while, and then show its rows. A refused one isn't asked for again by itself: it is when the session changes, or the page is loaded anew.
Until the page says whose rows it holds the problem is `no_session`. An answer that ends half way counts as none and is asked for again from the same place, so no row is lost.

## What a row carries

The columns of the entity's output schema, the one your API's document shows, under their SQL names. A column that schema
leaves out is not in the feed, and a subset can't name it: `provider` and `provider_metadata` of an entity another system fills, and a tenant column codegen
added (one you declare in the YAML is a field, and is there).

**The feed of a kind (`inherits:`) has the kind's own columns:** its `id`, its kind, the workspace, and the fields and foreign keys its YAML declares. What the base declares, its dates too, is in your API's answer for the kind but not in this feed: it comes
with the base's own feed, on the row with the same `id`. Whoever may not open the base's feed doesn't get those columns live.

**A junction's feed sends its whole table.** A junction has no output schema, so nothing is left out: both ids, its role, its
dates, where the link came from and how sure that was (`sourced_from`, `confidence`), and every field you declare on it. If one
of those must not reach a browser, keep it off the junction, or keep the entities it joins out of the feeds.

## Asking for some of the rows

An entity with `sync: { mode: electric, load: on_demand }` lets a browser ask for a **subset** of its feed: a filter, a
sort, a page. The client library writes it, as `subset__…` parameters or as a `POST`, 1 MiB at most.

```json
{ "where": "\"stage\" = $1 AND \"project_id\" = ANY($2)", "params": { "1": "open", "2": "{…}" }, "order_by": "\"created_at\" DESC", "limit": 50 }
```

A subset only ever narrows the feed. It is parsed, checked and written again before Electric sees it, so it can say only
this; anything else is a 400 with the code `subset_refused` that names the key:

- **`where`** (left out, it is every row of the feed): a column the feed carries compared with a parameter (`=`, `<`, `<=`, `>`, `>=`, `LIKE`, `ILIKE`, `= ANY($1)`),
  `IS NULL`, `IS NOT NULL`, joined by `AND`, `OR`, `NOT (…)` and parentheses. Column names are quoted, and every value is a
  parameter.
- **`order_by`**: a list of columns, each with an optional `ASC` or `DESC` and an optional `NULLS FIRST` or `NULLS LAST`.
- **`limit`** and **`offset`**: whole numbers.

So a live query on such a feed can't compare two columns, or use a function (`upper`, `lower`, `length`, `concat`,
`coalesce`) in its filter or its sort. Filter by a plain column, and do the rest in the browser.

## If your app decides who sees a row

A feed knows the permission its reader needs, the entity's YAML, and nothing else. A check of your own in a service, a use case, a controller or a controller's guard doesn't
reach it. If it goes by role, grant the entity's `read` to those roles alone. Otherwise say the rule in the YAML (`tenant_scoped`, `soft_delete`, `part_of` what decides it), or write `sync: api` on the entity, which
keeps it and its links out of the feeds.

One case is caught for you: the repository class of an entity or a junction that syncs refuses your own `scopeAndOn`,
`baseQuery` or `behaviors`, written as a method or as a field, and the app doesn't start. Not caught, and not in the feed:

- a filter inside one read of your own;
- a narrower scope that you pass where the app builds its client, in place of the generated `SCOPES`
  (`scopedClient(drizzle(…), SCOPES)`). It narrows your app's own reads. The feed's rule still comes from the generated one;
- `behaviors` set on a base class of your own, when the entity's YAML declares no behavior and no tenant, or changed in place
  in a constructor.

## In production

- **From another origin** (the page on one host, the API on another), name the page in `HTTP_ORIGINS`, or it gets a 403, and answer CORS (on Hono from an app in front: [CONSUMER-SETUP.md](../CONSUMER-SETUP.md)). In your CORS settings allow the headers it sends (`Authorization`, and the workspace's when it goes in
  one), and expose the ones the client reads: `SHAPE_RESPONSE_HEADERS`, from `runtime/sync/gateway`.
- **Behind a proxy that changes `Host`:** over https and on localhost a browser says itself that a page is the app's own, so the feeds work. Over plain http to any other address it doesn't, nor does Safari before 16.4: there a subset sent as a `POST` is a 403 until the
  page is in `HTTP_ORIGINS`.
- **Nothing keeps an answer.** They all say `no-store`. Don't let a cache in front of your API overrule that: who may read is asked on every request, which a cache doesn't do.
- **Limit how many feed requests one person may have open,** in what stands in front of your app. On Bun, a caller who doesn't read an answer makes the app hold it in memory, because Bun's `fetch` reads ahead; on Node it
  doesn't.
- **A proxy** must not close a request that is waiting for a change (Electric answers one within half a minute, change or none).
- What Electric itself needs from the database is `<generated>/sync/electric.sql`: apply it after your migrations. How to run it, and its limit: [Run Electric](sync.md#run-electric).
