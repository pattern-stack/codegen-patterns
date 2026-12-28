<!-- managed by @pattern-stack/codegen — re-run `codegen skills install` to refresh. Edit the package source, not this vendored copy. -->

# Entity families & declarative queries

## Families (the `pattern:` field)

Every entity declares a `pattern`. The family decides which methods the
generated repository and service inherit on top of the standard CRUD set. The
base classes are vendored into `@shared/base-classes/*` at project init.

**Standard CRUD set (every family):** `findById`, `findByIds`, `list`, `count`,
`exists`, `create`, `update`, `delete` on the repository. Every write method accepts
an optional `tx?: DrizzleTx` for transactional composition. The service has the reads, and `create`,
`update` and `delete` unless the entity says `generate: { writes: false }` (none of them) or
`insert_only: true` (`create` alone).

| Family | Use it for | Adds on top of CRUD |
|---|---|---|
| `Base` | plain tables with no special access pattern | nothing — standard CRUD only |
| `Integrated` | records mirrored from an external system (have an external id + provider) | `findByExternalId`, `findManyByExternalIds`, `integrationUpsert` |
| `Activity` | time-ordered activity/interaction rows scoped to a subject | `findByDateRange`, `findByUserId`, `findBySubjectId`, `findRecentBySubjectId` (subject FK + recency column resolved from `config: { Activity: { subject: <entity> } }`) |
| `Metadata` | key/value or definition/value rows describing other entities | `findByEntityIdAndType`, `listByEntityId`, `listHistoryByEntityId`, `upsertMany` (below) |
| `Knowledge` | semantically-searchable knowledge rows | nothing yet — a stub, waiting for pgvector |

`findByDateRange(start, end)` includes both ends. Over a `date` recency column they are days as text (`'2027-03-12'`);
over a moment column they are `Date`s. Anything else throws.

Choosing a family:
- Mirrors an external system (CRM, etc.)? → `Integrated` (often paired with the
  `integration` skill).
- Append-only timeline tied to a parent record? → `Activity`.
- Describes/annotates other entities (incl. the EAV value table)? → `Metadata`.
- Vector search / RAG? → `Knowledge`.
- None of the above? → `Base`.

App-defined patterns are also supported (a project can register its own family
base); use the project's existing convention if one is present.

## Batch upsert (`Metadata`)

```ts
// In a method on the settings service: `upsertMany` is the repository's, so ask for the permission yourself.
await this.repository.upsertMany([{ key: 'theme', value: 'dark' }, { key: 'locale', value: 'en' }], ['key'], tx);
```

The second argument is the columns of one unique the entity declares: `unique: true`, or a `unique_indexes:` entry with
no `where:`, no `expression:` and no `tenant: false`. **On a `soft_delete` entity it must say `after_delete: taken`**, or it
covers the live rows alone and nothing can be upserted on it. Any other columns are refused, and the message lists the ones you
can use. Leave the tenant column out: it is added on a `tenant_scoped` entity. The person's column is not: on a
`user_tracking` entity name it, `['key', 'userId']`, unless the unique says `user: false`
(`settings.upsertMany(rows, ['key', 'userId'])`, with `userId` left out of the rows of a request).

- Each row writes its own values. On a row that is already there, a column you don't name keeps its value, an explicit
  `null` clears it, and the key, the `id`, the `created_at` of `timestamps`, the tenant and a `user_tracking` entity's `user_id` never change. A row
  names every required column, because it may be inserted.
- A batch may have any number of rows. It lands whole or not at all, and the result is in the order you gave.
- A row whose values are the ones there is left alone, `updated_at` too.
- It records **no events**, so no job triggered by `_created` or `_updated` starts.
- **The batch is written in an order of its own**, not yours: a row after every row of the batch it names by a foreign key
  onto its own table (a folder and its parent are one batch), then by the columns it names and its key.
- So **a unique value can't move from one row to another inside one batch** (a "main" flag, a rank): it may be a 23505.
  Make two calls in one transaction, the row that gives the value up first.
- **Two batches at once don't deadlock over their order** when each row they share names the same columns in both. Name a row
  with other columns in one of them and they can, also in the same order; so can two batches that hold different parts of one
  tree. A batch with no transaction of yours is then run once more; in yours it is an error. Feeds that run at once should
  name the same columns in every row.
