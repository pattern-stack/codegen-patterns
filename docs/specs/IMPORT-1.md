# IMPORT-1 — an import records what it changed, and only that

**Status:** being built, in the order under "Build order". **Builds on:** UPSERT-1 (`upsertRows`), RETRY-1 (a write Postgres gave up is run again), LAYER-3 (events in the write's transaction).
**Changes a decision:** LAYER-3's "An upsert records lifecycle events only" (`docs/specs/LAYER-3.md`, and its decisions table) gets a dated note. Decided 27 Dec 2026.

## The problem (run)

- 2,000 purchases imported with `service.upsertByNaturalKey`, and a job triggered by `purchase_created`: 2,000 rows, 2,000 audit events, no `purchase_created`, no job, no
  error. `typed-bus-and-outbox.md` says upserts do record it and warns against publishing it yourself; `authoring-events.md` says they don't.
- The same file again: nothing is created, but all 2,000 rows get a new `updated_at` and 2,000 `purchase.updated` audit events are added.
- `upsertMany` is one statement for each set of columns. Postgres takes 65,535 values in one, so 8,192 rows of 8 values fail. Two of them in opposite orders deadlock (`40P01`).

## The decision

1. **An upsert by natural key publishes what a create or an update publishes**, in its own transaction: the lifecycle event and the one `emits:` declares, `_created` or `_updated` by `created`.
   An entity that declares only one of the two publishes only that one. `upsertMany` and the custom field values go on recording nothing, as LAYER-3 has it: they are repository methods.
   **A soft-deleted row that changes publishes the lifecycle event only** (ruled 28 Dec). An upsert changes it and leaves it deleted, no read finds it and an ordinary `update` can't reach it, so a job on
   the declared event would have no row. A family child is deleted when its base row is. The repository says which (`isDeleted`).
2. **A row whose values are the same is left alone**: no new `updated_at`, no row version, no event. The result says so: `{ row, created, changed }`. A created row is changed.
3. **`upsertMany` takes a batch of any size**, whole or not at all.
4. **Two batches don't deadlock over the order they came in**, when each row they share names the same columns in both (and, in a table that names itself, when they hold the same tree). One that still deadlocks (below) is run again, and then answered as "try again" (RETRY-1): a deadlock costs a second each time, so it is better not to have it.

## How: `runtime/base-classes/base-repository.ts`

**Leaving a row alone.** `writeUpsert` adds one condition to `setWhere`, beside `conflictGuard` (which stays as it is, because the sync's `integrationUpsertOne` uses it too):

```sql
DO UPDATE SET … WHERE <guard> AND ("purchases"."amount", "purchases"."day") IS DISTINCT FROM (excluded."amount", excluded."day")
```

- The columns are those `conflictSet` takes from the input (`takenFromInput`, one list for both): not `updated_at` of `timestamps`, and not a `match:` column, which follows its foreign key. With none (only the key is named, or `insert_only`) it is `false`.
- Postgres compares, so `12.5` is `12.50` and `jsonb` compares by content.
- `row` is the whole row, as an upsert's has always been (a service's reads give public columns; this is a write's answer).
- A row that names a person who has left, and already held them, is unchanged: the batch's own check accepts a key the row has (`seen_through`).

**Then Postgres doesn't return that row, as it doesn't return a refused one.** When a statement returns fewer rows than it was given, one read in the same transaction tells them apart and gives each input its row:

```sql
SELECT "purchases".*, keys.at FROM "purchases"
INNER JOIN (VALUES (0, cast($1 as uuid), cast($2 as text), cast($3 as varchar(40))), (1, …)) AS keys(at, k0, k1, k2)
  ON "purchases"."tenant_id" = keys.k0 AND "purchases"."source" = keys.k1 AND "purchases"."reference" = keys.k2
WHERE <targetWhere> AND <kind = the inserted kind> AND <scopeAnd()>
```

- Fewer rows than inputs: `upsertRefusal`, as now. Otherwise each row is placed by `at`. An `id` that the write returned is changed (take that row and its `created`); any other is unchanged.
- One `id` at two places is `RepeatedKeyError`. This matters: Postgres raises 21000 only for a row the statement has written, so two equal copies of an unchanged row pass it.
- The cast is `column.getSQLType()` (a choice is a text column with a check, ENUM-1). A key left out is `insertedValue`'s default.
- The key columns are the statement's own conflict target, never the YAML's list: on a `user_tracking` entity a unique for one per person also holds the person (UNIQUE-1), and a row with no tenant has an index of its own (`targetWhere`). An empty key value can't be compared with `=`, so which key columns are empty is part of a
  statement's shape and the read prints `IS NULL` for them. (`IS NOT DISTINCT FROM` would use no index.)
- The guard names `excluded`, which a read doesn't have: write the kind as a value.

**Always in a transaction.** `DO UPDATE` locks the row also when its `WHERE` is false, but only until the transaction ends. Without one, a delete between the two statements turned an unchanged row into
`OutOfScopeWriteError` (run). So `upsertRow` runs in `inTransactionAgain` (the caller's as it is, else its own; in a savepoint when the row names itself by its own id) and `upsertRows` always in `inSavepointAgain`. A retry (RETRY-1) writes and reads again, whole. A service that records events has a transaction already.

The `VALUES` list is named `_upsert_keys`: a table's name starts with a letter, so no table is called that (an entity `key` has the table `keys`).

**Order and size**, both in `upsertStatements`:

- A row's shape is: the columns it names, `set`, the target, the kind, the empty key columns. **Rows go by their depth in the batch, then by the text of their shape, then by the text of their key**
  (`JSON.stringify` of the driver values). A statement is a run of one shape in that order. Postgres writes in the order given, so JavaScript's order is enough, whatever Postgres's own is. Sorting only the rows of one shape is not enough: a file with two shapes would take them in the order it met them.
  The answer stays in the caller's order (`at`).
- **Depth** is by the table's foreign keys onto itself (asked of the table, so one with no scope has it too): 0 for a row that names no other row of the batch, else one more than the deepest it names, so a parent is written before its child, across statements and across the pieces one is cut into. Rows that name each other in a ring are as deep as one another (Tarjan, without recursion: a chain is as long as a batch), so a ring is written as it would be by shape and key alone: together in one statement it passes, across two it is Postgres's 23503. A value the database works out (a `match:` column) isn't compared. A table with no key onto itself has no depth, and its order is shape and key.
  A chain costs no statement per level: rows of one shape stay one statement, and Postgres checks a foreign key when the statement ends.
- **Ask Drizzle how many values a row binds**: `.toSQL().params.length` of the statement with its first row. A column left out is the word `default` and binds nothing; a `match:` column binds one or more. Rows of one shape bind the same number, so at most
  `floor(65535 / (that + the number of key columns))` rows go in one statement. The guard's values are in the count, so it is never over.
- Two more reads of a batch bound one value per row or per key, so they had the same limit: the check that the rows a batch names are there (`rowsNamed`) now asks 30,000 at a time, and the refusal
  of another kind passes the ids this batch wrote as one array.

## How: a family child (`repository.ejs.t`, `upsert_through_base`)

- The child's own statement gets the same condition. Not returned: read the child by `id` under `scopeAnd()`; found is unchanged, not found is `OutOfScopeWriteError`.
- `changed` is true when either table changed. A child created under a base that is there is `created`, as now.
- **The times are the base's.** When only the child changed, the base was left alone and its `updated_at` would stand still, though an ordinary child update moves it. So the child then
  calls the base's upsert once more, with the pair mark that leaves the comparison out (`PAIR_TOUCH`), and returns that base row. Not `baseRepo.update`: that finds no soft-deleted row.

## How: the service (`base-service.ts`, `service.ejs.t`)

- `emitUpserted(result, tx)` takes the repository's result whole, and does nothing when `changed` is false. Else it calls `recordWrite`, which takes the base's write as one more argument
  (`baseCreated ? 'created' : 'updated'`). One place publishes. A hand-written call with the four old arguments stops compiling.
- `writing(tx, fn, write?)` takes the write it may record, or all of them: the upsert passes `['created', 'updated']`, so it has a transaction when either event is declared and lifecycle events are off.
- `insert_only`'s own `if (result.created)` in the template goes: such a row is never changed.
- A child publishes its own declared event with its flat row, as its `create` does, and the lifecycle event under both names.

**Who reads the result:** `service.ejs.t` (two), `repository.ejs.t` (and its printed types), `yaml-reference.md`, `writes-off.type-test.ts`, `baseline-type-assertions.ts`, `crud-check.ts`,
and the unit tests that call `emitUpserted`. `upsertMany` and the custom field values use only `row`.

## What can still deadlock

- One row named with different columns in the two batches. **Also when both are in the same order**, which did not deadlock before this step: the columns decide the statement a row is in (run: 20 pairs of 1,000 rows, 0 of 40 given up before, 20 of 40 after).
- In a table that names itself, two batches that hold different parts of a tree: a row's depth is its depth in that batch.
- Keys that are equal only to Postgres (`12.5` and `12.50`).
- `upsertByNaturalKey` in a loop inside one transaction, which the repository can't sort.

RETRY-1 runs a write of its own again and answers 409 `try_again`; in a caller's transaction it is an error; a job's step is tried again by itself. Feeds that run at once should name the same columns in every row.

## What one order costs a batch

A unique value that moves from one row to another in one batch (a "main" flag, a rank) can be 23505: the batch is written in its own order, and the caller's doesn't decide it. No mechanism. Two calls in one transaction, the row that gives the value up first.

## The guides say one thing

`consumer-skills/events/typed-bus-and-outbox.md`, `authoring-events.md`, `consumer-skills/entities/yaml-reference.md` (natural key), `families-and-queries.md` (`upsertMany`), `.claude/skills/events`, the changelog:

- An upsert by natural key records the declared event, `_created` or `_updated`, and nothing when no value changed. If your code publishes it beside the upsert, take that out.
- **An import of 2,000 new rows starts 2,000 runs of a job on `purchase_created`**, one for each row; the same file again starts none. Row by row, the first runs start while the rest is still coming in. A job
  that needs the whole file: write the file in one transaction (pass one `tx`), and nothing starts before it is all there.
- In one transaction, sort the file by its key first.
- A row with an encrypted value always counts as changed, because it is encrypted anew each time.
- A frozen version refuses the upsert also when nothing would change, as today.
- For a table of your own: a column type without `=` (`json`, `point`) can't be upserted; a `citext` value that differs only in case is the same value.

## Tests (Postgres in the scaffold unless said)

A trigger that rewrites a key column: the read looks for the key that was sent, so an unchanged row is refused as out of scope. The generator prints no such trigger.

1. Three imports of one file by the service: all created; none changed; one changed. Rows, `updated_at`, `xmin`, lifecycle events and declared events counted after each.
2. New, changed, unchanged rows of two shapes in mixed order come back in input order with the right flags; `12.5` over `12.50`, a `jsonb` with its keys in another order, a date, an enum key, an empty tenant, a key whose empty values are equal.
3. One key twice: both new, both unchanged, one unchanged and one not, in two statements. Always `RepeatedKeyError`, and nothing is left.
4. Another tenant's, another user's and another kind's row under the key, **with the same values**, alone and in a batch: refused, never "unchanged".
5. A soft-deleted match: unchanged; changed and still deleted, with the lifecycle event and no declared one, a family child's too. `insert_only`: `xmin` stays.
6. A delete from a second connection between the write and the read waits, with and without a caller's transaction.
7. A family child: only the base changed; only the child changed (the base's `updated_at` moves); neither; a soft-deleted one.
8. 20,000 rows of 8 values in one call: whole; nothing left after a failure in the last piece. A unit test holds the number of values of each statement under 65,535, with a `match:` column of two sources.
9. Two batches of 1,000 rows at once in opposite orders, 20 pairs, with one shape and with two: no `40P01`. (A loop in opposite orders is RETRY-1's.)
10. An error after the upsert in the same transaction leaves neither row nor event; the declared event starts its job; an entity with only `purchase_created` declared and `lifecycle_events: false` records it in the upsert's transaction.

11. A parent after its child in the input, three deep, and 16,000 rows of one shape cut in two under the last key; a ring; two batches of one tree in opposite orders. A table called `keys`. `rowsNamed` asks 70,000 ids in three reads. An unchanged row publishes nothing.

## Build order

1. `feat(upsert)`: leave an unchanged row alone, and say `changed` (`base-repository.ts`, unit tests, tests 2–6; the types in `repository.ejs.t`).
2. `feat(upsert)`: the same for a family child, and its base's `updated_at` (test 7).
3. `feat(upsert)`: one order and any size for a batch (tests 8, 9).
4. `feat(events)`: an upsert publishes its declared event, and nothing when unchanged (`base-service.ts`, `service.ejs.t`, tests 1, 10; the note in LAYER-3).
5. `docs`: the guides and the changelog. Goldens go with the commit that changes them.

## Not in this

The sync's own path (`integrationUpsertOne`). Events for `upsertMany`. An ordinary `update` with the same values still writes and publishes.

## What was run before it was built

The design over the repository's own `BaseRepository`, on Postgres 17 (also a `citext` and a decimal key). On 2,000 unchanged rows the single statement of before took 59 ms, this one 102 ms. 20,000 new rows 0.9 s in 4 statements, unchanged 0.8 s; 50,000 new 1.5 s. Opposite orders, 20 pairs: before, 9 and 10 of 40 ended with `40P01`; sorted, none; a loop, 5 of 10.

## What it costs, on the built code

`BaseRepository` before (`ad839cb56`) and after, on Postgres 17 with `fsync` off on a busy laptop. Seven columns named, timestamps, no other behaviour, no events. Medians.

| | before | after |
|---|---|---|
| 2,000 unchanged rows, one `upsertMany` | 34 ms | 34 ms |
| 2,000 changed rows, one `upsertMany` | 32 ms | 35 ms |
| 2,000 unchanged rows, one upsert each, no caller's transaction | 0.4–0.5 s | 1.6 s |
| 2,000 changed rows, one upsert each, no caller's transaction | 0.4 s | 1.0–1.1 s |
| 20,000 new rows, one `upsertMany` | fails: too many bound values | 0.27 s |
| 20,000 new rows, `upsertMany` of 5,000 | 0.26 s | 0.27 s |

Row by row costs more because each upsert now opens a transaction, and an unchanged row is then read. A service that records events had the transaction already. A large file belongs in `upsertMany`, or in one `tx`.

**The loop could be faster, and isn't.** For one row with no `tx`, no version and no self-reference: write bare, read bare only when nothing came back, and do it all again in a transaction only when that read finds nothing. Measured by a second reader, 2,000 rows, medians of 5 (another run, so compare within it):

| | before this step | as built | that way |
|---|---|---|---|
| unchanged | 669 ms | 2,341 ms | 1,369 ms |
| changed | 653 ms | 1,694 ms | 666 ms |

Not taken: it helps only where no event is recorded, and the row in the answer could already hold a change made in between.
