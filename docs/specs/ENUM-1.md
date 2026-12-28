# ENUM-1: a list of choices that can change

**Status:** built, the subsystems' tables and the push included. **Revises:** JOB-1's standing rule ("closed value sets always use `pgEnum`"), RFC-0006 (the kind's
type), LADDER-1 (`children_add_choices` no longer decides how a column is stored).

## The fault

An `enum` field is a Postgres enum type today. drizzle-kit changes such a type in two ways, and Postgres refuses both beside a rule that names the column:

- **Adding** is `ALTER TYPE … ADD VALUE`. Postgres won't use the new value in the transaction that adds it (`55P04`), and Drizzle's `migrate` runs every
  waiting migration in one transaction. So a new kind with its table fails, and so does a new choice that a check, a partial index or a default names.
- **Removing or reordering** makes the type again by way of `text`, and leaves the checks, partial indexes and kind keys standing on the column (`42883`, `42804`).

`drizzle-kit push` takes the additions, so development hides it until the deploy.

## The pick, and what the trials say

Every `enum` column becomes `text` with a named check, as SQLite's already is:

```ts
status: text('status', { enum: ['draft', 'sent', 'paid'] }).notNull().default('draft'),
// …
check('invoices_status_in', sql`${tCols.status} IN ('draft', 'sent', 'paid')`),
// an array: sql`${tCols.labels} <@ ARRAY['red', 'blue']::text[]`
```

**It holds for migrations. Alone, it breaks three other things that work today,** so it is only right together with the mends below.

Run on Postgres 16.13 with drizzle-kit and drizzle-orm 1.0.0-rc.5, `generate` then `migrate`, rows in every table. "Today" is the generator's own output; "text" is that
output with the enum columns rewritten by a script. After each change a right row was tried, a wrong one, and a second `generate`, which had to find nothing.

| Change | Beside it | Today | Text |
|---|---|---|---|
| add a choice | nothing; a check, partial index, partial unique or default that names old choices; `choices_of:`; an array | works | works |
| add a choice | a check, partial index, partial unique or default that names the **new** one | **fails**, 55P04 (all 4) | works |
| remove a choice, or reorder | nothing; a default; `choices_of:` | works | works |
| remove a choice, or reorder | a check, a partial index, a partial unique | **fails**, 42883 (all 6) | works |
| remove a choice | an array | works | works |
| remove a choice that a row holds | nothing | refused, 22P02 | refused, 23514 |
| add a kind with its table | rows; a `match:` on the kind | **fails**, 55P04 (both) | works |
| add a kind without a table | rows | works | works |
| remove a kind, or reorder the kinds | a `match:` on the kind | **fails**, 42804 (both) | works |
| two waiting, one `migrate` | a choice, then a check on it; a kind, then its table; two kinds with tables | **fails**, 55P04 (all 3) | works |
| rename a choice rows hold, as drizzle-kit writes it | nothing; a check, a partial index, a partial unique, a default, `choices_of:` | **fails** (all 6) | **fails**, 23514 (all 6) |
| rename a kind, as drizzle-kit writes it | a `match:` on the kind | **fails**, 42804 | **fails**, 23514 |
| rename a choice, edited by hand | the same | works, 1 line | works: an `UPDATE` per table, and each check cut in two |
| rename a kind, edited by hand | a `match:` on the kind | works, 1 line | works: 7 lines and 3 checks cut in two; 1 line and the 3 cuts with mend 4 |
| two enums that get one name; an enum named like a table | | **fails** (both) | works |

Without the renames that is 32 changes: today 17 fail, in text none.

**A rename is worse in text.** Today a person replaces the file with `ALTER TYPE "invoice_status" RENAME VALUE 'sent' TO 'issued'`, and every table, check, index and
default follows. In text the rows are updated, between the two halves of a statement that drizzle-kit writes as one:

```sql
ALTER TABLE "invoices" DROP CONSTRAINT "invoices_status_in";            -- and each check that names the old choice
UPDATE "invoices" SET "status" = 'issued' WHERE "status" = 'sent';      -- and each table with `choices_of:` on it
ALTER TABLE "invoices" ADD CONSTRAINT "invoices_status_in" CHECK ("status" IN ('draft', 'issued', 'paid'));
```

Forgotten, it fails loudly at `migrate` when a row holds the old value. Neither form knows a rename from a removal and an addition.

## What it breaks, and the mends

