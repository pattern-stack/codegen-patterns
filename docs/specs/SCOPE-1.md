# SCOPE-1: a read written by hand is scoped by construction

**Status:** built. **Issue:** #844 (the follow-up READ-1 §5.3 deferred). **Project:** #578.
**Stands on:** READ-1 §5 (`SCOPES`), REL-2 §1.4 (scope on the relation), TEN-1 / ADR-042 (tenant scoping), PART-2 (a part follows its owner),
LINK-1 (a link follows both its ends).
**Charter:** I3, scope at the root and every hop, a missing context throws; I1, one derivation.

- **Root:** the table named after `db.query.`.
- **Hop:** a table reached from it, through `with` or a relation named in `where`.
- **Strict / lenient:** with no requester, a strict table's read throws; a lenient table's read has no filter.

## The problem

`db.query.orders.findMany(…)` written by hand is scoped at every hop, because the predicate sits on the relation. Its
root is scoped by nobody, unless the author remembers to AND `rootScope.orders('…')` into `where`. Forget that one line and the
read returns every tenant's rows, the soft-deleted ones too. Nothing catches it: it compiles, runs, and looks right in
a database with one tenant.

## The design

**The client an app injects is the scoped one.** Both scaffolds build it, and nothing else about using it changes:

```ts
return scopedClient(drizzle({ client: pool, relations }), SCOPES);
```

- **Every root read ANDs its table's scope.** `query.<table>.findFirst` and `findMany` add `SCOPES.<table>`, the scope
  the repositories and the hops already use, through the same function (`hopScope`). Always: the client trusts no filter.
- **A transaction it hands out is scoped too**, and so is one opened inside that. So are `$primary` and `$replicas` of a
  replica set, and the `$replica` it picks (rc.5). Wrap the set, not its members: `scopedClient(withReplicas(primary, replicas), SCOPES)`.
- **The types are Drizzle's own.** `scopedClient` returns the type it was given, so `with`, `columns`, `where` and the
  result infer as they do today.
- **The scope is worked out when the statement is built**, as in a repository. `withTenantScope`, `withAllTenants`,
  `withUserScope` and a missing context under strict behave the same in both.
- **A generated repository's SQL holds the scope once**, and no repository template changes.

It uses only Drizzle's public surface: `query.<table>.find*(config)`, `transaction(run, config)`, `where`'s `RAW`
and `AND` keys, and `$client`.

**It also keeps a cut connection from ending the process.** `scopedClient` is the one call an app's database file makes, so
it is where the pool under the client (`$client`; in a replica set, the primary's and each replica's) gets its `error`
listeners: one on the pool, for an idle connection, and one on each connection from its first `acquire`, for one a
transaction or `pool.connect()` holds. An app is covered once its client is wrapped. A cut is logged at most once
(`runtime/base-classes/pool-errors.ts`): a cut while a single query is running rejects the query, and logs nothing when
the server announces the cut (the pool then closes the connection itself) or one line when the connection just drops
(a killed host, a proxy, a reset). Nothing reconnects or retries. A client over anything that is not a `pg` pool is left
alone.

```ts
// before: a leak if the second half is forgotten
await db.query.orders.findMany({ where: { AND: [{ status: 'open' }, rootScope.orders('OpenOrders')] } });
// after
await db.query.orders.findMany({ where: { status: 'open' } });
```

```sql
select … from "orders" as "d0"
where (("d0"."status" = $1) and (("d0"."deleted_at" is null) and ("d0"."tenant_id" = $2)))
```

(Drizzle prints a few more brackets.) An unscoped table's config is passed through untouched, with no `… and true`.

### What was measured (drizzle-orm 1.0.0-rc.4 on real Postgres 16; the SQL tests pass on rc.5 too, now the only version the peer range allows)

