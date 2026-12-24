# SCHEMA-1 — one schema file holds every table the app has

**Status:** implemented. **Issues:** #348, and the auth table's gap that S-2 names as #284.
**Changes:** ADR-017 (what `<generated>/schema.ts` holds), and the two-file wiring S-1, S-2, S-3 and J-1 describe.

## The problem

`project init` wrote a Nest app's `drizzle.config.ts` over `<generated>/schema.ts`, which held the entities' tables only.
Installing events put `domain_events` in `<generated>/subsystems-schema.ts`, and only a pattern-stack app's config listed
that file. So under Nest `drizzle-kit generate` left out every subsystem's tables, and nothing said so: the app started,
and its first event failed on a missing table. The hints pointed at `src/schema.ts`, which that config doesn't read.

One entity, five subsystems (events, jobs, bridge, integration, auth), init's own config, `CREATE TABLE`s in the SQL:

| Project | Before | Now |
|---|---|---|
| Nest, vendored or package | 1, the entity's | 15 |
| pattern-stack, vendored or package | 15 | 15 |

Five more holes:

- A vendored Nest install never rewrote `subsystems-schema.ts`: only `entity new` did.
- `auth_oauth_state` (under Nest) and `cache_entries` (anywhere) were in no schema file.
- `subsystem remove` left the file naming a deleted folder, and drizzle-kit couldn't load it.
- `bridge_delivery` has a foreign key to `domain_events`. A schema that names the bridge's table without events' gives a
  migration that can't apply.
- An install whose template step failed had already copied the runtime files. It warned, printed `[OK] events subsystem
  installed` and exited 0. The re-run its message asked for said "already installed", with the schema file unwritten.

## The decision

The generated tree owns the whole list of tables, and the app points at it once (ADR-017).

| Generated file | Holds | Read by |
|---|---|---|
| `entities-schema.ts` (new) | every entity's and junction's table: what `schema.ts` held | the relations manifest, the semantic model |
| `subsystems-schema.ts` | every installed subsystem's tables | `schema.ts` |
| `schema.ts` | two fixed lines, `export *` from the two above | drizzle-kit, `src/schema.ts`, app code |

Init writes `schema: './src/generated/schema.ts'` under both wirings. An app whose config already says that gets the
tables on its next `entity new`, with nothing to edit. Two simpler shapes lose:

- *Point the config at `src/schema.ts` and export both files there.* Every existing app stays short of tables until
  someone edits two files, and nothing says so. Silence is the bug.
- *List the subsystems' tables in `schema.ts` itself.* The relations manifest enumerates the module it reads
  (`defineRelations(schema)`), so each subsystem's table would be on `db.query`, with no scope. The semantic model reads
  the same module, and would load every subsystem's file for nothing.

## The shape

- **The names** of the three modules have one owner, `src/config/schema-modules.ts`.
- **`SUBSYSTEM_TABLES`** (`src/cli/shared/subsystem-tables.ts`), a `Record<SubsystemName, row | null>`, is the one list of
  subsystems' tables. A row names the *leaf*, the file that declares the tables (`subsystems/events/domain-events.schema`;
  `@pattern-stack/jobs/schema`), the tables' SQL names, and the subsystems whose tables they reference (the bridge's:
  events). The barrel prints `export *` from the leaf: no symbol list to keep, no Nest code loaded, the same under both
  wirings.
- **The barrel lists every installed subsystem's leaf, whatever its backend, and the leaf of each one it references.** The
  backend isn't a rule: a memory install of events, integration or auth has the file anyway (their templates write it),
  and package mode records no backend for cache, auth or the bridge. One is left out only when a vendored memory install
  has no leaf file: cache's and the bridge's. A storage-only target lists none.
- **Who writes them.** `regenerateBarrels` writes all three, so `entity new`, `junction new` and `relationship new` can't
  leave one behind, and a dry run names all three. `subsystem install` rewrites `subsystems-schema.ts` in both runtime modes
  and under both wirings. `subsystem remove` does too, but takes vendored installs only: in package mode, take the name out
  of `subsystems.install` and run `entity new --all`. Init uses the same builders, and never overwrites a
  `subsystems-schema.ts` that exists, `--force` or not.
- **What an install says next.** "Run your migration: its tables (…) are in `<generated>/schema.ts`." When that file
  doesn't export the subsystems' tables (an older version wrote it, or there is none yet), it says to run
  `codegen entity new --all` first.
- **A `drizzle.config.ts` that names a file twice over is caught** (`src/cli/shared/drizzle-config.ts`). The app owns that
  file, so no command edits it. `subsystem install`, `entity new` and `junction new` read its `schema:`, and warn when it
  names `subsystems-schema.ts` or a file that exports a subsystem's tables beside `schema.ts`, with the one line to write.
  While `schema.ts` is still an older one the warning says to change it after `entity new`, not before. After that it says
  that now is the safe time. Under `--json` it is in `warnings`. A table of the app's own in a subsystem's folder is left
  alone. A glob or a folder there is named, with the word that a table of the app's own it reads has to be listed itself.
- **A failed install isn't an install**: an error, no `[OK]`, exit 1, `{ command, status: 'error', file, error }` under
  `--json`, and a plain re-run finishes it.
  - Vendored, the templates run before the runtime is copied, because its module file is what marks it installed. If either
    step fails, every file the install would write is put back as it was.
  - If a generated file can't be written after that, the mark stays, so an install that finds itself "already installed"
    writes the generated files again before it answers.
  - In package mode `codegen.config.yaml`, which holds the mark, is put back.
  - A drizzle install that an older version left without its leaf file reads as `incomplete`, so it is finished the same way.
