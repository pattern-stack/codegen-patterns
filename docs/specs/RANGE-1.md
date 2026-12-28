# RANGE-1: a search's filter takes a range

`amount.over=100`, or "bought in March". A column the YAML names under a search's `filters:` and a custom field (`FIELDS-2.md`) take the same four words.

| | REST | tRPC, MCP, a command, in code |
|---|---|---|
| Over 100 | `amount.over=100` | `amount: { over: '100' }` |
| In March | `boughtOn.from=2027-03-01&boughtOn.to=2027-03-31` | `boughtOn: { from: '2027-03-01', to: '2027-03-31' }` |
| A custom field | `fields.budget.over=100` | `fields: { budget: { over: '100' } }` |

## The words

One table, `runtime/base-classes/filter-ranges.ts`: which end a word sets, whether the value itself is in, the comparison, and what it says for a person.
`from` (`>=`) and `to` (`<=`) include; `over` (`>`) and `under` (`<`) leave out. The query string, the schema, the refusals, the statements and the API
document read it. It imports nothing, so codegen reads it too.

## Which types

The type says whether it has an order, and nothing else does:

- **A column:** `ordered` in the row of `FILTER_KINDS` (`templates/entity/new/backend/entity-locals.js`): `integer`, `decimal`, a day (`date`), a moment
  (`datetime`) and a wall clock (`datetime`, `timezone: false`). Not `string`, `uuid`, `enum` or `boolean`.
- **A custom field:** `range` in the row of `CUSTOM_FIELD_VALUES` (`runtime/base-classes/custom-field-values.ts`): `number`, `date` and `moment`.

## What is built

- **The schema** of an ordered filter is `ranged(<the value's own chain>)` (`runtime/http/ranged.ts`): the value as before, or an object of the words,
  each end read by that chain. A caller's type is `Ranged<T>`.
- **The query string:** `queryReader(columns, custom)` (`runtime/http/query-fields.ts`) takes the dots out before the strict schema, on Nest and Hono.
  A name is split at its first dot.
- **The statement:** the service pushes `columnFilter(t.amount, input.amount)` (`runtime/base-classes/column-filter.ts`), which is `eq` for a value that is no moment. Each
  end is bound as the column's own value, so a number with more places than the column holds is not rounded before it is compared. A record with no
  value is in no range. `from=200&to=100` finds nothing. The page, its `total` and the sort count what the range leaves.
- **A moment** (a `Date`, so a wall clock too) stands for its whole millisecond, since an answer shows no more and a column may hold microseconds
  (`default: now`, a synced row): `from X` is `>= X`, `under X` is `< X`, `to X` is `< X + 1 ms`, `over X` is `>= X + 1 ms`, and an exact `X` is both
  `>= X` and `< X + 1 ms`. The database adds the millisecond. A custom field's moments need none of it: the app writes them, in milliseconds.
- **A search with no ordered filter** generates what it did.
- **A column the reader may not see** is never a filter, so it takes no range either (`src/derived/api/searches.ts`).

## What is refused, each a 400 at the filter's path

| Sent | Words |
|---|---|
| `{}` | `This range is empty: it takes from, to, over and under.` |
| `amount.eq=1` | `A range has no 'eq': it takes from, to, over and under.` |
| `amount.from=1&amount.over=2` | `A range takes 'from' or 'over', not both.` (`to` and `under` alike) |
| `amount=1&amount.over=2` | `Give this filter a value to match or a range, not both.` (a custom field: `this field`) |
| `amount.over=ten`, or a list | the value's own words: `expected a number, as 12.50` |
| a decimal's text of more than 100 digits | `expected a number of at most 100 digits` |
| a decimal as a JSON number with more digits than a double keeps | `expected a number; one this long or this large goes as text, "1200.50"` |
| `createdAt.to=9999-12-31T23:59:59-05:00`, a year in UTC outside 100 to 9999 | the moment's words, as below |
| `createdAt.from=2027-03-01` | `expected a moment with its zone, as 2027-03-01T00:00:00-05:00, in a year from 100 to 9999` |
| a custom field without an order | `This field has no order, so it takes no range: give it a value to match.` |
| `status.over=open` (a column without one) | the value's own words. In a query string of a search with no ordered filter, the name `status.over` is unknown instead |