1. **`push` doesn't see a changed check.** drizzle-kit leaves changed checks out of a push on purpose. After adding a choice it says "No changes detected", exits 0, and
   the database refuses the new choice (`23514`). Today it is taken. `codegen dev up` and Studio push, so every new choice would meet this.
   **Mend (as built):** `codegen project database --push` (DATABASE-1), the one way to push and what both of them run, replaces each changed check *after* a push that
   worked (`src/cli/shared/check-swap.ts`). `drizzle-kit export --output json` gives the schema's `CREATE` statements; the types and tables without a schema are made as
   temporary ones (`SET LOCAL search_path = pg_temp, <as it was>`) in a transaction that is always rolled back, and `pg_get_constraintdef` prints both sides. Nothing of
   ours reads SQL. A check the database holds under the same table and name with another text is replaced in one statement, `DROP CONSTRAINT n, ADD CONSTRAINT n …`.
   A row that refuses it leaves the old one standing; the others are still replaced, and the push fails (exit 1, `--json` `checksLeft`) naming the check, how many rows
   and the query that lists them. A table that can't be made (a role without the TEMPORARY right) fails the same way where the database has a check on it.
   This also ends the known gap for `checks:` and ranges, not the one for indexes. A table in a schema of its own is not compared.
   *Why not as first written* (drop every check, then push, which puts them back): a push that stops halfway would leave none.
   *Naming the check after its values doesn't work either:* drizzle-kit then stops and asks "renamed or created?", in `push` and in `generate`.
2. **A rule that names a choice that isn't there is taken.** `status <> 'piad'`, or a partial unique that still says `sent` after `sent` is gone: the type refuses both, text
   takes both, and the unique guards nothing from then on. The generator doesn't look today.
   **Mend:** it refuses a literal compared with an enum column that isn't one of its choices, in `checks:` and in an index's `where:`. A 15-line try over the generator's own tokens found
   `=`, `<>`, `IN`, `IS DISTINCT FROM` and `'x' = status`, and accused no right rule. It misses `CASE status WHEN 'x'` and `lower(status) = 'x'`.
3. **A missing parent gets the wrong answer.** A write that names a parent that isn't there fills the matched kind with `''` (`ANY_VALUE`, `runtime/base-classes/inheritance.ts:509`). The check is
   asked before the key, so the caller hears "breaks the rule tags_kind_in" and not "documentId does not name a documents row". **Mend:** the first choice in place of `''`; Drizzle keeps the list
   on a text column. Run: the right answer is back.
4. **Renaming a kind meets its own keys** (`23503`): neither table can change first. **Mend:** `ON UPDATE CASCADE` on the keys that carry a kind. Then one `UPDATE` of the base moves
   its children and its matched rows. Run. A raw change of a row's kind is still refused, by the child's own check (`23514`).

`ON UPDATE CASCADE` covers the whole composite key. Where the tenant stands beside a kind (a `match:` between two tenant-scoped
entities), a parent moved to another tenant by hand now takes those rows along, where it was refused before. No generated write
changes a tenant. The family's own tenant key is unchanged (`NO ACTION` on update).

## What an app sees change

| | Today | Text |
|---|---|---|
| a wrong value over HTTP | 400, from the DTO | the same |
| a wrong value past the DTO (a sink, a job, a service call) | `22P02`, a 500 | `23514`, a 422 `check_violation` that names the rule |
| a raw SQL filter on a choice that isn't there | `22P02` | no rows |
| `ORDER BY status` | the declared order | the alphabet |
| `<field>Enum` constants, `<entity>.enums.ts` | exported | gone; the values are `invoices.status.enumValues` |
| the TypeScript type of the column | the union | the same |

I found nothing in the generator, the templates or the runtime that orders by an enum. An app's own `sort` or raw `ORDER BY` might.

**Cost,** 500,000 rows, one machine, so an order of size only: table 33 against 34 MB, its index the same; inserts within the noise; a full scan 32 against 41 ms; a sort 65 against 115 ms. Adding a
choice holds the table for 49 ms against 13 (it reads every row, so about 0.1 s a million). Renaming a choice that a quarter of the rows hold: 961 ms against 5.

**An existing app's first migration** has the old fault once more. With no rule on an enum column it applies as written. With a family, a `match:` and rules it fails (`42804` is where it stopped): the checks, partial indexes and kind keys on
those columns are dropped by hand at the top of the file and put back at its end. Run both ways; rows kept, no type left, and `generate` then finds nothing.

## What reads the type