- **`subsystem remove` refuses** a subsystem whose tables an installed one's reference, naming both: remove the bridge,
  then events.
- **One SQL table has one owner** (TABLE-0), and that counts the subsystems': an entity with `table: domain_events` in a
  project with events installed is refused before anything is written, naming both. So is the install into a project that has
  that entity. The refusal says to delete the entity when it stands for the subsystem's table, because giving it another name
  would rename that table in the next migration.
- **The jobs install writes no schema file.** `subsystems-schema.ts` exports the package's own, so the vendored
  `jobs/job-orchestration.schema.ts` had no reader. An app that has one can delete it.

`auth-integrations` and `identity` have no row: their tables are entities', so the entity barrel has them.

## What an app does on upgrade

1. **`codegen entity new --all`** writes the three files. Until then `schema.ts` is the old one.
2. **Then `drizzle.config.ts` names `./src/generated/schema.ts`, and every file with tables of the app's own.** One of those left
   out is a table drizzle-kit no longer sees: the next migration drops it, without a question. (This step said "one file" at first,
   and a rehearsed upgrade followed it to a `DROP TABLE`.) Take out only what repeats a subsystem's table: `subsystems-schema.ts` (every
   pattern-stack app that `project init` wrote lists it) and any subsystem's own schema file. A table read twice stops
   drizzle-kit with "duplicate column name". **Not before step 1**: over the old `schema.ts`, a config without that file
   has none of the subsystems' tables, and the next migration drops them (14 `DROP TABLE`s in the five-subsystem app). Two
   more have to go, which no warning names: a file of the app's own that re-exports a subsystem's table (an earlier auth
   guide had package-mode apps write `src/auth-schema.ts`), and a glob or a folder over `src/generated`, which now reads the
   entities twice as well.
3. **Read the next migration under Nest.** It creates the installed subsystems' tables. Where they were made by hand, it
   would stop on a table that exists. Settle that before upgrading, with the old packages: name those tables in the config, generate, and record
   that one migration as applied. Never the upgrade's own: it holds every other change too, and none would happen. (This step said so
   at first; a rehearsed upgrade showed it.) **Where one was
   declared as an entity** (`table: domain_events`, a way round #348), step 1 is refused: delete the entity's YAML and its
   module folder, then run it. The next migration changes the table to the subsystem's columns. Read it first: a required column it
   adds fails on a table that has rows.
4. **An entity whose own type or enum has the name of one those files export**, over another table, must be renamed. A type
   (`CacheEntry`, `DomainEventRecord`, …) is TS2308 in `schema.ts`. An enum (an entity `integration_run` with an enum
   `status`) stops drizzle-kit with "Cannot redefine property: integrationRunStatusEnum".

## Tests

- `test/migrations/subsystem-tables.test.ts`, run by `just test-migrations` (part of `test-all`, no Docker, no database):
  the real CLI, init's files unedited, the repo's own `drizzle-kit generate`, and the SQL read back.
  - Every installed subsystem's tables are created: Nest and pattern-stack, vendored and package. Under Nest the list is
    also held to every `pgTable` in `runtime/subsystems` and `packages/jobs`, so a table a subsystem gains has to reach
    the migration.
  - Events on memory plus the bridge: every referenced table is created.
  - A removed subsystem leaves the migration, and the schema still loads. Events isn't removed under the bridge.
  - The relations manifest holds entity tables only.
- `subsystem-schema-generator.test.ts`: what the barrel lists, and each `SUBSYSTEM_TABLES` row against the tables and
  foreign keys its leaf declares.
- `subsystem-install-failure.test.ts`: a failed template, a runtime file that can't be copied, and a generated file that
  can't be written each exit 1 with no `[OK]`, and a plain re-run finishes it. The first two leave nothing behind. Under
  `--json` the reason is printed, in both runtime modes.
- `schema-files-cli.test.ts`: what `subsystem install`, `entity new` and `junction new` say about an older `drizzle.config.ts`, before and
  after `schema.ts` is rewritten; an install over a table the project declares; the three files in a dry run.
- `subsystem.test.ts`: an install says to run `entity new` first while `schema.ts` lacks the subsystems' tables, and jobs
  writes no schema file.
- `project.test.ts`: `init --force` keeps `subsystems-schema.ts`.
- `entity-run-rejections.test.ts`: an entity over an installed subsystem's table is refused.
- `just test-post-publish`: each leaf, imported from the published package, declares exactly its row's tables.

**Checked by hand,** on projects made by the generator as it was before this: a Nest app's next migration creates its fourteen
missing tables, and a pattern-stack app's has nothing in it once its config names one file. Over the built JavaScript, which
the migration test doesn't use (it resolves `@pattern-stack/codegen/runtime/*` to a copy of the sources), drizzle-kit gives
every table under both wirings.

**Goldens:** the baseline's `schema.ts` becomes the two lines, `entities-schema.ts` holds what it held, an empty
`subsystems-schema.ts` is added, and one import line changes in each `relations.ts` and in the semantic `model.ts`. The
vendored jobs file goes.

## Left

- **`subsystem install --target <dir>`** vendors a subsystem where nothing looks for it. It says `[OK]` and that
  `SUBSYSTEM_MODULES` composes it, but its tables are in no schema file, and nothing says so. It is older than this change.
- The reading of `drizzle.config.ts` sees strings only: not a glob or a folder outside the vendored subsystems' folder, not
  what a file of the app's own re-exports, and not a list held in a constant or written `[…] as string[]`.