Brackets and a dot where no range is taken (`page.from=1`) are 400s too: dropped, the answer would be every record. `amount[over]=1` gets the same words on
Nest and Hono: `Write this filter with no brackets: amount=<value>, or, where it takes a range, amount.over=<value>.` `amount[]=1` is read as a list, as
Express reads it, and refused in the value's own words. An exact filter
answers and refuses as it did. A call of the app's own with wrong words throws `InvalidInputError`, not a condition that matches every row.

A filter named `__proto__` is refused too, on Hono, tRPC and MCP. Under Nest, Express's parser drops that name, and reads no more than 1000 parts
of a query (a filter after a thousand `&` is not seen), so the search answers without it.

## A wrong shape answers before a permission does

A column's filter is read by the schema, which runs before the permission is asked: somebody who may not search gets a 400 for `amount.eq=1` or
`amount=ten`, and a 403 for a range that reads. The words name the filter and what it takes, which the served API document already says. A custom
field's range is read by the store, after the permission (403).

## How a client learns of it

- **The API document** lists `amount.from`, `amount.to`, `amount.over` and `amount.under` beside `amount`: `Only rows whose amount is more than this.` Its `fields.{key}` text says that a
  number, a day and a moment take a range too, as `fields.budget.over=100`.
- **MCP:** in `describe_entities` a filter that takes one has `takes_range: true`, and `find_records` says how once, in its `filters` description.
- **tRPC:** `AppRouter` types it. A range on a type with no order, or another word, doesn't compile.

## An index

The YAML declares it with `indexes: [{ fields: [amount] }]`; on a `tenant_scoped` entity the generator writes `(tenant_id, amount)`, and the statements
use it. The generator warns of nothing: whether an index pays depends on how many records a filter leaves, which it can't know, and each index is paid for
on every write.

## The numbers

A generated `search` through the service (the page of 20 in the default order, and its count), middle and worst of 10, in ms. Postgres with `fsync=off`,
200,000 records of 21 workspaces, on a busy machine (load about 11).

| One workspace's records | Search | Finds | No index | `(tenant_id, column)` |
|---|---|---|---|---|
| 100,000 | by amount | 21 | 32 / 37 | 2 / 3 |
| 100,000 | by amount | 50,000 | 18 / 22 | 10 / 13 |
| 100,000 | by day | 20 | 26 / 28 | 11 / 12 |
| 100,000 | by day | 50,015 | 15 / 17 | 9 / 10 |
| 100,000 | one day | 112 | 22 / 28 | 1 / 2 |
| 100,000 | no filter | 100,000 | 15 / 17 | 14 / 16 |
| 5,000 | by amount | 20 | 8 / 9 | 2 / 3 |
| 5,000 | by amount | 2,500 | 5 / 6 | 5 / 7 |
| 5,000 | one day | 4 | 7 / 9 | 1 / 4 |

- Where a filter keeps many records, the page walks the tenant's default index and stops at 20; the column's index serves the count.
- The 20 found by day are later than every other day. Postgres expects about 770 there, so their page still walks the default index past 87,000 records
  (9 ms); the count uses the column's index.

## What was run

Before the join with the line under it:

- On `f440bc20c`: tRPC's and MCP's own clients (`test/smoke/fixtures-hono-usage/`) pass; 24 rules broken one at a time, each caught by a test; 400 random
  searches over columns and custom fields agree with a plain loop over the same records, 212 of them finding something.
- On `05b4522df`: Nest against Hono over HTTP passes, 504 answers compared, 261 of them of custom fields; one known difference fewer (the bracket).
- The Nest file over HTTP on Postgres (`test/scaffold/tests/custom-field-values-http.test.ts`) passes.
- The tool list's snapshot says how to ask a range (`mcp.spec.ts`, 56 pass).

After it:

- On `8b206ff81`: the scaffold over HTTP on Postgres (85 pass), Nest against Hono (669 answers compared), both clients, and the store on Postgres (66 pass).
- On `db370934e`, with the whole of the dates in: type check, 8,023 unit tests, `test/junction` and `test/integration-emit`.
- With the newest line in (the dates' final head, 28 Dec): type check, 8,146 unit tests, the scaffold's 85 over HTTP on Postgres, every snapshot made again.
- In the baseline one file changes, `customer-search.controller.ts`: its reader, and how a range is asked of a custom field.
