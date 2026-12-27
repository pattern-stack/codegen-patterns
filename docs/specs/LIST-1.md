# LIST-1: the tenant's index also carries a list's order

## The problem

A list with no `sort_by` asks for one tenant's rows, `ORDER BY created_at DESC, id DESC LIMIT 50`. With an index on the
tenant alone, Postgres reads all the tenant's rows and sorts them to show 50.

## The rule

The tenant's index is `(tenant, created_at, id)` when the `timestamps` behavior makes the table's `created_at`, and
`deleted_at` follows when `soft_delete` makes that column. Otherwise it is `(tenant)`. The table's own columns decide,
never `api:` or which routes exist. It takes the place of the index on the tenant alone: no index more.

| Table | Its tenant index | Why |
|---|---|---|
| an ordinary entity with `timestamps` | widened | |
| no `timestamps` | `(tenant)` | its list is `id DESC`; nothing was measured for it |
| the author's own `created_at` field, no `timestamps` | `(tenant)` | the list doesn't sort by it |
| a family base | widened, if it has `timestamps` | the default list of the base and of each child sorts the base's rows |
| a family child | `(tenant)` | `created_at` is on the base |
| a part, a version, an `insert_only` entity | as an ordinary entity | `insert_only` refuses `soft_delete`, so never a fourth key |
| a custom-field value table (`eav_value_table`) | as an ordinary entity | |
| `user_tracking` | as an ordinary entity | the index may walk past other people's rows; no `user_id` key |
| `api: false` | as an ordinary entity | turning a route on must not remake an index |
| a junction | none | a link has no tenant column |
| not tenant-scoped | none | |
| SQLite | `(tenant)` | codegen prints no list there, and `CREATE INDEX IF NOT EXISTS` would keep the old index |

The keys name no direction and no `NULLS`: `(tenant, created_at, id)` read backwards is `created_at DESC, id DESC`,
nulls first, which is what a plain `DESC` means in Postgres. Drizzle's `.desc()` on an index means `NULLS LAST`, which
that query doesn't ask for. Not served: rows with no tenant (found by the index, then sorted), and
`sort_by=created_at&sort_order=asc` (a partial sort, because the tie-breaker stays `id DESC`).

`tenantIndexColumns` and `tenantIndex` (`src/derived/constraints/declared.ts`) own it; `TARGET_PAIRS.printsLists` says
whose lists codegen prints. Both tables and the name check ask them.

An `indexes:` entry with exactly these keys is refused as the same index. A beginning of it (`[created_at]`), or the same
without `deleted_at`, is printed beside it. So is `[{ field: created_at, order: desc }, { field: id, order: desc }]`,
which this index leaves of no use.

**A filtered list can get slower.** A search sends the same `ORDER BY … LIMIT 50` with a filter, and Postgres may walk
the tenant's index backwards and drop rows where it read the filter's own index and sorted. It takes a filter that matches
many rows, all old: with 250,000 rows of one tenant and 10,000 matches, all the oldest, under soft delete, 1.3 to 1.5 ms
became 21 to 29 ms; with 50,000 rows and 2,000 matches, 1.0 ms became 4.3 ms (one run).

Deleting parents before `ANALYZE` also takes longer (`REF-1.md`).

## Measured

Postgres 16, 50,000 rows of one tenant and ten tenants of 5,000, median of 9 runs, page 1 and its count together:

| | `(tenant)` | widened |
|---|---|---|
| no soft delete, 50,000 / 5,000 rows | 17.9 / 5.9 ms | 3.6 / 1.1 ms |
| soft delete, `deleted_at` last, 50,000 / 5,000 rows | 16.0 / 5.4 ms | 9.4 / 1.1 ms |

The count alone without soft delete: 2.2 ms before, 3.6 after. 1,000 inserts in one statement: 8.5 and 8.6 ms. Disk:
60 to 100 bytes a row more. Without `deleted_at` as a key, the 5,000-row list with soft delete takes 4.0 ms.

## The name stays `<table>_<tenant column>_idx`

With drizzle-kit 1.0.0-rc.5 and no terminal, the same name makes `generate` write `DROP INDEX` and `CREATE INDEX` for
each table. A new name makes it write nothing and ask, for every table, whether it is a rename. The same name also means
no name gets longer, so none newly passes 63 bytes.

## Tests, and what is left out

`backend/tenant-index-templates.test.ts`, `parser/validate-index-names.test.ts`, and on Postgres
`test/scaffold/tests/list-index.test.ts` and `declared-ddl.test.ts`. Left out: `(tenant, id)` for tables without
`timestamps`; `(tenant, kind, …)` for a base; a `user_id` key; any index for tables without a tenant; the exact total;
paging by cursor.
