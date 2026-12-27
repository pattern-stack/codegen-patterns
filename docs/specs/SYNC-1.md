# SYNC-1: which tables sync, and getting them out of Postgres

**Status:** built · **Follows:** SYNC-0 · **Next:** SYNC-2 (the route and the gateway) · **Issue:** #733

## Problem

Three keys claimed Electric. `entity.sync: electric` decides the browser's collection. `entity.expose: [electric]`
promised a migration and emitted nothing. `integration.electric` was parsed and read by nothing. Meanwhile a synced
table needs three things in the database that no file wrote and no check reported: a full replica identity, a `SELECT`
grant and a place in the publication. (The index that leads with the tenant column is already generated, a family
child's carried one included. The check looks for it because a database can drift.)

## Decision

### `sync:` is the one key

```yaml
entity:
  sync: api                                      # as before
  sync: electric                                 # as before: every row of the feed is loaded
  sync: { mode: electric, load: on_demand }      # only the rows a screen asks for
```

- `load` is `whole` (the default) or `on_demand`. `load` with `mode: api` is an error.
- `expose: [electric]` and `integration.electric` are deleted. Writing either is an error that names `sync:`. `expose:`
  keeps `repository`, `rest` and `trpc`: a later step settles those. `integration:` is strict now, so no other key in it
  is dropped in silence.
- The words are declared once, in `src/schema/sync.ts` (the entity and the config schema read them there).
- One owner for the resolved value, `src/derived/sync/mode.ts`. `resolveSync(declaration, projectMode)`: an entity's own
  `sync:` wins, else the project's mode. `projectSyncMode(config)`: `frontend.sync.mode` when the project emits a
  frontend, else `api`. Unwritten, that mode is `api` (since SYNC-2; it was `electric`), so nothing is a feed until the
  project or an entity says so. The frontend emitter, inheritance rule R8 and the feeds read it there; none restates the rule,
  and a test looks for one that does.

**"Emits a frontend"** (`emitsFrontend`) is `generate.frontend: true` on a target that has one. Pattern-stack wiring and a
storage-only database skip that step whatever the switch says (`frontend` on `TARGET_APPS`, `layers` on `TARGET_PAIRS`),
so there is no browser to sync to. `entity new` asks the same function before it emits the frontend.

So in a project with no frontend, an entity with no `sync:` is `api`. R8 used to read it as `electric` there: a base
that says `sync: electric` now needs its kinds to say it too. R8 compares the mode, not `load`: how much of a feed the
browser holds is each feed's own.

### The feeds are derived once: `src/derived/sync/`

Plain data, no SQL text (ADR-046, ADR-047). `deriveProjectFeeds(...)` gives, per synced entity:

| Fact | From |
|---|---|
| `id` | the entity's `plural`: the feed's name in a URL and the browser |
| `entity`, `table` (the SQL name) | `sqlTableName` |
| `load` | `sync:` |
| `primaryKey`, `columns` (SQL names) | `entityTableColumns`; the `columns` that leave the server, `outputColumns` (SYNC-2) |
| `tenantColumn`, or null | the entity's scope |
| `readsTables` | every SQL table its rule reads: its own, and each followed row's (a base, an owner; a link's ends, SYNC-4; a base's kind and that kind's owner, FAM-2), nested |
| `readPermissions` | the ways to open the feed: one is enough, and a list inside one goes together. From `requirementsFor`, as the services ask: `ofEveryRow` (what `page` checks; a part's is its owner's, unless it is a version or `insert_only` and names its own `read`), and `ofLink` for a link. A list since SYNC-4, which gave a junction's feed both its ends'; ACCESS-2c-2 changed what is in it |

- **`readsTables` follows the scope, not the relationships.** The table's scope already says which rows its rows follow,
  and leaves out a base or an owner that can never put one out of sight (it has no soft delete). Such a table is not read
  by the rule, so it is not published for it.
- **Names are SQL names.** A scope's own `tenantColumn` is a property and its `table` a schema export, so neither is
  printed: the tenant column is `ownTenantColumn` (the entity's own, or its base's for a kind), and every table goes
  through `sqlTableName` with the project's prefix.
