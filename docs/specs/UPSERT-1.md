# UPSERT-1 — an upsert writes each row its own values, in its own tenant

**Status:** built, 2026-12-23. **Closes:** #687, #871, #703 (the batch upsert on a natural key
#703 also asks for is #780). **Stands on:** IDENT-1 (`docs/specs/IDENT-1.md`), which unique and which
target, and USER-1 (`docs/specs/USER-1.md`), whose row a write makes. **Revises:** TEN-1 §5.2, ADR-042 (its follow-up #703), RFC-0006's S4 notes on the
upsert's `SET`, where IDENT-1 puts the read behind a refused upsert, USER-1's refusal of `upsertMany` with a conflict target, and LINK-1's batch.

## The problem

Measured on Postgres 16, on the CLI's own output before this. `field_value` is the value table `docs/CONSUMER-SETUP.md` documents; `setting` is a
`pattern: Metadata` entity with `timestamps` and a field `key: { unique: true }`.

| | Before |
|---|---|
| Save one custom field (`upsertFieldsTransactional`) | `42P10`: no unique matches the `ON CONFLICT`. Nothing is saved |
| `upsertMany` over two rows that exist, or a new row and then one that exists | `23505` on `settings_key_uniq`. Nothing is written |
| … over one row that exists | written, and its `created_at` becomes now |
| … with one key twice | Postgres's own `21000`, "cannot affect row a second time" |
| … on a unique over two columns | can't be asked for: `conflictTarget` is one column |
| … with a conflict target, on a `tenant_scoped` entity | throws |
| … with no conflict target: a new row, one that exists, a new row | `23505`, and both new rows stay |
| `eav_value_table: true` with `tenant_scoped: true` | a generation error |

Why, in the code as it was:

1. **Nothing declares the unique custom fields need.** `upsertCurrentValues` (`repository.ejs.t`, the `eav_upsert` block) conflicts on
   `(entity_type, entity_id, field_definition_id)`. The generator neither emits nor checks that unique, and the documented YAML and `examples/eav`
   leave it out, so every custom-field write fails. One smoke fixture works, because it declares the unique by hand.
2. **`set: data[0]`** (`metadata-entity-repository.ts`) is one object for every conflicting row. The issues say each row then gets the first row's
   values. Postgres stops short of that: the object holds the first row's key too, which is taken, so the whole statement is refused. What does land
   is the reset `created_at`.
3. **The refusal under a tenant is out of date.** TEN-1 feared the tenant column would break the match with the author's index. Every unique an entity
   that says `tenant_scoped` declares starts with that column, so the safe target exists. (Except a global one, `tenant: false`, DDL-1: decision 6.)
4. **`BaseRepository.upsertMany` is not an upsert.** It is one `create` per row, in parallel, in no transaction. Nothing generated calls it.
5. **`upsertByNaturalKey` guards the user axis of its own table only.** A part of another user's row is hidden from `findById`, and `update` doesn't
   match it (PART-2), but an upsert on its key rewrites it. (USER-1 closed this in the printed statement; here it is the one statement's.)
6. **The refusal blames the wrong guard when a column's default filled the row in.** On a family base the upsert reads the row it hit, to say which guard
   refused it. A `date` key with `default: now`, left out, was looked up as `now()`, a moment no day equals, so the caller's own row of another kind was
   reported as another user's. A kind left out was compared as `undefined`: every refusal was "expected kind 'undefined'", another user's row included.

## The decision

**1. An `eav_value_table` entity gets its unique from the generator**, and the upsert's target is printed from that same constraint.

**2. What an upsert sets on the row already there is `excluded.<column>`, for each column that row's input names.** Never the key, the `id`, the
tenant, a family base's discriminator, `created_at` (of `timestamps`, since HTTP-1: a declared one is set like any column), or the user column of a `user_tracking` entity; `updated_at` whenever there is one. An absent key
(or `undefined`) leaves the column alone and an explicit `null` clears it, which is `upsertByNaturalKey`'s rule. An upsert is an insert first, so each
row names every required column.

**3. Rows that change different columns go in different statements**, one per distinct set of columns, in one transaction. The result is in input
order. One statement can't do it: a column that only one row names is `excluded.<default>` for the others. The other way is to refuse a mixed
batch, but then whether a load works depends on which rows happen to have a note.

**4. An upsert changes only a row `update()` would, a soft-deleted one aside.** The `DO UPDATE` carries `scopeAnd()`, the predicate `update()` applies: the tenant, the
user, and a part's owner (PART-2), without the lifecycle, which `update()` has since LAYER-3. On a family base it also asks for the same kind. This holds for every upsert, `upsertByNaturalKey`
included. A row with no tenant asks one thing more: that the row it finds has none either. Its target is `(cols) WHERE <tenant> IS NULL`, and Postgres takes every
unique that fits a target, a global one over the same columns too (`tenant: false`), which can hold another tenant's row. Inside `withAllTenants()` the scope
would let that one through. A row it leaves alone isn't returned, so the upsert throws: `KindMismatchError` when the row is of another kind, `OutOfScopeWriteError` otherwise.
Whose row a new one is, is USER-1's rule, applied as `create()` applies it: the row is stamped, and an owner it names must be one the caller can read, or it is
the 422 an id that names no row gets. A soft-deleted owner counts, which it doesn't for a `create()` or an `update()`. A row an upsert finds keeps its user, whomever the input names: a job may
write anyone's row, and a request made as somebody only what they may. A part goes under the owner its row names, one the caller can read, as `update()` moves it.

The kind is guarded on the way in too. A kind with a child table is written with its child or not at all, so `upsertMany` on the base refuses a row of one before
any statement, as the base's `create` and `upsertByNaturalKey` do (RFC-0006 D16). `create` sends the caller to the child's
`create`, the two upserts to its `upsertByNaturalKey`: following an upsert would change a row that exists, where a create is refused. (With no natural key on the
base, `upsertMany` names the `create` too.) All three go by the kind the row would get, the column's default included. A sync asks for the same kind as well: a
record that comes back as another one is `KindMismatchError`, and the row stays as it was.

**5. A batch lands whole or not at all.**

- One key twice is `RepeatedKeyError`, naming the key's columns. Postgres decides what "the same" is, never a comparison in JavaScript (two
  spellings of one uuid are one key): inside a statement it is `21000`, across two it is one `id` returned twice.
- Inside a caller's transaction a batch runs in a savepoint, one row or many, so a caller that catches a refusal can go on, whichever refusal it is. Without
  one, an error Postgres raises (`21000`, or another unique's `23505`) ends the caller's transaction (`25P02` on the next statement). A batch of one has it too,
  so that code tested with two rows doesn't fail on the day there is one.
- With no `tx` it opens a transaction when it is more than one statement, or when decision 4's predicate could leave one of its rows alone.
- `upsertByNaturalKey` is no batch. It is one statement with no savepoint: its own refusals write nothing and leave the caller's transaction usable, and an
  error Postgres raises ends it, as `create()`'s does.
- A family child's `create`, `update` and `upsertByNaturalKey` write two rows, so they run in a savepoint of the caller's transaction too. Whatever stops one
  after its base's row is written, a date the driver can't send included, takes that row back.
- **Writes that have a savepoint go one after another on one transaction, never in parallel.** Drizzle gives every savepoint at one depth the same name, so of
  three batches started together, one that is refused undoes rows the other two reported as saved. The skills and the methods' comments say so.

**6. An upsert names the columns of one declared unique, and nothing else.** The generator prints the table's uniques into the repository. `upsertMany`
finds the one the caller names, and refuses columns that are none of them, listing the ones there are. So the caller holds neither the tenant column (one
tenant's batch can't reach another's row) nor the fact that rows with no tenant have an index of their own (IDENT-1): that fact changes when a
column becomes required, and a caller's copy of it would not.

A row with an empty value in the key it is upserted on could never conflict (IDENT-1), so every run would insert another one. It is `EmptyKeyError`, before any
statement: the rule R11 has for a natural key, decision 1 for a value table and IDENT-1 for a synced identity, for the keys those don't cover. It names the column
and the two ways out: a value in each row, or a `unique_indexes:` entry with `nulls_not_distinct: true` where being empty is a value. An empty tenant counts, where the rows with no tenant
have no index of their own. The generator prints whether empty values are equal, beside `noTenantIndex`; a key that doesn't say is refused.

Five kinds of unique are not printed, so no caller can name them: one with a `where:`; one over an expression, which its columns don't name; a global one
(`tenant: false`, DDL-1), which could find another tenant's row; and one over a `match:` column that can be empty. A subquery fills that column, so an empty one
is seen only by Postgres, too late to refuse it, and each run would insert the row again. (Where empty values are equal it is printed: they collide.) The fifth is
under a version, one that doesn't name what the row is under (decision 9). None of the five can be a natural key either. A row that breaks one of them is Postgres's `23505`, as in `create()`.

A joined-table child prints none. Its row exists only with its base's, so no upsert writes it alone; the refusal names `upsertByNaturalKey`, which
writes both.

**7. `BaseRepository.upsertMany` is deleted.** `upsertMany` stays on `MetadataEntityRepository`, where it is an upsert, and always takes its key.

**8. A value table may be `tenant_scoped`, and may not be `user_tracking`.** With 1 and 6 the refusal of a tenant has no reason left. Each tenant has its
own value for a field, the rows with no tenant share one (where the entity says `nullable: true`, KEY-1), and `findMergedByEntity` already reads in scope. `user_tracking` is refused instead: a custom
field belongs to the row it describes, not to whoever saved it last. With it, the second user to save a field would get `OutOfScopeWriteError`, and with
that lose the whole save. `user_id` stays a plain column that says who saved last. (USER-1 refuses the pair too, at generation. It is one rule now, with this reason.)

**9. Under a version, every row is asked for first** (VERSION-1). `writeUpsert`, the one method all of these end in, hands each row to `changing()` in the
transaction that writes them, after it has asked whether the caller may read what the rows name: a frozen version is a 409, and the batch writes nothing. The
key must name the row's owner, so that the row it finds is under the version the new values name; for a version's own row, its owner key and `number`, which no
input can name, so that it finds that owner's draft and never a frozen version. Any other key is refused, and is not printed among the
`uniqueKeys`. Rows that name the same owner and the same references are one read. After a refusal by the freeze, `upsertByNaturalKey` in a caller's transaction still
holds the version, as an `update()` does (VERSION-1: start a new transaction); a batch's savepoint, and a family child's, lets it go.

A batch can't refer to its own new rows: each reference is read before the first insert. Write the row that is referred to first.

## The shape

**The value table's key: `src/schema/eav.ts`** (new). `EAV_VALUE_KEY = ['entity_type', 'entity_id', 'field_definition_id']`, and
`eavValueTableIssues(def)`, run by the entity schema, and by the backend's locals for a definition that skipped it: each of the three is a declared field or foreign key and NOT NULL, or validation names it (an
empty one would never conflict, so each save would add a row, which is R11's reason); and `user_tracking`, declared or implied by a pattern, is refused.

`entity-locals.js` adds it to the table's uniques as `eavValueEntries`, beside `identityEntries`, so `uniqueFactsOf` decides what it becomes: a plain
unique index, or `UNIQUE NULLS NOT DISTINCT` with the tenant column first. SQLite renders the same fact. It is named `uq_<table>_current_value`
(`eavValueNames`), because the default name with a tenant column is 69 bytes for `field_values`, and Postgres keeps 63. The check of index names over the
whole set (`validateIndexNames`, DDL-1) asks the same function.

A value table that also lists those three columns under `unique_indexes:` is refused with C4's words, "declare the same unique … Declare it once" (C4
is checked before C3, so that one name on both doesn't hide it). A partial entry over them is still allowed.

**The upsert: `BaseRepository`**, all protected.

| | |
|---|---|
| `entityName` | What an upsert's errors call the table: the entity's name, printed into a repository that upserts; the class's own in a hand-written one |
| `insertValues(input)` | A row as an insert writes it: timestamps, the scope stamp (USER-1), derived columns. `create` and `upsertRows` use it |
| `discriminator` | A family base's kind column, printed for one as `behaviors` is; `null` on any other table |
| `conflictTarget(key, values)` | Moved up from `IntegratedEntityRepository`, unchanged |
| `conflictSet(input, keyColumns)` | Decision 2: the one owner of what an upsert may set |
| `upsertRows(inputs, key, tx?)` | Decisions 3 to 5: a batch of the one upsert statement. Returns `{ row, created }` for each input |
| `upsertRow(input, key, tx?)` | One row of the same statement, with no savepoint |

```ts
/** The unique an upsert names, by its columns. A tenant-scoped repository adds the tenant column. */
export interface ConflictKey {
  readonly conflictTarget: readonly string[];
  /** The rows with no tenant have an index of their own (IDENT-1): the tenant column and one of these can both be empty. */
  readonly noTenantIndex?: boolean;
  /** NULLS NOT DISTINCT: two empty values are one key. Without it, a row with an empty value in its key is refused. */
  readonly emptyValuesEqual?: boolean;
}
```

- Every `ConflictKey` is generated: `IntegrationUpsertConfig` extends it, and `uniqueKeys` below is a list of them. A sync's never says `emptyValuesEqual`:
  `integrationUpsertOne` refuses an empty identity itself, before it looks a parent up, with the same `EmptyKeyError`.
- `conflictSet` hands `deriveColumns` the `excluded.<column>` references as its values. So a `match:` column is derived again for each row, from the
  foreign key the row names, or from the row's own column where it names none (run: clearing one of two parents keeps the kind the other gives).
- `upsertRows` groups rows by the columns `conflictSet` returns, by target and by kind. A batch has one target, except inside `withAllTenants()`: each row
  names its tenant there, and one with none may need the second index, whose `WHERE` is part of `conflictGuard` as well (decision 4). IDENT-1's closing note says one target; this is the exception. By kind, so that a
  refused statement has one kind to name.
- When a row isn't returned on a family base, one read of the rows under those keys says whether it was the kind or the scope. On any other table it was
  the scope, and nothing is read. IDENT-1's `holdsInserted` matches each key column by what the insert carried: a value, `IS NULL` for an empty one, the
  column's default for one left out. IDENT-1 printed that read into the repository; the runtime's `upsertRefusal` is its one caller now. What a column left
  out holds is `insertedValue`: the default, and an expression cast to the column's type, as Postgres casts it on the way in. The kind goes through it too.
- Before the first statement each owner the batch names is read once (`assertFollowedReadable`, lifecycle off), inside the batch's transaction.

Who calls them:

- `MetadataEntityRepository.upsertMany(inputs, conflictTarget, tx?)` finds `conflictTarget` in its `uniqueKeys` and is `upsertRows` on it.
  `childKinds`, printed beside it on a family base, is what decision 4 refuses. `uniqueKeys: readonly ConflictKey[]` is `[]` in the base and printed into a repository whose pattern lists `upsertMany`, from the same facts the table's
  constraints print from: each unique decision 6 allows, its columns without the tenant's.
- `upsertCurrentValues` is `upsertRows` on the printed key. Its hand-listed `set` goes.
- `upsertByNaturalKey` is `upsertRow` on the printed natural key: the same statement, `created` and guard as before, now in the runtime. The
  printed `<ENTITY>_UPSERT_NEVER`, `<ENTITY>_NATURAL_KEY` and the runtime's `upsertSet` are deleted. A child's keeps its second statement, on `id`, and takes
  its `SET` from `conflictSet`, worked out before its base's row is written: a key that is no column is refused there, before any statement.
- **`integrationUpsertOne` shares the target, the key type and the guard, not the set.** USER-1 settled whose row a sync may write: the `DO UPDATE` carries
  `scopeAnd()`, and a row keeps the owner it has. It carries the kind too, which was in what a sync sets. But a sync gives a row that has none its owner, and a parent it couldn't resolve never clears a column.
  `conflictSet` does neither, so `writeColumns` stays the owner there.
- A family child's second statement, on `id`, is still printed, with USER-1's guard where the scope has a user axis. Its savepoint is for every child now.

`RepeatedKeyError` sits beside `OutOfScopeWriteError` (`inheritance.ts`), which a request is answered with as a 409 `key_out_of_reach` (28 December). `db-constraint-errors.ts` exports its search of the `cause` chain
(`driverErrorOf`), so a driver's error is found one way. RFC-0006's "no repository translates driver errors" gets this one exception: `23502` and `23503`
name a column, `21000` names nothing.
An upsert's errors name the entity (`communication`), as they did when they were printed, on a base and on a child alike. A sync's named the class.

## Tests

Postgres, `test/scaffold/tests/upsert.test.ts`, on generated code. New fixtures: `attribute_definition`; `attribute_value`, the documented value table under
another name; `tenant_attribute_value`, the same with `tenant_scoped` and `timestamps`; `preference` (Metadata, `tenant_scoped`, `timestamps`,
`user_tracking` with no declared `user_id`, a unique over `[scope, key]`, an optional `alias: { unique: true }`, and `[scope, slot]` with
`nulls_not_distinct: false`); `label_template` (Metadata, not tenant-scoped, a family base with a natural key `code`, two base-only kinds, and a third, its default,
with a child table) and that child, `flyer`; `gadget` (an Integrated family base); `coin` (Metadata, `tenant_scoped`, an optional `code` unique per tenant and globally); `checklist_tag` (Metadata, a part of the user-tracked `checklist`, a natural key over its owner and `name`, an optional
`code: { unique: true }`); `day_note` (Metadata, `user_tracking`, a family base whose kind has a default, `day: { type: date, default: now, unique: true }`).
Each failed before:

- **E-1** a custom field saved twice is one row with the second value. **E-2** the catalogue shows the unique over the three columns in that order, the
  tenant first on the scoped table. **E-3** two tenants and no tenant each save one field of one owner: three rows, and a second save changes only its own.
- **U-1** two rows that exist and a new one between them: each has its own values, `created_at` stays, `updated_at` moves; on a scoped table and on one that
  isn't. **U-2** a mixed batch: a column a row doesn't name keeps its value, an explicit `null` clears it, the result is in input order.
- **U-3** one key in two tenants: only the caller's row changes. **U-4** with no tenant, the second upsert updates the first's row, by `[scope, key]` and by
  `alias`. **U-5** inside `withAllTenants()`, one batch by `alias` updates each tenant's row and the one with none; and a row with no tenant whose code another
  tenant holds, under a global unique, is `OutOfScopeWriteError`, alone and in a batch, of which nothing is written.
- **U-6** one key twice, naming the same columns and different ones: `RepeatedKeyError`, nothing written, and inside a caller's transaction the caller
  catches it, writes another row and commits.
- **U-7** a new row and another user's: `OutOfScopeWriteError`, neither written, and the caller's transaction goes on and commits. A tag put in another
  user's checklist is the 422, by `upsertMany` and by `upsertByNaturalKey`; one put in the caller's own whose `code` finds another user's tag is
  `OutOfScopeWriteError`. A row that names nobody is the caller's, and a batch in which one names another user writes nothing.
- **U-8** an upsert that names another kind: `KindMismatchError`, and the row keeps its kind and its values. With the kind and the date both left out, the
  caller's own note of another kind is `KindMismatchError` for the default kind, and another user's note is `OutOfScopeWriteError`. **U-9** columns that are no declared unique are
  refused by name, before any statement.

`tenant-scoping.test.ts` and `repository.test.ts` each lose their three `upsertMany` tests, which pin what is deleted, and so does
`base-repository.spec.ts` its two (it creates each input; it passes `tx` on), and `junction-integration-repository.spec.ts` its one: that `upsertMany` stops at a refused link. `link-scope.test.ts` K-6b makes the same batch with `create`. Every `upsertByNaturalKey` test in
`inheritance-writes` and `integration-identity` must keep passing, and all of `integrated-entity-repository`. One line of "the emitted SQL" changes with
decision 4: the base statement's `WHERE` is the kind and then the tenant. Its list of columns the `SET` never holds stays as it is.

- **U-6** also: one key twice under two kinds is `RepeatedKeyError`, and a batch of one that Postgres refuses leaves the caller's transaction usable. **U-7** also: a
  job that names another user updates the row it finds, which stays its user's, and one that names another checklist moves the tag there. **U-8** also: a sync that
  brings another kind, and the way out of it; a kind with a child table, named or left to the default, by `upsertMany`, `upsertByNaturalKey` and `create`, each
  naming the child's own; a child's unknown key, and a date the driver can't send, inside a caller's transaction, which leave no base row and no half of a pair.
- **U-10** an empty key value: left out, `null` with no tenant, and an empty tenant under `nulls_not_distinct: false`. `EmptyKeyError`, and no row.

Unit, each failing before:

- `schema/eav.test.ts` (new): each key column missing, and nullable, as a field and as a foreign key; `user_tracking`, declared and implied.
- USER-1's tests of what this replaces keep passing, two of them reworded. `metadata-entity-repository.spec.ts` asserted that `upsertMany` refuses a
  user-tracked entity, a part and a child; it now asserts the guard on the first two, and a child has no unique to name. `inheritance-ddl.test.ts` read the
  guard in the printed statement of a base that is a part; it now reads the owner's scope and the `upsertRows` call, and `upsert.spec.ts` the guard.
- `eav-value-table-templates.test.ts`: the unique and the printed key agree, and both lead with the tenant when scoped; a second declaration is refused in
  C4's words. Its test of the emitted repository turns over: it asserted the hand-written `onConflictDoUpdate`, `this.col('entityType')`,
  `.insert(this.tableRef)` and `this.runner(tx)`, which move to the runtime, and now asserts the printed key and the `upsertRows` call.
- `tenant-scoping-templates.test.ts` loses the refusal, which is the case above. `sqlite-ddl.test.ts`: the unique, on rows, with a tenant and without.
- `parser/validate-index-names.test.ts`: another entity's index can't take the name of a value table's unique.
- `backend/upsert-templates.test.ts` (new): a Metadata repository's `uniqueKeys` (a field's unique, a composite, one with a second index for rows with no
  tenant; the four kinds left out; a child's none), a family base's `discriminator` and the method each refusal names, a child's savepoints, and the one call
  each generated upsert is.
- `runtime/base-classes/upsert.spec.ts` (new): `conflictSet` names each input column and none of the kept ones, one case each, the discriminator included;
  `undefined`, `null`, nothing to set; a derived column from a named key and an unnamed one. How a batch splits into statements, when a transaction is
  opened and when it isn't, and which error a row left alone becomes, by a read that matches an empty key value and one left out (IDENT-1's, from
  `inheritance-ddl.test.ts`, which now asserts the call), a date's and the kind's default included. Whose rows: the stamp, another user refused before any
  statement, each owner read once, and one the caller can't read.
  `metadata-entity-repository.spec.ts`: the derived column is each row's; the refusal of columns that are no unique, with and without uniques to name.

`fixtures-pattern-stack/field_value.yaml` drops its hand-written unique, so that smoke proves the generator's. Goldens: about 90 files lose `upsertMany` from an
inherited-methods line; the repositories with a natural key lose the statement and its two constants; a family base gains `discriminator`; `matrix-eav` and
`matrix-eav-value-table` both hold a value table, so both gain the unique, the one-call `upsertCurrentValues` and `uniqueKeys`.
**Order:** decision 1 is the first commit and stands alone, because LAYER-4 (ADR-049) needs only that. Then the shared upsert, then the scoped value table.

Docs in the same branch: dated notes in ADR-042, TEN-1 and RFC-0006; PW-EAV; `CLAUDE.md`; the entities and codegen skills (`upsertMany` leaves the common
set); the stale contract comment above `eav:` in the entity schema; the changelog. `CONSUMER-SETUP.md`'s two EAV entities lacked `plural:` and didn't
validate as written. `examples/eav` sets the two flags, drops `valid_from` / `valid_to`, and its README stops asking people to hand-write what the flags
generate.

## What an upgrading app sees

- **A migration that adds a unique to a custom-field value table.** It fails if one owner has two rows for one field (run: the index is refused, the rows
  stay), which the table's own `POST` could make. Remove the older ones first. A value table holds current values only, so history needs its own table.
- A value table that lists that unique itself stops generating: delete the entry, and the index is replaced by one with the generator's name. If the entry
  was marked `natural_key: true`, its `upsertByNaturalKey` goes with it, on the repository and the service, and no spelling brings it back: call
  `upsertCurrentValues`, or the service's `upsertFieldsTransactional`. A value table whose key columns are missing or can be empty is a validation error.
- **A value table that is `user_tracking` is a validation error**: drop the behavior and keep the `user_id` field. Its reads are then not narrowed to the
  user who saved last, so an app that relied on that filters in its own read.
- **`upsertMany(rows, tx, { conflictTarget: 'key' })` becomes `upsertMany(rows, ['key'], tx)`**, on Metadata entities only, and
  on the repository only. It works on a tenant-scoped entity: leave the tenant column out. The columns must
  be a unique the entity declares.
- `upsertMany` with no conflict target is gone. Call `create` for each row in a transaction, or declare a unique and upsert on it.
- **`upsertByNaturalKey` on a part of another user's row throws** where it used to rewrite the part: `OutOfScopeWriteError`, or the 422 when the row names an
  owner the caller can't read. A requester that has a tenant and no user can't upsert a part of a `user_tracking` owner at all: `MissingUserIdError`, as
  `update()` answers it. (A job is a superuser on the user axis, so it can.)
- **On a `user_tracking` entity, an upserted row is the caller's.** One that names another user is `CrossUserWriteError`, and a job names the owner, as in `create`.
- **An upsert row with an empty value in its key throws `EmptyKeyError`**, on `upsertMany`, where each run used to add a row.
- **A synced record that comes back as another kind fails** with `KindMismatchError` on an Integrated family base. It used to change the row's kind. So does a
  record that names no kind, over a row that isn't of the column's default kind; only `integrationUpsert`, which takes partial rows, lets one through, and there
  one refusal undoes the whole batch. The refusal lasts as long as the row holds its key, and on a `soft_delete` base `delete()` and `softDeleteByExternalId`
  both leave it there: clear the old row's `external_id` and `provider`. A run that saved another record beside it moves on (CURSOR-1), so after that the
  source has to send the record again.
- **A value table whose SQL name has 47 bytes or more stops generating**, because `uq_<table>_current_value` passes Postgres's 63. Give it a shorter `table:`, which
  is a rename of its own on a live table (`ALTER TABLE … RENAME TO …`).
- An upsert row with a key that is no column throws, naming it, `upsertByNaturalKey` included. Drizzle used to drop it without a word.
- `upsertSet` is no longer exported. A hand-written repository over a family base declares `discriminator`, as it declares `behaviors`; one that extends
  `MetadataEntityRepository` declares `uniqueKeys` to use `upsertMany`.

## Not in this

- **A generated batch upsert on a natural key** (#780), which #703 also asks for: what a duplicate does, its events, and batches over Postgres's 65,535
  parameters are open there. The statement is ready for it: `upsertRows` on the printed natural key.
- **A sync of a kind that has a child table.** `integrationUpsertOne` on an Integrated family base still writes that row alone (read, not run), as before: the open
  stack #935 to #937 gives the child its own sync. For its author: `integrationUpsertOne` now carries `conflictGuard`, asks `upsertRefusal` why a row was left
  alone, and never sets the kind. Keep all three where the body moves, and refuse `childKinds` there.
- **Custom fields on a tenant- or person-scoped entity.** Refused while the shared value table is open (EAV-1): its routes, commands and feed would give everybody's away.
  A tenant on the table is enough for custom fields that belong to a tenant. It is not for a user's, because a value table can't say which user (decision 8): that one has to be closed.
- **A soft-deleted row** is updated and stays deleted, as `upsertByNaturalKey` does it. A custom field saved that way can't be read back: LAYER-4's to decide.
- One set for a sync and an upsert (above), and the pattern list's missing service methods (#879).
- **One read for all the owners a batch names.** Each is read once, one after another, by the check `create()` makes, so a batch over a thousand owners makes a
  thousand reads. One `in (…)` per owner's table would do, but that is a second form of the check, for a batch nobody has yet.

## The critique, answered

Every point was right, and is folded in above: the discriminator, kept and guarded (2, 4); `scopeAnd()` in place of the user predicate, in both upserts (4);
the savepoint whenever the caller has a transaction (5); the uniques printed, so `noTenantIndex` is nobody's to copy (6); a
child's refusal (6); `user_tracking` on a value table (8); the natural-key upgrade note; both goldens and the emission test that turns over.

One answer goes further than what was suggested. With the kind and the scope guarded in both places, `upsertByNaturalKey` and a row of a batch are the same
statement, so there is one statement, in the runtime, and not two that must agree.
