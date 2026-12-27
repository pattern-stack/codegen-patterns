# REF-1: an index on each reference

## The problem

Deleting a row makes Postgres look in every table that refers to it. Only a part's key had an index, so every other
look-up read its whole table: with 10,000 orders and 50,000 lines, deleting 100 orders took 126 to 131 ms without the
index and 1.4 ms with it.

## The rule

A foreign key gets the index `(<its own column>)`, named `<table>_<column>_idx`, unless its field says `index: false`, or
an index already serves it. One serves it when all three hold:

- **Its first columns.** It starts with the reference; or it starts with the tenant column and then the reference, **and
  the key itself carries the tenant**. That is read from the key's own columns (its column, then `keyPairsOf`: the
  `match:` columns and, on every held reference, the tenant), never from whether the entity is tenant-scoped.
- **Its method** keeps its keys in order (`INDEX_METHODS`): a `gin` index is not counted. Postgres can use one; counting
  it is not worth a rule, and the cost is one index more.
- **Its rows.** The whole table, or exactly `WHERE <reference> IS NOT NULL` (spelling, case, quotes and outer brackets
  don't matter). Any other `where:` doesn't serve.

It counts for every index and unique of the table: `indexes:`, `unique_indexes:`, a field's `unique: true`, the tenant's
own index, and the uniques `version_of` and custom fields bring. `index: true` on the field prints one whatever else
serves. A field declared without `index:` has said nothing, and gets the index.

`referencesToIndex` (`src/derived/constraints/declared.ts`) is the one owner: both tables and the name check ask it. The
name check does not read junctions.

## Every kind of edge

| Edge | Index | Why |
|---|---|---|
| `belongs_to` | yes | |
| `part_of` | yes, unless a unique serves it | `unique(order_id, position)` starts with the key |
| `version_of` | none printed | its unique `(owner, number)` starts with the key |
| with `match:` | yes, on the reference alone | the look-up names the reference and the matched columns |
| a family child's key to its base | no | it is the child's `id`, the primary key |
| a junction's left end | no | the primary key starts with it |
| a junction's right end | yes, `<table>_right_idx` | nothing else starts with it |
| a junction's payload field with `foreign_key:` | yes | |
| a role (`cardinality: one`) | yes | it is a `belongs_to` |
| `user_tracking`'s `user_id` | always | every read filters on it |
| the tenant's own key (`tenant_id` as a `belongs_to`) | no second one | the tenant index starts with that column |
| a field's `foreign_key: table.column` | yes, when codegen generates that table | otherwise the column has no foreign key |
| a self reference | yes | deleting a row looks for its children |
| SQLite | yes | a unique with equal empty values is over expressions there, so it serves no key |

## The name
A default name over 63 bytes stops generation. The message gives the entry to write first (`indexes: [{ fields:
[customer_id], tenant: false, name: a_shorter_one }]`, in place of `index: true`; no `tenant: false` without a tenant),
which serves the key, and `entity.table:` last. A junction has no `indexes:`: its right end's name is short, and left out
with a warning if even that is too long; a payload key's message names `index: false` and the junction's `table:`.

## Why the reference alone, also for a key that carries the tenant

Postgres 16, every delete action, read from which index the key's own look-up scanned:

| Index on | Key on the reference alone | Key that carries the tenant, table analyzed | The same, never analyzed |
|---|---|---|---|
| the reference alone, tenant index beside it | that index | that index | both indexes for each deleted parent: it reads all of the tenant's entries |
| (tenant, reference) | never analyzed: a sequential scan; else that index, read whole, about seven times slower than the reference alone | that index | that index |

Times: 10,000 parents with five children each, all in one tenant, `cascade`; 100 parents deleted, then the other 9,900.

| With the reference alone indexed | 100 parents | 9,900 parents |
|---|---|---|
| no index at all, to compare | 126 to 131 ms | not run |
| a plain key | 1.4 ms | 105 ms |
| a key with the tenant, analyzed | 1.5 to 2.0 ms | 90 to 96 ms |
| a key with the tenant, never analyzed | 43 to 44 ms | 3,900 to 4,000 ms |

The rows with the tenant were measured with an index on the tenant alone. Since `LIST-1.md` the tenant's index is wider
on a table with `timestamps`, and a delete before `ANALYZE` reads those wider entries. Measured again, on another and
busier machine, so read these against each other only:

| Tenant index, the key with the tenant, never analyzed | 100 parents | 9,900 parents |
|---|---|---|
| `(tenant)` | 45 to 50 ms | 4.2 to 4.6 s |
| `(tenant, created_at, id)` | 89 to 96 ms | 9.1 to 9.7 s |
| the same with `deleted_at` | 99 to 124 ms | 10.0 to 10.6 s |

Once analyzed there is no loss: about 2 ms and 50 to 70 ms with each of the three.

The index takes 0.95 MB on the reference alone, and 1.09 MB on (reference, tenant) or (tenant, reference).

The one bad case is a delete right after a bulk import, before Postgres has analyzed the table: run `ANALYZE` after a bulk import, before deleting parents. `(reference, tenant)` would
avoid it, but is a second rule, about 15% larger, and is remade when a key gains the tenant.

## `project sync --check`

It warns about a foreign key of an on-demand feed that no btree or hash index serves, over every row or every row that
has the key: none starts with the key, or with the feed's tenant column and then the key. That second way counts for any
key here, not only one that carries the tenant, because every read of a feed filters on the tenant.

## Tests, and what is left out

`derived/constraints/references.test.ts`, `backend/reference-index-templates.test.ts`, `parser/validate-index-names.test.ts`,
and on Postgres `test/scaffold/tests/reference-indexes.test.ts` and `project-sync.integration.test.ts`. Left out: the
tenant's own index, a list's order, keys and uniques, the subsystems' own tables, and
`field_id` in the custom fields' value tables (FIELDS-1 says what that costs).
The tenant's index and a list's order are `LIST-1.md`.
