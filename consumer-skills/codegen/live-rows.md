<!-- managed by @pattern-stack/codegen — re-run `codegen skills install` to refresh. Edit the package source, not this vendored copy. -->

# Live rows: feeds through Electric

A screen either asks for rows over HTTP, or follows them as they change. A followed entity is a **feed**. Read
`SKILL.md` first. Postgres only (not SQLite). Full guides:
[sync.md](https://github.com/pattern-stack/codegen-patterns/blob/main/docs/consumer/sync.md) (what syncs, the database, running Electric) and
[sync-gateway.md](https://github.com/pattern-stack/codegen-patterns/blob/main/docs/consumer/sync-gateway.md) (the route, refusals, production).

## 1. Turn it on

- Write `sync: electric` under `entity:` on each entity. The same on Nest and on Hono.
- In a project with the generated browser code (`browser.md`), `frontend: { sync: { mode: electric } }` does it for every
  entity with routes, and the generated hooks then read the feeds (section 4).

```yaml
entity:
  name: task
  plural: tasks
  context: work
  sync: electric
```

`entity.sync` is the one key: `api`, `electric`, or `{ mode: electric, load: on_demand }`. An entity without it takes
`frontend.sync.mode` in a project that emits a frontend, else it is `api`. `expose: [electric]` and
`integration.electric` are gone, and each is an error naming `sync:`.

**Live feeds are off until somebody asks.** `frontend.sync.mode` is `api` unless the config says `electric`; then every entity
with routes and no `sync:` of its own is a feed. A junction is one when both the entities it joins are. `entity new` names each
feed. `codegen project sync` lists them, with the permission that opens each.

## 2. Postgres and Electric

In this order: set `wal_level = logical` on Postgres (it takes a restart), run your migrations, apply `electric.sql`, set
the login's password once by hand, then run Electric.

```bash
psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f src/generated/sync/electric.sql
psql "$DATABASE_URL" -c "ALTER ROLE electric_user LOGIN PASSWORD '<password>'"

docker run --rm -p 3000:3000 \
  -e DATABASE_URL="postgresql://electric_user:<password>@<host>:5432/<database>" \
  -e ELECTRIC_MANUAL_TABLE_PUBLISHING=true \
  -e ELECTRIC_SECRET="<a long random value>" \
  -e ELECTRIC_MAX_SHAPES=<far above one day's feeds> \
  electricsql/electric:1.7.10

codegen project sync --check --database-url "$DATABASE_URL"
```

Electric's port is 3000 there, which is also the app's default. Give one of them another (`PORT`, or `-p 3010:3000`).

- **Apply `<generated>/sync/electric.sql` after every migration.** `entity new` writes it whenever an entity syncs. It
  sets the replica identity, the grant and the publication for every table a feed reads, which includes tables with no
  feed of their own (the owner of a part, the base of a kind). Skip it for a new table and that feed never moves, with
  no error anywhere. It can be run again safely. Never edit it; don't copy its lines into a migration.
- **A deploy that adds a column:** migrate, apply the file, then start the new code. For up to a minute Electric doesn't know the column (`feed_not_ready`): open pages keep their rows, nothing new reaches them, and then they go on by themselves.
- **It also takes back this project's own tables that no feed reads any more:** they leave Electric's publication, and Electric's login loses the
  `SELECT` it was given on them. So apply it again when an entity stops being a feed: screens of the version before lose that feed within about
  a minute. **After a rollback, wait until the feed answers with an error (`feed_busy`) before you apply that version's file:** given back sooner, it misses what was
  written in between, and only starting Electric with an empty disk puts every feed right. When another app in the same database streams one of these tables, this closes its feed: write
  `sync: electric` on the entity in both, or keep it out of this YAML. Any other table, and
  that of an entity whose YAML was deleted, is left: the check names it, and the owner decides. When the last feed goes the file is removed: run the check
  once more, and the statements it prints.
- **Put `codegen project sync --check --database-url` in the deploy**, after it. It names each thing missing.
  With no `--database-url` it says `database not checked`: that is not a pass.
- Run Electric with `ELECTRIC_MANUAL_TABLE_PUBLISHING=true`, as `electric_user`. The file makes that role with no login:
  a person sets its password, once, and `--check` fails until then.
- **That login stays on the server, and only Electric gets it.** It may replicate, so whoever holds it can follow the
  changes of every table in the database, not only the ones it was granted. Never put it in the app, a script or a
  browser. `--check` fails on a table it may read, or that is published, and no feed reads, and says how to end it.

## 3. The app serves the feeds

**The app serves the feeds** (`http: nest` and `http: hono`). `entity new` writes `<generated>/sync/feeds.ts` and the route:
`GET /sync/shape?feed=<name>`, for whoever holds the permission the entity's service asks for, beside the entities' routes. Never
point a browser at Electric, and never write a route that proxies it.

- Set `ELECTRIC_URL` (no user or password in it) and `ELECTRIC_SECRET`;
  `codegen project settings --check` names what is missing. The app doesn't start without them. `ELECTRIC_INSECURE=true` in place of the
  secret is for an Electric on a machine nobody else reaches: it answers any web page open in a browser there. Never set it for a user
  who didn't ask. `HTTP_ORIGINS` names the pages on another origin that may read the feeds; on Hono,
  that may send the app anything.
- On Nest, `SyncModule` is in `GENERATED_MODULES`, and the app's guards are on the route as on any other: leave them there. On Hono the app needs identity, or its own requester port.
- A client sends each feed request what it sends to every other route: the sign-in, and the workspace. It leaves `liveSse` off: event streams are refused.
- Each person has a feed of their own, so what was deleted before they opened it isn't in it. They can read back four hours of their own. **Give each person a `userId` of their own.**
- Run Electric with `ELECTRIC_MAX_SHAPES` far above people × feeds × 7, and start it with an empty disk now and then: it tidies up nothing by itself.
- The guide is [sync-gateway.md](https://github.com/pattern-stack/codegen-patterns/blob/main/docs/consumer/sync-gateway.md).

## 4. The browser

**Writes never go through a feed.** Send them over REST (or tRPC on Hono); the row shows when the feed delivers it.

**With the generated browser code (`browser.md`) there is nothing to write:** a live entity's collection, hooks and graph ask for its feed by name, once the page says whose it is
(`<Session of={…}>`, "Whose page it is" there). Until then the problem is `no_session` and the lists are empty.

- A refused feed is emptied and says why. One that can't be reached, or hasn't begun to answer after 20 seconds, says `unavailable`, keeps its rows and is asked for again until it comes back.
- **`use<Entity>List` shows what others add, change and delete.** It is a page that the server sorted and counted, so it is asked for again over REST when the feed's rows change: at once for the first change, then at most twice a second from each open page, however
  many changes come, and none from a tab in the background. For a table that changes all day on many open pages, or to show every row, write a query of your own over the feed. It asks the server for nothing more:

  ```tsx
  const { data: tasks } = useLiveQuery((q) => q.from({ task: taskCollection }).orderBy(({ task }) => task.title)); // from '@tanstack/react-db'
  const problem = useFeedProblem('tasks');
  ```
- **A live row carries a person's id, not their name.** No feed sends the people (`user` is `api: false`), so `entity new` says that a relation to `user` is skipped: that is as it should be. The REST answers nest the
  name (`assignee: { id, displayName }`); beside live rows, take the names from `GET /memberships` once and look them up by id.
- An entity with `load: on_demand`, and its whole family, is read over REST there for now: a table too big to load whole.
- **Serve the page over HTTP/2 when it reads five or more live tables.** Over HTTP/1.1 only four of its feeds wait for a change; each of the others is asked every 5 seconds, so a change there, your own save too, shows up to
  about 5 seconds later. The console says once which these are. On a plain `http:` address that isn't `localhost` it is two for each window.

**A page with no generated code opens the feed itself,** on Nest and on Hono, with Electric's client (`bun add @electric-sql/client@^1.5.15`).

```ts
import { Shape, ShapeStream } from '@electric-sql/client';

/** A row as the feed sends it: the columns' SQL names, and dates as strings. Not the API's `TaskOutputDto`. */
type TaskRow = {
  id: string;
  title: string;
  done: boolean;
  created_at: string;
  updated_at: string;
};

/** `inPath` is true with `identity.workspace_from: path`, false with `header` (the default). */
export function followTasks(api: string, workspaceId: string, inPath: boolean, show: (rows: TaskRow[]) => void) {
  const stop = new AbortController();
  const stream = new ShapeStream<TaskRow>({
    url: inPath ? `${api}/w/${workspaceId}/sync/shape` : `${api}/sync/shape`,
    params: { feed: 'tasks' },
    headers: inPath ? {} : { 'X-Workspace': workspaceId },
    // Sends the sign-in cookie to an API on another origin too.
    fetchClient: ((input, init) => fetch(input, { ...init, credentials: 'include' })) as typeof fetch,
    signal: stop.signal,
    onError: () => show([]), // refused: the client keeps the rows it has, so empty the page yourself
  });
  new Shape<TaskRow>(stream).subscribe(({ rows }) => show(rows));
  return () => stop.abort();
}
```

- **Rows arrive under their SQL names** (`created_at`, `project_id`). No generated type has that shape, and the output
  schema is camelCase, so it does not parse a feed row. Declare the row type in the page and map the names.
- Send what your page sends to every other route. A sign-in that is a header goes in `headers` too (`x-dev-key`, the
  development one of `on-hono.md`). An app with no workspaces passes `inPath: false`, and the header does nothing.
- **After a refusal, empty what the page shows.** The client keeps the rows it has.
- A page on another origin needs `HTTP_ORIGINS` and CORS with the feed's headers exposed: `on-hono.md`, Where it listens.

## 5. What not to stream

- **A feed doesn't run the app's services, use cases or controllers. Everybody in the workspace who holds the entity's `read` can read all of
  it:** a part's is its owner's, a link's either end's, and anybody else gets a 403 `not_granted`. A grant for only some rows opens none.
  If the app's own code narrows who may see an entity further, write `sync: api` on it; its links stay out with it. Look for such a check before you write
  `sync: electric`, or `mode: electric`, which makes every entity with routes and no `sync:` of its own a feed.
- An entity with `user_tracking`, or one that follows such a row, cannot be a feed: `entity new` stops and lists every
  entity to write `sync: api` on. Change all of them: a base and its kinds sync the same way.
  `api: false` with `sync: electric` contradicts itself and stops it too.
- **A relation from a live entity to one that isn't is left out of the client graph**, with a warning naming the
  `sync: electric` line that brings it in.
- **An `api: false` entity is not in the frontend**, and an edge to it is dropped with a warning.
- **A junction is a feed exactly when both the entities it joins are**, with no key to write and whatever the project's mode:
  the links whose two ends are both in sight, for whoever may read either end. To stream links, write `sync: electric` on both entities; to keep them
  out, `sync: api` on one. `entity new` names a link that only one end keeps out.
  A junction's feed sends its whole table, the fields you declared on it included.
- Which rows a feed gives is the entity's own read scope. Don't filter a feed anywhere else: change the entity's YAML.
- Somebody taken out of a workspace is refused as soon as the app's sign-in says so: at once when it looks the membership up on each request, not when it reads the
  workspace out of a signed session. Look it up. A request that waits is asked about again before a change is sent; the rows a page already had stand for up to 20 seconds more.
- `load: on_demand` lets the browser ask for a subset: quoted columns compared with `$n` parameters, and a plain list to
  sort by. A function or two columns compared is a 400.
- **Don't write `load: on_demand` on a part, a kind of a base, or a base whose kind has an owner:** in the client's on-demand mode a row stays on the page after the row it follows is hidden. A junction's feed is always loaded whole.