| Place | Change |
|---|---|
| `src/targets/drizzle/postgres/columns.ts:105-126` | the enum branch goes; `text(…, { enum })` stays |
| `src/targets/sqlite/checks.ts:37` | its enum check becomes a constraint fact both databases print; an array's is new, for Postgres |
| `src/derived/columns/fields.ts:74-103`, `types.ts:12-73` | `enumName`, `enumDbName`, `enumImport` go |
| `templates/entity/new/backend/enums.ejs.t`, `entity.ejs.t:28-32`, `src/config/module-tree.ts:49,82` | the leaf enum files go |
| `entity-locals.js:1023-1036, 2256-2313, 2660-2720`, `_shared/inheritance.mjs:68-107, 262` | the enum's import and its owner go; the choices stay |
| `src/derived/api/names.ts:39` (`enumTypeNames`) | goes, and with it both name clashes |
| `src/schema/inheritance.ts:165-183` (`choicesAreText`, `ownChoicesAreText`, `stored_as_text`) | go. `children_add_choices` stays, only for what it says: children bring their kinds |
| `src/parser/validate-inheritance.ts:182` | stays: two matched columns must share one list, now our rule and not Postgres's |
| `templates/junction/new/entity.ejs.t:26-40`, `prompt.js:85-87` | the role and the payload enums, the same way |
| `runtime/base-classes/inheritance.ts:509-600` | mend 3; the enum row goes |
| `runtime/subsystems/integration/integration-audit.schema.ts:65-116` and its template twin; `bridge/bridge-delivery.schema.ts:63` | six more types. The bridge's has a partial index over it (`:127`), so today's fault waits there too |
| the push of `src/cli/commands/project-database.ts` (DATABASE-1), which `dev up` and Studio run | mend 1 |

**Read, and nothing to change:** the browser's row types (from the YAML, `emit-rows.ts:65`), a feed's `where` (it holds scope columns only) and its parsers (dates only), the semantic model (a type of its own,
`build-model.ts:58`), the integration sinks, upserts, casts, the DTOs. **Already text with a check:** the jobs engine (`packages/jobs/src/postgres/tables.ts:558`), the custom field tables, SQLite.

The enum columns codegen adds for custom fields are `enum` columns like any other, and get their checks too.

**Names.** `<table>_<column>_in`, SQLite's. A check's name only has to be free on its table. One over 63 bytes is shortened as `uniqueTargetName` does. A child's own kind gets none: `= 'note'` holds it.

## For and against the standing rule

- **For `pgEnum`:** the database knows the choices wherever they are written, not only in a stored row; a rename is one line; a declared order.
- **For text:** adding a kind or a choice is the common change, and it can fail at deploy today. JOB-1's reason was refusing typos; the check does that for every stored value.
  The jobs engine that replaced JOB-1's tables already does it this way.

**Next best, if the rule stays:** only discriminators, and what matches them, as text. By the table above that mends 6 of the 17 and leaves the 11 on ordinary choices. It needs all four mends all the same. (Read off the table; no run of its own.)

## Steps

Above the database file's step (DATABASE-1), whose push mend 1 changes.

1. **The column and its check** (large: the renderers, the entity and junction templates, 46 golden, fixture and test files that hold an enum type), **with all four mends in the same release** (each small). Without them it is a step back.
2. **The six subsystem types** (small; two copies of one file).
3. **Pages** (small): the rename recipe and the first migration in `docs/consumer/drizzle.md`; `yaml-reference.md` 209, 231, 602-605, 667-695, 864; JOB-1's rule.

Tests that can fail on their own subject: the table above as a Postgres test over the generator's real output, with today's 17 as its cases; a push after a new choice; a rule with a misspelt choice; a missing parent.

## Open calls

| Call | Default taken | The other way |
|---|---|---|
| JOB-1's rule | flips: closed lists are text with a named check | stays; the next best above |
| a rule with an unknown choice | refused | a warning, if raw SQL we can't read proves common |
| the kind keys | `ON UPDATE CASCADE` | leave them, and document the 7 lines |
| a matched column's own check | kept: an empty key holds nothing | left out where the key can't be empty; one check fewer to swap for each new kind |
| `drizzle-kit push` run by hand, as `project init` advises | `codegen project database --push`, which `project init` advises since DATABASE-1: no new command | none needed |
| the declared order | not kept | a sort that lists the choices, when an app asks |

## Run, and only read

- **Run:** everything in the trial table, the four mends on their own, the cost, the first migration, a renamed field (as many questions as today: two).
- **Only read:** the "nothing to change" list. No live feed was run against Electric, and the package that runs the semantic model's queries wasn't opened.
- **Not tried:** the mends together in the generator, a choice with an apostrophe in text (today it breaks the generated file), SQLite, another Postgres than 16.