- **The table's columns** were assembled inside the backend template. `entityTableColumns`
  (`src/derived/tables/entity.ts`) now gathers them from the YAML, for the templates and the feeds alike, so what a feed
  streams and what the table has cannot differ. No emitted byte changed.

**An entity that cannot have a feed is refused when generating.** `entity new` and `junction new` stop in the pre-flight,
before anything is written:

| Case | Declared `sync: electric` | Only the project default says electric |
|---|---|---|
| `api: false` (no way in over the network) | error | no feed, and not in the frontend |
| `user_tracking`, its own or anywhere in what it follows | error | error |
| a SQLite target | error | cannot happen: it emits no frontend, so the default is `api` |
| a junction | it has no `sync:` key: a feed when both the entities it joins have one (SYNC-4 § 3) | the same |

- The project-default case for `user_tracking` is an error too: silently giving it no feed would leave a browser
  collection that never loads. Whether Electric can follow a database is a column of `TARGET_PAIRS` (`electric`).
- **The message lists every entity to write `sync: api` on** (`changedTogether`, `src/derived/sync/together.ts`), because
  changing one alone can lead straight into another refusal: its family (R8) and, with a frontend, whatever syncs and
  reaches it, through REL-1's own edges, a junction's included (`CrossSyncModeHopError`), and so on from each of those.
- **An `api: false` entity is left out of the frontend set,** in either mode: no collection, hooks, store entry or
  fields, and an edge to it is dropped with a warning naming both ends. It used to get a collection that could never
  load. A kind whose base has no API keeps its flat HTTP client and loses the join to its base.
- **A junction** had no feed in this step, and each was a warning. SYNC-4 gives it one, when both the entities it joins have one.
  `entity new` and `codegen project sync` warn of a `load: on_demand` while a frontend is emitted, until the browser reads
  it.

### `<generated>/sync/electric.sql`

Everything Electric needs from the database, one block per table in `readsTables`, sorted, safe to run again, applied
after the migrations:

```sql
ALTER TABLE "tasks" REPLICA IDENTITY FULL;
GRANT SELECT ON TABLE "tasks" TO "electric_user";
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_publication p, LATERAL pg_get_publication_tables(p.pubname) t WHERE p.pubname = 'electric_publication_default' AND t.relid = '"tasks"'::regclass)
  THEN ALTER PUBLICATION "electric_publication_default" ADD TABLE "tasks"; END IF;
END $$;
```

- **It is applied by the database's owner, who is seldom a superuser,** and so is the check. So a table is matched by id,
  in the file and in both queries of the check: turning every published table's name into a `regclass` makes Postgres look
  up names in schemas the owner may not use (`pg_toast` among them), which is an error.
- **The role is let into the tables' schemas** (`GRANT USAGE`), each schema they resolve to, where it has no way in yet: a
  grant on a table is no use without it, and a hardened database has taken it from everyone.
- **A table is matched by what its name resolves to** (`::regclass`), as `ALTER TABLE` resolves it. Comparing
  `tablename` alone would take a published table of the same name in another schema for this one, and leave it out.
- The file first creates the publication and the role when they are missing, so it runs on a fresh database. The role is
  created with `REPLICATION` and no login; one that exists is not touched. **A person sets its login and password**, once:
  the header says so, and `--check` fails until it is done. The header also says that the server needs
  `wal_level = logical`, which no SQL file can set without a restart.
- Every table a rule **reads** is published, not only the feeds: Electric must hear the parent change for the child's
  rule to follow it.
- The role is `electric_user` and the publication `electric_publication_default`, the name Electric uses itself: two
  constants (`src/derived/sync/names.ts`), not config. The header says Electric runs with
  `ELECTRIC_MANUAL_TABLE_PUBLISHING=true`.
- `REPLICA IDENTITY FULL` puts whole rows in the write-ahead log. They stop at Electric's column list. The header says so.
- **The statements are a list of data** (`electricStatements`, `src/emitters/sync/statements.ts`: each with the table it
  is about), apart from the file that holds them (`renderElectricSql`, `emitElectricSql`) and from the check, which asks a
  database and never reads them.
