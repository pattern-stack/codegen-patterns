# DATABASE-1: one SQL file after the schema, one check, for what Drizzle can't print

**Status:** built. **Owners of steps:** KEY-1's keys, the installed subsystems' tables, then SYNC-1's publication.

## Problem

Some of what a generated app needs from its database has no Drizzle text: `ON DELETE SET NULL (column)`, a publication, a replica identity. Each could bring its own file and its own check. An app then has to know
them all, and the one it forgets is found by a delete that fails or a feed that stops. And nothing tells an app that its last migration never ran.

## A step

```ts
interface DatabaseStep {
  owner: string;                     // 'foreign_keys'; SYNC-1 adds 'electric'
  on: string;                        // 'note.order', as the YAML names them
  ready: string;                     // SQL, true when nothing is left to do; it only reads and never raises
  run: string | null;                // one statement; null when the file can't fix it and `missing` says what does
  missing: string;                   // "notes_order_fk still empties tenant_id too, so deleting an order is refused"
  severity: 'error' | 'warning';
}
```

Owners give facts (ADR-047); `src/targets/postgres/database-steps.ts` renders them into steps. An owner is one row of
`DATABASE_STEP_OWNERS` (`src/cli/shared/project-database.ts`), which gives its steps and the notes printed above them in the file. All conditions are one question,
so one that raises would leave every other unanswered: a table is found with `to_regclass`, and a role or publication is looked for in a `CASE` before a function needs it. NULL is not ready. KEY-1's are:

- **Every composite key, `restrict` and `cascade` ones too:** the database's own words for the key (`pg_get_constraintdef`) equal what was generated: columns, target, action. `run` is null: "run the migration".
- **What switches a key off:** Postgres doesn't check a key with a NULL in it, so a key that is right in a database whose `tenant_id` can be NULL holds nothing (tried: the row is stored). Each column of a tenant, a reference or a key that is generated
  NOT NULL is asked for once, also where no key of its own table carries it (`customers.tenant_id`), from the one list the look at the rows reads (`required`); where one may be NULL, the CHECK that stands in for it (KEY-1), by its text. A required reference whose key is that one column is only a warning: an empty one names no row, so nothing crosses. With these the check is what says that no reference between two tenant-scoped entities crosses, on the database
  it is pointed at. It can't see a superuser who disabled the triggers behind a key, and links have no key to ask for.
- **Every entity's table:** a key's own step says that its table isn't there, and a table with no key of several columns has one step for it, whatever the entity has in it. So a migration nobody ran is always named. Junction and `relationship:` tables are not asked for.
  The check covers tables and what holds a row to its tenant, not every column: a plain required reference whose column isn't there only warns, and any other new column is not looked for.
  **Single-column keys, uniques and range checks are the migration's own,** and not asked about: that it ran is what `migrate`'s exit code says. So the line on success names what was asked.
- **Every installed subsystem's table** (the owner `subsystems`): one step each, `run` null, "run the migration", `on` as `events: domain_events`. The tables are `SUBSYSTEM_TABLES`', and "installed" is what
  `subsystemsWithTables` says, which the schema barrel goes by: a subsystem on its memory backend is asked for only when the barrel has its table. `subsystem install` and `remove` write the two files again
  (`refreshDatabaseFiles`), unless the entities' checks in them are out of date: writing would hide that nobody ran `entity new`, so they stay and the check stops as before.
- **A `set_null` key is two more:** replace the constraint `NOT VALID`, then `VALIDATE` it. Each asks only about a key that is there, in the plain form or not validated, so a key that was never migrated is one line, and
  `--apply` goes on to the ones it can fix.

## What is generated

