# Drizzle in a generated project

`@pattern-stack/codegen` targets the **Drizzle 1.0 line**. `drizzle-orm` is a
**peer dependency** (`>=1.0.0-rc.5 <1.0.0-rc.6`: rc.5 and nothing else), not a bundled
dependency: the generated code and the package's runtime base classes must
compile against **one** `drizzle-orm` copy, or TypeScript treats their
`PgTable` values as unrelated types. See
[CONSUMER-SETUP.md](../CONSUMER-SETUP.md#troubleshooting).

Install both halves yourself:

```bash
bun add drizzle-orm@1.0.0-rc.5
bun add -D drizzle-kit@1.0.0-rc.5
```

**Write the exact version, with no `^`,** and move the two together. npm adds a caret unless you say `--save-exact`. `^1.0.0-rc.5` doesn't give
you rc.5: bun, and npm on its own, take `1.0.0-rc.5-ab785fc`, a test build that Drizzle published ten weeks before rc.5 and that sorts above every `rc.N`.
Later it takes `1.0.0`. `codegen dev up` says so when another version than codegen's is installed.

An app on an earlier release candidate: see [Moving up from an earlier release candidate](#moving-up-from-an-earlier-release-candidate).

## The client

`codegen project init` emits `database.module.ts` with the 1.0 constructor and
the **generated relations manifest**:

```ts
import { drizzle, type NodePgDatabase } from 'drizzle-orm/node-postgres';
import { Pool } from 'pg';
import { scopedClient } from '@pattern-stack/codegen/runtime/base-classes/scoped-client';
import { relations, SCOPES } from '../../generated/relations'; // <paths.generated>/relations.ts

export type DrizzleDB = NodePgDatabase<typeof relations>;

// …
return scopedClient(drizzle({ client: pool, relations }), SCOPES);
```

`runtime: vendored` imports `scopedClient` from `../base-classes/scoped-client`; under `wiring: pattern-stack` the same
call is in `src/database.ts`. `scopedClient` returns the type it is given, so everything below types as Drizzle's own.

Two things changed from the 0.x form:

| 0.x | 1.0 |
|---|---|
| `drizzle(pool, { schema })` | `drizzle({ client: pool, relations })` |
| `ReturnType<typeof drizzle<typeof schema>>` | `NodePgDatabase<typeof relations>` |

`schema` was **removed** from the pg config type
(`DrizzlePgConfig = Omit<DrizzleConfig, 'schema'>`), not renamed. The generic
slot on `NodePgDatabase` is now the *relations manifest*
(`NodePgDatabase<TRelations extends AnyRelations = EmptyRelations>`), which is
what `defineRelations()` produces.

## The relations manifest

Codegen owns `<paths.generated>/relations.ts` (REL-1, ADR-044). It is one
`defineRelations()` call over every entity's relationships, regenerated from the
YAML on every `codegen entity new`; never edit it. Passing it to `drizzle()` is
what makes `db.query.<table>.findMany({ with: … })` resolve and type end to end.
Leave it out and `db.query` has no relations to follow: `with:` neither type-checks nor resolves.

Generated repositories already go through it: their typed includes (REL-2,
`api.includes`) are RQBv2 `with:` trees over this manifest.

**Scoping: the root and every hop.** Each relation in the manifest carries its target's scope guards (tenant, user,
soft delete, a part's owner), so every hop is scoped however you reach it. `scopedClient` puts the same guards on the
**root** of every `db.query.<table>` read, on the client and in every transaction it hands out. So a hand-written
`db.query.<table>.findMany({ with: … })` returns what a generated repository would. With no requester, a read of a
tenant-scoped table throws.

It covers `db.query` only. For `db.select()`, `db.$count()`, `db.execute()` and writes, AND `inScope.<table>(table, owner)`
from the manifest into the statement. `unscopedClient(db, reason)` is the way out. The rules, with examples, are in the
`entities` consumer skill, "Reading outside a repository"; the design is `docs/specs/SCOPE-1.md`.

Nothing else in a generated project reads the table schema object: repositories
import their table directly. The `src/generated/schema.ts` barrel exists for
drizzle-kit and for code that imports tables by name. It re-exports two files:
`entities-schema.ts`, which the manifest is built over, and `subsystems-schema.ts`,
every installed subsystem's tables. The manifest doesn't read the second, so a
subsystem's table is not on `db.query`: it has no scope there.

## drizzle-kit

Keep the rows with migrations, or push to a development database whose rows don't matter. The everyday order of a
migration is in [CONSUMER-SETUP](../CONSUMER-SETUP.md#migrations). This section has the cases around it.

`drizzle-kit generate` writes what the schema files say: tables, columns, indexes, uniques, checks, foreign keys (the
composite ones too), and a `pgSequence` or `pgPolicy(…).link(table)` you declare in a file the config's `schema` reads
(a linked policy brings `ENABLE ROW LEVEL SECURITY`). What no Drizzle text says is in
[`database.sql`](#what-the-schema-cant-say).

`drizzle-kit migrate` runs every pending migration **in one transaction**. One statement that is refused undoes all of
them, and it exits 1. It has no command that takes a migration back.

### A renamed table or column

`generate` can't tell a rename from a new column and a dropped one, so it asks. In a terminal it prints "Is
orders.heading column created or renamed from another column?": choose with the arrow keys. **"rename" keeps the values.**
"create" writes `ADD COLUMN` and `DROP COLUMN`. After a rename, answer "rename" too for a unique that only got another
name: a foreign key may need it.

With no terminal (CI, a script) it writes nothing, exits 2 and prints the answers it takes:

```bash
bunx drizzle-kit generate --hints '[{"type":"rename","kind":"column","from":["public","orders","title"],"to":["public","orders","heading"]}]'
```

### Renaming a choice

A choice is `text` held by a CHECK, so adding or removing one needs nothing by hand. A rename does: drizzle-kit can't tell it
from a removal and an addition, and writes each CHECK as one drop and add, which the rows that hold the old value refuse.
Put an `UPDATE` between the two, in the migration:

```sql
ALTER TABLE "invoices" DROP CONSTRAINT "invoices_status_in";            -- and each CHECK that names the old choice
UPDATE "invoices" SET "status" = 'issued' WHERE "status" = 'sent';      -- and each table with `choices_of:` on it
ALTER TABLE "invoices" ADD CONSTRAINT "invoices_status_in" CHECK ("status" IN ('draft', 'issued', 'paid'));
```

A partial index or default that names the old choice is changed by the same migration. For a family's kind, one `UPDATE` of the
base row moves the rows that copy it (their keys are `ON UPDATE CASCADE`); drop the CHECKs on all of them first. Under a push,
do the same by hand: drop the CHECK, update the rows, push.

A row that copies the kind from **two** parents (a participant matched to its communication and to its role) can't follow one
of them alone: the other parent's key refuses it (`23503`), whichever goes first. Update both parents in ONE statement:

```sql
WITH a AS (UPDATE "communications" SET "kind" = 'call' WHERE "kind" = 'meeting')
UPDATE "communication_participant_roles" SET "kind" = 'call' WHERE "kind" = 'meeting';
```

The same goes for a row whose `match:` copies a choice that isn't a kind: its key doesn't follow, so update the parent and the
row that copies it in one statement.

The other price: `ORDER BY` a choice is alphabetical. To keep an order, list it in the query.

### An existing app's first migration from enum types

With no rule on an enum column, the migration applies as written. With a family, a `match:`, or a CHECK or partial index that
names a choice, Postgres refuses to change the type under them (`42804`, `42883`). At the top of the generated file drop
those CHECKs, partial indexes and kind keys, and add them again at its end. Where the file drops one of them itself, move that
drop to the top instead: a child's kind key is replaced there anyway, to become `ON UPDATE CASCADE`. The rows are kept, the
types go, and the next `generate` finds nothing. Under a push, drop them by hand first; the push puts them back.

A development database kept by `push` stops at the same place, before anything changed: drop the same keys, CHECKs and
partial indexes by hand and push again, or start the database anew.

### A change that rows refuse

**An entity with rows that becomes `tenant_scoped`, or gains a required field or reference,** needs a value in every row
that only you know. drizzle-kit writes one statement, `ADD COLUMN "tenant_id" uuid NOT NULL`, which every row refuses.
Edit the generated file before it has run anywhere: add the column without `NOT NULL`, fill it, then set it, all before
the statements that add the keys. Becoming `tenant_scoped` can also make `generate` ask whether a foreign key is new or
renamed (exit 2 with no terminal). Either answer writes a right key.

```sql
ALTER TABLE "notes" ADD COLUMN "tenant_id" uuid;--> statement-breakpoint
UPDATE "notes" SET "tenant_id" = (SELECT p."tenant_id" FROM "projects" p WHERE p."id" = "notes"."project_id");--> statement-breakpoint
ALTER TABLE "notes" ALTER COLUMN "tenant_id" SET NOT NULL;--> statement-breakpoint
```

### What the schema can't say

Today that is one thing: a reference with `on_delete: set_null` whose key also carries a tenant or a `match:` column.
Drizzle prints a key that empties both columns, and Postgres then refuses the parent's delete. When the project has one,
codegen writes `<paths.generated>/database.sql`. `generate` doesn't write it.

- **Put it in a migration of its own,** after the one that adds the key: `bunx drizzle-kit generate --custom --name
  database_steps`, then paste the whole file into the empty `migration.sql`. It then reaches every database that
  `migrate` reaches, a new one too. Every statement checks first, so running it again does nothing, and the next
  `generate` finds nothing. Its locks are held until every pending migration is done.
- **Or apply it in the deploy, after `migrate`:** `bunx codegen project database --apply`, or
  `psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f src/generated/database.sql`, as the role that owns the tables. `--apply`
  ends with the check. It needs no paste, but has to be there in every deploy.
- A push needs neither: `codegen project database --push` does these steps.

**`bunx codegen project database --check` ends a deploy** (`--database-url` when the shell has no `DATABASE_URL`). It only
reads. It asks that each entity's table and each installed subsystem's is there, that an entity's tenant column is NOT NULL, and that each foreign key of more
than one column is as generated, with the NOT NULL and CHECKs that keep a NULL out of it. It exits 1 and names what
isn't: a migration that never ran, or `database.sql` not applied.

- **It asks about nothing else:** not other columns, foreign keys of one column, uniques, indexes, `min:`, `max:` or
  `checks:` rules, nor a junction's table. A migration that never ran can pass it.
  `migrate`'s exit code is what says that the migrations ran. It does warn, with exit 0, when a required reference of one
  column can be NULL.
- **Run it where the YAML is,** for instance in the pipeline, not in an image that holds only the built app: it compares
  the database with the project's YAML, and with no entity files it fails and says that nothing was checked. It needs the
  same files and packages as generating does: the project's own pattern files, and what they import. It also stops when an
  entity was added or removed, or a tenant, a reference or a key in the YAML has changed, since `codegen entity new --all`
  last ran.
- **The app asks the same questions when it starts,** and needs no YAML or CLI for it: they are built into it. It logs one
  error line, `[database] not as generated: note.order (…)`, with the command. It never stops a start or fails a deploy;
  it asks once; and it says nothing when it can't reach the database, or in an app that doesn't import the generated
  modules.

### From a pushed database

Once, for a database that has only ever been pushed to. Commit first:

```bash
bunx drizzle-kit pull --init     # writes the database down as a first migration, marked as already run. Changes no table
rm drizzle/schema.ts drizzle/relations.ts   # pull writes them; codegen has its own
bunx drizzle-kit generate        # what your schema has that the database hasn't
```

- **Read what that `generate` writes.** With nothing changed since the push it may say "No schema changes". With a `min:`
  or `max:`, a `checks:` entry, an index with `where:`, or the events or jobs subsystem it writes a long migration instead,
  dozens of statements that drop constraints and indexes and make them again. Each `DROP CONSTRAINT` has its
  `ADD CONSTRAINT` of the same name on the same line, and each `DROP INDEX` its `CREATE INDEX`.
- **A drop with no such partner is real:** what was made by hand, and no file in `schema` names, goes. Tables, columns,
  defaults, indexes, constraints, views, unused enums, schemas, sequences, row security and policies. The list below has
  type changes too, which can cut stored values. An index or constraint made again with another definition isn't in it.

  ```bash
  f=$(ls -d drizzle/*/ | tail -1)migration.sql
  # indexes and constraints dropped and not made again
  comm -23 <(grep -oE 'DROP (INDEX|CONSTRAINT) "[^"]+"' $f | sed 's/^[^"]*//' | sort) \
    <(grep -oE '(INDEX|ADD CONSTRAINT) "[^"]+" (ON|CHECK|FOREIGN|UNIQUE|PRIMARY)' $f | sed 's/^[^"]*\("[^"]*"\).*/\1/' | sort)
  grep -E 'DROP (TABLE|COLUMN|DEFAULT|NOT NULL|IDENTITY|POLICY|SEQUENCE|TYPE|SCHEMA|VIEW|MATERIALIZED)|SET (DATA TYPE|DEFAULT)|DISABLE ROW LEVEL' $f
  ```

- **Functions, triggers and extensions aren't in the pulled migration.** A new database made from the migrations lacks them,
  and one that a statement needs (an index with `gin_trgm_ops`) stops it. Add them to the pulled `migration.sql`:
  `CREATE EXTENSION IF NOT EXISTS …;--> statement-breakpoint` at the top, functions and triggers at the end. The database
  you pulled has that migration marked as run, so it doesn't run it again.
- **`database.sql` isn't in the pulled migration,** which holds the plain keys. A new database made from the migrations
  needs it too: give it a migration of its own, as above.
- `pull --init` refuses a project that already has migrations.

### A second pushed database (staging, production)

On another database that was only ever pushed to, `migrate` exits 1 (it starts by creating what is there), and
`pull --init` is refused, since the project has migrations now. Give it the first one's record of the pulled migration.
`FIRST` is the URL of the database you ran `pull --init` on, `SECOND` the other one's.

This holds only where both have the same schema. See that they do:

```bash
pg_dump "$FIRST" --schema-only --no-owner --no-privileges -N drizzle | grep -v '^\\' | sed 's/,$//' | awk '/^CREATE TABLE/{t=$3} {print t, $0} /;$/{t=""}' | sort > first.txt
pg_dump "$SECOND" --schema-only --no-owner --no-privileges -N drizzle | grep -v '^\\' | sed 's/,$//' | awk '/^CREATE TABLE/{t=$3} {print t, $0} /;$/{t=""}' | sort > second.txt
diff first.txt second.txt     # must print nothing. The lines are sorted: column order doesn't matter
```

- A second that is behind: push it with the YAML you ran `pull --init` with
  (`DATABASE_URL="$SECOND" bunx codegen project database --push`), and compare again.
- Something made by hand in one only: make it in the other, or drop it.
- If the first has run more migrations since, the diff shows what they brought. Nothing else may differ.

Then, only on a database that has never run a migration. This replaces its list of them: on one that has run some, they
run again, data changes too (a backfill ran twice).

```bash
pg_dump "$FIRST" -n drizzle --clean --if-exists | psql "$SECOND"
psql "$SECOND" -v ON_ERROR_STOP=1 -c 'DELETE FROM drizzle.__drizzle_migrations WHERE id > (SELECT min(id) FROM drizzle.__drizzle_migrations)'
DATABASE_URL="$SECOND" bunx drizzle-kit migrate
```

A `pg_dump` newer than the server prints one error about `transaction_timeout`. It does no harm.

### In review and in CI

Read every `migration.sql` in review: drizzle-kit has no lint for a destructive change. Look for:

- **`SET DATA TYPE … USING`: a narrower type changes stored values, and `migrate` exits 0.** A lowered `max_length` writes
  `USING "title"::varchar(10)`, which cuts longer text. Count the longer rows first, on each database you keep:
  `SELECT count(*) FROM "orders" WHERE length("title") > 10;`. A decimal made an integer (`::integer`) is rounded.
- **`DROP COLUMN` and `DROP TABLE`: the values go.** A field you removed is a `DROP COLUMN`, written without a question.

In CI, on a clean checkout, with an empty database for the last two:

```bash
set -e                                  # each line must stop the job
bunx codegen entity new --all
bunx drizzle-kit check                  # exits 1 when two branches' migrations change the same thing
bunx drizzle-kit generate
test -z "$(git status --porcelain)"     # fails when generated code or a migration isn't committed
bunx drizzle-kit migrate                # every migration, from nothing
bunx codegen project database --check
```

At a rename, `generate` exits 2 and writes nothing, and every later line passes: a job that goes on is green. GitHub's
`run:` stops at the first failure; a script of your own needs the `set -e`.

`check` only warns, and exits 0, when the schema has a change with no migration: the `git status` line is what fails
then. (`generate --explain` exits 0 either way.)

**When `check` names two migrations from two branches,** delete the folders your branch added (its `database_steps` one
too) and generate again, then paste `database.sql` again, before it runs anywhere you keep; a database that already ran it
has to be reset. The `--fix-conflicts` it offers deletes both folders, the one that is already on your main branch too.

### Push

**Push with `codegen project database --push`, never with `drizzle-kit push` alone.** It runs the project's own
drizzle-kit (`bunx --no-install`, so install a kit that matches the ORM line) against the database `drizzle.config.ts`
names, and then does what the schema can't say ([`database.sql`](#what-the-schema-cant-say)). With no terminal drizzle-kit can't ask whether a renamed constraint is a new
one; the command answers that a constraint or an index is new, since it has no data in it, and that a unique over the same
columns under another name was renamed. Whether a column or a table was renamed is yours to say, so it stops, prints the
question and pushes nothing.

**A push drops what is in the database and not in the schema.** drizzle-kit asks before it drops a table, a column, a
materialized view or a schema with something in it, and drops the rest without a question. The command names what goes before
it pushes: constraints and indexes made by hand, defaults, views, unused enums, empty tables. It stops, and pushes nothing, at what can't
be put back from the schema and held data or guarded it: a sequence, a policy, row security, the count of a serial column that
changes into something else, the values of a column that becomes a generated one, and the values of a column whose type gets
narrower (a lower `max_length` cuts the text). To keep one, declare it in a file the config's
`schema` reads (`pgSequence`, `pgPolicy(…).link(table)`); to lose it, add `--allow-loss`. Functions, triggers, grants,
publications and replica identities stay.

**A changed CHECK or index is replaced after the push.** drizzle-kit leaves a CHECK whose rule changed (a choice, a `checks:`
entry, a range) as it was, and an index whose `where:`, order or expression changed under one name. The command compares each with the schema, by making the schema's tables as temporary ones that are rolled
back, and replaces the ones that differ, so the database's role needs the TEMPORARY right. If rows refuse a new rule, the old
one stays, everything else is pushed, and the command fails with the query that lists the rows, or for a unique the values
that several rows hold. Readers of the table wait while its index is built. A table in a schema of its own
is not compared.

**Rows that would refuse a key stop the push before anything is dropped.** drizzle-kit drops the old foreign keys before it adds
the new ones, so a refusal halfway would leave a table with neither. The command first looks for rows with no tenant, and for
references that name no row of their own tenant, and prints how many there are and the query that lists them. A tenant or a
required reference whose column isn't there yet is missing in every row: add the column without `NOT NULL`, fill it, then push.

```
Nothing was pushed. Rows in the database would refuse it, …
  - order.customer: 2 rows of orders, where customer_id names no row of customers with the same tenant_id
      SELECT c.* FROM "orders" c WHERE …;
      Make the row each one names, or give it a value the key accepts.
```

Do what it says and push again. `--allow-loss` doesn't get past it. A table or column that isn't there yet may only have been
renamed: rename it by hand then.

**A push that still fails halfway is not undone, but its foreign keys come back.** A unique, a changed type, a field made
required or a range (`min:` / `max:` in the YAML) can be refused when the old keys are already gone. The command read them
before the push, adds them back as they were, and says which. For one it can't, it prints the reason and what to run. CHECKs,
uniques and indexes that were dropped stay gone, and it names them. Fix what the push refused and push again. A push that takes
over five minutes is stopped and nothing is put back, because drizzle-kit may still be at work: it prints the keys that were there.
When it has ended, push again.

`codegen dev up` and Studio push the same way. `dev up` pushes to the Postgres it started, so `drizzle.config.ts` has to
read `DATABASE_URL`, and it doesn't start the app when the push failed.

### The config

`codegen project init` writes this `drizzle.config.ts` (once; it is yours after):

```ts
import { defineConfig } from 'drizzle-kit';
import { loadSettings } from '@pattern-stack/codegen/runtime/settings';

export default defineConfig({
  schema: './src/generated/schema.ts',
  out: './drizzle',
  dialect: 'postgresql',
  dbCredentials: {
    // Read when drizzle-kit connects, which `generate` never does. Unset, it refuses, naming the setting.
    get url() {
      return loadSettings({ database: { url: { env: 'DATABASE_URL', secret: true, format: 'string' } } }).database.url;
    },
  },
});
```

That one `schema` path holds every table: the entities', and each installed subsystem's
(`domain_events`, `job_runs`, …). After `codegen subsystem install events`, run `bunx
drizzle-kit generate`; there is nothing to wire. If it asks for `drizzle-kit up`, see
[Moving up from an earlier release candidate](#moving-up-from-an-earlier-release-candidate).

**Tables you wrote by hand need a place too:** list their file beside it
(`schema: ['./src/generated/schema.ts', './src/own-tables.ts']`), or point `schema` at a file of yours that exports both. A
table drizzle-kit no longer sees is one it drops: the next migration has the `DROP TABLE`, and it doesn't ask. Read every migration
before you apply it.

`codegen dev up` pushes to its own Postgres by name, whatever `DATABASE_URL` the shell or `.env` holds.

**The `generate` output layout changed.** Verified against `drizzle-kit@1.0.0-rc.5`:

```
drizzle/
  20260917225701_goofy_the_santerians/
    migration.sql
    snapshot.json
```

- One **directory per migration**, named `<timestamp>_<name>`, holding
  `migration.sql` and its `snapshot.json`. 0.x wrote `<timestamp>_<name>.sql`
  at the top level with snapshots under `meta/`.
- There is **no `meta/_journal.json`**. Ordering comes from each snapshot's
  `prevIds`.
- The snapshot format is `version: 9`, `dialect: "postgres"`. The first migration's snapshot holds the whole schema
  (`ddl`); each later one holds only what changed (`deltas`).

Codegen does not convert an existing 0.x migration folder, and does not intend
to: kit's own tooling owns that. If you have 0.x history, either keep it and
start the 1.0 folder fresh, or squash to a baseline — a decision about your
database, not about codegen.

## Moving up from an earlier release candidate

**Drizzle first and alone, then the new codegen: two commits, one deploy.** Codegen 0.37.1 takes rc.5 too, so the folder can say that `up` changed nothing
else. Its generated code type-checks with rc.5; no app was started on the two together. Don't deploy between the two commits: rc.5 alone doesn't keep the
app alive through a cut connection. From a codegen older than 0.37.1, take both in one step. The order matters:

```bash
# 1. With the OLD kit still installed: the folder must say what the database is.
bunx drizzle-kit generate   # "No schema changes", or commit and apply what it writes

# 2. The two Drizzle packages, with no ^ in package.json, and right after them the folder. Leave codegen as it is.
bun add --exact drizzle-orm@1.0.0-rc.5
bun add -D --exact drizzle-kit@1.0.0-rc.5
bunx drizzle-kit up         # rewrites every snapshot.json; no migration.sql changes

# 3. Before anything else generates.
bunx drizzle-kit generate   # must say "No schema changes, nothing to migrate"

# 4. Look at your own code now: the list below is about this step. Then commit the packages and the snapshots together.

# 5. Only now the new codegen. The app doesn't start on it until its code is generated again.
bun add @pattern-stack/codegen@latest
bunx codegen entity new --all     # with `runtime: vendored`, `codegen update` and a commit before it
bunx codegen junction new --all   # if you have junctions
bunx drizzle-kit generate         # only what this codegen release changes. Commit, and deploy both commits at once
```

- **If the new codegen is in already,** step 3 may write a migration: what this codegen release changes itself, a column in a subsystem's table for one. The changelog names each. It is no
  sign of a failed `up`.
- **Take the caret out of your own `package.json`.** With `"^1.0.0-rc.4"`, which these guides used to say, bun leaves you on the rc.4 in your lockfile, or takes a
  test build. Nothing says so until the new codegen is in: the range of 0.37.1 takes both. See the top of this page.
- **Without `drizzle-kit up` the next deploy fails.** `drizzle-kit migrate` stops with `snapshot.json is not of the latest version, please run
  "drizzle-kit up"`, and so do `generate` and `check`. The database isn't touched. The new codegen's `codegen dev up` and Studio warn of it.
- **There is no way back but git.** The old kit can't read the new snapshots ("unsupported version").
- **A branch that is still open** and brings a migration of the old kit: merge, run `up` again, and commit it. `up` leaves the folders that are
  converted alone.
- **`up` may refuse the folder, and then it changes nothing.** Try it before you merge the upgrade. Don't delete a migration that production has run, and don't reset a
  database, though the message may say so: `migrate` reads the SQL, and only the snapshots are in the way. Two cases, both tried:
  - *"a migration was deleted in the middle of the history":* put its folder back from git, and run `up` again.
  - *"Two migrations gave one name to two different entities":* two merged branches made the same column or table, not quite the same. Each of the old kit's
    `snapshot.json` files holds the whole schema and names the one before it in `prevIds`. Put them in one line: in the second branch's first snapshot, write the `id` of the first branch's last one as the only
    entry of `prevIds`; in the merge's, the `id` of the second branch's last one. Then `up`, and `generate` must say "No schema changes". No `migration.sql` is touched, so
    nothing runs again.
- A database that is migrated already runs nothing again.
- `push` and `export` don't read the folder. Neither does `migrate()` from `drizzle-orm/node-postgres/migrator`.

**With `withReplicas(…)`, every read goes to the primary now,** a generated repository's too. So a read right after a write is right, and your replicas stand idle: look at
the primary's load. For a read of your own that may be a little behind, say `db.$replica`.

**Look at what you wrote yourself, before the first commit (step 4).** These come with rc.5, not with the new codegen. Generated code is not affected by any of them:

- **A filter that is `undefined`, or an empty `AND: []` or `OR: []`, throws**, in `db.query.<table>` only: `where: { status: undefined }`, and a `where` that is itself
  `undefined`. Both used to mean no filter. Look where you build a filter list in code. Leave the key out, or write `EmptyFilter` from `drizzle-orm/relations`.
- **`where: { lines: {} }` no longer asks that there are any lines.** Write `where: { lines: true }`.
- **Raw SQL in a `where` or `orderBy` of a `db.query` read can't name an included relation**
  (`"lines"."r"`): the row is found first, and the relations are joined to it. With an include and a `limit`, or `findFirst`, an `orderBy` can't name an `extras` alias
  either ("column does not exist"): write the expression there again.
- **After a `leftJoin`, a nested object with a `sql` field in it is no longer `null` when nothing matched.** ``select({ c: { id: c.id, n: sql`coalesce(…)` } })`` gave `c: null`, and gives
  `c: { id: null, n: … }`. So `if (row.c)` turns true, with no error: test `row.c.id`.
- `orderBy: { id: 'ASC' }`, in capitals, throws. It used to sort descending.
- **A failed query's error no longer holds the parameters.** `paramsInErrors: true` on `drizzle({ … })` puts them back, and
  into your logs with them.

### Stay off rc.6 for now

Codegen doesn't support it: the peer range stops below it, and a package manager only warns of that. One change there says nothing when it goes wrong.

**A date from `db.execute(sql…)` is a `Date`,** where rc.5 gives Postgres's text. With the process in New York:

```ts
const { rows } = await db.execute<{ due: string; at: string }>(sql`select due, at from orders`); // a date, and a timestamp without a zone
// rc.5: { due: '2026-01-02', at: '2026-01-02 03:04:05.678901' }
// rc.6: { due: Date 2026-01-02T05:00:00.000Z, at: Date 2026-01-02T08:04:05.678Z }
```

- A `timestamp` without a time zone, and a `date`, are read as local time, so here both are five hours off. Microseconds are lost. An interval and an array of
  dates are objects too.
- TypeScript says nothing: the type on the call is yours.
- `select due::text, at::text` gives the text on both. A `sql` field in `db.select({ … })` is text on both.

rc.6's kit also has another snapshot format, which rc.5's can't read.
