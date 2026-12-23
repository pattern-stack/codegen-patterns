# DDL-1: indexes, checks and ranges the YAML can say

**Status:** part 1 built, as below; part 2 waits for IDENT-1. **Issues:** #819 (indexes), #820 (a global unique), #786 (checks, `min` / `max`).
**Decisions:** ADR-047 (facts apart from text), ADR-042 §5(c). **Sits on:** IDENT-1 (branch `dugshub/fix-integration-identity`).

**Part 1:** `indexes:`, `checks:`, ranges, and the answer to a refused CHECK. It prints no unique differently and needs nothing
from IDENT-1. **Part 2, after IDENT-1's code lands:** everything that changes a unique, which is the global unique
(`tenant: false`, #820), a unique over an expression, and a child's uniques per tenant.

**IDENT-1 owns what a NULL means in a unique on a tenant-scoped table** (`src/derived/constraints/uniques.ts`); this spec neither
restates nor changes it. Part 2 works from there: an expression counts as a key that can be NULL, and a global unique is one
more value, `global`, of IDENT-1's `tenant` fact.

## Problem

- The only plain index the YAML has is `index: true` on one field. One over (customer, date), over live rows only, over
  `lower(email)` or over a text array lives in hand-written SQL.
- A rule about a row ("paid means it has a payment date") has no key, and `min` / `max` are accepted and then ignored.
- Under `tenant_scoped` every unique is per tenant, with no way to say "unique for everyone" (a public share link).

## The YAML

```yaml
entity: { name: invoice, plural: invoices }
tenant_scoped: true
behaviors: [timestamps, soft_delete]
relationships:
  customer:         { type: belongs_to, target: customer, foreign_key: customer_id }
fields:
  number:           { type: string, required: true, max_length: 32 }
  share_slug:       { type: string }
  contact_email:    { type: string }
  labels:           { type: string_array }
  status:           { type: enum, choices: [open, paid], required: true }
  discount_percent: { type: decimal, min: 0, max: 100 }
  issued_at:        { type: datetime, required: true }
  due_at:           { type: datetime }
  paid_at:          { type: datetime }
indexes:
  - { fields: [customer_id, { field: issued_at, order: desc }] }
  - { fields: [customer_id, issued_at], tenant: false }                 # no tenant column in front
  - { fields: [due_at], where: "paid_at IS NULL AND deleted_at IS NULL", name: invoices_unpaid_due_idx }
  - { fields: [{ expression: "lower(contact_email)" }], name: invoices_contact_email_lower_idx }
  - { fields: [labels], using: gin }
unique_indexes:                                                         # part 2: both forms below
  - { fields: [{ expression: "lower(number)" }], name: invoices_number_lower_uniq }
  - { fields: [share_slug], tenant: false }                             # one value across every tenant
checks:
  - { name: invoices_paid_has_a_date, sql: "status <> 'paid' OR paid_at IS NOT NULL" }
  - { name: invoices_due_not_before_issued, sql: "due_at IS NULL OR due_at >= issued_at" }
```

- **A key of `indexes:`** is a column name, or `{ field | expression, order?: asc|desc, nulls?: first|last, opclass? }`. An
  entry also takes `using:` (default `btree`), `where:`, `name:` and `tenant: false`.
- **A key of `unique_indexes:`** (part 2) is a column name or `{ expression }`: the same expression form, learned once. Order,
  nulls and opclass change nothing about uniqueness, so they are refused there.
- **A reference's key is a column like any other:** `customer_id` is named directly, here and in `unique_indexes:` (a one-to-one),
  with nothing declared again under `fields:`.
- **`name:`** is required with a `where:` or an expression; else it is `<table>_<cols>_idx`, tenant column included.
- **`checks:`** entries are `{ name, sql }`, both required. The name is used as written: it is what a refused write names.

## What is printed (Postgres)

```ts
    index('invoices_tenant_id_customer_id_issued_at_idx').on(tCols.tenantId, tCols.customerId, tCols.issuedAt.desc().nullsFirst()),
    index('invoices_customer_id_issued_at_idx').on(tCols.customerId, tCols.issuedAt),
    index('invoices_unpaid_due_idx').on(tCols.tenantId, tCols.dueAt).where(sql`${tCols.paidAt} IS NULL AND ${tCols.deletedAt} IS NULL`),
    index('invoices_contact_email_lower_idx').on(tCols.tenantId, sql`(lower(${tCols.contactEmail}))`),
    index('invoices_labels_idx').using('gin', tCols.labels),
    check('invoices_discount_percent_range_check', sql`${tCols.discountPercent} >= 0 AND ${tCols.discountPercent} <= 100`),
    check('invoices_paid_has_a_date', sql`${tCols.status} <> 'paid' OR ${tCols.paidAt} IS NOT NULL`),
    check('invoices_due_not_before_issued', sql`${tCols.dueAt} IS NULL OR ${tCols.dueAt} >= ${tCols.issuedAt}`),
    // --- part 2 (the next comment is printed too)
    // tenant: false — unique across every tenant: a value another tenant holds is refused, which tells the caller it exists (ADR-042)
    uniqueIndex('invoices_share_slug_uniq').on(tCols.shareSlug),
```

The per-tenant unique over an expression prints as IDENT-1 prints an entry that can be NULL, its key `` sql`(lower(${tCols.number}))` ``.
The table lines were compiled, pushed to Postgres 16 and written to by hand, and each rule refused the row that breaks it. The
DTO text under Ranges was run through Zod.

## What the probes showed (drizzle-orm and drizzle-kit 1.0.0-rc.4, Postgres 16, SQLite 3.51)

1. **Drizzle's `.desc()` alone means `DESC NULLS LAST`; Postgres's own `DESC` means NULLS FIRST.** An index printed with a
   bare `.desc()` does not serve `ORDER BY issued_at DESC` (what a generated descending read sends), even on a NOT NULL
   column: the plan sorts. So a plain `order: desc` prints `.desc().nullsFirst()`, and the plan is an index scan.
2. **`drizzle-kit push` hardly compares an index or a check.** It noticed a changed method, uniqueness, number of keys, or a
   `where:` added or removed. It did **not** notice a changed `where:` text, order, opclass, expression, key column or CHECK
   text. So "a second push is a no-op" proves little, and the test also reads `pg_indexes` and `pg_get_constraintdef`.
   `drizzle-kit generate` noticed all five changes tried (`where:`, order, opclass, expression, CHECK). The author guide
   says: a migration carries a changed rule; on a database kept by `push`, drop the old index or constraint by hand.
3. **An expression needs its own parentheses** unless it is a single function call (`email || 'x'` is a syntax error,
   `(email || 'x')` is not). Postgres drops spare ones, so they are always printed.
4. **Gin takes no order and no unique, and has no operator class for a uuid** without an extension, so no tenant column.
5. **Drizzle can't print NULLS NOT DISTINCT on a unique over an expression** or on a partial one, though Postgres takes both.
6. **SQLite** has no `NULLS FIRST` / `LAST` and no operator class in an index. It stores a decimal as TEXT, so
   `"pct" <= 100` compares text and refuses `'50.00'`; `CAST("pct" AS REAL)` is right.
7. **A joined-table child's uniques are global today:** a unique on `link` in the baseline's `meeting` prints
   `uniqueIndex('meetings_link_uniq').on(tCols.link)`, although its family is tenant-scoped. See call 3.

## The facts, and who owns each

| Fact | Owner |
|---|---|
| What an index method can do: keeps an order, gets the tenant column in front | `INDEX_METHODS`, one row per method (`src/derived/constraints/index-methods.ts`), read with `rowFor`; `using:`'s enum is its keys |
| Which methods a database has, its default NULLS order, whether it has operator classes | the pair's row in `TARGET_PAIRS`, `indexes:` |
| An `indexes:` entry's keys, tenant prefix, default name, predicate; a `checks:` entry | `deriveIndexes`, `deriveChecks` (`src/derived/constraints/declared.ts`) |
| What one key is (a column of the table, or an expression) | `keyTarget`, same file; part 2 calls it for uniques |
| Every constraint fact a table renders | `recordingConstraints`, moved to `src/targets/constraints.ts` as a typed record over the renderer's methods |
| A field's bounds, when they are allowed, whether a value fits | `src/schema/field-range.ts` (the sibling of `field-length.ts`); `FieldFacts` gains `min` / `max` |
| Which words of an SQL text are columns, and which are mistakes | `tokenizePredicate` |
| Text | each pair's constraint renderer, `src/targets/sqlite/ddl.ts`, and `zodRangeChecks` beside `zodLengthChecks` |

`INDEX_METHODS` has two rows: `btree` keeps an order and gets the tenant column, and is the only one SQLite has; `gin` neither.
Another method is one more row, the day a model needs it.
```ts
type KeyTarget = { column: string; prop: string } | { expression: readonly PredicateSegment[] };
interface IndexKey { on: KeyTarget; order: 'asc' | 'desc'; nulls: 'first' | 'last' | null; opclass: string | null }
interface IndexFact { name; method: IndexMethod; keys: readonly IndexKey[]; where: readonly PredicateSegment[] | null }
interface RangeFact { name; column; prop; type: 'integer' | 'decimal'; min: number | null; max: number | null }
```

- `keys` replaces `props` in `IndexFact`, and in part 2 in `UniqueFact`. `nulls: null` is the database's own default for that
  order, so the index matches a plain `ORDER BY`; Postgres's renderer writes it out (probe 1), SQLite's prints nothing.
- Written defaults are dropped, so two spellings of one index compare equal: `{ field: x }` is `x`, `order: asc` and `using:
  btree` are unset, and on Postgres `desc` with `nulls: first` is `desc`.
- A range is its own fact, not a `CheckFact`, because its text differs by database (probe 6). **A fact no renderer knows must
  not vanish:** the recorder is a typed record, and `sqlite/table.ts` and `sqlite/ddl.ts` end their switch in `never`.
- The `sql` import is read off the rendered text. `sqlite-core` columns have no `.desc()`, so SQLite prints `` sql`${tCols.at} DESC` ``.
- `indexes:` print after the `index: true` ones, which stay what they are: one column, never tenant-prefixed. Ranges in field
  order, then `checks:`, print last.
- **A child and its base each see their own table.** A child's rule can name its own columns, its copied kind and its copied
  tenant column. Its btree indexes take that tenant column in front, and in part 2 so do its uniques.

## What is refused (the rows about uniques and `natural_key`: part 2)

Each message starts with the entity and the entry (`[codegen] 'invoice' indexes[2] where:`), or is a schema issue at that path.

| Found | Message |
|---|---|
| both `field` and `expression`, or neither | give `field` or `expression`, exactly one |
| `where:` or an expression without `name:` | `name` is required with `where` or an expression: write one that says what the index is for |
| `order`, `nulls` or `opclass` in a unique's key | a unique key is a column or `{ expression }`: 'order' changes nothing about uniqueness. For an ordered read add an `indexes:` entry |
| `order` / `nulls` on gin | a gin index keeps no order: remove 'order', or remove 'using: gin' |
| a method or option the database lacks | SQLite has no 'gin' index (it has btree): remove 'using: gin' |
| an unknown column | 'labls' is not a column of 'invoices'. Columns: … (today's text) |
| the tenant column in a prefixed entry | it is put in front automatically: remove it (today's text). With `tenant: false` an index may list it; a unique may not: it is then per tenant, so remove both |
| `tenant: false` with nothing to opt out of | 'invoice' is not tenant_scoped: remove 'tenant: false' (on gin: a gin index never carries the tenant column) |
| `natural_key` with `tenant: false`, or with an expression | the upsert matches on the natural key, so a global one would update another tenant's row: remove one of the two; it matches on columns: list columns |
| `nulls_not_distinct: true` with an expression | cannot be combined: drizzle-orm 1.0.0-rc.4 can't print it on an expression |
| a snake_case word that is no column | 'paid_att' at offset 23 is not a column of the table. Columns: …. If it is something else, put it in double quotes |
| a column's TypeScript name | 'paidAt' at offset 0 is the TypeScript name of the column 'paid_at': write paid_at |
| a text naming no column of the table | names no column of 'invoices': write one unquoted, without the table in front. Columns: … |
| an expression that is only a column | it is only a column. Write the column itself: number |
| unbalanced parentheses | ')' at offset 12 closes nothing; '(' at offset 5 is never closed |
| a `name:` or `opclass:` that is no identifier | must be a lowercase snake_case identifier (a name: at most 63 characters) |
| two indexes with the same keys, method and `where:` | indexes[1] and field 'due_at' (index: true) are the same index: declare it once |
| two constraints of a table with one name; a name over 63 bytes | today's texts, plus "or give the entry a `name:`", only for an entry that has the key |
| one index name on two entities, or an index named like a table | 'invoice' (indexes[1]) and 'receipt' (indexes[0]) both name an index 'due_idx'. A database has one list of index names for all its tables: give one of them another name |
| a `checks:` name ending in `_match_check` | that ending is codegen's own, for a reference's `match:` rule: choose another name |
| `min` / `max` beside `choices:`, on another type, or on a reference's key | 'min' does not apply to an enum field ('choices:'): remove 'min'; 'min' can only be used with type 'integer' or 'decimal' |
| `min` above `max`; an integer's bound that is fractional or outside a Postgres integer; any bound of 2^53 or more | no value could satisfy both; must be a whole number from -2147483648 to 2147483647; can't be held exactly: write it as a `checks:` entry |
| `default:` or `example:` outside the range | 'default' 120 is above 'max' 100 |

**The word rule.** A word with an underscore must be a column, unless it is followed by `(`, `.` or `'`, follows `.`, `::` or
`AS` (a word there is a type, so `CAST(x AS date)` now works beside a `date` column), or is one of SQL's own (`current_date`,
`current_user`, `session_user` and their six siblings). It runs on every `where:` (a unique's too, from part 1), expressions
and `checks:`. It accepts, each with a test: `CURRENT_DATE`, `x::my_type`, `CAST(x AS my_type)`, `interval '1 day'`,
`"ucs_basic"`, `now()`. A child's message adds that a rule over the base's columns goes on the base.

**Index names** are checked over the whole set, in `src/parser/validate-index-names.ts` beside `validate-parts.ts`: Postgres
stops on the second (42P07), and SQLite's `IF NOT EXISTS` skips it without a word. It reads every plain index's name and
every name written on a unique; a unique's default name, which IDENT-1 changes, joins in part 2.

## A refused CHECK is a 422

`runtime/db-constraint-errors.ts` reads SQLSTATE 23514 too. A range's or a `checks:` entry's gets its siblings' body:

```json
{ "statusCode": 422, "error": "Unprocessable Entity", "code": "check_violation", "fields": "",
  "constraint": "invoices_paid_has_a_date", "message": "The change would leave a row that breaks the rule invoices_paid_has_a_date." }
```

- `fields` is empty: Postgres names no column. Its `detail` holds the whole row, so it is never repeated.
- **Codegen's own `match:` CHECK is not a rule the caller broke.** A nullable `match:` key naming a row that doesn't exist
  derives NULL, and Postgres raises 23514 there. It answers as what it is, `foreign_key_violation` with the reference's
  field. To name the field the constraint is renamed `<table>_<key column>_match_check` (it held the relationship's name).
- **Ours, not theirs, so still a crash:** a 23514 with no constraint name, or on a runtime table (events, jobs).
- `runtime/commands.ts` gains the refusal `check-violation` ("change the request so that no row breaks the rule it names"),
  so Nest, Hono and commands answer the same. An out-of-range value in a request is still a 400: the DTO checks it first.
- **A delete can break a rule too**, by clearing a referring row's key (`on_delete: set_null`), so the message doesn't blame
  the values sent, and every delete's API docs list the 422. Create and update name `check_violation` only on an entity
  that has a range or a check, or whose family base has one.
- **Part 2:** a unique over an expression makes Postgres send `Key (tenant_id, lower(number::text))=…`. Today's reader would
  call the field `lower(number::text)`; it will name the column for `fn(col)` or `fn(col::type)` and leave any other out.
  The refusal's "or update the row that has it" goes for a global unique: another tenant may hold that row.

## Ranges

- `>= min AND <= max`, whichever are declared, in the database and both DTOs. As in any CHECK, a NULL passes, and a soft-deleted
  row is checked like any other. An integer prints `z.number().int().min(0).max(23)`; a decimal `z.coerce.string().refine((v)
  => /^-?\d+(\.\d+)?(e[+-]?\d{1,3})?$/i.test(v) && globalThis.Number(v) >= 0 && globalThis.Number(v) <= 100, { error: 'must
  be a number from 0 to 100' }).meta({ description: 'A number from 0 to 100.' })`: the API docs drop a refinement.
- **Decimals stay strings; only the comparison is a float.** Rounding never reorders two numbers, so a valid value is never
  refused (151,540 valid values within 1e-14 of a bound: 0 refused). A value past the bound by less than a float can tell
  passes the DTO, and the exact CHECK refuses it with the 422.
- **What the DTO passes, the database takes.** A ranged decimal reads as a number: with an exponent (`0.0000005` arrives as
  `5e-7`), without `0x10` or `Infinity`, which Postgres would store. A ranged integer with one bound gets the column's own
  limit as the other: `.max(2147483647)`. "Greater than 0" on a decimal is a `checks:` entry, `sql: "rate > 0"`.
- The derived example is 1 or `'10.00'`, or the nearer bound. On SQLite a decimal's range reads `CAST(<col> AS REAL)`; an
  author's own text is copied, so they write that cast.

## Tests, each able to fail on its own subject

- **Facts as data:** prefix per method, `tenant: false`, names, a child's tenant column; `facts-are-data.test.ts` covers them.
- **Text:** each key form, method and predicate, on both databases, Drizzle and DDL. **Refusals:** one test per row above.
- **Goldens:** a new baseline entity `invoice` with every form both databases have. It also goes through the SQLite DDL golden
  and its parity gate against drizzle-kit. Of the existing entities only `deal_state` moves: its `probability_default` has
  `min: 0, max: 100`, ignored until now. Part 2 adds the two uniques.
- **A reference's key** in `indexes:` and in `unique_indexes:`, not declared under `fields:`. **The `sql` import** on an entity
  whose only SQL text is a partial index's.
- **Real Postgres** (`test/scaffold/tests/declared-ddl.test.ts`, an `invoice` that adds gin, `opclass` and `nulls`):
  - the definitions read back are the expected ones; a second `push` and a second `generate` change nothing;
  - `ORDER BY issued_at DESC` under one tenant and customer plans without a sort (a bare `.desc()` fails here);
  - each CHECK refuses the row that breaks it, and over HTTP that is the 422 body above; out of range is a 400;
  - a nullable `match:` key naming no row is a 422 `foreign_key_violation` with its field;
  - part 2: two tenants can't share `share_slug` (409) and can share a number; one tenant can't hold `A1` and `a1`, and that
    409's `fields` is `tenantId,number`; two tenants' `meeting` children can hold one value of a unique field.
- **Both HTTP layers:** the parity gate's `account` gains a check, and both apps must answer the same 422.

## Calls taken, with the alternative

1. **`min` / `max` reach the database by default**, not by a `db: true` opt-in. Cost, both in the changelog: a project that
   already wrote them gets a constraint in its next migration, which fails while a row breaks it; and a synced row skips the
   DTO, so an out-of-range value from a provider now fails that record (the run goes on).
2. **A btree index gets the tenant column by default**, because every scoped read filters on it; `tenant: false` opts out.
3. **A child's uniques become per tenant** (probe 7, part 2). The alternative is a separate bug fix.
4. **The word rule covers snake_case words only.** `statsu` could be a keyword, so the database refuses that one; a keyword
   list would refuse valid SQL it had not heard of.
5. **`tenant: false` prints a comment on the constraint, not a warning on every run** (part 2). #820 asked for a loud message.

## Left out (besides #785, #787 and #788)

- `NOT VALID`, `CONCURRENTLY`: one-time steps, written in the migration. Other index methods, `INCLUDE`, storage parameters,
  exclusion constraints: no model needs one yet. Turning a `checks:` text into Zod: raw SQL can't be translated.
- Junctions keep refusing `min` / `max`, now because "a junction prints no CHECK". Nothing is built for `relationship:` files.
- A decimal or integer with no range still takes any string, or a number past int4, as today. Worth its own issue.

**Docs to update:** `yaml-reference.md`, the entity JSON schema, `CHANGELOG.md`, `CLAUDE.md`'s constraint, inheritance and 4xx
paragraphs; in part 2 a dated ADR-042 note on §5(c), after IDENT-1's. New shipped modules join `package.json` `files`.
