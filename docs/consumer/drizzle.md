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

**A push is for a development database. Where you want to keep the rows, migrate:**

```bash
bunx drizzle-kit pull --init     # once, if the database has only ever been pushed to: writes it down as a migration already run
bunx codegen entity new --all    # the upgrade, or your YAML change
bunx drizzle-kit generate        # answer "create" for a constraint; read the SQL (after you renamed a table or a column,
                                 # "rename" for the unique that only got another name: a foreign key may need it)
bunx drizzle-kit migrate         # one transaction: a migration that a row refuses is undone whole
bunx codegen project database --apply    # what the schema can't say
bunx codegen project database --check
```

**An entity with rows that becomes `tenant_scoped`, or gains a required reference,** needs a value in every row that only you know.
drizzle-kit writes one statement, `ADD COLUMN "tenant_id" uuid NOT NULL`, which every row refuses. Edit the generated file: add the
column without `NOT NULL`, fill it, then set it, all before the statements that add the keys:

```sql
ALTER TABLE "notes" ADD COLUMN "tenant_id" uuid;--> statement-breakpoint
UPDATE "notes" SET "tenant_id" = (SELECT p."tenant_id" FROM "projects" p WHERE p."id" = "notes"."project_id");--> statement-breakpoint
ALTER TABLE "notes" ALTER COLUMN "tenant_id" SET NOT NULL;--> statement-breakpoint
```

`pull` also writes a `schema.ts` and a `relations.ts` beside the migrations; delete both, codegen has its own. (With Atlas, see
"Atlas migration workflow" in [CONSUMER-SETUP](../CONSUMER-SETUP.md).)

**Push with `codegen project database --push`, never with `drizzle-kit push` alone.** It runs the project's own
drizzle-kit (`bunx --no-install`, so install a kit that matches the ORM line) against the database `drizzle.config.ts`
names, and then does what the schema can't say (`<generated>/database.sql`: see "Atlas migration workflow" in
[CONSUMER-SETUP](../CONSUMER-SETUP.md)). With no terminal drizzle-kit can't ask whether a renamed constraint is a new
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
read `DATABASE_URL`, and it doesn't start the app when the push failed. Migrations are yours to write and run.

`defineConfig` is unchanged. `codegen project init` writes this `drizzle.config.ts` (once; it is yours after):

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