| Question | Result |
|---|---|
| How does the root `where` combine? | `{ AND: [callerWhere, { RAW: scope }] }` renders `(caller) and (scope)`. A caller's `{ OR: [{…}, { tenantId: other }] }`, or a `RAW` with a bare `or`, stays inside its own brackets, so it can't widen the scope. `{}` renders the scope alone. |
| When is `RAW` called? | When the statement is built: `toSQL()` or the `await`. A read built under tenant A and awaited under B filters on B. `withRequester` awaits inside the context, so this only shows if the query escapes it. |
| What is `tx.query`? | A new object Drizzle builds for every transaction and every savepoint from the raw relations. So wrapping `db.query` alone leaves `tx.query` returning tenant B's rows to A; `transaction` must be wrapped at every level. |
| Is the wrapped client still a Drizzle client? | Yes: `Object.create(raw)` with its own `query` and `transaction`. `instanceof NodePgDatabase`, Drizzle's `is()`, `$client`, `select`, `execute` and the isolation level all work through it. |
| How does it type? | The client's type, and the row type of a read with `columns` and `with`, are *equal* to the raw one's. Another table's scope, or a scope for a table the client doesn't have, is a compile error. |
| `prepare('x')` built under tenant A, executed under B | It sends A's id: a stale scope. |
| What changed in rc.5? | `withReplicas`. The set reads from its primary, and a replica is picked through a new `$replica`, which was a raw client until the build found it. |

### Once, not twice

A repository scopes its own reads, so on this client the scope would be in the SQL twice. **S AND f(S) returns the same rows
as S AND f(true)**, so the repository's copy may be treated as true wherever the caller put it. It has to be the same S: for the same
row, and for the same requester.

- The client builds `{ AND: [caller's where, { RAW: its scope }] }`. While the caller's `RAW` runs, and only then, it notes
  on that statement's own table handle which scope it is about to add, and for which requester. It is cleared in a `finally`.
- `BaseRepository.scopeAndOn`, the one place a repository adds a guard, asks `repositoryScope` for its own conditions. That works
  all of them out first, so a missing requester still throws there and names the repository. Then it leaves out each one the
  note already holds.
- **One condition at a time, exact match only**: the same axis, column and enforcement; for a base's, an owner's or a link's
  ends, the same object, which both read from the manifest's `<TABLE>_SCOPE`. Anything that differs stays in.
- **A filter that runs as another requester keeps everything**: a `withTenantScope` opened inside it, a callback bound elsewhere.
  Measured before this was added, inside `withAllTenants` with a filter bound to B: B's rows on the raw client, everyone's here.
- **"Treated as true", not dropped.** Drizzle's `or(x, undefined)` is `x`. So a scope whose conditions were all left out is
  `true`, never `undefined`.
- Nothing else reads the note: a hop, the client's own scope and `inScope` always render in full, and the client's scope is on
  the statement whatever the note says.

**Why not simply twice, or trust a marked filter.** On 100,000 parts two owners deep and 200,000 three deep, medians, the
arms interleaved, on a loaded machine:

| Read | Once | A: twice | C: as above |
|---|---|---|---|
| By id, 3 deep, round trip | 1.59 ms | 1.94 ms | 1.64 ms |
| Page of 50, 3 deep, round trip | 1.63 ms | 2.04 ms | 1.66 ms |
| Page of 50, 3 deep, blocks read | 795 | 1,295 | 795 |
| Whole tenant (80,000 rows), 3 deep, round trip | 62.8 ms | 93.3 ms | 58.5 ms |
| Whole tenant, 3 deep, execution only | 36.7 ms | 69.4 ms | 39.5 ms |

- **A, twice:** safe and simplest, but Postgres runs a part's `EXISTS` chain twice.
- **B, record a repository's filter and skip the client's scope for it:** as fast as C, but the client then trusts a filter.
  A repository left on default `behaviors`, or an override of `scopeAndOn` that drops the scope, would switch the guard off.
- **C** costs what "once" costs, and trusts nothing.

### The pieces, and who owns each fact

| Fact | Owner |
|---|---|
| A table's scope | `entityScope` (`src/emitters/relations/scope.ts`), printed once as `SCOPES.<table>`. Unchanged. |
| The predicate, the note and `repositoryScope` | `runtime/base-classes/scope-filters.ts` |
| The client | `runtime/base-classes/scoped-client.ts`, new: `scopedClient`, `unscopedClient`, `TableScopes`. Vendored under both wirings, exported from `base-classes/index.ts`, so the Nest-free test covers it. |
| One table's scope as SQL, for the builder | `inScope.<table>` in the manifest, printed from `SCOPES` |
| Which file builds the client, per wiring | `DATABASE_FILES` (`src/cli/shared/database-file.ts`), one row per wiring |