- **`<generated>/database.sql`:** each step with a statement as `DO $$ BEGIN IF (<ready>) IS NOT TRUE THEN <run>; END IF; END $$;`, which reads a condition as the command does. The post-step that writes the schema barrel (`entity new`, `junction new`) writes it, and removes it when no step has a statement.
  - Its header says: apply it as the tables' owner after every push or migrate, `psql -v ON_ERROR_STOP=1 -f database.sql`. Without that setting psql exits 0 when a step fails. `-f` commits each statement alone; sent as one
    query it would hold its locks to the end.
  - It starts with `SET lock_timeout = '5s'`, because replacing a key can deadlock with live traffic, and says to run it again when a lock wasn't free. Two runs at once are fine (tried with three).
- **`<generated>/database-steps.ts`:** the steps the running app asks about, `on`, `ready` and `missing`, errors only. SQLite has neither file.

## The command

`codegen project database [--check] [--apply] [--push [--allow-loss]] [--database-url <url>] [--json]`

- With no flag it prints the steps, and says which are not ready. It only reads. `--check` exits 1 on an error, naming each step and what to do; warnings are printed.
- `--apply` runs the missing ones, one at a time, for a machine without `psql`.
- **`--push` is the one way to push:** the project's own drizzle-kit, its plan first (`--explain`, which changes nothing), then the push, then the file, only after a push that worked. drizzle-kit asks "rename or create" for each new constraint name, and with no terminal it stops there with exit 2, the
  question on stdout and nothing on stderr. So codegen reads the questions (`--output json`) and answers with `--hints`, again until there are none:
  a constraint or an index is new, whoever named it, because it has no data in it. One is a rename: a unique that drops and comes back over the same table and columns with the same rule for NULL. A table or a column renamed by hand leaves it
  under the old name, a key that points at it keeps its own, and Postgres refuses to drop what a key needs (read from drizzle-kit's order: it drops keys whose name is gone, then uniques). A renamed column or table, or data that would be lost, is a person's to answer: the question is printed and nothing is pushed.
- **Rows that would refuse a key stop the push before drizzle-kit is run.** drizzle-kit drops every old foreign key, then adds the new ones, outside one transaction (tried: one customer with no tenant, and a table that had its keys had none).
  - So it looks for: a row with no value where every row needs a tenant or a reference; a reference that names no row with the same tenant and matched columns, or no row at all; a set reference
    beside an empty column, where a CHECK will refuse it. If there are any: the table, the column, how many, and the query that lists them (`rows` in `--json`), exit 1, nothing pushed. `--allow-loss` doesn't get past it.
  - **A column that isn't there yet** and must not be empty refuses every row, unless it has a default: an entity with rows that becomes `tenant_scoped`, a new required reference (tried by the review: one key before, none after, and nothing
    said). The whole table is listed, with what to do: add the column without NOT NULL, fill it, then push. A CHECK beside a set reference refuses the rows whose reference is set. A target table or column that isn't there yet has no
    row to name, so every set reference is refused. What isn't there may only have been renamed, and drizzle-kit hasn't been asked yet: each says how to rename it by hand, and none says to delete rows.
  - They are `RowRule`s, from the same facts as the check (`deriveProjectKeys`) and under the same conditions, so what the database already holds is not looked for: a push into an empty database, or an up-to-date one, reads no
    table. An owner may add its own (`rules` of `OwnerSteps`). Two columns whose types differ until the push are compared as text, in lower case beside a uuid.
  - **Not covered,** so these still fail halfway, and the net below catches the keys, in the order drizzle-kit works (both ends tried): a changed type, a field made required, a unique, and a single-column reference that names no row, are refused while the old keys are gone. So is a row with no `user_id`: the column that `user_tracking` brings is required, and nothing looks for rows without one.
    **A range is the case this release brings:** DDL-1 makes a CHECK of every `min:` / `max:`. CHECKs come after the keys, so one value out of range leaves the new keys in place, and undone the CHECKs after it and what
    `database.sql` does: a `set_null` key is still the plain one.