- On a `user_tracking` entity each new row is the caller's, as with `create`: leave `userId` out. A row that is there keeps its user,
  whomever yours names: a job may write anyone's row, a request only what its user may. A part goes under the owner its row
  names, also when it is there already. That must be one the caller can read; any other is the 422 an id that names no row gets.
- One key twice is `RepeatedKeyError`, which names the entity and the key's columns. A row that exists but isn't yours to change (another user's, or a part of one) is
  `OutOfScopeWriteError`; one of another kind on a family base is `KindMismatchError`. In your own transaction you can
  catch any of them, and an error of Postgres's, and go on: the batch has a savepoint, one row or many.
- **Run the batches of one transaction one after another**, never in a `Promise.all` or `Promise.allSettled`: one that is refused
  could undo rows another reported as saved. The same goes for a family child's `create`, `update` and `upsertByNaturalKey`.
- A row with an empty value in its key is `EmptyKeyError`: two empty values never collide, so every run would insert it again. Upsert
  on columns every row fills, or declare the unique under `unique_indexes:` with `nulls_not_distinct: true` when being empty is
  a value. A unique over a `match:` column that can be empty is not one you can name, for the same reason.
- On a family base, a kind that has a child table is refused: use the child's `upsertByNaturalKey`, which writes both rows.

### A whole file: one call, or a loop

| | publishes | 2,000 rows unchanged / changed |
|---|---|---|
| one `upsertMany` (`Metadata`) | nothing | 34 ms / 35 ms |
| `upsertByNaturalKey` per row, no transaction of yours | each row's events, as it goes | 1.6 s / 1.0–1.1 s |
| `upsertByNaturalKey` per row, in one `tx` | each row's events, all at the commit | not measured |

Measured on one laptop with `fsync` off and no events, so read them against each other. 20,000 new rows in one `upsertMany`
took 0.27 s. **A loop without a transaction of its own is the slow way.** For events, or an entity with no `upsertMany`,
loop inside one transaction, sorted by the key (`events` skill, "An upsert, and an import").

For one row on a business key, any family: `natural_key: true` and `upsertByNaturalKey` (`yaml-reference.md`). It has no
savepoint, except a family child's: an error of Postgres's ends your transaction, as `create`'s does. To add rows with no
key to conflict on, call `create` for each in a transaction.

## Reading: one options shape on every read (READ-1)

Every generated read — `findById`, `findByIds`, `list`, and each plain `queries:` /
`belongs_to` finder — takes the same options, and the result type is inferred
exactly at the call site:

```ts
// a root column mask and a typed include tree, each hop with its own mask
const page = await contacts.findByIds(ids, {
  columns: { id: true, firstName: true },
  with: { account: { columns: { name: true } } },
});
// page: Array<{ id: string; firstName: string; account: { name: string } | null }>
// (`| null` when the account hop can drop the row — a nullable FK, or a scoped target)

await accounts.list({
  where: (t) => eq(t.status, 'active'),     // a ROW FILTER — a function of the table
  sort: [{ column: 'name', direction: 'asc' }],
  limit: 50,
  columns: { id: true, name: true },
});
```

- **`where` is a function of the table, never a pre-built `SQL`.** Reads run on the
  relational query builder, which aliases the table (`"accounts" as "d0"`); a
  predicate built from the imported table names a table that is not in scope and
  Postgres rejects it. `count(where)` takes the same function, so a page and its
  total describe one set. There is no `orderBy`: use `sort`.
- **`findByIds`**: `[]` issues no query; duplicates are read once (a uuid in any
  spelling — uppercase, braced — matches its row); rows come back in the **input
  order**; a missing, soft-deleted or out-of-scope id is simply absent.
  One `in (…)` — chunk yourself past ~65k ids.
- **`columns`** is an inclusion (`{ a: true }`) or exclusion (`{ a: false }`) mask;
  an empty mask is a compile error (and a runtime throw — a key set to `undefined`
  names nothing). Omit it for the whole row. (An empty mask on an
  INCLUDE — `with: { x: { columns: {} } }` — is only caught at runtime.)
- **Root and every hop are scoped** (tenant, soft-delete, user) on every method;
  `findByIds([])` still runs the scope's boundary check (under `strict`, a missing
  context throws).
- A `belongs_to` finder takes `limit` and has no `cursor`. It is ordered by `id`, or by the `order:` of a plain `queries:`
  entry on the same key, then `id`.
- Hoist a mask or include into a `const` **without** a type annotation (or with
  `as const`) — annotating it with `<Entity>Columns` / `<Entity>Include` widens it.