**A repository meant to see more** than its table's scope is built on `unscopedClient(db, reason)`. One meant to see less overrides
`scopeAndOn` as before.

### A link, and a table with no scope

`SCOPES` has every entity and every link (LINK-1: a link is in scope exactly when both its ends are). So a link read by hand returns
the caller's links, at the root and through a hop from an end that has no tenant. Before that rule a root read of a link table, as
tenant A, returned tenant B's link with its `note`.

What is left has no entry at all: a table an app adds to `relations` itself. Reading it at the root throws before any SQL:

> `db.query.auditNotes: this table has no scope declared, so this read would return every tenant's rows. Declare one where the client is built, scopedClient(…, { ...SCOPES, auditNotes: tableScope(auditNotes, { … }) }), or say why not: unscopedClient(db, 'the reason').`

The entry is typed to the table: another table's scope under the key is a compile error.

### `prepare()` is refused

> `db.query.orders: a prepared read keeps the tenant it was prepared under, so the scoped client refuses prepare(). Await the query instead (placeholders work: .execute({ … })), or say why not: unscopedClient(db, 'the reason').`

It applies to every table: an unscoped root can hold a scoped hop, whose predicate is fixed at the same moment. `getSQL()` and
`$with(…).as(db.query…)` fix the tenant when they are called, in the same way; build and run them inside one request.

### The way out: `unscopedClient(db, 'the restore screen lists deleted orders')`

- It returns Drizzle's own client. Its root reads see every tenant and the deleted rows; hops stay scoped. One name to search
  for. The reason is required and a blank one throws. It is for the reader of that line; nothing stores it.
- On a transaction it returns that transaction's raw handle, so the read stays inside it. A transaction *opened* on it is
  unscoped for everything it is passed to.
- To read across tenants, `withAllTenants(fn)` is still the right tool: it drops only the tenant filter, keeps the
  soft-delete and user ones, and needs a requester. On a client that is already raw, it returns the same client.

### The builder half: `inScope`, in place of `rootScope`

Not covered by the client, and said so in its doc comment, in the skill and here: **`db.select()`, `db.$count()`, `db.execute()`, a raw
subquery inside `extras`, and every `insert`, `update` and `delete` written by hand.** `rootScope.<table>(owner)` returns a filter only
`db.query` accepts, and its one job is now the client's. It goes, with `scopedRoot`, and one helper gives the scope as plain `SQL`:

```ts
export const inScope = {
	orders: scopeSql(SCOPES.orders),
	order_lines: scopeSql(SCOPES.order_lines),
};
```

```ts
await db
  .select({ status: orders.status, lines: count(orderLines.id) })
  .from(orders)
  .leftJoin(orderLines, and(eq(orderLines.orderId, orders.id), inScope.order_lines(orderLines, 'OrderReport'))) // joined: in `on`
  .where(and(inScope.orders(orders, 'OrderReport'), gt(orders.createdAt, since)))                               // root: in `where`
  .groupBy(orders.status);
```

- `inScope.<table>(table, owner)` takes the table or an alias of it. The table is **required**: in a self-join, a forgotten alias would
  scope one side twice and the other never. `owner` names the reader in an error.
- **Another table is refused when it is called**, naming both. A type can't do it: an alias's type doesn't say what it is an alias of, so
  any table with the scope's columns fits. The name Drizzle keeps on a table and its aliases does say.
- **What it does not do for a write**, in its doc comment: under `withAllTenants` it has no tenant filter, so a delete by id reaches any
  tenant's row, where a repository refuses; and it leaves out soft-deleted rows, so a hand-written restore updates nothing.

### What the scaffolds print

Nest, `<backend_src>/shared/database/database.module.ts` (package mode; vendored imports `../base-classes/scoped-client`):

```ts
import { scopedClient } from '@pattern-stack/codegen/runtime/base-classes/scoped-client';
import { relations, SCOPES } from '../../generated/relations';
…
        return scopedClient(drizzle({ client: pool, relations }), SCOPES);
```

Pattern-stack, `<backend_src>/database.ts`: the same call in `databaseSystem`'s `create`. **SQLite is not covered, and has nothing to
cover yet:** `database: sqlite` generates tables only, with no client, relations manifest or `SCOPES`.