- **A push that fails halfway is not undone, but it gets its foreign keys back** (`src/cli/shared/foreign-key-net.ts`). Each one's name and definition is read before the push. After a push that failed, for whatever reason, the ones that are
  gone are added back, each in a transaction of its own (tried by hand by the review after four different failures: the keys were exactly as before each time). Left alone: a key that was only renamed, one whose
  name a new key of the same table has taken, and one whose column or table the push dropped because the schema no longer has it.
  - The unique a key points at is read with it (`conindid`) and comes back first when the push took that too, as when a held reference becomes `cross_tenant`: it holds the primary key, so no row refuses it.
  - The message says which are back. For one that can't be, it gives the reason and what to run. CHECKs, other uniques and indexes are not put back and `--check` doesn't ask about them, so the message names the ones the plan dropped. If the
    database can't be asked any more, it prints every key that was there. `--json` has them in `keys`, `{ back, uniques, gone }`.
  - **drizzle-kit stopped by the time limit** (5 minutes) or by somebody was not refused, and may still be at work: nothing is put back, and the message says so and prints the keys that were there. If the command itself is killed there is
    no net. The rest of what it did stays: columns, uniques, and new keys beside the old ones, which the next push that works takes away.
  - Both of drizzle-kit's streams are printed whole. A `drizzle.config.ts` that names a file `schema.ts` exports too stops drizzle-kit with "duplicate column name", so the push prints SCHEMA-1's warning first, which names the file.
- **A changed CHECK or index is replaced after a push that worked** (`src/cli/shared/rule-swap.ts`; ENUM-1, mend 1; UNIQUE-1, step B), before the steps,
  one of which asks for a CHECK as generated. drizzle-kit leaves a changed CHECK out of a push, and an index whose `where:`, order or expression changed under one name (rc.5). The schema's tables and their indexes are made as temporary ones in a rolled-back transaction, so Postgres
  compares. An index that belongs to a constraint is left out: drizzle-kit sees those. Each index is dropped and made in a transaction of its own, with the table's replica identity if it was that index; readers of the table wait meanwhile (0.5 s at 600,000 rows). One Postgres marks invalid is made again. A comment on it, or a `CLUSTER` mark, is lost. One that rows refuse keeps its old rule and fails the command, with the query that lists them (for a unique, the values that several rows hold); a table in a schema of its own is not compared. It needs the
  TEMPORARY right.
- **An answer that can't be read stops the push.** drizzle-kit exits before a pipe is drained, so its JSON was cut at 64 KB (a plan of about 60 tables under node) with exit 0, and read as "nothing to do" it let a sequence go without a word. Its
  output goes to a file, and exit 0 with neither `statements` nor `no_changes` is a stop.
- **`--push` is for a development database.** Where the rows matter: `drizzle-kit generate`, `drizzle-kit migrate`, then `--apply`. drizzle-kit runs a migration in one transaction, so one that a row refuses is undone whole (tried: the
  same upgrade, the same value out of range, the foreign keys afterwards exactly those from before). An app that has only ever pushed runs `drizzle-kit pull --init` first, which writes the database down as a migration that has
  already run. The next `generate` finds nothing to do only for a simple schema: with a range, a check, a partial index, events or jobs it drops and re-creates them (the guide says how to read that). The guide, the upgrade notes and the message of a failed push say so.
- **The URL is `drizzle.config.ts`'s,** for all of them, and drizzle-kit gets the environment the config is read in: the shell's, then `.env` as the app reads it (a `$` in a password stays one). The push's URL is the owner's, and another would check one database after pushing to another. `--database-url` is for `--check` and `--apply` elsewhere.

**One function asks the `ready` conditions:** `databaseGaps(query, steps)` in `runtime/database-steps.ts`, with no Nest in it. The command, the boot line and the tests call it. It is one `SELECT ARRAY[…]` over the catalog (a column each
would stop at 1,664): 50 keys took 12 to 18 ms on a new connection.

**Never a pass with nothing checked.** With no such `--config`, no entities folder or no entity file in it, every form of the command fails, says where it looked, and that nothing was checked: a deploy image without the
YAML must not vouch for a database. A SQLite project has nothing to ask and passes, and the line says that this is why. The boot line covers an image that holds only the built app, since the questions are generated into it.