- **Naming a result type:** `<Entity>Result<TWith, TColumns>` — the include first, the
  mask second, both optional. `AccountResult` is the row, `AccountResult<{ contacts: true }>`
  the row with its contacts, `AccountResult<AccountNoInclude, { id: true }>` is `{ id }`.
- **Don't override `findById` / `findByIds` / `list` in an app pattern base class or a
  capability mixin.** The generated repository (and service) defines those itself, so
  such an override could never run — construction throws, naming the method and your
  class. To narrow which rows every read sees, override `scopeAndOn`; to wrap a read,
  give the wrapper its own name, or override it on a subclass of the generated class.
- **An entity or a junction that syncs can't override `scopeAndOn`, `baseQuery` or `behaviors`:** its live feed can't see the override and
  would stream rows the repository hides, so its repository throws at start-up. Say the rule in the entity's YAML
  (`tenant_scoped`, `soft_delete`, `part_of`), or write `sync: api` on it (for a junction, on the entities it joins).
- **On a service base, the same goes for `get`, `page`, `search` (when the entity declares
  one) and `count`.** `page` counts through the repository, so a service's own `count`
  would not change a page's `total`: override `count` on the repository base, where the
  generated one calls `super`.

**Reading outside a repository.** The client `project init` builds is scoped:
`scopedClient(drizzle({ client, relations }), SCOPES)`. Every `db.query.<table>` read you write by hand
carries its table's scope (tenant, user, soft delete, a part's owner, both ends of a link) at the root,
and every hop has its own, in a transaction too. So write the read, and nothing about the tenant:

```ts
await db.query.orders.findMany({ where: { status: 'open' }, with: { lines: true } });
```

It decides as a repository does: with no requester, a tenant-scoped table's read throws.
A job on the null (system) tenant sees only the null-tenant rows; one that means every tenant says
`withAllTenants(fn)`. An event subscriber has no requester, and a subscriber that throws is not
retried: start a job from the event, or wrap the read in `withRequester`.

**The client covers `db.query` and nothing else.** `db.select()`, `db.$count()`, `db.execute()`, a raw
subquery inside `extras`, and writes go out as you wrote them. AND the table's scope in yourself:

```ts
import { inScope } from '@generated/relations';

await db
  .select({ status: orders.status, lines: count(orderLines.id) })
  .from(orders)
  .leftJoin(orderLines, and(eq(orderLines.orderId, orders.id), inScope.order_lines(orderLines, 'OrderReport')))
  .where(and(inScope.orders(orders, 'OrderReport'), gt(orders.createdAt, since)))
  .groupBy(orders.status);
```

- The root's scope goes in `where`, a joined table's in its `on`. In a self-join pass the alias:
  `inScope.orders(parent, …)`. The second argument names the reader in an error. Another table throws.
- In a hand-written write it says which rows can be reached, no more. Inside `withAllTenants` there is
  no tenant filter, so a delete by id reaches any tenant's row (a repository refuses it). It leaves out
  soft-deleted rows, so a restore written with it updates nothing. Prefer the repository.

**The way out** is `unscopedClient(db, 'why this code reads outside the scope')`: Drizzle's own client,
whose root reads see every tenant and the soft-deleted rows. Import it from
`@pattern-stack/codegen/runtime/base-classes/scoped-client`, or `@shared/base-classes/scoped-client` in a
vendored project. Boot code, seeds and migrations need it, and so does a screen that lists deleted
rows. Its hops stay scoped, so a `with` into a tenant-scoped table still needs a requester. A
transaction opened on it is unscoped for everything it is passed to. To read across tenants inside a request, `withAllTenants(fn)` is the better tool: it drops only the tenant filter.

What the scoped client refuses, each with a message that says what to write:

- **a table with no entry in `SCOPES`**: one you added to `relations` yourself. Give it an entry:
  `scopedClient(…, { ...SCOPES, auditNotes: tableScope(auditNotes, UNSCOPED) })`.
- **`prepare()`**: it would keep the tenant it was prepared under. Await the query instead. `getSQL()`
  and `$with(…).as(db.query…)` fix the tenant in the same way when they are called.

Over a `pg` pool, `scopedClient` also keeps a connection the server cuts from ending the process.

With read replicas, wrap the set and never its members:
`scopedClient(withReplicas(primary, replicas), SCOPES)`. Every read goes to the primary, a repository's too; a read of your own that may be
a little behind says `db.$replica.query.…`.