## Existing apps: generating stops until the client is wrapped

The database file is the app's own after `project init`, so regenerating doesn't change it. But the manifest it imports loses `rootScope`, and
the compile error invites deleting it, which on an unwrapped client turns a scoped read into a leak. So every command that writes the
manifest (`entity new`, `junction new`, `relationship new`) reads that file first and, if nothing in it calls `scopedClient(…)`, writes
nothing and fails:

> `src/shared/database/database.module.ts builds a client with no scope: a db.query read written by hand would return every tenant's rows. Import scopedClient from '@pattern-stack/codegen/runtime/base-classes/scoped-client' and SCOPES beside relations, then wrap the client: scopedClient(drizzle({ … }), SCOPES)`

With no file at that path it warns, naming the path, and goes on; under `--json` the warning is in the payload. A call under an
import's alias or on a namespace counts. A vendored project is told to run `project update` first when the runtime file is missing.

**The changelog and the skill name what changes for code that already runs:** hand-written root reads stop returning soft-deleted rows; a
job on the null (system) tenant reads only null-tenant rows (use `withAllTenants`); an event subscriber has no requester, so a strict read
throws there, and a failed subscriber is not retried; boot code and seeds need `unscopedClient`.

## Tests

**Integration**, `test/scaffold/tests/scoped-client.test.ts`, real Postgres, the client built by the scaffolds' line. Every case first
reads through `unscopedClient` and asserts the poison rows *are there*.

| Read as tenant A | Expect |
|---|---|
| no `where`; own `where`; one naming tenant B; `OR` with tenant B; `findFirst` | only A's rows; none; only A's |
| `db.transaction`; one inside it; one inside that; `unscopedClient(tx)` | only A's, with this transaction's writes; every row, with them |
| `withAllTenants`; `withTenantScope(B)`; a job on the null tenant | both tenants' live rows; only B's; only null-tenant rows |
| no context; a context with no tenant | both throw, naming the read |
| a soft-deleted row; another user's row; a line whose work order is soft-deleted | absent |
| the generated repository on this client; `or(x, its scope)` | the same rows as on the raw one; every row in scope |

`link-scope.test.ts` K-4 reads a link by hand, at its root and through a global end. Tests that asserted an unscoped root (`read-api`, `parts`,
`inheritance-reads`, `relation-scope`) read it through `unscopedClient`. The pattern-stack and Hono apps run their requests on this client.

**Unit**, `scoped-client.spec.ts` (rendered SQL) and `scoped-client-check.test.ts` (the three commands). One row per axis: a guard only the
repository has stays. **Types:** the relationship smoke compiles them in a consumer project; nothing type-checks a unit spec.

**Mutations run by hand, each red in a named unit test (27):** the client returns its argument; a transaction, a nested one, `$primary` or
`$replicas` unwrapped; the client's scope not added; the caller's `where` dropped; a table with no entry let through; `prepare` allowed; `transaction`
read-only; the note never set, never cleared, cleared only on success, or blind to the requester; for each axis, "the same" when the client has none,
when the object, the column or the enforcement differs; all left out as `undefined`; `inScope` taking any table. Loosening `TableScopes`,
`TableOrAlias` or the return type turns the smoke's `tsc` red.

## Left out, and why

- **Postgres row security.** The only option that would cover builders, raw SQL and writes. Measured: the table's owner bypasses a policy, so it needs a
  second database role; and `set_config(…, true)` is gone by the next statement, so every read needs its own transaction. It answers a missing
  context with no rows where this throws, and needs a policy per table in the app's migrations. This doesn't block it; `SCOPES` is where a
  generator would read those policies from. Worth its own decision.
- **Refusing or scoping hand-written builders and writes.** Named, documented, helped by `inScope`.

## Open calls (the default is taken)

| Call | Default | Alternative, and the cost to change |
|---|---|---|
| `rootScope` | Replaced by `inScope` | Keep both: two ways to say one thing, one pointless on this client |
| `prepare()` | Refused on every table | Allow it where nothing is scoped: a check over `SCOPES` |
| The name of the way out | `unscopedClient(db, reason)` | `rawClient`: a rename. "Unscoped" says the danger; hops do stay scoped |
| An app whose client isn't wrapped | Generating fails | Warn: one word, and the upgrade can leak |
