# SYNC-3: the browser reads the live feeds

**Status:** **step 1 is built** (section 1), **step 2** (section 2, generated rows), **step 3** (section 3, the packages), **step 4** (section 4, asking for a feed and the session) and **step 6** (section 6, Hono) are built; step 5 is not. Third version: **a feed has no token any more** (decided 23 December; what the server does is in `SYNC-2.md`) · **Follows:** SYNC-2 (the gateway) and the feed openings, SYNC-4 (parts, kinds, links) · **Closes:** #733 (step 4) · **Next:** SYNC-5 (who may read a feed)

## Problem

A generated collection of a live entity asks Electric for a table by name, whole (#733). SYNC-2 gave the server a rule for each feed, and nothing in the browser uses it. What else is wrong, each run on the pinned packages over a fake server unless it says read:

| What | What happens |
|---|---|
| A write through the generated hooks of a live entity | Sent nothing. **Fixed first, on its own branch** |
| A feed that is refused (4xx) | Looks like an empty list: the collection is `ready`, `isError` is false, no rows |
| A feed that can't be reached (5xx, no network) | `loading` for ever, asked again without end, and nothing is told |
| A row that follows another one (a part, a link, a kind) | The pinned packages don't follow the rules the server sends for it; section 3 |
| Another person signs in | Nothing tells the generated store whose rows it holds; section 4 |
| A generated frontend | Doesn't compile until the app writes a row type and a Zod schema for each entity. One that says `z.date()` turns a successful REST write into an error, since JSON carries dates as text |

## In this order, each step one branch that is good without the next

| Step | What | An app sees |
|---|---|---|
| 1 | A feed's problem is told | An error where there was an empty list |
| 2 | Generated rows | Its hand-written modules go |
| 3 | The pinned packages move | An upgrade of four packages together |
| 6 (built, before 4) | The frontend on the Hono target | The same files there |
| 4 | Asking for a feed, the session, collections, **still loaded whole**. Closes #733 | Live rows are the caller's own |
| 5 | Some of a feed's rows (a proposal), and the hooks of a live entity | A page hears about its own project, not the whole workspace |

Steps 1 and 2 need nothing of the others. **Step 4 needs 3.** Until 5 every feed a page opens is loaded whole, as today; an entity with `load: on_demand` has no live collection until then (section 4).

## 1. A feed's problem is told (built)

`<frontend>/sync/live.ts` is the only code that talks to a feed. (Not `feeds.ts`: the backend has one.) It is emitted only when a collection is live, and every live collection takes its options from `liveCollection('<name>', …)`.

```ts
export class FeedProblem extends Error { feed: FeedId; reason: string; status: number | null }   // status null: no answer at all
export function feedProblem(feed: FeedId): FeedProblem | null;
export function useFeedProblem(...feeds: (FeedId | false | null | undefined)[]): FeedProblem | null;   // the first of them
```

The library's own `onError` is not enough: it hears nothing of a 5xx or of a fetch client that throws. So the **fetch client** reads each answer to its end before the library gets it, and records what happened:

| The answer | Recorded | Then |
|---|---|---|
| 200, 204 | the problem is cleared | passed on |
| 409 | the problem is cleared | passed on; the client starts the feed again |
| any other 4xx but 429 | the body's `code` and `message`, else `refused` | passed on; the client stops |
| 429, 5xx | `unavailable`, with the status | passed on; the client goes on trying |
| no network, a connection broken half way, a 200 that ends half way | `unavailable`, status null | thrown; the client asks again from the same place |
| a 200 that is no feed (an HTML page) | `unreadable`, from the client's `onError` | the client stops |

- **A 200 can be half an answer:** a server that loses its own source part way can end it as if it were whole, and the client moves its place on before it reads the rows, so they would be lost. A feed's answer is a list of objects, so one that begins `[` and doesn't end `}]` (or isn't `[]`), or is empty, is
  taken for cut. Only the two ends are read. **Not seen:** an answer that stops just after a `}]` inside a row's own value. The client then can't parse it, and the feed is `unreadable`.
- **It throws nothing but what the network throws, and a cut answer:** a client that throws is asked again without end.
- **A feed already read past its start is let off its first miss,** so a network that drops for a second shows nothing, and neither does a tab shown again, or a computer that wakes, before its network is back. It goes by the place asked from (`offset` isn't `-1`), so it also lets off one miss in the middle of a first load of several parts: the page says `loading` for one more try. The next request doesn't wait for a change, so a feed that is back is heard of at once.
- A request the client ends itself because of the page (a hidden tab, nothing reading the feed) is no problem. One it ends because a waiting request had no answer in its time (45 s) is a miss, so an open feed whose server stops answering is told at the second. The client says which by the abort's reason, `live-request-timeout`, a string it doesn't export; the frontend smoke turns red if a new version renames it.
- **A question that is to be answered now has two limits** (28 December): without an answer for 20 seconds it is a miss, so the page says `unavailable` and goes on waiting; after 60 it is ended, which is a miss as well, and the client asks anew. Both count until the answer
  begins, so a big first load is never cut. The client itself gives such a question no limit. Before that a page stayed `loading` and said nothing, for the 45 seconds in which Electric forgets one (SYNC-2, "Electric can forget who asks"). `run/feed-late.ts` holds it.
- **A stopped feed (refused or unreadable) keeps its problem until the page is loaded anew or the feed is opened anew.** A tab shown again has the client ask it once more, and the client drops that answer, so the answer changes nothing unless it is a new refusal. The sign that a feed has been opened anew is a request with `live=true`: a stopped stream never sends one, and a stream that reads its rows sends one right after.
- `use<Entity>List` and `use<Entity>` of a live entity say `isError` and `error` from the feed's problem, as they do from REST; the feed's comes first, since a list that asks again because of its feed is refused with it, and only the feed's has a `reason`. They are not `isLoading` while there is one. The graph's accessors and the `<Child>WithBase` hooks gain `problem`. An accessor reads the feeds of the root and of what was
  asked for, and of a to-one relation that wasn't asked for only until it has loaded, since its query waits for it.
- A query written by hand is told nothing by the library (a refused feed is `ready` and empty, one out of reach is `loading`): `useFeedProblem(feed)` beside it says why.
- A problem belongs to a feed. From step 5 a problem belongs to a feed and its filter, or one bad filter would mark every list of the entity.

## 2. Rows (built)

`<frontend>/rows/<entity>.ts`, types only. No Zod in the browser, and no `schema:` on a collection: the server validates what is written.

```ts
export type Task = { id: string; title: string; dueOn: string | null; … };      // what a feed carries: `outputColumns`
export type TaskReference = …; export type TaskSummary = …; export type TaskDetailed = …;   // what a REST read answers
```

- **A `type`, never an `interface`:** a collection's row needs an index signature, and an interface has none (TS2344, ran).
- **Which type each place hands out.** A type promises no more than the code gives.

  | Type | What it is | Where |
  |---|---|---|
  | `Task` | the table: what a feed carries | a live collection, its hooks, the graph; what a create and an update answer |
  | `TaskReference` | the columns that name a row | nested in another row's answer |
  | `TaskSummary` | what a list answers with | `taskApi.list` / `listAll` |
  | `TaskDetailed` | what `get` answers with, related rows nested | `taskApi.get` |
  | `TaskAsPart` | what its owner's answer nests (parts only) | inside the owner's `Summary` / `Detailed` |
  | `TaskCached` | what is always there in a row read over REST and kept: the list's columns | a REST entity's collection and hooks, and lookups and resolvers filled over REST |

  A family child's `Summary`, `Detailed` and `Cached` are the flat row, its base's columns and its own, and its calls answer with `<Child>WithBase`.
- **One collection, one type.** `createEntityHooks` has one type for a list and the rows it keeps, and `list`, `get` and a write all put rows into it, so a REST entity's hooks say `TaskCached`. A live entity's rows are the feed's, so
  its hooks say `Task`; where its list answers with fewer columns, the api client is handed over `as unknown as EntityApi<Task, …>`, since the list is only asked which ids are on the page. The lookups of a live entity
  that are also filled over REST say `TaskCached`. Where `get` answers with a related row or a column the hooks' row lacks, the hooks' comment says so and names `taskApi.get`.
- **Dates.** A day (`date`) is the text `2027-03-12` in the types and on the wire, so nothing reads it (DATE-1). A moment is a `Date`, and REST's JSON has text there. Beside each route the generator prints which paths of its answer are moments, nested ones too, and `request` in `request.ts` turns those into `Date`s; a path
  the answer lacks, or one that ends in null, is left alone, and no text is judged by its look. A feed's parser is printed from the table's column kinds, only for the kinds it has: a timestamp with a zone, one without
  (**read as UTC, as REST's is;** `new Date` would read it as local time, five hours off in New York), while a `date` column has no parser and stays its text. Decimals stay text both ways. From a feed, `infinity`, years over 9999 and BC are an invalid
  `Date`; REST gives null for `infinity`.
- **`include`:** what a caller adds to a read is in no type, and its dates stay the text the server sent.
- **A link** has its whole table: `junctionTable` gives each column its kind, nullability and choices, from the same facts the table is printed from.
- A family child's flat type is composed as today. A base with `api: false` gets a row file all the same, because its children's types use it.
- **A relation from a live entity to one that isn't live is left out of the graph with a warning** (built 2026-12-24),
  as one to an `api: false` entity is; before, it stopped the whole frontend, so one big entity on `sync: api` meant either
  no frontend or everything live. The warning names the entity, the relation, the target and the `sync: electric` line that
  would bring it in (for a link, the entities that keep it out), in `entity new`'s text and `--json`. The graph's accessor
  for it isn't there, so using it doesn't compile. `CrossSyncModeHopError` is gone, and with it the list of referrers in
  "write `sync: api`" messages: only a family changes together (FE-REL § 4.4). A link with one end on `sync: api` now gets
  its `junction_rows` warning with a frontend too.
- **Column names.** A feed names columns as the database does. Each live collection (an entity's and a link's) is printed with
  `createColumnMapper({ sql_name: 'prop' })` from the same facts as its row type, only the columns whose two names differ; with none
  there is no mapper. The library's `snakeCamelMapper` agrees with our naming today (both leave `_2` in `address_line_2`); printing
  the map means nothing rests on two rules staying alike.
- **Four options are gone, each an error that says what is there instead:** `locations.dbEntities`, `frontend.parsers`, `frontend.sync.columnMapper` and `columnMapperNeedsCall`.

## 3. The pinned packages (built)

The generated frontend is on `@tanstack/db` 0.6.17, `react-db` 0.1.95, `electric-db-collection` 0.3.15 and `query-db-collection` 1.2.1 (FE-0 has the row, `deps.ts` states it), because on the set before it a row could stay on a page after its reader might no longer see it. Run on 23 December 2026: a real Electric 1.7.10, the rules as our printer makes them, both sets:

| The row should leave when | 0.2.41 with db 0.5.33 | 0.3.15 with db 0.6.17 |
|---|---|---|
| it is deleted, or moves to another tenant or another user | leaves | leaves |
| **its owner is hidden or deleted** (a tenant's part) | **stays** | leaves |
| it moves to a hidden owner | leaves | leaves |
| **the owner of its owner is hidden or deleted,** or its owner moves under a hidden one | **stays** | leaves |
| **either end of a link** is hidden, deleted or moved to another tenant | **stays** | leaves |
| the kind behind a base row is hidden | **stays** | leaves |

A feed loaded on demand isn't read live in the browser (section 4). Loaded whole, the newest version, 1.0.0-rc.1.10, gives the same right answers as 0.3.15.

- **Held by** `test/integration/feeds-leave-the-page.integration.test.ts` (`just test-electric`): the client's packages are installed from the frontend's own list, so the next move of a pin or of Electric answers to it. After each change a page holds every row its rules allow and no other, and has the row again when the change is undone. On the old set seven of its eight changes leave a row behind.
- **The `overrides` entry is needed:** `@pattern-stack/frontend-patterns` asks for db `^0.5.11`. `just test-smoke-frontend` fails without it, with three copies.
- **The shared package runs on 0.6,** in the smoke's `run/` checks: the write hooks, a feed's problems, dates and link rows. Nothing generated had to change for it.
- **Every generated collection is indexed** (`autoIndex: 'eager'`, `BTreeIndex`): db 0.6 makes no index by itself. FE-0 has the numbers.
- **A row read from a collection now also carries `$synced`, `$origin`, `$key` and `$collectionId`.** The REST DTOs drop them from a write.

## 4. Asking for a feed, the session, collections (built)

**Asking,** in `sync/live.ts`. A page names a feed and sends the sign-in it sends with every REST request. The server works out who is calling and what they may read, each time. There is no token to fetch, keep or renew.

- **A feed that has stopped is emptied:** refused, `signed_out` or unreadable.
- **One 401 is not yet "signed out".** On Nest a sign-in look-up that fails is a 401 by default, so a database that was away for a moment looks the same. It is asked once more after a pause, **inside the fetch client**; the second 401 is the problem `signed_out`.
- Any other refusal is the feed's problem, with the server's code and message, and isn't asked for again in the session. A 5xx or no answer is `unavailable`: the rows stay, and it is tried again.
- **A 409 is not a problem.** It comes when the 4-hour window turns or Electric starts anew, and Electric's client starts the feed again by itself.
- An event stream (`live_sse`) is never asked for: the server refuses it.

**The session is who the rows belong to** (`session.ts`, in every generated frontend, live or not). The app says it once, around the page: `<Session of={person + workspace}>`, or `setSession(of)` outside React.

- Each change has a number of its own, the first `setSession` too. `onSession` is how a holder hears of it: every one lets go, and what it answers runs once all of them have, so nothing starts anew beside rows that are still there.
- `<Session>` shows its children only while the session is its `of`, under a key of that number, so their own state goes too. When it leaves the page, the page is nobody's, unless another `<Session>` has the same `of` or more was said since. It is seen by a passive effect: a layout effect is also undone when `<Suspense>` hides a page.
- **A collection** (`session-holders.ts`, `eachSession`): closed, the app's unanswered changes to it rolled back and dropped, emptied, set back to `loading`, opened anew. `collection.cleanup()` is never called: it leaves the rows on the page, and the queries over it fail. The library has no word for loading again, so three of its inner fields are written; the packages are pinned, and a renamed field fails the frontend smoke.
- **An `api` collection** has query options and a key of its own for each session (`ofEachSession`).
- **The query client** (`emptyWithSession`; the generated one, and each one a generated hook runs under): queries are reset and the shown ones asked anew, waiting writes are never sent, the hooks that watch a write are reset.
- **The lookups, the resolver cache and `store.lookups`** are cleared; the first two are filled anew if they ever were.
- **Every request of the REST client** ends in `SessionOver` once the session has changed, each page of a `listAll` too.
- **A feed** drops what its closed stream still writes. The URL given to the client has a random part for each opening, since it keeps cursors in `localStorage` by URL. It is no server's address: the request's own is made when it is sent.
- **The hooks and the graph say `isLoading`** until the feed has given the new session's rows (`useFeedLoading`): a query that was ready once says so for good.
- **The Back button brings nobody's rows back (built).** Two ways, both seen in Chromium. The page is loaded anew and its requests are answered from disk without asking the server, though somebody else is signed in: the REST client says `cache: 'no-store'`. Or the page comes back as it was, frozen: it says nobody as it is frozen (`pagehide` with `persisted`), and the same session again when it is back, so every row is asked for with the sign-in of now. The price: what a component inside `<Session>` kept, a half-filled form, is gone on Back where the browser would have kept it. The server says it too, for a client that isn't ours: `cache-control: no-store` on every answer that doesn't say itself who may keep it (`keepNoAnswer`, in `whoIsAsking` on Hono and in the request's boundary on Nest). It is put on as the answer goes out, whoever asked: set before the route, `express.static` would find it and leave out the app's own `maxAge`. The parity gate compares the header.
- **A REST collection holds what the page reads (built).** Its own query asks for the first page, and the library drops every row that isn't in that answer: a record opened by its id went blank when the list came after it, and a second page when the first was asked for again. Now it holds that page and the rows the other lists and records on the page were answered with, and is put right once after all that came in one moment has landed (`ofEachSession`): what no answer the page still has holds goes, what an answer of the page's has and it lacks comes back. A query the server refuses (a 403, a 404) counts for nothing until it is answered again, whatever its next requests fail with, and a record refused by its id is in no list answered before. A 401, a server that is broken or out of reach take nothing away. The first page is the collection's own: its rows stay when a list that has them too is refused or forgotten, whichever of the two was answered first. A row the app takes out itself (`utils.writeDelete`) stays out until it is answered again.
- **No session, no feed:** the problem is `no_session`, so an app that forgets it sees that. **What it read over REST stays** when somebody else signs in and the app doesn't say so, which is why it must.
- **A name found by an id is never one its feed has lost (built).** While a feed is read, the lookups and resolvers of its entity find its rows and no others. The library closes a feed five minutes after its last reader on the page is gone; from then on they find the rows it had, until REST has answered again. Without that the rows REST had brought at the start were found again, those that had left the feed too.
- **On a server nothing is kept:** one server renders many people's pages. Collections aren't opened there, and lookups and the resolver cache stay empty.
- The feed's route answers `no-store`, so no row is kept on disk after the person has left.
- **Over HTTP/1.1 at most four feeds wait at a time (built).** Each live table read is one request held open for up to 20 s, and over HTTP/1.1 a browser holds six to one address. Measured in headless Chromium 159 on a generated Hono app (nearly empty tables, one run): the accounts list with one account's graph is 3 feeds, every hook mounted is 22; with six waiting a graph of three feeds took 18.1 s, a REST list 18.1 s and a write 18.2 s, against 0.1 s, 10 ms and 13 ms over HTTP/2; with all 22, REST waited 38 to 45 s, and a second tab beside a visible first one took 18.7 s to load. So `ask()` lets at most four of an address's feeds wait (two connections stay free); a feed with no place pauses 5 s inside `ask()`, takes `live` off and sends, and tries again with its next request. The pause ends at once when the client ends the request. Only a feed that is up to date takes turns: the client says `live=true` then, and an answer whose last message isn't `up-to-date` is followed at once. The page reads that message and not the header `electric-up-to-date`, which has no value: an app that runs on Bun never gets such a header from Electric (`fetch` drops it), so no feed would ever take a turn there. `ask()` puts the header back for the library, which asks ahead for more without it. No turns are planned and there is no queue: whoever asks next takes a free place. A page's own create or update waits the same way, since no write is shown early (`localFirst: false`, and a live collection has no `writeUpsert`): up to the pause and one question after the server's answer. A delete leaves the list hook when its REST list is asked anew, and the collection when the feed says.
  - The windows share the places through `navigator.locks` (`ifAvailable`, one lock a place); a page with no locks, or one that refuses them, counts two of its own.
  - HTTP/1.1 is an `http:` server address, or `nextHopProtocol` saying `http/1`, taken from a `PerformanceObserver` (`performance`'s own list holds 250 requests and drops every later one). `https:` with no answer is taken for HTTP/2: nothing changes, and at six open feeds the console says requests may wait.
  - Measured before and after in headless Chromium against a made-up feed server (each answer 20 ms, a wait ends at 20 s), one window on `http://localhost`, the median: with 6 feeds a list took 18.9 s and a save 20.0 s, with 22 feeds 43.7 s and 40.0 s; now 23 ms each. A change in a feed that takes turns shows after 2.8 s (at most 3.7 s), a page's own save after 3.6 s (at most 4.5 s). The price is more short questions: with 22 feeds 228 requests a minute, 24 before.
  - Over HTTP/2 the requests are what they were. `run/feed-turns.ts` holds all of this.
- **The list hook keeps up with its feed (built).** `createEntityHooks().useList` is a page asked for over REST, whose ids are then looked up in the collection. So a row somebody else added was in the feed and on no open list, without an error: found by a trial in a browser with two people, while every check here passed. The hook now has the entity's lists asked for again (`invalidateQueries`) when a commit of the feed changed a row. One request at a time for each query client, half a second's pause after it, and one more then if something changed meanwhile: a hundred saves in three seconds were 53 requests of another page without the pause, each being over in milliseconds. The feed's first load is no change: after it the lists are asked again only if the page and the collection disagree (the total, or a row of the page that isn't there), so a start costs one request. A commit that brings nothing (every 20 s) asks for nothing, nor does a tab in the background, since Electric's client rests there. The price is one list request from each open page for each change; `useLiveQuery` over the collection costs none. Step 5's list is such a query, and this goes with it.
- **Offline, a page goes on asking, and asks at once when the browser is online (built).** The library's pauses between two questions grow to 32 seconds and nothing cuts them short, so a page was right again up to that long after its connection. While `navigator.onLine` is false, `ask()` itself asks again what failed: after a second, and says `unavailable` if that fails too, then every 5 seconds, and at once at the browser's `online` event. It does ask, because a server on the same machine is there without any network. A request that waits for a change is ended at the browser's `offline` event: one that hangs would keep the page from knowing. `onLine` being true proves nothing, and nothing is made of it. `run/feed-offline.ts` holds it.
- **A feed that isn't ready yet keeps its rows (built).** The gateway's 503 `feed_not_ready` (SYNC-2) comes for up to a minute after a deploy that adds a column. The library asks again, its pauses growing to 32 seconds. A page that has rows says nothing for the first minute, then `unavailable`; one that opens in that minute says it at once, since it has nothing to show. `run/feed-not-ready.ts` holds it.

**Where something of the last session can still be,** none of it in a feed or a collection:

- In the one React render that hands `<Session>` its new `of`, what is beside it renders the old rows once more, before the browser paints.
- An app's own `useQuery` or `useMutation` beside `<Session>` is emptied, and React hears of it a tick later. A query written by hand over a collection, beside it, has no rows but says ready until the new ones come.
- A write waiting for the network that goes out between a new sign-in and the change of session is sent as the new person. None does when the app says `setSession(null)`, changes the sign-in, then says who.
- An app's own `onError` of a dropped write still runs, in the next session.
- What the app keeps itself, and a query client no generated hook ran under unless it was given to `emptyWithSession`.

**A collection:**

```ts
export const taskCollection = createCollection(electricCollectionOptions<Task>(liveCollection('tasks', { parser, getKey: (row) => row.id })));
```

- **No table, filter, column list or parameter appears in browser code.** A test looks for each in the whole generated tree.
- Every live collection is still loaded whole. **An entity with `load: on_demand` gets none until step 5:** since the feed openings the server reads such a feed with Electric's `changes_only` log and answers a client that wants the whole of it with 400 `wrong_log`. The generated frontend reads it over REST, as an entity on `sync: api`, and `entity new` warns with the entity's name and the two ways on: take `load: on_demand` out, and it is live and loaded whole, or wait for step 5.
  A relation from a live entity to it is left out with the same warning as any other to an entity that isn't live (section 2). A base and its children share one sync mode, so one of them on demand puts the whole family on REST, and the warning says so. The feed itself stays on the server for a client written by hand. `entity new` also warns when a part, a link or a kind says `on_demand`: its rows stay on a page after the owner goes (section 3); the guide says it since the feed openings.
- A link's key is its feed's `primaryKey`, its identity role included.
- `frontend.sync.shapeUrl` and `useTableParam` are errors that name what replaced them.

**Which workspace (built for REST, in step 6).** A project with `identity:` has `<frontend>/workspace.ts`, with one function, `inWorkspace({ path, headers })`, printed by `identity.workspace_from`: the `X-Workspace` header, or `/w/<id>` in front of the path (the server's own name and prefix). The app's auth module, which supplies `getAuthorizationHeader`, supplies `getWorkspaceId(): string | null` too; `null` names none, and the server decides. Every request of the REST client and of a feed goes through it. Without `identity:` there is no file and the client names no workspace.

## 5. Some of a feed's rows, and the hooks of a live entity

**A proposal, not decided. Nothing of this section is built before it is.**

**What `load: on_demand` does today.** It lets a browser ask for a subset. It limits nothing: the same feed, asked from the start with no subset, gives every row of the workspace, and the live half always carries **every change of every row** the rule allows, whatever subset the page asked for (run by an app). Nobody
sees what they may not. It is a cost: a page about one project hears the whole workspace, and an import sends each new row to every open page.

**Proposed: the page sends the filter with the feed's name, and the server checks it and adds it to the rule.**

```
GET /sync/shape?feed=tasks&where[project_id]=…      (the form is step 5's to settle)
rule asked of Electric:   (the feed's own rule) AND "project_id" = $n
```

- **It is the one thing about the rows a page may say,** and a decision of its own: today nothing about table, filter or columns comes from the client (as of 23 December). It is checked again on every request, as everything else is.
- **It needs a limit per person.** Each value is a feed of its own to Electric.
- **To Electric and to the browser it is a small feed, loaded whole.** So only its rows and their changes are sent, and rows leave as they do in any whole feed: on the newer packages, every row of the table in section 3.
- A filter names columns the feed carries that a parent is found by: its foreign keys. Equal to one value, or to one of at most 50. Anything else is a 400 naming what there is. It is joined with `AND` to the rule, which stays in parentheses, so it can only narrow.
- **`load: on_demand` then means: a filter is needed.** A feed asked for without one is refused (`filter_needed`). So a big table can't be sent whole by mistake, which is what the word promises.
- The hook: `use<Entity>List({ where: { projectId } })` opens that feed, shares it with every list that asks the same, and closes it a while after the last one goes.
- **What goes:** the subset, its grammar and its parser (`runtime/sync/subset.ts`), a feed's `queryableColumns`, and the refusal of on-demand for parts and links.
- **What it doesn't do:** page or sort through a big table live. That is REST's: a list of ten thousand customers says `sync: api`, and the open one is live.

| To find out before it is decided | How |
|---|---|
| Electric keeps something for each different filter. What do 1,000 open ones cost, against one wide feed? | The size of its disk and memory, and the delay of a change, on one Postgres and one Electric |
| A page with ten feeds holds ten connections, and a browser has six for a server over HTTP/1.1 | Count them on the page that has most. HTTP/2 in front of the app, or one connection for many feeds (server-sent events), which the pinned client would have to know |

| | Alternative | To flip |
|---|---|---|
| The filter is part of the rule | Keep subsets, and refuse them for parts and links. The cost stays | The feed's route and the hook |
| Only foreign keys | Any column of the feed | One list; each new column is one more kind of feed for Electric to keep |

**Until it is decided,** every feed is loaded whole, and `on_demand` stays the warning it is.

**The hooks of a live entity** (needed either way). The factory in `@pattern-stack/frontend-patterns` lists over REST and shows those rows through the collection. So `sync/live-hooks.ts` gives a live entity hooks of its own, under the same names:

| Hook | |
|---|---|
| `use<Entity>List({ where, orderBy })` | A live query: `data`, `isLoading`, `isError`, `error` |
| `use<Entity>(id)` | The same, for one row |
| the three writes | As now: REST, confirmed |

- A live list has no page number and no total: a feed doesn't know what it isn't sending. So `store.<plural>.useData()` isn't there for a live entity, and its type says so.
- `store.resolve` and the lookups read a live entity from its collection, and never load it whole over REST.

## 6. Which targets (built)

The browser code needs the REST routes and `/sync/*`, and nothing of Nest. So the pattern-stack app with Hono says `frontend: true` in `TARGET_APPS`: the same files, byte for byte, from the same YAML, written by the `frontend` step of its own list. With `http: none` there is still none, and `project init` adds no frontend packages.

The api client's own types are imported under `Runtime*` names, so an entity called `page` compiles. Where a row type has a name the root barrel also gets from elsewhere (a type of another barrel, or `Session`, `SessionOver`, `FeedProblem`, `FeedId`, which it names itself), the row type wins; a test reads those names from an emitted tree.

## Tests

| Step | |
|---|---|
| 1 | In the frontend smoke, on the emitted code, over the real feed route and a made-up Electric: a 403, a 401, a 503 that ends, a 502, no network, a broken connection, a 200 that ends half way (no row lost), a feed that works beside them; the list hook, the single row and the graph say each; a refusal is asked for once. `usage/feed-usage.ts` holds the types |
| 2 | The smoke with an empty `consumer/` but for the auth module. Each shape's nested dates over REST; a timestamp without a zone is equal both ways, with `TZ` set to New York |
| 3 | The table of section 3, on a real Electric through the real client, in `just test-electric`. Shown to fail on the old set |
| 4 | In the frontend smoke, on the emitted code: a refusal asked for once, one 401 and then rows, two 401s, a 409, a 503 with the rows staying; **a change of person with everything mounted, inside `<Session>` and beside it,** in StrictMode; a change at each step after an answer; a server render, `<Suspense>`, two `<Session>`s. A unit test holds that every generated project has the session, that what holds rows goes through it, and that no generated file needs the browser's types |
| 4, whole | `test/integration/live-page.integration.test.ts`, in `just test-electric`: the generated page in React on the generated app, on Nest and on Hono, a real Postgres and a real Electric. A hidden note goes with its line and its link and comes back; one person in two workspaces, there and back; somebody taken out; a role that loses a right; a sign-in that fails for half a second; what one person adds, renames and deletes over the API, in another's lists; somebody else who signs in as a change arrives; somebody else who signs in where the app never says so: each feed goes over by itself, and the time is printed. Every render is kept, and none may hold a row that isn't its reader's |
| 4, the list | `run/live-list.ts` in the frontend smoke: what others add, rename and delete, in the server's order and count; a row that comes between the list and the feed's first load; how many lists are asked for at a start, by twenty changes, by none, with a filter, by a tab in the background and by a list that is switched off |
| 5 | What each page is sent, counted: its own project's rows and changes, and none of another's; a filter the feed doesn't take is a 400; no filter where one is needed is refused; two lists with one filter open one feed; how long a page waits for its own write, measured |
| 6 | The two targets' trees compared byte for byte; `inWorkspace` run for each source. In `just test-smoke-hono`, the generated tree compiles, and its `api/` clients and hooks create, list, read, update and delete against `createApp` on a Postgres in the check's process, once for each `workspace_from` |

The run-time checks of steps 1, 2 and 4, and those of 5 to come, stand beside the write hooks' in `test/smoke/fixtures-frontend/run/`, in `just test-smoke-frontend`, which CI runs. Each rule is broken once, and a test that names it fails.

## What an app has to change

1. Delete the hand-written `@repo/db/entities` modules, and import rows from `<frontend>/rows` (step 2). A REST list is typed as the summary it always was.
2. Moments from REST are `Date`s. Code that compared them as text changes. A day is its text (DATE-1).
3. Upgrade the four packages together, and keep the `overrides` entry (step 3).
4. Say who is signed in, with `<Session of={…}>` around the page or `setSession`, live entities or not; change the sign-in first, then say it. Supply `getWorkspaceId` if the app has workspaces (step 4).
5. A live entity's list takes `where` and `orderBy`, and has no page number (step 5).
6. **On Hono, a project that already says `generate.frontend: true` gets one** (step 6). If it also says `frontend.sync.mode: electric`, every entity with routes becomes a feed.

## Decisions, and what each costs to flip

| Decision | Alternative | To flip |
|---|---|---|
| Rows are types, with no schema in the browser | Generated Zod schemas | One emitter; one more package in the browser |
| A change of person empties what holds rows itself, and `<Session>` mounts its children anew | Only mount the page anew | One component; it can't reach a collection or a query outside it |
| No session, no feed | It works, and the app is told to reset | One check, not recommended |
| The gateway answers `no-store` | `private`, as now: a reload is faster, and rows stay on disk | One header |
| Until step 5 an on-demand entity is read over REST | The generator loads it whole after all: live at once, but it sends the big table its author asked not to send, and breaks a hand-written client of the same feed (`wrong_log`) | One line where the frontend picks an entity's sync mode |
| A live entity has its own hooks | Change the shared factory in its own package first | The file goes, once that package can do it |
| Writes are confirmed | Shown early, with the transaction's id | The server's answers, and handlers on the collections |

## Left

- Writes shown early. Rows kept between visits.
- A row added and hidden in one transaction shows for a moment and is taken back. The guide says so.
- Whoever is removed from a workspace is sent no change that was written after (SYNC-2, "An answer that has waited"), and loses its rows when the request that was already waiting ends. That request ends with the next change, or after some 20 seconds, so the rows stand that long, and a second more on Nest, where somebody taken out is nobody and is asked for once more. What was read over REST stays until the app says the session is over: nothing else tells the page.