**Upgrading a vendored project (`runtime: vendored`)**: run `codegen project update` before
regenerating, so `@shared/base-classes` has the helpers the regenerated repositories call. The
`DRIZZLE` client must be built with the generated `relations`, and wrapped:
`scopedClient(drizzle({ client, relations }), SCOPES)`. A repository constructed over a client without
the relations throws, and `entity new` and `junction new` stop while your database file has no
`scopedClient(…)` call.

`activeParentFilter(parentTable, 'fkKey')` returns a row filter too — pass it as `where`.

**`withRequester` and lazy queries.** A Drizzle query builds its statement — and
reads the requester context — when it is awaited. `withRequester(ctx, () => …)`
awaits the callback's value inside the context, so returning an un-awaited
`db.query…` from the callback is safe.

## Declarative queries (the `queries:` block)

A `queries:` entry generates a typed repository method, the interface
signature, an injectable query use case, and its module registration — no
hand-written finder.

```yaml
queries:
  - by: [user_id]                 # → findByUserId()
  - by: [email]                   # → findByEmail()  (unique)
    unique: true
  - by: [account_id]              # → findByAccountId(), ordered
    order: created_at desc
  - by: [user_id, account_id]     # → findByUserIdAndAccountId()
```

Shapes:
- **`by: [col, …]`** — equality finder on one or more columns. Method name is
  derived (`findByUserIdAndAccountId`). Multi-column finders AND the conditions.
- **`unique: true`** — returns a single row (or null) instead of an array, and throws `SeveralRowsError` when two
  rows fit: a job or a reader across tenants or people can meet one of each. A token looked up this way on a
  `user_tracking` entity needs `user: false` on its unique (`yaml-reference.md`, Uniqueness). A
  finder hint only: it emits no DDL. Declare the constraint with field
  `unique: true` or `unique_indexes:`.
- **`order: <col> <dir>`** — the order a plain, `select:` or `via:` finder returns its rows in (e.g. `created_at
  desc`). It is one column, then `asc`, `desc` or nothing, which is ascending; anything else is refused. So is an
  `order:` on a `unique:` finder, which gives one row.

A `belongs_to` on `account_id` prints `findByAccountId` itself, with a `limit`. A plain `by: [account_id]` query is that
same finder, so its `order:` is the finder's, with `id` settling ties. Two queries that take one name, such as a plain
and a `unique:` one on the same columns, are refused: keep one.

### Filtered search

```yaml
queries:
  - name: search                  # → SearchContacts use case + GET /contacts/search
    filters: [user_id, account_id, email]   # optional equality filters
    search: name                  # the one text column free-text looks in (ilike)
```