- It is written by the `entity new` and `junction new` post-steps when at least one entity syncs, and removed when none
  does, under either wiring and on a storage-only target. A file without codegen's banner is never removed, and never
  overwritten: when an entity syncs, the step fails and names it. Every
  `--json` payload carries the step: `sync: { feeds, files, removed, warnings }`. (Until CLI-2 it had an `error` too: a
  refusal is in the payload's `failed[]` now.)

### `codegen project sync [--json] [--check] [--database-url <url>]`

Prints the feeds: table, load, tenant column, tables read, read permission. `--database-url` also compares a real
database, both ways; it only reads. `--check` exits 1 on every error. **Without a database it does not look like a
pass:** it prints `database not checked`, and `--json` carries `database: 'not_checked'` (`'checked'` with one).

The problems are one table of rules, `SYNC_RULES`, each with its severity and what it is about. What is about an entity
or a junction the YAML answers; what is about the role or a table, only a database:

| Rule | Severity | About |
|---|---|---|
| `no_network`, `user_rows`, `database`: the refusals above | error | an entity |
| `junction_rows`: a junction with no feed, because only one of the entities it joins has one (SYNC-4) | warning | a junction |
| `feed_name`: a junction whose feed would have the name of an entity's (SYNC-2) | error | a junction |
| `on_demand_in_browser`: a `load:` the browser does not read yet | warning | an entity |
| `role_missing`, `role_login`, `role_connect`, `role_replication`: Electric's role is not there, cannot log in, may not connect to this database, or may not replicate | error | the role |
| `role_reads_more`: Electric's role may read a table or a view that no feed reads | error | the role |
| `table_missing`: a table a rule reads is not in the database (said once, in place of the next three) | error | a table |
| `not_published`, `replica_identity`, `not_granted`, for each table a rule reads (no grants are asked of a missing role) | error | a table |
| `tenant_index`: a feed whose table has no index that leads with the tenant column. A partial index does not count | error | a table |
| `published_unread`: a published table no rule reads. Its changes leave the database, for whoever holds the login | error | a table |
| `foreign_key_index`: an on-demand feed with a foreign key that no index starts with. One that starts with the feed's tenant column and has the key second counts, because every read of the feed filters on both | warning | a table |

**What no feed reads is taken back, of this project's own tables.** An entity that stopped being a feed stayed published, and readable for Electric's login. So the
file ends with two statements over a printed list, `unreadTables`: the SQL tables of the project's entities and junctions that no feed
reads, neither as its own nor as one it follows. With none, neither statement is printed.

- **Never "everything but".** Another app may be in the same database, and its feeds share the role and the publication, whose names are constants. A list by name can't reach its
  tables, nor a view or a table somebody made by hand, but for a table that both have as an entity (below). What is outside the list and still open to Electric is the check's to name and the owner's to decide.
- **`REVOKE SELECT`** from the role on each, where it was given it itself, one column of it included. A right by another road is not this file's to end. On a table that whoever
  runs the file doesn't own Postgres would refuse, and the file would stop there, so it is passed over.
- **`ALTER PUBLICATION … DROP TABLE`** for each that has an entry of its own, in a publication that whoever runs the file owns.
- Each name is resolved with `to_regclass`, so a table that isn't there is skipped. Each thing taken back is a `NOTICE`. The second run finds nothing and says nothing.
- **On a table in the list, a grant somebody gave by hand goes too:** nothing in the database tells the two apart.
- **An entity deleted from the YAML is no longer in the list,** so its table falls to the check.
- A table's replica identity is left, because the file can't know who set it.
- **Two apps can have one table as an entity,** `users` for one. It is then in the list of the app that doesn't stream it, whose file closes the other's feed until that one's next deploy. Nothing in
  the database says whose it is. The guide says to write `sync: electric` on it in both, or to keep it out of the other's YAML. Naming the login and the publication for each app would end this.
- **What a running Electric does then** (1.7.10, run by hand for this step, in no suite). It looks at its publication only now and then. The login's right ends at once; a reader of that feed heard of it
  after 36 seconds in one run and by 70 in another, was emptied, and got a 503 (`feed_busy`) each time it asked. Only that feed ends: the one beside it went on without a gap, for its reader and for a new
  one, also over a restart of Electric. So screens of the version before lose the feed within about a minute, and the guide says how to avoid it: in such a release, apply the file after the old version is gone.
- **A table given back before Electric has noticed leaves a hole for good.** Out for 2 seconds, with a row written meanwhile: the row was still missing from the feed after 77, for a new reader too. Out
  for 72: Electric had dropped the feed, made it again, and had every row. A quick rollback does this, so the guide and the file's own header say to wait for the error first.
  Since each person has a feed for each window of four hours (SYNC-2), run once more: a feed opened later, by another person or in the next window, begins right, and a reload in the same window does not. **A part's feed opened later still missed a new row** (waited for 10 seconds, one run) of an owner
  that was made while the table was out; likely Electric keeps one list of owners for all these feeds. A new row of an owner hidden meanwhile was not tried. Starting Electric with an empty disk makes every feed anew.

**With the last feed the file goes, and the check is what is left.** The generated files follow from the YAML alone, and a file kept for what a database
may still hold would not be there after a fresh generate. `entity new` says so as it removes the file, and `--check` fails with statements that end it:
`published_unread` and `role_reads_more` ask with no feed too.

**Electric's login reads what the feeds read, and nothing else** (`role_reads_more`). The file grants table by table; the
check looks from the other side.

- It asks Postgres what the role *may* do, not which grants were written, so every road counts: a grant to the role, one
  to `PUBLIC`, a role it is a member of, owning the table, being a superuser. `has_any_column_privilege` is
  `has_table_privilege` and more: it also sees a grant of one column. A role it is a member of is asked for itself, so one
  it would first have to `SET ROLE` to (`NOINHERIT`) counts too.
- There is one issue per road, with every table it opens and the statement that closes it (`READ_BY`). A grant on one of the project's own tables says to apply the file; one on any
  other says that the file leaves it, and to run the statement if nothing else needs it (`PUBLISHED_BY` says the same of a published table). A table open by two
  roads is named under the first; once that is closed, the next run names the other.
- Views count, since a view gives rows as its owner. A table in a schema the role may not use does not: it can't read it.
- **Left out:** Postgres's own schemas, and what an extension made. `pg_stat_statements` is open to everyone by design, so
  naming it would fail every database that has it, for something no app can mend.
- It holds with no feed at all: what an earlier feed's grant left behind is still a right to read. The message then gives the statement alone, because there
  is no file to apply.
- `REPLICATION` itself is not given per table: this login can follow the changes of every table in the database. No check
  can narrow that, so the author's page (`docs/consumer/sync.md`) says to keep it on the server and give it to Electric alone.

`pg` is an optional peer of the package: the command loads it only for `--database-url`, and says to install it when it
is missing.

## Tests

- Unit (`src/__tests__/derived/sync/`, `src/__tests__/derived/tables/entity.test.ts`): the resolution of `sync:`, its
  YAML and the two deleted keys; each refusal and what has to change with it; `readsTables` over a part of a part and a
  child of a base that is a part; the comparison with a database, one missing thing at a time.
- Golden (`test/sync-golden/`, over the project in `test/fixtures/sync/`, which has a table prefix and a tenant column that
  are not the defaults, one `table:` and one `table_prefix:`): the derived feeds, `electric.sql`, and what the command
  prints. SYNC-0's Electric suites generate the same project.
- Commands (`src/__tests__/cli/project-sync.test.ts`): the command, the pre-flight, the post-step writing and removing
  the file under both wirings and on SQLite, dry runs, `junction new`. **One small set per refusal:** `entity new`
  refuses it, the test does what the messages say and nothing else, and it generates.
- `api: false`, as `entity new` writes it, under each project mode: no feed, `electric.sql` gives Electric nothing of it, and no file of the
  frontend names it, while the entity beside it has all three; its own `sync: electric` is refused
  (`project-sync.test.ts`). Shown to fail with the frontend's filter taken out.
- The frontend: nothing is emitted for an `api: false` entity in either mode
  (`src/__tests__/emitters/frontend/inherits-graph.test.ts`), and the frontend smoke compiles a set that has one.
- On a real Postgres (`test/integration/project-sync.integration.test.ts`, `just test-project-sync`, in CI's integration
  job): the fixture project is generated and its tables created from the emitted schema. A fresh database fails
  `--check`; apply the file; it fails on the login alone; run the statement its message gives; it passes; apply the file
  again, no change; then the role, the publication, the grant, the replica identity, the index and the table are taken
  away one at a time, and the check names each. Then the other way: a table is opened to the role by each road in turn, the
  check names it, and the statement its message prints is run and closes it. Then an entity stops being a feed: the check fails twice, the file is applied, the check
  passes, Electric's login can't read that table, the feeds' own tables have what they had, and applying it again changes nothing. Then the last one
  stops: the file is gone, the check fails, and the statements it prints end it.
  Beside the first, another app's table in the same database, granted and published: the file is applied twice, the table keeps both, and the check names it. A deleted
  entity's table is left and named too. A publication that is another login's is left, and doesn't stop the file.
- A publication of everything (same suite): a replication slot stands for Electric's place in the log. The command the message prints is run as it is printed, by `psql`, with a write
  before it, one held in the middle of it and one after, and the slot gives all three. The two steps apart, with a write in between, leave it unreadable.
  Another app's table is left out by the command alone, and is there with that app's file as a second `-f`.
  The tables, the file and the check are a database owner's who is not a superuser, here and in the Electric suites.
- On a real Electric (`just test-electric`, in the same CI job). `test/integration/_electric.ts` makes the tables, applies
  `electric.sql`, sets the login by the statement the file's header gives, and starts Electric as `electric_user` with
  `ELECTRIC_MANUAL_TABLE_PUBLISHING=true`. **Every case of SYNC-0 runs that way**, first reads, changes, a change to a
  followed row and restarts included, so they hold that the file gives Electric all it needs. It adds no time worth naming.
  Two more cases: every connection and the replication stream are that role's; and a table no feed reads has no feed, first
  because it is not published, and, when somebody publishes it by hand, because the login may not read it. It fails on a
  table the file leaves out: the first run did, on a label that had a case and no `sync:`.
- The frontend goldens emit past the pre-flight, so a test holds their entity sets to it. One broke it: `account` in
  `test/relations-golden/`, which the frontend graph golden also reads, had `user_tracking` and only the default mode.
  It could not become `sync: api` without the whole set, so `user_tracking` moved to an entity of its own, `saved_view`,
  which says `sync: api`.

## Left

- A publication made `FOR ALL TABLES`, or for a whole schema, can't leave one table out, so the file leaves it alone. The check prints the command that makes it again **in one transaction with the
  file**: Postgres decodes each change with the publication as it was then, so a change written while there was none stops the reader for good (14 to 17), or is skipped (18). Run on a real Electric with two
  feeds: no row lost in either, before, after, or 70 seconds later. The command puts back only this project's tables, so the message says to add another app's file with a second `-f`. It locks every
  feed's table until it ends, so the app's writes to it wait, and its reads too.
- The check asks that a table is published, not how: a publication of inserts only, one with a row filter or a column
  list, and row level security on a feed's table all pass.
- A table that is only followed is granted whole, though a rule reads only its key, tenant and lifecycle columns. Whether
  Electric would take a grant of those alone is not known.
- `entity new` does not remove the four frontend files an entity leaves behind when it becomes `api: false`; the upgrade
  notes say to delete them.

## Not in this step

- The feeds' route, the gateway, junction rows (built in SYNC-4) and the browser. `load: on_demand` is accepted and printed; the browser
  reads it in SYNC-3.
- Checking `wal_level`.
- A database where the right to replicate comes from membership in a provider's own role, not from the role's
  `REPLICATION` attribute: `role_replication` reports it.