**Only over a model that was generated.** The command, `dev up` and Studio's push run the rules between the entities' files first (`entitySetRejections`, the ones `entity new` runs), and stop with their message. After an edit that
generation refused, the generated schema is still the last good one, and steps or advice from the YAML would be about another app.
- A good edit that nobody generated from is the same: the steps the YAML gives are compared with `<generated>/database-steps.ts`, and a difference stops the command ("run codegen entity new --all"). What a formatter or a linter changes is not a
  difference: only the checks themselves are compared. It sees only what the steps read, so not a new optional field. Where there is no generated folder at all (the built app with the YAML beside it) nobody can say, and it goes on.
- It needs what generating needs: a pattern file of the project's that doesn't load stops it, by name, and the message says that the YAML may be right.

**Which database takes steps** is a column of `TARGET_PAIRS` (`stepsAfterSchema`). A SQLite project's push is drizzle-kit's, and nothing after it.

### What a push does to what the schema doesn't have

Tried on Postgres 16 with drizzle-kit 1.0.0-rc.4, by a second push: the schema unchanged, and for the columns a changed one.

| Kept | Dropped, without a question | Asked first |
|---|---|---|
| a key replaced with `SET NULL (column)`, and one still `NOT VALID` | an empty table, in any schema | a table or a materialized view with rows |
| a publication and its tables, a replica identity | a CHECK, a unique, a key or an index made by hand | a column of a table that has rows |
| grants, roles | a view, an unused enum, a column's default | a schema with something in it |
| functions, triggers, extensions, comments, statistics | **a sequence, with its count** | |
| | **the count of a serial or identity column that becomes a plain one, or of a serial one that becomes an identity** (it starts again at the table's highest `id`, so the next insert collided) | |
| | **a policy, and row security** | |
| | **the values of a column that becomes a generated one** (dropped and made again) | |
| a value whose type gets wider: a longer varchar, any type to text, smallint to integer to bigint, a numeric with no fewer digits on either side | **a value whose type gets narrower, or just another one**: `abcdefgh` became `abcde` in a varchar(5), `12.3456` became `12`, a timestamp lost its time. One lower `max_length` does it | |

- So a push undoes nothing that `database.sql` does today, nor what SYNC-1 adds, unless it adds a policy. A push that makes a key again (its action changed) makes the plain form, and the same command puts the column list back.
- **The rule: a push stops at anything whose loss can't be put back from the schema and that held data or guarded it** (bold above). It says what each loss means ("row security on 'orders' would be turned off: every role that can
  read the table reads every row") and names the flag that says yes to all of them, `--allow-loss`. To keep one, declare it in a file the config's `schema` reads: `pgSequence`, or `pgPolicy(…).link(table)`, which turns row security
  on too (tried).
- **The rest is named before it goes,** the CHECKs, uniques and keys first, since they guard rows too. `--json` lists what goes in `drops`.
- **That comes before any question of drizzle-kit's,** because the terminal that answers it would let the rest go without a word. To know the rest, the plan is asked for once more as if every answer were yes. The question is
  printed under the list: a table that was renamed keeps its policies, so then the list is wrong, and only a person knows.
- **A type change is a loss unless every value of the old type is one of the new** (`holdsAll`, a short list). The plan doesn't say whether a value really gets shorter, so a table with no long value stops too.
- **SQLite** writes the same things in other shapes (`diffGenerated`, `tableName`, a table made again); a column that becomes generated stops there as well. A changed type isn't looked at there: SQLite stores what it is given, except digits written as text in a number column.

## Nobody has to remember it

- **`codegen dev up` and Studio's push** call the same function as `--push`. (CLI-2 let the app start over a database its push had failed on; this revises that.) `dev up` gives it the URL of the database it started (it pushed to whatever the shell had, #693), refuses a `drizzle.config.ts` that names another one, and doesn't start the app after a push that failed.
- **Every bare `drizzle-kit push` that codegen prints or documents becomes `codegen project database --push`:** what `project init` prints, the comment in the `drizzle.config.ts` it writes, `CONSUMER-SETUP.md`, the dev skills, and the
  harnesses. There are no scripts to extend: `project init` writes no backend `package.json`.
- **`drizzle-kit migrate`** is the app's own to run, so nothing can hook it. The file's SQL goes in a migration of its own (`drizzle-kit generate --custom`), after the one that adds the key. drizzle-kit sees no difference between the two forms, and the next `generate` finds nothing. A dump keeps the column list. The deploy runs `--check` after migrating.
- **The app says so when it boots,** an error line naming each key and the command: `[database] not as generated: note.order (…). Run: codegen project database --push, or --apply after a migration`.
  - It never stops the boot: a deploy may start the app before the file, and the database may be down. It isn't awaited. A database that can't be reached is a debug line; one that answered with an error is an error line,
    "could not check the database: …".
  - It covers every composite key, so an app with only `restrict` keys also hears that a migration was never run.
  - It comes from regenerated files, so an existing app gets it: `GENERATED_MODULES` lists `DatabaseStepsModule` beside `KnownErrorsModule`, and `SYSTEMS` gets `databaseSteps`. A worker runs both. It needs no CLI and only reads.
  - It can't see a push made while the app runs, until the next start, or an app that doesn't import the barrel.
  - A database that takes the connection and never answers keeps the check's connection, so a pool that waits for its connections waits at shutdown too (still stopping after 8 s). Any query of the app's does the same.
- **The delete that fails:** Postgres refuses it with 23502, which stays a 500. The log line beside it names the file and the command.

## What SYNC-1 changes

- `renderElectricSql` becomes `electricSteps(sync, names)`: one step each for the role, the publication, and a table's replica identity, grant and place in the publication. Their `ready` conditions are the ones its file and its
  catalog query already hold. Its header notes go on the owner, printed above its steps.
- `emitElectricSql`, `electric.sql` and the file half of its post-step go. `loadPg` moves here.
- Its rules with nothing to run (`table_missing`, `tenant_index`, `published_unread`) become steps with `run: null`.
- `project sync` keeps the feeds and what the YAML alone refuses, and loses `--database-url`.

## Later

- **A push that is all or nothing:** drizzle-kit's plan, run by us in one transaction. The `--explain` JSON doesn't hold the SQL: each statement is data (`{ type: 'drop_fk', fk: { … } }`), and the SQL is only in the text output, between
  its explanations. By its types, `pushSchema` of `drizzle-kit/api-postgres` returns `sqlStatements` without running them (not tried). Then the net and the ranges above go away; the look at the rows stays, for what it says.

## Tests, each able to fail on its own subject

- **Unit:** the file and the steps module from facts; no statements, no file, and an earlier run's is removed; a hand-written file is left alone; the hints. `runtime/database-steps.ts` joins the Nest-free list.
- **Real Postgres:** by `--push` and by generate + migrate: skipped, the check names each key, exits 1, and a parent's delete is refused; applied, it passes and the next diff is empty; `set_null` to `restrict` and back is named
  again; a key over the wrong columns, one left `NOT VALID` and one never migrated each fail; a second apply runs nothing; a push over an older schema with rows goes through without a terminal.
- **Boot, under both wirings:** with a key missing the line is logged and the app serves; with none nothing is logged; with the database down it still starts.

## Calls taken, with the alternative

1. **Log at boot, never refuse.** Refusing would turn a missed step into an outage. 2. **`--push` wraps drizzle-kit.** The alternative is a second command to remember, which is the problem.
3. **A push stops at what can't be put back.** The alternative, a line that says it goes, is read after it went. `--allow-loss` doesn't answer drizzle-kit's own questions: those
   stay a person's, in a terminal, so a script with the flag in it can't lose a table with rows.