A `name: search` query generates the service's `search(input, { read? })` method, a search
use case that calls it, and a `GET /<plural>/search` route. Search is the list endpoint with filters: the route takes the list's
query (`page`, `pageSize`, `cursor`, `sort_by`, `sort_order`) plus one optional
param per filter (and `search`), and returns the same `Page<T>` envelope as
`GET /<plural>` (`{ items, page, pageCount, total, pageSize, nextCursor }`). The
service's `search` ANDs the filters into a `where` and pages through its `page`
(the list's read), so paging defaults, the page-size clamp and sort are the
list's. A filter that is sent is applied, `0`, `false` and empty text included; one that
can't be read as its field's type is a 400. There is no
`paginate:` or `order:` key on a search — either is a validation error.

**A search names only columns an answer holds.** Whoever can search by a value finds it out, so `entity validate` and `entity new`
refuse a `filters:` or `search:` column that never leaves the server: `provider`, a tenant column codegen added, a `match:` copy
("What never leaves the server" in `yaml-reference.md`). Search a column that is shown, or write a route of your own over the
service, which says who may ask. If only your own code calls `service.search`, say `generate: { commands: false }`: the entity then
has no route, tRPC procedure, MCP tool or command, on either wiring (add `api: false` only if its live feed should end too). A `by:`
finder has no route and no command, so it may name any column. A name the table doesn't have is refused as well, with the nearest one.

**Each key takes the columns it can use.** `search:` takes a `string` column, not an id, an enum, a number or a time. `filters:` takes any
column but `json` and a list, your own or one codegen adds: `id` takes an id, `created_at` a date or a moment, and anything else
is a 400. An entity has one search; a second `name: search` is refused.

### A range on a filter

A filter whose type has an order takes a value, as above, or a range of it. With `queries: - name: search` and `filters: [amount, bought_on, created_at]`
(`amount` a `decimal`, `bought_on` a `date`):

| | REST | tRPC, MCP (`find_records`' `filters`), a command, in code |
|---|---|---|
| Over 100 | `amount.over=100` | `{ amount: { over: '100' } }` |
| 100 to 200 | `amount.from=100&amount.to=200` | `{ amount: { from: '100', to: '200' } }` |
| In March | `boughtOn.from=2027-03-01&boughtOn.to=2027-03-31` | `{ boughtOn: { from: '2027-03-01', to: '2027-03-31' } }` |

```ts
const page = await purchases.search({ amount: { over: '100' }, boughtOn: { from: '2027-03-01', to: '2027-03-31' }, page: 1, pageSize: 20 });
```

- **The four words:** `from` and `to` include the value, `over` and `under` leave it out. Give one end or two, at most one of `from` / `over` and one of
  `to` / `under`. All filters must hold. A record with no value is in no range, and a range that can hold nothing (`from=200&to=100`) finds nothing.
- **Which types take one:** `integer`, `decimal`, `date` and `datetime` (your own columns, and `created_at`). `string`, `uuid`, `enum` and `boolean`
  take a value only.
- **What an end takes** is what the value takes. A `date` takes a day, `2027-03-12`. A `datetime` takes a moment with its offset: a day alone is
  refused, so "in March" is `createdAt.from=2027-03-01T00:00:00-05:00&createdAt.under=2027-04-01T00:00:00-04:00`. With `timezone: false` it takes a
  time with no zone, `2027-03-12T09:30:00`. A moment's year in UTC is 100 to 9999.
- **A moment in a column is its whole millisecond,** as an answer shows it: `to` the moment a row showed keeps that row, and `over` it leaves it out.
- **A decimal** is what a body sends for one (`yaml-reference.md`): a text of at most 100 digits, or a number. A JSON number that may have been rounded on the way is refused: send it as text.
- **A 400 by name:** another word, an empty range, `from` with `over`, a value and a range on one filter, an end the type can't read, `amount[over]=1`. A filter named
  `__proto__` is one too, except under Nest, where Express drops the name.
- **Custom fields take the same words,** as `fields.budget.over=100` (`custom-fields.md`).

### An index for a filter

A range on a column with no index reads the workspace's records one by one. When people filter a column down to a few of many records, index it (the
generator puts the tenant column in front, so don't list it):

```yaml
indexes:
  - fields: [amount]
  - fields: [bought_on]
```

Measured, a `search` with a page of 20 and its count: at 100,000 records of one workspace, finding 21 by amount took 32 ms without the index and 2 ms with
it, and finding half of them 18 and 10 ms. At 5,000 records finding 20 took 8 and 2 ms. So it pays from some thousands of records and matters from some
tens of thousands. Index only the columns people search by to a few records: every index is paid for on each write, and a list with no filter gains nothing.

**The list itself takes no filter.** `GET /contacts?email=…` is a 400 that names the key and what the route takes: a list that
ignored it would answer with every row. A search refuses a key it doesn't declare the same way. So does every other read, and
the same command over tRPC or MCP. A `sort_by` that names no column is a 400 too (`unknown_sort_column`); an empty one is
none. In a controller of your own, `listQuerySchema({ …your keys })` (`@shared/http/page`) gives a list's query, and
`requestSchema({ … })` (`@shared/http/request`) any other.

## Non-obvious rules

- **Finder names are generated** from the column list — don't also hand-write a
  finder of the same name; compose on top instead.
- **Unique finders return a single nullable result**; non-unique return arrays.
- **`order:` is the default sort** of a `by:` finder, not a parameter — add a
  `queries:` search entry if you need caller-controlled ordering (`sort_by` /
  `sort_order`, as on the list).
- **Family methods assume their columns exist.** `Integrated` expects the
  external-id + provider shape (its implied `external_id_tracking` behavior
  emits it). It adds **no** user-ownership finder — a global integrated table
  (reference data) has no `user_id`. If yours is user-owned, add
  `behaviors: [user_tracking]` and a `queries: [{ by: [user_id] }]` finder; `Activity`'s subject finders expect the subject FK
  named by its `config:` (`subject: person` → `person_id`, or an explicit
  `subjectColumn`) plus a recency column (`occurred_at` by default, or
  `config.occurredAt`). If your table doesn't fit, pick `Base` and add explicit
  `queries:`.
