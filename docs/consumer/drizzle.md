# Drizzle in a generated project

`@pattern-stack/codegen` targets the **Drizzle 1.0 line**. `drizzle-orm` is a
**peer dependency** (`^1.0.0-rc.4`, which admits GA `1.0.0`), not a bundled
dependency: the generated code and the package's runtime base classes must
compile against **one** `drizzle-orm` copy, or TypeScript treats their
`PgTable` values as unrelated types. See
[CONSUMER-SETUP.md](../CONSUMER-SETUP.md#troubleshooting).

Install both halves yourself:

```bash
bun add drizzle-orm@1.0.0-rc.4
bun add -D drizzle-kit@1.0.0-rc.4
```

Pin **exactly** while the line is in prerelease. Codegen's own harnesses do.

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

Codegen never runs drizzle-kit except `codegen dev`, which shells
`drizzle-kit push` when a `drizzle.config.ts` is present. It runs the project's own
drizzle-kit (`bunx --no-install`), so install a kit that matches the ORM line.
Migrations are yours.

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
drizzle-kit generate`; there is nothing to wire.

**Tables you wrote by hand need a place too:** list their file beside it
(`schema: ['./src/generated/schema.ts', './src/own-tables.ts']`), or point `schema` at a file of yours that exports both. A
table drizzle-kit no longer sees is one it drops: the next migration has the `DROP TABLE`, and it doesn't ask. Read every migration
before you apply it.

`codegen dev up` pushes to its own Postgres by name, whatever `DATABASE_URL` the shell or `.env` holds.

**The `generate` output layout changed.** Verified against `drizzle-kit@1.0.0-rc.4`:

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
- The snapshot format is `version: 8`, `dialect: "postgres"`, with top-level
  keys `ddl`, `dialect`, `id`, `prevIds`, `renames`, `version`.

Codegen does not convert an existing 0.x migration folder, and does not intend
to: kit's own tooling owns that. If you have 0.x history, either keep it and
start the 1.0 folder fresh, or squash to a baseline — a decision about your
database, not about codegen.
