# Changelog

All notable changes to this project will be documented in this file.

## [Unreleased]

## [0.38.0] — 2027-01-01

### A claim in the jobs engine takes no more chunks than it asked for

On Postgres, a claim could take every chunk that was due instead of the few it asked for, when Postgres had last counted
the chunks table while it was nearly empty. A worker then got more work than it had room for, or left chunks leased to
nobody until their lease ran out. The sweep of expired leases could pass its limit of 1,000 the same way. Nothing to do
when upgrading: it comes with the jobs package of this release.

### The jobs engine's times are right on a Postgres that isn't on UTC

For an app whose Postgres, or whose sessions, are set to another time zone. The store wrote each UTC time as the
session's own, so every time in the job tables was off by that zone's offset. On UTC nothing changes.

- Behind UTC, a wait of 5 seconds in Toronto took 5 hours and 5 seconds, a deadline held hours too long, and a list of
  runs read in pages came back to the same runs.
- Ahead of UTC, a deadline of less than the offset had passed when the run began, and such a list left runs out.
- It comes with the jobs package of this release.

#### Upgrading

Only if your sessions aren't on UTC (`SHOW TimeZone`):

- **Times written before stay off by the offset.** Let open runs finish first, or cancel them: one that is still open
  keeps its old wait, deadline and lease. Ended runs and their events keep their old times too.
- **Stop the old workers before the new ones start.** The two read each other's leases wrong, so a step could run twice.

### A row that every tenant shares takes no tenant's rows with it (KEY-1)

Spec: `docs/specs/KEY-1.md`, "A shared row takes no tenant's rows". `vendor` belongs to no tenant, and each tenant's `price_line` points at one
with `on_delete: cascade`. A person of one tenant deleted a vendor, and every tenant's price lines under it were gone, with no error.

- **`entity new` and `entity validate` refuse such a model** when REST, tRPC, MCP or the commands table really deletes the shared row,
  however far down the tenants' rows are. The message names the entity, the ways in and whose rows go.
- They warn where the delete empties a reference in every tenant's rows instead (`on_delete: set_null`, or a custom field).
- A synced entity that a person can delete too is named here, and no longer in the sync's own warning.

#### Upgrading

- **The first `entity new` stops if your model has this.** `codegen entity validate` lists all of it at once. For each entity, one of:
  - `on_delete: restrict` on the reference: the delete is refused while a row points there (a migration);
  - `on_delete: set_null` with `nullable: true`: the rows stay, and the delete empties the reference in every tenant (a migration);
  - `soft_delete` on the shared entity: a deleted row is only marked (a migration: `deleted_at`);
  - `generate: { writes: false }` on it: only your own code deletes one, through the repository, because the service loses its writes too. No
    migration. With `api: false` there already, `generate: { commands: false }` is enough, and the service keeps them;
  - `tenant_scoped: true` on it, if its rows were a tenant's all along (a migration: each row needs its tenant).
- **0.37.1 and earlier let this happen.** If somebody has deleted such a shared row, rows of other tenants may be gone, and only a backup shows which.

### A source can say that a record was deleted (SYNC-DELETE-1)

Spec: `docs/specs/SYNC-DELETE-1.md` (part 2). Until now only a source written by hand could say so: the shipped
polling, webhook and incremental-read sources sent every record as `updated`.

- An incremental read marks a ref `deleted: true`; a polling or webhook callback yields
  `{ deleted: true, externalId, cursor }`, or has an `isDeleted(record)` member. No record is needed. An incremental
  read has the `isDeleted(record)` member too, for a record that comes whole.
- A `deleted` that is neither `true`, `false` nor left out fails that record.
- **A message with `deletedAt` counts as deleted at its source:** the adapter scaffold for the messaging surface writes
  `isDeleted`. A scaffold you already have is yours: add it there.
- **Nothing is ever inferred from a record that is missing.**
- A run says why a source lost its position: an incremental read calls `ctx.positionLost(why)`; the run logs it and has
  it on its result as `positionLost`, and in `integration_runs.position_lost`.
- A new guide, `consumer-skills/integration/calendar.md`, builds a Google Calendar source.

#### Upgrading

- **A migration:** one nullable column, `integration_runs.position_lost`, which `listRecent` and the run's row give. One
  migration with `lease_until` (SYNC-LOCK-1) does both. With `runtime: vendored` the same two commands add it.
- A run recorder of your own: `completeRun`'s input has `positionLost`, and `listRecent` answers it.
- **`Change<T>` is a union.** `record` is there on `created` and `updated` only. A source that yields
  `{ operation: 'deleted', record }` no longer compiles: leave the record out. A middleware or test that reads
  `change.record` narrows on `operation` first.
- A `PollFetchCallback` or `WebhookFetchCallback` you wrote compiles as before.
- A source of your own that `implements IChangeSource` compiles unless it yields a delete with a record.
- An `IncrementalReadBase` subclass that overrides `read()` no longer changes what a sync reads.
- Generated adapters are emit-once: yours keeps the old `enumerate` comment.

### A row deleted at the source is deleted here (SYNC-DELETE-1)

Spec: `docs/specs/SYNC-DELETE-1.md` (part 1). Without `soft_delete`, a record deleted at its source left its row behind,
readable, without its external id, and the source sending it again made a second row beside it. With `soft_delete`, a
deleted row never came back.

- **Without `soft_delete` the row is really deleted,** with its parts and everything else `delete()` takes, its event and
  its log row in one transaction. A reference that holds it (`restrict`, `no_action`, a link) fails that one record.
- **With `soft_delete` the row is marked and comes back** when the source has it again: the same id, one `_edited` event
  that names `deletedAt`. A new column, `deleted_at_source`, says the source deleted it.
- **What a person deleted stays deleted.** The sync keeps its columns up to date and sends no event (before, it sent one).
- `integration.sink.delete` takes `soft`, `hard` (new), `tombstone` or `noop`. `soft` without `soft_delete` and `hard`
  with it are refused, also where `soft_delete` comes from a pattern of the app's own. With `tombstone` and
  `soft_delete`, a row that is already deleted is left as it is.
- `entity new` and `entity validate` warn once, naming the synced entities whose delete a reference or a link can refuse.
  It names direct references only: not a reference onto a part of the entity, or onto a row that a cascade takes with it.
- They warn too of a synced entity that all tenants share, where a delete by one tenant's sync takes rows of the others
  along by `on_delete: cascade`, however far down.
- `softDeleteByExternalId` is now `deleteByExternalId`, and `findByExternalId` answers `{ record, deleted }` or `null`.
- A person's delete empties `deleted_at_source` (`deleteValues()`), and audit events carry neither `deletedAt` nor `deletedAtSource`.

#### Upgrading

- Generate again (a vendored app runs `codegen project update` first), then make and run a migration with drizzle-kit:
  `deleted_at_source`, nullable, on each synced entity with `soft_delete`.
- **Without `soft_delete`, rows are now really gone.** Run `codegen entity validate`: it names the direct references and links that would refuse a delete.
  Look yourself at every `on_delete: cascade` onto a synced entity, parts included: those rows go too, and it
  names them only where they are other tenants'. To keep the old way, write `integration.sink.delete: tombstone`.
- A sink you wrote, or an override of `softDeleteByExternalId`, takes the new name, and `findByExternalId` answers
  `{ record, deleted: null }` (or `null`). TypeScript names each.
- A repository you wrote says `delete: <value>` in its `integrationConfig` where it said `softDelete`. A synced table you
  wrote, with `soft_delete`, needs the column `deletedAtSource` too: without it every upsert fails while running.
- If you undelete a row with your own code rather than `restore`, empty both `deleted_at` and `deleted_at_source`.
- A handler of `_deleted` has only the payload: the row may be gone.
- A person's delete of a synced row lasts only with `soft_delete`: without it, the source's next send makes a new row.
- A row deleted before the upgrade counts as a person's: it stays deleted.
- **Rows that the old version left behind.** A synced entity without `soft_delete` can have two sorts. **Run both queries before
  the first sync on the new version:** later the first one also lists what a `tombstone` entity let go on purpose. Write
  your table and tenant column, and for `<entity>` the subscription's `domain`, which is what the log's `entity_type`
  holds. For an entity with no tenant, leave out what names the tenant.
  - **The delete went through:** the row is there without its external id, and the source sending the record again makes a
    second row beside it.

    ```sql
    select distinct t.id, t.tenant_id from accounts t
    join integration_run_items i on i.local_id = t.id::text
    where i.entity_type = '<entity>' and i.operation = 'deleted' and i.status = 'success' and t.external_id is null;
    ```

    **What to do:** delete each with the service's `delete(id)`, after pointing what refers to it at the newer row, if
    there is one. Keep those that you want as the app's own, and all of an entity with `delete: tombstone`: there the row
    is meant to stay.
  - **The delete failed:** on a tenant-scoped entity only the first such delete of a tenant went through, since the old
    unique took two rows without an external id for one. The others are there with their external id, as if nothing
    had happened, and the source won't name its delete again.

    ```sql
    with items as (
      select i.*, s.adapter from integration_run_items i
      join integration_runs r on r.id = i.integration_run_id
      join integration_subscriptions s on s.id = r.subscription_id
      where i.entity_type = '<entity>'
    )
    select distinct t.id, t.tenant_id, t.provider, t.external_id from accounts t
    join items i on i.external_id = t.external_id and i.adapter = t.provider
      and i.tenant_id is not distinct from t.tenant_id::text
    where i.operation = 'deleted' and i.status = 'failed'
      and not exists (
        select 1 from items later
        where later.external_id = i.external_id and later.adapter = i.adapter
          and later.tenant_id is not distinct from i.tenant_id
          and later.status = 'success' and later.operation <> 'deleted' and later.created_at > i.created_at
      );
    ```

    The last condition leaves out a record that the source has sent since. The subscription's `adapter` is compared with
    the row's `provider`, so that another provider's row with the same id isn't named: if yours are named differently,
    compare them by hand. **What to do:** after the upgrade, see that the record is gone at the source, then delete the row
    with the service's `delete(id)`. Where a reference refuses it, the error names the table. With
    `delete: tombstone`, call the repository's `deleteByExternalId(external_id, provider)` in that tenant instead.

### One request holds at most 20 calls, over tRPC and MCP

A batch had no limit. One request with 60 heavy lists, by somebody who could only read, kept another tenant's read of one record waiting for 48 seconds. A tRPC batch and an MCP body that is a list hold 20 now; a longer one is a
400, and nothing of it runs.

**Upgrading:** set `maxItems: 20` on your tRPC client's `httpBatchLink`, or a page that asks for more at once is refused. It needs `@trpc/server` 11.15.0 or newer: `bun add '@trpc/server@^11.15.0'`. `entity new` says so when an
older one is installed. With a vendored runtime, `codegen project update`.

### Big first loads of a live feed take turns by person

A big answer of a live feed with custom fields waits for its turn. All of them stood in one queue, so somebody who asked for forty at once held up
everybody else's for as long as those took. The turns go round by person now: anybody else waits for the one that is being made, and for one of
each other person who waits. With a vendored runtime, run `codegen project update`.

### Live rows keep their letters on Bun

- **A generated frontend that runs on Bun, as its tests do under `bun test`, got every letter outside ASCII wrong in a live row:** "Brötchen"
  came out as "BrÃ¶tchen". Chromium and Node have no such fault. Generate again (`codegen entity new --all`).

### A far page of a list costs what the first one does, or close to it

- **A generated list read the custom fields and the joined rows of every row an offset skipped,** and dropped them. With many records a
  far page, or one past the end, took far longer than page 1. It now picks the page's ids first and reads the rest for those rows alone,
  still in one statement. Generate again to get it.

### On Node, a refused request no longer blocks the next one on its connection

A request that was refused before its body was read left the connection open, and the next request on it got no answer until the connection was cut. Behind
a proxy that keeps its connections to the app, that was somebody else's request, and a `POST` of theirs ended in a 502. The refusal closes its connection now.

- **Nest:** a `POST` to a live feed (over 1 MB, not JSON, no such feed, no permission); the next request waited six seconds.
- **Hono on Node:** any request over 100 kB, and a live feed's; half a second. Hono on Bun was not affected.
- Generate again; with a vendored runtime, `codegen project update` first.

### One run of a subscription at a time (SYNC-LOCK-1)

Spec: `docs/specs/SYNC-LOCK-1.md`. Before, nothing stopped two runs of one subscription: events came twice, an old value
could be written over a new one, and a killed run's row said `running` for good.

- A run holds a lease on its run row. A second start is refused at once: 409 `integration_already_running`. A killed
  run's subscription is free within 30 seconds, and the next start closes its row.
- A start that can't get its lock within 2 seconds is another error, 409 `integration_subscription_locked`, with a
  warning in the log: something holds the row, and there may be no run.
- **Two webhook deliveries at the same moment are enough for a 409** when a handler syncs directly, with no long run at
  all. A provider that doesn't send a delivery again loses its records, which were written before this release. Store
  the delivery by starting a job with the records as its input, and let the job's step sync them with a long retry
  policy (the integration skill's webhook example).
- A source that gives nothing for 15 minutes loses its place. `integration.silent_source_minutes` changes that.
- A run that was closed by another start writes no log row, moves no cursor and throws `integration_run_lost` (409).
- Stopping the app ends each run after the record in hand, closes it and saves its cursor. **`execute` then throws**
  409 `app_is_stopping` (with `runId`), as it does for a start while the app stops. It returns no `failed` result.
- `@pattern-stack/jobs`: an error with `processStopping: true` fails nothing. The step or chunk is left for another
  process with no attempt spent, and the executor that saw it takes no more work. A `JobStore` of your own has
  `returnAttempt`. It comes with the jobs package of this release.
- A run of a subscription that isn't there, or isn't the tenant's, is a 404 with no run row.
- The cursor is read when the run is opened, and saved in the transaction that closes it. The run log's transactions
  are `read committed`, whatever the database's default is.
- On Nest, `SUBSYSTEM_MODULES` lists the integration module first, so the runs are asked to stop before the event bus
  waits for its subscribers.

#### Upgrading

- **A migration:** one nullable column, `integration_runs.lease_until`. With `runtime: vendored` run
  `codegen project update`, then `codegen subsystem install integration --force` (commit first: it writes over the
  subsystem's files and its schema file, and keeps the config block). Then generate again (`codegen entity new --all`)
  and make the migration.
- **Stop the old workers before the new ones start.** The old version renews no lease, so the new one closes its runs
  while they still write.
- A schedule or a job that polls takes `integration_already_running` as nothing to do. A webhook handler starts a job.
- **Breaking:** a test double or a backend of your own: the run recorder's `startRun` takes a second argument and
  returns `cursorBefore`, it has `renewRun`, `recordItem` refuses a closed run, and `completeRun` takes a third
  argument; the cursor store's `get` and `put` take the transaction. An `IntegrationRunner` you construct yourself
  takes `runs: new RunsInHand()`, and you call its `stop` when the app stops.

### The first ten minutes: the version, the secrets, and what to install

- **`codegen --version` said `0.0.0`** in every installed package. It reads the package's own `package.json` now.
- **`project init` writes a `.gitignore`** (`node_modules/`, `dist/`, `.env` and `.env.*`, but not `.env.example`) where the folder has none.
  One that is there is left alone: see that `.env` is in it.
- **`entity new` names what the generated frontend needs installed,** with the line to type: a package that is missing, and one in another
  version. `bun add @pattern-stack/frontend-patterns` with no version gives an older one, and the tree didn't compile. In `--json` it is
  `frontend.needs`. The browser guide has the whole line too.
- The README begins with Nest and Hono side by side, and the guide of each.
- The generated frontend's `index.ts` says that the `overrides` entry does nothing in a project that is installed already, until its lock
  file and `node_modules` are deleted and installed again.

### `entity new` names a package in another version (HONO-5)

#### Added

- **On `wiring: pattern-stack`, `entity new` warns when Hono, its Node server, tRPC or MCP's server is installed in a version codegen doesn't
  work with,** and prints the line to type: `hono 5.0.6 is installed, and codegen works with ^4.13.0. Run bun add 'hono@^4.13.0'`. It is in
  `needs` of `--json` too. Until now `bun add hono`, which brings Hono 5, or an older Hono 4 showed as the package manager's warning at most.

### A number is a number, on every way in (NUM-1)

#### Changed

- **A `decimal` in a create or an update is a text (`"12.50"`, `"1e-7"`) or a JSON number,** with or without `min:` / `max:`. `"NaN"`,
  `"Infinity"`, `"0x10"`, `"1_000"`, `["1"]`, `""`, `".5"` and `"+1"` were saved, or a 500; each is a 400 that names the field. So is a text of
  more than 100 digits, one past 1.7e308 (`"1e400"`), and a JSON number with more than 15 or past 9007199254740991, which may have been rounded on the way. Send an amount
  as text: a JSON fraction such as `12.3000000000000000001` is `12.3` before anybody can see it, and a sum in floats
  (`59.969999999999995`) is refused.
- **An `integer` is a whole JSON number that a 32-bit column holds.** One past it was a 500.
- A search's filter by a decimal and a custom field's number take the same forms, so both take an exponent (`1e3`, `1e-7`). The API document
  shows a decimal filter as text with a pattern, not as a number. The words of a refused decimal are `expected a number, as 12.50`.
- An `example:` that a create would refuse is refused, and so is a `default:` of an `integer` or a `decimal` that a request couldn't send
  (`abc`, `"NaN"`, `"7"` or `1.5` on an integer).
- **A NUL character in a text or in JSON is a 400**, code `invalid_character`, over REST, tRPC and MCP, in a write and in a search. It was a
  500, or over MCP "part of the change may have been made". The log has a warning with what Postgres said.
- Every `decimal` column has a CHECK, `<table>_<column>_range_check`, that refuses `NaN`, `Infinity` and `-Infinity`, with
  or without `min:` / `max:`, a junction's `confidence` and declared decimals among them. A sync, an import and a
  repository don't pass a request's schema, so this is what holds them. On SQLite it also refuses text that is no number.
- Where that name is over 63 bytes, the column in it is eight hex characters, and the table too if need be. A long name with `min:` / `max:`
  was a generation error.

To upgrade: with `runtime: vendored` run `codegen project update` first, then `codegen entity new --all`, then `codegen junction new --all`
if you have junctions (without it their tables get no CHECK), and make a migration. It adds or changes one CHECK for each decimal column, and fails on a table that already holds a NaN, so look first, in each
such column:

```sql
select id from payments where amount in ('NaN', 'Infinity', '-Infinity');
```

A junction has no `id`: select its two keys. Put each row found right (the number it should have been, or `NULL` where the
column takes it), then migrate. With a push (`codegen project database --push`) do the same: a push stops on such a row,
and what drizzle-kit changed before it stopped stays. `sum()` over a column that holds a NaN is `NaN`.

### A search's filter takes a range (RANGE-1)

#### Added

- **`from`, `to`, `over` and `under`** on a filter whose type has an order: an `integer`, `decimal`, `date` or `datetime` column a search names under
  `filters:`, and a `number`, `date` or `moment` custom field. `amount.over=100` in a query string (`fields.budget.over=100` for a custom field),
  `amount: { over: '100' }` over tRPC, MCP, a command and in code. `from` and `to` include the value, the others leave it out. A moment needs its
  offset, and in a column it stands for its whole millisecond. A search matches at most 20 values of custom fields, each end being one.

#### Changed

- An entity whose search has such a column generates other code: the filter's type is the value or a range of it. With `runtime: vendored` run
  `codegen project update` first, then `codegen entity new --all`. No migration.
- A custom field's filter written as an object is read as a range, so `{ eq: 'won' }` is refused by the word, or by the field's type.
- A decimal's filter is text or a number: a list, a text of more than 100 digits and a JSON number that may have been rounded
  are a 400.
- A custom field takes a moment without seconds, `2027-03-12T09:30Z`, as a column does.

#### Fixed

- A filter or a value named `__proto__` was dropped, so a search answered with every record. Hono and MCP now refuse it (Hono 4.13.0 or later: an older
  one drops the name too, so the app asks for that). Under Nest, Express's parser still drops the name before the app sees it.

### The Redis event bus keeps its address and its messages out of the log

#### Security

- **`RedisEventBus` wrote the whole address of Redis to the log at every start, the password included**, since April 2026.
  The line now names the host, the port and the database. If you run the Redis bus with a password in its address, look
  at who can read those logs, and change the password. An app on the Postgres or the memory bus was never touched.
- An address the client can't read ended the start with an error that repeated it. The error now says how to write one.
- **What `publish` and `publishMany` throw when Redis refuses carried the refused command:** the user and the password, or the
  whole event. An app that logged such an error, or didn't catch it, printed that. It carries only Redis's words now, with
  `***` for the user.
- A message that isn't valid JSON was quoted in part. The line now names its channel only.

#### Changed

- **An address with an `@` after its host is refused at the start.** A `/`, `?` or `#` in a user or password that isn't
  percent-encoded puts it there. An `@` in the query (`?password=a@b`) is written `%40`.

### Three answers that were a 500, and a name that is taken twice

#### Changed

- **A row that must be in a workspace, created by somebody whose sign-in says `tenantId: null`,** is a 400
  `workspace_required`, as when the sign-in names none.
- **A new row that would belong to somebody whose rows the caller can't write** is a 403 `row_of_somebody_else`. A
  sign-in with `scope: 'org'` that leaves the person out of `orgUserIds` runs into it; the log says so once.
- **An upsert onto a key that a row the caller can't change already has** is a 409 `key_out_of_reach` from a route of yours.
- **A field with the name of a relation of its table is a generation error**: a relationship `account` beside a field
  `account`, a link's field named like one of its ends, a field `contacts` on an entity that a link joins to contacts.
  Before, codegen generated it and the app didn't start. Rename one of the two.

### Somebody taken out is sent no change their request was waiting for (SYNC-2)

Who is asking was looked up when a live feed's request came. One that waited could still bring somebody who had been taken out of the
workspace, or had lost the right, the next change, up to 20 seconds later.

- **Now it is asked again just before the change is sent,** and they get the refusal instead. It costs one more look-up of your sign-in for a
  change that was waited for, and none for a wait that ends with nothing.
- The rows a page already had stand until its waiting request ends, as before: up to 20 seconds.
- **On Nest** a step of your own that enters somebody (`enterRequest`) is not asked again: the first answer stands there.
- **`createFeedServer`'s function takes `{ requester, again }`** where it took the requester. The generated routes do; only a server of your own over it has to.

### Somebody taken out of a workspace (ID-1)

#### Changed

- **`GET /workspaces/mine`, `GET /users/me` and `POST /workspaces` answer whoever is signed in,** also where the request names a
  workspace they aren't in or something that is no id, over tRPC too. Before, they were a 403 `not-a-member` or a 400
  `bad-workspace`, and an open page couldn't find its way out. They run in no workspace and with no role; everything else is refused as before.
- **Identity's refusals can be shown to a person.** They no longer hold a user's or a workspace's id: `you aren't a member of
  this workspace: choose one you belong to, or ask an owner of this one to add you`. The `code`s are the same. The error
  `runAs` throws says the same, with both ids in its `cause`, for a log.

#### Documentation

- What a page does when somebody is taken out of a workspace while it is open: `docs/consumer/identity.md`.

### An import records what it changed, and only that (IMPORT-1)

Spec: `docs/specs/IMPORT-1.md`; the author's view is "`natural_key: true`" in `consumer-skills/entities/yaml-reference.md`.

#### Changed

- **`upsertByNaturalKey` publishes the declared event**, `_created` or `_updated`. Before, it recorded lifecycle events only.
  An import of 2,000 new rows now starts 2,000 runs of a job on `_created`; the same file again starts none.
  A soft-deleted row that changes records its lifecycle event only.
- **A row whose values are the same is left alone**: no new `updated_at`, no row version, no event. The result is
  `{ row, created, changed }` (a child's also has `baseCreated`). `upsertMany` leaves such rows alone too, and still
  records nothing.
- **A child upsert that changes only the child's table now moves `updated_at`,** which is the base's.
- **`upsertMany` takes a batch of any size** (before, too many values for one statement failed), and writes it in one
  order of its own (a row after the rows of the batch it names), so that two batches of the same rows, naming the same
  columns, don't deadlock whatever order they came in.
- **A unique value can't move from one row to another inside one batch** (a "main" flag, a rank): it may be a 23505. Make
  two calls in one transaction, the row that gives it up first.
- **Two batches that name one row with different columns can now deadlock, also in the same order.** A batch of its own is
  run once more; in your transaction it is an error.

#### Upgrading

Generate again, then:

- **Take out a publish of your own beside an upsert**, or the event is recorded twice.
- **A repository of your own behind a `BaseService`** (a test's stand-in) needs `isDeleted(row)`.
- **A hand-written `emitUpserted(row, created, baseCreated, tx)` no longer compiles:** call
  `emitUpserted(result, tx)` with what the repository returned, and give its `writing` `['created', 'updated']`.
- **A job or a check that waited for an event, or a new `updated_at`, on every import run** gets neither for an unchanged row.
- A loop of `upsertByNaturalKey` with no transaction of its own is slower than before: each call opens one. Pass one `tx`,
  or use `upsertMany` where no event is wanted.

### Events of one moment keep their order (EVENT-ORDER-1)

Spec: `docs/specs/EVENT-ORDER-1.md`. Events that one transaction published in the same millisecond could be handled in any
order, so `updated` before `created`. `domain_events` gains `seq`, a `bigint` identity: the queue reads `occurred_at, seq`
and `listEvents` orders and pages by it, newest first. A job that needs the last state still reads the row: jobs that two
events start run side by side. What may be counted on, and what may not, is in the events skill, "Ordering".

#### Upgrading

- **A migration, and it rewrites `domain_events`**, which nothing can read or write meanwhile. See "To the release where
  events of one moment keep their order" in `docs/CONSUMER-SETUP.md`, before you run it.
- With `runtime: vendored`: `codegen project update`, then `codegen subsystem install events --force`.
- A `nextCursor` of `listEvents` taken before the upgrade is read as none: the list starts again at its first page.

### A sync compares every column it writes (SYNC-DIFF-1)

Spec: `docs/specs/SYNC-DIFF-1.md`. The differ left columns out by their name, whatever entity they belonged to. A change
in `type`, `fields` or `last_modified_at` alone was lost with the run `success`, and a new record with a value only there
was never created.

- **What is compared is what is written.** Each sink says of every key of the record how it is compared
  (`IIntegrationSink.compares`, required); the generator prints it. A runner over a sink without it, or with a word
  there is no comparison for, is refused when it is made. A key of a record that nobody names is not compared:
  one warning a run names it, since a change in it alone is not noticed.
- A record with no row here is always a change.
- A decimal is compared by its amount, a moment by its instant (to the millisecond, whatever the offset), a boolean as
  `true`, `'true'`, `'t'`, `1` or `'1'` (and the same for false), a `json` value by its content (`"10"` and `10`
  differ), a uuid without regard to case, and a text as it is stored (a number is its text, so `'02139'` and `2139`
  differ). `''` for a parent that isn't synced is `null`. A record sent in these forms and read again is no longer an
  `updated` row and an event.
- **Still a change at every read,** because the column stores them in another form than sent: a boolean, a `Date` or an
  object for a text column; spaces that Postgres cuts off at `max_length`; `'nan'`, `'inf'`, `'0x10'` or `'1_000'` for a
  decimal; a uuid without dashes or in braces; another word for a boolean (`'yes'`, `'on'`, `'TRUE'`); a day written as
  anything but `2027-03-12`; a moment with an offset for a `timezone: false` column, and one without an offset where the
  database's time zone isn't UTC; an encrypted value encrypted anew at each read.
- A sync never moves a row to another owner, and no longer reports one as a change.
- A field of a synced entity may not be named `fields`, or `<relation>_external_id` beside that relation to a synced
  parent.
- `integration.differ` (`ignore`, `unignore`), `IntegrationModule.forRoot({ differ })`, a job's `differ`, the options of
  `DeepEqualDiffer` and `Change.providerChangedFields` are gone.

#### Upgrading

- Generate again (a vendored app runs `codegen project update` first).
- Each `<entity>.sink.ts` you have needs `readonly compares = default<Entity>Compares;` (import it from
  `./<entity>.sink.generated`). TypeScript names each file, and a run over a sink without it is refused. A sink with a
  widened record, or one you wrote by hand, names its own keys, `'not_compared'` for one it doesn't write.
- **You may see a new warning, once a run:** "not in EmailSink's `compares`: threadId, …". An adapter of a surface package
  (calendar, mail, transcript, messaging) gives its whole record, and your sink writes only your columns. Nothing is wrong
  with the run. To end it, name these keys in `<entity>.sink.ts`:
  `readonly compares = { ...defaultEmailCompares, threadId: 'not_compared' };`. If your sink does write one, name how it is
  compared instead: a change in it alone is lost until you do. The line also says which of your columns the record has no
  key for, and which key is a synced parent that `buildWrite` doesn't hand on: those columns stay empty.
- A differ of your own has to take `compares` as its third argument. One that still takes the list of changed fields
  there compiles where it is bound untyped, and nothing can see it at run time: change it.
- Remove `integration.differ` from `codegen.config.yaml` and `differ` from a job's YAML, and any
  `new DeepEqualDiffer({ ... })`. To leave a column alone, put it in `integration.sink.exclude_fields` on the entity. A
  column that was un-ignored (`deletedAt`) is compared like any other now.
- A field with one of the refused names has to be renamed, with a migration.
- **The first run after the upgrade can find changes that were missed for months:** more `updated` rows than usual, and
  their events. For what the source no longer sends, run once from the start.

### A synced record is one transaction (SYNC-TX-1)

Spec: `docs/specs/SYNC-TX-1.md`. In a sync, a record's row, its change event and its log row are written together or not
at all. Before, a process killed or a publish failing between them lost the event for good, and a cut connection passed
the record over with the run `success`.

- A record's own error is passed over, as before. Any other (a cut connection, a deadlock, a timeout, a missing column, a
  failed publish) is tried once more; then the run **stops before that record**, `failed`, and says which and why. The
  next run goes on there.
- The log keeps Postgres's words and code, without the value it refused.
- After a source that breaks, the next run reads the records of the last time again, as `noop`. A source that gives
  several changes of one record in a run has them played again: events can double, and without `soft_delete` a delete
  followed by a create makes a new row.
- A value Postgres can't read is the record's own, wherever it was refused. Half a character in a changed field becomes
  U+FFFD in the event and the log row, so a title cut inside an emoji no longer stops a sync.
- A record with no usable external id is passed over and logged as `(no id)`, with the record before it.
- Custom fields (`eav: true`) are read on the write's transaction, not on a second connection. A generated repository's
  `list` takes the transaction as a second argument.
- A delete that is read again does nothing: no second stamp, no second event.
- On the `redis` bus an event can now go out twice, or without its row, where before it could be lost. The memory
  backends roll nothing back.

#### Upgrading

- **Breaking:** a sink you wrote, or a sink method you override, takes `tx` last and uses it for every statement. It
  still compiles without it: the runner warns once and calls it before the transaction, and its row can then be kept
  without its event. Don't catch a database error on `tx`, and don't call a provider's API inside the write.
- With `runtime: vendored` run `codegen project update` first. Then run `codegen entity new --all`: the generated sinks
  take `tx`.
- **Breaking:** a test double of the run recorder adds `transaction(work)`.
- A stopped run is returned, not thrown. A job that runs a sync has to throw when `status` is `failed`, or its step
  counts as done.
- No migration.

### A live list no longer stays empty for 45 seconds without a word

Electric can forget a request that comes in the moment it makes a feed: the second of two at once, as React's strict mode sends them,
or two tabs of one person. The page was empty until Electric gave up on it, and said nothing.

- **The server asks once more** when Electric hasn't begun to answer after 3 seconds, and is answered at once.
  Each time is a line in the server's log, with how many there were since it started.
- **A page says `unavailable` when a feed's question has had no answer for 20 seconds,** whatever the reason, and asks anew after 60.
  An answer that has begun is never cut, so a big table may take as long as it needs.
- Generate again; with a vendored runtime, `codegen project update` first.

### An entity may be called `post`, `query`, `base`, `case` or `db`, and a name that can't work is refused (#833)

Such an entity generated without a word and didn't compile: its controller took `Post` from Nest beside its own class, and under pattern-stack a `module.ts` held it as `const case`. Codegen's side of each has another name there now.
What the generated files give is called as before, and nothing changes for any other entity.

The rare rest is refused by `entity validate` and `entity new`, with what to rename: a class that a generated file imports (`row_filter`, `list_options`, `optional`), a table exported as `text`, `date`, `index` or `sql`, the entity `t`, and with
`generate.frontend` also `live`, `field_type`, `field_importance`, `b_tree_index` and `use_list_options`.

### Two entities that lead to one name in the browser are refused, and an entity may be called `client`

With `generate.frontend`, `task` and `task_list` both gave `useTaskList` (`create_task`, `task_summary` and others clash in the same way): everything was generated without a word, and the tree didn't compile. `entity new` and
`entity validate` stop now, before anything is written, and name both entities and what they share. Rename one of them.

An entity called `client` was written over the browser's own `api/client.ts`. That file is `request.ts` now, beside `server.ts`, where no entity has a file. **Generate again, then delete `api/client.ts`** where you have no
entity of that name; an import from it reads the generated root.

### A refused request says why in the browser

A generated hook's `error`, and what an api call rejects with, said `POST /receipts → 400 Bad Request` whatever the server had answered. It is a `RequestProblem` now, with the server's own words as its
`message` (`lines.0.amount: expected a number, as 12.50`), and `status`, `code`, `fields` and `issues` for a form. Generate again. Where your code reads the old text, read `status`.

### A live list shows what others add

`use<Entity>List` of an entity with `sync: electric` never showed a row that was added after the page had loaded, by somebody else or in another tab, and said nothing: the row was in the feed and in
`useLiveQuery`, and the list was the page it had asked for once. It asks for that page again now when the feed's rows change, so it has the server's rows, order and count. Generate again.

**It costs requests:** while rows change, at most two list requests a second from each open page, none from a tab in the background. A query of your own over the collection (`useLiveQuery`) needs none.

### A page that was offline has the new rows as soon as it is online

A live page asked again after a pause that grows to half a minute, so after ten seconds without a connection it took up to eleven more to be right. Now it asks at once when the browser says that it is online. While offline it says after a second that its rows may be old (`unavailable`), and asks every five seconds, since a
server on the same machine is there without any network. Generate again.

### Adding a column to a live entity no longer empties the open pages

After a migration Electric doesn't know a new column for up to a minute. It refused the feed, the app passed that on as the page's own mistake, and every open page dropped its rows until somebody loaded it anew. The app answers
503 `feed_not_ready` now: pages keep their rows and go on by themselves, and say `unavailable` only when it lasts longer than a minute. The server's log names the column, once. Generate again (with a vendored runtime,
`codegen project update` first).

### A save on a page with no list open no longer says that it failed

`useCreate…` and `useUpdate…` of an entity read over REST ended in `SyncNotInitializedError` when nothing on the page had
opened its list, though the server had saved. They resolve with the saved row now. Generate again.

### A calendar date is a day, everywhere (DATE-1)

Spec: `docs/specs/DATE-1.md`. A `type: date` field was a `Date` at midnight UTC, so it was another day west or east of Greenwich. It is now the text `2027-03-12`. A request says which moment a `datetime`
is, and `null` is no longer stored as 1970.

**First:** with `runtime: vendored` run `codegen project update`, then `codegen entity new --all`. With the package runtime, only regenerate.

What an app must change:

1. **A `date` in your code is a `string`.** `tsc` names each use. `row.dueOn.toISOString().slice(0, 10)` becomes `row.dueOn`.
2. **What you send:** a day as `2027-03-12`, and a moment with its zone (`2027-03-12T09:30:00Z`; the seconds may be left out). A request takes a moment or a `timezone: false` time in the years 100 to 9999; a day keeps
   its years. Some languages send `0001-01-01` for "not set": leave the field out, or send `null`. `Date.now()` is refused.
   For an `<input type="datetime-local">`, in your own client send `new Date(input.value).toISOString()`, which uses the visitor's own zone, and for a `timezone: false` field send `input.value` as it is. In generated page code
   both fields are a `Date`: write `new Date(input.value)`, and for a `timezone: false` field ``input.value ? new Date(`${input.value}Z`) : null``, which stores the time as typed (without the `Z`, 09:00 in New York is
   stored as 14:00).
   **A `Date` for a day:** a request, a command and `tsc` refuse it (a request and a command for a `timezone: false` field too). A service does not check at run time: called with `any`, or from a script that runs unchecked,
   it stores it, and east of Greenwich as the day before. `tsc` takes any text for a day, so `'03/04/2027'` and `someDate.toISOString()` compile.
3. **In the browser a day is a `string` too,** from a feed, over REST and in a write's answer, and it is sent as that text. `tsc` names each use of one as a `Date`. It does not name these, so look for them in your pages:
   `new Date(row.dueOn)` and date libraries that take text still compile, and show the day before west of Greenwich; a date picker's `Date` is midnight where the visitor is, and its `toISOString().slice(0, 10)` is the day
   before east of Greenwich, so build the text from `getFullYear()`, `getMonth()` and `getDate()` (an `<input type="date">` value is the text already); `toString()`, `toLocaleString()`, a template and JSX show `2027-03-12`;
   `+row.dueOn` is `NaN`; a value you compare a day with in a live query's `where` must be the text too, and so must one typed `any`. Days sort and compare as text in the order of the days.
4. **An event field that holds a moment (`received_at`) must say `datetime`.** Over an entity's own column the generator says so; in your publisher `tsc` does. Code it can't see (the plain bus, a payload typed `any`)
   still publishes, with a warning: look for `[TypedEventBus] payload validation failed for`. Drain the outbox first.
5. **A synced record wants the day.** Cut the vendor's timestamp yourself, in the zone that vendor means; the sink refuses anything else, and names the field.
6. **YAML that no longer validates:** an `example:` with a time on a `date`; an example with no zone on a `datetime` (a `timezone: false` one has none); a `default:` on a `date` that is neither `now` nor a day, and one on a
   `datetime` that isn't `now`.
7. **Rows already wrong stay wrong.** Look for 1970-01-01 in required columns. Nothing can find a day stored early by code east of UTC, or 30 February stored as 2 March.
8. **Showing it:** `new Date('2027-03-12')` is still midnight UTC, so a formatter shows the 11th in New York. Format with `timeZone: 'UTC'`. The default date cell of `@pattern-stack/frontend-patterns` 0.2.0 has this
   bug and needs its own fix.
9. **A search by `createdAt` needs a moment,** and a day alone is a 400. An MCP client that read `wrong-date` reads `invalid-input`.
10. **A new SQLite table has a check that a day is a real one.** A table that exists doesn't gain it.
11. **Answers and events change their form for a client that isn't generated here.** A day was `2027-03-12T00:00:00.000Z` and is `2027-03-12`, in every REST answer and in the recorded `created`, `updated` and
    `field_changed` events. Events already in the table keep the old form: nothing rewrites them, and they are not checked when they are delivered or read back. Drain the outbox first; code that reads older events takes
    both forms (`value.slice(0, 10)` reads either).
12. **`findByDateRange` of an `Activity` takes what its recency column holds:** days as text over a `date`, `Date`s over a moment. Anything else throws. Both ends are inclusive.

### A soft-deleted row's unique value is free again (UNIQUE-1)

Spec: `docs/specs/UNIQUE-1.md`, step B; the author's view is "Uniqueness" in `consumer-skills/entities/yaml-reference.md`.

#### Changed

- **On a `soft_delete` entity a unique covers the live rows alone,** so a new row can take a deleted row's value.
  `restore(id)` is then a 409 if it did. **Write `after_delete: taken` where a value must never be used twice.** A
  `natural_key` and `external_id_tracking` stay taken. A `where: "deleted_at IS NULL"` written by hand still works. You can
  take it out; keep the entry's `name:`, or drizzle-kit asks whether the index was renamed.
- **Refused at generation:** `nulls_not_distinct: true` over live rows; a unique on a part or a kind of soft-deleted rows
  until it names the owner's key or says `after_delete: taken`; `after_delete: taken` where it says nothing.
- **Such a unique is no conflict target:** `upsertMany` over its columns throws, a field's `unique: true` included, and a
  hand-written `ON CONFLICT` fails. Say `after_delete: taken` to keep it whole.
- A field's `unique: true` over live rows no longer serves as the index of its column: an `index: true` beside it prints,
  and a reference gets `<table>_<col>_idx`.

#### Upgrading

A migration, or `codegen project database --push`, drops each such index and makes it again under the same name, and asks
nothing. Every new rule is weaker, so no row can stop it. Once two rows, one of them deleted, hold one value, the old unique
can't be built again.

- **A bare `drizzle-kit push` leaves an index that had a `where:` as it was, and says nothing.** Use codegen's push.
- **On SQLite, drop each unique index of a `soft_delete` entity before you apply the `.sql` files again:** they only create
  what is missing, so the old rule would stay.
- Where the tenant can be empty, one rule becomes two indexes, and the second's name ends in `_no_tenant`. A `name:` too long
  for that is refused: shorten it.

### A push brings a changed index (DATABASE-1)

`codegen project database --push`, `codegen dev up` and Studio now replace an index whose `where:`, order or expression changed
under one name, as they do a changed CHECK. drizzle-kit leaves both as they were. A unique that rows refuse keeps its old rule,
and the push fails with the query that lists the values. `--json` has them in
`indexesChanged` and `rulesLeft`.

### An owner and its parts, saved in one request (PART-4)

Spec: `docs/specs/PART-4.md`. Nothing in the YAML changes: a `part_of` is enough.

- **An owner's create takes its parts** as lists under their `inverse` names, at most 100 rows each, and saves all of it or
  nothing. What is wrong in a row is answered with its place (`lines.1.categoryId`). An update takes no parts.
- **A create's answer has those lists,** `[]` when none were sent. A body without them does what it did.
- **Who may:** creating the owner is enough. A part that declares its own `create` permission asks for that as well.
- **MCP says what a row of a list takes** (`describe_entities`, `takes_parts`) and refuses a wrong name, choice or date in
  one by its place.
- **The generated browser client sends them too.** An owner's create type has the lists, its hooks put the rows of a part
  read over REST into its collection and ask every part's lists again.
- Run `codegen entity new --all`; with a vendored runtime, `codegen project update` first.

### Two writes in each other's way (RETRY-1)

Spec: `docs/specs/RETRY-1.md`. A write that Postgres ends to break a deadlock (`40P01`), or for a serialization failure
(`40001`), is run once more; if that fails too the answer is **409** `try_again`, not a 500. In a transaction of yours
nothing is retried: you get a `GivenUpError`; let it go up. Generate again: services generated before don't ask for the
retry, so with events on they answer the 409 after one try.

- **Breaking:** a save of custom fields that deadlocks is `try_again`, not `custom_field_changed`.

### A column declared twice is refused

A field or a key under a column codegen adds (`updated_at` with `timestamps`), and two names that become one key (`dueAt` beside `due_at`), are refused by name where one used to replace the other without a word.

### A service's `get` and `page` give public columns, and `public<Entity>(row)` does it for any other row (breaking)

A route of your own that returned `service.get(id)` gave out every column, what the vendor sent among them. Now `get`,
`page` and `search` give what the generated routes give, and `src/generated/public.ts` has `publicContact(row)` and its
like for a write's row, `list`, `findById` or a query, related rows included. `pickOutput` and `pickOutputPage` are gone.

To upgrade: a bare `get` or `page` no longer has the hidden columns (`provider`, `providerMetadata`, a tenant column
codegen added, a `match:` copy) or a relation to an `api: false` entity (a person's reference, `seen_through`, stays); where you read them, ask with
`get(id, ContactShapes.detailed)` or `page(query, { read: ContactShapes.summary })`, and where you called
`pickOutput(XOutputSchema, row)`, call `publicX(row)`.

### People's names on rows (`seen_through: membership`)

A row that points at a person now says who it is: `GET /purchases/:id` answers `"paidBy": { "id": "…", "displayName": "Bob" }`, over REST, tRPC and MCP, though
`user` has no route of its own. One line on the person's entity does it, and it also says whom a request may see: the members of the workspace it names, and the
person who asks. A write that names anybody else, or an id of nobody, is one and the same 422. Somebody who left reads `null`, and the row keeps their id. Never
an email: only the columns in `shapes.reference`.

Identity's `user.yaml` comes with it. An app with its own `user` and `member` writes `seen_through: member`.

#### Upgrading

- Nothing changes until you add the line, because the vendored `user.yaml` is yours. With `runtime: vendored` run `codegen project update` first. Then write
  `seen_through: membership` in `entities/identity/user.yaml`, and `shapes: { reference: [display_name] }` if it isn't there, and run `codegen entity new --all`.
  No migration.
- **A name goes when somebody leaves.** To keep it, write it on the row: `paid_by_name: { type: string, nullable: true }`.
- **Code with no requester now throws wherever it names a person**: a read of users, a read whose `with` has one, and a write such as `create({ paidById })`, also on an entity
  with no scope of its own. An event subscriber has no requester. Run it as `systemActor(workspaceId)`, or as `systemActor(null)` to see everybody.
- A job for one workspace doesn't find people who have left it. To mail one of them, put `withAllTenants` around that one read. Code that reads users across workspaces needs it too.
- `userId` on your requester has to be the `id` of the person's row. Another id, such as the sign-in provider's `auth0|…`, fails in Postgres, because it is compared with that column.
- A part of a person, and a link with a person at one end, are read only with them: hidden once they leave, and back when they return.
- An entity that a sync writes (`pattern: Integrated`) can't have `seen_through`. A sync that names somebody who left has one failed item for a new row, which says who; a row that has them
  already is still updated. A rule in a sync or a job finds that refusal with `personNotMember(err)`: whose id was sent, and the row; it doesn't say whether that person exists.
- Rows that name somebody who was never in the workspace read `null`. To find them:
  `select p.id from purchases p left join memberships m on m.user_id = p.paid_by_id and m.workspace_id = p.workspace_id where p.paid_by_id is not null and m.id is null;`

### A unique on a `user_tracking` entity is per person (UNIQUE-1)

Spec: `docs/specs/UNIQUE-1.md`, step A; the author's view is "Uniqueness" in `consumer-skills/entities/yaml-reference.md`.

#### Changed

- **A unique on a `user_tracking` entity is per person.** Look at each one: **a value that must be one for everybody, such
  as a token, needs `user: false`**. Only one that a `unique: true` finder looks up by itself is warned of. A field's `unique: true` takes no `user:`: move it to
  `unique_indexes: [{ fields: [token], user: false }]`.
- **Refused at generation:** a unique on a part or a kind of such rows until it says whose (`user: false`, or the key to the
  owner); a `has_one` onto rows that are each one person's; a field's `foreign_key:` to a column other than `id` that no
  unique holds over every row; `user: false` where it leaves nothing out.
- The tenant column may be listed in a `unique_indexes:` entry as its only field: one per tenant, and with `user: false`
  one per tenant for everybody.
- `upsertMany` names `userId` in its key. `upsertByNaturalKey` reaches the row of the person it is for.
- **A `unique: true` finder throws `SeveralRowsError` when two rows fit,** where it returned the first. It names the finder
  and never whose the rows are.

#### Upgrading

Index names don't change, so the migration asks nothing. One exception: where the tenant may be empty, a per-person rule
is two indexes, the second named `<name>_no_tenant`, so a `name:` of your own over 53 bytes is now refused, with a text
that says so. On SQLite, drop each unique index of a `user_tracking` entity before applying the `.sql` files again: they
say `IF NOT EXISTS` under the same name, so the old rule would stay. Migrate and deploy together: until the new code runs,
`upsertByNaturalKey` on a `user_tracking` entity fails and writes nothing, so stop its jobs over the deploy. Migrating back
fails once two people hold one value, or once a key made by hand points at an old unique.

### The event queue goes on while there is work

The Drizzle event bus took 50 events and then waited a second, so an event behind an import's audit events waited
for minutes, and 50 events whose transaction always failed stopped the queue for good. `docs/specs/DRAIN-1.md`.

What an app has to know:

- **A process now delivers without pause while events wait,** domain events before audit events. So a domain event can
  overtake an older audit event of the same row. Subscribers still run one at a time.
- **An event whose transaction fails stays `pending`, with the reason in `error`,** and steps aside: 5 such rows are
  tried again at most once a second, picked at random. A query for failed subscribers now needs `status = 'processed'`
  as well.
- **Events that always fail slow the retry of the others.** Behind N of them, a good event that failed once waits N/5
  seconds on average. Mend the cause, or take those rows out of the queue.
- **Shutdown waits for the event in hand,** its subscribers included. A subscriber that never returns holds it, and a
  subscriber must not await `stop()`.

No column, index or setting is added.

### A crash's line in the log names the cause, and no value (RETRY-1)

The log names the cause of a crash on Nest, and no longer prints a row's values on Hono, tRPC or MCP: one builder
(`crashLine`, `database-steps.ts`) writes the error's name and message and its causes', what Postgres named, and the stack's
frames.

### One connected account for each person and provider

Two sign-ins of one person that finished together could save two rows for one provider. The starter's `connection.yaml` now has a unique on `user_id` and `provider`, and the
second sign-in updates the first one's row. An app that installed the starter takes both files over (`connection.yaml` and `create-or-update-from-oauth-grant.use-case.ts`), runs `codegen entity new --all`
and migrates. The migration stops if a person has two rows already. This finds them, and the older of the two goes:
`select user_id, provider, count(*) from connections group by 1, 2 having count(*) > 1;`

### Who and where of background work

- **A sync run's tenant is no longer dropped.** `integration.multi_tenant: false` is refused in an app with a `tenant_scoped`
  entity, and a tenant that is named is used by the run list and the cursor store either way. Turn the option on, and set
  `tenant_id` on the `integration_subscriptions` rows you have.
  `tenantId: null` is the rows with no tenant, with the option on too, and a cursor save that changes no row fails the run.
- **An event no person caused names no one.** A nullable `updated_by` / `created_by` written by a job, a handler or a sync is
  `null`, not `__system__`.
- **The events list uses a `tenantId` it is given**, with `events.multi_tenant` off too. A table without the column throws.
- **A job run records who started it.** `requestedBy` is what the start passes, else the person signed in (who is really
  there, when they act as somebody else), else `null`.

### The database check asks for the subsystems' tables too (DATABASE-1)

- **`codegen project database --check`** and the line at boot name a table of an installed subsystem (`events: domain_events`, the job
  tables) that no migration made. Run `codegen entity new --all` once, or the check says the project was not generated since.

### Choices are text with a check, not a Postgres enum type (ENUM-1)

Spec: `docs/specs/ENUM-1.md`. Adding a choice or a kind no longer fails at `migrate`.

#### Changed

- **Breaking:** every `enum` column of an entity or a junction is `text` held by a CHECK `<table>_<column>_in`, the
  columns codegen adds for custom fields included. The TypeScript type is the same union. A wrong value written past the
  request's schema is a 422 `check_violation`. The migration drops the enum types: read it before you apply it.
- **Breaking:** the `<field>Enum` constants and `<entity>.enums.ts` are gone. Read the choices from the column:
  `invoices.status.enumValues`.
- **Breaking:** `ORDER BY` such a column sorts alphabetically, not in the declared order.
- **Renaming a choice** needs a hand-written `UPDATE` in the migration, between dropping each check that names it and
  adding it again.
- `codegen project database --push` (and `dev up`, Studio) replaces a CHECK whose rule changed, which drizzle-kit leaves as
  it was; one that rows refuse stays, and the push fails naming them. The role needs the TEMPORARY right.
- **Breaking:** the six closed lists of the integration and bridge tables are `text` with a CHECK too, and their
  `integrationRun…Enum` / `bridgeDeliveryStatusEnum` exports are gone. Read the list from the column
  (`bridgeDelivery.status.enumValues`). An app that has the integration subsystem installed runs
  `codegen subsystem install integration --force` once (commit first), or its tables keep their enum types;
  `project update` brings the rest.
- A key that carries a family's kind is `ON UPDATE CASCADE`: one `UPDATE` of a base row's kind moves the rows that
  copy it. Where a row copies the kind from two parents, both parents are updated in one statement
  (`docs/consumer/drizzle.md`).

#### Refused

- A `checks:` entry or an index's `where:` that compares an `enum` column with a value that isn't one of its choices.
- A `default:` that isn't one of the choices, or an element of an array's default that isn't.

### A write can only name a row its writer can read

A `belongs_to`, a to-one role, a field's `foreign_key:` or a junction's `foreign_key:` field could name another user's private row, or a deleted one, by its id.
Now that write is a 422 `foreign_key_violation`, the same answer as for an id that names nothing. It applies when the target can drop a row from a read
(`user_tracking`, `soft_delete`, or a part or kind of such a row), and to a key onto a tenant's row that the database can't hold to your tenant (a second key
onto the tenant, a part of it with no tenant column, a junction's field). For these keys the body of an unknown id changes too: `constraint` is now `null`. An update that sends back the key the row already has
passes, and leaves that key as it is; for `updateLink`, every link of the pair must have it. An
upsert or a sync may still name a deleted row, and a junction's `integrationUpsertOne` checks nothing. No migration, and nothing already stored is changed.

#### Upgrading

- With `runtime: vendored` run `codegen project update` first. Then run `codegen entity new --all` and `codegen junction new --all`. With the new runtime alone,
  nothing is checked yet.
- Code that names a private row and runs with no requester, or for no tenant, now throws. Wrap it (`systemActor(tenantId)`, or the person): it has to name the tenant.
- No person can refer to a synced row whose owner isn't known. `select count(*) from accounts where user_id is null;` says how many there are.
- Creating a row that names a deleted one, or moving a row onto one, is a 422. Before, it was written and read back `null`.
- To find old rows that name another user's, where the referring row has a user too:
  `select n.id from notes n join diaries d on d.id = n.diary_id where n.user_id <> d.user_id;`. Where it has none, the data doesn't say who wrote it.
- Where the key is `restrict`, the owner still gets a 409 while such a row is there. Clear the key, or delete the row, as the app's own work.
- A second key onto the tenant, or a key onto a part of it, that is meant to name another tenant's row says `cross_tenant: true`.
- Two relationships of one entity that hold their key in one column (`foreign_key:` twice the same) no longer generate: the table came out broken. Give each its own.

### Live feeds are asked for by name, and a page holds one session's rows (breaking)

A generated collection of a live entity now asks your app for its feed by name, at the address and with the sign-in of
every other request, and names no table. Over HTTP/1.1, where a browser holds six connections to one address, at most
four of a page's feeds wait for a change at once: each of the others is asked every 5 seconds, and the console says which.
And every
generated frontend, live or not, is told whose rows its page holds: when that changes, the collections, lists, lookups,
hooks and graph let go of what they hold and ask anew, and what was asked for before is dropped.

To upgrade:

1. **Put `<Session of={user ? `${user.id} ${workspaceId}` : null}>` around the page,** or call `setSession` outside React.
   No feed is asked for until you do. Without it, what was read over REST stays when somebody else signs in.
2. **Change the sign-in first, then say the session.** Where writes may be waiting to be sent, say `setSession(null)`,
   change the sign-in, then say who.
3. Take `frontend.sync.shapeUrl` and `frontend.sync.useTableParam` out of `codegen.config.yaml`: each is an error now, and
   so is any key under `frontend.sync` that codegen doesn't know. Feeds are asked for at `apiUrl` or `apiBaseUrlImport`, so
   a proxy from the browser to Electric can go.
4. A live entity with `load: on_demand` is read over REST for now, with its family.
5. A call that the session changed under ends in `SessionOver`. A query cache of your own that no generated hook goes
   through: give it to `emptyWithSession`. What your app keeps in its own state is yours to empty.
6. An entity called `Session`, `SessionOver`, `FeedProblem` or `FeedId` has that name at the root of the generated code.

How it all goes is in `docs/consumer/sync-gateway.md`, "The generated frontend".

### The Back button no longer shows the last person's rows

After a sign-out and a new sign-in, Back could show rows of whoever was signed in before: from the browser's disk, or on a page
the browser had frozen. The generated REST client now keeps no answer in the browser's cache, and a page lets go of its rows
before it is frozen. What your app shows itself, such as a name, is yours to ask for again (`docs/consumer/sync-gateway.md`).

### The second page of a list no longer goes blank

An entity read over REST has one collection for all its hooks, and that collection asks for the first page by itself. Each
time that answer came, every other row went: a record opened by its id, and the second page of a list, which stayed empty.
Now a row stays while something on the page reads it.

### The tenant's own table is no longer open

The entity your tenant column points at (`household`, for `household_id`) is read and changed only by its own tenant. Before,
anybody with the permission reached every row. Code that reads them all, such as a sign-up check, an admin page or a nightly
loop, says so with `withAllTenants`. A reference to it may now be `null`. `entity new` stops when it can't tell which entity it
is. In an app with tenants it also warns of every entity that all of them read and that doesn't write `tenant_scoped`: write `true`,
or `false` when that is meant, as on identity's `user.yaml`. `project access --check` fails until each has said. No migration. What to write is in the entities skill, "The tenant's own table".

### Migrations are drizzle-kit's

The guides no longer use Atlas: an app migrates with `drizzle-kit generate` and `drizzle-kit migrate`
([Migrations](docs/CONSUMER-SETUP.md#migrations)). Nothing in the generated schema changed, and it doesn't care which tool
reads it. For an app whose migrations are in another tool: `drizzle-kit pull --init` writes a database down as drizzle-kit's
first migration ([From a pushed database](docs/consumer/drizzle.md#from-a-pushed-database)). Read what the next `generate`
writes: a table in the database that no schema file names gets a `DROP TABLE`.

### MCP tells a client more

- `describe_entities` gives a number's lowest and highest value (`min`, `max`), from the YAML. For a decimal nothing said so before the write was refused.
- A tool that needs a workspace on a connection that names none now says where to name it (the `X-Workspace` header, or the path), since no tool takes one.
  Run `codegen entity new --all`, and with `runtime: vendored` `codegen project update` first.

### A part's service can save it with its owner (PART-4, step 2)

Spec: `docs/specs/PART-4.md`. No route takes parts in a body yet.

- A part that an owner's create takes has `createWithOwner(owner, input, tx)` on its service, and
  `requireCreateWithOwner()`. `owner` is the row the owner's `create` returned on `tx`, that object itself. It asks what
  creating the owner asks, not the owner's `update`.
- `BaseService` has `inTransaction(fn)`.
- New runtime file `base-classes/made-rows.ts`: an app that vendors the runtime gets it with the base classes.

### A part's `inverse:` is no column of its owner (PART-4, step 1)

An `inverse:` with the name of one of the owner's columns, or of its base's, is now a generation error (P7). Before,
generation passed and the app failed when it started: `relation name collides with column`.

### A reference that would stop its owner's delete is refused (PART-1, P8)

Spec: `docs/specs/PART-1.md`; the author's view is under `part_of` in `consumer-skills/entities/yaml-reference.md`.

#### Changed

- **Refused at generation:** a `restrict` (the default) or `no_action` reference between two rows one delete of an owner
  takes, where the referring row can be further down than the row it names. Postgres refused that delete, or did by the
  order the keys were created in. A part's reference to another row of its owner's kind stays, where the delete takes no
  other row of that kind: a task others depend on can't be deleted. An owner with `soft_delete` doesn't count, unless a written `cascade` from above deletes its rows. Rows taken
  only by a written `cascade` aren't checked. No generated file changes.

#### Upgrading

- A model with such a reference stops generating until the reference says `on_delete: cascade`, or, on an optional one,
  `on_delete: set_null` with `nullable: true` (not with `match:`). A `fields:` `foreign_key` moves to `relationships:`. Changing `on_delete`
  changes a foreign key: generate and apply the migration.

### Identity: who is in a workspace, and who you are

`GET /memberships` (`memberships.list`, `list_members`) lists a workspace's members by name and role, and `GET /users/me` (`users.me`,
`get_me`) answers your own id, email and name. An app that already has identity must add `permissions: [list_members]` to its
`membership.yaml`, then grant `membership.list_members`: until it does, the member list is a 403 for everybody, and `entity new` says nothing.
To show names, add `shapes: { reference: [display_name] }` to its `user.yaml`. See [identity](docs/consumer/identity.md).

### A row can only point at a row in its own tenant (KEY-1)

Spec: `docs/specs/KEY-1.md`; the author's view is "A reference stays inside its tenant", "What happens when the parent is
deleted" and "`match:`" in `consumer-skills/entities/yaml-reference.md`.

#### Added

- **A reference between two `tenant_scoped` entities is held to the tenant** (#787): its foreign key is
  `(author_id, tenant_id) → members(id, tenant_id)`, so Postgres refuses a row that points into another tenant, from the API, a
  job, a sync or hand-written SQL. A `belongs_to`, a to-one role and a `part_of` follow one rule, and the author writes nothing.
- **`cross_tenant: true`** on a `belongs_to` or a to-one role: this reference may point outside its tenant. Refused with `on_delete: cascade`:
  one tenant's delete would take rows that aren't its own.
- **`match:` can name a column the row already has:** "a note about a customer names only that customer's orders", one key two
  references share, or the tenant column onto a target that holds the tenant without being `tenant_scoped` (a membership).
- **`on_delete: set_null` with a `match:` or a tenant:** it empties the reference and nothing else.

#### Changed

- **The tenant column is NOT NULL** (#868) unless the entity says `tenant_scoped: { nullable: true }`. A declared tenant field must
  say `required: true` or `nullable: true`. A write that names no tenant throws `TenantRequiredError`.
- **Refused at generation:** an entity that is not `tenant_scoped` and refers to one that is, without `cross_tenant: true` (a
  link is refused once, for both ends; it was a warning); a field's `foreign_key:` between two tenants with no `belongs_to` over it; a `has_many` / `has_one` over a column no reference holds.
- **Answers.** A key of several columns names the reference alone, and says "does not name an orders row it may point to": another
  tenant's id and one that names no row get the same 422. A 409 `still_referenced` has empty `fields`, and is also the answer to
  Postgres 18's 23001 (a 500 before). A reference sent without its matched column is a 422, "orderId needs customerId". A
  required `match:` reference that names no row is a 422; it was a 500.
- **Names.** A composite key is `<table>_<relationship>_fk`, or `<table>_<relationship>_<its columns>_fk` with a `match:` or
  a column other than `<relationship>_id`, as every role's is, so a key whose columns change later is a new key and the change goes through. A
  `match:` key and a part's were `…_match_fk`; a plain reference had drizzle's own name, `notes_author_id_members_id_fkey`. The CHECK
  behind an optional one is `<table>_<key column>_needs_<column>_match_check`.

#### Upgrading

- **First look for rows that already point across, and for rows with no tenant.** One of either makes the upgrade fail half way.
  For each reference: `SELECT c.id FROM notes c JOIN members p ON p.id = c.author_id WHERE p.tenant_id <> c.tenant_id`; for each
  table: `SELECT id FROM notes WHERE tenant_id IS NULL`. Give each a tenant, or a reference to a row of its own tenant, before anything
  else.
  An entity that says `tenant_scoped: { nullable: true }` may keep rows with no tenant, but not one that names a tenant's row:
  `SELECT id FROM notes WHERE tenant_id IS NULL AND author_id IS NOT NULL`, for each reference.
  `codegen project database --push` looks for all three itself, for every reference, and stops before it changes anything.
- **A link with no tenant onto a tenant's row stops generation.** Write `tenant_scoped: true` on it, and on what it is part of, or
  `cross_tenant: true` on each such end if every tenant may see which rows belong together. Fill the new tenant column from an end
  before you push: it is NOT NULL.
- Then regenerate, and fix what generation refuses.
- **Where you want to keep the rows, migrate; don't push.** `drizzle-kit generate` (answer "create" for constraints), `drizzle-kit
  migrate`, then `codegen project database --apply`, and `--check` last. A migration that a row refuses is undone whole. A push isn't: a
  duplicate under a new unique, an empty value in a field made required, or one value outside a `min:` / `max:` (a CHECK from this
  release on) stops it halfway. `codegen project database --push` then puts the old foreign keys back; what else it did stays. A bare
  `drizzle-kit push` leaves the database without them. A database that has only ever been pushed to needs `drizzle-kit pull --init`
  once, first. See "drizzle-kit" in `docs/consumer/drizzle.md`.
- On a development database, `codegen project database --push` does all of it, and answers "create" itself.
- **On large tables, plan it.** The migration adds a unique constraint to every table something points at, and checks every new
  key, holding their locks while it does.
- **A script that loads many rows** should run `ANALYZE` on the tables the rows point at, after the first few thousand and again at
  the end, and always when the whole load is one transaction. See "Loading many rows" in the author guide.
- An existing SQLite database gets none of the new keys: its file only creates tables that are missing.

### One SQL file after the schema, and one check (DATABASE-1)

Spec: `docs/specs/DATABASE-1.md`; an app's view is "What the schema can't say" in `docs/CONSUMER-SETUP.md`.

#### Added

- **`codegen project database`** says what the database still lacks after its schema. `--push` pushes the schema with the project's
  drizzle-kit and then does those steps, `--apply` does them after a migration, and `--check` exits 1 when a generated composite key
  is not in the database exactly as generated. Run it where the YAML is: with no entity files it fails, and never passes
  with nothing checked. Every form stops when a tenant, a reference or a key in the YAML has changed since `codegen entity new --all` last
  ran, or an entity was added or removed; it doesn't see every edit. It works with no terminal: a new constraint name is no longer a
  question.
- **`<generated>/database.sql`**, only when a step has a statement, and `<generated>/database-steps.ts`, what the app asks.
- **The check also asks what switches a key off**: a column that is NOT NULL as generated and can be NULL in the database. Postgres
  doesn't check a key with a NULL in it. An entity's table that isn't there fails it too, whether or not it has such a key; a required
  reference to a shared table that can be empty is a warning.
- **`--push` names what it drops before it goes** (drizzle-kit drops what the schema doesn't have, mostly without asking), and stops
  at what can't be put back and held data or guarded it: a sequence, a policy, row security, a column's count or values (a lower
  `max_length` cuts the text).
  `--allow-loss` says yes.
- **`--push` looks at the rows first**: rows with no tenant, and references that name no row of their own tenant, stop it before
  drizzle-kit drops a key, with how many there are and the query that lists them. A push that fails halfway on something else gets
  the foreign keys it had dropped back, and says which.
- **The app says so when it starts**: `[database] not as generated: note.order (…)`, with the command. It never stops a start.

#### Changed

- **`codegen dev up` pushes to the Postgres it started** (#693), not to the shell's `DATABASE_URL`. It refuses a `drizzle.config.ts` that
  names another database, prints everything drizzle-kit said, and doesn't start the app after a push that failed (exit 1). Its
  `--json` has `schema: { pushed, error }`, and `app.error` says why the app wasn't started.
- Studio's push is `codegen project database --push`.

- `entity new --json` and `junction new --json` have `database: { files, removed }`: the two files of this step, a dry run's too.

#### Upgrading

- `codegen update`, then `codegen entity new --all`: the modules barrel imports the new runtime file, which a vendored project gets
  from the update.
- A sequence, a policy or row security made by hand now stops a push. Declare it (`pgSequence`, `pgPolicy(…).link(table)`) in a
  file that `drizzle.config.ts`'s `schema` reads.
- Replace a bare `drizzle-kit push` in your scripts with `codegen project database --push`. It is for a development database: a deploy
  migrates, runs `--apply`, and ends with `--check`.

### Messages and texts that say what to do

A comma inside a one-line `description:` still stops at `Unrecognized key`, which now says to put the text in quotes.
`workspace_required` answers as before; when a permission check gives it, the server's log now says once that the
sign-in returned no `tenantId`. Where the CLI and the generated app named `CONSUMER-SETUP.md`, which the
package doesn't ship, they give its link. The set-up guide lists the subsystems pattern-stack wiring installs.

### What a removed entity leaves behind is named

Deleting an entity's YAML and running `codegen entity new --all` left its module folder behind, and the app could stop
compiling without a word about why. The run now names the folders no definition writes any more: a deleted entity or
junction, or the old folder after a changed `plural:` or `context:`. It deletes nothing. It names your own files in those
folders and prints the command that removes each one. `--json` has `leftovers`. It is `--all` only. The steps are in the
entities skill, "Taking an entity out".

### A description no longer hides a decimal's range

A decimal field with `min:` or `max:` and a `description:` lost the sentence that says its range: the API document
showed only your text. The create and update fields now say both, your text first. Run `codegen entity new --all`.

### A vendored project installs what its providers import before they are generated

With `runtime: vendored` and a provider that serves a surface, `entity new` used to succeed without the integration
subsystem and leave an app importing files that were not there. It now refuses, names the providers and the command
(`codegen subsystem install integration`), and writes nothing. A Nest app's adapter also imports `IAuthStrategy` from
the auth subsystem, where it is, so its adapters compile, and a Nest app needs `codegen subsystem install auth` as well.
An entity on a calendar, mail, transcript or messaging surface may have any name: where the surface's package has no type for it
(`calendar_event`; the calendar package has `meeting`), a new adapter file declares one for you to fill in. It used to import a type
that isn't there.
A provider YAML that doesn't validate now prints as one message wherever a command meets it, never as an internal error.

### A second connect with another account no longer keeps the first one's refresh token

The connections starter kept the stored refresh token whenever a new grant had none, also when the person had picked
another account. After the next refresh the app read the first account again. It now keeps the token only for the same
`externalAccountId` (or when either grant names none); otherwise the connection has no refresh token and the person is
asked to reconnect. An app that has the starter copies the change into its
`modules/connections/oauth/use-cases/create-or-update-from-oauth-grant.use-case.ts`, or runs
`codegen subsystem install auth-integrations --force` (over its edits; commit first).

### A Hono app connects an outside account (AUTH-2)

A Nest app had `GET /auth/:provider/connect` and `GET /auth/:provider/callback`; a pattern-stack app with `http: hono` had everything
behind them and no route. It has both now, in `<generated>/http.ts`, over one owner that Nest's `AuthController` calls too.
Spec: `docs/specs/AUTH-2.md`.

#### Added

- **The two routes on Hono**, for each active `oauth2` provider that serves a surface, when `auth` and the connections starter are
  installed. The strategy is the `auth` your provider factory returned. One without `buildAuthorizeUrl` or `exchangeCodeForTokens` is a
  compile error in `http.ts` that names the method. `http/connect.ts` comes with them in a vendored app, and `codegen project update`
  removes it when the app no longer connects anybody.
- **`auth.connect: false`** in a provider's YAML: an `oauth2` provider that nobody connects (client credentials, or connect routes of
  your own) gets no route. Other auth types refuse the key.
- **The start-up check counts them.** A Hono app whose only route that needs somebody connects accounts does not start without a sign-in.

#### Changed

- **Nest:** an unknown provider, a callback with no `state` and one with no `code` keep their status and message, and their body gains
  `error`, as every other answer has.
- **Nest:** `/docs-json` no longer lists the two addresses. A browser opens them and they answer with a redirect.

#### Upgrading

- `codegen entity new --all`; a vendored app also runs `codegen project update`. A vendored auth subsystem is refreshed with
  `codegen subsystem install auth --force`.
- If you wrote connect routes of your own in a Hono app, the generated ones are mounted first and answer instead, for each provider they
  connect: say `auth.connect: false` for those providers, or delete yours. A **sign-in** of your own at
  `/auth/<slug>/callback` of a connected provider has to move to another address, at the provider too. Other names under `/auth/` stay yours.
- An `oauth2` strategy that cannot connect a person stops the app's type check until its provider says `auth.connect: false`.

### An app on Hono gets the generated frontend

A pattern-stack app with `http: hono` and `generate.frontend: true` now gets the frontend a Nest app gets from the same
YAML; until now it got nothing. With `frontend.sync.mode: electric` its entities with routes also become feeds. With
`identity:` every request names its workspace, and the app's auth module must export `getWorkspaceId`. An entity called
`page` no longer breaks the generated browser code, on either target. What the app writes is in the codegen skill, "From
the browser to the app".

### The generated frontend is on newer TanStack packages

`@tanstack/db` 0.6.17, `@tanstack/react-db` 0.1.95, `@tanstack/electric-db-collection` 0.3.15 and
`@tanstack/query-db-collection` 1.2.1, with `@electric-sql/client` `^1.5.15`. Upgrade them together, and keep the
`overrides` entry: it is needed now. On the old ones a row could stay on a page after its reader might no longer see it.
A row read from a collection now also carries `$synced`, `$origin`, `$key` and `$collectionId`.

### A link's rows keep their roles in the browser

A link whose `role` has `choices:` has one row for each role of a pair. The browser told rows apart by the two ends alone,
so it showed one row for such a pair, and deleting one role left it with none while the database still had the other. The
link's collection now takes the table's whole key.

### The browser's row types are generated

A generated frontend has its row types in `rows/`, printed from the YAML, and imports nothing the app wrote but the auth
function: the hand-written `@repo/db/entities` modules can be deleted. Dates are `Date`s, over REST and from live feeds.
Four options are gone, and writing one is an error that says what is there instead: `locations.dbEntities`,
`frontend.parsers`, `frontend.sync.columnMapper` and `frontend.sync.columnMapperNeedsCall`.

### A live entity may relate to one that isn't live

A relation from an entity with `sync: electric` to one with `sync: api` stopped the whole frontend. It is now left out of
the client graph with a warning naming the line that would bring it in, so one big table can be read over REST beside
live ones.

### A Nest app on Bun reads every `Cookie` line

A request's cookies can come on several lines: HTTP/2 splits them, and some proxies hand them on split. Bun's `node:http`
keeps the last line alone, so a Nest app on Bun lost whatever came before it. Somebody whose session was on another line was
nobody, and got a 401. Worse, in the callback that finishes connecting an account (AUTH-1) somebody else who was signed in
went unseen, and the connect was finished in spite of them. The lines are now joined, as Node does, before the app's
sign-in or any middleware reads them. On Node, and on Hono, nothing changes. No code of yours changes; run
`codegen update` where the runtime is vendored.

### A declared query keeps its order (#903)

#### Fixed

- **`order:` on a query over a `belongs_to`'s key is applied.** `by: [account_id]` with `order: created_at desc` is the
  same `findByAccountId` the reference prints, and it came out without the order, saying nothing. It now orders by that
  column, then `id`, with or without a `limit`.

#### Upgrading

- That finder now returns its rows in the declared order.
- `entity validate` and `entity new` refuse two `by:` queries that take one finder name, naming both: keep one. `entity new`
  already stopped on them, with a message about two use cases.
- They also refuse an `order:` on any `by:` query of an entity that is not one column and then `asc`, `desc` or nothing (`DESC`,
  `desc nulls last`, two columns). Before, it was dropped, in whole or in part, or the generated file did not compile.
  Write `order: created_at desc`.
- They also refuse an `order:` on a `unique:` query. That finder gives one row and never used it: leave it out.
- A misspelt column in the `order:` of a query on a `belongs_to`'s key used to be dropped with the order. Now your app's
  type check stops on it: fix the name.

### A link is an entity: the `relationship:` kind is deleted (PART-3)

`relationships/*.yaml` was a second way to write an entity, with its own schema, prompt and templates, and the copies
had drifted from the entity pipeline. It is gone, with no alias and no converter. A many-to-many link is an ordinary
entity: a `part_of` the side that owns it and a `belongs_to` the other, or two `belongs_to` where neither side does (one
entity linked to itself included), with the pair as its natural key. Spec: `docs/specs/PART-3.md`. How to write one,
and how to move a file: the `entities` skill's new `links.md`.

#### Removed

- `codegen relationship new` / `list`, and the package's exports that named the kind (`loadRelationships`,
  `loadRelationshipFromYaml`, the `ParsedRelationshipDefinition` types, `analyzeDomain`'s `relationshipsDir`).
- `project graph --json` loses `relationshipDefinitions` and the `N:M` cardinality; `project surface --json` lists only
  junctions as `unmodelled`; Studio's `GET /api/graph` loses `relationships`.
- `pattern: Junction` stays for now.

#### Added

- **A leftover is refused by file.** Every command that generates from your entities or checks them stops while `relationships/`
  still holds one, naming each and saying what to write. So does a `relationship:` root key in an entity file. (`entity
  validate` used to pass without reading the directory.) `project graph` still prints the rest, and Studio names the file above
  its canvas.
- **`linkEnds`** on an entity in `project graph --json`: the two entities a link joins. Studio's filter still crosses a
  link in one hop, by this fact.
- **A link is checked against its ends,** by `entity validate` and `entity new`. "Upgrading" below has the two warnings and what to
  do about each; one with no tenant onto a tenant's row is refused (KEY-1). Only an entity whose natural key is a pair is looked at: exactly two
  references, and beside them only the tenant column, `date`s and fields with `choices:`. A message keyed by its `external_id` is none.
- **A link that neither side owns, onto a version or a row under one, is refused,** as a junction is: it would neither freeze
  nor be copied. The message has both ways out. A link that is `part_of` anything passes.

#### Changed

- Studio's many-to-many form writes a link entity. The file it previews generates: it is tenant-scoped when either end
  is, one user's when either end's rows are, `sync: api` where the project would make it a live feed beside an end that is
  none, and `expose:` only what both ends expose. Its index name fits Postgres's 63 bytes, and a name already taken by an entity or a junction is refused.

#### Fixed

- **A declared `valid_from`, `valid_to` or `is_active` is in the create and update DTOs** (part of #958). They were
  dropped, so an entity with a required `valid_from` could not be created over HTTP.
- By deletion: #700, #771, #867, #942, #943, #944, and the relationship half of #832.

#### Upgrading

1. Rewrite each `relationships/*.yaml` as an entity and delete it; those commands stop until you do. `links.md` has one file
   before and after, and a table from each old key to its new one. With `tables.prefix`, also write the old `table:`.
   Delete the module folder the old file generated when the entity's files go to another one (`plural:`, `context:`). `entity new`
   stops on a controller left there that answers without a sign-in, and names it.
2. **Say who may read it.** Write `tenant_scoped: true` when either
   end is, and `user_tracking` when either end's rows are one user's.
3. **Prepare the table before you push.** It can stay, but its rows need their tenant and user filled from an end, the
   NULLs in `valid_from` and in enum fields filled, and `valid_to` set on every ended link that has none or one still to come,
   or it reads as current. A current link that already has a `valid_to`, a planned end, would read as ended: decide about
   those. Where one end is a user and the other is one user's own row, rename the old `user_id` to `with_user_id` first, or the
   SQL would write the row's owner over the user it was shared with. `links.md` has the SQL, and three queries for rows only
   you can decide about. Unprepared, `drizzle-kit push` drops the old unique index and then stops. Look also for orphans
   under a `foreign_key:` field, duplicates under `unique: true`, and values outside `min:` / `max:`, which the old kind didn't
   enforce.
4. Grant the link's permissions to your roles. An owned link has its owner's.
5. **Read the new warnings.** `entity validate` and `entity new` can now print these two, about entities you already had
   too. **They stop nothing,** unless you run `entity validate --strict`, which fails on every warning.

   > 'memo_user' links 'memo', a row of one user's own, to 'user' by 'user_id', which its 'user_tracking' fills with whoever
   > makes the link: a request can't name another 'user'. If it is for another 'user', give that end a key of its own:
   > relationship 'with_user' with 'foreign_key: with_user_id', and 'with_user_id' in the natural key. If it is its maker's
   > own, take 'user_id' out of the natural key.

   Two ways out, and the entity says which. A memo shared with someone names another user: key that end `with_user_id`. A mark of
   how far you have read your own mailbox is its maker's: key it by `mailbox_id` alone.

   > 'memo_topic' links 'memo', whose rows are each one user's, and its own rows are not: every user that can list it sees
   > which rows belong together. Write 'behaviors: [user_tracking]' on 'memo_topic'.

   Write the line it names, and fill the new column from that end where there are rows. Leave it when you mean every user to
   know which rows belong together.

- A rewritten link's reads change too: its list is a page, not an array; an unknown id is a 404, not `null`; a date is a
  `Date`. Its
  table export is its `plural:` as written, and its enums carry its name.
- **Any entity that declares `valid_from`, `valid_to` or `is_active`** now takes it in its create and update bodies. One
  that is `required: true` must be sent, even with a `default:`; write `nullable: false` with the `default:` to let the
  database fill it. Anyone who may update the entity can now set it: a client that sends the whole row back used to have
  it ignored.

### The tenant's index also carries a list's order

#### Changed

- **A default list no longer sorts a tenant's whole table.** It asks for `created_at DESC, id DESC LIMIT 50`, and the
  index was on the tenant alone. On Postgres, on a tenant-scoped table with `timestamps` it is now `(tenant, created_at, id)`, with
  `deleted_at` last under soft delete (`docs/specs/LIST-1.md`). Postgres 16, 50,000 rows of one tenant and ten tenants of
  5,000, median of 9 runs, page 1 and its count together:

  | | `(tenant)` | now |
  |---|---|---|
  | no soft delete, 50,000 / 5,000 rows | 17.9 / 5.9 ms | 3.6 / 1.1 ms |
  | soft delete, 50,000 / 5,000 rows | 16.0 / 5.4 ms | 9.4 / 1.1 ms |

- **It costs** 60 to 100 bytes of disk a row, and a count alone over 50,000 rows takes 3.6 ms instead of 2.2. 1,000
  inserts in one statement took 8.5 ms before and 8.6 after.

#### Upgrading

1. Run `codegen entity new --all`, then `bunx drizzle-kit generate`: each tenant-scoped table with `timestamps` gets a
   `DROP INDEX` and a `CREATE INDEX` of the same name.
2. While that migration runs, nobody can read or write those tables.
3. An `indexes:` entry that is the same index is refused now: remove it.

### Every foreign key is indexed

#### Changed

- **Deleting a row no longer reads whole tables.** Postgres looks in every table that refers to the row, and only a
  part's key had an index. With 10,000 orders and 50,000 lines on Postgres 16, deleting 100 orders took 126 to 131 ms
  without the index and 1.4 ms with it. Every `belongs_to`, role, junction right end and field `foreign_key:` to a generated table now has
  one, unless an index or a unique of the table already serves it, or the field says `index: false`. A part's key that a
  unique starts with loses its own. A junction whose table name is over 53 bytes gets a warning and no index on its
  right end.
- **Each index makes writes slower.** With one such index, 100,000 inserts on Postgres took 2.7 s instead of 2.1. A table
  with many references pays for each.
- **`project sync --check` asks more exactly.** It no longer warns about a key indexed over the rows that have the key.
  It now warns where only a `gin` index has the key.

#### Upgrading

1. Run `codegen entity new --all`, `codegen junction new --all`, then `bunx drizzle-kit generate`. Count the new indexes:
   `grep -c 'CREATE INDEX' <the new migration.sql>`. A `DROP INDEX` line is a key, a part's or a role's, that a unique
   already serves. Where a table loses one index and gains another, drizzle-kit asks whether the new one is renamed from
   the old: answer "created". With no terminal it writes nothing and exits with `missing_hints`.
   Generating can now stop on a name: a default one over 63 bytes (the message says what to write), or an `indexes:`
   entry of yours that already has the default name, such as a partial index called `lines_order_id_idx`: give it another
   `name:`. A junction's payload field with `index: true` whose default name is over 63 bytes is refused now: take
   `index: true` away, or shorten the junction's `table:`. On SQLite, applying the new `.sql` files makes the new indexes; the old ones stay.
2. **`CREATE INDEX` stops writes to its table until it is done.** On a small table, run the migration as it is.
3. On a big one, before the migration and outside any transaction, run its line by hand with the same name:
   `CREATE INDEX CONCURRENTLY "invoices_customer_id_idx" ON "invoices" ("customer_id");`. Then write `IF NOT EXISTS`
   into that line of the migration. Drizzle runs a migration in a transaction, and Postgres refuses `CONCURRENTLY` in
   one, so don't write it there.
4. A `CONCURRENTLY` that failed leaves an index that serves nothing and that `IF NOT EXISTS` takes for the real one. Look
   before migrating: `SELECT indexrelid::regclass FROM pg_index WHERE NOT indisvalid;`, drop what it lists, and start that
   one again.
5. `drizzle-kit push` makes the indexes with the lock. Don't use it on a database with users.
6. Not wanted on one reference: `index: false` on its field.

### The git check knows the files codegen wrote

#### Fixed

- **In a git repository, `entity new` and `junction new` can run one after another**, and twice. Each
  stopped on what the one before had just written. Codegen now remembers what it wrote, inside the git directory
  (`codegen/written.json`, one per worktree, nothing to ignore or commit). A generated backend file you edited still stops
  the run, unless git ignores it. You can drop `--force` from a script that had it only for this.
- **`entity new` follows `project init`, `project update`, `project upgrade-auth`, `project upgrade-openapi` and
  `subsystem install`**, without a commit between.
- **Don't save into generated files while a run is going.** Codegen looks for uncommitted work once, when the run starts:
  what you save later into a file the run has still to write is written over. What you save after its write stays yours,
  but for the moment until that one render ends (for one entity, measured at 4 to 82 ms on a busy machine).
- **A file you deleted and haven't committed no longer stops a run**, unless the run would write it again.
- The stop names the files and says to commit them. `--json` lists them in `files`.
- **An edited file of the generated frontend now stops the run too**, as does any uncommitted file the run would write
  outside the backend folders. `--force` writes over the generated ones. It used to be overwritten without a word.
- **`--force` no longer writes over your own uncommitted file.** A file a run would write, that is uncommitted and that
  codegen didn't make, stops the run, with or without `--force`. Commit it or move it. A git-ignored file
  that starts with codegen's banner is codegen's, and is written again: `.env.example`, a SQLite table's `.sql` and the
  barrels `project init` writes among them.
- Two edits git doesn't show the app are still written over without a word: in a generated file that git ignores, and in a
  frontend folder that lies in another repository beside the app.
- When `git status` fails, these commands and `subsystem install` / `remove`, `project update` and `skills install` stop.
  They used to carry on as if nothing was uncommitted. With a `.git` folder and no git installed, pass `--force` to
  go on without the check.

On the first run after you upgrade there is no record yet, so output you haven't committed counts as before: commit it.

### A subset with no filter is every row of the feed

A request for a subset of an on-demand feed that named no filter, `POST {}` among them, could come back with no rows and no
error. It now means every row the feed has for the caller.

### A refused live feed is kept by nothing, behind an app of your own too (Hono)

With an app of your own in front of `createApp`'s that adds `cors()`, a feed's 401 or 500 went out without
`cache-control: no-store`, and a stop didn't close its connection. Both are there now.

### A live feed's waiting request has a limit of its own

A request that waits for the next change is ended after 30 seconds if Electric hasn't answered it by then. The caller gets
`feed_unavailable` and asks again, so who may read is asked again too. Electric answers after some 20 seconds by itself.

### A generated frontend says when a live feed can't be read

A refused feed looked like an empty list, and one that couldn't be reached loaded for ever. The list and single-row hooks of a live entity now carry the problem, the graph's accessors gain `problem`, and `useFeedProblem(feed)` says it for a query written by hand.
`entity new` adds `<frontend>/sync/live.ts` when a collection is live.

### The API document's tags are grouped by context

The served OpenAPI document now lists its tags (with each entity's `description:`) and groups them in `x-tagGroups`, one
group per `context:`, on Nest and Hono. `entity new` writes the facts to `<generated>/openapi-groups.ts`. An existing Nest
app adds the call to its own `main.ts`, after `entity new`:
`SwaggerModule.setup(path, app, withTagGroups(document, OPENAPI_GROUPS))`.
A vendored app runs `codegen project update` for the new runtime file before `entity new`.
Swagger's page draws a heading above each group; an existing Nest app adds `swaggerOptions: { plugins: NEST_SWAGGER_PLUGINS }` (`runtime/http/tag-group-headings`).

### A Hono app has the API document's page

With `openapi.enabled`, a Hono app serves Swagger UI at `openapi.path`, as a Nest app does. Add the optional package `swagger-ui-dist` (`5.17.14` or `5.18.2`);
without it the path says so. `openapi.path` may no longer be `/` or end in `/`.
A token pasted into the page stays in the browser's `localStorage`, readable by any script on that address, until somebody logs out in the page's dialog.

### A stop no longer waits out held live feeds (Hono)

`createApp` takes `stopping`, an `AbortSignal`, and the scaffolded `main.ts` passes one and aborts it before it closes the server. In a `main.ts` from before,
do the same. A feed's request that still waits for Electric is then answered at once; an answer under way finishes.

### Every generated route needs somebody signed in (Nest)

Each generated controller now carries its own guard. A request from nobody is a 401, whichever sign-in the
app uses: `AuthModule` or an `IUserContext` of your own. No option turns it off. Its body is the one Hono sends, with `code: 'unauthenticated'`;
`AuthModule`'s guard sends the same.

This change is for Nest.

#### Security

- **Up to 0.37.1:** a Nest app that doesn't import `AuthModule`, and has no guard of its own on its generated routes, answers strangers there: **every entity
  without `tenant_scoped: true` can be listed, read, created, changed and deleted by anybody who reaches the app.** `user_tracking` doesn't help: its list gives everybody's rows, and a change or a
  delete goes by the id alone. A relationship's rows can be listed and read by id too. Having a sign-in doesn't help either: it says who is asking, and refuses nobody. From 0.31.0, an entity with `tenant_scoped: true` refuses such a request (it answers 500). Up to 0.30 nothing does: a `tenant_id` column filters nothing, and every tenant's rows are open. `AuthModule` has had its guard since 0.30.0: before that, importing it closes nothing.
  Take this version, and generate again.
- **Up to 0.37.1, with everybody signed in:** a signed-in person could create a `user_tracking` row in somebody else's name, and give one of their own rows to somebody else, because create and update took `userId` from the body.
  That holds with `AuthModule` too. This version answers 400 to such a body.

#### Upgrading

**An app with no sign-in at all doesn't start until it binds one** ("An app nobody can sign in to doesn't start", below).

**Generate before you deploy: installing the package alone closes nothing.** A vendored app runs as before until it has. In package mode, code that 0.32.0, 0.33.0
and 0.37.1 generated was tried on this version, and it doesn't start: it says which commands to run. (One exception, from 0.32: an app where every entity is
`api: false` and only relationships have routes.) The versions between, and older ones, weren't tried.

**How to know:** after generating, ask one list route without signing in, with your app's global prefix if it has one. It must be a 401:

```bash
curl -s -o /dev/null -w '%{http_code}\n' https://<your app>/<an entity's plural>
```

1. Take the package, run `codegen project update` if your runtime is vendored, then
   `codegen entity new --all`. Under git, commit your own changes first: each one refuses to run over a generated file you edited and didn't commit.
   The guard is in the generated files. `entity new` stops on a generated controller
   that has no guard and that it wouldn't write, and says what to do. That includes one a `relationship:` file left in a folder its
   link's entity doesn't write to: delete it with its module, and move routes you added to a controller of your own first.
2. **Who has to write a sign-in:** an app with none, and one whose sign-in is a guard of its own that sets `req.user`, or says who it is in an
   interceptor, which runs after every guard. Neither binds an `IUserContext`, so neither starts.
3. **What each of them writes:** an `IUserContext` that reads the same session or token, bound under `AUTH_USER_CONTEXT` in `AppModule`. Your own guards stay as they
   are. The lines are in `docs/CONSUMER-SETUP.md`, "Who may call a generated route".

**Nothing changes** for your own controllers, your global guards and your own mark for public routes: this guard is on the generated controllers and the live feeds' route alone, and
runs after your global guards. With `AuthModule`, its guard stays on every route.

- **`@Public()`** is in `runtime/nest-signed-in.guard` and still exported by the auth subsystem.
- **A blank user id or a blank role is nobody.** `''.split(',')` gives one blank role, so a sign-in that splits a missing roles header lets nobody in.
- **`ZodValidationPipe` throws when it is made with something that has no `safeParse`.** Such a route failed on every request; now the app doesn't start.

### Every generated route needs somebody signed in (Hono)

A request a Hono app can't name anybody for is a 401 on every generated way in: REST routes, tRPC, MCP and the live feeds. No command runs and
nothing reaches the database. No option opens it.

An app with a generated way in or a live feed, and no requester port, doesn't start ("An app nobody can sign in to doesn't start", below).
**No app from before starts until its `main.ts` passes `listenOn`** ("A Hono app says which addresses it answers at", below).

#### Security

- **0.36.0 to 0.37.1:** a Hono app answers strangers on every entity without a tenant, unless a middleware of your own in front of it refuses them.
  **Every such entity can be listed, read, created, changed and deleted by anybody who reaches the app.** A per-user entity is one of them: its list gives
  everybody's rows, and a change or a delete goes by the id alone. Having a sign-in doesn't help by itself: the app never asks it.
- **0.36.0 to 0.37.1, with everybody signed in:** a signed-in person could create a `user_tracking` row in somebody else's name, and give one of their own
  rows to somebody else, because create and update took `userId` from the body. This version answers 400 to such a body.

#### Upgrading

1. Take the package, run `codegen project update` if your runtime is vendored, then `codegen entity new --all`.
2. Say who is asking, one of two ways:
   - **Pass a port:** `createApp(app, { listenOn, requester })` in `main.ts` (`listenOn` is new too: "A Hono app says which addresses it answers at", below). The port gets the request's headers and path. `docs/CONSUMER-SETUP.md`, "An HTTP server
     on Hono" ("Who is asking"), has one for development.
   - **Install identity:** `codegen subsystem install identity`, then say who is signed in, in `<backend_src>/identity/principal-source.ts`: as written it
     answers nobody, so everybody gets a 401. `createApp(app, { listenOn })` then uses it, and has no `requester` option.
3. If a middleware in front of the app calls `withRequester`, move its look-up into the port: what it sets no longer says who is asking.
4. A requester names a user or a role: one with only a tenant is nobody. Never give a stranger a role, but for `public` in an app
   that is for everybody: a requester with a role is somebody, except on a live feed, which is one person's own and needs a user.
5. Tests that call a generated route sign in first.

**Nobody has to be signed in** for the API document and its page, an unknown path (still a 404) and the routes you mount yourself on what `createApp` returns. Who such a route runs as is the next entry.

### Every request is somebody or nobody (ACCESS-2b-2)

Spec: `docs/specs/ACCESS-2b-2.md`. What a request runs as, for an app's author: `docs/CONSUMER-SETUP.md`, "Who a request runs as".

#### Changed

- **On Nest a request carries what its roles grant,** so `new Access<Permission>().require(…)` works in your own code, in a socket's
  `mayJoin` too. It was a 500. The generated `AccessModule` asks your `IUserContext` who is asking, before anything else runs; there
  is no line for it in `main.ts` any more.
- **A sign-in that reads a session or parsed cookies works with the middleware in `main.ts`, or in `AppModule`'s own `configure()`.** A request nobody was found for is asked about
  again, after those and before the guards. From another module a session comes too late, and everybody is signed out. A handler you mount with `app.use` in `main.ts` comes before that: a session names nobody there unless the session is on the
  adapter before `NestFactory.create`. The guide has the lines, for Express and Fastify.
- **With nobody signed in, a request runs as nobody:** `tryGetRequester()` gives a requester that names nobody and holds nothing. It
  was `undefined` on Nest, and on Hono every route you mounted yourself had none, signed in or not. The same in an app that binds no
  `IUserContext`: one that called `app.listen()` inside `runAs` or `withRequester` served every request as that requester.
- **A public route that reads a workspace's or a person's rows answers nobody with 401.** It was a 500. An API key with a role and
  no person gets 403 `person_required` for a person's rows. The same error under a requester your own code entered is still a 500.
- **On Hono, an error the runtime knows, thrown in a route of your own, is its own status** (`UnauthorizedError` is a 401). It was a 500.
- **Your sign-in runs as the app itself,** so it can look an API key up in an entity whose rows are one person's. Whatever it returns
  is a person or nobody, never the app: only what a sign-in may say comes through, so a copy of the requester it runs as, or the role
  `system` from a token, holds nothing from it. A key in a `tenant_scoped` entity is read inside `withAllTenants`; build the answer after it.
- **A sign-in that says somebody has no roles gives them none:** `[]`, or a `null` from an empty column, never gets `default_role`. A blank `tenantId`
  is none named, so what is in a workspace answers 400 `workspace_required`.
- **Every request asks your sign-in, an unknown path and a health check included.** Put a health check where it isn't asked (the guide says
  how), and share no batching loader between the sign-in and your routes.
- **An API key that names a role and no person is signed in,** for the guard as for `require`.
- **An admin who acts as somebody can't connect an account over OAuth** when the sign-in says who is really there, in a requester's new `actedBy`: 403
  `acting_as_another`, and the callback refuses too. It would be the admin's own account, saved as that person's.
- **An account connected over OAuth is saved with the roles its owner had when they started,** and refused when anybody else is signed
  in by then, a key included.
- **A sign-in's failed query is logged without its parameters,** which are somebody's credentials.

#### Removed

- **`auth.devAllowAnonymous`**, with nothing in its place. Writing it is an unknown-key error.
- `installRequesterContext`, `makeRequesterContextMiddleware`, `resolveRequesterContext`, `resolveUserContext` and `onUnresolved`; the
  generated `authConfig`. On Nest a sign-in that throws always means nobody now: it is logged, and what needs somebody answers 401. On Hono it is a 500.

#### Upgrading a Nest app

1. Take the new version; with `runtime: vendored`, `codegen project update`, and `codegen subsystem install auth --force` if you have
   auth. Of `src/shared/subsystems/auth/`, delete `middleware/`, `protocols/user-context.ts` and, once nothing of yours imports it, `guards/public.decorator.ts`.
2. Delete `auth: { devAllowAnonymous: … }` from `codegen.config.yaml`, and generate, as "Every generated route needs somebody signed in (Nest)" says.
3. In `main.ts`, delete `installRequesterContext(app)`, the check of `userContext` and `allowAnonymous` after it, and their imports. It
   doesn't compile until you do. No line takes their place: the generated `AccessModule`
   asks for a sign-in. `codegen project upgrade-auth` writes `AuthModule` into `app.module.ts`.
   - Your sign-in reads a session or cookies? Leave `app.use(session(…))` in `main.ts`, or in `AppModule`'s own `configure()`; move it there from any other module, where it comes too late.
     A sign-in that names somebody from a header and reads the rest (who is really there, `actedBy`, too) from the session or a cookie must throw while that isn't there yet
     (`if (req.session === undefined) throw …`): it is then asked again. Or put the session on the adapter first. If a handler mounted in `main.ts` needs to know who is asking, move it onto the adapter:
     `docs/CONSUMER-SETUP.md`, "A session or parsed cookies on Nest". A sign-in that counts failed attempts now counts each one twice.
4. No sign-in yet? Bind one for development: `docs/CONSUMER-SETUP.md`, "A sign-in for development".
5. **Search your code for `tryGetRequester()` used as "is somebody signed in?"** and ask `namesNobody(requester)` instead. It now always
   answers something.
6. A step of your own that gives a request the tenant of its host becomes this, in `main.ts` after `NestFactory.create`. The old lines
   asked `tryGetRequester()`, and give nobody a tenant any more: such a route answers 401. Keep the `namesNobody`: without it a member of
   one tenant reads another's rows through its host.

   ```ts
   app.use((req: unknown, _res: unknown, next: () => void) => {
     const requester = requireRequester();
     if (namesNobody(requester)) void enterRequest({ ...requester, tenantId: tenantOf(req) }, next);
     else next();
   });
   ```
7. With `oauthStateStore: 'drizzle'`, `auth_oauth_state` gains `roles`: `ALTER TABLE "auth_oauth_state" ADD COLUMN "roles" text[];`, from
   `drizzle-kit generate`, before the release starts. A state store of your own keeps `roles` with the record.
8. OAuth connect routes of your own save the account inside `access.runAs(storeAs, …)`, not `withRequester`.
   - An admin can act as one of your users? Set `actedBy` to the admin's id in what `resolveRequester` returns. Without it `connect` saves the admin's own account as
     that user's. It was a 500 where `getCurrentUserId` named the admin.
9. In your tests, bind an `IUserContext`. A testing module installs the boundary when the app initializes, so a requester a test sets
   with `app.use(…)` before that is dropped.

**On Hono:** `entity new --all`. If you call the generated `trpcHandler` or `mcpHandler` yourself, they take the app alone; `createApp`
hands them who is asking.

### Every generated service asks for a permission

**Every public method of a generated service starts by asking for its permission.** With nobody signed in the answer is a 401. When their roles don't
grant it, it is a 403 that names the permission. Roles and grants are the `access:` block of `codegen.config.yaml`.

- **An app without an `access:` block gets one printed to paste** at the next `entity new`, which writes nothing until it is there. It lets everybody who
  is signed in do what they could do before: take away what they shouldn't have.
- **Your own methods ask when you write it:** `this.access.require('task.reassign')` on the first line, or `this.requireRead()` for a read.
  `assertEveryMethodAsks` finds the ones that don't.
- **A capability of your own whose method updates or deletes stops `entity new` on a base whose kinds are asked for separately:** it can't ask for the kind
  of a row it changes. Write that method on a subclass of the service; the message has the lines.

### An app nobody can sign in to doesn't start

**Breaking.** An app that serves an entity's routes, or a live feed, and has no sign-in stops at start-up, on Nest and on Hono, and names what would be closed. Bind your sign-in, or, for an app that is for everybody, a role `public`: `docs/CONSUMER-SETUP.md`, "An app nobody can sign in to". A worker or a script starts as before. Your own HTTP tests need a sign-in too. On Nest, an `IUserContext` that is request-scoped or transient, or that injects something request-scoped, stops any app at start-up, whatever it serves: bind it as an ordinary singleton. Nest's `assertSignIn(app)` and Hono's `noRequesterStep` are gone: `main.ts` needs no line for it.

### A live feed asks for a permission

**Breaking.** Opening a feed asks for what the entity's service asks for. Without it the answer is a 403 `not_granted` that names the permission. A part's feed opens on its owner's `read`, or, for a version or a log (`insert_only`) that names a `read` of its own, on that. A link's opens on either end's. A base's asks for its own `read` and that of each kind a grant on the base doesn't reach. `codegen project sync` prints it for each feed.

### A custom field's option may leave out its position

- **`position` is no longer needed to create an option.** Left out, the option goes after the field's last one, over REST, tRPC, MCP and in
  a definition created with its options. Two creates at once get different positions. Given one, it is stored as before. An update is
  unchanged, and the column is still NOT NULL. To upgrade: with `runtime: vendored` run `codegen project update` first, then
  `codegen entity new --all`. No migration.

### Filter and sort by custom fields (FIELDS-2)

An entity with `custom_fields:` now has a search, `GET /<plural>/search`, whether or not its YAML declares one; `queries: - name: search` adds columns to it.
Every live custom field is a filter and, `options` aside, a sort, on REST, tRPC, MCP, commands and the service, on Nest and Hono:

```
GET /purchases/search?shop=Corner%20Bakery&fields.tags=food&fields.tags=travel&sort_by=fields.budget
```

- **A filter is an exact match.** Several options of one field must all be there. `sort_by=fields.<key>` works on the list too.
- **Records without the field come last,** in both directions.
- **A search matches at most 20 values,** each option in a list being one.
- **Whose keys, options and rows:** the caller's own tenant's. Anything else is a 400 in the words for something that isn't there, and so is a filter by a row
  the caller can't read, a deleted one too.
- **Speed:** a tag's filter uses its index. A sort by a custom field reads a value for each record the filters leave, so with nothing filtered it grows with
  the tenant: about a second for 90,000 records.

**Upgrading:** generate again; there is no migration. `SortTerm` (the runtime's base repository) has a second form, so code of your own that reads
`term.column` from any term no longer compiles.

### Custom field values: write them and read them (FIELDS-2)

An entity with `custom_fields:` (below) had tables and nothing that used them. Now `fields` is in its create, its update and every answer, on REST, tRPC and
MCP, on Nest and Hono:

```
POST /purchases   { "shop": "Corner Bakery", "fields": { "budget": "1200.50", "tags": ["food", "travel"], "paid": "2027-03-12" } }
```

- **A save** checks every value against the field's type before anything is written, and saves the record, its values and its events in one transaction. A wrong value is
  a 400 that names the field and says what it takes. A key that isn't sent is left as it is; `null` clears it.
- **Reading** `fields` is part of the page's own statement. A number is text and keeps every digit; a moment is in UTC.
- **What fields there are:** `<entity> custom-fields`, `GET /<plural>/custom-fields`, `<plural>.customFields` in tRPC, and MCP's `describe_entities`. Whoever may read a
  record sees its fields' names and options too. The two entities that define them stay the app's own.
- **The generated browser client** takes `fields` in a create and an update. Every row type whose answer holds them has `fields: CustomFields`: a hook's row, a
  live row, a graph's, a part nested in its owner. A reference has none, and a declared `shapes.summary` only when it lists `fields`.
- **No new permission:** the record's own create, update and read. A field, an option or a row of another tenant is answered
  as one that isn't there, and so is a deleted row or somebody's private one that a field would point at.
- **Refused when it generates:** `soft_delete` on the entity that holds the options.
- Not yet: syncing them. `upsertByNaturalKey` takes none.

**Upgrading:** an entity without `custom_fields:` generates what it did. With them, generate again and run your migration: an option's `key` gets a limit
of 255 characters. Spec: `docs/specs/FIELDS-2.md`; how to use them: the `entities` skill's `custom-fields.md`; to try them: `examples/custom-fields/`.

A live entity with custom fields and no `timestamps` is refused when generating (add `timestamps`, or `sync: api`), and a save that sends `fields` always moves `updated_at`.
Its live rows have `fields` as a REST answer has them: the server puts them in, for whoever may see the record. An app that calls `createFeedServer` or `feedRoutes` itself hands it `db`.
Such a feed's answers, and `GET /<plural>/custom-fields`, carry `fields-version` (in `SHAPE_RESPONSE_HEADERS`), which changes with the fields and their options; that list gives each option its `id`.

In the generated browser code, `use<Entity>CustomFields()` has the fields for a form, and a live page hears when the workspace changes them: rows that a change makes wrong are read anew, without an empty list meanwhile.

### `eav:` is removed in the next release

`eav: true`, `eav_value_table: true` and `eav_definition_table:` work as they did, and are removed in the next release. `entity new` says so in one
line that names the entities which use them (`warnings` in `--json`); nothing fails on it, `entity validate --strict` included. Write new custom fields with `custom_fields:`. The `entities`
skill's `custom-fields.md`, "From `eav:`", has what replaces each key. An app with values, or one that syncs them, waits: that release has the SQL that moves them.

### Typed custom fields: the tables

`custom_fields:` on an entity, and `defines_custom_fields:` on the one that defines them, generate two tables of values per
entity, every id a key and Postgres refusing a value that doesn't fit its field. Writing and reading them is above.
An app that doesn't write the keys gets no new table or column, but some generated DTOs change: a field's `example:` now
reaches its create, update and output DTO, so those files change for any entity with one, and every version's output DTO
shows a `liveUntil` later than its `liveFrom`. Spec: `docs/specs/FIELDS-1.md`.

**Security.** Definitions of custom fields that any tenant can change are refused, as for `eav:` (EAV-2): an entity with
`custom_fields:` belongs to a tenant, the definitions or their options don't, and a way in writes or deletes them. A project that generated
with such shared, open definitions adds `tenant_scoped: true` or `generate: { writes: false }` to each entity the message names, and generates again.
With `eav:` it is refused in one more case: an app with identity's workspaces in which nothing says `tenant_scoped`, and the custom fields are a user's or a person's.

### The new package and `entity new --all` are one step

**Never deploy between the two.** Code that 0.33.0 to 0.37.1 generated doesn't start on this version. It stops at start-up, before it answers anything, and
now says what to do: "this app's generated code is from an older codegen … Run `codegen entity new --all`, then `codegen junction new --all` if it has junctions". Before, it stopped on `Cannot find module '…/nest-db-constraint-filter'`, `Export named 'upsertSet' not found` (or `'scopedRoot'`) or
`Spread syntax requires ...iterable`. With `runtime: vendored` the same holds after `codegen project update`.

- **Stopped too:** an app whose code is from 0.32 and that has one entity with routes.
- **Not stopped:** an app from 0.32 whose only generated routes are relationships' (every entity is `api: false`), which starts with those routes open; code from
  before 0.27, by reading; and a worker or a script that builds repositories and no service, in an app where no entity has a tenant,
  an owner or a soft delete. Both may start. Generate again all the same.
- **`entity new --all` first asks for `scopedClient(…)` in your database file,** and says how.

### A cut database connection no longer ends the app

**When Postgres restarted, failed over or ended a session, a Node app's whole process ended,** with every request in it: `pg` reports the cut as
an `error` event, and nothing listened. `scopedClient` now listens on the pool under the client, and on each pool of a replica set. A cut
connection is logged at most once, at `error`, as one line. A cut while a single query is running rejects the query, and logs nothing when the
server announces the cut (the pool then closes the connection itself) or one line when the connection just drops (a killed host, a proxy, a
reset). In a transaction the running query, or the next one, rejects.

**This is one of two halves, and both are in this release.** The listeners keep a cut from ending the process. They don't give a lost
connection back: on Drizzle rc.4 a transaction cut as it starts keeps its connection for good, and the move to rc.5 below is what mends
that. Upgrading Drizzle alone is not enough either: on rc.5 the pool reports that cut itself, and without the listeners the process ends.

**In an app:** `scopedClient` is new in this release, so upgrading alone doesn't cover an app. Wrap your client, as "Upgrading" under "A read
written by hand is scoped by the client (#844)" below says. Move to rc.5 too, as "Upgrading" under "Drizzle 1.0.0-rc.5 (DRZ-3)" below says:
a `^` on rc.4 in your `package.json` may leave a bun app on rc.4, which loses connections. An app that already adds its own
`pool.on('error', …)` keeps it and then sees two lines for an idle cut; it may take its own out.

### Drizzle 1.0.0-rc.5 (DRZ-3)

**`drizzle-orm` 1.0.0-rc.5 is the one version codegen works with now**, for `@pattern-stack/codegen` and `@pattern-stack/jobs`: the peer range is
`>=1.0.0-rc.5 <1.0.0-rc.6`. Spec: `docs/specs/DRZ-3.md`.

**Why.** On rc.4 a transaction whose connection is cut as it starts never gives that connection back. An app that lives through a
database restart runs out of connections, and then every query waits for ever: a pool of 10 lost 6 of them in three restarts under load.
This mends the lost connections only. What keeps the app's process alive through the restart is `scopedClient`, under "A cut database
connection no longer ends the app" above; a new Drizzle alone does not.

#### Upgrading

1. **Move Drizzle first and alone, with codegen 0.37.1, and commit; then take this release with `entity new --all`, and commit. Two commits, one deploy:** rc.5 alone doesn't keep the app alive
   through a cut connection. From an older codegen, take both in one step. Convert the migrations folder once, with `drizzle-kit up`, right after the
   two packages and before the first `generate`, which must then say "No schema changes" (with this release already in, it may bring what this release changes, and only that). Without `up` your next deploy
   fails: `drizzle-kit migrate` refuses the folder. The steps, and what an open branch does, are in `docs/consumer/drizzle.md`,
   "Moving up from an earlier release candidate". With no migrations folder (`push`), leave out the last line:

   ```bash
   bun add --exact drizzle-orm@1.0.0-rc.5
   bun add -D --exact drizzle-kit@1.0.0-rc.5
   bunx drizzle-kit up
   ```
2. **Take the `^` off both in your `package.json`.** With `"^1.0.0-rc.4"`, which the guides used to say, bun leaves you on rc.4 or takes a test build of
   Drizzle's, and nothing says so until this release is in.
3. **Look for `undefined`, and for an empty `AND: []` or `OR: []`, in a `db.query` filter.** `where: { status: undefined }`, or a `where` that is itself `undefined`, throws, and
   so does the empty list. They used to mean no filter.
4. **An app that calls `withReplicas(…)`:** every read goes to the primary now, a generated repository's too, and the replicas stand idle. Look at the primary's load. A read of
   your own can say `db.$replica`.
5. **An app on SQLite through `drizzle-orm/sqlite-proxy`:** it takes three functions instead of one, and `codecs`. Without `codecs` a boolean comes back as 0 or
   1 and JSON as text, with no error. `docs/CONSUMER-SETUP.md` has the lines.
6. **Don't take rc.6 yet.** There `db.execute(sql…)` gives a date as a `Date` where it gave text, read in the time zone of the process, and no type
   warns of it.

`(await db.execute(sql…)).rows` no longer compiles without a row type: write `db.execute<{ n: number }>(sql…)`.

The page has the smaller changes; one of them is silent, a nested object after a `leftJoin`. `drizzle-kit up` can refuse a folder, and the page says what to do then.

Generated code reads the same rows as before, and nothing needs regenerating for this.

#### Added

- `codegen dev up` and Studio's push say when the migrations folder is an older drizzle-kit's, and what to run. The push itself goes on, because it doesn't read the
  folder.
- `codegen dev up` also names an installed `drizzle-orm` or `drizzle-kit` that isn't codegen's, and what to write in `package.json`. Under `--json` both are in `warnings`.

### MCP says which related records come with a record

- `describe_entities` lists them under `comes_with` for `find_records` and `get_record`, so an AI client takes an id from the record it has instead of reading rows one by one. No row that is returned changed. **In an app:** run `codegen entity new --all`; with `runtime: vendored`, run `codegen project update` too.

### Names with a digit after an underscore

`entity new` succeeded and the generated app did not type-check or load.

#### Changed

- **A relation key keeps an underscore that is not before a lower-case letter:** `items_2`, was `items2`. That is the
  key in `with:`, in `?include=` and on a result row. Change the callers of an app that loaded before.
- **So do event names and event payload properties:** a payload key `line_2` is `line_2`, was `line2`, and an event
  `step_2` has the type `Step_2Event`, was `Step2Event`. Change the code that publishes or reads them. An event already
  stored still has the old key, so a listener reads both until those are gone.
- **A job with a `schedule:` in its YAML is one of them,** because codegen names its event with two underscores: the job `contact_sync` has the type
  `ContactSync_SchedEvent`, was `ContactSyncSchedEvent`, and the schema `contactSync_SchedPayloadSchema`. The stored type string is the same. Change the
  imports.
- **A relationship name, and an `inverse:`, must be a plain identifier.** `my-thing` is refused, and the message says
  to write `my_thing`. Before, an app with a `belongs_to` of that name did not compile. One with a `has_many` of that name
  did, keyed `myThing`; written `my_thing` it keeps that key. Letters outside a to z, and `$`, are refused too.
- Table columns, DTOs and routes print what they printed before.
- With `runtime: vendored`, run `codegen project update`, then `codegen entity new --all`.

#### Fixed

- **A name such as `billing_address_2` made an app that could not load.** The table said `billingAddress_2Id`, the
  relations manifest `billingAddress2Id`. Module class names disagreed the same way. Now one rule names them all.
- A unique or foreign-key violation on such a column names the request's property (`address_2`, not `address2`).

### A Hono app on Bun: it stays up, and MCP answers

#### Security

- **One request from anybody could stop a Hono app that runs on Bun.** A body over 100 kB, sent in pieces and never ended, was answered with a 413; half a
  second later the process ended with `socket.destroySoon is not a function`. Half of a small body did the same, so a size limit in a proxy is no
  protection. No sign-in was needed. It is the scaffolded set-up, `bun src/main.ts`
  with `@hono/node-server`.
  - **Who is affected:** an app made with 0.36.0 or later, `target.http: hono`, that runs on Bun with `@hono/node-server` 1.19.12 or a later 1.x,
    or with 2.0.x. Not one on Node, and not one served with `Bun.serve`.
  - **Take this version now.** With `runtime: vendored`, run `codegen project update`. This fix needs nothing in `main.ts`.
  - **If you can't upgrade today,** run the app on Node, or use `@hono/node-server` 2.1 or later, or add `autoCleanupIncoming: false` to `serve({ … })` in `main.ts`.

#### Fixed

- **Under `Bun.serve`, every call to `/mcp` was a 400,** "the request body could not be read". The scaffolded `@hono/node-server` was not affected. The app
  now reads the body, which is at most 100 kB, before it asks who is calling. With `runtime: vendored`, run `codegen project update`.
- **The set-up guide said there is no HTTP layer without NestJS.** There is: `codegen project init --wiring pattern-stack --http hono`.

### Advice that keeps a subsystem's settings

#### Fixed

- `codegen update` ended by saying to run `codegen subsystem install <name> --force --force-config` for a schema change,
  and the docs and skills said the same. `--force-config` replaces your whole block in `codegen.config.yaml` with the
  default one: a multi-tenant app got `multi_tenant: false`, and the next re-emit dropped `tenant_id` from its schema.
  The advice is `--force` alone, which writes over the subsystem's runtime files and schema file and keeps the block.
- **`--force-config` over a block that isn't the default now stops,** naming each setting that would go, its value and
  the default. `--yes` replaces it all the same, writes the schema file from the new block in the same run, and lists the
  replaced settings under `--json` too (`replaced`).
- `--force-config` without `--force` on an installed subsystem is refused and changes nothing (`openapi-config`, which
  replaces its block without `--force`, is as before). `identity` says that the flag does nothing there.
- `--force-config` also stops for comments of yours in the block, which it would take. codegen's own comments in a block an
  older version wrote count too, because one of them has been reworded.
- Installing the bridge or observability, and `codegen update`, no longer write the package's events schema over the one
  your events install wrote: a single-tenant app gained `tenant_id` from one command and lost it from the next. The same
  holds for every schema a template writes (events, integration, auth). Without events installed the bridge still gets
  its copy.
- **If the bridge or observability was installed after events,** your events schema is the package's copy today. After
  `subsystem install events --force` it is the one your settings ask for, so in a single-tenant app the next migration
  drops `tenant_id` from `domain_events`; it was never filled there. Read the migration before you run it.
- `subsystem install <name>` without `--backend` takes the backend the app has: the one its block names, else (cache,
  auth) the one its vendored files are. It took the default, so `--force` added Drizzle files and tables to a memory app.
  `codegen update` no longer adds the Drizzle state store to a memory `auth` install. An explicit `--backend` does as
  before: it writes that backend's files and keeps your block, which is what the app composes.
- **If you followed the old advice,** compare your block in `codegen.config.yaml` with git, restore it, and run
  `subsystem install <name> --force` before your next migration.

### A Hono app says which addresses it answers at

With `target.http: hono`, on every way in. Another site's page gets a 403 (`foreign_page`), and so does a request sent to a name that isn't the app's (`foreign_host`), where the app listens for its machine alone or `HTTP_HOSTS` is set.

- **`createApp` needs the address it listens on, and the app doesn't start without it:** in `main.ts`, with `const { listenOn, port } = app.system('settings').http;`, write `serve({ fetch: createApp(app, { listenOn }).fetch, hostname: listenOn, port: Number(port) })`, with your `requester` beside `listenOn` if you pass one. With `runtime: vendored`, run `codegen project update` first, then `codegen entity new --all`.
- **It then listens on `127.0.0.1`.** In a container set `HTTP_LISTEN_ON=0.0.0.0` (every IPv4 address).
- **Set `HTTP_HOSTS` to the names requests arrive with:** what people type, or what a proxy in front puts in `Host`. Behind a proxy on the same machine that comes first, or what comes through it is a 403.
- **Name each page on another origin or port in `HTTP_ORIGINS`,** an app shell's too (`capacitor://localhost`). It needs CORS as before. Name the app's own page as well if a proxy changes `Host` and the app is served over plain http, or to Safari before 16.4.
- **On Nest** one thing changes: a live feed's `POST` that names no page, and that the browser says comes from another site, is a 403.

### `codegen update` writes no runtime into a package-mode app

#### Fixed

- With `runtime: package` (the default), `codegen update` wrote the runtime into `src/shared/` (59 files in a Nest app with
  only events installed). Nothing imports them, and they hold a second copy of the request context, so an import that
  lands on one asks "who is asking" of the wrong copy. It now writes, changes and deletes nothing there; it refreshes the
  skills and says that the runtime comes from the package. `--json` gives `runtime` and `subsystems` empty, with `mode`.
- **An app that ran `update` before, or moved from `runtime: vendored`:** `update` names the copies (the first ten and
  the count; all of them as `unused` under `--json`). It names files by the path the package ships them at, so one of yours
  at such a path is named too.
  1. **Before you delete anything,** run `codegen subsystem install <name>` for each subsystem `update` names
     (`notInstalled` under `--json`). A vendored install never wrote `subsystems.install`, which is where a package app's
     subsystems are listed: without this, `entity new` leaves their modules and tables out.
  2. Delete the copies once nothing imports them, and `subsystems/*/generated` with them; `tsc --noEmit` shows what
     still does, in your own files too (`main.ts`, `app.module.ts`, `database.module.ts`, `drizzle.config.ts`).
  3. Point those imports at `@pattern-stack/codegen/runtime/<the same file>` (`runtime/http/pagination` for
     `http/page`). A subsystem's folder is `@pattern-stack/codegen/runtime/subsystems/<name>/index` (`<name>/core` under
     pattern-stack); `jobTriggers` is in `bridge`'s, and `TypedEventBus` in `<generated>/events/bus`.
     `codegen project upgrade-openapi` repoints `main.ts` and `app.module.ts` for `openapi/`.
  4. With the connections starter, `codegen subsystem install auth-integrations --force` writes it again, over your edits
     to its files and `connection.yaml` (commit first).
  5. Commit (under git, `entity new` is refused over uncommitted changes), then `codegen entity new --all`.

  **Expect a migration** on `domain_events` if the app has events. The package's events schema has a unique index for
  scheduled events that the vendored table never had, so `drizzle-kit generate` adds it, whatever your settings. With
  `events.multi_tenant` off it also adds a `tenant_id` column; `events.multi_tenant: false` keeps working, the bus writes
  no tenant and the column stays empty. Nothing is dropped; read the migration before you apply it.

  The unique index can't be created if the table already holds two events of the same schedule slot (same `type` and
  same `metadata ->> 'scheduleSlot'`), which nearly every vendored app with a scheduled event has. This finds them:

  ```sql
  SELECT type, metadata ->> 'scheduleSlot' AS slot, count(*)
  FROM domain_events
  WHERE metadata ->> 'scheduleSlot' IS NOT NULL
  GROUP BY type, metadata ->> 'scheduleSlot'
  HAVING count(*) > 1;
  ```

### `codegen update` leaves out what this app's wiring leaves out

#### Fixed

- In a `target.wiring: pattern-stack` app, `codegen update` wrote the Nest files of an installed subsystem into its
  folder (`events.module.ts`, `index.ts` and the like), which `subsystem install` leaves out there. It now asks the same
  filter as the install.
- Files an earlier update wrote are not deleted. `update` names them, in text and as `unused` on the subsystem's entry
  under `--json`. It names only files the package ships for that subsystem, so a file of the same name that you wrote
  or edited there is named too.
- **Delete them once nothing imports them;** `tsc --noEmit` after deleting shows what still does. In an app moved from
  Nest that is also `<generated>/subsystems.ts`, which this wiring no longer writes (delete it), and the
  `auth-integrations` starter: `codegen subsystem install auth-integrations --force` writes this wiring's over your
  edits to its files and `connection.yaml` (commit first), then delete `connections-auth.module.ts`.
  Commit, then run `codegen entity new --all`.
- A vendored Nest app updates as before.

### A scheduled event is written once per slot

#### Fixed

- In an app with a vendored runtime, a scheduled event was written again on every tick, so its subscribers and jobs ran
  again: twice per slot from one process, more with each process and restart, and far more for a schedule longer than
  the fastest one (10 s beside 2 s: ten times). The `domain_events` schema an install writes lacked the unique index
  that keeps a slot to one event. It has it now.
- The scheduler says at start, at `error` level, when that index is missing.

#### Upgrading: the index, and the duplicates already there

For a vendored app with the Drizzle events backend. If any of your events declares `schedule:`, your table very likely
holds duplicates, and **the migration stops at them** (`could not create unique index
"idx_domain_events_schedule_slot"`, nothing changed). A package-mode app has the index already.

1. `codegen update` brings the new bus. It does not touch your schema files.
2. `codegen subsystem install events --force` (`--force` alone, also where `codegen update` suggests more) writes `domain-events.schema.ts` again, from your config (and the events
   runtime files, over any edit of yours).
3. **Make this a migration of its own.** First apply any migration still waiting, and make no other schema change. Then
   `drizzle-kit generate`. The file it writes must hold this statement and nothing else:

```sql
CREATE UNIQUE INDEX "idx_domain_events_schedule_slot" ON "domain_events" ("type",("metadata" ->> 'scheduleSlot')) WHERE "metadata" ->> 'scheduleSlot' IS NOT NULL;
```

   `drizzle-kit migrate` runs all waiting migrations in one transaction, and with other tables changed in it the
   migration and the app's own transactions can deadlock: the migration then rolls back whole, and the app's requests
   fail. **If it has to go together with other changes, stop every process of the app first.**
4. Paste these two statements above that line, in the same migration file:

```sql
LOCK TABLE domain_events IN SHARE ROW EXCLUSIVE MODE;--> statement-breakpoint
UPDATE domain_events AS e
SET metadata = e.metadata - 'scheduleSlot',
    status = CASE WHEN e.status = 'pending' THEN 'failed' ELSE e.status END,
    error = CASE WHEN e.status = 'pending' THEN 'duplicate of a scheduled slot, closed without running' ELSE e.error END
FROM (
  SELECT id, row_number() OVER (PARTITION BY type, metadata ->> 'scheduleSlot' ORDER BY status = 'processed' DESC, status = 'pending' DESC, id) AS n
  FROM domain_events
  WHERE metadata ->> 'scheduleSlot' IS NOT NULL
) AS copies
WHERE e.id = copies.id AND copies.n > 1;--> statement-breakpoint
```

5. `drizzle-kit migrate`.

**The app need not be stopped, for a migration made as in step 3.** `drizzle-kit migrate` runs the statements and the
index in one transaction, and the lock makes every write to `domain_events` wait until it commits, so no new duplicate
arrives in between. Reads go on. Publishes, and the transactions they are in, wait that long: about a second for 300,000
events of which 30,000 are copies, and mostly the number of copies counts (one run each, on a busy machine). A
transaction that has published and stays open holds the migration up, and every later publish waits behind it. The code
you run before the upgrade keeps working once the index is there. Without migrations (`drizzle-kit push`), run the two
statements of step 4 and the `CREATE UNIQUE INDEX` yourself between `BEGIN;` and `COMMIT;`.

**What the statements do.** Of each type and slot one row keeps its key: one that has run, if any has, else one still
waiting. The others lose `metadata.scheduleSlot`. Those that had run are otherwise unchanged. Those still waiting are set
to `failed`, with that text in `error`, so they don't run; only one that a process on the old code had already claimed can
still run once. The event list shows them as `failed` with no `processedAt`. Nothing is deleted: `bridge_delivery` rows
point at these events (a delete would be refused), and so may whatever your handlers stored by `event.id`. What already
ran twice stays run.

**To see that it worked:** this returns no row, and `pg_indexes` lists `idx_domain_events_schedule_slot`. Run it before
step 4 too, to see what you have.

```sql
SELECT type, metadata ->> 'scheduleSlot' AS slot, count(*)
FROM domain_events
WHERE metadata ->> 'scheduleSlot' IS NOT NULL
GROUP BY 1, 2
HAVING count(*) > 1;
```

### A subscriber runs once per event, neither twice nor not at all

#### Breaking

- Under Nest the Drizzle event bus starts draining in `onApplicationBootstrap`, no longer in `onModuleInit`.
  A lifecycle hook that publishes and waits for its own subscriber can now keep the app from
  starting: always in `onModuleInit`, and in `onApplicationBootstrap` unless its module's hook runs after the bus's (a
  module imported before `EventsModule`, or imported by another module, runs first). Wait after `init()`, `listen()` or
  `createApplicationContext()` has returned. Code that called `bus.onModuleInit()` itself calls `bus.start()`.

#### Fixed

- While an app started, the bus could stamp events before later modules had subscribed, and nothing ran them. On the
  Drizzle bus, subscribe in a constructor or in `onModuleInit`; a subscriber added in `onApplicationBootstrap` can still
  miss events. On Redis, subscribe in `onApplicationBootstrap`.
- Two Drizzle event buses on one outbox could both run an event's subscribers: the second could claim the event any time
  between the first's claim and its stamp on that event, while the handlers of the events before it in the batch ran. So
  could one process with `listen_notify`, whose wake drain and timer drain overlap. Now the `processed`
  stamp decides: the drain whose stamp changes no row runs no bridge hook and no subscriber. An event's subscribers run
  in one process, so every process that drains a pool needs the same subscribers for it, and the bridge if the app has one. Handlers should still be
  idempotent: a row set back to `pending` is delivered again.
- A failure message holding a NUL, or cut inside an emoji at 2,000 characters, could not be written, and `error` stayed
  empty. NULs are now taken out, the cut never splits a surrogate pair, and a lone surrogate is replaced.

### `codegen update` says which file it refuses

#### Fixed

- `codegen update` (`codegen project update`) over a YAML the new version refuses, such as `expose: [repository]`, ended in
  a stack trace. It now names the file, the key and the reason, exits 1 and writes nothing, `--dry-run` alike; with
  `--json` it prints one document with `failed[]`.
- `codegen project settings` over such a YAML does the same now; it printed an internal message, under `--json` too.
- It checks every entity, relationship and junction file first, on every target, so a project with an invalid one no longer
  gets its vendored files refreshed. **Upgrading:** YAML first, then `codegen update`.

### A failed event subscriber is written on its event

#### Fixed

- The Drizzle event bus stamps an event `processed` and then runs its subscribers; one that threw was only logged, and
  `domain_events.error` stayed empty. Now `error` holds each failure's name and message, one a line, at most 2,000
  characters, and each failure is logged once, not twice. A Drizzle query error is read as its cause, and where its
  `Failed query: …` text was copied into another message, everything from there on is cut, in the row and in the bus's
  log lines (the Redis backend's too). The database's own message is kept, and it can quote a value.
- A subscriber that throws something with no text (a symbol, an object with no prototype) no longer ends the batch.
- The `processed` stamp clears `error`, so an event set back to `pending` doesn't keep an earlier run's error.
- The row stays `processed` and nothing is retried. Whether a failed subscriber should run again is an open design
  question.
- No migration: the column was there. **Upgrading:** YAML first, then `codegen update` (with `runtime: vendored`).

### The sign-in starter compiles in a package-mode app

- **`codegen subsystem install auth-integrations` wrote seven files that didn't compile** in a Nest app with `runtime: package`, the default. They
  imported the auth subsystem from `src/shared/subsystems/auth`, a folder that only a vendored app has. They import it from
  `@pattern-stack/codegen/subsystems` now, the entry `AppModule` and `main.ts` take auth from. A vendored app and one with `wiring: pattern-stack` get
  the files they got before.
- **The TODO it leaves in `app.module.ts` named a path that exists in no app** (`@shared/connections/…`). It prints the one that works.
- **`codegen project upgrade-openapi` had the same mistake.** In a package-mode app it copied the OpenAPI runtime into `src/shared/openapi` and
  imported the registry from there, beside the import that was there already, so the app stopped compiling. It copies nothing there now, and
  imports from the package. An import that an earlier run left is corrected, not added to. Where it can't be sure (the file doesn't parse, or has the
  registry from a path codegen doesn't know), it changes nothing, says which line to write, and exits 1.

**In an app that has the starter:**

- **You corrected the imports by hand:** there is nothing to do. The install never writes over a file it finds, and any entry that compiles
  (`@pattern-stack/codegen/subsystems`, `…/runtime/subsystems/auth/index` or `…/auth/core`) is the same code with the same tokens.
- **It still doesn't compile:** in `src/modules/connections/`, replace each `…/shared/subsystems/auth` with `@pattern-stack/codegen/subsystems`.
  `codegen subsystem install auth-integrations --force` does it too, but writes every file of the starter and `connection.yaml` anew, so your own
  changes to them go.
- **You added a `src/shared/subsystems/auth` of your own to make it compile:** delete it after replacing the imports.
- **Your `app.module.ts` imports `ConnectionsAuthModule` as the old TODO said:** that line never resolved. Change it (the path follows `paths.modules_dir`):

  ```ts
  import { ConnectionsAuthModule } from '@shared/connections/connections-auth.module';    // old
  import { ConnectionsAuthModule } from './modules/connections/connections-auth.module'; // new
  ```

  The old TODO itself stays in the file, with `--force` too. Delete it.
- **You ran `project upgrade-openapi` in a package-mode app before:** run it again. It points `app.module.ts` and `main.ts` at the package, and takes
  out a doubled import. Then `src/shared/openapi/` can go, if nothing else imports it: delete it and run `bunx tsc --noEmit`, which names every
  file that still does. In those, import from `@pattern-stack/codegen/runtime/shared/openapi`.

### Work nobody asked for has an actor (ACCESS-2b-1)

A job, an event's handler and an integration run act as the app itself, in the role `system`, in the tenant of the work.
Spec: `docs/specs/ACCESS-2b-1.md`. What an app changes: `docs/CONSUMER-SETUP.md`, "To the release where the app's own work
has an actor".

#### Security

- **A job started from a public route, with nobody signed in, ran with the app's own rights,** and nothing in the code said
  so. Such a start is now refused unless it names the tenant (`{ tenantId }`, or `null`). So is one by `publishAndStart`.
- **An integration run has the same rule** (`ExecuteIntegrationUseCase`, `IntegrationRunner`). It had no actor of its own; it
  now runs as the app itself, so one that a webhook or another public route starts names the tenant:
  `execute({ …, tenantId })`, or `null`. Otherwise it is refused, before the run is opened.
- **Look before you deploy, for jobs and syncs both.** Public routes, webhooks and scripts that start one; **every** route
  that does, in an app with no sign-in; your own `@Cron` jobs and timers (an error at
  each tick, and the work never runs); queue consumers (the message fails, and your queue does what it does with one); boot
  hooks (the app doesn't start); workers inside `withRequester({ tenantId }, fn)`.
  - A route answers 500, after whatever it has saved already. A webhook's sender gets that 500 and may switch the webhook off.
  - A refused poll loses nothing: the next run reads from the same cursor. A webhook that carries its records in the body
    loses them, unless the sender tries again.
  - For the app's own work write `access.runAs(systemActor(tenantId), fn)`. The upgrade notes begin with the lines to copy, for a
    `@Cron`, a boot hook and an app without a sign-in; then a table, and a search that finds your starts. Schedules and
    triggers are not affected.

### The request, the answer and the document agree (HTTP-1)

What a read asks for is answered or refused, and what comes back is what the API document says. The same on Nest, on Hono,
over tRPC and in the generated browser client. Spec: `docs/specs/HTTP-1.md`.

#### Changed

- **A read refuses a key it doesn't take.** `GET /deals?stage=won` was a 200 with every deal; it is a 400 that names the key,
  the keys the route takes, and the filters of the entity's search. So on a find, a list, a search and `with-fields`, and on a
  command called with no HTTP. A repeated `?include=` is a 400 on both layers: Nest answered 500, and Hono's find read only
  the first.
- **A `sort_by` that names no column is a 400** `unknown_sort_column`. It answered in the default order. An empty one is none.
- **An update that names no field changes nothing.** It is a 200 with the row as it is, on every entity (but under a frozen
  version, which takes no update: a 409): nothing is written,
  `updated_at` stays and no event is recorded. It was a 500 on an entity without `timestamps`, and on the others it moved
  `updated_at` and recorded `<entity>.updated`. `service.update(id, {})` is the same; a miss is still the 404.
- **A body that isn't JSON is a 400**, on a create and an update: `Send the body as JSON, with the header content-type:
  application/json.` Text and JSON without the header were read as `{}`, so such a `PATCH` was a 200 that changed nothing. **A
  form worked on Nest**, and is refused now; on Hono it was read as `{}`. No body at all is still `{}`.
- **A successful `DELETE` is 204 with no body**, `…/memberships/:userId` included, as the API document already said. It was
  200, and the generated browser client threw on the empty answer after the row was gone.
- **The API document names what is there.** Every operation of an entity has its `plural:` as its tag and an id made from it
  (`listCategories`, not `listCategorys`; `searchContacts`, not `ContactSearchController_search`). A search documents its
  paging, its filters, its refusal and its security, a read its 400, and `sort_by` the default the entity has.
- **`api.includes` takes `find_by_id` and `list`.** A `queries:` finder's key was accepted and nothing could ask for it; it is
  a generation error now.
- **An answer holds the columns its output schema has.** REST and the commands (tRPC with them) sent the whole row of a
  synced entity, `provider` and `provider_metadata` (what the vendor sent) included, on its own routes and under any
  `?include=` that reached it. They now leave out what the API document and the live feeds leave out: those two, a tenant
  column codegen added, and a `match:` copy. None of them can be sorted on (`sort_by=provider` is a 400), and a shape that
  lists one is a generation error (S7; it compiled, and the app didn't start). The service's own reads still return the whole row; its
  `page` refuses that sort from your own code too.
- **A declared `created_at`, `updated_at` or `deleted_at` that no behavior makes is a field like any other.** Without `timestamps` a
  list is sorted by the id when nothing is asked for, as the API document says, and not by a declared `created_at`. An event about
  an entity's row holds the three, and a change of one is announced: they were left out by name. An upsert by its key sets a
  declared `created_at` on the row that is there.
- `ListQuerySchema` is gone, and a pipe or an `.extend` on it stops the app at start: `listQuerySchema({ … })` is a list's keys and yours. `requestSchema({ … })` (`@shared/http/request`)
  is any other request's.
- The browser client's `ListQuery` takes no filter and gains `include`; `use<Entity>List` takes no `where`.

#### Upgrading

With the vendored runtime, run `codegen project update` before you regenerate: the generated code imports three runtime files
that are new (`http/request`, `http/output`, `http/json-body.guard`).

1. A filter on a list never worked and is now refused: declare `queries: - name: search` with its `filters:`, and call
   `…/search`. `use<Entity>List({ where })`, `<entity>Api.list({ stage })` and `service.page({ stage })` stop compiling. Take
   `?_=…`, a token or any other stray key out of a read's query; `with-fields` takes no key at all, `?page=1` included.
2. A `sort_by` with a wrong name is a 400, `created_at` on an entity that has none included.
3. **An entity that declares `created_at` itself, without `timestamps`:** its list came newest first and now comes by id, with
   no error to tell you. Ask for `sort_by=created_at`, or use `timestamps`. An upsert that passes `createdAt` now sets it on a
   row that is there: leave it out to keep the old one.
4. Every `POST` and `PATCH` with a body needs `content-type: application/json`; `fetch` doesn't add it. Look for an HTML form
   and for a webhook that posts one to a generated route: under Nest both worked, and nothing but the 400 tells you. Your own
   routes, an upload's too, are as they were.
5. Code that called `service.update(id, {})` to move `updated_at`, or to have the event, names a field instead.
6. Code that checks a delete's answer for 200 checks for 204.
7. Generate your API client again, and expect its call sites to move: tags turn one `DefaultApi` into a class per entity,
   and ids change where the plural isn't the name plus `s`, and for every search.
8. Take a finder's key out of `api.includes`; the code that calls the finder passes `with`.
9. `NEST_SUCCESS_STATUS` is `SUCCESS_STATUS`, and a routed command of your own (`http:`) needs a `tag`. A test or a class of yours
   that calls a generated controller's method passes the query whole: `getById(id, { include })`, `getAll(query)`. `bindInput`
   is gone: `runRouted` takes what was sent and what the path carries. `tsc` names each.
10. A screen that reads `provider`, `providerMetadata` or a tenant column codegen added gets it from a route of yours over
    the service, whose reads still have the whole row (a column you declare in the YAML is answered, unless a behavior adds
    it too: declaring `provider` doesn't bring it back). `tsc` doesn't name such a screen: the browser client types a read by your own
    `@repo/db/entities` row, so `contact.provider` compiles and is `undefined`. Search for the names, or take them out of that type:

    ```ts
    @Get('contacts/:id/source')
    async source(@Param('id', ParseUUIDPipe) id: string) {
      const { provider, externalId } = await this.contacts.get(id);
      return { provider, externalId };
    }
    ```
11. In your own controllers `ListQuerySchema.extend({ … })` becomes `listQuerySchema({ … })`.

### Searches, refused writes and the semantic model (HIDDEN-1)

**Breaking.** `entity validate` and `entity new` refuse, before anything is written, a `queries: - name: search`:

- that a caller can reach and that names `provider`, `provider_metadata`, a tenant column codegen added or a `match:` copy: no answer
  holds them;
- whose `search:` is not a text column, or whose `filters:` name a `json` column or a list. That generated code that failed;
- that names a column the table doesn't have;
- that is the entity's second one. It was dropped without a word.

**A filter on a column codegen adds has that column's type.** `filters: [created_at]` compiles, and takes a date or a moment. `id` takes an
id, and anything else is a 400 where it was a 500.

**The message of a refused write no longer repeats values.** A 409 `unique_violation` and a 422 `foreign_key_violation` name the fields
and the constraint: "handle is already taken (constraint contacts_handle_unique)."

**The generated semantic model no longer lists some columns no answer holds**: `provider`, `provider_metadata`, the copies a `match:` makes, and
encrypted columns. A tenant column codegen added is no longer in its `fields`. A measure declared on one of them is left out with a warning.

**What to do:**

1. Generate. Each refusal names the entity, the line of its YAML, the column, and the columns that line can take.
2. A search that has to use a hidden column: write a route of your own over the service, which says who may ask. If only your own code
   searches, `generate: { commands: false }` is enough on both wirings, and `api: false` is needed only to end the entity's live feed too.
3. An entity with two searches: put the filters of both in the first.
4. Code or a test that reads a value out of the `message` of a 409 or a 422: read `code`, `fields` and `constraint`.
5. A query over the semantic model that names one of those columns: drop it, or read a copied column on its parent (`account.region`).

### A body refuses a key it doesn't take (HTTP-1, its last step)

With this, what a client sends is read or refused, never dropped in silence.

#### Changed

- **A create, an update, a delete's command and the workspace commands answer a key they don't take with a 400** that names it
  and what they take. A misspelt field was dropped, so a `POST` was a 201 without it. The server's own keys are refused too,
  where they were dropped: `id`, `createdAt`, `externalId` where `external_id_tracking` makes it, the tenant, a kind, a `match:`
  copy, and `fields` on an `eav: true` entity, whose schema never took it.
- **A field you declare can be set, whatever it is called.** `is_active`, `valid_from`, `valid_to`, `created_at`, `updated_at` and
  `deleted_at` were left out of every body by their names. They are left out now only where a behavior makes the column
  (`timestamps`, `soft_delete`).
- The browser client's `create`, `update` and hooks take `<Entity>CreateInput` / `<Entity>UpdateInput`, the same keys, so a whole
  row doesn't compile.

#### Upgrading

1. **Send only the fields that change.** A form that sends the whole row back on `PATCH` or `POST` is a 400, and so is an `id` or a
   kind in a body. Through the generated client `tsc` names each call; a `fetch` of your own it doesn't see. From code, a key a
   command doesn't take is refused when it is set to `undefined` too (`{ ...form, nmae: undefined }`): leave it out.
2. **Look for your own code that parses with a generated `Create<Entity>Schema` or `Update<Entity>Schema`**, a webhook or an import over
   a vendor's payload: a key too many was dropped there and is refused now, and only a run tells you. `CreateContactSchema.strip()`
   drops them as before.
3. An entity that declares one of those six names itself: a client can set it now. One that a job of yours fills belongs under
   another name, or behind a check of yours. **One that is `required: true` must be sent, with a `default:` too**, so a `POST` that
   left it to the database is a 400: write `nullable: false` with the `default:` to let the database fill it.

### A request nobody signed is never somebody else

#### Security

- **On Nest, a request with no sign-in could pass the sign-in guard as somebody else.** `installRequesterContext` left such a request in
  whatever context it started in.
  - **Open to anybody, all the time: an app that calls `app.listen()` inside `withRequester(…)`.** Look in `main.ts`, around a seed or a
    start-up job. Every request with no sign-in ran as that requester. Inside `withRequester(systemActor(…))` that is the app itself, which
    is held to no one user's rows. No generated file does this. If yours does, take this version now. To see whether it was used, look in
    your logs and `domain_events` (`metadata.userId` is `__system__` for the system actor) for writes at times the app itself made none.
    Only the events an entity declares with `emits:` name a user; the automatic lifecycle events name none. So finding no `__system__`
    there doesn't rule it out. Your web server's log says more: requests without a sign-in that got a 200 on a guarded route.
  - **With `listen()` called outside one,** it took a request that started inside another's context, by a fault in a runtime or a library or
    by a middleware of the app's own. That kind was never seen, nor found by a load test made to look for it.

  Every request now starts clean, whatever context it began in. So that request is a 401, and a `@Public()` route
  finds nobody. The first request that arrives with a requester already set is logged as a warning, once, with nobody's name in it.
- **Hono, tRPC and MCP** already answered a refused request without running it. Their look-up starts clean now too, and so
  does every request of an app that has no requester port.
- **`count()` no longer turns a broken answer into 0.** Postgres answers a count with one row, always. With none, `count()` said 0,
  which reads as "there are none", and so did a page's `total`. Anything but a number is an error now, which names the repository. A
  real 0 is still 0.

**In an app:** take the new version; with `runtime: vendored`, run `codegen project update`. A middleware of your own that sets a
context, a tenant read from the host for example, goes in `main.ts` after `NestFactory.create`, and only where nobody was found: the entry
above has the step. Set before that, the context is dropped, and the warning in the log is what tells you.

**On Hono, tRPC and MCP,** a context your app wraps around the generated routes is dropped as well, with no warning. Say who is asking
with a port of your own, `createApp(app, { listenOn, requester })`: without one, an app with a generated way in doesn't start.

An `IUserContext`, or a requester port, that reads a tenant-scoped table while it looks somebody up enters the tenant itself, with
`withTenantScope`.

### Sign-in and the bridge work with the packaged runtime

**With `runtime: package` and the auth subsystem on Nest, every request was a 500,** public routes included. The package build drops the types Nest
reads to know what a class takes, and the sign-in guard took one thing by its type alone. So did the bridge's `EventFlowService` and its drain
hook: they got no `JobStarter`, so an app with a trigger stopped at start-up. All three say what they take now.
An app with `runtime: vendored` never had this.

**In an app:** upgrade the package. Nothing to generate.

### Live feeds: gone from the database when they stop

- **The vendored feeds' code compiles in a server project without the browser's types** (`"lib": ["ES2024"], "types": ["node"]`). Two files named types that only the
  `DOM` library has, `BlobPart` and `BodyInit`.
- **`codegen project sync --check` no longer asks for an index that is there.** An on-demand feed's foreign key also counts as indexed when an index starts with the
  feed's tenant column and has the key second, which is what `indexes:` makes on a tenant's entity. The warning now says what can be written for a
  relationship's key: `- fields: [project_id]` under `indexes:`. It said `index: true` on a field, and such a key is no field.
- **`electric.sql` takes back what no feed reads any more, of your own entities' tables.** An entity that stopped being a feed stayed published, and Electric's login could still
  read its table. The file now ends by taking the login's own `SELECT` on such a table, and the table out of `electric_publication_default`, and says each one in its output. The tables
  are listed by name: your entities' and junctions'. Any other, another app's in the same database for one, stays as it is.
  **A table that both apps have as an entity isn't another's:** the file of the app that doesn't stream it closes the other's feed. Write `sync: electric` on it in both, or keep it out of the
  other's YAML.
- **`codegen project sync --check` fails on a published table that no feed reads** (`published_unread`): its changes leave the database.
- When the last entity stops syncing, `entity new` still removes `electric.sql`, and now says what is left in the database: run the check, and the statements it prints.

**In an app with live feeds:**

1. With a vendored runtime, run `codegen update`. Then run `entity new --all`.
2. Apply `<generated>/sync/electric.sql` again, before `project sync --check` in a deploy: the check fails while an entity that stopped being a feed is still published. Screens of the
   version before lose such a feed within about a minute: where that matters, apply it after the old version is gone.
   **After a rollback, wait until that feed answers with an error (`feed_busy`), about a minute, and then apply that version's file.** Given back sooner, the feed misses what was
   written in between, and only starting Electric with an empty disk puts every feed right.
3. **The check also fails on a published table that is no entity's of yours,** or whose entity you deleted. It prints the statement that ends it. Run it if nothing else
   needs that table. On one of your own entities' tables, a `SELECT` you gave Electric's login by hand goes with step 2: write `sync: electric` on the entity to keep it.

### A command that fails says so (CLI-2)

Spec: `docs/specs/CLI-2.md`.

#### Changed

- **`codegen entity validate` gives `entity new`'s verdict** (#925). It passed projects `entity new` refused: an index name over
  63 bytes, a column that isn't there, a bad event YAML, a trigger on an event nobody declares, a grant on nothing, and more.
  `entity new --dry-run` agrees too, and `entity new` refuses all of them before it writes, where it used to stop with 15 to 53
  files written. `entity validate` is still the stricter one (a query over a missing field, a `has_many` to a missing entity):
  it is what CI should run.
- **One entity the templates refuse stops the whole run,** whatever `--continue-on-error` says; the other entities used to be
  generated. An `emits:` or `roles:` error still skips only its entity.
- **`junction new` refuses a project `entity new` refuses,** a bad event YAML or an undeclared trigger included.
- `entity validate <dir>` is gone: name another project with `--cwd`.
- A job trigger is checked against the events the YAML declares now, not the last run's registry. In a project that declares
  no event at all, a trigger is refused; it used to pass. So did a bad event YAML on a SQLite target, or under pattern-stack
  without the events subsystem.
- `entity new --json`, when it refuses: every reason is in `failed[]`, with `stopped: 'pre-flight'`. `access.error`,
  `sync.error` and `relations.error` are gone.
- `entity new --dry-run` names the files the real run would delete. Under `--json` both list them: as `removed`, and the live
  feeds' files as `sync.removed`.

#### Added

- `entity validate` warns of a word in a `checks:` rule that is no column but is one or two letters from one.

#### Fixed

- **Under `--json`, a command that fails prints `{ command, status: 'error', error }`** (#889). Most printed nothing. An error
  a payload leaves out is on stderr, and a render that fails has its reason in `failed[]`, with no output before the payload.
- **Uncommitted changes stop a command under `--json` too.** `junction new`, `skills install`, `subsystem
  install` and `subsystem remove` went on, and overwrote or deleted the edited file. Pass `--force` where a script relied on it:
  in a vendored project, one that installs `events` and then `bridge` with no commit between stops on files `events` wrote.
- `project graph` and `orchestration list` name what didn't load, and exit 1; `project inspect --kind manifest` refuses (#671).
  Studio lists the files its canvas lacks something of, each with the reason.
- `project inspect --json` prints one document. `--kind doc` puts its markdown in it, as `markdown`.
- `codegen dev up` and `dev restart` run `<paths.backend_src>/main.ts`, not `src/main.ts` (#527). A schema push that fails makes
  `dev up` exit 1 (#693), and the app is then not started (DATABASE-1, above). The error is all the push said, whole.

### The generated write hooks work: on a live entity, and for a delete over REST

- **With `sync: electric`, the generated `useCreate…` and `useDelete…` hooks always failed and sent no request,** and so did `useUpdate…` for a row
  the browser held. They changed the browser's collection first, which has no handler for that, and threw `MissingHandlerError`. `electric` was the
  default of `frontend.sync.mode`, so this was every entity, unless it or the project said `api`. They now send the write over HTTP and resolve with the
  server's answer. On a live entity, a new or changed row shows when the feed delivers it, which can be a moment after the hook has resolved.
- **On an entity read over REST, a delete that worked was reported as failed.** The server answers it with no body, and the generated client read one as JSON:
  the row was gone, and `useDelete…` said `isError` with `Unexpected end of JSON input`. An answer with no body is `undefined` now.
- **`setEntityConfig` is gone** from the generated `config.ts`. An entity's collection is generated for one mode, so switching it at runtime
  never changed how its rows arrive.

**In an app:** run `entity new --all`, and delete any call of `setEntityConfig`.

### Generating stops where an upgraded app still gives out tokens, or lets anybody join a channel

**Security. Seen on an upgraded app: `GET /connections` gave a person of tenant B the connection of a person of tenant A, tokens included,** and
nothing said a word. (The tokens are encrypted, and no use without the app's key.) The sign-in starter ships that entity closed now, and the broadcast
gateway asks who may join (BCAST-1). But both are files your app keeps its own copy of, so an upgrade changed neither. Now `entity new`, its
`--dry-run`, `entity validate` and `junction new` stop on the old ones, and say what to write.

#### Upgrading

**1. If your app vendored the sign-in starter, write these lines in your copy of `connection.yaml` first,** then run `entity new --all`:

```yaml
entity:
  sync: api                                     # in the block that is there
api: false
generate: { writes: false, commands: false }
```

`/connections` goes. On Nest, take the starter's `connections-auth.module.ts`, `connection-rows.ts`, token writer and three use cases again too:
`writes: false` takes the writes off `ConnectionService` (LAYER-3b), so the store saves a refreshed token through the repository.
A settings page calls `ConnectionsService.listByUser` from a route of your own. `examples/auth-integrations/README.md` lists the
file's other changes and what to delete.

**2. If your app has a broadcast gateway from before, make it again,** then say who may join (the BCAST-1 entry below has the binding). If you wrote or changed `websocket-broadcast.backend.ts` yourself, move your version to
another file name first, because this writes over it:

```bash
HYGEN_TMPLS=node_modules/@pattern-stack/codegen/templates bunx --bun hygen broadcast new --yaml broadcast.yaml
```

#### What stops

- **An entity with a column whose name ends in `_encrypted`,** any entity, which REST, tRPC, MCP, a command or a live feed would give out. The message names
  each and prints the lines for that entity. A way in the project doesn't generate doesn't count.
  - A kind (`inherits:`) is read with its base's columns, so an encrypted column on a base stops an open kind, whatever the base says.
  - A link (`pattern: Junction`) with such a column stops when it is a live feed or an `api.includes` names its rows.
  - The ending is all it looks for, in any spelling (`tokenEncrypted` too), on a column that can hold a ciphertext (not a boolean, a number or a date).
    **It does not look for `secret`, `api_key`, `token` or `password`: don't trust it for those.**
  - Not covered: the semantic model (`generate.semantic: true`), which still lists such a column. A write's
    events leave it out (LAYER-3, below).
- **A `websocket-broadcast.backend.ts` that doesn't import `broadcast-access.interface.ts`,** as the generated one does now: with it, anybody can join any channel. The message prints the command
  for your project.

Specs: `docs/specs/USER-1.md`, "An encrypted column never leaves the app"; `docs/specs/BCAST-1.md`, "An app that already has a gateway".

### Writes and their events are one transaction, in the service (LAYER-3)

A generated service writes its row and every event about it in one transaction, the caller's or its own. They commit
together or not at all, on both wirings. Spec: `docs/specs/LAYER-3.md`.

#### Security

- **The `auth-integrations` starter copied its connection rows into `domain_events`**: the encrypted tokens, old and new,
  and the provider's metadata in plain text. A new install records none (`generate: { lifecycle_events: false }`, new). **Your
  copy of the starter doesn't change by itself**: see step 2 of the upgrade.
- **Every other entity with an encrypted column did the same**, each write's old and new ciphertext, to the outbox and to everything that
  listens. No generated event holds one now: a column whose name ends in `_encrypted` is in no snapshot, and a change of it is no event.
  A family child's base's columns are left out too. The rest of the row's events are as they were. A sync's change events (`emit_changes`) leave them out too. **The events you have stored
  still hold them**: step 2.
- **An event that lists such a column in its payload stops generation**, in `events/*.yaml` and in an entity's `events:` block. Take it out,
  or give the field another name if it isn't one; a listener that needs the value reads the row through its service.

#### Changed

- An event that can't be written fails the write, on every bus. It used to be logged and dropped.
- The service publishes the events an entity `emits:`, so every caller of `create`, `update` and `delete` does. The use
  cases are one line each. A payload field nothing can fill is a generation error, no longer a `null` with a TODO.
- `update` and `delete` of a missing, foreign or soft-deleted row, or of a part of a deleted owner, are not found and
  record nothing (#948). `DELETE` answers 404 where it answered 200, and every not-found says `<Entity> <id> not found`.
- An `update` that moves a part under a soft-deleted owner is a 422, as a `create` there is. It used to answer 200, and the
  part left every read.
- `repository.update` and `delete` return the row or `null`, and match live rows only. `repository.restore(id)` is new.
- A pattern-stack service records lifecycle events too, when the events subsystem is installed.
- Under `events.multi_tenant: true` an event that names no tenant is in its row's, or its requester's, on all three buses.
  About a row of an entity with no tenant, when nobody names one, it is recorded for `null` (ACCESS-2b-1).
- `created_by` on an `_updated` or `_deleted` event is no longer whoever made that change.
- A junction's `attach`, `detach` and `setPrimary` take the caller's `tx` last, and record their events in it.
- **An operation on a version** (`publish`, `freeze`, `withdraw`, …) records its events in its own transaction, and also the event the
  version's `emits:` declares: `_updated` for each version that changed, `_created` for `draftFrom`. A job that starts on such an
  event now starts on a publish and a freeze too.
- **Under a version**, an update or a delete by id of a deleted row, or of anything whose owner is deleted, is not found whatever the
  version's state, a version's `label` included. An upsert by its key still finds it in a draft; in a frozen version it is a 409. In a method of your own, `changing()` answers `null` and doesn't run your function when no live row in
  the caller's scope has the id.
- An `update` or `delete` through a family's base doesn't find a row that its child's deleted owner hides, as no read does.

#### Upgrading

1. With events installed, the `domain_events` table has to exist before you deploy, or every write fails. The event tables'
   own step (SCHEMA-1, below) puts it in the one generated `schema.ts`: do that one first, then your migration.
2. **Take the secrets out of your events, the stored ones too.** In this order:
   1. Add `generate: { lifecycle_events: false }` to your own copy of the starter's `connection.yaml` (its row holds the provider's
      metadata in plain text, and a failed event would lose a refreshed token), and to every entity that holds a secret under a name that
      doesn't end in `_encrypted`: `api_key`, `token`, `password`. Nothing leaves those out for you. On a base (`inherits:`) the line goes
      on the base, and its kinds follow. Run `entity new --all`.
   2. **Deploy.** Until the new code runs, the old one keeps writing those rows.
   3. Delete what each entity of step 1 left: `DELETE FROM domain_events WHERE type LIKE 'connection.%'`, and `'<entity>.%'` for the others.
      For a base, do it for each of its kinds too (`'<kind>.%'`): a kind's events hold its base's columns.
   4. See which stored events still hold an encrypted column's value, and where:

      ```sql
      WITH held AS (
        SELECT e.id, e.type, c.at, c.key
          FROM domain_events e
          CROSS JOIN LATERAL (
            SELECT 'change', e.payload->>'fieldName', coalesce(nullif(e.payload->'newValue', 'null'), e.payload->'oldValue')
              WHERE e.type LIKE '%.field_changed'
            UNION ALL
            SELECT p.at, f.key, CASE p.at WHEN 'changedFields' THEN coalesce(nullif(f.value->'to', 'null'), f.value->'from') ELSE f.value END
              FROM (VALUES ('payload', e.payload), ('snapshot', e.payload->'snapshot'), ('changedFields', e.payload->'changedFields')) p(at, fields)
              CROSS JOIN LATERAL jsonb_each(CASE jsonb_typeof(p.fields) WHEN 'object' THEN p.fields ELSE '{}' END) f
          ) c(at, key, value)
          WHERE c.key ~ '([^_-][_-]+([Ee]ncrypted|ENCRYPTED)|[A-Za-z0-9]Encrypted|[a-z0-9]ENCRYPTED)[_-]*$' AND jsonb_typeof(c.value) IN ('string', 'object', 'array')
      )
      SELECT type, at, key, count(*) AS events FROM held GROUP BY type, at, key ORDER BY type, at, key;
      ```

   5. **Read that list before you go on: what this step takes can't be brought back.** A date, a time or a decimal column named like that is a
      string in an event, so neither statement can tell it from a ciphertext. Nor do they know a value your app put in an event on purpose.
      To keep one, add its name to the last line of `held` in both, as the list spells it: `AND c.key NOT IN ('dateEncrypted')`. Then take
      the rest out. This deletes the change events about such a column and takes the column out of every other payload, in one statement:

      ```sql
      WITH held AS (
        SELECT e.id, e.type, c.at, c.key
          FROM domain_events e
          CROSS JOIN LATERAL (
            SELECT 'change', e.payload->>'fieldName', coalesce(nullif(e.payload->'newValue', 'null'), e.payload->'oldValue')
              WHERE e.type LIKE '%.field_changed'
            UNION ALL
            SELECT p.at, f.key, CASE p.at WHEN 'changedFields' THEN coalesce(nullif(f.value->'to', 'null'), f.value->'from') ELSE f.value END
              FROM (VALUES ('payload', e.payload), ('snapshot', e.payload->'snapshot'), ('changedFields', e.payload->'changedFields')) p(at, fields)
              CROSS JOIN LATERAL jsonb_each(CASE jsonb_typeof(p.fields) WHEN 'object' THEN p.fields ELSE '{}' END) f
          ) c(at, key, value)
          WHERE c.key ~ '([^_-][_-]+([Ee]ncrypted|ENCRYPTED)|[A-Za-z0-9]Encrypted|[a-z0-9]ENCRYPTED)[_-]*$' AND jsonb_typeof(c.value) IN ('string', 'object', 'array')
      ), changes AS (
        DELETE FROM domain_events e USING held WHERE e.id = held.id AND held.at = 'change'
      ), named AS (
        SELECT id,
          coalesce(array_agg(key) FILTER (WHERE at = 'payload'), '{}') AS payload,
          array_agg(key) FILTER (WHERE at = 'snapshot') AS snapshot,
          array_agg(key) FILTER (WHERE at = 'changedFields') AS changed
        FROM held WHERE at <> 'change' GROUP BY id
      )
      UPDATE domain_events e
      SET payload = (e.payload - named.payload)
        || CASE WHEN named.snapshot IS NULL THEN '{}' ELSE jsonb_build_object('snapshot', (e.payload->'snapshot') - named.snapshot) END
        || CASE WHEN named.changed IS NULL THEN '{}' ELSE jsonb_build_object('changedFields', (e.payload->'changedFields') - named.changed) END
      FROM named WHERE e.id = named.id;
      ```

      Run the first one again: it lists nothing but what you chose to keep. Both leave a boolean or a number alone (`is_encrypted`).

   **What the two statements don't find,** so neither the list nor the second one has it:
   - **A property that isn't named like its column,** in a table you wrote by hand (`token: text('token_encrypted')`). Its values are stored under
     `token`. In both statements, put that key beside the pattern, for that entity: `(c.key ~ '…' OR (e.type LIKE 'grant.%' AND c.key = 'token'))`.
   - **A ciphertext deeper down:** in a row inside a `json` or `array` field of an event you declared, or under a key inside a JSON column of
     another name. The new code doesn't look there either.
   - Two very rare ones: the old value of a JSON column that went from a ciphertext to `false` or a number, and a sync's `changedFields` that a
     differ of your own filled with bare values instead of `{ from, to }`.

   What has left the table is yours to look for: what a listener of your own kept, Redis, the input of a job that such an event started, a
   sync's log (`integration_run_items.changed_fields`), and backups. On pattern-stack your copy of the starter also stops compiling, because
   `repository.update` can answer `null`: take its `connection-rows.ts`, its token writer and its three use cases again.
3. Delete your own publish of an event the entity `emits:`, or it is recorded twice.
4. Look at every job triggered by an entity's own `_updated` event. If it updates that entity it now starts itself again,
   for ever: give the trigger a `when:` that is false for the job's own change.
5. A job step that deletes through a service and is retried must treat not-found as done.
6. `catch (e) { if (e instanceof NotFoundException) … }` around a generated service stops matching: it throws the runtime's
   `NotFoundError` / `BadRequestError` (`@shared/errors`).
7. A Nest app with its own `app.useGlobalFilters(…)` calls `knownErrorAnswer(err)` (`@shared/known-errors`) there before it
   answers a 500. One that lists its generated modules by hand adds `KnownErrorsModule` (`@shared/nest-error-filter`).
8. On the memory and Redis buses, a subscriber must not read or write the row it hears about. Use the Drizzle bus, or a job.
9. What you build by hand: a service of an `emits:` entity takes the typed bus; a repository that doesn't extend
   `BaseRepository`, or a fake of a `<Entity>RepositoryPort`, needs `transaction`, `findForWrite`, `tenantOf` and `isEncrypted`; an override
   of `create`, `update` or `delete` runs on the `tx` it is given; `new RedisEventBus(url, options)`.
10. `readBeforeUpdate`, `emitKeyedLifecycle` and `emitSafely` are gone. A junction repository's `deleteLink` returns rows.

### An open value table is refused while its custom fields are somebody's (EAV-1)

**Security.** A custom field's value is a row of the value table, and the row doesn't say whose it is. In an app whose custom fields belong
to a tenant or a user, that table's own routes, tRPC procedures, MCP tools, commands and feed gave everybody's to anybody who could
reach it. **`entity new` and `entity validate` now stop**, and say which way out fits. Spec: `docs/specs/EAV-1.md`.

#### Upgrading

For an app with custom fields (`eav: true`, or a table that says `eav_value_table: true`). **Nothing generated can write a custom field over the
network once the value table is closed.** The app's own route is the way until custom fields come back into the generated bodies.

- **They belong to a user, with a tenant or without: close the value entity.** Add both `api: false` and `generate: { commands: false }`. Either
  one alone leaves a way open. (On Nest `api: false` alone closes everything generated today. Add the second all the same: Nest gets a commands
  table next.) What called `/field_values`, or read its feed, stops working.
  - **Reads** go through the entity that has the fields: `GET /<entity>/:id/with-fields`.
  - **Writes need a route of your own.** A generated create or update body has no `fields`: a request that sends one is refused with a 400
    that names it. Read the entity through its own service, then save. `docs/CONSUMER-SETUP.md` has the route for Nest and for Hono:

    ```ts
    const row = await this.opportunities.get(id); // read as whoever is asking: a row they can't see is a 404
    await this.values.upsertFieldsTransactional('opportunity', row.id, row.userId, fields);
    ```

  - **Never call `upsertFieldsTransactional` with an id the app hasn't read for this caller.** It checks nothing, so it saves onto another
    tenant's or another person's row. A key with no definition is skipped in silence, no `updated` event is recorded, and the entity's
    `updated_at` doesn't move.
- **They belong to a tenant: close it too, or add `tenant_scoped: true`,** which keeps the table's own ways in, each tenant with its own rows. That adds a column. **Fill it for the rows you have before the new
  code runs**, each from the entity it belongs to, or from its definition when that entity has no tenant. The column is NOT NULL (KEY-1), so
  a table with rows refuses it as it is: add it without NOT NULL, fill it, then migrate the rest.
  - **Run the migration and the new code together, or stop saving custom fields meanwhile.** The table's unique goes from three columns to
    four, so in between the old code can't save a custom field, and the entity's own write goes back with it.
  - **A script or a sync then has to run in a tenant.** With nobody set, or with the tenant set to `null`, a save is refused. Where custom
    fields are synced onto an entity every tenant shares, share the definitions too and close the table instead.
- **Definitions with a tenant need `tenant_scoped: true` on the value table too, closed or not,** when it names them by a `belongs_to` or a `foreign_key:`, as the
  starter's does (KEY-1).
- They belong to nobody: nothing changes.
- **A closed value table that is a family base, has parts or is itself a part is still reached through those** (EAV-2). `entity new` names them: close a kind
  or a part with the same two lines, and what the table is a part of with `generate: { writes: false }`.
- The value table of the `examples/eav` starter ships closed.

### Definitions of custom fields that somebody else can change are refused (EAV-2)

**Security.** The entity that defines the custom fields (`field_definition`) could be left open in an app with tenants, so every tenant read, changed and
deleted everybody's definitions. The `examples/eav` starter shipped it that way. Spec: `docs/specs/EAV-2.md`.

`entity new` and `entity validate` now stop while a way in changes a tenant's definitions (or a user's, in an app with tenants), or deletes a row that a
tenant's or a person's definitions are a part of. The message names each entity and the line it needs, one of:

- `tenant_scoped: true` on the definitions and on their value table, when each tenant has its own definitions. Give every row its tenant before the
  new code runs. The `examples/eav` starter has the line in both files, and an app without tenants that copies it deletes both.
- `generate: { writes: false }`, when one set is shared, or on the row they are a part of. Your own code still changes them.

An `on_delete: cascade` or `set_null` its author wrote on a reference is not refused.

### An upsert writes each row its own values, in its own tenant (UPSERT-1: #687, #871, #703)

Regenerate entities (`entity new --all`) and make a migration. Spec: `docs/specs/UPSERT-1.md`. The batch upsert on a natural key that #703 also asks for is #780.

#### Upserts

- **`upsertMany` writes each row its own values.** Over two rows that existed it failed with `23505`, because every conflicting row was given the first
  row's values, its key included; over one, it reset `created_at`. Now each row sets the columns it names. One it doesn't name keeps its value, an explicit
  `null` clears it, and `created_at` stays.
- **Breaking: `upsertMany(rows, tx, { conflictTarget: 'key' })` is `upsertMany(rows, ['key'], tx)`**, on Metadata entities only.
  The columns are those of one unique the entity declares, one or several; any others
  are refused, naming the ones you can use. A unique with a `where:`, an `expression:` or `tenant: false` is not one of them,
  nor one over a `match:` column that can be empty.
- **It works on a `tenant_scoped` entity**, where it used to throw. Leave the tenant column out: the repository adds it.
- **A batch lands whole or not at all.** One key twice is `RepeatedKeyError`. In a caller's transaction it runs in a savepoint, one row or many, so a caller that
  catches a refusal can go on. Run the batches of one transaction one after another, never in parallel: one that is refused could undo another's rows. `upsertByNaturalKey` has no savepoint, except a family child's (below): an error Postgres raises there ends the caller's transaction, as `create`'s does.
- **An empty value in the key is `EmptyKeyError`.** Two empty values never collide, so such a row was inserted again on every run. Make the column `required: true`,
  or declare the unique under `unique_indexes:` with `nulls_not_distinct: true`. A sync with no identity throws the same error.
- **A row an upsert finds keeps its user**, whomever the input names. A job may write anyone's row; a request only what its user may. A part goes under the owner
  its row names, one the caller can read, as `update()` moves it.
- **Breaking: `BaseRepository.upsertMany(rows, tx)` is gone.** It was one `create` per row, in parallel, in no transaction. Call `create` for each row, one
  after another, in a transaction, or declare a unique and upsert on it. A family child has no `upsertMany`: call its `upsertByNaturalKey`.
- **An upsert changes only a row `update()` would**, `upsertByNaturalKey` included. Another user's row, or a part of one, is `OutOfScopeWriteError`. A row's
  kind never changes, by a sync neither: a record that comes back as another kind is `KindMismatchError`. So `upsertMany` works on a `user_tracking` entity and on a part, and stamps and checks whose row it writes as `create` does.
- When the row under a key is of another kind, the refusal says so also for a date key left to `default: now`, which used to be reported as another user's row,
  and for a kind left out, which used to read "expected kind 'undefined'".
- **A base's `upsertMany` refuses a kind that has a child table**: it wrote a base row with no child. So do its `create` and `upsertByNaturalKey` when the row
  names no kind and the column's default is one. `create` names the child's `create`, an upsert its `upsertByNaturalKey`.
- An upsert row with a key that is no column throws, naming it. It used to be dropped without a word.
- **A family child's `create`, `update` and `upsertByNaturalKey` land whole or not at all in your transaction too.** One that failed after its base's row was
  written, by a date the driver can't send for example, left that row behind for a caller that caught the error. Run them one after another on one transaction.
- **A synced record that is refused for its kind** stays refused while the old row holds its key, and soft-deleting that row doesn't free it: clear its
  `external_id` and `provider`. A partial row given to `integrationUpsert` that names no kind is of the column's default one, and refused over a row of another.
- The `OutOfScopeWriteError` of `integrationUpsertOne` names the entity (`contact`), as the other upserts' errors do, and not the class.
- `upsertSet` is no longer exported. A hand-written repository over a family base declares `discriminator`, as it declares `behaviors`; one that extends
  `MetadataEntityRepository` declares `uniqueKeys` to use `upsertMany`.

#### Custom fields

- **Saving a custom field works.** The generated upsert conflicted on a unique that nothing declared, so every write failed with `42P10` unless the
  value table's author had declared it. An `eav_value_table` entity now gets it from the generator: `uq_<table>_current_value` over `(entity_type,
  entity_id, field_definition_id)`.
- **Your migration adds that unique**, and fails if one owner has two rows for one field. Remove the older ones first.
- A value table whose SQL name has 47 bytes or more stops generating, because that name would pass Postgres's 63. Give it a shorter `table:`.
- A value table that declares the same unique itself is refused: delete the entry. If it was marked `natural_key: true`, the entity's
  `upsertByNaturalKey` goes with it, on the repository and the service: call `upsertCurrentValues`, or the service's `upsertFieldsTransactional`.
- **A value table may be `tenant_scoped`** (#703), which was a generation error. Each tenant has its own value for a field. With
  `tenant_scoped: { nullable: true }` the rows with no tenant share one.
- A value table whose `entity_type`, `entity_id` or `field_definition_id` is missing or can be empty is refused.
- **A value table that is `user_tracking` is refused.** The second user to save a field would lose the whole save. Drop the behavior and keep the `user_id`
  field. Its reads are then not narrowed to whoever saved last, so filter in your own read if you relied on that.

### Live feeds: one key says what syncs, and Electric sits behind the app (SYNC-0, 1, 2, 4: part of #733)

An entity with `sync: electric` is a live feed. A browser opens it by name through the app (`/sync/shape?feed=tasks`), signed in as for every other route, on Nest and on
Hono. Every request asks again who is calling, and Electric is asked only for the rows the
repository would give that person, parts, kinds of a base and links included. The guides are `docs/consumer/sync.md` and `sync-gateway.md`.

#### Security

- **What was deleted can't be read from a feed by somebody who opens it later.** Electric keeps one log for each rule and gives all of it to whoever asks from the start, so a member who joined today would have read the
  words of rows deleted last week, old values, and rows that were moved away. Each person has a feed of their own now, which begins with the rows as they are. The same person can read back up to four hours of their own.
- **Somebody taken out of a workspace is refused as soon as your sign-in says so.** Look the membership up on each request: a workspace read out of a signed session holds until that ends.
- **Another site's page can't read a feed** with the sign-in the browser holds. Pages of yours on another origin are named in `HTTP_ORIGINS`.
- No answer of a feed may be kept by a browser or a cache, and event streams (`live_sse`) are refused: ask with `live=true`.

**Not yet: the generated browser collections don't use this.** By default they still ask `/v1/shape` on the page's own
address for a whole table. Don't answer that with a plain route to Electric: it would give every workspace's rows to anybody who asks.

#### Upgrading

- **If you already run Electric behind a route of your own:** the generated collections of an entity that syncs still ask that route, as before, so keep it until they
  move to the new one. Check that it adds the workspace's filter itself. An entity with `sync: electric` now needs `ELECTRIC_URL` and `ELECTRIC_SECRET`
  even if you use only your own route.
- **Before you apply `electric.sql`, look at who owns `electric_publication_default`.** Where it is another login, Electric's own for one, the file can't add a table:
  `ALTER PUBLICATION electric_publication_default OWNER TO <the login that runs your migrations>`. Then connect Electric as `electric_user`.
- **Breaking: live feeds are off until you ask.** `frontend.sync.mode` is `api` by default; it was `electric`. A project that relied on that asks over HTTP
  after its next `entity new`. For what the old default did: `frontend: { sync: { mode: electric } }`; for one entity, `sync: electric` on it.
- **Breaking: `expose: [electric]` and `integration.electric` are errors.** Write `sync: electric` on the entity. With
  `integration.electric: false`, delete the line. In `expose: [rest, electric]`, take only `electric` out. A junction has no key: it is a feed exactly
  when both the entities it joins are. After turning on both, run `entity new --all`, then `junction new --all`.
- **An entity that becomes `api` loses its `use<Entity>Graph` hook, and a kind of a base its `…WithBase` hooks. A junction loses its collection** unless both the entities it
  joins sync. The old files stay in `graph/` and `collections/`, and the barrels no longer export them: delete them. To keep the hooks, write `sync: electric` on
  the entity and on every entity it refers to.
- **Breaking: `integration:` refuses a key it doesn't know.** It used to ignore one.
- **If you ran live feeds from an earlier build of this version:** start Electric once with an empty disk, or the old words stay on it; in a client of your own ask for `/sync/shape?feed=<name>` with your sign-in, and take out `POST /sync/tokens`,
  `SYNC_TOKEN_SECRET`, `jose` and `liveSse`.
- **A feed runs none of your services, use cases or controllers. Everybody in the workspace who holds the entity's `read` can read all of it** ("A live feed asks
  for a permission", above). If your own code narrows who may see an entity further, write `sync: api` on it.
- **Breaking: an app with HTTP routes and an entity that syncs needs `ELECTRIC_URL` and `ELECTRIC_SECRET` to start.**
  `codegen project settings --check` names a missing variable. `ELECTRIC_SECRET` is the one
  your Electric runs with. **An Electric with no secret answers any web page open in a browser on its machine.** Where nobody else reaches the machine, `ELECTRIC_INSECURE=true` for both in
  place of the secret says that there is none.
- **Breaking: the app doesn't start when the repository of an entity or a link that syncs decides itself which rows it reads** (it overrides `scopeAndOn`, `scopeAnd`,
  `rootFilter`, `scopeConfigFor` or `baseQuery`, or sets `behaviors`). The feed can't see that and would give more rows. Say the rule in the YAML, or write
  `sync: api`. **An override of a single read, such as `list`, is not noticed, and the feed ignores it.** A link's repository is checked only once
  `junction new --all` has run.
- **Set the database up with `<generated>/sync/electric.sql`,** after the migrations, each time. It makes the login Electric connects as, whose password a person sets
  once, and gives it the tables the feeds read. `codegen project sync --check --database-url …` says what a database is missing, and what
  that login may read that no feed needs. Run Electric with `ELECTRIC_MANUAL_TABLE_PUBLISHING=true`, and Postgres with `wal_level = logical`.
- **An `api: false` entity is no longer in the frontend.** Delete its files in the generated frontend folder: `api/`, `fields/`, `entities/` and
  `collections/<entity>.ts`, and `graph/<entity>.ts` if it is there. Nothing generates or removes them any more, and the one in `entities/` doesn't compile.
  Simplest, and it catches the files of an entity that is no longer live as well: delete the whole generated frontend folder, then run `entity new --all`.
- **An entity whose rows belong to one person can't be a feed.** `entity new` stops and lists every entity to write `sync: api` on.

**If you write your own browser client:** use `@tanstack/electric-db-collection` 0.3.15 with `@tanstack/db` 0.6.17, the pair the generated frontend is on. With 0.2.41 a row stays on the page after its owner, or either end of a link, is hidden or deleted, though the reader may no longer see it. Loading on demand has that fault in every version tried. And empty a
collection yourself when a request of its feed is refused: the library keeps the rows.

### On Hono, who is asking is settled before anything runs (WAYS-1)

- **Breaking: with identity installed, every route of an entity or a command is a 401 until `<backend_src>/identity/principal-source.ts` says who is signed in.** The file that
  `subsystem install identity` wrote returns nobody, and nothing called it before.
- **Breaking: with `workspace_from: path`, the entities' routes are under `/w/<workspace id>/`.** `/tasks` is a 404 now: call `/w/<workspace id>/tasks`. With `header` the
  addresses stay, and the workspace's id goes in the `X-Workspace` header.

A read of a tenant's entity was a 500, and the workspace and member routes were not mounted.

| A request | Now |
|---|---|
| Nobody signed in | 401 |
| A workspace the person is not in | 403 |
| A malformed workspace | 400, saying how to name one |
| No workspace, for something that lives in one | 400 `workspace_required` |
| `POST /workspaces` and the member routes, with identity installed | mounted, and in the OpenAPI document |

**Breaking: an app that can't say who is asking doesn't start** when it has a generated way in or a live feed ("An app nobody can sign in to doesn't start", above). Install identity, or without it pass your own port: `createApp(app, { listenOn, requester })`. The error names what would be closed.

### An MCP server over the commands (MCP-1)

`generate: { mcp: true }`, under `target: { wiring: pattern-stack, http: hono }`, mounts an MCP server at `/mcp`: an AI client reads
and changes the app's data through six tools that take the entity as a parameter. Each call runs the operation REST runs, with the
same input, rows and grants. Nest can't have it yet. The guide is `docs/consumer/mcp.md`; the spec `docs/specs/MCP-1.md`.

- **`description:` on an entity and on a field** (optional, a sentence or two): printed in the API docs on both targets, and told to MCP
  clients. A junction's fields refuse it.
- **A refused constraint's `detail` names no other table,** over tRPC and MCP. REST's body is unchanged.

**In an app:** `bun add @modelcontextprotocol/server@2` when you turn it on. An app that doesn't changes nothing. `@pattern-stack/wiring` has to
be the release that goes with this one.

### Migrations see every table (SCHEMA-1)

Spec: `docs/specs/SCHEMA-1.md`.

#### Fixed

- **Under Nest, a migration left out every subsystem's tables** (`domain_events`, `job_runs`, …) without a word (#348).
  `<generated>/schema.ts`, the file `drizzle.config.ts` reads, now holds every table the app has: it exports
  `entities-schema.ts` (what it used to hold) and `subsystems-schema.ts` (each installed subsystem's tables, and those
  they reference). `auth_oauth_state` and `cache_entries` were in no schema file under Nest.
- `subsystem install` (vendored, Nest) and `subsystem remove` rewrite `subsystems-schema.ts`. A removed subsystem used to
  leave a schema that drizzle-kit could not load.
- **An install whose template step failed printed `[OK]` and exited 0**, and running it again said "already installed".
  Any step that fails now exits 1, with the reason under `--json` too, and a plain re-run finishes the install.
- `subsystem remove events` is refused while the bridge, whose table references `domain_events`, is installed.
- An entity over an installed subsystem's table (`table: domain_events`) is refused: a migration would declare it twice. So
  is the install into a project that has one.
- `subsystem install`, `entity new` and `junction new` warn when `drizzle.config.ts` names a file whose tables `schema.ts`
  exports too, with the line to write.
- `subsystem install jobs` (vendored) no longer writes `jobs/job-orchestration.schema.ts`, which nothing read. Delete yours.
- `entity new --dry-run --json` names the three schema files it would write (`barrels.schemaFiles`).

#### Upgrading

- **First run `codegen entity new --all`**: it writes the three files.
- **Then name `./src/generated/schema.ts` in `drizzle.config.ts`, and beside it every file with tables of your own**, e.g.
  `schema: ['./src/generated/schema.ts', './src/own-tables.ts']`. **Leave out a file of your own, and the next migration drops its
  tables: drizzle-kit writes the `DROP TABLE` and doesn't ask.** Take out only what repeats a subsystem's table. A config that also lists
  `subsystems-schema.ts` (every pattern-stack app `project init` wrote does) or a subsystem's own schema file stops
  with "duplicate column name". Not before the first step: with the old `schema.ts` and that file gone from the config, the
  next migration drops every subsystem's table. The CLI warns about those files. It doesn't see two others, which stop
  drizzle-kit the same way: a file of your own that re-exports a subsystem's table (an earlier auth guide had you write
  `src/auth-schema.ts`), and a glob or a folder over `src/generated`, which now reads the entities twice as well.
- **The next migration under Nest creates the installed subsystems' tables.** **If you made them by hand,** that
  migration would stop on a table that exists. Settle it before you upgrade, with the packages you have: name those tables in
  `drizzle.config.ts`, run `drizzle-kit generate`, and record that one migration as applied. **Don't mark the upgrade's own
  migration applied:** it holds every other change as well, and none of them would happen. If you declared one as an entity
  (`table: domain_events`), the first step is refused: delete that entity's YAML and module folder, then run it, and read the
  next migration: it changes the table to the subsystem's columns, and a required one it adds fails on a table with rows.
- `schema.ts` also exports the types and enums those files declare (`CacheEntry`, `DomainEventRecord`,
  `integrationRunStatusEnum`, …). An entity with a type or an enum of such a name, over another table, must be renamed: the
  type is TS2308 in `schema.ts`, the enum stops drizzle-kit with "Cannot redefine property".

### A tRPC router over the commands, and `expose:` lists ways in (TRPC-1)

`generate: { trpc: true }`, under `target: { wiring: pattern-stack, http: hono }`, emits a tRPC router: a procedure per operation
REST has, with the same input, refusals, rows and grants. A frontend imports `AppRouter`, a type. Nest can't have it yet.
Spec: `docs/specs/TRPC-1.md`; the decision is ADR-051.

- **`expose:` takes `rest`, `trpc` and `mcp`,** and now decides them. An entity with no `expose:` has every way in the project
  generates. An entity hidden from a way in can't be read there through a neighbour: generating stops, naming both.
- An entity with `generate: { commands: false }` generates on Nest, where it failed, with no routes.

**In an app:**

- **Delete the whole `expose:` line,** unless you mean to hide the entity from a way in. It did nothing on the backend, and what
  it used to take (`repository`) and a way in the project doesn't generate are errors.
- **With `expose: [rest]`, the browser's generated `capabilities` for create, update and delete go from `false` to `true`:** they
  now say which routes there are. A screen that reads them starts to offer those buttons.
- **An entity with `generate: { commands: false }` is no longer in what other entities' reads carry,** as one with `api: false`
  isn't.
- `@pattern-stack/wiring` has to be the release that goes with this one.

### A broadcast socket joins a channel only when the app says it may (BCAST-1)

**Security.** The Socket.IO gateway that `broadcast new` generates let any socket join any channel and receive every
payload sent there, with no sign-in and no tenant check. A global guard does not run on a gateway, so installing auth
did not close it. An app that serves this gateway should regenerate.

- The gateway asks the app's `IUserContext` who is connecting, then a new port, `BroadcastAccess.mayJoin(requester,
  channel)`, whether they may join. A refusal reaches the client as Nest's `exception` event.
- The app does not start without both `AUTH_USER_CONTEXT` and `BROADCAST_ACCESS`. There is no default.

**Upgrading.** Generating stops until you do: run `broadcast new` again, then bind a class with `mayJoin` in `AppModule`:

```ts
{ provide: BROADCAST_ACCESS, useClass: TenantChannels }
```

- Clients should listen for `exception`: a refused `subscribe` is not acknowledged.
- The generated listener still sends every tenant's events on one shared channel per topic (`session`). In an app with
  tenants, refuse those names and publish on a channel that names the tenant.
- A full example: `consumer-skills/subsystems/broadcast.md`. Spec: `docs/specs/BCAST-1.md`.

### Versions of an entity: `version_of` (VERSION-1, half of #789)

```yaml
relationships:
  price_list: { type: version_of, target: price_list, foreign_key: price_list_id, inverse: versions }
```

An entity can be a version of another: one draft being edited, one in force, and old ones that stay as they were. Spec:
`docs/specs/VERSION-1.md`; the author's guide is `consumer-skills/entities/yaml-reference.md`.

#### Added

- **`version_of`**, a `part_of` that is also a version. It gives the entity `number`, `label`, `frozen_at`, `live_from` and
  `live_until`, the uniques and checks that hold their rules in Postgres, and gives the owner `live_version` beside its versions.
- **Frozen versions.** A write to a frozen version, or to anything under it, is a 409 (`version_frozen`). The rule is in
  `BaseRepository.changing`, which every write goes through; a hand-written repository method that issues its own INSERT,
  UPDATE or DELETE on such a table calls it too.
- **`insert_only: true`**: an entity whose rows are only ever added, such as a log. No update or delete is generated, the
  repository refuses both (409, `insert_only`), and `upsertByNaturalKey` returns a row that is there as it is. Its owner's
  default read leaves the rows out. Turned on for an entity that was generated before, it leaves the old update and delete
  use-case files on disk, listed nowhere: delete them.
- **The operations**, on the version's repository and service: `draftFrom`, `freeze`, `goLive`, `publish`, `withdraw`, `retire`
  and `lockDraft`. No routes or commands yet.

#### Changed

- Under Nest, an application error the runtime throws (`AppError`) is answered with its own status and body, as the Hono
  target answers it. It was a 500.
- A family child's `update` and every upsert but a sync's go through `changing`. Their SQL is the same outside a version. Under
  one, an upsert's key has to name the row's owner: any other unique could find a row of another version, and is refused.

### A family's kinds can come from its children (LADDER-1)

- `children_add_choices: true` on a base's `discriminator:` field: its kinds are its own `choices:`, then each child's.
  An app adds a kind by adding a file. The column is `text` with its choices typed, not a Postgres enum, because a kind
  and its table arrive in one migration. Nothing changes for a base that does not say it.

### Ladders (LADDER-1)

- `runtime/subsystems/ladders/`: ordered tiers a subject moves through (a hiring pipeline, a loyalty program), where each
  subject stands, and why it moved. `core.ts` is its Nest-free entry, and `createLadders` the engine: it writes and
  publishes a ladder's definition and places its subjects. It can't be installed yet; that, and naming a ladder in an
  entity's YAML, come next. The rules are ADR-050's, the build is `docs/specs/LADDER-1.md`.
- `rowFor` lives in `runtime/keyed-row.ts`, so runtime code can read its tables through it too.

### Security: an OAuth connect is finished by the browser that started it (AUTH-1)

For apps that mount the auth subsystem's OAuth routes (`AuthModule.forRoot({ enableController: true })`).

- **Before:** the callback saved the approved account for whoever had started the connect, whichever browser arrived. If one
  person started a connect and another approved it, the second person's tokens were saved into the first person's
  connection.
- **Now:** `connect` sets a cookie on its browser, and `callback` answers 403 (`oauth_connect_refused`) to any browser
  without it, before the provider is called.
- The same 403 goes to somebody else who is signed in to that browser when it comes back (a shared computer, a switched account).
  An org admin's or a superuser's account was saved into the starter's connection, and anybody else got a 500 after the code was
  exchanged. A session that doesn't come back with the provider's redirect can't be seen, and isn't refused.
- An account is saved in the tenant its connect was started in, for an app that made `connection` `tenant_scoped`. It went to
  the tenant that the callback's request named, or failed after the exchange when that named none.
- `connect` is for the user your sign-in names for that request, and asks it once. It refuses an admin who acts as that user, when the sign-in
  sets `actedBy`.
- `connect?redirect=` takes a path on this site. Any other value is a 400 (`redirect_not_a_path`); it used to be followed.
- A state made for one provider can't be finished at another's callback. An unknown, expired or used state answers 403,
  not 500.

**Upgrading**

- Vendored runtime: `codegen subsystem install auth --force`.
- With `oauthStateStore: 'drizzle'`, `auth_oauth_state` gains `browser_key_hash`. `drizzle-kit generate` writes the one
  statement; apply it before the new release starts. Connects under way are started again. The table
  is in `<generated>/schema.ts` once auth is installed (SCHEMA-1).
- It then gains `tenant_id`, in a step of its own: `ALTER TABLE "auth_oauth_state" ADD COLUMN "tenant_id" text;`, before the
  release that has it starts. It goes in with rows in the table; an app that takes both at once gets one migration. A connect under
  way during that deploy finishes as before, unless the app made `connection` `tenant_scoped`: then it fails, and is started again.
- A state store of your own keeps `browserKeyHash`, `tenantId` and `roles` with the record and says its `ttlMs`.
- Use `SameSite=Lax`, not `Strict`, for your app's own session cookie: a browser leaves a `Strict` one out of the provider's
  redirect, so the callback can't see who is signed in.
- Connect routes of your own call `startOAuthConnect` inside the requester, where the tenant is read, and save the account inside
  `access.runAs(storeAs, …)`, from what `finishOAuthConnect` returns.
- People must open `/auth/:provider/connect` in the browser that will approve, on the same host as `redirectUriBase`. An app that
  fetches the provider's link and opens it elsewhere, or passes a full URL as `redirect`, must change:
  `docs/specs/AUTH-1.md` says how.

### A read written by hand is scoped by the client (#844)

`db.query.<table>.findMany(…)` in app code was scoped at every hop, but at its root only if the author remembered
`rootScope`. Forget it and the read returned every tenant's rows. The client an app injects now does it. Spec:
`docs/specs/SCOPE-1.md`.

#### Added

- **`scopedClient(drizzle({ client, relations }), SCOPES)`**: every `db.query.<table>` read carries its table's scope
  (tenant, user, soft delete, a part's owner, both ends of a link) at the root. So do the transactions it hands out, at any depth, and
  `$primary` and `$replicas` of a replica set. The types stay Drizzle's. A generated repository's SQL still holds its
  scope once.
- **`unscopedClient(db, reason)`**: Drizzle's own client under it, for code that means to read outside the scope.
- **`inScope.<table>(table, owner)`** in the generated manifest: the table's scope as `SQL`, for what the client does not
  cover: `db.select()`, `db.$count()`, `db.execute()` and hand-written writes. Another table is refused when it is called.
- `project init` wraps the client under both wirings.

#### Changed

- **`entity new` and `junction new` fail while the app's database file builds an unwrapped client**
  (`<backend_src>/shared/database/database.module.ts`, or `<backend_src>/database.ts` under `wiring: pattern-stack`).
- On the scoped client, reading a table with no entry in `SCOPES` is refused (one the app added to `relations` itself),
  and so is `prepare()`, which would keep the tenant it was prepared under.
- A read refused for want of a requester names the table or repository it was for.

#### Removed

- `rootScope` (the manifest) and `scopedRoot` (the runtime). On the scoped client a `db.query` read needs neither;
  elsewhere use `inScope`.

#### Upgrading

Your database file is yours, so regenerating doesn't change it.

1. Vendored projects: `codegen project update`.
2. Wrap the client. These are the lines that change:

   ```ts
   // runtime: package
   import { scopedClient } from '@pattern-stack/codegen/runtime/base-classes/scoped-client';
   // runtime: vendored, from src/shared/database/database.module.ts ('./shared/base-classes/scoped-client' from src/database.ts)
   import { scopedClient } from '../base-classes/scoped-client';

   import { relations, SCOPES } from '../../generated/relations';
   // …
   return scopedClient(drizzle({ client: pool, relations }), SCOPES);
   ```

3. `codegen entity new --all`, then follow the compile errors: delete `rootScope.<table>(…)` from each `db.query` read, and
   write `inScope.<table>(table, 'TheReader')` in a builder. **Delete it only once the client is wrapped**: on an unwrapped
   client that line was the read's only tenant filter.

What changes for hand-written `db.query` reads that already run, with no compile error:

- They stop returning soft-deleted rows, and rows the requester may not see.
- A job on the null (system) tenant reads only null-tenant rows. One that means every tenant says `withAllTenants(fn)`.
- An event subscriber has no requester, so a read of a tenant-scoped table throws there, and a subscriber that throws is
  not retried. Start a job from the event, or wrap the read in `withRequester`.
- Boot code, seeds and scripts have no requester either: use `unscopedClient(db, 'why')`. Hops keep their scope there, so a
  `with` into a tenant-scoped table still needs a requester.

### An app never guesses its database

- `DATABASE_URL` is a required setting. With it unset, a new app connected to `postgresql://localhost:5432/app_dev`,
  whatever was there. Now the app and `drizzle-kit push` refuse, naming the setting and where to set it, and
  `codegen project settings --check` counts it as missing. `drizzle-kit generate` still needs no database.
- `project init` writes both database files and `drizzle.config.ts` to read it through the settings loader, so a Nest app
  on Node reads `.env` too. `runtime: vendored` projects get `settings.ts` under both wirings.
- `codegen dev up` pushes the schema to its own Postgres (#693). It used to push wherever the shell's `DATABASE_URL` pointed.
- **Upgrading:** set `DATABASE_URL` everywhere the app runs. Your database file is yours: replace
  `process.env.DATABASE_URL ?? '…'` with
  `loadSettings({ database: { url: { env: 'DATABASE_URL', secret: true, format: 'string' } } }).database.url`, from
  `@pattern-stack/codegen/runtime/settings` or `../settings`. A pattern-stack app refuses once `entity new` has rewritten
  `<generated>/settings.ts`, a `composeApp({ databaseUrl })` in a test included: set the variable there too.

### A family child's uniques are per tenant

A child of a tenant-scoped base printed its `unique: true` fields and `unique_indexes:` over all tenants, so two tenants
could not store the same value. They now start with the child's copy of its base's tenant column, as every other
tenant-scoped entity's do.

#### Upgrading

- **The next migration replaces each such constraint**: `<table>_<columns>_uniq` becomes
  `<table>_<tenant column>_<columns>_uniq`, and one with a `name:` keeps it. It can't fail on existing rows, because the new
  rule is weaker. drizzle-kit may ask "rename or create" for a new name and stops where nobody can answer; either answer
  ends at the same definition.
- **If you listed the tenant column yourself** (`fields: [tenant_id, link]` on the child), remove it. It is put in front for
  you, and generation now refuses it.
- **The name now holds the tenant column**, so a long one can pass Postgres's 63 bytes and stop generation. Declare that rule
  under `unique_indexes:` with a `name:`.
- **On SQLite the old index stays.** The `.sql` files say `CREATE … IF NOT EXISTS` and drop nothing, so until you drop it by
  hand two tenants still can't share a value. A unique with a `name:` isn't changed at all, for the same reason.
- A child's field with both `unique: true` and `index: true` gains its plain index. A hand-written `ON CONFLICT (<column>)` loses the
  unique it relied on. A foreign key to that column alone stops the migration, because Postgres won't drop a unique that a key needs:
  drop such a foreign key first.

### Indexes, checks and ranges in the entity YAML (DDL-1)

Spec: `docs/specs/DDL-1.md`; the author's view is `indexes:`, `checks:` and "Raw SQL" in
`consumer-skills/entities/yaml-reference.md`.

#### Added

- **`indexes:`** (#819): several columns, an order, `where:` for only the rows a query wants, `{ expression: "lower(email)" }`,
  an operator class, and `using: gin`. On a tenant-scoped entity a btree index starts with the tenant column unless the entry
  says `tenant: false`. Two entities that name an index alike are refused: a database has one list of index names.
- **`checks:`** (#786): `{ name, sql }`, one CHECK constraint each.
- **A unique over an expression**: `unique_indexes: [{ fields: [{ expression: "lower(number)" }], name: … }]`, per tenant like
  any other. A 409 on it names the column inside.
- **A global unique** (#820): `tenant: false` on a `unique_indexes:` entry of a tenant-scoped entity. A value another tenant
  holds is then refused, which tells the caller that it exists.
- **A refused CHECK is a 422** `check_violation` naming the rule, from Nest, Hono and commands alike. It was a 500.
- **`match:` on an optional reference**: an id that names no row is now a 422 `foreign_key_violation` with its field. It was
  a 500.

#### Changed

- **`min` / `max` on an integer or decimal are enforced** (#786). They were accepted and ignored. Each is now a CHECK
  (`<table>_<column>_range_check`) and a bound on the create and update DTOs, where a decimal must also read as a number.
- **A mistyped column in a `where:` is a generation error**: a word with an underscore that is no column of the table.
- A refused unique value's hint is "use a value no other row has"; it no longer suggests updating the row that has it.

#### Upgrading

- **A field that already had `min` / `max` gets a constraint in your next migration.** It fails while a row is outside the
  range, so fix those rows first, and migrate where the rows matter: a push that fails there isn't undone (see
  KEY-1's upgrade notes above). A synced row skips the DTO, so an out-of-range value from a provider now fails that record
  (the run goes on).

### A search filter is applied whenever it is given

`GET /<plural>/search` and the search command. **Two filters answered with rows nobody asked for:**

- `size=0`, or empty text for a text filter, was no filter at all: every row came back. Now only a filter that isn't sent
  is no filter.
- `is_closed=false` was read as true, so asking for the open rows returned the closed ones. `true`, `false`, `1` and `0`
  are taken, and a real boolean in a command.

A value that can't be read as its field's type is a 400 that names the filter: a whole number of the column's size, a decimal
(plain digits: `1200.50`, not `1e3` or `.5`), a boolean, a day (`2027-03-12`) or a moment (`2027-03-12T09:30:00Z`), empty ones
included. An app with a date filter compiles now; it did not.
The free-text `search` is as it was: an empty one is no search.

In an app: regenerate. A caller that sent `size=`, `price=` or `due_on=` for "any" leaves the filter out. `is_closed=` and
`is_closed=on` (what an HTML checkbox sends) are a 400: send `true` or `false`. On a kind of a base, an empty text filter now
counts as a filter, so it can't be combined with a sort on the base's fields.

### `generate: { writes: false }` takes the writes off the service (LAYER-3b)

An entity with its writes off had no route and no use case that writes it, but its service still did. Now it has no
`create`, `update`, `delete` or `upsertByNaturalKey` either: calling one doesn't compile. Its repository keeps every write.
Spec: `docs/specs/LAYER-3b.md`.

#### Changed

- A generated service declares its own `create`, `update` and `delete`. The library's service bases have no public write:
  the bodies are `createRow`, `updateRow` and `deleteRow`, `protected`, typed by the service's repository.
- `create` takes what a create request must have, and any other column of the row. It used to accept `{}`.
- The catalog gates the three on every service. An entity with writes off loses its `create` and `update` permissions
  when it has a natural key, and all three when it is a kind of a base.
- A base whose every kind has a child has no `create` or `upsertByNaturalKey` on its service. Both refused every kind.
- The service of an `insert_only` entity has no `update` or `delete`. Both answered 409; the repository's still do.
- The Metadata and Knowledge patterns list the methods their base classes really have.
- The `auth-integrations` starter's Nest module hands its store `ConnectionRepository`, as pattern-stack does. Its
  `connection` has its writes off, so `ConnectionService` can't save a refreshed token.

#### Removed

- `MetadataEntityService.upsertValues`. Call `upsertMany(rows, ['key'], tx)` on the repository, on Metadata entities only.
- A junction's service no longer inherits `create`, `update` and `delete`. It has `attach`, `detach` and `setPrimary`.

#### Upgrading

1. A vendored app runs `codegen update` before `entity new`. Without the new `base-service.ts`, a service with writes on
   doesn't compile, and one with writes off still inherits the old public `create`.
2. `service.create` asks for the create request's required fields, a boolean with a `default:` included. Pass the field, or
   parse the input with `Create<Entity>Schema`, which fills the default in. A `Partial<Entity>` no longer compiles.
3. Where your code writes an entity with `writes: false` through its service, put a method of your own on a subclass, over
   `this.createRow(…)`. It checks no permission for you.
4. Take a permission that is gone out of `access:`. `entity new` stops and names it.
5. A service base of your own calls and wraps `createRow`, `updateRow` and `deleteRow`. If its pattern lists `create`,
   `update` or `delete` in `serviceInheritedMethods`, take them out. An `upsertByNaturalKey` of its own takes another name,
   and on a version (`version_of`) so does a `publish`, a `freeze` or any other operation's.
6. On Nest, if you vendored the `auth-integrations` starter and its `connection.yaml` says `writes: false`: take its
   `connections-auth.module.ts` again, before you deploy. Yours hands the store `ConnectionService`, which can't write any
   more: it doesn't compile, and run anyway it loses the token a provider has just refreshed. The new one hands it
   `ConnectionRepository`, which needs the starter's current `connection-rows.ts`, token writer and three use cases.

### `@pattern-stack/jobs` 0.3.0: agents as steps of workflow jobs (J-3 Part 1)

A workflow job is an ordinary `defineJob` whose steps may run agents, decide, branch and loop. Every model and tool
call inside a step is remembered, so a run killed mid-step resumes with no model call repeated. Jobs stays
framework-free: it knows an agent only as a port, and the adapter to agentic-patterns is the next release (J-3 Part 2).
Spec: `docs/specs/J-3.md`.

#### Added

- **Remembered calls.** `ctx.remember(id, fn, { effect?, retry?, fingerprint? })` on every step, recorded in a new
  table, `job_run_calls`.
  - A recorded call returns its result on every later attempt, after checking a fingerprint of what was asked.
    A mismatch is `ReplayDivergedError`.
  - A side-effect call writes a `started` record first. One that started and never recorded a result is
    `CallOutcomeUnknownError`, so an operator decides.
  - Spend is added to the run once, by the settle that wins. A spent budget pauses the run at a call boundary.
  - The store port gains `startCall`, `settleCall`, `decideCall` and `callsOf`; `storeContract` covers them on both
    stores, two settles racing included.
- **`agentStep`** runs an `AgentRunnable` (the `name` and `run(input, seams)` port) as one step.
  - Each model call (`seams.model`) and tool call (`seams.tool`) is a remembered call, numbered by its place.
  - Only a model call's final response is recorded; live tokens go out on a side channel.
  - It takes `maxModelCalls` (`ModelCallLimitError`), `modelRetry`, a `model.<provider>` limiter per call, and a
    session (`SessionRef`, remembered).
- **Durable approvals.** A tool named in an agent step's `approvals` parks the step on the `approval` signal.
  - `signalRun` answers one call (`{ call, decision, note? }`); the last answer ends the wait.
  - A denial reaches the agent as `ToolDeniedError`. No answer by the timeout denies it, failing closed.
- **`decide`** picks one of its declared keys through a `DeciderRunnable`, as one remembered sub-step. The decision
  is recorded with its odds and the facts it saw, and confidence routes it to the choice, `below` or `default`.
- **`branch`** runs one of a fixed set of routes, whose steps are real rows (`<branch>.<route>.<step>`); the other
  routes' steps are `skipped`. `on: { decided: '<step>' }` reads a decide step, whose keys the routes must cover.
- **`loop`** with `mode: 'in-run'`: each iteration is one remembered call holding its state (checked by `state`), and
  a restart goes on from the first unfinished iteration. `chain` is designed and refused by name until it is built.
- **Profiles.** `JOB_PROFILES` (`chat-turn`, `task`, `routine`) and `defineJob({ profile })`: a job's limits and
  collision, and its agent steps' retry, approval timeout and model-call cap. Never in the version hash.
- **A `reject` collision mode** (`RunCollisionError`), `chat-turn`'s default.
- **A spend ceiling**: `createRegistry(jobs, { maxUsdPerRun })` caps every start's `maxUsd`.
- **Run pages**: `StepState.calls` counts a step's calls by kind and state; the operator's `loadStepCalls` lists them
  with their spend. New events: `call.recorded` and `call.replayed`.
- **The chain columns** on `job_runs` (`previous_run_id`, `chain_root_id`, `chain_iteration`), added now so the schema
  changes once.
- **The kill-mid-run proof** is in `executorContract`, so it runs on memory and on Postgres: an agent step killed
  after its third model call resumes on a fresh executor with five model calls in all, none repeated.

#### Codegen

- `jobs.providers` in `codegen.config.yaml` (`[anthropic, openai]`): each provider is a `model.<provider>` limiter
  rated by its setting `JOBS_MODEL_<PROVIDER>_CALLS_PER_MINUTE`, and listing any adds `JOBS_MAX_USD_PER_RUN`. Both
  print into `.env.example`, `project settings --check` and `<generated>/settings.ts`, and both hosts read them: the
  pattern-stack `jobs` system and Nest's `JobsEngineModule.forRoot`.
- A new setting format, `number`.
- The job YAML's `collision` takes `reject`.

#### Upgrading

- Migrate: one new table (`job_run_calls`), three columns on `job_runs`, and three on `job_run_events`. An app's
  schema barrel re-exports the package's tables, so its next migration has them.
- The codegen peer ranges are `@pattern-stack/jobs ^0.4.0` and `@pattern-stack/wiring ^0.2.0`.

### Fixed

#### Deleting what a family child hangs under deletes the whole child

- A family child (`inherits:`) is two rows. Deleting an owner it is `part_of`, or a row it `belongs_to` with
  `on_delete: cascade`, removed the child's row and left its base row: still listed, and an orphan that made
  `findAllKinds()`, `listKind()` and the child's own list route throw `OrphanBaseError`. A generated repository's delete now
  takes the base row too, any number of levels down, in one transaction (`docs/specs/FAM-1.md`).
- The relations manifest gains `CASCADES`, always emitted: where a hard delete finds the family children it cascades to.
- Rendering one entity alone also re-renders the target of each of its cascading keys, not only its owner.

##### Upgrading

- Vendored runtime (`runtime: vendored`): run `codegen project update` first. Then run `entity new --all`. There is no
  migration.
- Orphans from earlier deletes stay. `findOrphans()` on the base lists them, and the base's `delete(id)` removes each.
- **A delete that used to succeed can answer 409 `still_referenced`.** A base row that was left behind now has to go, and a key
  that points at it is `restrict` by default. Two keys to look for:
  - a `belongs_to` onto the base, from a row that stays;
  - a part of the base that also points at another row of the family. Say `item_link` is `part_of` the base `album_item` and
    has `related: belongs_to album_item`: with two photos on one roll and a link between them, deleting the roll can be
    refused although the link is leaving too, depending on which photo's row Postgres takes first.

  Give that key `on_delete: set_null` (with `nullable: true`) or `cascade`. `cascade` costs more: deleting the other photo
  alone then deletes the link as well.
- **A delete that would take another tenant's family child answers 409 `rows_out_of_reach`** (`CrossTenantDeleteError`), where
  it used to succeed. Only a `belongs_to` with `on_delete: cascade` onto a row with no tenant gets there. Those rows go first, each within its own
  tenant. For an entity that is not `tenant_scoped` the delete can also run inside `withAllTenants()`, which takes every
  tenant's rows with it. If neither should happen, make the key `restrict`.
- **A script that deletes with no requester** now throws "No requester context active" when the row it deletes has no scope of
  its own and a tenant-scoped family child hangs under it. Run it inside `withRequester(...)`.
- A cascading `belongs_to` from a family child is worth `index: true` on its key: the delete looks rows up by it.

#### Deleting a row that is still referenced is a 409 on Postgres 18 and later too

- Postgres 18 sends SQLSTATE 23001 (`restrict_violation`), where it sent 23503, when a `restrict` foreign key refuses a
  delete. `restrict` is what a `belongs_to` gets unless its YAML says otherwise, so on Postgres 18 and 19 that delete was a
  500. It is the 409 `still_referenced` again, with the same body on every version.
- **That body's `fields` is now empty, on every version.** It was the whole referenced key, usually `id`: Postgres lists the
  whole key and never says which part moved. The message still names the table that refers to the row, and `constraint` the
  key. A client that read `fields` there should read `code`.
- Nothing to regenerate. With `runtime: vendored`, run `codegen update`.

#### A row that belongs to a user is read as that user, or refused (#617, #712)

- **No requester no longer means no filter.** A `user_tracking` entity with no tenant returned every user's rows to a
  caller with no requester: from a list, a count, a finder and an include. Now any table with a tenant or a user axis
  throws without one, naming the repository or the include. The `scopeEnforcement` knob is gone.
- **`user_tracking` adds the column it filters.** It declared `created_by` / `updated_by`, emitted neither, and filtered
  `user_id`, so an entity with only the behavior threw on its first read. It now adds `user_id` (uuid, NOT NULL,
  indexed) unless the entity declares it, as a field or as a `belongs_to`'s key.
- **A write can't name somebody else.** A create belongs to the acting user. A write that names a user outside the
  requester's scope is `CrossUserWriteError`. A part, like a link, can only be put under an owner the caller can read; the
  answer is the 422 an id that names no row gets.
- **A sync never moves a row to another user.** The record names its owner (`userId`), or its run does. A later sync updates
  the row and leaves its owner, and a request that would update another user's row is refused. So is `upsertByNaturalKey`, for a
  part of another user's owner too.
- **The sign-in starter no longer serves its connections.** `auth-integrations` gave every signed-in caller every user's
  connection, encrypted tokens included. `connection` now belongs to its user and has no route, command or OpenAPI schema.
  `disconnect(id)` and `markRequiresReauth(id)` took anybody's id; another user's is now answered as one that names no row.
- An `api: false` entity registers no OpenAPI schema. It had no route, but its schema listed every column.

##### Upgrading

- **Give work outside a request a requester:** seeds, scripts, timers, webhooks, event handlers, public routes. Use
  `withRequester({ userId }, fn)` for a user, `withRequester(systemActor(null), fn)` for the app's own work
  (`systemActor(tenantId)` for one tenant's), and add `tenantId` to a user's when the table has a tenant. Jobs already have one.
- **Name the owner in a job or a sync** that creates a user-tracked row. A run for `'system'` whose record names nobody
  fails that item. An external record has one owner per provider (and tenant): the first to sync it.
- **Migrate** an entity that has `user_tracking` and never declared `user_id`: a NOT NULL column and its index. On a table
  with rows, declare `user_id: { type: uuid, nullable: true }` first, backfill, then delete the declaration. An entity
  that declared it gains at most the index.
- `userId` leaves the create and update bodies. A declared `created_by` / `updated_by` enters them.
- `user_tracking` with `eav_value_table: true` is refused. So is a declared `user_id` that is neither `uuid` nor `string`.
- Delete a hand-written `scopeEnforcement`, and `enforcement` from a hand-written scope. `getTenantId(owner)` takes the owner
  alone.
- **If you vendored `auth-integrations`,** its files are your own copy: make the starter README's edits by hand. The
  table doesn't change. `/connections` goes; serve `ConnectionsService.listByUser` from a route of your own.

#### A family's base row is hidden with its child

- A family child (`inherits:`) can be `part_of` an owner of its own. With that owner soft-deleted, or another user's, the
  child left every read and its base row did not. `findAllKinds()`, `listKind()` and the child's own list route threw
  `OrphanBaseError` for the whole tenant, and the base row was still read, by anybody. It now leaves every read with the
  child, and comes back with it.
- Rendering one entity alone also re-renders what reads its scope: a part of its part, a base's children, the base of a part
  that is a family child, and whatever refers to those. They kept the old scope until they were rendered themselves. After
  taking a `part_of` or an `inherits:` away, render everything: the old edge is no longer there to follow.
- A live feed (Electric) of such a base leaves the same rows out.
- One kind that fails validation now stops its whole family, also with `--continue-on-error`.

##### Upgrading

- Vendored runtime (`runtime: vendored`): run `codegen project update` first. Then run `entity new --all`. There is no
  migration.
- **A base with a child behind such an owner:** its reads and `count` leave hidden rows out, and a `belongs_to` onto it can be
  `null` in the generated types and schemas.
- **Behind a `user_tracking` owner, the whole family needs a user.** With clips behind a user's reel, a caller with a tenant and
  no user gets `MissingUserIdError` from:
  - the base's reads, updates, deletes and upserts;
  - every kind's, the photos too: its list, update, delete and upsert, and its read with the base, which is `GET /photos/:id`;
  - every part of the base: its reads and its writes.

  Only a kind's `findById` without its base doesn't need one. Jobs and `systemActor` are superusers, so they are not
  affected. `createApp` (Hono) names every such entity when it is started without a requester.
- **An orphan** (a base row whose child is gone) is visible to its whole tenant, whoever's it was. `findOrphans()` lists the
  ones earlier deletes left.
- **Refused at generation:** an owner chain that comes back through a family, such as a child's owner that is a part of that
  child's base, or a base that is a part of its own child. Make one of the edges a `belongs_to`.

#### An event's payload is read from the row (#830)

- A `created_by` / `updated_by` payload key was read from the request body, which a delete doesn't have (it did not compile)
  and an update has only in part. A key that names a column of the table is now read from the row, one a behavior or the
  tenancy adds (`created_at`, `tenant_id`) included; those published `null`.
- **Upgrading:** a payload key over a nullable column needs `nullable: true` in its `events/*.yaml`, or the use case doesn't
  compile. The tenant's column and `external_id` are nullable. An entity's inline `events:` block can't say nullable, so an
  event that needs such a key must live in `events/*.yaml`.

#### A link is in scope exactly when both its ends are (#704, #862, the junction half of #702)

- A `pattern: Junction` row has no tenant column, and every reader took that to mean "unscoped". With one end global and
  the other tenant-scoped, a caller read and wrote every tenant's links. Now a link follows both the rows it joins:
  - another tenant's or another user's row, or a soft-deleted one, takes its links out of the global row's `with`, the
    pairing finders, `list`, `count`, `listAssoc`, and a hand-written `db.query`;
  - restore the row and its links come back. Nothing is written to a link.
- `listAssoc` no longer returns `{ entity: undefined, link }`, and its `limit` counts links the caller can read.
- `attach` and `updateLink` to a row the caller can't read are refused with the answer an id that names no row gets, a
  422 `foreign_key_violation` (`constraint: null`). It used to write the link, or answer 409 when the other tenant
  already had it.
- A junction's sync resolves both ends in the caller's tenant, so two tenants that share an external id each link their
  own row. It asks for nothing else: a job with a tenant and no user links a row whoever owns it.
- `participants` and `findByRole` skip links the caller can't read.
- Not covered: an Electric shape of a junction table (#733) and a semantic query still see every link.
- How: a link's scope is derived from its two entities (`ends`) and printed once in the manifest. No table changes, no new
  YAML key, and a link between two unscoped entities runs the same SQL as before.
- Spec: `docs/specs/LINK-1.md`. Dated notes in ADR-041.1, ADR-042, REL-1, REL-2, READ-1, TEN-1 and CAP-3.

##### Upgrading

- Vendored runtime (`runtime: vendored`): run `codegen project update` first.
- Run `entity new --all` and `junction new --all`. Between the two, each junction repository is a compile error
  ("Property 'ends' is missing").
- If you deleted a junction's YAML and kept its folder, delete the folder: its repository no longer compiles.
- Reading or writing a link needs what reading its entities needs: a requester when one is tenant-scoped, with a `userId`
  in it when one is `user_tracking` (or the `'superuser'` scope). A sync needs only the tenant.
- A write of a link with a tenant-scoped end is refused inside `withAllTenants()`; use `withTenantScope(tenantId, fn)`.
- Your own code that creates links side by side in one transaction (`Promise.all` over `create(input, tx)`) must create
  them one after another, or a refused link leaves the others written.
- `link.<end>` in an include loses its `| null`.
- A link stored across two tenants is in nobody's scope. It stays in the table until deleted in SQL.
- Hand-written code:
  - a `JunctionIntegrationRepository` needs `ends: SCOPES.<table>.ends` in its `behaviors`;
  - a `communicationConfig` replaces a many-role's `via.table` with `via.scope: SCOPES.<table>`.

### A synced row is matched by its own identity, in its own tenant (IDENT-1: #702, #931, #829)

Regenerate entities (`entity new --all`) and make a migration. Spec: `docs/specs/IDENT-1.md`.

#### Breaking

- **Two empty values never collide, except that rows with no tenant count as one tenant**; write
  `nulls_not_distinct: true` on a `unique_indexes:` entry to make every empty value equal, or `false` to make none
  equal. Until now, on a `tenant_scoped` entity, every empty value was equal (#784).
  - **A rule over several columns stops refusing rows where one of them is empty.** With an optional `parent_id`,
    `unique_indexes: [{ fields: [parent_id, name] }]` refused two rows of one name with no parent, and now allows them.
    Write `nulls_not_distinct: true` to keep the old rule. **To find them, read the new migration before you apply it:**
    each is a `DROP CONSTRAINT "x"` with a `CREATE UNIQUE INDEX "x"` over the tenant column and two or more others.
    Leave out the `uq_…_provider_external_id` ones; those are the identity.
  - An optional field with `unique: true` is unique when present: any number of rows in a tenant may have no value.
- `IntegrationFkResolver.refTable` is `ref`, the relations manifest's entry for the parent: `ref: SCOPES.accounts` in
  place of `refTable: accounts`. This reaches an `integrationConfig` written by hand.
- `IntegratedEntityRepository.conflictTarget(declared)` is `conflictTarget(cfg, values)`, and returns
  `{ target, targetWhere? }`.
- `integrationUpsertOne` refuses a write with no external id or no provider, before any statement.

#### Fixed

- **A parent named by its external id could be another tenant's row (#702).** The lookup had no tenant, so a synced
  record could be saved pointing at a row of another tenant with the same external id, also through a family base. It
  now reads the caller's tenant only, and a parent only another tenant has is unresolved, like one nobody has.
- **A tenant could hold only one row with no external id (#829, #931).** The second one made by hand was a 409, and the
  second one removed at the provider (a tombstone clears its identity) failed the sync. A later record with no external
  id overwrote the detached row.
- A partial `unique_indexes:` entry (`where:`) on a tenant-scoped entity now also covers the rows with no tenant.

#### Added

- `natural_key: true` over an optional column, when the entry also says `nulls_not_distinct: true`: having no value is
  then a value of the key, and two upserts that leave it empty are one row (R11).

#### Upgrading

- **Migrate and deploy together, or pause the integration syncs that run with no tenant.** In between they fail in
  either order: `42P10` for the new code on the old database, `23505` for the old code on the new one. A run saves its
  cursor even when its records fail, so those changes are skipped, not tried again. This reaches every job run under
  `SYSTEM_TENANT`, so all of a single-tenant app's syncs of tenant-scoped entities. Syncs with a tenant are not affected.
- **The migration** drops each changed constraint and creates an index of the same name, plus a second index for the
  rows with no tenant where the tenant column can be empty. It can't fail on data, with one exception: a `where:` entry
  on a tenant-scoped entity now covers the rows with no tenant, so remove duplicates among those first.
- **SQLite:** an existing database keeps the old indexes, because the DDL is `CREATE … IF NOT EXISTS`. Drop its
  `ifnull(…)` unique indexes once and apply the files again, one statement at a time: Bun reports no error when one of
  several statements fails (`docs/CONSUMER-SETUP.md`).
- **Rows already pointing at another tenant's parent are not repaired.** Find them by joining child to parent where the
  two tenant columns differ, and fix them in SQL.
- A sync whose parents are tenant-scoped needs a requester with a tenant (`null` counts: no tenant), even when the entity
  it writes is not tenant-scoped, and can't run inside `withAllTenants()`.
- A self-reference to a row another user owns now resolves; on a `user_tracking` entity it was unresolved. An identity
  belongs to the tenant, not to a user, and to the whole table when the entity is not tenant-scoped.
- An entry that gets a second index and writes its own `name:` may use at most 53 characters (the index is
  `<name>_no_tenant`): a `where:` entry, or one that lists an optional column, where the tenant column can be empty.
- `natural_key: true` with `nulls_not_distinct: false`, where the tenant column can be empty, is refused: its upsert
  inserted a new row on every run with no tenant. Drop the second key.
- A hand-written `integrationConfig` adds `noTenantIndex: true` when its table has the second index,
  `(provider, external_id) WHERE <tenant> IS NULL`, as a generated one does when its tenant column can be empty. A
  hand-written table that keeps its NULLS NOT DISTINCT constraint leaves the flag out: with it, every upsert with no
  tenant is a `42P10`.

## [0.37.1] — 2026-11-29

Two fixes to 0.37.0's data model.
- Parts now follow a soft-deleted owner: the stated follow-up of `part_of`.
- An Integrated entity can sit under a parent that is not integrated, such as the app's own `pattern: Base` record.
  Every write of such an entity used to throw.

Regenerate entities (`entity new --all`) to pick up both. One change reaches hand-written code: an
`IntegrationUpsertConfig` written by hand needs `localFks` and a `lookup` on each resolver.

### Fixed

#### Parts follow their owner's lifecycle on every read (#999)

- A part is in scope exactly when its owner is. Soft-delete an owner, or hide it by user tracking, and its parts leave
  every read:
  - by id, list, count, the `queries:` finders and search;
  - every include and every manifest hop into the part, from any entity.
- Restore the owner and the parts come back. Nothing is written to a part, and a hard delete still cascades.
- How: the part's scope gains one `EXISTS` on the owner row, under the owner's own scope (`ownerScope`).
  - It is nested, so a part of a part follows its owner two levels down.
  - It skips the owner's tenant check, because the composite key already pins the tenant.
  - It is printed once, in the manifest's `<TABLE>_SCOPE`, and the repository reads it from there.
- An upsert of such a part still finds it, as a family child's does. An `update` or `delete` by id doesn't (LAYER-3).
- Types:
  - A part's edge to its owner is never null.
  - A reference from another entity to a part with an owner scope is now optional, since the part can leave with its
    owner.
- Nothing new is emitted unless the owner can drop a row.
- Refusing to create a part under a soft-deleted owner is a recorded follow-up.
- Spec: `docs/specs/PART-2.md`. ADR-021 has a dated revision note.

#### An Integrated entity under a parent that is not integrated (#1000)

- An Integrated entity's write named every `belongs_to` parent by its external id, resolved on the parent table's
  `(provider, external_id)`. A parent without `external_id_tracking` has neither column, so every write threw.
- The parent now decides how a write names it, through one table (`PARENT_KEYS`,
  `src/derived/integration/parent-keys.ts`). The repository config, the default sink and the runtime all read it.

  | The parent | The write carries | The repository |
  |---|---|---|
  | the entity itself (a self-FK) | `<relation>ExternalId` | resolves it on its own table |
  | tracks external ids (e.g. `pattern: Integrated`) | `<relation>ExternalId` | resolves it on the parent's `(provider, external_id)` |
  | a family child whose base tracks them | `<relation>ExternalId` | resolves it on the base's, joined to the child's table, so another kind's row is unresolved, not a foreign-key error |
  | none of these (e.g. `pattern: Base`) | the FK column itself, e.g. `homeId` | writes it as given |

- A local key is the record's own statement about the parent:
  - an id is written;
  - `null` (or `''`) clears the column;
  - an absent key leaves the column as it is.
- A NOT NULL local key that is missing, null or empty is refused, naming the column.
- The default sink fills a local key from the canonical (`homeId: record.homeId`), with no seam.
- Postgres checks that a local id exists, not its tenant. That is the same exposure as `create()` and the cross-table
  resolvers, and both are recorded follow-ups.
- Output that changes:
  - Every Integrated repository's `integrationConfig` gains `localFks`.
  - Every resolver states its `lookup` (`self`, `parent` or `base`). A self-FK no longer emits `refTable: 'self'`.
  - **The baseline `contact` and `deal` were this bug.** Their parents, `account` and `user`, are not integrated, so
    their resolvers on `account` / `user` are now local keys (`accountId`, `userId`, `ownerId`, `closedById`). The
    write types carry those columns instead of `<relation>ExternalId`.
  - A sink with a local-key parent copies the key from the record.
- A hand-written `IntegrationUpsertConfig` needs `localFks: []` and a `lookup` on each resolver. A `parent` or `base`
  lookup needs `refTable`, and a `base` lookup needs `via`.
- Spec: `docs/specs/integration-local-parent-keys.md`. The consumer skill's "How a write names each parent" covers
  the author's side.

## [0.37.0] — 2026-11-28

Parts and shapes. An entity can now own parts (`part_of`): rows with no life outside their owner, read with it and
deleted with it. And an entity can declare how it looks when read (`shapes:`): its `reference` when another entity
points at it, its `summary` as a list row, and a derived `detailed` read. One visible change for every app: an HTTP
read now carries a nested `{ id }` reference for each `belongs_to`, and search rows carry their references too. Also a
gate that holds the Hono app to the Nest app's answers, and the fixes it found, and a consumer skill for modelling an
app. Not in this release: password sign-in, agents as durable jobs, auth on HTTP, and running on Bun.

### Changed

- **Every HTTP read nests its references.** An entity with a `belongs_to` now returns a nested `{ id }` reference in
  its HTTP read (find-by-id and list), even before it declares a shape. The key column stays. Search rows carry their
  references too, as list rows do: `GET /<plural>/search` returns the HTTP summary (#997).

### Added

#### Parts: `part_of`, the owns edge (#996)

```yaml
# order_line.yaml
relationships:
  order: { type: part_of, target: order, foreign_key: order_id, inverse: lines }
```

- A part belongs to one entity and has no life outside it. It is its own rows, with a foreign key to its owner that is
  NOT NULL and `ON DELETE CASCADE`. The YAML writes neither: `nullable:`, `on_delete:` and `through:` are refused on a
  `part_of`.
- The owner gets the edge (`with: { lines: true }` and a typed include) without naming the part in its own YAML.
- A hard delete of the owner deletes its parts. A soft delete does not yet: soft-deleting an owner leaves its parts in
  place, and following it is a stated follow-up.
- The checks across files: one owner; the owner exists and is not the part; no cycle; the owner's context and tenancy;
  no `has_many` repeating the inverse; no key collision; a NOT NULL tenant column on both sides.
- A tenant-scoped part's key is composite, `(owner_id, tenant_id) → owner(id, tenant_id)`, so Postgres itself refuses a
  part under another tenant's owner.
- One table of relationship types (`src/schema/relationship-kinds.ts`) says what each `type:` is; the generator and
  Studio read it instead of testing for `belongs_to`.
- Studio draws `part_of` with its own line style, tier and form row.
- Parts read back as a list for now; reading a part with a unique key as a single row is a follow-up. The part's
  context is checked against its owner's, not yet derived from it.

#### Shapes: how an entity looks when read (#997)

```yaml
shapes:
  reference: [name]                       # the id plus these columns; `{ id }` when none are declared
  summary:   [name, industry, owner_id]   # a list row, plus every to-one reference; every column when none are declared
```

- `detailed` is derived, not declared: every column, the parts in full, and each referred entity as its `reference`,
  one hop. A shape names columns only, `id` is implied, and a family child declares none yet.
- Generated: `<entity>.reference.ts` (a leaf that imports nothing, so referrers make no import cycle) and
  `<entity>.shapes.ts` (`<Entity>Shapes`: `reference`, `summary`, `detailed`, `asPart`, and `http` variants that drop
  hops to `api: false` entities; the result types; the HTTP Zod schemas). A read is one statement:
  `repo.findById(id, OpportunityShapes.detailed)`.
- The use cases hold the defaults: find-by-id reads `detailed`, list reads `summary`, and the repository stays plain.
  Under both wirings, the controller and the commands use the `http` shapes, and an allowlisted `?include=` widens
  them. A find-by-id include that names only parts is refused, since the default already reads them in full.
- OpenAPI documents find-by-id with the detailed schema, and list with a page of the summary.
- A declared `summary` always carries `createdAt` on an entity with timestamps, since the list cursor is
  `(created_at, id)`. Family children keep their flat reads.

#### The Hono parity gate (#995)

- `test-integration` generates one YAML as the Nest app and as the pattern-stack + Hono app, serves each on its own
  database, sends both the same 47 requests (every route's success and each refusal), and compares every status,
  content type and masked body, and the whole `/docs-json`. The differences allowed are a named list, each with its
  reason; a self-test changes the Hono app and must be caught. `just test-parity-hono <url>` runs it alone.
  `docs/specs/H-1.md`.

#### A modelling skill for consumers (#981)

- `consumer-skills/modelling/SKILL.md` walks a person from an idea to entities, parts and edges before any YAML is
  written: the kinds of entity, the entity-or-part tests, the two edges (owns, `part_of`; refers to, `belongs_to`) and
  who owns a link, contexts, each entity's `reference` shape, and the wrong turns to catch.

### Fixed

Found by the parity gate (#995):

- **A `queries:` search is reachable under Nest.** A module registered the entity controller before the search
  controller, so `GET /<plural>/:id` answered `GET /<plural>/search` with a 400 (uuid expected). The controllers are
  now ordered so no route is answered by an earlier controller's.
- **The Hono app's answers:** JSON answers say `application/json; charset=utf-8`, as Nest's do; the 413 body is Nest's
  (`{ message, statusCode }`); `/docs-json` carries `DocumentBuilder`'s envelope, each parameter's example in its
  schema, and no summary on search, as Nest's document does.
- **`entity new` under pattern-stack refreshes `<generated>/app-config.ts` on every run** (it did only with jobs
  installed), so an `openapi:` change reaches the Hono app.

## [0.36.0] — 2026-11-28

Generated apps can run without NestJS. Under `target.wiring: pattern-stack` an app is composed with
`@pattern-stack/wiring`, and entities, junctions, EAV, events, integrations, settings, auth, jobs, workspaces and
commands all work there, with Hono routes and an OpenAPI document under `target.http: hono`. Nest output is unchanged.
One breaking change for every app that uses jobs: they now run on `@pattern-stack/jobs` (0.2.0); follow
[docs/MIGRATION-jobs-engine.md](docs/MIGRATION-jobs-engine.md). Also fixed: a junction's `detach` and `setPrimary`
(regenerate junctions with `junction new --all`), and an EAV entity without a readable `user_id`.

### Breaking

#### Jobs run on `@pattern-stack/jobs` (#969)

The old jobs subsystem is deleted. Generated apps run jobs on `@pattern-stack/jobs`, a new workspace package
(`packages/jobs`): a job is a `defineJob` value (or a `jobFactory` when its
steps need the app's services), runs are stored in the app's Postgres in the package's own tables, and an in-process
executor advances them under a per-run lease. [docs/MIGRATION-jobs-engine.md](docs/MIGRATION-jobs-engine.md) is the
upgrade; `docs/specs/JOBS-3.md` is the design and the full renamed-names table.

- **Jobs:** `@JobHandler` classes → `defineJob` / `jobFactory` exports under `<backend_src>/jobs/`, listed in the
  generated `<generated>/jobs.ts`. `JobsDomainModule` + `JobWorkerModule` → `JobsEngineModule.forRoot`.
  `IJobOrchestrator.start` → `JobStarter.start(key, input, { tenantId, dedupeKey, collision }, tx?)`. Collisions on
  a dedupe key: `join` (default), `queue`, `replace`; `dedupeWindowMs`. Priority is a pool.
- **Tables:** `job` / `job_run` / `job_step` and their enums → `job_runs`, `job_run_steps`, `job_run_items`,
  `job_run_chunks`, `job_run_events`, `job_run_values`, `job_item_results` (`timestamptz(3)`, text tenant).
- **Bridge:** the outbox drain starts each trigger's run in the event's own transaction; the wrapper job,
  the reserved `events_*` pools, `BridgeReservedPoolsNotPolledError` and `bridge_delivery.wrapper_run_id` are gone.
  Triggers are `jobTriggers('<key>', [...])`; `BridgeTriggerEntry.jobType` → `jobKey`; `publishAndStart` drops
  `parentRunId` and takes `dedupeKey`.
- **Config:** `jobs.backend`, `extensions`, `worker_pools`, `all_pools`, `multi_tenant` and a pool's `queue` /
  `reserved`, YAML jobs' `scope` / `concurrency` / `timeoutMs` / `replayFrom` / `dedupe.key`, and
  `entity.scopeable` are errors naming themselves. New: `jobs.poll_interval_ms`, `open_sweep_every`,
  `version_grace_ms`; a pool is `{ concurrency }`; YAML `collision`, `dedupe: { windowMs }`.
- **YAML jobs** emit `define<Type>Job(arms)` and an emit-once factory; an existing emit-once `<type>.job.ts` is not
  rewritten.
- **Worker:** `src/worker.ts` boots `AppModule` and starts `JOBS_EXECUTOR`; an old one gets the edit printed.
- **Observability:** `getPoolDepths`, `getRecentFailedJobs`, `listJobRuns` and the timeline's job runs are removed
  (`JobsService` is the operator view).
- **Packages:** `@pattern-stack/jobs` is an optional peer of `@pattern-stack/codegen`; `bullmq` no longer is.
  The scope-entity-type generator is gone.

#### `@pattern-stack/jobs` 0.2.0 (#984)

- **`@pattern-stack/jobs` 0.2.0** (breaking, pre-1.0): the new `./host` entry holds the framework-free host parts.
  `./nest` no longer exports `AskedBudget`, `activeSpanSink`, `assertLimitersConfigured` or `limitersUnconfigured`:
  import them from `./host`. `nestLogSink` is gone. The Nest module is reworked on those parts. The root's optional
  peer is `^0.2.0`.

#### Other

- **Integration backends:** the cursor store and the run recorder are plain classes. A Nest module that provided
  `PostgresCursorStore` or `DrizzleIntegrationRunRecorder` by class must now build it
  (`new PostgresCursorStore(db, multiTenant)`); `IntegrationModule.forRoot` already does.

### Added

#### `@pattern-stack/wiring` 0.1.0 (#966)

- A new package with no dependencies: typed module and system manifests, composed into one app in dependency order,
  with a named error for a cycle, a duplicate or a missing need. Optional `start` / `stop` hooks run after every part
  is created, in composition order.

#### Generated apps without NestJS: `target.wiring: pattern-stack` (#963, #964, #967, #968, #970)

- `target.wiring` (`nest` or `pattern-stack`) and `target.http` (`nest`, `none` or `hono`) are new, optional config
  keys; an existing config is unchanged. An unsupported combination, and pattern-stack on SQLite, is refused by name.
- Under pattern-stack, the repository, service and use cases have no decorators, and each context gets one
  composition built on `@pattern-stack/wiring`: a CRUD app runs with no `@nestjs` package installed.
- Each entity's repository has a port type, so a test can pass in a fake. Each context's module exports a
  `<Context>Repositories` bundle for hand-written services. `<generated>/openapi.ts` registers every entity's DTO
  schemas.
- `junction new` works under pattern-stack. A junction shared by parents in two different modules is refused, naming
  the cycle.
- The runtime has a logger port (a Nest app still logs through Nest's `Logger`), plain errors (`NotFoundError`,
  `BadRequestError`) whose bodies match Nest's, and Nest-free entries for the events, auth and integration subsystems.
  The public API is unchanged.
- Generation derives the class graph once, and refuses a constructor cycle between generated classes. Nest output is
  unchanged, byte for byte.

#### `project init --wiring pattern-stack` (#975)

- `codegen project init --wiring pattern-stack` starts a project with no NestJS. It writes
  `target: { wiring: pattern-stack, http: none }` and the app's own files:
  - `src/database.ts`: the `database` system;
  - `src/compose.ts`: `composeApp()`, its systems plus the generated `MODULES`;
  - `src/main.ts`: start, run, stop, with SIGINT / SIGTERM stopping the app first;
  - an empty composition, so the project compiles before the first entity.
- It writes no Nest scaffold, vendors no file that imports `@nestjs/*`, and leaves the decorator flags out of
  `tsconfig.json`.
- With no `--wiring`, init follows the existing config's `target.wiring`, so re-running it on such a project writes
  no Nest files.
- `codegen update` re-syncs the same Nest-free closure under that wiring.
- docs/CONSUMER-SETUP.md › A project without NestJS.

#### EAV under `wiring: pattern-stack` (#976)

- `eav: true` and `eav_value_table: true` are no longer refused under pattern-stack wiring.
- An EAV entity's repository, service and create / update use cases take `FieldValueService`, built by its own
  module or another one, which the entity's module then depends on. Create and update write the row and its custom
  fields in one transaction.
- The composition builds a module's classes in dependency order, keeping every other line where it was.
- docs/specs/PW-EAV.md.

#### Events under `wiring: pattern-stack` (#978)

- `emits:` is no longer refused under pattern-stack wiring. `codegen subsystem install events` (drizzle or memory)
  vendors the Nest-free closure: no `events.module.ts` and no Nest barrel.
- The next `entity new` writes:
  - the typed bus without decorators;
  - `<generated>/events-system.ts`, an `events` system whose `start` runs the drain loop and the scheduler after
    every system and module was created, and whose `stop` stops them;
  - `SYSTEMS` in `<generated>/composition.ts`, which `compose.ts` composes after the database.
- A module whose use cases publish uses the system. Its use cases take `db` and the typed bus, and publish in the
  write's transaction.
- The other subsystems are refused under pattern-stack, each naming the step that brings it.
- Runtime, Nest unchanged:
  - `DrizzleEventBus` and `MemoryEventBus` are plain classes with `start()` / `stop()`;
  - `EventsModule.forRoot` builds them through factories, and Nest still runs their init and destroy hooks;
  - `EventsModuleOptions` moved to `events-options.ts`, and `events/core` exports it.
- Package mode augments `DomainEventRegistry` through `…/events/core`.
- `project init --wiring pattern-stack` points drizzle-kit at the subsystem schema barrel too.
- docs/specs/S-1.md.

#### The integration subsystem under `wiring: pattern-stack` (#979)

- `codegen subsystem install integration` (drizzle or memory) is no longer refused under pattern-stack wiring. It
  vendors the Nest-free closure: no `integration.module.ts`, no Nest barrel, no `ExecuteIntegrationUseCase`.
- The next `entity new` writes `<generated>/integration-system.ts`, an `integration` system holding the cursor store,
  the run recorder, the default differ and the multi-tenant flag, and lists it in `SYSTEMS`.
- A run is `new IntegrationRunner({ ...app.system('integration'), source, sink })`.
- Runtime:
  - `IntegrationRunner` is the orchestrator without a framework; `ExecuteIntegrationUseCase` is it under Nest's tokens,
    so generated Nest assemblies are unchanged;
  - the differ and the cursor-store and run-recorder backends are plain classes. `IntegrationModule.forRoot` builds
    the Drizzle pair through factories. A Nest module that provided `PostgresCursorStore` or
    `DrizzleIntegrationRunRecorder` by class must now build it (`new PostgresCursorStore(db, multiTenant)`);
  - `IntegrationModule` binds Nest's logger, so the run's log lines keep Nest's format;
  - `integration/core` exports the runner, the differ and the memory backends.
- docs/specs/S-3.md.

#### Integrations under `wiring: pattern-stack` (#980)

- An entity's `surface:` is no longer refused under pattern-stack wiring. With providers in `definitions/providers/`,
  `entity new` writes the integration layer as `@pattern-stack/wiring` manifests:
  - each provider is a system (`<slug>Provider`), built by an emit-once `<slug>.provider.factory.ts` where the author
    constructs the `auth.strategy` and `client.class` classes;
  - each surface's adapters are a system (`<surface>Adapters`): `adapters.<provider>`, and `sources()`, the folded
    change-source registry;
  - the runs are the `integrations` module: `app.module('integrations').crm.contact.salesforce` is an
    `IntegrationRunner` over the adapter's change source, the entity's sink and the `integration` system.
- The adapter scaffold, the sinks and the change emitter are the Nest generators' own, without decorators. The Nest
  output is unchanged.
- Switching `target.wiring` removes the other wiring's generated integration files, and names its author-owned
  scaffolds.
- `IntegrationRunner` takes any record type (an entity's projection interface).

#### Settings, declared once and checked before the build (#982)

- A provider YAML declares the values its classes need at startup in a `settings:` block (`client_id: { secret: true
  }`; the env var defaults to `<SLUG>_<NAME>`). `client.base_url` is always one (`<SLUG>_BASE_URL`, defaulting to the
  YAML's). Subsystems declare theirs in one table (the database URL; auth's encryption key and redirect base).
- `codegen project settings` lists every setting from the YAML alone (env var, typed key, owner, secret, and whether
  it is set in the environment or `.env`), under either wiring. `--check` exits 1 naming each required one that is
  unset; `--json` for Studio. A secret's value is never printed.
- Under `wiring: pattern-stack`, `entity new` (and `project init`) writes `<generated>/settings.ts`: the declaration,
  the typed `Settings`, `loadSettings` (one Zod schema; fails once listing every missing or malformed value) and the
  `settings` system, first in `SYSTEMS`. It also writes `.env.example` from the same list. `project init`'s
  `database.ts` reads `settings.database.url`.
- The provider factory takes its typed settings (`createSalesforceProvider(settings: Settings['salesforce'])`), and its
  comment shows the constructor calls with the provider's keys. A factory written before this step takes no argument
  and no longer compiles: delete it to have this one written.
- The runtime's `runtime/settings.ts` (Nest-free): the sources (`processEnvSource`, `dotEnvFileSource`, `layered`) are
  the seam for sops, encrypted committed secrets and committed config files.
- Nest output is unchanged; the auth install's `.env.config` names come from the settings table, byte for byte.
- docs/specs/SET-1.md.

#### Auth under `wiring: pattern-stack` (#983)

- `subsystem install auth` works under pattern-stack, on drizzle only (memory is refused: an OAuth state has to
  outlive the process that created it). It vendors no module, controller, guard or middleware.
- An `auth` system (`<generated>/auth-system.ts`) holds the encryption key from the settings, the OAuth state store and
  `callbackUrl(provider)`. One builder, `createConnectionStore`, serves both wirings.

#### Jobs and the bridge under `wiring: pattern-stack`: the runtime (#984)

`docs/specs/J-1.md`. The jobs and bridge runtime run with no framework: `JobRunStarter` (Nest's `JobStarter` is it
under tokens), `createJobsEngine` (the registry with each job factory's dependencies provided per factory, the Postgres
store, the sinks, the limiters, the in-process executor; `start` checks every factory's values before it starts the
loop), and `BridgeOutboxDrainer` (Nest's `BridgeOutboxDrainHook` is it with its check at bootstrap), behind Nest-free
entries (`runtime/subsystems/{jobs,bridge}/core.ts`, held by the Nest-free gate). `@pattern-stack/jobs/host` is the
package's framework-free host parts (the budget rule, the sinks, the limiter check), which its Nest layer wraps.
`subsystem install jobs` and `bridge` are allowed under pattern-stack: no Nest file, no `worker.ts`, no `main.ts` hook;
the bridge needs events on drizzle and jobs. `JOBS_WORKER` (`jobs.worker`, default `true`) joins the settings under
pattern-stack (`format: 'boolean'` is new).

#### Jobs and the bridge under `wiring: pattern-stack`: the composition (#985)

`docs/specs/J-1.md`. `entity new` under pattern-stack writes the `jobs` system (`<generated>/jobs-system.ts`: the engine
over the job registry, the pools and knobs, `JOBS_WORKER`), the `jobDeps` module (`<generated>/job-deps.ts`: each job
factory's dependencies are composition parts, `injected<T>('<module or system>')`, provided typed by the factory; it
stops the engine first), the YAML jobs, the job registry and the bridge registry; with the bridge, the events system's
bus drains through `BridgeOutboxDrainer`, starting each trigger's run in the event's transaction. A factory dependency
that names no part, or a part the composition lacks, is refused naming the job. New config: `jobs.lease_ttl_ms` (the
in-process executor's claim and lease TTL). Every choice made from a config value is a table (`rowFor`). The pattern-stack
smoke proves it with no Nest installed: an event starts a job and its step completes; a process killed mid-step is
resumed by the next.

#### Commands, one per use case (#986)

- Under pattern-stack, every use case except a declarative query is a command: a name (`contact create`), an effect
  (read, idempotent or side effect), one flat Zod input, and a run that returns a result or a refusal. They are
  gathered in `<generated>/commands.ts` (`COMMANDS`, `commandNamed`).
- `Command` and `Outcome` are in `@pattern-stack/wiring/commands`. A refusal's HTTP status comes from one table.

#### Workspaces, membership and the requester (#987, #989)

- A requester port (`runtime/requester.ts`) turns a request's facts into a requester (user, workspace, role) or a
  refusal that says what to do instead. `requesterFor` covers jobs and agents. New 401, 403 and 409 errors, with
  Nest's bodies.
- `subsystem install identity` (pattern-stack only, for now) vendors the user, workspace and membership entities.
- Five workspace commands: `workspace create`, `workspace list-mine`, `membership add`, `membership change-role` and
  `membership remove`. The service's errors come back as refusals (a taken slug as a unique violation).

#### Hono routes and their OpenAPI paths: `target.http: hono` (#988, #990)

- Under `target: { wiring: pattern-stack, http: hono }`, each entity's routes are views of its commands. A route reads
  the id, the body and the query the way the Nest app does, and answers with Nest's statuses and bodies.
  `createApp(app)` in `<generated>/http.ts` mounts them.
- `/docs-json` carries the paths as well as the schemas. The summaries, descriptions and response codes print from the
  same source as the Nest decorators, and the bearer scheme is in the document.

### Fixed

- `subsystem install events|integration --backend memory` wrote `backend: drizzle` into the config block, so the Nest
  module and the pattern-stack system built the Drizzle backends the install had pruned. The block now prints the
  installed backend.
- `subsystem install integration --backend memory` pruned `detection-config.schema.ts` (a Zod schema, not a table)
  with the Drizzle schemas, so the vendored `core.ts` did not compile. A memory install keeps it.
- **The publish builds `@pattern-stack/jobs` before the root** (#991). Main's publish failed: the tarball smoke built the root
  first, and its type build could not resolve `@pattern-stack/jobs` (TS2307), whose `dist/` was not built yet.
  `scripts/publish-order.ts` now orders the publishable packages from their manifests (each after the packages it names
  in `dependencies` / `peerDependencies`), and both `just publish-ci` and the tarball smoke read it, so a new
  workspace package the root imports takes its place by its manifest alone.
- **A junction's `detach` and `setPrimary` work** (#973). A generated junction service's `detach(left, right)` and
  `setPrimary(left, right)` threw `table has no column 'id'` for every junction: they looked the link up, then deleted
  or updated it by `match.id`, and a junction table has no `id` (its key is the pair). The parents' fan-out methods
  (`detach<Counterparty>`, `<counterparties>SetPrimary`) call them, so those threw too. The junction repository now
  has `deleteLink(left, right)` and `updateLink(left, right, patch)`, which address the rows by the pair (every role,
  when the junction has one), and the service calls them. They also no longer miss a link past the first 100 of the
  left end's.
- Both still publish the junction's lifecycle events (`<junction>.deleted`, `<junction>.updated`), with the id
  `<left>:<right>`, through `BaseService.emitKeyedLifecycle`. A `detach` of a pair that isn't linked publishes
  nothing.
- On a junction with a role, both act on every row of the pair: being linked and being primary belong to the pair.
  Regenerate junctions with `junction new --all`.
- **An EAV entity whose `user_id` the generated code can't read is refused by name, not a `tsc` error** (#977). EAV
  stamps each custom-field value with its owner's `user_id`. `entity new` now checks exactly what it emits:
  - `eav: true` with a create use case needs `user_id` required on create (NOT NULL, no default);
  - with an update use case, it needs `user_id` NOT NULL;
  - `eav_value_table: true` needs the column.
  Each used to generate code that failed to compile, far from the cause. The message names the entity, the flag and
  the field to declare.

### Internal

- The table-naming CLI test hook has an explicit 60 s timeout; bun's 5 s default flaked in CI (#972).
- Neutral wording in docs and comments (#992).

## [0.35.0] — 2026-11-27

Zod 4, and the generation target. The generated code is Zod 4, and so is codegen (ZOD-0 #945, ZOD-1a #953,
ZOD-1b #956). `codegen.config.yaml` gains `target: { database, orm }`, with two pairs: Postgres + Drizzle (the
default, the full NestJS app) and SQLite + Drizzle (the storage layer only; TGT-2a #954, TGT-2b #957). Field and
constraint facts are separated from the text that renders them (TGT-0 #940, TGT-0b #941, TGT-1 #946), and Postgres
output is byte-identical to before. A generated app's API docs now list every DTO, and Swagger's "Try it out"
prefills a valid request; `project init` writes `drizzle.config.ts`, `target:` and the editor-schema line (#962). A foreign-key or unique violation is a 4xx naming the field, not a 500 (#965).
Studio's canvas filter takes dbt-style selectors, and the spine order can be switched (STUDIO-5, STUDIO-6).

**Breaking: an app generated before 0.35.0 is on Zod 3.** Its upgrade is
[docs/MIGRATION-zod4.md](docs/MIGRATION-zod4.md):

1. `bun add zod@^4.6.7 @pattern-stack/codegen@^0.35.0`, then `bun remove @anatine/zod-openapi`. If you use
   `@pattern-stack/query-surface`, move to `^0.4.0` (its zod peer is `^4`).
2. `codegen update`, `codegen entity new --all` and `codegen junction new --all`. Every DTO is rewritten; no YAML
   changes.
3. Update API clients that switch on a 400 body's issue `code` (Zod 4 renames some), and any hand-written code that
   uses Zod 3 APIs on the generated schemas. The migration doc lists both.

### Breaking: the generated code is Zod 4 (ZOD-1b, #956)

The DTOs, `ListQuerySchema`, `ZodValidationPipe`, the OpenAPI registry, the event payload schemas and the
integration detection schema are Zod 4, and so is codegen itself (`zod ^4.6.7`).

- **400 bodies:** same shape, Zod 4's issue codes and wording (`invalid_enum_value` → `invalid_value`, …).
- **ids:** `z.guid()` (any 8-4-4-4-12 hex, as Postgres accepts), not Zod 4's strict `uuid()`.
- **OpenAPI:** components come from Zod 4's `z.toJSONSchema`; `@anatine/zod-openapi` is no longer used or listed
  as a peer. `OpenApiPeerDepMissingError` is gone.
- **`@pattern-stack/query-surface` peer `^0.4.0`** (its own zod peer is `^4`).
- A `required: true` `json` field must now be present on create (Zod 4 requires a `z.unknown()` key).
- `<Entity>OutputDto` is `z.infer<…>` again: the `Required<…>` wrap (#851) existed because Zod 3 inferred a
  `z.unknown()` key as optional.
- ZOD-0's two-Zod scaffolding is gone: the `zod4` alias, `fromZod3` and `zod-boundary.test.ts`. `detection:` and a
  job arm's `read:` embed the runtime's `DetectionConfigSchema` directly, so the entity JSON Schema now describes it
  in full.

### Added

- **`target:` in `codegen.config.yaml`** (ADR-047, TGT-0 #940, TGT-0b #941, TGT-2b #957): `{ database: postgres, orm:
  drizzle }` (the default) or `{ database: sqlite, orm: drizzle }`.
  - The supported pairs are one table, `TARGET_PAIRS`. Each row says which layers it generates (`nest` or
    `storage`) and its identifier limit (Postgres 63 bytes, SQLite none).
  - An unsupported pair is refused, naming the supported ones, and both keys are required once `target:` is
    written.
- **SQLite, as a storage-only target** (TGT-2a #954, TGT-2b #957): `target: { database: sqlite, orm: drizzle }`.
  - **Generated, per entity:** a Drizzle `sqliteTable` module and an `<entity>.sql` (`CREATE TABLE` / `CREATE INDEX
    IF NOT EXISTS`, foreign keys, and the CHECKs SQLite needs for enums and `max_length`), plus the schema barrel.
    Each table's `.sql` reads only that table's facts.
  - **Skipped, and named in the run and the dry run:** the NestJS layers and post-steps (the modules barrel, the
    relations manifest, subsystems, events, the bridge, jobs, orchestration, the frontend, integrations).
    `junction new` and `relationship new` refuse the target by name.
  - **Storage:**
    - a decimal is TEXT, which keeps it exact;
    - an instant is ISO 8601 TEXT;
    - a boolean is INTEGER 0/1;
    - an id is uuid TEXT, made by the app;
    - a nulls-not-distinct unique is an index over `ifnull(…)`.
  - **Not yet:** tenant scoping, a SQLite `project init`, a CHECK on an enum array (SQLite forbids the subquery),
    and ordering a decimal (needs a `CAST`). The specs are `docs/specs/TGT-2a.md` / `TGT-2b.md`.
- **Editor completion for `codegen.config.yaml`** (TGT-0b): `src/schema/codegen-config.schema.json` ships in the
  package, and `project init` writes the
  `# yaml-language-server: $schema=./node_modules/@pattern-stack/codegen/src/schema/codegen-config.schema.json` line
  that points at it (#962; CONSUMER-SETUP › Editor completion).
- **Prefilled requests in the API docs** (#962). Every generated Create / Update / Output DTO carries an OpenAPI
  example (`.meta({ example })`), so Swagger's "Try it out" prefills a request that parses:
  - the Create body holds the required and defaulted fields, the Update body is a minimal PATCH, the response
    sample is the whole row;
  - `:id` gets a placeholder guid, `page` / `pageSize` their defaults, `include` the route's first allowlisted path;
    a foreign key and `:id` say in their description that the guid is a placeholder;
  - a field may declare `example:` (validated against the field); without one the value is its default, its first
    choice, or a value from its type and name (`src/derived/examples/`).

  The OpenAPI smoke gate parses every body example through its own generated DTO.
- **`entity-definition.schema.json` is generated from the real entity schema** (ZOD-0, closes #696). It covers all 20
  top-level keys, where the hand-kept copy had 7. It offers the behavior names, and it describes `detection:` in full
  (ZOD-1b). A test fails when the committed file drifts.
- **Studio**:
  - the canvas filter takes dbt-style selectors (`name+`, `+name`, `N+name+M`), and double-clicking a card focuses
    it (STUDIO-5, #933);
  - a spine-order toggle (inheritance first / ownership first), and a floating-inheritance prototype (STUDIO-6,
    #934).

### Changed

- **Codegen's own code is Zod 4** (ZOD-0, #945). The schema, config and YAML loaders run on Zod 4. Codegen's
  messages are unchanged; Zod's own wording is Zod 4's, and an enum refusal names the refused value. A pattern's
  `configSchema` is structural, so an app pattern written on either Zod validates.
- **Facts apart from target text, byte-identical for Postgres** (TGT-0, TGT-1, TGT-2a, TGT-2b):
  - a field's column facts (`deriveFieldFacts`), constraint facts (`src/derived/constraints/`) and a table's
    column list (`deriveTableColumns`) are derived once;
  - each pair's text comes from its renderers (`src/targets/drizzle/{postgres,sqlite}/`, `TARGET_RENDERERS`).

  Facts are plain JSON data, and renderers read nothing else: `facts-are-data.test.ts` round-trips them and
  renders the same bytes from the copy (ADR-047). No Postgres file changes from this. A DDL ↔ Drizzle parity gate
  compiles the SQLite module the template prints.

- **`project init` writes what a new app needs** (#962): `drizzle.config.ts`, `target: { database: postgres, orm:
  drizzle }` and the editor-schema line in `codegen.config.yaml`, and it prints the two install lines (also in
  CONSUMER-SETUP › Start a project, including `@nestjs/platform-express`). CONSUMER-SETUP describes the default
  `runtime: package` layout and the `DatabaseModule` init writes (`drizzle({ client: pool, relations })`), its Atlas
  recipe works with drizzle-kit 1.0 (`drizzle-kit export`, plus the `dev` database Atlas needs), and README and
  CONSUMER-SETUP both say `codegen project init`.

### Fixed

- **A write the database refuses on a constraint is a 4xx, not a 500** (#965). A foreign key that names no row is **422**
  `foreign_key_violation`, a taken unique value **409** `unique_violation`, and deleting a row another still
  references (`on_delete: restrict`) **409** `still_referenced`. The body names the request's fields and the
  constraint: `{ statusCode, error, code, fields, constraint, message }`, e.g. `fields: 'projectId'`,
  `message: 'projectId 00000000-… does not name an existing projects row (constraint tasks_project_id_projects_id_fkey).'`.
  One global filter owns it (`DbConstraintErrorsModule`, which the generated modules barrel now lists first, so
  regenerating is enough); the classification is framework-free (`runtime/db-constraint-errors.ts`) for a non-Nest
  HTTP layer. Swagger lists the 409 / 422 responses, and `ErrorResponseDto` describes `code`, `fields` and
  `constraint`. A vendored project runs `codegen update` to get the two runtime files.
- **A generated app's `/docs-json` lists every entity DTO** (#962). Each generated module registers its Zod schemas in
  its constructor, not in `onModuleInit`: `main.ts` builds the document after `NestFactory.create()` and before
  `app.listen()` (it cannot call `app.init()` first, which would 404 the Swagger routes), when no lifecycle hook has
  run. Previously `components.schemas` held only `ErrorResponseDto`, and every entity `$ref` dangled. Regenerate to
  pick it up; a hand-written module that registers schemas should do it in its constructor too
  (docs/consumer/openapi.md). The OpenAPI smoke gate now builds in `main.ts`'s order and fails on any `$ref` that
  does not resolve.
- A PATCH leaves an omitted field as it is: update DTOs restate a defaulted create field without its default (Zod 4
  applies a default under `.optional()`; Zod 3 ignored it) (ZOD-1a, #953).
- A boolean's DTO default is its YAML `default:`: it printed `false` even for `default: true`, while the column said
  `true` (ZOD-1a, #953).
- Studio: a long origin chip no longer squeezes the API tab's signature to one letter per line (#929); one React for
  the whole test run, so test order can't break the hook tests (#950).

## [0.34.0] — 2026-11-15

The API surface and joined-table inheritance. The generated backend API is now derived once, in
`src/derived/api/`, and every entity-backend template prints from that derivation (ADR-046, #876–#898).
`codegen project surface` and Studio's API tab read the same derivation. Entities can inherit from a base
entity: one row in each table under one `id` (`inherits:`, RFC-0006, #875, #907–#912). Studio's canvas is
laid out as a tree that wraps to fit the view (#887, #891, #900). An invalid definition YAML now stops the
whole run, naming the file (#918). It also ships the test and CLI fixes merged since 0.33.0.

**Breaking: narrowly — no YAML key, DDL or generated API that an existing project uses changes meaning.**
Phase B's generated backend is byte-identical (#895–#898). The other changes to generated files are byte
changes with the same behaviour (see *Changed*). A regenerate rewrites those files, and nothing a consumer
wrote needs to change. Four things can still need action: three inputs that used to get through are now
refused, and the package's analysis API changed its signatures. Upgrading from 0.33.0:

1. **Fix or delete every invalid definition YAML (#918).** Before, `entity new` skipped an invalid entity,
   junction or relationship YAML and generated the rest. It wrote the barrels and the relations manifest over
   a set without that entity, and the run failed later in `tsc`. A single-target `entity new <valid file>`
   even exited 0 beside an invalid sibling. Now `entity new` (`--all` or a single target), `junction new`,
   `relationship new` and `project surface` stop at pre-flight, exit 1 and write nothing. They print
   `<file> — Validation failed for <path>` and one `•` line per schema issue. In `--json` mode the payload is
   `{ stopped: 'pre-flight', failed: [{ name, file, details }] }`. Fix the named file, or delete it.
   - That includes the comments-only `entities/example.yaml` an older `codegen init` seeded (the schema
     reports `Expected object, received null at root`). `codegen init` now seeds `entities/README.md` instead.
2. **If generation stops on a name over 63 bytes, shorten it (#908).** Every index and constraint name in an
   entity table's constraint callback is now checked against Postgres's 63-byte identifier limit. A longer
   name is a generation error, `the name '<name>' (<source>) is <n> bytes; Postgres keeps 63 and would
   truncate it`, because Postgres truncates such a name without a word. A name starts with the SQL table
   name, so shorten that with `entity.table:` (TABLE-0), or rename the entity or relationship.
3. **Frontend (`generate.frontend: true`): delete the mutations of an entity with `generate: { writes: false }`
   or `api: false` (#912).** The frontend used to emit create / update / delete for such an entity, aimed at
   routes the backend never generated. It now emits only the mutations whose route the derivation lists. So
   `useCreate<Class>` / `useUpdate<Class>` / `useDelete<Class>` are no longer re-exported, `<e>Api.create` /
   `update` / `delete` take `never`, and `capabilities.create` / `update` / `delete` are `false`. A call site
   becomes a compile error; it could only ever fail at runtime. One limit: `<e>Hooks.useDelete().mutate(…)`
   still compiles, because `createEntityHooks` has no type parameter for delete.
4. **Code that imports the package's analysis API (#918, #924):**
   - `analyzeDomain(entitiesDir, opts)` takes an options object only (the string second argument is gone),
     and `opts.nonEntityDirs` is required. Pass the definition directories nested under the entities root
     (providers, jobs, events, junctions, relationships), or `[]`.
   - `loadEntities(dir, { tablePrefix, nonEntityDirs })`: `excludeDirs` is replaced by the required
     `nonEntityDirs`.
   - `validateEntities` is deleted. Call `analyzeDomain` and keep the issues whose `severity` is `'error'`,
     which is what `entity validate` does.

### Added

- **Joined-table inheritance (#875, RFC-0006, #907–#912).** A child entity IS a kind of its base: one row in each
  table, under one `id`. What a consumer writes:

  ```yaml
  # payment.yaml — the base
  entity: { name: payment, plural: payments }
  tenant_scoped: true
  discriminator: kind                 # names the base's kind enum field
  behaviors: [timestamps]
  fields:
    tenant_id: { type: uuid, required: true }
    kind: { type: enum, choices: [card, transfer, cash], required: true }
    reference: { type: string, required: true }
  unique_indexes:
    - fields: [reference]             # tenant_scoped prefixes the tenant column itself
      natural_key: true               # the upsert's conflict target

  # card_payment.yaml — a child
  entity: { name: card_payment, plural: card_payments }
  inherits: { base: payment, as: card }   # or `inherits: payment`; `as` defaults to the entity name
  fields:
    last4: { type: string, required: true }
  ```

  - **Keys** (`src/schema/entity-definition.schema.ts`):
    - `inherits:` on a child, short or long form;
    - `discriminator:` on the base;
    - `match: { <local column>: <target column> }` on a `belongs_to`, for a composite FK onto the target's `(id, …)`;
    - `natural_key: true` on one `unique_indexes` entry, whose every column must be NOT NULL;
    - `choices_of: <entity>.<field>` on an enum field, which shares another entity's Postgres enum type.

    One level of inheritance. `timestamps`, `soft_delete`, `user_tracking`, `external_id_tracking` and
    `tenant_scoped` are declared on the base only, and the base's tenant column is NOT NULL. A rule that fails
    (R1–R11, M1–M5) names the entities involved; `entity validate` reports them too.
  - **DDL.** The child's `id` is its primary key and an FK to the base, with no default. Composite FKs
    `(id, kind)` and `(id, tenant)`, and a `kind` `DEFAULT` + `CHECK`, make the database refuse a child under
    another kind or tenant. The base carries the `unique(id, …)` targets. A `match:` derives its local column
    from the target and fills it with a scalar subquery in the insert. A rule such as "a line item of kind `card`
    sits only under a payment of kind `card`" is `choices_of:` plus `match: { kind: kind }`. There is no
    user-facing `checks:` key; that stays in #786.
  - **Reads**, on the READ-1 surface, each one statement:
    - the base is a relation of the child (`with: { <base>: true }`);
    - a child is scoped by its own tenant column and its base's lifecycle (`EXISTS`);
    - `findWithBase` / `findManyWithBase` / `listFlat` return `<Child>Flat`;
    - the base gets `findAllKinds` (the `<Base>OfKind` union; `OrphanBaseError` on a base row whose child
      is missing), `findKindById`, `listKind`, `countKind` and `findOrphans`.
  - **Writes** go through the child's repository and service: base row and child row in one transaction.
    - A `kind` in an update throws `KindImmutableError`.
    - Lifecycle events fire under the child's name (flat) and the base's (the base slice).
    - `upsertByNaturalKey` exists on **every** entity with a `natural_key`, family or not, and returns
      `{ row, created }`. A child gets it through its base's key, and gets `baseCreated` too. Another kind
      under the key is `KindMismatchError`.
  - **HTTP is flat**: `<Child>` DTOs extend the base's, and `kind`, the tenant column and `match:` columns are
    never client input. The base's `POST` accepts only base-only kinds. A base whose every kind has a child has
    no create route (`createDisabledBy`). `KindImmutableError` / `KindRequiresChildError` map to `400` and
    `KindMismatchError` to `409`.
  - **Frontend**: a child's hop to its base is an inner join, typed without `| undefined`. Every `electric`
    child gets `<Child>WithBase`, `<plural>WithBase(q)`, `use<Plural>WithBase()` and `use<Child>WithBase(id)`
    in `graph/<child>.ts`, and its REST client is typed flat (`<Child>WithBase`, `<Child>FlatInput`). Base and
    children share one sync mode.
  - **Vendored runtime** (`runtime: vendored`): run `codegen project update` before you generate a family or a
    `natural_key` entity. Their repositories import the new `@shared/base-classes/inheritance`. Projects that
    don't use these keys need no runtime update.
  - Reference: `consumer-skills/entities/yaml-reference.md`; design and as-built notes in
    `docs/rfcs/RFC-0006-joined-table-inheritance.md`.
- **The derived API surface (ADR-046 Phase A, #876, #877, #880).** Every method, use case and route the backend
  generates for an entity is derived once, in `src/derived/api/`, and carries the YAML path that caused it. For
  example, `findByAccountId` comes from `relationships.account` and shadows `queries[0]`. A parity gate holds the
  derivation equal to the real generated output, and a golden (`test/api-surface-golden/`) pins its provenance.
- **`codegen project surface [--entity <name>] [--json]` (#880).** It prints that derivation for the whole
  project: a table per entity, or `{ command, entities, surface }` with `--json`.
  - It pairs each relationship with its inverse, and lists junction and `relationship:` definitions as not yet
    modelled (#679).
  - It warns (exit 0) when a service method delegates to a repository method its target doesn't emit. One
    example: a `has_many` whose target's finder is a `queries:` finder, not the FK finder. Another:
    `eav_value_table: true` without `pattern: Metadata`, which generates and then fails `tsc`.
  - On failure, `--json` prints the error envelope `{ command, status: 'error', error }` (#886).
- **Studio: the API tab and the edge view (#881, #882, #886).** Studio serves the derivation at `GET /api/surface`
  (it shells the CLI). The inspector's **API tab** lists the selected entity's generated repository, service,
  use cases, HTTP routes and includes. Each entry has an origin chip that opens the YAML at the declaration that
  caused it, and a shadowed declaration shows under the one that won. Selecting a **line** on the canvas shows
  what that relationship generates on both ends, and its include keys. When `project surface` fails, the tab
  shows the generator's own message.
- **Studio's canvas is a tree (STUDIO-3, #891; #778, #887).**
  - A `belongs_to` and its inverse draw as **one** line, paired on the foreign key, so two FKs onto one table
    stay two lines.
  - Each entity hangs under one **spine** parent, first match wins: its `inherits:` base, then a `belongs_to`
    with `on_delete: cascade`, then the first declared `belongs_to`. The unique-FK tier STUDIO-3 used until
    inheritance existed was deleted by #912.
  - Every other line is **secondary**: drawn lighter, never read by the layout, and labelled with why.
  - Roots sit on the top row, each parent centred over its children. Each line runs on its own channel, and
    the header counts entities, junction files, relationship files and lines (spine / secondary).
- **Studio fits the view (STUDIO-4, #900).**
  - Disconnected trees wrap into rows, packed so fit-to-view shows the cards largest at the canvas's measured
    aspect.
  - A one-card tree docks under the card that references it, so its place doesn't change with the canvas
    width.
  - The inspector can be hidden (**Hide ▸** or `]`), and **Full screen** (`\`) hides the inspector and the
    drawer together.
  - Every fit keeps the legend's corner off the cards.
- **Where the Studio UI runs.** The Studio UI (`tools/studio`) is not in the npm package's `files`, so the canvas
  runs from a checkout of this repository: `just studio <dir>`. From an installed package, `codegen studio` serves
  the JSON API on `127.0.0.1:5178`. Its page requests answer `404` (`The Studio UI is not built`) unless
  `--ui-dir` points at a built UI.

### Changed

- **Every entity-backend template prints from the derivation (ADR-046 Phase B, #888, #895–#898).** The repository,
  service, controller, search controller, module, index and declarative-query use-case templates loop over
  `apiSurface` and decide no method name, route or existence themselves. **Generated output is byte-identical**:
  B1 (#888) pinned byte goldens over the render matrix before any template was edited. The generated *class*
  names are still built in `entity-locals.js` and held equal to the derivation by the parity gate (#894).
- **One finder-name rule (#711, #895).** A `queries:` finder's name had three copies held equal by a test. It
  now has one, `finderName` in `src/derived/api/names.ts`, which `relationship new` and the include builder
  read too. `src/schema/query-routes.ts` is deleted.
- **Byte changes to generated files, same behaviour.** A regenerate rewrites these files; nothing a consumer
  wrote needs to change.
  - **Lib globals are named as `globalThis.<Name>` in value position, backend and frontend (#926; D15 in
    #912).** For example `new globalThis.Map()`, `globalThis.Object.entries(…)`, `throw new globalThis.Error(…)`,
    `globalThis.Symbol(…)` and `.some(globalThis.Boolean)`. `Promise`, `Array` and `Date` stay bare, because
    validation reserves them as entity names. An entity named `map`, `set` or `error` can therefore no longer
    shadow the global. Across #926's regenerated snapshots, the 67 changed lines are identical once
    `globalThis.` is stripped from both sides.
  - **Enums live in a leaf `<entity>.enums.ts` (#908)**, which imports only `drizzle-orm/pg-core`. The entity
    file imports and re-exports them, so `import { <x>Enum } from './<entity>.entity'` still works. Importing
    an owner's enum from its entity file could throw a boot-time `ReferenceError` in an import cycle.
  - **Every table callback's parameter is `tCols` (#908).**
  - **A module that uses another entity's repository imports that entity's home module (#910)**, through
    `forwardRef(() => <Plural>Module)`, instead of providing a second copy of the repository.
  - **The include-allowlist `400` body adds `statusCode: 400` and `error: 'Bad Request'` (#911)**, matching
    `ErrorResponseDto`. Its `code`, `path` and `message` are unchanged.
  - **A search with no filter set calls the list with no `where` (#911)**, so it reads as the plain list in its
    default order.
  - **Frontend (#912):** a collection whose table has no date column no longer gets the `Date` parsers.
- **`codegen init` seeds `entities/README.md`** instead of a comments-only `example.yaml` (#918).
- **One rule for which files are entities (#918).** `listEntityYamls(dir, nonEntityDirs)` leaves out the
  providers, jobs, events, junctions and relationships directories for every whole-set loader, the pre-flight,
  `entity validate`, `project inspect`, `project graph` and Studio. `project graph` reads only the project's
  relationships directory, so Studio's canvas and the generator see the same relationships.
- **`entity validate` reads one verdict (#924).** Its `--json` `valid`, its exit code and its success line read the
  same error list. The old two-check mismatch was latent: no input could reach it.

### Fixed

- **Two concurrent test runs no longer delete each other's temp directories (#923).** The pattern-loader tests
  each remove only their own `mkdtemp` directory, not every directory with their prefix.
- **The timestamptz integration test compares `created_at` against `now() ± 1 minute` (#919, closes #916).**
  `created_at` is stamped by the application clock, so a few milliseconds of skew between the host and the
  Postgres container failed a strict `<=`. A real time-zone fault (hours off) still fails it.

## [0.33.0] — 2026-11-12

**Breaking (DDL and generated API).** Tenancy, table naming and the read API: a configurable
tenant column (#791), the SQL table name decoupled from the code name (#848), a time-zone knob
for behavior and template time columns (#845), junction payload fields as entity fields (#740,
#690), one generated read API (READ-1, #840–#843), `belongs_to` foreign keys NOT NULL by default
(#850) and `max_length` enforced as `varchar(n)` (#772). Upgrading from 0.32.0:

1. Vendored runtime (`runtime: vendored`): run `codegen project update` first. The regenerated
   repositories call new base-class helpers (READ-1).
2. Edit the YAML:
   - Write `nullable: true` on every `belongs_to` / `cardinality: one` role whose reference may be
     absent, and replace `required: false` on a foreign-key field with `nullable: true` (#850). A
     written `required: false` on a foreign key is now a schema error that says so.
   - Check every `table:`. Equal to `plural`, it is redundant and may be deleted; different, it now
     renames the table to that value (#848).
   - Remove `max_length` / `min_length` from enum (`choices:` / `choices_from:`) fields (#772).
3. Regenerate: `codegen entity new --all --force`, plus `junction new --all --force` and
   `relationship new --all --force` if you declare them.
4. Before migrating: backfill NULLs in foreign-key columns that become NOT NULL, and run
   `select max(length(<col>)) from <table>` on every `max_length` column — drizzle-kit turns
   `text` → `varchar(n)` into `SET DATA TYPE varchar(n) USING "col"::varchar(n)`, which
   **silently truncates** longer values (#772).
5. Fix the read-API call sites in the table below (#840–#843).

### Breaking — generated read API (READ-1, `docs/specs/READ-1.md`)

Rows marked **compile** are a compile error at the call site, including through a generated
service (`service.count(eq(…))` and `service.list({ where: <SQL> })` are type errors). Rows marked
**runtime** are not — read those. One residual: a HAND-WRITTEN service extending `BaseService`
inherits `list(options?: unknown)` (generated services override it with the typed signature).

| Break | Kind | Before | After |
|---|---|---|---|
| `ListOptions.where` / `count(where)` is a row filter (#840) | compile | `repo.list({ where: eq(accounts.name, x) })` · `repo.count(eq(accounts.name, x))` | `repo.list({ where: (t) => eq(t.name, x) })` · `repo.count((t) => eq(t.name, x))` |
| `ListOptions.orderBy` is removed | compile | `repo.list({ orderBy: desc(accounts.createdAt) })` | `repo.list({ sort: [{ column: 'createdAt', direction: 'desc' }] })` |
| `ListOptions` is generic over its table | compile | `ListOptions` | `ListOptions<typeof accounts>` |
| `WithActor.memberPredicate` returns a row filter | compile | `list({ where: repo.memberPredicate(id) })` with an `SQL` | the same call; the value is now `(table) => SQL` — pass it as `where`, or call it with a table |
| `BaseRepository.rootScopeRawOn(t, …)` is replaced | compile | `{ RAW: (t) => this.rootScopeRawOn(t, { softDelete }) }` | `{ RAW: this.rootFilter(pred) }` |
| `activeParentFilter` returns a row filter | compile | `this.activeParentFilter(parents, this.col('parentId'))` → `SQL` | `this.activeParentFilter(parents, 'parentId')` → `(table) => SQL`, correlated on the handle it is given |
| The generated list use case's `where` seam | compile | `listUseCase.execute(q, { where: eq(accounts.name, x) })` | `listUseCase.execute(q, { where: (t) => eq(t.name, x) })` |
| `belongs_to` finders and the service's has-many methods take no `cursor` | compile | `repo.findByAccountId(id, { cursor, limit })` (the `cursor` was ignored) | `repo.findByAccountId(id, { limit })` — and a `limit` now orders by `id`, so the subset is stable |
| Pattern-implied behaviors now scope the manifest | compile + runtime | a to-one include onto an entity whose PATTERN implies `soft_delete` / `user_tracking` typed non-null; its hop unfiltered | the include is `\| null`, and the hop filters deleted / out-of-scope rows — as the repository root always did |
| An app pattern base class or capability mixin overriding `findById` / `findByIds` / `list` under a generated repository or service | runtime, at **construction** | partly ran (`findByIds`, and `list` without `with`, reached it; `findById` never did) | construction throws, naming the method and the class — the generated class defines those reads itself, so the override could never run. Narrow every read with `scopeAndOn`; wrap a read under its own name or on a subclass of the generated class. `count` is unaffected (the generated one calls `super`) |
| Read-surface reads run on the relational query builder | runtime | `findById(id)` → `select … from "accounts" where …` | `select "d0"."id" … from "accounts" as "d0" where …` — same rows, same plan; any test asserting the old SQL text changes. (`count`, `via:` / `select:` finders and junction repositories keep the core builder) |
| **Every** generated repository needs the relations manifest on the `DRIZZLE` client | runtime | only `with` reads used `db.query` | a client built without `relations` now fails at repository **construction**, naming the cause: bind `drizzle({ client, relations })` |
| `findByIds([])` under `strict` with no context | runtime | returned `[]` | throws, as any read does |
| `findByIds` re-ordering | runtime | a returned row whose key spelling no input matched was dropped | `uuid` and integer keys are canonicalised (`'07'` finds row 7); a row still unclaimed throws |
| `withRequester` awaits its callback inside the context | runtime | a synchronous throw in `fn` threw synchronously | it becomes a rejected promise — identical for any caller that `await`s |

### Breaking

- **A `belongs_to` foreign key is NOT NULL by default (#850, DDL).** Before, an FK that neither the
  relationship (or `cardinality: one` role) nor its `fields:` entry declared was emitted NULLABLE,
  so a reference was optional unless the author remembered to say otherwise. Now a reference is NOT
  NULL unless it says `nullable: true` — on the relationship / role, or on the FK field (Rails 5's
  `belongs_to` precedent). One rule (`foreignKeyColumnNullable`, `src/schema/field-nullability.ts`)
  decides the column's `.notNull()`, the create DTO key (required for a NOT NULL FK), the
  integration sink's strict FK resolution, the relations manifest's `optional` and the frontend
  graph that projects it, and the parser's `ParsedField.nullable` that the semantic model reads.
  `required:` on an FK field no longer decides nullability, and **a written `required: false` on a
  `belongs_to` FK without `nullable:` is a schema error** that points at `nullable: true` — it used
  to mean "nullable" and would otherwise turn NOT NULL without a word. `FieldDefinitionSchema` no
  longer defaults `required` to `false`, so a written `required: false` survives parsing.
  - Migration: write `nullable: true` on every `belongs_to` / `one` role whose reference may be absent (an FK field's `required: false` becomes `nullable: true`); backfill the rest before applying the generated `SET NOT NULL`.

### Added

- **One read surface (READ-1, #841).** `findById`, `findByIds`, `list` and
  every plain `queries:` / `belongs_to` finder take `{ columns?, with? }`; the result type is
  inferred exactly at the call site, nested masks included. `findByIds(ids, { columns, with })` is
  one statement: `[]` issues none, duplicates are read once, rows come back in input order, and a
  missing / soft-deleted / out-of-scope id is absent. An empty `columns: {}` is a compile error and
  a runtime throw. Every read on that surface executes on one path (RQBv2) with one root filter
  (`rootFilter`), so the root and every hop are scoped on every method; `rootFilter` and the core
  builder's `scopeAnd` share one assembly (`scopeAndOn`). The generated service
  forwards the same options, including on `queries:` finders (it dropped them before).
  `<Entity>Result<TWith, TColumns>` / `ResultOf<T, TWith, TColumns?>` take the mask as an optional
  SECOND parameter, so REL-2's `AccountResult<W>` and `ResultOf<'accounts', W>` keep their meaning.
- **The relations manifest exports its scope (#843).** `export const <TABLE>_SCOPE` for every
  scoped entity table, and — in EVERY project, scoped or not — `export const SCOPES` over every
  entity table (unscoped ones as `tableScope(schema.<t>, UNSCOPED)`) and `rootScope.<table>(owner)`,
  the root scope of a hand-written `db.query.*` read. Each entry is a `TableScope<T>` bound to its
  table, so `scopedRoot` / `rootScope` on another table's query is a compile error. The scope now
  folds in pattern-implied behaviors, as the repository's `behaviors` always did; every command that
  writes the manifest (`relationship new` included) loads the app patterns first, and an
  unregistered pattern fails the step rather than narrowing the scope.
- **`findByIds` compares ids as the database spells them.** For a `uuid` key, an uppercase, braced
  or unhyphenated id finds its row and de-duplicates against the canonical spelling; for an integer
  key, `'07'` finds row 7 (both were silently absent before, in the base `findByIds` too).
- **A caller-supplied column key is checked as an own key (`hasColumn`).** `?sort_by=to_string`
  used to resolve to `Object.prototype.toString` and render `order by $1` (silently ignored); it is
  now an unknown column, so the list falls back to its default sort.
- **Configurable tenancy column (#791).** `tenant_scoped` no longer hard-codes `tenant_id`.
  `codegen.config.yaml` takes `tenancy: { column: <snake_name> }` (default `tenant_id`), and an
  entity may write `tenant_scoped: { column: <snake_name> }` to override it. If the entity already
  declares that column — a field, or a `belongs_to` foreign key — the behavior **adopts** it instead
  of emitting a second column, keeping its type, FK and nullability. This is how a host whose
  tables are already keyed by `organization_id` adopts `tenant_scoped` without a rename migration.
  The column, its index, the per-tenant unique prefix, the external-id constraint, the integration
  conflict target and the relations manifest's hop predicates all use the resolved column. An
  adopted column leaves the create/update DTOs and the integration upsert's write surface, as an
  emitted one does. Runtime: `BehaviorConfig` / `ScopeConfig` gain `tenantColumn` (the camelCase
  key), **required whenever `tenantScoped: true`** (a discriminated union the compiler enforces) and
  **always emitted** — in the generated repository and in the relations manifest's scope constants,
  default `tenantId` included. There is no default key at runtime: a hand-written repository that
  omits it does not compile, and `stampTenant` / `guardTenantOnUpdate` resolve the column on the
  table, so a wrong one throws on writes (naming the repository) as it does on reads. The project
  column is a required `string` through every layer, including the frontend graph
  (`tenancy.column` now reaches its `buildRelationGraph` call). Note: an adopted `required: true`
  column takes the entity out of the null-tenant partition — a requester with no tenant gets a
  not-null violation (23502) on create.

- **The SQL table name is decoupled from the entity's code names (TABLE-0).** An entity (or junction) may set
  `table:` — the literal SQL table, used verbatim — or `table_prefix:` to override a new project default,
  `tables: { prefix }` in `codegen.config.yaml` (default `''`; `table_prefix: ''` opts one table out). Only SQL-facing
  names follow it: `pgTable('…')`, index / unique / constraint names, a field `foreign_key: <table>.<column>` (which
  now resolves by SQL table and references the owner's export), the Electric shape's `table` param and the semantic
  model's `tableName`. The Drizzle export, `db.query` key, module folder, classes and REST route stay on `plural`, so
  `entity: { name: ticket, plural: tickets, table: issues }` emits `export const tickets = pgTable('issues', …)`
  and `db.query.tickets`. With neither key set — or `table:` equal to `plural` — the output is byte-identical. Two
  definitions — entities or junctions — resolving to one SQL table is a pre-flight error of `entity new` /
  `junction new` (and an `entity validate` error between entities). See `docs/specs/TABLE-0.md`.

- **Time-zone knob for behavior columns (#845, follow-up to #796).** The `timestamps` (`created_at`,
  `updated_at`) and `soft_delete` (`deleted_at`) columns could not opt out of `timestamp with time
  zone`, so a host whose columns are `timestamp without time zone` holding UTC read every value
  shifted by the process's UTC offset (Drizzle parses an offset-less value in the process zone when
  the column is declared timestamptz; measured 4 h on an adopted schema). `codegen.config.yaml` takes
  `behaviors: { timezone: false }` (default `true`), and an entity may write
  `behaviors: [{ name: timestamps, options: { timezone: false } }]` (or on `soft_delete`) to override
  it either way. Default output is byte-identical. `timezone` on any other behavior, or as a
  non-boolean, is a validation error. With the knob off, `DEFAULT now()` stores the *session*
  TimeZone's wall time — keep sessions at UTC; the generated repositories never rely on it (the
  integration upserts now stamp `createdAt` on insert, as `create` already did). `behaviors:` in `codegen.config.yaml` is a live block
  again; the key ARCH-1 deleted, `behaviors.strategy`, is still an unknown-key error.
- **Junction and relationship time columns follow `behaviors.timezone`.** The project setting now
  also decides the time columns those templates emit on their own: `created_at` / `updated_at` on
  both, and a junction's `started_at` / `ended_at` / `matched_at`. It uses the same rule,
  `behaviorWithTimezone`, with no `behaviors:` list, so a host with naive junction timestamps no
  longer gets the skew there. Declared `datetime` payload fields keep their own `timezone:`. Default
  output is byte-identical. `timestampColumn` no longer defaults `withTimezone` to `true`: every
  caller passes it, and a template call that drops it throws instead of silently emitting timestamptz.
- **Junction opt-outs for `is_primary` and the timestamps.** A junction may set `is_primary: false`
  (no column, no `setPrimary`, no parent `<plural>SetPrimary`) and `timestamps: false` (no
  `created_at` / `updated_at`, nothing stamped on write, none in the integration projection). Both
  default to `true`, so existing junctions are unchanged. This lets a junction adopt an existing
  link table: before, a row read on one without those columns failed with
  `column d0.is_primary does not exist` (#740).

### Changed

- **`entity.table:` is optional, and now honoured (TABLE-0).** It was required and validated, but never reached
  `pgTable` — the table was always named from `plural`. It is now the SQL table name. A YAML whose `table:` equals its
  `plural` (every known project) regenerates byte-identically and may drop the line. **A YAML whose `table:` differs
  from `plural` now renames its table** to that value: the schema diff shows it — delete the line (or set it to the
  plural) to keep the old table.

### Fixed

- **`max_length` and `min_length` are enforced, as documented (#772).** **Breaking (DDL).** A
  `string` field with `max_length: n` is now a `varchar(n)` column (was `text`), and the create and
  update DTOs check `z.string().max(n)` (was unbounded); `min_length: n` adds `.min(n)` to the same
  DTOs (it has no column form). Every backend template ignored both keys before; only the frontend
  field metadata read `max_length`. One rule (`stringLengthBounds` in `entity-locals.js`) emits
  them for entity fields, junction payload fields and relationship `fields:`; one rule
  (`fieldLengthIssues` in `src/schema/field-length.ts`) decides when the keys are accepted, read by
  the entity / junction schema and the relationship prompt alike: `type: string` only, `min_length`
  no greater than `max_length`, and never next to `choices:` / `choices_from:` (that pair was
  accepted and ignored; an enum's values bound it, so it is now an error whose path names the
  field). Junction payload fields take `max_length` (a `varchar(n)` column); a junction has no
  DTOs (its `LinkInput` is a TypeScript type), so there the limit is the database's alone, and
  `min_length`, which has no column form, stays refused. Migration: `drizzle-kit push` /
  `generate` turn `text` → `varchar(n)` into
  `SET DATA TYPE varchar(n) USING "col"::varchar(n)`, which **silently truncates** any longer
  value (a hand-written `ALTER … TYPE varchar(n)` without `USING` fails instead). Run
  `select max(length(<col>)) from <table>` for each such column first, and raise `max_length` (or
  clean the data) where it exceeds `n`. Hosts that adopt existing `varchar(n)` columns now match
  their DDL.
- **`pattern: Activity` with `config:` compiles (#852).** The service template emitted
  `protected override readonly patternConfig`, but no service base declares one, so `tsc` failed
  with TS4113. Only the repository emits it now; it owns the config, and the service forwards to
  it. The cross-domain junction smoke now compiles an Activity entity with `config:`.
- **`RequesterContext.userId` (and `organizationId`) are optional (#853).** A tenant-only boundary
  (a job, a webhook, a probe) no longer has to invent a user: `withRequester({ tenantId }, fn)`.
  Only the user axis reads `userId`. A `user_tracking` repository in `'user'` scope throws the new
  `MissingUserIdError` when a context is active but carries no `userId`, under `strict` **and**
  `lenient`: `lenient` relaxes only a missing context, so a tenant-only context can never read (or
  update/delete, or include) every user's rows. No context at all under `lenient` is unchanged.
  Type change: code that reads `requester.userId` now sees `string | undefined`.
  `AuthenticatedGuard` passes a route only when the ambient context carries a `userId`, so a
  tenant-only context does not authenticate an HTTP request.
- **`entity validate` no longer reports an FK column the generator emits as missing (#743).**
  `missing_fk_field` is gone. A `belongs_to` (or `cardinality: one` role) writes its own column,
  so a matching field is optional; declaring one is how you set `required` / `index`.
  `missing_target_fk` (on a `has_many` / `has_one`) now also counts the target's own `belongs_to`
  FK (custom `foreign_key:` and role-derived ones included) and its tenant column as present.
  `entity validate --strict` passes on projects that declare cardinality-one roles.
- **`<Entity>OutputDto` has a `json` column's key required, as on the row (#851).**
  Zod 3 infers an object key whose type admits `undefined` as optional, and `z.unknown()` does, so
  the DTO had `data?: unknown` while every Drizzle read has `data: unknown`. No Zod 3 schema of type
  `unknown` infers a required key, so the exported type is now `Required<z.infer<…>>`. That is
  exact, because every output key is required by construction. It's emitted only for an entity
  with a `json` output field, so other DTOs are byte-identical. The schema itself is unchanged; a
  `.pick()` of it still infers the key optional. The baseline gate now asserts
  `OutputDto ≡ Pick<Row, keyof OutputDto>`, with no key the row lacks, for every baseline entity
  (`test/baseline-type-assertions.ts`).
- **A to-one include onto a soft-deleted or user-tracked target is typed nullable (#850).** REL-1 set `optional: false` for a NOT NULL FK, but REL-2's hop `where` drops a deleted (or
  another user's) target, so the include was `null` at runtime while the type said `T`. The
  relations manifest and the frontend graph descriptor now emit `optional: true` for such an edge
  (`hopCanDropTarget`): a `belongs_to`, or a junction's own edge to an endpoint. **Type change:**
  code that reads such an include without a null check stops compiling, and that is the point.
  A tenant-scoped target widens it only when the source is not tenant-scoped (an unscoped entity
  or a junction reads every tenant's rows); between two tenant-scoped entities it does not.
- **Junction payload fields are entity fields (#740, #690).** `fields:` in a junction YAML now parses
  against the entity `FieldDefinitionSchema` and renders through the entity column builder, so
  `required`, `nullable`, `default`, `foreign_key`, `index` and `timezone` reach the column. Before,
  every payload column was a bare nullable column. A `date` payload field is now
  `date(…, { mode: 'date' })`, the same as on an entity. An unknown key is a schema error: `values:`
  instead of `choices:` used to drop the role column (and the role's place in the composite key)
  without a word. **Output changes** for junctions that declared any of these options: the columns
  gain the `NOT NULL`, the defaults and the FKs they asked for. A junction that declared none of them
  regenerates byte-identical, apart from one comment line on `is_primary`.
- **Junction payload fields are writable through `attach` (#740).** They are part of
  `<Junction>LinkInput`; a `required: true` field is a required key and makes the `link` argument of
  `attach` and of the parents' `attach<X>` / `addTo<X>` required. Entity-field keys a junction would
  ignore (`unique`, `min`/`max`/`min_length`, the analytics tags; `max_length` is accepted, #772) and fields named `id`
  or after an endpoint column are schema errors.
- **A junction `role` without `choices:` is a column (#740).** It used to be deleted
  silently. Now it's emitted as its declared type, and it's part of the key only when it's an enum
  with `choices:`.
- **`list({ where, with })` no longer fails with `invalid reference to FROM-clause entry`
  (#840).** The caller's predicate is rendered against the aliased root. A non-callback `RAW:` is
  now banned by `no-untethered-raw-callback.test.ts`.
- **`withRequester(ctx, () => db.query…)` builds the query inside the context (#842).** Drizzle
  queries are lazy thenables; `withRequester` now awaits the callback's value inside the ALS, so a
  returned builder no longer escapes it (a throw under `strict`, an unscoped read under `lenient`).
  The callback may return `PromiseLike<T> | T`.
- **A field named `tenant_id` on a `tenant_scoped` entity no longer emits a duplicate column
  (#715).** It is adopted as the tenant column (TS1117 before). The upsert `set` also drops the
  tenant column at runtime, whatever a hand-written integration config lists.

## [0.32.0] — 2026-11-07

**Breaking (DDL).** Gaps batch 1: declared uniqueness is now enforced in the database
(#511, #784), every generated time column is `timestamp with time zone` (#796), and five
host-app compile failures are fixed (#814, #811, #813, #815, #742). It also ships every fix
merged since 0.31.0. **Requires PostgreSQL 15 or later** (#784). Upgrading from 0.31.0:

1. Rename any entity or relationship named `promise`, `array` or `date`. They are now
   rejected (#813).
2. Mark every column that holds a genuine wall-clock time with `timezone: false` (#796).
3. Regenerate: `codegen entity new --all --force`, plus `junction new --all --force` and
   `relationship new --all --force` if you declare them. One run is enough now (#815);
   remove any second `entity new --all` from scripts and CI.
4. Dedupe before migrating. Every `unique: true` field gains a unique index (#511), and on
   tenant-scoped tables each unique on `(tenant_id, ...)` becomes a
   `UNIQUE NULLS NOT DISTINCT` constraint (#784). The migration fails on existing
   duplicates: find them with
   `SELECT tenant_id, <cols>, count(*) FROM <table> GROUP BY tenant_id, <cols> HAVING count(*) > 1`
   (drop `tenant_id` on a non-tenant table).
5. Review the schema-diff migration. Run the timestamptz conversion under
   `SET TIME ZONE 'UTC';`, or write each clause as `USING "<col>" AT TIME ZONE 'UTC'`.
   `drizzle-kit push` users: `ALTER DATABASE <db> SET timezone TO 'UTC'` first (#796).
6. A `queries:` search endpoint now returns the list's `Page<T>` envelope; update its
   callers (#744). A field with `nullable: false` and no `default:` is now a schema error
   (#736).

### Breaking

- **Every generated time column is `timestamp with time zone` (#796).** `type: datetime`
  fields, the `timestamps` columns (`created_at`, `updated_at`) and the `soft_delete` column
  (`deleted_at`) now emit `timestamp('<col>', { withTimezone: true, mode: 'date' })`. The
  same applies to the junction template's `started_at`, `ended_at`, `matched_at`,
  `created_at` and `updated_at`, to the relationship template's `created_at` and
  `updated_at`, and to every `datetime` field on a junction or relationship. Subsystem
  tables already used `timestamptz`, so an app now has one convention. TypeScript types,
  DTOs and OpenAPI are unchanged (`Date`).
  - Migration: drizzle-kit (1.0.0-rc.4) writes
    `ALTER TABLE "<table>" ALTER COLUMN "<col>" SET DATA TYPE timestamp with time zone USING "<col>"::timestamp with time zone;`.
    That cast reads each stored value in the migrating session's `TimeZone`, so run it
    under `SET TIME ZONE 'UTC';` or rewrite the clause as `USING "<col>" AT TIME ZONE 'UTC'`.
    With the session at UTC, Postgres 12+ skips the table rewrite for this cast.
  - Casts such as `::date` and `date_trunc` on a timestamptz follow the session
    `TimeZone`; pin it to UTC.
  - The conversion is lossless only if the stored values are UTC. Values written through
    the generated repositories are UTC, whatever the process `TZ`. Values filled by
    `DEFAULT now()`, or written by other SQL, are in the writing session's `TimeZone`. If any
    session ran outside UTC, correct those rows before you migrate.
  - Frontend with Electric sync: the default `frontend.parsers.timestamptz` now matches
    every generated time column, so synced rows arrive as real `Date`s instead of strings.
    A `timezone: false` column still arrives as a string unless you add a `timestamp`
    parser.
- **On a `tenant_scoped: true` entity, every non-partial unique is NULLS NOT DISTINCT by
  default (#784).** This covers `unique_indexes:` entries and field `unique: true` (#511).
  Each was a unique index on `(tenant_id, ...)` that let rows with a NULL `tenant_id`
  duplicate each other; it is now `UNIQUE NULLS NOT DISTINCT (tenant_id, ...)` with the
  same name. Opt out per entry with `nulls_not_distinct: false`. A nullable column in the
  constraint admits one NULL per tenant; for "unique when present", declare it under
  `unique_indexes:` with `nulls_not_distinct: false`. A partial entry on a tenant-scoped
  entity does not deduplicate NULL-tenant rows. **Requires PostgreSQL 15 or later.**
- **A field's `unique: true` now emits a unique index (#511).** It used to emit nothing, so
  declared uniqueness was enforced nowhere and `ON CONFLICT (<col>)` had no arbiter. It now
  emits `uniqueIndex('<table>_<col>_uniq').on(t.<col>)`. Under `tenant_scoped: true` the
  index is per tenant, `(tenant_id, <col>)`, named `<table>_tenant_id_<col>_uniq`
  (ADR-042 §5(c)), and NULLS NOT DISTINCT (#784). This includes a `belongs_to` FK column
  declared in `fields:` with `unique: true` (a one-to-one). On a non-tenant entity, a field
  with both `unique: true` and `index: true` now gets only the unique index; the old
  `<table>_<col>_idx` is dropped. A `queries:` entry's `unique: true` is unchanged: it
  shapes the finder's return type and emits no DDL.
- **Entity and relationship names `promise`, `array` and `date` are rejected (#813).** Their
  generated type would shadow `Promise`, `Array` or `Date`, which generated code uses in
  nearly every signature. `entity validate`, `entity new`, `relationship new` and Studio
  report the entity and the global it shadows.
- **`queries:` search pages through the list endpoint (#744).** The search controller and
  use case imported `@shared/http/pagination`, which nothing generated, so every fresh
  project with a `queries: - name: search` failed `tsc` with TS2307. Search is now the list
  endpoint, filtered: `GET /<plural>/search` takes `page`, `pageSize`, `cursor`, `sort_by`
  and `sort_order` plus the filters, and returns the list's `Page<T>` envelope
  (`{ items, page, pageCount, total, pageSize, nextCursor }`). The search declaration is
  strict and drops `paginate:` and `order:`, which were never read; either key is now an
  unknown-key error. The list use case's `execute(query?, options)` takes an optional
  `where`.
- **`nullable: false` with a `default:` is NOT NULL, and without one is a schema error
  (#736, #613).** `{ required: false, nullable: false, default: 0 }` used to emit a nullable
  column read as `number | null`. One rule (`src/schema/field-nullability.ts`) now decides
  every column, DTO and read type: `required: true` is NOT NULL; `nullable: false` plus
  `default:` is NOT NULL with a DB default and an optional create field; `nullable: true`,
  or neither declared, is nullable. `nullable: false` without a `default:` is refused.
  Regenerating adds `NOT NULL` to such columns; the migration fails if they hold NULLs.

### Added

- **`unique_indexes:` entries take `where:`, `nulls_not_distinct:` and a single field
  (#784).** `where: "<SQL>"` declares a partial unique index
  (`uniqueIndex(...).where(sql...)`). The predicate is raw SQL; this table's snake_case
  column names in it are rewritten to Drizzle column references, so drizzle-kit quotes
  them. A partial entry needs `name:`, and cannot also set `nulls_not_distinct: true`
  (drizzle-orm 1.0.0-rc.4 has no NULLS option on a partial index).
  `nulls_not_distinct: true` emits a `UNIQUE NULLS NOT DISTINCT` table constraint. An entry
  may now list one field.
- **Field key `timezone: false` (#796)**, on `type: datetime` only, keeps a wall-clock
  column as `timestamp without time zone`. It applies to entity fields and to junction and
  relationship payload fields. Its value reads back as a `Date` whose UTC fields are the
  wall-clock time. Use it for values that are genuinely wall-clock times, not to skip the
  migration.

### Changed

- **The semantic model imports `@pattern-stack/query-surface` (#694, SEM-4).** The emitted
  semantic model imports its vocabulary from the published package instead of a vendored
  `types.ts` mirror, which is no longer emitted. `@pattern-stack/query-surface` is an
  optional peer (`^0.3.1`); install it if you generate a semantic model. npm needs
  `--legacy-peer-deps`, because the package's optional `@nestjs/*` peers are `^11`
  (see CONSUMER-SETUP).
- `unique_indexes:` `name:` must be a lowercase snake_case identifier of at most 63
  characters (#784).
- New generation errors (#784): a `fields:` name that is not a column of the table;
  `tenant_id` listed on a tenant-scoped entity; two non-partial uniques over the same
  columns (including a field `unique: true` repeated as an entry); two constraints with the
  same name. `timezone:` on a non-datetime field, or a non-boolean `timezone:`, is an error
  (#796).
- **A job with a `read:` block refuses to generate without the integration subsystem
  (#745).** It used to exit 0 and then fail `tsc` with
  `TS2307: Cannot find module '@shared/subsystems/integration'`. `entity new` now stops at
  pre-flight, names the job and arm, and says to run
  `codegen subsystem install integration`.

### Fixed

- **Package mode: the write use cases of an `emits:` entity compile (#814).** The create,
  update and delete use cases imported `TypedEventBus` from
  `@pattern-stack/codegen/subsystems`, which exports only the `TYPED_EVENT_BUS` token, so
  every `emits:` entity failed `tsc` with TS2724 under `runtime: package`. The class now
  comes from the project's own generated bus, `<paths.generated>/events/bus`, the class
  `EventsModule.forRoot({ typedBus })` binds to the token. Vendored output is unchanged.
  Drop any post-generate rewrite of this import.
- **`api: false` barrels no longer export a missing controller (#811).** Entities with
  `api: false` or `api: { enabled: false }` got a module `index.ts` that exported a
  controller the generator never emits, so every such barrel failed `tsc` with TS2307. The
  barrel now exports the controller only when the entity has an HTTP surface. Delete any
  post-generate step that removed the export.
- **Entity names and plurals no longer collide with TypeScript globals or template locals
  (#813).** An entity named `record` emitted a `Record` type that shadowed `Record<K, V>` in
  its own repository, controller and list use case (TS2315). A plural such as `items`
  collided with the list use case's `const [items, total]` (TS2448/TS2454), and a plural
  such as `options` compiled but silently ignored the caller's `sort_by`. Generated code
  now writes every TypeScript lib type it names as `globalThis.<Name>` (except `Promise`,
  `Array` and `Date`), and a function that reads a Drizzle table export by name declares
  only camelCase locals, which no plural can match. This covers the backend module tree,
  the junction service and the frontend emitter. Regenerated files change spelling only.
- **`entity new --all` wires every `has_many` in one run (#815).** On a clean tree, a
  parent generated before its `has_many` target used to get no composition method
  (`<parent>Service.<relation>(…)`), and no import, constructor parameter or module
  provider for the target's repository, until the command ran a second time. A `has_many`
  is now wired when its target is generated in the same run or is already on disk. A
  single-file `entity new <file>` still wires a `has_many` only when the target has already
  been generated. `junction new` follows the same rule.
- **`api.includes.<route>.paths` accept the YAML relationship name (#742)** as well as the
  relation key: `paths: [line_items]` and `paths: [lineItems]` name the same edge. The
  emitted allowlist and the `?include=` wire format stay in relation keys. A segment that
  names no relation now fails generation with the relation keys available at that hop and,
  when one is close, "Did you mean '<key>'?". Existing allowlists emit byte-identical
  output.
- **The emitted catalog resolves `{ ref }` measures (#734).** `@pattern-stack/query-surface`
  resolves a named measure only from `model.catalog`, and the emitted catalog carried
  composites only, so every `{ ref }` failed (`aggregate: unknown measure ref "amount.sum"`).
  The catalog now spreads `measuresFromRegistry(analytics)` under the composites.
- **Studio roots every definition directory at the project's real path (#750).** With the
  project behind a symlink (macOS `os.tmpdir()`), listed paths came back relative to the
  wrong root and `kindForPath` classified nothing.

### Removed

- **`pattern: Integrated` carries no user-ownership finders (#746).**
  `IntegratedEntityRepository.findAllByUserId` / `findVisibleByUserId` and the service's
  `findAllByUser` / `findVisibleByUser` are gone. The pattern emits no `user_id` column, so
  on a global integrated table both threw on the first call. Declare user ownership with a
  `user_id` field and `queries: [{ by: [user_id] }]`.

### Docs

- `docs/consumer/drizzle.md` documents the emitted relations manifest, and that a raw
  `db.query.*` root is not tenant- or user-scoped by it; only the generated repository
  filters the root row (#751).

## [0.31.0] — 2026-10-04

**Breaking.** Relations v2 and the semantic model (#578): Drizzle 1.0, a typed relation
graph with includes scoped at every hop, repository tenant isolation, capability patterns,
the semantic-model vocabulary, and one backend pipeline. Upgrading from 0.30.0:

1. Install `drizzle-orm@1.0.0-rc.4` yourself, exactly — it is now a peer (#584).
2. Delete the config keys and entity-YAML keys this release removes. `codegen` now
   rejects every unknown key by name, so the first run lists them for you (#640, #677,
   #682, SEM-1 #590).
3. Regenerate with `codegen entity new --all`. Every emitted path for a multi-word
   entity changes to kebab-case (#695), and a project that never set
   `generate.architecture` was on the deleted `clean` pipeline — delete its old
   `domain/` / `application/` / `infrastructure/` / `presentation/` trees (#677).
4. Update hand-written repositories: `BaseRepository<TEntity, TTable, TRelations>`
   (#603, #587), and `BehaviorConfig.tenantScoped` is required (#585).
5. One-time edit to an existing standalone `worker.ts` (#652), and state `backend` on a
   hand-written `JobWorkerModule.forRoot` call (#656). See **Changed** and **Fixed**.

### Breaking

**Drizzle 1.0 is required, as a peer.** `drizzle-orm` is a **peer dependency**
(`^1.0.0-rc.4`) rather than a bundled dependency (#584) — install it yourself. The details
are under **Changed**.

**The v1 Drizzle `relations()` const is no longer emitted** (#583) by the entity or
junction templates. It is replaced by the generated v2 `defineRelations()` manifest (#586),
which is what `db.query.*` traversals now resolve against.

`BaseRepository` and every family repository take a **second, required
type parameter** — the concrete Drizzle table (REL-0, #603). Hand-written
repositories must change `extends BaseRepository<Contact>` to
`extends BaseRepository<Contact, typeof contacts>` (likewise
`IntegratedEntityRepository`, `ActivityEntityRepository`, `MetadataEntityRepository`,
`KnowledgeEntityRepository`, `JunctionIntegrationRepository`). There is no default
and no one-argument form. Generated repositories already emit it — regenerate.

`BaseRepository` and every family base also take a **third, required type
parameter** — the relation manifest's type (`BaseRepository<TEntity, TTable, TRelations>`,
REL-2, #587) — with no default, because a default would let a repository that forgot its
manifest compile and then silently accept no includes. Generated repositories are
regenerated; a hand-written one binds `typeof relations` from `<generated>/relations`.

`BehaviorConfig.tenantScoped` is a **required** field, not
optional-with-a-default (#585, ADR-042). Every `behaviors` literal in a hand-written
repository must state its posture — a repository that silently defaulted to `false` is the
failure this guards against. Generated repositories are regenerated. The feature itself is
under **Added**.

The `clean` backend architecture is deleted. There is one backend
pipeline (ARCH-0, #677) — named `clean-lite-ps` at the time, renamed to `backend` by
NAME-2 (#695) later in this release.

The config surface only the deleted `clean` pipeline read is gone (ARCH-1,
#682). `naming:`, `database:` and `behaviors:` are no longer config blocks; the 14
`locations.backend*` names and `locations.dbSchemaServer` / `dbSchemaClient` /
`dbMigrations` / `dbContextEngine` are no longer location names; and `folder_structure:`,
`file_grouping:` and `behavior_strategy:` are no longer entity-YAML keys. Each is now an
unknown-key error naming the key and the file — **delete those lines**. The backend
pipeline emits one module folder per entity with fixed file names and always extends a pattern
base, so none of them had a meaning left. `expose:` is unaffected (the frontend emitter
reads it), and the entity-level `behaviors:` list is a different, untouched key.

Every emitted file and folder is now **kebab-case** (NAME-2, #695/#684).
One rule, `src/config/file-naming.ts`: *the filesystem is kebab-case, the database is
snake_case*. A multi-word entity that emitted
`modules/deal_states/use-cases/find-deal_state-by-id.use-case.ts` now emits
`modules/deal-states/use-cases/find-deal-state-by-id.use-case.ts`. **Single-word
entities are unaffected** — they were already kebab, by accident. The SQL table name,
the `pgTable('…')` / `pgEnum('…')` arguments, column names and the Drizzle table export
(`export const deal_states`) are **unchanged**: they are database identifiers, not
paths. Consumers with a multi-word entity regenerate; anything that referenced an
emitted path by hand — an import in hand-written code, a path in a script or tsconfig —
must be updated. Hygen's inject guards key on import specifiers, so a project generated
across this change and not regenerated can double-inject.

The `clean-lite-ps` name is retired (NAME-2, #695). The one backend
pipeline is `templates/entity/new/backend/`; `prompt-extension.js` is
`backend/entity-locals.js` and exports `buildBackendLocals`; the `clp*` template locals
lose the prefix. This matters only to a consumer that reached into the package's
template tree — the CLI surface is unchanged. `src/config/case-converters.mjs` is
deleted (it had no importers after ARCH-1).

The entity `analytics:` vocabulary is replaced by the semantic-model
vocabulary (SEM-1, #590, ADR-045). The old, MetricFlow-shaped keys were parse-only — no
template, emitter or parser read them — so they are replaced outright, with no aliases:
  - **`generate.analytics: none | cube` is now `generate.semantic: boolean`** (default
    `false`). `generate.analytics` is rejected by name, pointing at `generate.semantic`.
  - **The field schema is strict.** `FieldDefinitionSchema` is now `.strict()`, so a field
    still carrying a removed key fails by name instead of parsing to a field with no tags.
    Removed field keys: `measure`, `analytics_aggregation`, `agg_time_dimension`,
    `non_additive_dimension`, `dimension`, `dimension_type`, `time_granularity`,
    `is_partition`, `entity`, `entity_type`, `entity_role`, `analytics_visibility`,
    `semantic_expr`, `semantic_label`. Keys and roles come from `relationships:` /
    `roles:`; labels and visibility already ride `ui_label` / `ui_visible`.
  - **Entity level:** `analytics.measure_packs` and `analytics.cube_name` are deleted, and
    `analytics.metrics:` is retyped to `ratio` / `derived` / `cumulative`. The `simple`
    metric type is gone — a simple metric is a measure-tagged field. Metric `filter`,
    `description`, `window` and `grain_to_date` are dropped.
  - **The Cube.js runtime is deleted** — `runtime/analytics/**`,
    `runtime/subsystems/analytics/**` (`IAnalyticsQuery`, its tokens, module, cube and
    noop backends) and the optional `@cubejs-client/core` peer. `WithAnalytics` (the
    service mixin) is unrelated and stays.

  The replacement vocabulary is under **Added**.

An entity may declare **only one inheritable spine base** (CAP-1, #593,
ADR-041). The backend used to take its base class from `patterns[0]` and silently drop
every later pattern's `repositoryClass` / `serviceClass`, so `patterns: [Integrated,
Activity]` validated and emitted only `IntegratedEntityRepository`. Positional selection is
deleted: the spine is the one declared domain pattern that contributes a base class,
wherever it sits in the list, and two such patterns are an error at validation
(`pattern_multiple_spines`) and at generation, naming both. Express the second as a
`kind: 'capability'` pattern (see **Added**). Two related rules:
  - **An app pattern may not reuse a library pattern's name** (CAP-3, #595). An app
    `domain` / `capability` pattern named like a library one (`Integrated`, `Actor`,
    `Communication`, …) used to shadow it silently; it is now a load error naming both.
  - **Pattern config on the repository is public.** Every capability config is emitted as
    `override readonly <cap>Config = { … } as const` (CAP-3): a mixin shipped in `runtime/`
    declares its surface through an interface, which cannot carry `protected`. A public
    override still fills a consumer mixin's `protected` declaration.

`codegen.config.yaml` is validated **strictly, on every command** (#640) — an
unknown or removed key stops the command with an error naming the key and the file. With
the removals in this release (`generate.architecture` and its toggles, `naming:`,
`database:`, `behaviors:`, `paths.subsystems`, `paths.entities_dir`, `generate.analytics`,
and the keys under **Removed**), an existing config will very likely need lines deleted
before the first run. Details under **Changed**.

**Two `belongs_to` onto one target key their members by the relationship name** (#731). A
declared non-self `belongs_to` now names its service parent-fetch method and its Integrated
`<key>ExternalId` write key after the **relationship**, not the target: `owner: { target: user }` emits
`owner()` / `ownerExternalId`, not `user()` / `userExternalId`. Regenerate, and rename callers. Details
under **Fixed**.

### Added

- **Studio has a light theme that follows the system** (#756). Every colour token is a
  `light-dark()` pair, `data-theme` on `<html>` pins it either way, and the header has an Auto / Light /
  Dark toggle. The graph library's theme, the edge-kind table and the YAML editor follow it. The runbook
  screenshots are captured in both themes (`<n>-<name>.png` / `<n>-<name>.light.png`).
- **The semantic-model vocabulary** (SEM-1, #590, ADR-045) — the field tags the semantic
  query layer consumes:
  - On a field: `role: measure | dimension`; `agg` **or** `aggs` from
    `count | count_distinct | sum | avg | min | max`; `additivity: additive | semi | non`
    (required on every measure — it cannot be inferred from the type); `time: true` (on
    `date` / `datetime` only, never on a measure).
  - On the entity: `analytics.metrics:` of type `ratio` (`numerator` / `denominator`),
    `derived` (an `expr` **tree** of `{ ref }`, `{ lit }` and `{ op, left, right }`, not a
    string) or `cumulative` (`measure`, `order_by`, `partition_by`). The catalog is one
    flat namespace across entities, so a metric declared on one entity may name legs on
    another.
  - Atomic catalog keys follow the consuming package's rule: `<field>.<agg>` per entry when
    `aggs:` is declared, the bare `<field>` when `agg:` is.
  - Per-file rules are schema refinements. Cross-entity rules — a leg that names no
    declared measure, an atomic key owned by two entities, a duplicate metric name, a
    metric named like an atomic key, a `cumulative` `order_by` / `partition_by` that is not
    a field of the measure's own entity — live in `validate-semantic.ts`, run by
    `entity validate` / `project inspect` and by the `entity new` pre-flight, which fails
    the run.
- **`<generated>/semantic/` — the semantic model emitter** (SEM-2, #591; SEM-3, #592). With
  `generate.semantic: true`, `entity new` writes `semantic/{types,model,index}.ts`, whose
  `buildAggregateModel()` returns the `AggregateModel` (`registry`, `analytics`, `tables`,
  `colByDbName`, `catalog`) the semantic query layer runs against. It is **declared from
  the parsed entity set**, never by walking Drizzle relations; the only Drizzle object read
  is `getColumns()` for the column map.
  - Registry entries are keyed by entity name; a junction by its `<a>_<b>` name, with two
    `belongs_to` edges and an inverse `has_many` on each endpoint. Relationship keys are
    the YAML names. `has_one` is emitted; `through:` and EAV are not.
  - Junction entries carry exactly the columns the junction table has, and no `id`.
  - Columns contributed by `behaviors:` (`created_at`, `updated_at`, `deleted_at`) reach
    `analytics.fields` as dimensions, so they can be filtered and grouped (SEM-3). `time:
    true` is never derived — which column is the time axis is the author's call.
  - Only **composite** catalog entries are emitted; the consuming package derives the
    atomic ones from the field tags.
  - The vocabulary types are vendored in `types.ts` until the query package publishes.
  - Emission is warn-but-don't-fail: nothing in a generated project imports the model, so
    a failure prints a warning rather than failing the run.
  - Gates: a golden snapshot (`test/semantic-golden/`), the relationship smoke (whose CRM
    fixtures carry analytics tags, so the emitted tree is type-checked), and a fan-out-trap
    demonstration against the real query engine, which skips with a printed reason until
    that engine loads on Drizzle 1.0.
- **Capability patterns: `kind: 'capability'`** (CAP-1, #593, ADR-041). A third pattern
  kind, beside `domain` and `orchestration`, for behaviour that is layered on rather than
  inherited. A capability declares a `mixin` + `mixinImport` (both or neither),
  `forwarderMethods`, `configProperty`, `configSchema`, `columns` and `impliedBehaviors` —
  never `repositoryClass` / `serviceClass`. Declare one with `defineCapabilityPattern()`.
  - Capability mixins wrap the repository's spine base in declaration order (rightmost
    outermost): one capability inlines as `WithA(Spine<…>)`; two or more get a generated
    `<entity>.composed-base.ts`. Without capabilities the repository is unchanged.
  - Each `forwarderMethods` entry becomes a non-`async` service method typed from the
    repository's own (`Parameters<>` / `ReturnType<>`), so no signature is declared twice.
  - `config: { <Capability>: {…} }` on the entity is validated against the capability's
    `configSchema` and emitted on the repository as `override readonly <cap>Config`.
  - A forwarder that collides with another capability's, a `queries:` finder or a
    relationship forwarder fails generation.
  - `runtime/base-classes/capability-mixin.ts` (`RepositoryCtor`, `EntityOf`, `TableOf`,
    `CapabilityCtor`) is the shape a mixin is written against; a mixin reads through the
    repository's own `baseQuery()` / `scopeAnd()`, so tenant, soft-delete and
    `userTracking` scope apply with no parameter.
  - New gate `just test-smoke-capability`, in `just test-all`, compiles a three-capability
    fixture against the real bases in both runtime modes.
- **The `roles:` block — named, typed edges to actor entities** (CAP-2, #594). A top-level
  sibling of `fields:` / `relationships:`:

  ```yaml
  roles:
    host:      { target: contact, cardinality: one, column: host_contact_id }
    attendees: { target: contact, cardinality: many, via: meeting_contact }
  ```

  `cardinality: one` becomes a `belongs_to` keyed by the **role** name (so two roles to one
  target stay two edges) and rides the existing FK column / index / `on_delete` path —
  indexed by default, `on_delete: restrict` by default, the column defaulting to
  `<role>_<target>_id`. `cardinality: many` emits nothing: `via:` must name the existing
  junction between the two entities. The block is strict at every level. A role's target
  must declare `Actor`, and `roles:` and `Communication` must appear together; these are
  checked by `entity validate` and by the `entity new` pre-flight, which refuses the
  entity. The CLI now loads app patterns before it validates, so `entity validate`,
  `project inspect` and `project graph` stop reporting app patterns as unknown.
- **`Actor` and `Communication` library capabilities** (CAP-3, #595), with runtime mixins
  `WithActor` and `WithCommunication`.
  - `patterns: [<spine>, Communication]` + `roles:` gives the repository
    `findByRole(role, actorId)` (`role` typed to the declared role names; a many-role is an
    `EXISTS` over its junction) and `participants(id)` (`{ role, target, id }[]`, ids only,
    one `UNION ALL`). Both are forwarded on the service.
  - `patterns: [Actor]` takes a required `config: { Actor: { kind: individual } }` or
    `{ kind: group, members: <has_many name> }` and gives the repository
    `memberPredicate(actorId): SQL` over its own table, for use in its own reads. It is not
    forwarded.
  - The emitted `communicationConfig` / `actorConfig` carry live table handles, resolved
    from the junction's and member entity's own YAML. A missing or invalid config, or a
    `members:` that does not name a `has_many`, is a generation error.
- **Frontend relation graph + typed traversal accessors** (#589, ADR-044 §5, FE-REL). The
  frontend emitter now writes a `graph/` tree beside the collections: `graph/descriptor.ts` (the
  client relation graph, a runtime value keyed by `entity.plural` with the YAML relationship names
  camelCased — **the same keys `relations.ts` uses**, so one name works on both sides of the wire),
  one `graph/<entity>.ts` per `electric` entity with edges, and `graph/index.ts`. Each accessor
  module is fully generated and carries `<Entity>Include`, `<Entity>Graph<I>` and
  `use<Entity>Graph(id, include)`: a to-one hop types as `T | undefined`, a to-many as `T[]`, a
  relation that was not included is not on the result type, and a misspelled relation name is a
  compile error — nested or not. Include depth is 2 (a to-one of a branch target joins into that
  branch's own query).

  The descriptor is built by calling **REL-1's own** `buildRelationGraph`, not by re-reading the
  YAML, and `test/frontend-graph-golden/` asserts the two agree edge-for-edge (charter I1).

  Query count is `1 + <to-many relations of the root>`, fixed when the file is written and visible
  at the top level of the hook; a branch that was not included returns `undefined` from its query
  function, which `useLiveQuery` treats as disabled, so it does not run. There is no loop in the
  generated module that could produce an N+1 (charter I4).

  **Junctions get a collection.** A `through` hop joins the link rows, so they have to be in the
  browser: one `collections/<junction>.ts` per junction, electric-only (`junction new` emits no
  controller, so junction rows have no REST surface), with a composite `getKey` because a junction
  table has no surrogate `id`. Its row type is consumer-owned in `locations.dbEntities` like every
  other. Junction rows are reachable as a to-many hop from either parent, **not** as a traversal
  root — the client store has no entry for a junction, so REL-1's junction-rooted edges are dropped
  from the client projection with a warning naming the hop that does work.

  Two bounded cases, both loud rather than silent: an `electric` root reaching a non-`electric`
  target is a **generation error** that fails `entity new` naming both entities and the relation
  (no id-set bridge in v1 — it needs a list-filter contract REL-2's allowlist does not define); and
  an `api` root is a **deferral**, its edges still declared, its accessors waiting on REL-2's
  include allowlist, reported by the CLI and written into the descriptor's own header.

  `just test-smoke-frontend` gains the relation fixtures (self-reference, `has_many`, a real
  `junction new` run) and a **type gate**: consumer-shaped code compiled against the generated tree
  in which every promised property is a real assignment and every promised error is a real
  `@ts-expect-error`, so a change that loosened the types fails the gate instead of passing it.
- **Typed `with` includes, scoped at every hop** (#587, ADR-044 §1/§6/§7). A
  nested read is now a generated read: `findById(id, { with })`,
  `list({ …, with })`, the plain `queries:` finders and the FK-traversal methods
  take a typed include, resolved as ONE statement from one root.
  - **Every hop carries the guards.** `<generated>/relations.ts` emits
    `where: { RAW: (t) => hopScope(t, <TARGET>_SCOPE, '<source>.<key>') }` on
    every relation whose target declares a scope (`tenant_scoped` /
    `soft_delete` / `user_tracking`), plus one `ScopeConfig` constant per scoped
    table. The predicate is a property of the RELATION, so the `with:` lateral,
    the `where: { <relation>: … }` EXISTS form and a hand-written `db.query.*`
    all carry it. A graph that declares no scope anywhere emits neither the
    import nor the constants, so its manifest is byte-identical to before.
  - **One predicate builder** — `runtime/base-classes/scope-filters.ts` —
    behind the root (`scopeAnd`), the RQBv2 root filter (`rootScopeRawOn`) and
    each hop (`hopScope`). `BaseRepository.scopePredicate()` /
    `tenantPredicate()` are one-line handles over it. `column()` moved to
    `runtime/base-classes/table-columns.ts`; both it and `tenantPredicateFor`
    are re-exported from `base-repository.ts`, so no import path changed.
  - **The HTTP include allowlist** (charter I6). `api:` accepts an object form,
    `api: { enabled?, includes? }`, where `includes` is keyed by generated read
    route (`find_by_id`, `list`, finder names) and each route declares
    `max_depth` + `paths` as dot paths over relation keys. The emitter compiles
    them into `<generated>/api-includes.ts` as `as const satisfies` literals; a
    client sends `?include=a,b.c` and the controller looks each path up and
    merges the fragments — it never builds a tree from client input. A path the
    allowlist does not name is `400 { code: 'include_not_allowed', path }`, and
    a route with no entry exposes nothing. Absent `api.includes` is the state
    every entity is in today, so no HTTP behaviour changes until a consumer
    opts in.
  - **Generation-time errors, not runtime ones:** a path naming a relation the
    entity does not have, a path deeper than its route's `max_depth`, a route
    key that is not a generated read route, an allowlist declared beside
    `api: false`, and a path traversing an `api: false` entity all fail the
    command. The last one withdraws ADR-044 §7's "unless the allowlist names
    it" — see its 2026-09-20 revision note.
  - `<generated>/relations.ts` also exports `Relations`, `IncludeOf<TTable>` and
    `ResultOf<TTable, TWith>`; each generated repository exports
    `<Entity>Include`, `<Entity>Result<TWith>`, `<Entity>NoInclude` and
    `<Entity>ApiResult`. `TWith` is inferred at the CALL SITE — annotating an
    include literal widens it and loses the exact result shape.
  - `ListOptions` gained `sort?: SortTerm[]` (column keys + directions). The
    generated list use-case emits that instead of a rendered `orderBy`: RQBv2
    aliases the root table, so a pre-rendered fragment names a table that is not
    in scope there. A raw `orderBy` combined with a `with` now throws.
  - Services gained a `findById` / `list` pass-through so an allowlisted include
    reaches the repository. The typed navigator and the deletion of the
    CGP-358b composition methods are still REL-3's.
  - **Every `RAW` predicate renders against the table the relational query
    builder hands its callback**, never one closed over from the enclosing
    scope. RQBv2 aliases the root (`from "regions" as "d0"`), so the other form
    emits an invalid FROM-clause reference and no include on a scoped entity can
    execute. Banned by shape in `no-untethered-raw-callback.test.ts`, pinned in
    SQL, and executed end-to-end through a generated repository against real
    Postgres.

- **`<generated>/relations.ts` — the v2 relation manifest** (#586, ADR-044). A
  whole-set TS emitter (`src/emitters/relations/`) writes one
  `defineRelations()` over the generated schema barrel, derived from the entity
  YAML: `belongs_to` / `has_many` / `has_one` from `relationships:`, and the
  many-to-many `.through()` hop plus the junction's own edges from each
  `Junction` pairing. Relation keys are the YAML relationship names; target
  tables resolve through the cross-entity registry (the target's own `plural`).
  It regenerates on every `entity new` / `junction new` / `relationship new`,
  and `project init` writes the empty shape so a zero-entity project compiles.
  No `alias` is emitted: every relation carries an explicit `from`/`to`, which
  is the only case Drizzle would consult one.
  - The emitted `database.module.ts` now passes it —
    `drizzle({ client: pool, relations })` — and
    `export type DrizzleDB = NodePgDatabase<typeof relations>`, so
    `db.query.<table>.findMany({ with: … })` is typed end to end.
  - A **relation-key collision** (two declarations claiming one key on one
    table) fails the command instead of warning: the manifest is imported by
    `database.module.ts`, so continuing would emit a project that does not
    compile.
  - Repository `with` includes, per-hop scoping and the HTTP include allowlist
    are **not** part of this change — see REL-2.
- **Repository-level tenant isolation: `tenant_scoped: true`** (#585, ADR-042).
  An entity YAML flag that makes every generated read and every by-id write
  filter by the ambient tenant, and every `create()` stamp it. One declaration
  drives five emissions: a nullable `tenant_id uuid` column, an index on it,
  `tenantScoped: true` in the generated `BehaviorConfig`,
  `scopeEnforcement = 'strict'` on the repository, and a `tenant_id` prefix on
  every uniqueness constraint the entity declares — so two tenants may hold the
  same natural key.

  The tenant travels on the existing `RequesterContext` ALS as
  `tenantId?: string | null`, alongside the `userId` the `userTracking` scope
  already rides. Three states, all meaningful: a string scopes to that tenant,
  an explicit `null` selects the null-tenant partition (system / cross-tenant
  rows), and an **absent** tenant is an error — `strict` is the default for a
  tenant-scoped entity and there is no opt-down. A missing boundary throws
  rather than quietly reading the union of every tenant.

  A payload cannot name a tenant. `scopeAnd()` guards which rows a statement
  can reach, not what is written into them, so `create()` and `update()` also
  reject a `tenant_id` that disagrees with the ambient one
  (`CrossTenantWriteError`) — an agreeing value is fine, so round-tripping a row
  still works.

  `withTenantScope(tenantId, fn)` and `withAllTenants(fn)` are the escape
  hatches, next to the existing `withUserScope` / `withOrgScope` /
  `withSuperuserScope`. They are deliberately **not** symmetric:
  `withAllTenants` is a *read* hatch — reads see every tenant, an insert must
  name its owner, and a by-id update or delete is refused outright, because with
  the filter dropped it would match whichever tenant owns that id.
  `withTenantScope` is how you write across the boundary deliberately.

  Background work enters the scope by itself — `JobWorker` wraps each handler in
  the run's own persisted tenant, with `scope: 'superuser'` on the user axis
  (a job is a tenant-level actor, not a user), so a repository read inside a
  handler is scoped with no plumbing in the handler.

  `ON CONFLICT` upserts, which no `WHERE` can reach, are covered too: the
  Integrated conflict target becomes `(tenant_id, provider, external_id)`,
  backed by a `unique(...).nullsNotDistinct()` constraint. The two paths that
  cannot be made safe fail closed instead — `MetadataEntityRepository.upsertMany`
  with a caller-supplied conflict target throws, and
  `tenant_scoped` + `eav_value_table` is a generation-time error (#703).

  Proven by a cross-tenant integration suite against real Postgres: a read, a
  write, an upsert and a delete from tenant A cannot see or touch tenant B's
  rows, a missing tenant throws, and a job runs inside its own tenant. Neutering
  the predicate fails 27 of those assertions.

  `BehaviorConfig.tenantScoped` is now required — see **Breaking**.
- **`codegen studio` — a local web UI over the generator** (STUDIO-0, #698).
  Serves the entity graph, a YAML editor that validates before it writes, a
  relationship form, and Generate with live output and a diff of what changed.
  Binds **127.0.0.1 only**, with no auth — the bind address is the security
  boundary, not a default to loosen. `--port` (default 5178) picks the port.

  The server never reimplements generation: every operation shells the real CLI
  with `--json` and parses its payload, through one helper. Every
  client-supplied path is resolved inside the project directory — absolute
  paths, `..` traversals and symlinks pointing outside are rejected, including
  for a file that does not exist yet. A `PUT` is validated against the matching
  schema before it touches disk and returns `422 {issues}` carrying real Zod
  issue paths; a YAML syntax error comes back through the same channel as one
  synthesized issue.

  From a checkout, `just studio` runs the server and the UI's Vite dev server
  together, and `just studio-demo` builds a real generated demo project for it
  to operate on, deriving its Postgres from `test/scaffold/harness-env.ts`.

- **`SerializedRelationship.role`** (#698). `ParsedRelationship.role` (CAP-2)
  never reached the serialized graph, so a role-derived `belongs_to` was
  indistinguishable from an authored one in `project graph --json`. The entity
  map and the edge list now go through one `serializeRelationship`, rather than
  each carrying its own field-by-field copy — which is how the edge copy came
  to drop the field.

### Changed

- **A field FK to a host-owned table emits a plain column** (#636). A field-level
  `foreign_key: <table>.<column>` naming a table that no entity YAML generates —
  a tenants table, a users table from an auth provider — now emits the column
  with no `.references()` and no import, instead of an import of a module
  codegen never writes. Codegen emits a DB-level FK only for tables it
  generates; referential integrity for a host-owned table is the host's. The
  `tenant_id` column above is exactly this shape.
- **`DrizzleClient` is now generic over the relations manifest** (#586):
  `DrizzleClient<TRelations extends AnyRelations = AnyRelations>`, replacing
  `NodePgDatabase<any>`. The published runtime stays relations-agnostic (it can
  never see a consumer's manifest); a concrete
  `NodePgDatabase<typeof relations>` widens to it, and generated code reaches
  the typed handle through the generated `DrizzleDB`. Existing uses that wrote
  `DrizzleClient` unparameterised are unaffected.
- **Capability patterns are checked more strictly at generation** (#688). A
  `kind: 'capability'` pattern must declare a `mixin` or `forwarderMethods` —
  `columns` alone is rejected (pattern columns are collision-checked, never
  emitted). A `config: { <Capability>: … }` block for a capability with no
  `configSchema` is an error instead of an unvalidated `<cap>Config` property.
  A capability method named like an FK-traversal `findBy<Fk>` method or one of
  the spine's inherited methods fails `entity new` instead of consumer `tsc`.
- **`codegen dev` pushes the schema with the project's own drizzle-kit**
  (`bunx --no-install`), never a globally fetched `@latest` (#688).

- **`codegen.config.yaml` is validated, strictly, on every command** (#640).
  One schema (`CodegenConfigSchema`) is parsed once for the CLI and every
  generator it runs. An unknown or removed key, or a wrong value, stops the
  command with an error naming the key, the file and the keys expected there;
  it exits 1. There is no warning mode and no flag to skip validation.
  `--config <path>` now reaches the entity, junction and relationship
  generators too (they used to read `./codegen.config.yaml`).
  `project scan --write` writes only keys the schema declares.
- **Every `paths.*` key has one default, and every command and scaffold
  uses it** (#642, #566, #612). `paths.backend_src` defaults to `src` everywhere.
  The `clean` pipeline used to fall back to `app/backend/src`. `generated`,
  `subsystems`, `modules_dir` and `orchestration_src` default under
  `backend_src`. `paths.entities` has no second candidate: a configured
  directory that does not exist no longer falls back to `entities/`.
  `project init` honours an existing config: `app.module.ts`, `main.ts`,
  `schema.ts`, `shared/**`, the barrels, `example.yaml` and the tsconfig
  aliases / `include` follow `paths.*`, and the emitted imports are computed
  relative to each file. `subsystem install` (`worker.ts`, the `main.ts` hook,
  `app.module.ts`) does the same. The no-events `EventOfType<T>` placeholder
  now uses `T`, so consumers with `noUnusedParameters` compile.
- **`paths.modules_dir` is honoured by every emitter; `paths.subsystems` is
  removed; the `patterns:` default follows `backend_src`** (#645). Every
  clean-lite-ps entity, relationship and junction module, the generated
  barrels, the integration assemblies and the library-capability imports are
  placed under `paths.modules_dir` (default `<backend_src>/modules`), and
  `project init --with-tsconfig` adds it to `include` when it lies outside
  `backend_src`. `paths.subsystems` is gone — the runtime lives at
  `<backend_src>/shared/subsystems`, the only place `@shared/subsystems/*`
  reaches; a config that sets it is an unknown-key error. `patterns:` defaults
  to `<backend_src>/patterns/*.pattern.ts` (was `src/patterns/*.pattern.ts`
  regardless of `backend_src`), and an explicit `patterns: []` now means no app
  patterns instead of the default.
- **The `events:` block's `extensions.drizzle` example is fully commented
  out** (#640). The block used to leave `extensions:` / `drizzle:` live with
  no values, which parses as `null`.
- **Your app no longer reads `codegen.config.yaml` at boot** (#643). The
  values it needs — `openapi.*`, `auth.devAllowAnonymous`, `jobs.pools` — are
  validated by `codegen` and written into a new generated file,
  `<paths.generated>/app-config.ts` (`openapiConfig`, `authConfig`,
  `jobPools`), rewritten on `project init`, every `entity new` and
  `subsystem install`/`remove`, `subsystem install openapi-config` and both
  `project upgrade-*` codemods. The generated `main.ts`, the blocks
  `project upgrade-openapi` / `upgrade-auth` patch in, the subsystem barrel
  and `worker.ts` import it. **Editing one of these keys now takes effect on
  regeneration, not on restart**; a bad value fails the regeneration naming
  the key, where a malformed file used to boot with Swagger and the auth
  escape hatch silently off. The app no longer needs `yaml`. An existing
  hand-owned `main.ts` that reads the YAML keeps doing so until you re-run
  `project upgrade-openapi` on a fresh block (or copy the CONSUMER-SETUP
  excerpt).
- **Jobs pools are passed in, not loaded** (#643). `loadPoolConfig` and
  `JobWorkerModuleOptions.configPath` are removed. `JobsDomainModule.forRoot`
  takes `pools` (the generated `jobPools`) and binds the resolved map under
  `JOB_POOL_CONFIG`; `JobWorkerModule.forRoot` takes `domainModulePools`;
  `resolvePoolConfig` / `poolOverrideIssues` are exported. Setting `queue` or
  `reserved` on a framework pool, or leaving `queue` / `concurrency` off your
  own pool, is now a generation error (the framework-pool case used to be
  silently ignored). The `jobs:` block `subsystem install jobs` writes no
  longer restates the five framework pools — its `pools:` example is
  commented.
- **The standalone `worker.ts` carries no config value** (#652). Its
  `JobWorkerModule.forRoot` options — `jobs.backend`, `jobs.extensions.*`,
  `jobs.pools` — are now `jobWorkerOptions` in the regenerated
  `<paths.generated>/app-config.ts`, built by the same rule as the embedded
  worker in `<generated>/subsystems.ts`. Editing `jobs.backend` or a
  `jobs.extensions` knob used to reach the API on regeneration and never the
  worker (they could run different backends). **One-time manual edit for an
  existing `worker.ts`** (emit-once, so `codegen` never rewrites it; `subsystem
  install jobs` prints this when it finds the old shape):

  ```ts
  import { jobWorkerOptions } from './generated/app-config'; // replaces `import { jobPools } …`
  // …
      JobWorkerModule.forRoot(jobWorkerOptions),                 // replaces forRoot({ mode: 'standalone', … })
  ```
- **One module-tree rule** (#649). `src/config/module-tree.ts` (shipped) is the
  clean-lite-ps `<modules_dir>[/<context>]/<plural>` rule the entity templates,
  the `modules.ts` / `schema.ts` barrels and the integration assemblies all
  read. No output change.
- **`project upgrade-auth` follows `paths.*`** (#643). It patched
  `src/app.module.ts` / `src/main.ts` regardless of `paths.backend_src`.

- **Drizzle 1.0 (`drizzle-orm@^1.0.0-rc.4`)** (#584). `drizzle-orm` moves from
  `dependencies` to `peerDependencies` so a consumer resolves exactly one copy —
  generated code and the package's runtime base classes must share one
  `PgTable` type identity. The emitted `database.module.ts` moves to 1.0's
  constructor: `drizzle({ client: pool })` (1.0 **removed** `schema` from the pg
  config) and `export type DrizzleDB = NodePgDatabase` in place of
  `ReturnType<typeof drizzle<typeof schema>>`. The generic slot on
  `NodePgDatabase` is the `defineRelations()` manifest, which #586 fills (above).
  New consumer doc: `docs/consumer/drizzle.md`, including drizzle-kit 1.0's
  changed `generate` layout (one directory per migration, no `meta/_journal.json`,
  snapshot `version: 8`).

### Fixed

- **A junction with a multi-word endpoint compiles** (#730). `junction new` imported each endpoint's
  entity, repository and module at a snake stem beside the kebab folder
  (`../fantasy/fantasy-teams/fantasy_team.entity`), so `fantasy_team × player` emitted 12 `tsc` errors. The
  specifiers now point at the files the endpoint's own emission writes (`entityModuleNaming`). Regenerate
  junctions with a multi-word endpoint.
- **A `has_many` onto a multi-word target gets its composition method** (#738). The two-pass existence check
  looked for a snake `<target>.entity.ts`, so `league.fantasy_teams()` / `player.game_logs()` were silently
  never emitted. It now looks for the emitted kebab stem.
- **Two `belongs_to` onto one target compile** (#731). `game.home_team` + `game.away_team → nba_team`
  imported `nba_teams` twice into the entity file, and keyed the per-edge members by the *target*: two
  `nba_team()` service methods and two `nba_teamExternalId` Integrated write keys. The entity file now imports
  each parent table once, and the members are keyed by the relationship name (see **Breaking**; the
  `homeTeam`-style casing is #494 / #697's).
- **`type: string_array` is a real Postgres array** (#281, #735). It emitted a `text` column with a
  `z.unknown()` DTO, so the generated create/update use-cases did not compile. It now emits
  `text('x').array()`, `string[]` on the entity, and `z.array(z.string())` in both DTOs (and `string[]` in an
  Integrated sink's copy-through). With `choices:` it is an **array of the enum**
  (`xEnum('x').array()`, `z.array(z.enum([...]))`) where it used to collapse silently into a single enum
  column. The relationship and junction pipelines' extra fields follow the same rule. Regenerate, and migrate
  any `text` / enum column that was declared `string_array`.
- **The emitted frontend tree did not compile in a real install** (#620). The four `@tanstack/*`
  packages in the version-pairing contract each pin `@tanstack/db` **exactly** and release in
  lockstep, but `deps.ts` ranged them with carets — so a consumer installing exactly what codegen
  told them to got **four** `@tanstack/db` copies (0.5.33 / 0.6.1 / 0.7.0 / 0.9.2), four type
  identities, and `createCollection(electricCollectionOptions(...))` failed to type-check. The
  frontend analogue of the dual-`drizzle-orm` hazard the 1.0 bump fixed.
  - `@tanstack/db`, `@tanstack/react-db`, `@tanstack/electric-db-collection` and
    `@tanstack/query-db-collection` are now pinned **exactly** to the set that agrees
    (`0.5.33` / `0.1.77` / `0.2.41` / `1.0.30`). The pins alone collapse the tree to one copy on
    bun and npm. `project init` also merges a belt-and-braces
    `overrides: { "@tanstack/db": "$@tanstack/db" }` entry, which keeps one copy should a
    transitive range ever disagree with the pin.
  - **Re-running `project init` corrects the lockstep set.** An existing frontend `package.json`
    whose entry for any of those four is not the pin — the caret ranges earlier `project init`
    wrote, or one package moved without the others — is rewritten to the pin, and init names
    each rewrite. Every other entry, overrides included, is still only added when missing.
  - `@electric-sql/client` joins the contract: the emitted electric collections import
    `snakeCamelMapper` from it, and it previously resolved only by hoisting.
  - `@pattern-stack/frontend-patterns` deliberately **stays** on the `0.2.0-alpha` line — the
    `1.0.0` published on npm ships no sync layer (no `createStore` / `createEntityHooks`) and is
    not dist-tagged `latest`.
  - New gate `just test-smoke-frontend`, in `just test-all`: scaffolds with
    `generate.frontend: true`, installs the contract from live npm, asserts exactly one
    `@tanstack/db`, and type-checks the emitted tree. The emitted frontend tree was previously
    type-checked nowhere, which is why this shipped unnoticed.
- **Cross-entity names come from the target's own YAML** (NAME-0, #630, #611; NAME-1, #633).
  `belongs_to`, `has_many`, field `foreign_key:`, the EAV definition table, junction
  endpoints and `relationship new` endpoints built another entity's table export and folder
  with `pluralize()` and a hand-built `'../<plural>/'` path, so an irregular `plural:` or a
  `context:`-nested entity on either side of an edge produced an import that did not
  resolve. They now read the target's YAML. A missing target YAML is a generation error
  naming the directory searched, and two YAMLs declaring the same `plural:` is a load error
  naming both files.
- **One repository dependency per target** (#632). An entity with both a `belongs_to` and a
  `has_many` to one target imported that repository twice and declared two constructor
  parameters for it, which failed `tsc` (TS2300). The service and module now get one
  deduplicated list.
- **Every generated FK callback is annotated `(): AnyPgColumn =>`** (#631). Only a self-FK was
  annotated, so two entities with FKs to each other (or a longer cycle) failed `tsc`
  (TS7022 / TS7024).
- **Junction and relationship templates resolve runtime imports by runtime mode** (RT-0,
  #624). They hardcoded `@shared/*` imports, so a junction or relationship generated in
  package mode did not compile. Vendored output is unchanged.
- **The list use-case compiles for an entity without `timestamps`** (#604). Its default sort
  was `desc(<table>.createdAt)` whatever the entity declared; it now falls back to the
  primary key. `search` had the same defect and is fixed with it.
- **Repository finders keep the soft-delete and `userTracking` filters** (#616).
  Finders built on `BaseRepository.baseQuery()` — the clean-lite-ps, junction
  and relationship `queries:` finders and the Integrated / Activity / Metadata
  family finders — passed their leaf predicate to `.where()`, which replaces the
  scoped builder's condition rather than adding to it, so the soft-delete
  exclusion and the `userTracking` scope were dropped. `count()` assembled its
  own copy of those conditions rather than sharing one. Every leaf
  predicate now goes through `baseQuery(<predicate>)` / `scopeAnd()`, the one
  place the filters are assembled, and a shape test forbids `.where()` on a
  `baseQuery()` builder in `templates/` and `runtime/`. Regenerate to pick up
  the fixed finder bodies.
- **The integration assembly picks the spine by composition** (#688). An entity
  with `patterns: [Actor, Integrated]` + `surface:` now gets its integration
  assembly module and default sink; the emitter used to read `patterns[0]` and
  skip them, while the repository inherited the Integrated write surface.

- **Re-running `entity new` no longer deletes junction wiring from the parents**
  (#678, JUNC-0). A junction's fan-out onto its two parents (`attach<X>` /
  `detach<X>` / `<xs>List` / `<xs>SetPrimary`, the `forwardRef` service property
  and the junction module import) used to be injected by `junction new` into
  files `entity new` owns, so any later `entity new` silently wiped it. The
  parents' own clean-lite-ps service + module templates now render it from
  `junctions/*.yaml`; `junction new` re-renders both parents through the same
  path instead of injecting. The two commands, in any order, give identical
  files; deleting a junction YAML (or setting `expose_on_parent.<side>: false`)
  removes that fan-out on the next run; `junction new` no longer requires
  `entity new` to have run first. The generated methods are unchanged; the
  parents' import layout and comments are not (one `@nestjs/common` import, no
  `// junction:<name>:<side>-fan-out` markers). `entity new` now rejects the run
  on any YAML under `junctions/` that does not parse, is not `pattern: Junction`,
  fails the schema, or names an entity with no YAML — previously such a file was
  skipped. `junction new` rejects a target outside `junctions/`.

- **`jobs.backend: memory` reaches the worker** (#656). The worker options
  (the embedded `JobWorkerModule.forRoot` in `<generated>/subsystems.ts`,
  `jobWorkerOptions` in `<generated>/app-config.ts`) carried `backend` only
  for `bullmq`, so a `memory` config booted the embedded worker's own
  orchestrator on drizzle — two backends in one process. The worker options
  now always state `backend` (every jobs install regenerates with
  `backend: 'drizzle'` in them). `jobs.backend: memory` with
  `jobs.worker_mode: standalone` is now a config error naming both keys: a separate process cannot share the
  in-memory job store. `JobWorkerModule.forRoot` now **requires**
  `backend` (no `'drizzle'` default) — a hand-written call must state the
  same backend as your `JobsDomainModule`. The `main.ts` jobs hint no longer
  suggests hand-wiring `JobWorkerModule`: set `jobs.worker_mode: embedded`
  and regenerate.
- **`jobs.worker_mode` has one default: `embedded`** (#659). A `jobs:` block
  without `worker_mode` composed no worker in `<generated>/subsystems.ts`
  (standalone) while the jobs scaffold treated it as embedded. The config
  schema now defaults it to `embedded` — the value `subsystem install jobs`
  writes — so such a block regenerates with
  `JobWorkerModule.forRoot({ mode: 'embedded', … })` in `SUBSYSTEM_MODULES`.
  If you run `worker.ts` as a separate process, state
  `jobs.worker_mode: standalone`.
- **`subsystem install` (vendored) regenerates from the config it just
  wrote** (#661). The vendored install wrote `<generated>/subsystems.ts` and
  `app-config.ts` from the config read *before* it injected the subsystem's
  block — a fresh `subsystem install jobs` composed no `extensions` (and,
  before #659, no embedded worker) until the next `entity new`. Both runtime
  paths now reload `codegen.config.yaml` after writing it.
- **A generated file the app imports that cannot be written fails the
  command** (#655). `entity new`, `relationship new`, `junction new` and
  `subsystem install` / `remove` printed a warning and exited 0 when
  `<generated>/modules.ts`, `schema.ts`, `subsystems.ts`,
  `subsystems-schema.ts` or `app-config.ts` failed to regenerate — leaving
  `main.ts` / `worker.ts` importing a missing or stale module. They now exit 1
  with `could not regenerate <file>: <cause>` (JSON: `{ status: 'error', file,
  error }`); so does `subsystem install openapi-config`, and `project
  upgrade-openapi` / `upgrade-auth` name the file. `subsystem install --json` (vendored) now regenerates the barrel
  at all; the `barrelRegenerated` field of `subsystem remove --json` is gone
  (it is always regenerated, or the command fails).
- **Every `entity new` post-step fails the command when it cannot regenerate
  its output** (#660). The `ScopeEntityType` union, the event modules, the
  bridge registry, orchestration modules, the frontend tree and the provider /
  adapter / integration-assembly / job-handler files printed a warning (or an
  error) and exited 0 on failure. They now exit 1 naming the file (JSON:
  `{ status: 'error', file, error }`), or the step's output directory when it
  failed before writing — an `events/*.yaml` with an error (event codegen
  writes nothing then), a duplicate or unknown `@JobHandler` trigger. The
  JSON result's `scopeEntityType`, `eventCodegen`, `bridgeRegistry` and
  `orchestration` fields are never `null`.
- **An invalid job YAML or an unloadable app-pattern file fails `entity new`**
  (#664). An error in a `definitions/jobs/*.yaml` was printed (text mode only)
  and the run went on without that job — no handler base, no scheduled
  events, no bridge triggers — and exited 0, leaving a previously emitted
  `<type>.job.generated.ts` behind. An app-pattern file the `patterns:` globs
  matched but that failed to import (or declared an invalid / duplicate
  pattern) was a warning, and the orchestration barrel was rewritten without
  its module. Both are now pre-flight rejections: listed with the entity
  rejections (file, reason, details; `--json`: `failed[]`,
  `stopped: 'pre-flight'`), the run stops before generating anything —
  `--continue-on-error` does not apply, since every entity's output depends on
  them — and exits 1. A stale `<type>.job.generated.ts` is left and named.
  `orchestration validate --json`'s `loaderErrors[]` entries are now
  `{ file, message }`.
- **A provider YAML with a blocking issue fails `entity new`** (#666). A
  `definitions/providers/*.yaml` that did not load or failed the provider
  cross-check (unknown surface, duplicate slug, an auth strategy / client
  import that does not resolve) was printed in text mode only and, under the
  default `--continue-on-error`, the run exited 0 with the provider modules and
  the adapter / assembly files derived from them left stale. It is now a
  pre-flight rejection like an invalid job YAML: listed with the other
  rejections (`--json`: `failed[]`, `stopped: 'pre-flight'`), the run stops
  before generating anything whatever `--continue-on-error` says, and exits 1.
- **An unloadable app-pattern file fails `orchestration gen` and the
  validators** (#667). `orchestration gen` printed the loader error as a
  text-mode warning and rewrote the orchestration barrel without the lost
  pattern's module, exit 0; it now stops before writing, like `entity new`
  (`--json`: `failed[]`, `stopped: 'pre-flight'`), exit 1. `entity validate`
  and `project inspect --kind analyze|stats|doc` validated against the partial
  pattern set with a text-only warning; each loader error is now an error
  (`app_pattern_load_failed`, in `--json` too) and the command exits 1.
  `project inspect --kind analyze --json` now prints JSON (it printed the
  console report).
- **`entity new --json` never exits non-zero with an empty stdout** (#669).
  `--all` with no entity YAML (exit 1), `--all` plus a path and neither
  (exit 2) now print `{ command: 'entity new', status: 'error', error }`.
  A dirty generated-output tree without `--force` stopped the text-mode run
  but not the `--json` run, which went on to overwrite the uncommitted files;
  it now exits 1 with the same payload and writes nothing.
- **`subsystem install observability` no longer edits `app.module.ts`**
  (#668). The vendored install appended a `TODO: Register ObservabilityModule`
  comment block telling you to add `ObservabilityModule.forRoot()` to
  `AppModule.imports` — which the regenerated `SUBSYSTEM_MODULES` already
  composes, so following it registered the module twice (and contradicted the
  install's own printed hint). The install is now the `observability:` config
  block alone.
- **`subsystem install` tells you what is true about `AppModule`** (#663). The
  vendored install printed `Register JobsModule.forRoot({ backend: 'drizzle' })
  in your app.module.ts` for jobs / events / bridge / integration — a module
  name synthesised from the subsystem name (there is no `JobsModule`), for a
  subsystem the regenerated `SUBSYSTEM_MODULES` already composes, so following
  it registered a second `forRoot`; observability's hint did the same. For
  those five the hint now says the subsystem is composed through
  `SUBSYSTEM_MODULES` and configured by its `codegen.config.yaml` block. Cache,
  storage and auth name the module the runtime exports, with its real
  `forRoot` shape, in both runtime modes (package mode printed no registration
  hint for them). `subsystem remove` follows the same rule.
- **The generated `main.ts` crashed when no `IUserContext` was bound** (#651).
  `app.get(AUTH_USER_CONTEXT, { strict: false })` throws for an unbound token,
  and Nest's default `abortOnError` turns that into `process.exit(1)` — so
  `auth.devAllowAnonymous: true` never worked and the closed-by-default path
  died with a Nest DI error instead of the `[auth] FATAL` message. The probe is
  now the runtime's `resolveUserContext(app)`; the generated `main.ts` creates
  the app with `abortOnError: false`, and `project upgrade-auth` adds that
  option to your `NestFactory.create` call.
- **clean-lite-ps EAV imports of `FieldValueService` follow the field-value
  entity's YAML** (#647). They were hand-built `'../field_values/'` paths that
  broke for a `context:`-tagged EAV entity or a field-value entity with its own
  `plural:` / `context:`.

- **Vendored events: `generated/bus.ts` could not compile** (#575). The generated
  typed bus facade imports three vendored siblings — `../event-bus.protocol`,
  `../events.tokens` and `../events-errors` — but only the protocol was in the
  `project init` / `project update` vendored closure. `events.tokens.ts`,
  `events-errors.ts` and their dependency `subsystems/token-key.ts` are now
  vendored too.
- **Smoke gates no longer hide typecheck errors** (#576). The three
  `filterConsumerErrors` copies dropped `tsc` lines by matching the error
  *message*, so `Cannot find module '../x'` in generated code could never fail a
  smoke. They are replaced by one shared, location-scoped helper
  (`test/smoke/_consumer-errors.ts`) with no error-class exclusions, plus unit
  tests. The main smoke now also runs `entity new connection` after
  `subsystem install auth-integrations`, completing the flow the install's own
  next-step output documents.
- **`entity new` always says why a target was rejected** (#627). Schema,
  `emits:` and `roles:` pre-flight rejections are printed with their per-issue
  details in every mode, and carried in the `--json` payload
  (`failed[].details`, dry-run `invalid[]`). `--continue-on-error` now decides
  only whether the run stops. An entity with an invalid `emits:` is no longer
  generated with a TODO payload mapping; it is rejected. A dry run exits 1 when
  anything was rejected, as the real run does.
- **`subsystem install auth-integrations` vendors `connection.yaml` into the
  CLI's entities directory** (#634): `paths.entities`, else `entities/`. It
  previously defaulted to `definitions/entities/`, which `entity new` does not
  read.

### Removed

- **The clean-only config surface** (#682). With the keys above went
  `src/schema/naming-config.schema.ts`, `src/config/naming-config.mjs` and
  `src/config/locations.mjs`; `src/config/paths.mjs` keeps only `BASE_PATHS`,
  `getOrchestrationPath`, `getProjectConfig` and `getGeneratedDir`. `project init` no
  longer writes `naming:` / `database:`, and `project scan` no longer proposes `naming:`.
  `templates/entity/new/prompt.js` drops the 69 locals no template read (1570 → 377
  lines); the clean-lite-ps extension already built everything else. Generated output is
  byte-identical — the baseline snapshot is unchanged.
- **The `clean` backend pipeline and `generate.architecture`** (#677). The full
  Clean Architecture templates (then at `templates/entity/new/backend/`, a path the
  surviving pipeline took over in NAME-2: separate command/query classes, repository interfaces, `domain/` / `application/` /
  `infrastructure/` / `presentation/` layout) are gone. Every entity is emitted
  as a clean-lite-ps module folder under `paths.modules_dir`. `generate.architecture`
  and the `clean`-only toggles `generate.drizzleSchema`, `commands`, `queries` and
  `dtos` are removed from the schema, so each is now an unknown-key error naming
  the key and the file. **Delete those lines from `codegen.config.yaml`.** There
  is no alias and no migration path. The schema default was `clean`, so **a
  project whose config never set `architecture` was generating `clean` output
  and now gets the clean-lite-ps module tree.** Regenerate, then delete the
  old `domain/`, `application/`, `infrastructure/` and `presentation/` trees.
  Other effects: the frontend emitter's generated `update` always uses
  `PATCH` (the clean-lite-ps controller's verb; `clean` used `PUT`).
  `project init`, `project scan` and the project status pane no longer write or
  show an architecture. The analyzer's `pattern_clean_pipeline_noop` warning and
  `validatePatternProject` are gone. The scanner reports an existing
  domain/application folder layout as `layered` (was `clean`).
- **Config keys nothing read** (#640) — each is now rejected by name:
  `paths.packages`, `paths.schema_dir`, `paths.manifest_dir`;
  `generate.schemaServer`, `generate.schemaClient`, `generate.electricMigrations`
  (and every frontend toggle deleted in FE-3); `auth.encryption_key`,
  `auth.oauth_state_store`, `auth.enable_controller` (the `auth:` block
  `subsystem install auth` wrote — delete them from your config);
  `events.pools`; the `locations` entries `backendSrc`, `frontendSrc`,
  `frontendCollections`, `frontendStore`, `frontendStoreEntities`,
  `frontendEntities`, `frontendEntityMetadata`, `trpcClient`, and any
  location name the generator does not define; the `framework`, `orm`,
  `layout`, `_confidence`, `naming.suffixes` and
  `paths.{domain,application,infrastructure,presentation}` keys
  `project scan --write` used to write.
- **`paths.entities_dir`** (#634). `paths.entities` is the one key for the
  entity YAML directory (default `entities/`). Rename the key in
  `codegen.config.yaml`. The old key is rejected by name (#640).
- **v1 Drizzle `relations()` emission** (#583). Drizzle 1.0 removes `relations`
  from the `drizzle-orm` root export, so every generated project with a
  relationship stopped compiling on 1.0. Nothing generated consumed the const —
  it was an opt-in extension for hand-written queries. Every backend
  template loses it, along with the now-dead sibling-table imports it was the
  only reader of. Everything else relationships drive is untouched: FK columns,
  indexes, `on_delete`, service-layer composition and `queries:`. The slot is
  deliberately left empty until REL-1 (#586) emits a whole-set v2
  `defineRelations()` manifest under ADR-044.

## [0.30.0] — 2026-09-16

**Breaking.** The generated data plane is closed by default (ADR-043, #557).
Upgrading consumers must run `codegen project upgrade-auth`, then either bind an
`IUserContext` under `AUTH_USER_CONTEXT` in `AppModule` or set
`auth.devAllowAnonymous: true` (localhost-only) — otherwise the app refuses to
boot.

### Added

- **`AuthenticatedGuard` + `@Public()`** (#562). `AuthModule.forRoot` binds the
  guard as `APP_GUARD`: any non-`@Public()` route with no ambient
  `RequesterContext` returns 401. The guard reads the ALS the boundary
  middleware established; it never re-resolves the principal. The OAuth
  callback is `@Public()` (identity travels in signed state); `connect` stays
  guarded.
- **`codegen project upgrade-auth`** (#563) — idempotent AST codemod wiring
  `AuthModule.forRoot` into `AppModule.imports` and the requester-context +
  boot-fail block into `main.ts`.
- **`auth.devAllowAnonymous`** config key (strict, default `false`) (#563).
- **Per-entity `api: false`** (#565) — suppresses the entire HTTP surface
  (REST + Electric + tRPC) while entity / repository / service / use-cases stay
  generated and reachable in-process.
- `installRequesterContext`, `makeRequesterContextMiddleware`,
  `resolveRequesterContext`, `AuthenticatedGuard`, `Public`, `IS_PUBLIC_KEY`
  exported from `@pattern-stack/codegen/subsystems` (#563).

### Changed

- **Package-mode scaffold `main.ts`** wires `installRequesterContext(app)` and
  refuses to `listen()` when no `IUserContext` is bound (unless
  `auth.devAllowAnonymous`). HTTP-entrypoint only — `worker.ts` never gets the
  check (#563).

### Removed

- **The self-asserted `x-user-id` / `x-tenant-id` header path** (#564). Both
  controller pipelines drop the `@Headers(...)` params and `{ actor }`
  threading; use-cases derive the actor from `tryGetRequester()`. Deleted, not
  deprecated.

### Fixed

- The publish job tolerates npm 11's `pack --json` output shape (#572).

## [0.29.0] — 2026-08-30

### Added

- **`ListEventsQuery` exposes the first-class columns `domain_events` already
  indexes** (#568 part 1). `type`, `aggregate_id`, `aggregate_type`, `status`
  and `tier` are declared columns on the schema (`domain-events.schema.ts`
  :56, :57, :58, :63, :77) and the port exposed none of them — while it DID
  expose `rootRunId`, which filters through a `metadata->>` jsonb probe. So the
  query surface shipped a JSON path and omitted five plain indexed columns on
  the same table, and a consumer asking "failed audit-tier events for this
  aggregate" had to bypass the port with raw SQL against a table this
  subsystem owns and may migrate.

  `type` / `aggregateType` / `aggregateId` are first-class on `DomainEvent` and
  read directly. `status` / `tier` are OUTBOX columns with no field on
  `DomainEvent` — the same situation `pool` and `direction` were already in —
  so the memory backend reads them from metadata, following the existing
  convention rather than inventing a second one. Documented at the call site:
  the memory backend models no delivery lifecycle, so a `status` filter there
  matches what a publisher declared, not an observed outbox transition.

- **`IJobRunService.getRun(runId, tenantId?)`** (#568 part 2) — one full
  `job_run` by id. `listJobRuns` could only page and filter client-side.
  Returns the FULL row (`input` / `output` / `error` / `tags`), not the
  `JobRunSummary` projection, because a run inspector renders all of it and a
  second round trip for what the list dropped is the shape this removes.
  Tenant-gated: the id is not the authorisation.

- **`IJobRunService.countRuns(tenantId?)`** — a plain total. Callers were
  summing `countByPoolAndStatus`, which is correct only while every run has
  both a pool and a status — an invariant nothing states.

- **`IJobStepService.listSteps(runId)`** — every step of one run in execution
  order. NOT a plural `findStep`, and the difference is load-bearing:
  `findStep` returns only `completed` steps because it serves `ctx.step`
  memoisation, while a timeline needs the opposite — the failed step is the
  interesting one and a running step is where the run currently is.

  All three implemented across protocol + drizzle + memory backends.

### Notes

Found by building an operator console on the subsystems and discovering the
ports could not serve it — both `events` and `jobs` own their tables and
exposed an arbitrary subset of reads over them, forcing consumers into raw SQL
against subsystem-owned tables. `observability`'s combiner inherited the limits
because it delegates.

**Still open from #568:** a read of the `job` table itself (the definitions
list materialised by `upsertJobRows` at boot has no read method on any port).
Deferred rather than rushed — it belongs on `IJobOrchestrator` and touches
three backends including bullmq.

## [0.28.3] — 2026-06-21

### Fixed

- **`belongs_to` relationships no longer emit an invalid `FieldMeta` relation
  key in the generated frontend `fields/<entity>.ts` (TS2820).** The frontend
  fields emitter rendered a belongs_to relation row keyed on, and with `field:`
  set to, the relationship's PROPERTY name (e.g. `person: { field: 'person' }`).
  The generated db-entity / output-DTO type carries the FK COLUMN (`personId`)
  but never a resolved relation object, so `field: 'person'` is not assignable
  to `keyof T` — **TS2820** ("Type '"person"' is not assignable to … Did you
  mean '"personId"'?"). It also emitted TWO rows for one FK (the field-derived
  column row + the phantom relation row), and the runtime `ReferenceCell` reads
  the cell value as the lookup id — which only exists on the FK column. The
  relation row now surfaces ON its FK column: keyed on `personId`, `field:
  'personId'`, enriched to `type: 'entity'` + `reference: '<targetPlural>'`,
  superseding the plain field-derived row (one row, valid `keyof T`). This is
  the frontend mirror of the 0.28.2 backend FK fix (#553); discovered building a
  real consumer (swe-brain `interaction_party`).

## [0.28.2] — 2026-06-20

### Fixed

- **`clean-lite-ps` `belongs_to` FK columns inherit the underlying field's
  `required` + `index`.** When a FK column is also declared as a `fields:` entry
  (`required: true, index: true`) and moved into a `belongs_to`, the emitted
  column silently dropped `.notNull()` and the index. The belongs_to column now
  inherits the field's nullability (`required: true` ⇒ `.notNull()`) and
  `index: true` (a `<table>_<col>_idx`); the `.references()` DB FK and the
  `relations()` block are unchanged (#553).

## [0.28.1] — 2026-06-20

### Fixed

- **pg enum types are now namespaced by ENTITY, not just the field — no more
  cross-entity collisions.** The entity generators (both `clean-lite-ps`, the
  `codegen init` default, and the legacy `backend` clean-architecture pipeline)
  derived an enum field's exported const AND its Postgres TYPE name from the
  FIELD name alone. Two entities that each declared an enum field with the same
  name (e.g. `role`, `status`, `agg`, `additivity`) therefore generated the SAME
  `export const roleEnum = pgEnum('role', …)` in two files — a duplicate barrel
  export (**TS2308** "has already exported a member named 'roleEnum'") and a
  duplicate `CREATE TYPE role` at the DB level (a real migration conflict).
  Discovered building a real NestJS + Drizzle consumer app (`field_config` and
  `canonical_field` both declaring `role`). The const and pg type name are now
  namespaced by entity — pg type `field_config_role`, export `fieldConfigRoleEnum`
  — matching the convention the junction generator already used. The COLUMN name
  is unchanged (still the bare snake field name), so the generated table shape and
  `InferSelectModel` types are identical; only the type/const identifiers move.
- **`belongs_to` + an explicit unique FK `queries:` entry no longer emit a
  duplicate method.** An entity with BOTH a `belongs_to` on a column AND an
  explicit `queries: [{ by: [that_fk_column], unique: true }]` emitted
  `findByFieldDefinitionId` TWICE — once from the declarative-query generator
  (single-row return) and once from the `belongs_to` FK-traversal generator
  (array return) → **TS2393** "Duplicate function implementation." CGP-358 already
  resolved the *non-unique* case (the FK method, which accepts `opts`, is a
  superset, so the plain declarative impl is skipped); the unique/via/select case
  was the gap. Now a unique/via/select declarative query is treated as the more
  specific intent and WINS — the colliding FK-traversal method is skipped. Fixed
  in all three repository templates (clean-lite-ps + backend base-class + backend
  inline). Exactly one method emits in every case.

## [0.28.0] — 2026-06-14

### Added

- **`trigger:` block on event definitions — a projectable workflow-trigger
  catalog.** Event YAMLs may now declare an optional, strict
  `trigger: { surface, label?, description?, fields[] }` block. Its presence
  marks the event as a *selectable workflow trigger* — a domain change-fact an
  automation can fire on — as opposed to inbound transport events whose only job
  is to sync state. Selectability is an explicit opt-in, deliberately decoupled
  from `direction`: a `direction: change` event can still be a non-trigger (e.g.
  metadata-churn edits like read/label flips), so the block is simply omitted
  there. The parsed `trigger` is emitted verbatim into
  `eventRegistry[type].trigger` (and the `EventMetadata` interface), so consumers
  **project** their authoring trigger catalog from the event registry instead of
  hand-maintaining a parallel list that drifts from the event definitions.
  Backward-compatible — events without a `trigger:` block emit no `trigger` key,
  so existing generated registries are unchanged. Dogfood-driven from swe-brain's
  directive authoring surface.

## [0.27.3] — 2026-06-13

### Fixed

- **Frontend lookups/resolver hydration no longer full-fetches every entity —
  the LANDMINE-1 OOM guard.** `buildLookupsAsync` (store/lookups.ts) and
  `hydrateResolverCache` (store/resolvers.ts) paged the COMPLETE table of *every*
  entity via `api.listAll()` on the first `useData()` mount of *any* route, to
  populate cross-entity FK-resolution maps. On a large content table this is
  catastrophic: a swe-brain mailbox of 21,648 emails × ~33 KB `bodyHtml` pulled
  ~700 MB into the renderer and the browser silently OOM-killed the tab — on
  every route, including ones that never read email. Dogfood discovery from
  swe-brain. Fix: full-fetch an entity only if it is a **lookup target** (some
  `belongs_to` resolves it by id → it backs a FieldMeta `reference`) **or** it
  has no unbounded text column; heavy, non-target entities (a `text` field, or a
  `string` with no `max_length`) are seeded from current collection state
  instead — nothing resolves them by id, so the current page is all any consumer
  can use. `api` imports for skipped entities are dropped so none dangle. See
  `lookupFullFetchNames` in `emit-store.ts`. Known edge: an entity consumed as a
  lookup ONLY via hand-authored `lookups.<plural>` access (not a FieldMeta
  reference) that *also* has an unbounded string column would be skipped — give
  it a bounded `max_length` or declare the FK so it registers as a target.

## [0.27.2] — 2026-06-08

### Fixed

- **Bridge audit-tier guard no longer emits a false-positive WARN on every
  audit event (#535).** `BridgeOutboxDrainHook.processEvent` ran its audit-tier
  guard *before* the trigger lookup, so it fired — and logged a WARN — for every
  `tier:audit` event, while asserting "a `bridge_trigger` row exists out-of-band"
  (a registry/runtime-drift claim it never actually checked). Audit-tier
  lifecycle events (`connection.created`, `connection.field_changed`, …) share
  the outbox with domain events and carry no triggers, so the warning fired on
  ordinary, correct operation. Dogfood discovery from swe-brain. Fix: look up
  triggers first, then branch — `tier:audit` **with** a registered trigger is
  genuine drift (WARN, now naming the offending trigger id, + `auditBlocked:1`,
  no fanout); `tier:audit` with **no** trigger is the benign shared-outbox case
  (returns zeros, silent). The SELECT-level `tier='audit'` filter was rejected:
  audit events still need the normal drain (`processed_at` stamp + subscriber
  dispatch); only bridge fanout skips them. Revises the original AUDIT-4
  top-of-method guard (`ai-docs/specs/issue-242/plan.md` §AUDIT-4 revision note).
  To make a workflow react to a lifecycle moment, emit a typed domain
  change-fact — do not make the audit event bridge-eligible (new bridge skill
  rule).

## [0.27.1] — 2026-06-07

### Fixed

- **Scheduled-event drain no longer claims future slots early (#533).**
  `DrizzleEventBus.processBatch()` composed a status-only claim
  (`status='pending'` [+ pool IN …]) with no readiness predicate, so the 1s
  fallback poll grabbed the `EventScheduler`'s pre-materialised *next* slot
  (`occurred_at = slotStart`, in the future) on the very next cycle and stamped
  `processed_at = now()` — contradicting `materializeScheduledEvent`'s own
  contract ("a future slot is claimed by polling once `occurred_at` passes").
  Symptoms: event-log rows reading "N minutes from now" yet already
  `status:processed`, and schedule-driven triggers firing up to one interval
  ahead of their slot. Fix: add `occurred_at <= now` to the claim WHERE (both
  the pooled and pool-less branches). Normal events publish with
  `occurred_at = now()`, so the gate is transparent to them.

## [0.27.0] — 2026-06-07

### Added

- **Pagination by default (#532): `Page<T>` list emit + `store.<entity>.useData()`.**
  See PR #532. (CHANGELOG entry backfilled in 0.27.1.)

## [0.26.1] — 2026-06-07

### Fixed

- **Sink-seam emitter (#491 Shape C): generated `*.sink.generated.ts` bases now
  compile for the relative-path (swe-brain) layout.** Two defects made every
  emitted base non-compiling when no tsconfig alias covers the module dir
  (#528):
  - **Repo import one level too deep.** The sink base lives at
    `integrations/<surface>/sinks/` (3 deep under `src/`) but reused the
    *assembly*-relative `repoImportSpecifier` (computed for
    `integrations/<surface>/modules/<provider>/`, 4 deep), emitting
    `../../../../modules/…` — which lands at the repo root, not `src/` (TS2307).
    The caller now recomputes the specifier relative to the SINK dir from the
    resolved repo file path (alias-aware via the same `toImportSpecifier`
    helper, now exported; `EntityModuleLocation` carries `repoFileAbs` /
    `moduleFileAbs`). Correct prefix: `../../../modules/…`. The assembly import
    depth is unchanged.
  - **Bare `userId,` shorthand (TS18004).** `default<E>BuildWrite(record)` is a
    standalone function with only `record` in scope, but a declared `user_id`
    field was special-cased as a bare `userId,` shorthand referencing no
    binding. `userId` is a plain projection field — now emitted as
    `userId: record.userId`, like every other copy-through field.
  - Validation: a new compile-level gate
    (`sink-swe-brain-layout.compile.test.ts`) runs the real emitter into a
    swe-brain-shaped tree (`integrations/<surface>/sinks/` +
    `modules/<plural>/<entity>.repository.ts`, no alias) and `tsc --noEmit`s the
    emitted base — the prior §3b gate missed both (it stubbed the repo import
    same-dir and used no `user_id` field). Found consuming 0.26.0 in swe-brain
    (6 bases, 12 errors).

## [0.26.0] — 2026-06-07

### Added

- **Runtime: compact console logger + `LOG_LEVEL` threshold
  (`runtime/shared/logging`).** A proven swe-brain (second-dogfood) consumer
  pattern lifted into the runtime, importable as
  `@pattern-stack/codegen/runtime/shared/logging`. `CompactConsoleLogger` drops
  Nest's ~55-char `[Nest] <pid>  - <full locale date>   LEVEL [Context]`
  preamble (which wraps 2–3× in split-pane dev TUIs) — emitting
  `12:48:42   LOG [Context] message` — and `createAppLogger(threshold?)` gives
  consumers the log-level knob the generated entrypoints never wired: a single
  `LOG_LEVEL` env threshold (`verbose < debug < log < warn < error < fatal`,
  default `log`) that enables that level and above, with an explicit-override arg
  that wins over the env (CLI tools pass `'warn'` to stay quiet). Hand it to
  `NestFactory.create(AppModule, { logger: createAppLogger() })`. See
  `docs/CONSUMER-SETUP.md` §Application logger. (The generated worker template
  doesn't auto-wire it yet — follow-up.)

## [0.25.0] — 2026-06-07

### Fixed

- **Lifecycle events: revive the audit trail + diagnosable emit failures.** The
  `BaseService` lifecycle/change event path (`runtime/base-classes/lifecycle-events.ts`)
  predates the AUDIT tier + routing schema (ADR-039) and was never migrated:
  `buildLifecycleEvent` / `buildChangeEvents` stamped no `tier`, so
  `toInsertValues` defaulted the row to `tier='domain'` with NULL `pool` /
  `direction` — which violates the `domain_events_tier_routing_check` CHECK
  (`tier='audit' ⇔ pool IS NULL AND direction IS NULL`). Result: **every**
  `BaseService` create/update/delete in every consumer paid a rejected INSERT and
  silently lost its lifecycle audit trail. The builders now stamp `tier: 'audit'`
  (lifecycle/change events are exactly audit-tier semantics — untyped audit
  records, never bridge-routed); the rows land and surface under the
  observability viewer's audit-tier toggle, and the bridge guard keeps them out
  of job routing. Discovered by the swe-brain dogfood (2× `failed to emit 3
  event(s)` per dispatcher fire — the 3 being the `[updated, field_changed,
  field_changed]` `publishMany` batch from `BaseService.update`).
- **Lifecycle events: `emitSafely` logs the cause via the Nest Logger.** The
  fire-and-forget catch was a bare `catch {}` that swallowed the error and
  printed `failed to emit N event(s)` via raw `console.warn` — bypassing the Nest
  `Logger` (so consumers configuring `app.useLogger` / factory `logger:` could
  neither format nor filter it) with zero diagnosability. Now logs via a
  module-level `Logger('LifecycleEvents')` at `warn` level including the event
  count, the distinct event types, and the error message; the stack follows at
  `debug`. Never-throw semantics preserved.

## [0.24.0] — 2026-06-06

### Added

- **Integration: opt-in post-upsert change-event emission seam.** An entity that
  declares `integration.sink.emit_changes: true` now gets typed per-entity domain
  events published automatically when integration sync upserts/soft-deletes rows.
  Codegen (a) desugars the entity into `<entity>_created` / `<entity>_edited` /
  `<entity>_deleted` events (merged into the generated events registry exactly
  like a hand-authored `events/*.yaml` — TypedEventBus augmentation, the
  `EventTypeName` union, payload schemas), and (b) emits a fully-`@generated`
  `<entity>.change-emitter.ts` that the per-entity assembly module binds to the
  new optional `INTEGRATION_CHANGE_EMITTER` token. `ExecuteIntegrationUseCase`
  injects the emitter `@Optional()` and publishes after every real sink
  write/soft-delete (never on a `noop` diff or a delete that hit no row). Payload:
  `{ entityId, externalId, provider, changedFields?, source: 'integration' }` —
  the `source` provenance marker lets a write-back action detect
  integration-originated changes and break the inbound→writeback loop. The verb
  is `_edited`, NOT `_updated` (swe-brain ADR-0009 B1). Entities that don't opt in
  are byte-for-byte unchanged (the emitter token stays unbound). Generalizes the
  emission swe-brain hand-built in its sinks. See `docs/specs/EMIT-CHANGES-1.md`.

## [0.23.0] — 2026-06-06

### Fixed

- **Jobs: claim heartbeat (CLAIM-HB-1) — long-running handlers are no longer
  swept mid-flight.** The drizzle `JobWorker` stamped `claimed_at` once at claim
  and never renewed it, while `sweepStaleClaims` reset any `running` row whose
  `claimed_at` aged past `staleThresholdMs` (default 5 min) back to `pending`.
  Consequence: ANY handler that legitimately ran longer than the threshold was
  silently re-queued and re-claimed by a second worker, running CONCURRENTLY
  with the still-live (uncancellable) original. Discovered by the swe-brain
  dogfood: a 365-day Gmail backfill could never finish inside 5 min, so it
  re-spawned a fresh concurrent mailbox walk every ~6 min for 5 days (writes
  were idempotent upserts, so no corruption — but a non-idempotent handler would
  have corrupted). Fix: a live worker now tracks its in-flight run IDs and bumps
  `claimed_at = now()` for them every `claimHeartbeatIntervalMs` (new
  `JobWorkerOptions` knob, default `staleThresholdMs / 3`). The sweeper now
  fires only for genuinely dead workers (renewal stopped) — its documented
  "stranded by a crashed worker" intent.

### Added

- **Jobs: consumer-threadable lease tuning.** `jobs.extensions.drizzle` now
  accepts `stale_threshold_ms`, `stale_sweeper_interval_ms`, and
  `claim_heartbeat_interval_ms`, threaded through the subsystem barrel generator
  into both `JobsDomainModule.forRoot` and `JobWorkerModule.forRoot` (camelCase
  runtime keys). All optional; the worker defaults the heartbeat to a third of
  the stale threshold.

> **Deferred (CLAIM-HB-1 follow-up):** fencing — a claim token on `job_run` so a
> swept-and-reclaimed run cannot be double-completed by a zombie attempt that
> finishes after the sweep. Needs a schema/migration change + write-site guards;
> tracked as issue #501. The heartbeat closes the practical
> re-claim-loop bug; fencing hardens the residual crash-recovery race.

## [0.21.0] — 2026-06-06

**FieldMeta enrichment (ADR-040, Phase A of type-aware rendering).** The
frontend emitter's per-entity field metadata now carries enough vocabulary for
consumers to build metadata-driven rendering (the swe-brain renderer kit
consumes this in its Phase B). All additive.

### Added

- **Full `ui_*` hint passthrough.** `ui_group`, `ui_visible`, `ui_placeholder`,
  `ui_help`, and `ui_format` were accepted by the schema but dropped before
  emission. They now survive parser → derivation → emitted `FieldMeta`
  (`group` / `visible` / `placeholder` / `help` / `format`). `format` was
  previously only ever the hardcoded timestamp `{ dateFormat: 'relative' }`;
  authored `ui_format` now passes through.
- **Key-field curation (qField parity).** New YAML keys `ui_key_field` +
  `ui_key_field_order` surface as `isKeyField` / `keyFieldOrder` on the row
  (the qField / EAV `field_definitions` names — one vocabulary, multiple
  homes), and `<camel>Metadata` gains `keyFields`: the ordered curated
  field-name list (sorted by `keyFieldOrder`, declaration order for ties) that
  drives card/preview field selection.
- **Family/behavior common-field bundles** (timestamps precedent): the
  `soft_delete` behavior now contributes a `deletedAt` row
  (datetime / tertiary / relative); entities whose declared fields carry the
  synced/integrated shape (both `external_id` AND `provider`) get
  `group: 'external_sync'` defaulted onto those fields (plus
  `provider_metadata` when present) — a derivation default only, authored
  `ui_group` always wins. Behavior-contributed columns (not in the parsed
  field map) still get no rows: the emitter never emits a row for a column it
  cannot see.
- **EAV `data_type` → `FieldType` contract.** `EAV_DATA_TYPE_TO_FIELD_TYPE`
  (`string→text, integer/decimal→number, boolean→boolean, date→date,
  datetime→datetime, json→json, reference→reference, picklist→enum,
  multipicklist→enum`; multi-select rendering is consumer-side) is exported
  from the package root AND emitted into every generated
  `fields/field-meta.ts`, rendered from the same source object so the copies
  cannot drift. See ADR-040 for the convergence story
  (qField/CatalogField ↔ codegen FieldMeta ↔ EAV `field_definitions`).

### Tests

- emit-fields suite: hint passthrough (incl. author-override-beats-default and
  string escaping), key-field curation + `keyFields` ordering, soft_delete /
  external-sync bundles, EAV contract completeness vs the emitted copy.
- Frontend golden fixtures now exercise the new surface; the snapshot locks
  curation ordering (`first_name` before `email` despite declaration order),
  the `deletedAt` bundle, and the `external_sync` group default.

## [0.20.2] — 2026-06-06

Two consumer-found fixes (dogfooding swe-brain on 0.20.1).

### Fixed

- **ADR-039 boot tick was lost to a module-init race.** `EventSchedulerLifecycle`
  ran `materializeBoot()` from `onModuleInit`, which fires during the EVENTS
  module's own init — BEFORE later modules (notably `BridgeModule`, whose
  outbox-drain hook turns a scheduled event into `bridge_delivery` rows) finish
  wiring. With `listenNotify` the boot row drained within ~3ms and was marked
  `processed` with ZERO deliveries and no error (verified live: slot
  `@schedule/reconcile_due/1780707600000` processed 3ms after materialisation,
  zero `bridge_delivery` rows for `reconcile-poll#0`; the in-loop tick at the
  next slot boundary delivered correctly — boot-only loss). **Fix:** the
  lifecycle now defers to `onApplicationBootstrap` (fires after all modules'
  `onModuleInit` + every hook is attached), so the boot tick drains against the
  fully-wired pipeline. The tick interval start moved with it (both passes live
  in `EventScheduler.start()`). Regression tests assert the hook surface is
  `onApplicationBootstrap` (not `onModuleInit`) and that a boot-materialised
  scheduled event reaches a subscriber attached after init.
- **#473 — `subsystem install observability` never wired `ObservabilityModule`.**
  The install added `observability` to `subsystems.install` but the barrel
  emitter had no composer, so `ObservabilityModule.forRoot` was never emitted
  into `SUBSYSTEM_MODULES` — consumers hand-wired it in `app.module.ts` (like
  Auth). **Fix:** added an `observability` composer. It emits
  `ObservabilityModule.forRoot()` (no `backend`/`multiTenant` — a combiner per
  ADR-025 owns no durable state), imported package- or vendored-aware, and is
  ordered LAST in `COMPOSABLE_ORDER` so its `forRoot` registers AFTER the
  events/jobs/bridge/integration read ports it composes via `@Optional()` DI.
  The `observability.reporters` block (OBS-6) is threaded into `forRoot` only
  when a reporter is `enabled: true` (off-by-default, mirroring the
  `listen_notify` / `differ` clauses); the default install stays a bare
  `ObservabilityModule.forRoot()`. Closes #473.

### Tests

- `subsystem-barrel-generator` tests: observability composer coverage (both
  modes, combiner ordering after the composed siblings, reporters threaded only
  when enabled).
- **Subsystems smoke now asserts forRoot presence per installed subsystem** (not
  just events' `eventRegistry`) — it installs observability too and fails if the
  real generated barrel is missing any installed subsystem's `forRoot` or if
  observability isn't ordered after the read ports. Both gap classes (the
  scheduler threading and the missing observability wiring) survived because
  nothing end-to-end checked per-subsystem wiring.

## [0.20.1] — 2026-06-06

**Fix: the subsystems barrel never threaded `eventRegistry` into
`EventsModule.forRoot`** — so `EventSchedulerLifecycle` never spawned and
ADR-039 scheduled events silently didn't tick (dogfood gap found consuming
0.20.0 in swe-brain, package mode). The 0.20.0 runtime expected the barrel to
pass the consumer's generated `eventRegistry`, but the emitter (`subsystem-
barrel-generator`) was never updated to do so.

### Fixed

- **`subsystem-barrel-generator` now threads `eventRegistry`** into
  `EventsModule.forRoot` on every events branch (package + vendored, plain +
  `listenNotify`). The registry is imported from `./events/registry`
  (package mode) or `<subsystemsRoot>/events/generated/registry` (vendored) —
  the same conditioning/relative-import mechanism the `TypedEventBus` import
  already uses. `EventSchedulerLifecycle` reads `eventRegistry` (and only it —
  no bundled fallback), so this is what makes the scheduler spawn.
- **Stub guard extended to vendored mode.** A bare `subsystem install events`
  regenerates the barrel before `entity new --all` has emitted the generated
  events set; the writer drops the empty 5-file set (incl. `registry.ts`) into
  the vendored `<subsystemsRoot>/events/generated/` if absent, so the barrel's
  new `eventRegistry` import never dangles (package mode already had this guard
  for `./events/bus`; the same path emits `registry.ts`).

### Tests

- `subsystem-barrel-generator` tests updated for the new `forRoot` shape +
  a both-modes regression guard asserting `eventRegistry` is imported AND
  threaded.
- **Subsystems smoke now asserts the threading end-to-end** — the gap survived
  because nothing checked that a consumer's barrel actually wires the scheduler.
  `run-smoke-subsystems` now fails if the real generated barrel doesn't import
  `eventRegistry` and pass it to `EventsModule.forRoot`.

## [0.20.0] — 2026-06-06

**Declarative time-based scheduling: time as an event source** (ADR-039;
swe-brain consumer-test finding — an hourly reconcile poll had to be hand-rolled
as a self-perpetuating job chain because there was no time-based trigger, and
its flat dedupe key collapsed the chain into the running parent).

### Added

- **`schedule:` on event YAML** (`definitions/events/<domain>/*.yaml`) —
  `{ every, align?, catchUp?, maxCatchUpSlots? }`. Declares that the platform
  emits this event on a cadence. `every` is a duration string (`'1h'`/`'30m'`/
  `'15s'`/`'500ms'`/`'1d'`) or raw ms. Domain-tier only (audit rejected). Time
  is a third event **source** (peer to use-case publishes + webhook receivers),
  not a fourth activation tier — consumers react through ADR-023's existing
  tiers (`subscribe` or `@JobHandler({ triggers })`); no new activation
  mechanism. Carried into the generated `eventRegistry` + `EventMetadata`.
- **`EventScheduler`** (`runtime/subsystems/events/event-scheduler.ts`) — a
  strict producer that materialises **exactly one `domain_events` row per
  (type, slot)** on a cadence; the existing outbox drain + bridge activate them.
  Reconcile-on-boot (materialise the current slot, or bounded `catchUp`
  backfill) + a tick pass for the next slot. Wired by `EventsModule.forRoot`
  for the drizzle + memory backends (the Redis bus retains no outbox history, so
  slot idempotency can't be enforced there). Pure helpers exported:
  `parseEvery`, `slotStartFor`, `nextSlotStart`, `slotKeyFor`,
  `scheduledEventsFromRegistry`.
- **Partial UNIQUE expression index** `idx_domain_events_schedule_slot` on
  `(type, metadata->>'scheduleSlot')` — the DB-level exactly-once-per-slot
  invariant (no advisory lock, no leader election; multi-instance + boot/tick
  races collapse on it). Partial on the slot key so ordinary events are
  untouched. Additive Atlas migration.
- **`ScheduleConfigError`** + `IEventBus.materializeScheduledEvent` /
  `lastScheduledSlotMs` (both backends).

### Misfire policy

- Down across N slots → on recovery, materialise **one** tick for the current
  slot (don't replay the misses). `catchUp: true` opts into bounded backfill.

### Provenance

- A scheduled tick carries `metadata.triggerSource = 'schedule'` +
  `metadata.scheduleSlot`. A bridge run from it reads `job_run.trigger_source =
  'event'`; the clock origin is joinable via `trigger_ref → domain_events.id`.
  The dormant ADR-022 `triggerSource: 'schedule'` enum is the correct stamp for
  the **direct-start** path (a Tier-1 subscriber calling `orchestrator.start(…,
  { triggerSource: 'schedule' })`).

### Retires

- The self-perpetuating job-chain pattern (a handler enqueuing its own
  successor) and its slot-keyed-dedupe workaround — replaced by a `schedule:`
  YAML + a `triggers:` entry. Supersedes the dangling "ADR-025 scheduling
  territory" pointer in `docs/specs/BULLMQ-1.md` (the future BullMQ backend maps
  `schedule:` onto `upsertJobScheduler`; the YAML contract is identical).

## [0.19.0] — 2026-06-05

**Providers catalog emission + planned providers** (ADR-038 follow-on;
swe-brain consumer-test finding — the Connections surface hand-duplicated
provider knowledge that `definitions/providers/*.yaml` already owns).

### Added

- **Frontend providers catalog (`generated/providers.ts`)** — emitted by the
  frontend whole-set emitter when `definitions/providers/` exists (entity-only
  consumers see no new file; the root barrel gains the export conditionally).
  `PROVIDERS` (flat, slug-sorted) + `PROVIDER_CATALOG` (grouped by
  `display.category` into the ordered `frontend.catalog.categories`). Providers
  are gen-time knowledge — the catalog is emitted, not queried.
- **`display:` block on the provider schema** (`category`, `blurb`, `hint`) —
  presentation metadata consumed only by the catalog emission; backend
  provider/adapter codegen ignores it.
- **`status: active | planned` on the provider schema** (default `active`).
  `planned` providers are roadmap stubs: catalog tile only — `auth`/`client`
  optional, surface closed-set + import pre-flight cross-checks skipped (slug
  uniqueness still enforced), and ALL backend emission (provider modules,
  adapters, assemblies) filters them out. Flip to `active` when the
  integration lands.
- **`frontend.catalog.categories`** in `codegen.config.yaml` — ordered display
  groups (`id`, `name`, `blurb`) the catalog renders.

### Changed

- `generateProviderModule` / `generateAdapterScaffold` now take
  `ActiveProviderDefinition` (auth/client guaranteed); use the exported
  `isActiveProvider` guard to narrow.

## [0.17.2] — 2026-06-04

**Shutdown leak fix** (LISTEN-NOTIFY-2; swe-brain dogfood). With
`listen_notify: true` (the LISTEN/NOTIFY wake extension shipped in 0.16.0), a
Nest app that booted and then `app.close()`d — e.g. a boot-check / CI smoke step —
never exited: at least one `LISTEN codegen_jobs_wake` client survived
`app.close()`, holding an ESTABLISHED Postgres socket open forever (two swe-brain
CI runs hung for hours). Backward-compatible; affects only consumers that opted
into `listen_notify`.

### Fixed

- **`PgNotifyListener.stop()` is race-safe against an in-flight `connect()`**
  (LISTEN-NOTIFY-2 RC1 — the defect that actually fired). `connect()` checked
  `this.stopped` only at entry, then `await pool.connect()`, wired handlers,
  issued `LISTEN`, and assigned `this.client` last. A `stop()` arriving during
  the checkout await ran `releaseClient()` against a still-null `this.client`
  (released nothing); the resuming `connect()` then assigned the client and
  issued `LISTEN` — leaking a checked-out connection with no owner left to
  release it. With 5–6 listeners (one per jobs pool + the events drainer) all
  starting at bootstrap and a tight `app.close()`, the race fired on ~1 of 6
  listeners — exactly the observed signature (one survivor, the rest clean).
  Now `connect()` re-checks `stopped` after the checkout AND after `LISTEN`,
  destroying the just-acquired client and bailing before assignment; `stop()`
  tracks and awaits the in-flight connect promise before its own release, so
  `app.close()` can't return while a checkout is still mid-flight. Releases use
  `release(true)` (destroy) so a half-listening socket is never reused.
- **`JobWorker.onModuleDestroy` stops the wake listener on EVERY destroy path**
  (LISTEN-NOTIFY-2 RC2 — latent). The listener `stop()` lived only on the first
  (non-`shuttingDown`) branch, so a SIGTERM-then-Nest double-destroy hit the
  `if (this.shuttingDown) { …; return; }` early return and skipped it, leaking
  the listener under the normal SIGTERM shutdown path. Teardown is now an
  idempotent `stopNotifyListener()` called unconditionally at the top of every
  destroy. `DrizzleEventBus` already stopped its listener unconditionally; it
  shared `PgNotifyListener` and so benefits from the RC1 fix directly.

## [0.17.1] — 2026-06-04

**Two dogfood fixes that bit the same swe-brain mutation drain** (ADR-0009
Amendment B): the jobs orchestrator silently dropped function-form
concurrency/dedupe keys, and the integration differ unconditionally ignored
`deletedAt`. Both are honored now; both are backward-compatible.

### Fixed

- **`@JobHandler` function-form `concurrency.key` / `dedupe.key` are honored
  end-to-end** (JOB-FN-KEY; swe-brain ADR-0009 Amendment B §B3). The typed API
  (`ConcurrencyPolicy.key`/`DedupePolicy.key`) had ALWAYS required a function,
  but registration (`upsertJobRows`) stored only `typeof key === 'string' ? key
  : null` — a function key persisted as a NULL `concurrency_key_template`, so
  `start()` wrote a NULL `job_run.concurrency_key` and the worker's queue-release
  gate (which keys off `claimed.concurrencyKey`) never engaged. Observed in
  swe-brain: three `inbound-sync` runs the handler believed shared one
  `collisionMode: 'queue'` lane ran fully concurrently, three `integration_runs`
  racing one message row. Now both backends persist a function key as the
  `FN_KEY_SENTINEL` marker (non-null, so the collision/dedupe path engages, and
  hash-stable so the definition-hash gate doesn't churn) and re-resolve the live
  function from `JOB_HANDLER_REGISTRY` at `start()`. A `FN_KEY_SENTINEL` with no
  live function throws `JobKeyFunctionUnavailableError` (fail loud, never
  silently degrade to no-key). Drizzle + memory + BullMQ (which delegates to the
  Drizzle `start`) all agree.

### Changed

- **`ConcurrencyPolicy.key` / `DedupePolicy.key` widen to
  `JobKeySelector<TInput> = string | ((input) => string)`.** The string form is
  documented as a `{{field}}` template (evaluated by `evaluateKeyTemplate`); the
  function form is the one that previously type-checked but was dropped. Existing
  function keys now WORK (were silently no-key before); existing string-template
  keys behave identically. New exports from `@pattern-stack/codegen/runtime/*`
  jobs: `JobKeySelector`, `FN_KEY_SENTINEL`, `keySelectorToTemplate`,
  `resolveJobKey`, `JobKeyFunctionUnavailableError`.

### Added

- **`DeepEqualDifferOptions.unignore`** — the inverse of `ignore`, subtracted
  from the default ignore set after the merge (DIFFER-UNIGNORE; swe-brain
  ADR-0009 Amendment B §B4). Lets a consumer declare that a normally-metadata
  column is DOMAIN DATA for their entity. The canonical case: an entity with
  `softDelete: false` whose `deletedAt` carries a vendor-observed retraction
  tombstone ON the canonical record (a Slack `message_deleted` → `deletedAt`,
  ADR-0008 §1). `deletedAt` is in `DEFAULT_IGNORE_FIELDS`, so the tombstone
  overlay diffed to `'noop'` → the upsert was skipped → `deleted_at` never
  landed (observed: `integration_run_items` `{operation: noop, changed_fields:
  {}}` for every delete). `new DeepEqualDiffer({ unignore: ['deletedAt'] })` now
  makes the field register as a change. `unignore` wins over a field also in
  `ignore`; un-ignoring a field not in the set is a harmless no-op; per-instance
  (never mutates `DEFAULT_IGNORE_FIELDS`).
- **`IntegrationModuleOptions.differ` + `integration.differ.{ignore,unignore}`
  config threading.** `IntegrationModule.forRoot({ differ: { unignore:
  [...] } })` threads into the default `DeepEqualDiffer` bound to
  `INTEGRATION_FIELD_DIFFER`, and the subsystem barrel generator emits that
  `forRoot` option from `integration.differ.*` in `codegen.config.yaml` (same
  off-by-default config-threading shape as 0.16.0's `listen_notify`; vendored +
  package mode both covered). A feature module that binds its own
  `IFieldDiffer<T>` still overrides entirely.

### Docs

- Differ header comment + `integration` consumer skill (`audit-and-detection.md`,
  `protocols-and-ports.md`) document the `unignore` knob and the
  `integration.differ.*` config path; the `integration-config` codegen.config
  template gains a commented `differ:` block.

## [0.17.0] — 2026-06-04

**`ActivityPattern` subject scoping is config-driven** (ACTIVITY-SUBJECT-1) —
the library's Activity base classes no longer bake the CRM term "opportunity"
into their finders. An activity/interaction entity declares which subject it is
scoped to via the pattern's new `config:` block, and the generated repo/service
expose generic, config-resolved subject lookups. Surfaced by the swe-brain
dogfood, whose interactions (meeting, email, transcript, message) reference
`person`/`repo`/`team` subjects (ADR-0006), not CRM opportunities.

Consumer census confirmed **no project used the Activity pattern** (the reference app's
sole `findByOpportunityId` is a `JunctionSyncRepository` method, not the pattern;
swe-brain's interactions are all `pattern: Integrated`), so this is a clean cut
with no aliases per the "no backwards compatibility until users" rule. The
`patterns: [Integrated, Activity]` composition — the swe-brain target — is
validated and tested.

### Added

- **`ActivityPattern.configSchema`** — `{ subject?, subjectColumn?, occurredAt? }`
  (all optional, `.strict()`). `subject` derives the FK column `<subject>_id`;
  `subjectColumn` overrides it explicitly; `occurredAt` names the recency column
  (default `occurred_at`). Validated at parse time via the standard ADR-031
  composition path; emitted onto the concrete repo as `patternConfig` (the same
  hand-off `IntegratedEntityRepository` uses for `integrationConfig`).
- **`ActivityPatternConfig`** interface exported from
  `runtime/base-classes/activity-entity-repository.ts`.

### Changed

- **`ActivityEntityRepository` finders are config-driven.**
  `findByOpportunityId` / `findRecentByOpportunityId` are replaced by
  `findBySubjectId` / `findRecentBySubjectId`, which resolve the subject FK column
  (and recency-ordering column) from `this.patternConfig` at runtime. Calling a
  subject finder with no subject configured throws a clear error naming the
  config key to set. `findByDateRange` and `findByUserId` are unchanged (actor
  scoping is generally applicable, not CRM-shaped).
- **`ActivityEntityService`** mirrors the rename: `findBySubject` /
  `findRecent` (was `findByOpportunity` / `findRecent`); `IActivityEntityRepository`
  drops the opportunity methods for the subject ones. `findByDateRange` /
  `findByUser` unchanged.
- **`ActivityPattern` inherited-method comment strings** now advertise the
  subject finders; the header's byte-identical-to-FAMILY_MAP claim is removed (it
  was a one-time PATTERN-5 migration guarantee, not a standing contract).

### Migration

No consumer action required — no project used the Activity pattern. A project
adopting it now declares `pattern: Activity` (or `patterns: [Integrated,
Activity]`) plus `config: { Activity: { subject: <entity> } }`. Named per-subject
finders (`findByPersonId`) remain available the same way they always were — via
the entity's declarative `queries:` block.

## [0.16.1] — 2026-06-04

**`WebhookFetchCallback<T>` yields `{ record, eventId?, cursor? }`** —
`WebhookChangeSource` now prefers a queue-yielded `eventId` for
`Change<T>.dedupKey` (gap #6 follow-through, swe-brain ADR-0009 Amendment B
§B5). swe-brain's Slack inbound drain documented an `eventIdField: 'externalId'`
substitution — delivery dedup happens at the receiver, so record identity stood
in for event identity. That substitution becomes genuinely unsafe once a message
and its edit (same `externalId`, different vendor event) can share one drain
batch — they'd collapse to a single `dedupKey`. Vendor delivery metadata (the
event id) should never need a field on the vendor-neutral canonical record; the
queue-yield is the right channel for it. Backward-compatible: callbacks that
yield `{ record, cursor? }` and configs that set `webhook.eventIdField` are
unchanged; opting into `eventId` is the only migration, and it's optional.

### Changed

- **`WebhookFetchCallback<T>` yield shape** is now `{ record: T; eventId?:
  string; cursor?: WebhookCursor }` (was `{ record: T; cursor?: WebhookCursor }`)
  — the new `eventId` is opt-in and additive; existing callbacks compile and run
  unchanged.
- **`WebhookChangeSource.dedupKey` precedence** is now **yielded `eventId` >
  `webhook.eventIdField` record extraction > undefined**. A non-empty yielded
  `eventId` always wins; otherwise the configured `eventIdField` is read off the
  emitted record (and still throws if the field is configured but absent on the
  record); with neither, `dedupKey` is `undefined` (the orchestrator simply has
  no delivery-level dedup signal for that change).
- **`detection-config.schema.ts`: `webhook.eventIdField` is now optional**
  (`z.string().min(1).optional()`). A callback that always yields `eventId` need
  not declare a record field for it. The `webhook` block itself stays
  structurally required in webhook mode (an empty `{}` is valid; a missing block
  is not), so the existing "webhook-mode missing webhook block" validation is
  unaffected.

### Docs

- ADR-033 §1 amended (the `webhook: { eventIdField? }` shape + the yield channel
  + dedupKey precedence), integration `SKILL.md` + consumer
  `change-sources-and-sinks.md` updated to the yield-preferred precedence.

## [0.16.0] — 2026-06-04

**Postgres LISTEN/NOTIFY wakeups** for the jobs worker + events outbox drainer
(LISTEN-NOTIFY-1, dogfood gap #7 — swe-brain's live-inbound latency). The
scaffold has documented `jobs.extensions.drizzle.listen_notify` since JOB-6 and
`JobsDomainModule` reserved the typed slot, but neither knob was wired (no
runtime, and the barrel never threaded `jobs.extensions.drizzle.*` into
`JobWorkerModule.forRoot`). This makes both real.

NOTIFY wakes the polling loop the instant work becomes claimable; **interval
polling remains the safety net** (alongside, never instead). Every `pg_notify`
is emitted **inside the same transaction** as the row write it announces, so
Postgres delivers it only on commit — durability is byte-for-byte unchanged. A
lost notification (listener down, transaction-mode pooler) degrades to today's
poll latency, never to lost work.

Measured on swe-brain's inbound spine (webhook → outbox drain → bridge wrapper →
user job): **~1.4–3.0 s → sub-500 ms** with `listen_notify: true`, zero
durability change.

### Added

- **`runtime/subsystems/jobs/pg-notify.ts`** — `PgNotifyListener` (dedicated
  listener connection off `DRIZZLE.$client`, debounced dispatch,
  reconnect-with-capped-backoff, WARN-once degradation) + in-tx `pgNotify(tx,
  channel, payload)` + channel constants. Shared by jobs + events.
- **Jobs worker** — `JobWorkerOptions.listenNotify`; LISTEN on
  `codegen_jobs_wake`, a notify for the worker's pool drives an immediate
  debounced claim cycle. `DrizzleJobOrchestrator.start()` emits the in-tx wake
  on enqueue, gated on the new `JOBS_LISTEN_NOTIFY` token (provided from
  `jobs.extensions.drizzle.listen_notify`).
- **Events drainer** — `EventsModuleOptions.listenNotify`; LISTEN on
  `codegen_events_wake`, `publish`/`publishMany` emit the in-tx wake; a
  pool-filtered drainer wakes only for its lanes.
- **Bridge** — the `BridgeOutboxDrainHook` wrapper `job_run` insert emits the
  jobs wake in the per-event drain tx, so reserved-pool wrappers wake too.
- **Generator threading** — `jobs.extensions.drizzle.{listen_notify,
  poll_interval_ms}` flow into the generated barrel's `JobsDomainModule.forRoot`
  + embedded `JobWorkerModule.forRoot({ domainModuleExtensions: { drizzle: …
  } })`; `events.extensions.drizzle.listen_notify` flows into
  `EventsModule.forRoot({ listenNotify })`. Package and vendored emission both
  covered. (The runtime already honored `JobWorkerOptions.pollIntervalMs`; it
  just never received a config value — now it does.)
- Scaffold config comments + jobs skill updated to implemented reality, with the
  **PgBouncer caveat**: LISTEN/NOTIFY requires a direct (or session-mode)
  connection — session-scoped `LISTEN` does not survive a transaction-mode
  pooler; behind one the feature degrades to polling.

## [0.15.3] — 2026-06-03

Package-mode **inbound webhook drain** — the first real exercise of
`WebhookChangeSource` by a `runtime: package` consumer (swe-brain's Slack
inbound pipeline-parity drain, ADR-0009 §6). One latent transposition this path
exercises; the fix is framework-only.

### Fixed

- **`WebhookChangeSource` (and the identically-shaped `PollChangeSource`) now
  derive `Change<T>.externalId` from the mapping `source`, not `target`.** Both
  primitives located the `DetectionConfig` mapping entry with `target ===
  'external_id'` correctly, then read the emitted record off
  `mapping.target` — a transposition. Mapping semantics are `{ source: <field on
  the emitted record>, target: <canonical column> }`, and `fetch()` reads
  `record[externalIdSourceField]` off the emitted record, so it must use
  `.source`. The two diverge only when the canonical record is vendor-neutral
  camelCase (`source: 'externalId'` → `target: 'external_id'`): such a consumer
  hit `record missing string 'external_id'` and the primitive was unusable. The
  original unit fixtures masked it by keying records `external_id` (== the
  target). Regression tests now cover the camelCase consumer shape directly.

### Added

- **Webhook/poll/detection symbols re-exported from
  `@pattern-stack/codegen/subsystems`.** `WebhookChangeSource`,
  `WebhookChangeSourceOptions`, `WebhookFetchCallback`, `WebhookFetchContext`,
  `WebhookCursor`, `buildChangeSource`, `DetectionConfigSchema`,
  `DetectionConfig` (+ poll equivalents) were previously reachable only via the
  deep `.../integration/index` path; they now ride the public barrel alongside
  the curated `IncrementalReadBase` / `ExecuteIntegrationUseCase` forwards.

## [0.15.2] — 2026-06-03

Package-mode **bridge *delivery*** — the first time a `runtime: package` consumer
(ADR-037) drives a real event→bridge→job round-trip end to end (webhook →
`domain_events` outbox → `bridge_delivery` → wrapper `@framework/bridge_delivery`
run → user `@JobHandler`). Three latent defects only this path exercises (codegen's
own tests are vendored — a single `tsc` compilation, a single in-memory Map, and a
mocked `tx` that never touches a real FK — so none of them ever surfaced). All three
fixes are framework-only; vendored mode is unaffected.

### Fixed

- **Stateful module-singletons are no longer duplicated across dist entry
  chunks** (`tsup.config.ts`: `splitting: false` → `splitting: true`). The
  published bundle is ESM and multi-entry — `runtime/**/*.ts` each emit a physical
  `dist/runtime/.../x.js` so the `./runtime/*` wildcard `exports` map resolves 1:1.
  With splitting off, esbuild INLINED every shared module into each importing entry
  chunk. Harmless for pure functions, but a correctness bug for a stateful
  singleton: `runtime/subsystems/jobs/job-handler.base`'s `JOB_HANDLER_REGISTRY`
  Map (and its `HandlerRegistry` read facade), which the `@JobHandler` decorator
  mutates at import time, got a **second copy** inlined into the `bridge/*` chunk.
  The framework's own `@JobHandler('@framework/bridge_delivery')`
  (`BridgeDeliveryHandler`, bridge chunk) registered into the BRIDGE copy while the
  jobs `JobWorker` read the JOBS copy → the worker never upserted the wrapper's
  `job` row → the bridge's outbox-drain couldn't spawn the wrapper `job_run` (its
  `job_type` FKs `job(type)`), so the `bridge_delivery` insert violated its
  `wrapper_run_id → job_run` FK and looped forever. `splitting: true` hoists each
  shared module into a SINGLE shared chunk that every entry imports, collapsing the
  registry back to one Map. The named per-entry output files are preserved (each
  entry stays a physical `dist/runtime/.../x.js`), so the wildcard `exports` map and
  the deep consumer subpaths (`…/subsystems/jobs/index`, `…/bridge/index`,
  `./subsystems`) still resolve. ESM-only build ⇒ no CJS output to regress. Guarded
  by a new dist-grep regression test.
- **`BridgeOutboxDrainHook` now inserts the wrapper `job_run` BEFORE the
  `bridge_delivery` that references it** (`bridge-outbox-drain-hook.ts`).
  `bridge_delivery.wrapper_run_id → job_run(id)` is a plain (non-deferrable) FK, so
  the referenced wrapper run must exist before the delivery row is inserted —
  otherwise Postgres rejects the delivery insert immediately. The drain previously
  inserted the delivery (with `wrapper_run_id` set) first, then the wrapper run; the
  unit tests mocked `tx`, so the ordering was never validated against a real FK.
  Idempotency is preserved: the delivery keeps its `ON CONFLICT (event_id,
  trigger_id) DO NOTHING RETURNING`, and when it conflicts (outbox replay or
  facade-eager Case B) the speculatively-inserted wrapper run is DELETEd in the same
  tx, so a skipped delivery leaves no orphan `job_run`.
- **`JobWorker.nextStepSeq` no longer array-destructures the raw `db.execute()`
  result** (`job-worker.ts`). `db.execute(sql\`…\`)` is driver-shape-dependent and
  not uniformly array-iterable: `drizzle-orm/node-postgres` returns the pg `Result`
  OBJECT (`{ rows, rowCount, … }`), so `const [row] = await this.db.execute(...)`
  threw `TypeError: {} is not iterable`. Every wrapper `@framework/bridge_delivery`
  run calls `ctx.step` → `nextStepSeq`, so the delivery failed on every attempt. The
  result is now normalised to a row array before reading, tolerating both the
  node-postgres `{ rows }` shape and a plain-array shape. Guarded by a new unit test.

## [0.15.1] — 2026-06-02

Package-mode **bridge/trigger event typing** — the fourth and final package-mode
seam (after 0.14.1 subsystems, 0.14.2 bridge, 0.15.0 events). Lets a package-mode
consumer (`runtime: package`, ADR-037) author a `@JobHandler({ triggers: [{ event:
'<their_event>', map, when }] })` on their OWN event and have it typecheck with
full per-event payload typing. Vendored mode is byte-stable; everything here is
additive.

### Fixed

- **`@JobHandler.triggers` and the generated `bridge-registry.ts` now accept a
  package-mode consumer's own events.** Previously the bridge + job-trigger types
  (`BridgeRegistry`, `BridgeTriggerEntry<T>`, `JobTrigger<TInput>`) keyed off
  `EventTypeName` imported from the bundled `events/generated/types.ts` — which
  in the published package is codegen-patterns' OWN test-fixture union
  (`contact_created`, `deal_created`, …). A consumer's
  `'inbound_webhook_received'` trigger therefore failed to typecheck
  (`'inbound_webhook_received' is not assignable to '"contact_created" | …'`) and
  their generated `bridge-registry.ts` reported "does not exist in type
  'BridgeRegistry'". The bridge/trigger types now key off an **augmentable
  `DomainEventRegistry`** (see below) instead of the bundled fixture union, so in
  the consumer's tsc program they resolve THEIR event union with full
  `EventOfType<T>` payload typing (`e.payload.<field>` is typed, not `unknown`).
  The bundled fixture-based runtime tests stay green: the bundled `TypedEventBus`
  still keys off its local `events/generated/types.ts`, and the fixtures are
  never registered into `DomainEventRegistry`, so they never leak into a
  consumer's `EventTypeName`.

### Added

- **`DomainEventRegistry` — an augmentable, empty event registry interface**
  (`runtime/subsystems/events/event-registry.ts`, re-exported from the events
  index barrel). `EventTypeName` now derives from it
  (`keyof DomainEventRegistry extends never ? string : keyof DomainEventRegistry &
  string`) and `EventOfType<T>` resolves a registered event's concrete interface
  (falling back to the structural `DomainEvent` base otherwise). Empty in the
  package and in any no-events project ⇒ `EventTypeName` degrades to `string` and
  the bridge/trigger types stay sound (`Record<string, …>` / `(e: DomainEvent) =>
  …`) — exactly the loose shape the package's own fixture tests rely on. The five
  bridge/jobs runtime files that consumed `EventTypeName` / `EventOfType` from the
  bundled `events/generated/types` (`bridge.protocol`, `job-handler.base`,
  `event-flow.service`, `bridge-outbox-drain-hook`, `bridge-delivery-handler`) now
  import them from this augmentable seam.
- **Event codegen emits a package-mode `declare module` augmentation.** In
  package mode the generated `src/generated/events/types.ts` now appends a
  `declare module '@pattern-stack/codegen/runtime/subsystems/events/index' {
  interface DomainEventRegistry { '<type>': <Type>Event; … } }` block that
  declaration-merges the consumer's events into the runtime's registry through
  the events index module specifier (the stable, public augmentation target).
  Gated on `mode === 'package'` and a non-empty event set; vendored mode emits
  nothing (the bridge/job types import the consumer's vendored `./generated/types`
  directly), so vendored output is byte-stable. Proven end-to-end with a real
  cross-`node_modules` consumer typecheck (declaration merging across the package
  boundary is finicky and is covered by a real-tsc unit test, not string
  assertions alone): an unregistered event type is rejected, and a registered
  one's trigger `map` reads `e.payload.<field>` fully typed.

## [0.15.0] — 2026-06-02

Package-mode consumer **events** — the seam that lets a project consuming the
runtime from the package (`runtime: package`, ADR-037) declare its own
`events/*.yaml`, get a typed `TypedEventBus`, and publish typed domain events.
Completes the package-mode story alongside 0.14.2's bridge fixes. Vendored mode
is byte-stable; everything here is additive.

### Added

- **`EventsModuleOptions.typedBus?: Type<unknown>`** — binds a consumer-supplied
  `TypedEventBus` class to `TYPED_EVENT_BUS` (via `forRoot`). Omitted ⇒ falls
  back to the bundled `./generated/bus` (which IS the consumer's generated file
  in a vendored tree), so existing consumers and tests are unaffected. Nest
  constructs the supplied class with this module's `EVENT_BUS` +
  `EVENTS_MULTI_TENANT` providers (string-valued tokens match across the package
  boundary).

### Fixed

- **Event codegen is package-mode-aware.** Previously `entity new --all` in
  package mode wrote the five generated event files
  (`types/schemas/registry/bus/index.ts`) into a stray
  `src/shared/subsystems/events/generated/` tree whose `../event-bus.protocol` /
  `../events.tokens` / `../events-errors` imports don't exist in package mode —
  the tree didn't typecheck and was orphaned (the bundled empty `TypedEventBus`
  won at runtime). Now in package mode the files land in the consumer's
  `src/generated/events/`, those three runtime imports resolve through the
  published `@pattern-stack/codegen/runtime/subsystems/events/index` barrel, and
  the subsystem barrel threads the generated `TypedEventBus` into
  `EventsModule.forRoot({ typedBus })`. A package-mode consumer's typed
  `publish<'…'>()` now resolves against THEIR event union and stamps the right
  `pool` / `direction`.
- **Scope-entity-type is package-mode-aware** — relocated to
  `src/generated/scope-entity-type.ts` (a self-contained zod-only union) instead
  of the stray vendored `jobs/generated/` path.
- **Package-mode bridge trigger validation now runs.** Because the consumer's
  event registry now exists at a real path (`src/generated/events/registry.ts`),
  the bridge registry generator validates `@JobHandler.triggers` event types
  against it (the 0.14.2 "known gap"). `subsystem install events` drops an
  empty-set `src/generated/events/` stub so the barrel's `./events/bus` import
  never dangles before the next `entity new`.

## [0.14.2] — 2026-06-02

Package-mode bridge fixes — the two gaps that left the event→job bridge wired but
inert when the runtime is consumed from the package (`runtime: package`, ADR-037)
rather than vendored. Both are follow-ons to 0.14.1's package-mode subsystem
support. Vendored mode is unchanged; these are additive.

### Fixed

- **Embedded worker now drains the reserved `events_*` bridge pools.** The
  subsystem barrel emitted `JobWorkerModule.forRoot({ mode: 'embedded' })` with no
  pool list, so the in-process worker polled only `interactive` + `batch` and
  bridge wrappers sat pending forever (the BRIDGE-8 footgun, just past the boot
  guard). When `bridge` is in `subsystems.install`, the embedded worker now
  defaults to `allPools: true` (every lane in-process — exactly the knob
  `BridgeModule`'s reserved-pool guard short-circuits on).
- **A package-mode consumer's `@JobHandler.triggers` now bind.** Previously
  `BridgeModule` hardwired the bundled `./generated/registry` placeholder (frozen
  `{}` inside the package), and the registry generator skipped entirely in package
  mode (it gated on a vendored `bridge.protocol.ts` that doesn't exist), so no
  event ever routed to a job. The registry is now generated into the consumer's
  `src/generated/bridge-registry.ts` (type imported from
  `@pattern-stack/codegen/runtime/subsystems/bridge/index`, install gated on
  `subsystems.install`) and threaded into `BridgeModule.forRoot({ registry })` by
  the barrel. `subsystem install bridge` drops an empty-registry stub so the
  import never dangles before the next `entity new`.

### Added

- **`BridgeModuleOptions.registry?: BridgeRegistry`** — lets the generated barrel
  supply the consumer's scanned registry. Omitted ⇒ falls back to the bundled
  `./generated/registry` (which IS the consumer's generated file in vendored
  mode), so existing consumers and tests are unaffected.
- **`jobs.worker_pools: string[]` and `jobs.all_pools: true`** config knobs on the
  embedded worker. Precedence: explicit `worker_pools` (→ `pools: [...]`) >
  `all_pools` (→ `allPools: true`) > bridge-installed default (`allPools: true`) >
  the non-reserved default (unchanged).

### Known gaps

- Package-mode trigger-event **validation** against the events registry is skipped
  (the event codegen generator is not yet mode-aware, so its registry isn't found
  under the package-mode generated path). Triggers still generate and bind; only
  the build-time "unknown event" check is inert. Tracked for a follow-on.

## [0.13.0] — 2026-05-31

Track D round-2/3 — the integration codegen now emits the **full** integration
layer. Where 0.12.x stopped at the read side (provider module, adapter scaffold,
registry, typed views), 0.13.0 adds the **module assembly** (the write/run side —
RFC-0002) and reshapes the read body into the **`IncrementalRead` primitive**
(RFC-0003). After this release the author fills only the irreducible vendor seam:
the `enumerate` / `hydrate` / `toCanonical` read methods and any non-generic sink
write logic.

Core and the four surface packages (`codegen-{mail,calendar,transcript,crm}`)
**release together** — the surfaces carry the BREAKING port change below and
require the matching core (peer dep `^0.13.0`).

### BREAKING

- **Surface ports declare `changeSources`, not `sources`.** The four surface
  ports (`MailPort` / `CalendarPort` / `TranscriptPort` / `CrmPort`) now require
  `readonly changeSources: Record<string, IChangeSource<unknown>>` — the
  per-entity change sources the adapter *contributes*, keyed by entity name —
  instead of the old `readonly sources: IEntityChangeSourceRegistry`. The folded,
  entity-keyed registry (`<SURFACE>_ENTITY_SOURCES`) is now the **surface
  module's** concern: the surface aggregator folds every provider's
  `changeSources` into it, and entity-agnostic consumers read it at runtime. This
  drops a vestigial registry injection from the adapter (it was read by nothing
  and formed a latent DI cycle — RFC-0002 §3 E0), making the adapter
  standalone-importable. The four surface packages bump to **0.2.0**; their peer
  dep on `@pattern-stack/codegen` moves to **^0.13.0**. Conformance helpers
  (`assert<Surface>Adapter`) check `changeSources` membership accordingly.

### Added

- **Integration module assembly emission (RFC-0002).** Per `(surface, provider,
  entity-with-surface)`, codegen now emits the assembly that turns a registry of
  change sources into a runnable integration per entity:
  - `<surface>/modules/<provider>/<entity>-integration.module.ts` — `@generated`
    per-entity feature module binding `INTEGRATION_CHANGE_SOURCE`
    (= `adapter.changeSources['<entity>']`, Option A) + `INTEGRATION_SINK`, a
    local `ExecuteIntegrationUseCase`, and a uniquely-tokened handle
    (`<ENTITY>_INTEGRATION_USE_CASE__<PROVIDER>`) a trigger can grab.
  - `<surface>/sinks/<entity>.sink.ts` — emit-once **default sink** scaffold
    (`// <CODEGEN-SCAFFOLD-V1>`) over the entity's generated `Integrated`
    repository (`pattern: Integrated` only — hard-errors otherwise); author fills
    any non-generic `canonical ↔ local` mapping.
  - `<surface>/<surface>-integration.module.ts` — `@generated` aggregator over
    the per-entity modules.
  - `<surface>/<surface>-integration.tokens.ts` — `@generated` use-case tokens.
- **`IncrementalRead` read primitive (RFC-0003).** A universal read capability
  (`IncrementalRead<T, F>` / `RandomRead<T>` / `IncrementalReadBase` +
  `SourcedRecord` / `Ref` / `ReadMode` / `ReadRequest` / `mapConcurrent`) in
  `runtime/subsystems/integration/`, exported from
  `@pattern-stack/codegen/subsystems`. The base decomposes the read into
  `enumerate(mode, filter) → AsyncIterable<Ref>` (cheap delta/backfill walk) and
  `hydrate(ids) → Map<id, raw>` (batched fetch-by-id), and owns the orchestration
  (drain, **filter-before-hydrate**, bounded-concurrency hydrate, per-ref cursor
  emission, `listChanges` adaptation). Cursor divisibility is kind-keyed
  (`CURSOR_DIVISIBILITY` / `isDivisibleCursor`); atomic strategies (`historyId` /
  `syncToken`) withhold the per-ref cursor until a safe boundary so an
  interrupted backfill never persists an unresumable token.
- **Read-side scaffold reshape.** For interaction surfaces (mail / calendar /
  transcript), `generateAdapterScaffold` now emits each `changeSources` entry as
  an emit-once `IncrementalReadBase<Canonical<Entity>, ResolvedFilter[]>`
  subclass — the buffer-all/serial/run-final-cursor regression becomes
  structurally unwritable. CRM keeps its author-filled `changeSources` seam
  (field-reader model, no single canonical `T`).

## [0.12.2] — 2026-05-31

Track D consumer-CLI fix. The 0.12.0/0.12.1 generator was correct in the
hermetic D7 path but broke for real consumers driving it through the CLI. Two
schema/loader bugs plus a DX gap that masked the first. No swe-brain YAML change
is required — consumer YAML already wrote the keys in the natural place; the
schema is now corrected to match.

### Fixed

- **`entity.surface` / `entity.context` schema level.** `surface:` and
  `context:` were defined at the ROOT of `EntityDefinitionSchema` (sibling of
  `entity:`/`fields:`), but consumers naturally write them INSIDE the `entity:`
  block (next to `pattern:`/`name:`/`table:`). Because the `entity:` block is
  `.strict()`, those YAMLs were rejected with "Unrecognized key(s) in object:
  'surface' at 'entity'". The fields now live in `EntityConfigSchema` and are
  read as `entity.surface` / `entity.context`. Clean break — root-level
  placement no longer validates. Read sites updated:
  `collectEntitySurfaces` (`validate-providers.ts`), `collectEntitiesBySurface`
  (`adapter-emission-generator.ts`), the provider surface cross-check
  (`entity.ts`), and the clean-lite-ps output-subfolder consumer
  (`prompt-extension.js` `buildCleanLitePsLocals`).
- **Entity `--all` discovery no longer globs `definitions/providers/`.** With
  `entities_dir: definitions`, the recursive YAML walk pulled provider files
  into the entity loader, where they fail entity validation. Entity discovery
  (`findYamlFiles`, `loadEntities`, `listEntityYamls`) now excludes the
  configured providers dir (`paths.providers`, default `definitions/providers`).
  Provider files route only through `ProviderDefinitionSchema`.

### Changed

- **`entity new --dry-run` surfaces the Zod detail.** The failure path printed
  only "Validation failed for <file>"; it now emits the same per-issue Zod
  diagnostics as `entity validate`, so a misplaced key reports which key/level
  is wrong (the DX gap that hid the `entity.surface` rejection).

## [0.12.1] — 2026-05-31

Track D (provider/adapter integration codegen) discoverability fix. The 0.12.0
generator wiring is correct and shipped — provider + adapter emission runs as a
post-step of `codegen entity new` whenever `definitions/providers/*.yaml` exist
— but nothing in the CLI surfaced that, so consumers searched `--help` for a
`provider` / `integration` / `gen` command, found none, and mistook a working
feature for a publish gap. Docs-and-help only; no generator behavior changed.

### Changed

- **`codegen entity new --help`** now documents every post-generation step it
  runs (event / bridge / orchestration / **provider + adapter (Track D)**
  codegen), including Track D's trigger (`definitions/providers/*.yaml`), output
  paths (`<backendSrc>/integrations/{providers,}`), emit-once semantics, and an
  explicit note that there is no standalone `provider` / `integration` / `gen`
  command — Track D is driven entirely by re-running `entity new`.
- **`codegen entity` summary hints** now surface a Track D regen hint when the
  project has a providers directory — a discoverability path that does not
  require reading `entity new --help`.
- **Integration domain skill** (`protocols-and-ports.md`, `SKILL.md`) documents
  the Track D invocation, the skip-when-no-providers-dir behavior, and that the
  generated scaffold (not the `.d.ts`) is ground truth for adapter port shape.

## [0.12.0] — 2026-05-31

Integration codegen retarget (RFC-0001): a **provider/adapter/surface** model
for integration codegen, plus a **surface-package framework**. Additive over
0.11.0 — new declarative inputs and emitted artifacts; existing entity codegen
is unchanged. The one breaking item (the ADR-033.2 per-entity provider tuples)
has no consumers. Consumers adopt by adding `definitions/providers/*.yaml` and
regenerating. Ships alongside four independently-versioned **surface packages**
(`@pattern-stack/codegen-{crm,calendar,mail,transcript}`) at `0.1.1`. (Their
initial `0.1.0` release peer-depended on `@pattern-stack/codegen` `^0.11.0`,
which predates the `./subsystems` export they require; `0.1.1` corrects the peer
to `^0.12.0`. The peer source fix merged with 0.12.0 but the version bump was
missed — this completes it.)

### ⚠ BREAKING CHANGES

- **ADR-033.2 per-entity provider tuples removed.** The
  `<entity>-integration-source.providers.ts` emission (`<ENTITY>_PROVIDERS`
  const + `<Entity>Provider` type) is deleted. Its replacement is the
  surface-scoped, codegen-owned typed view at
  `src/integrations/<surface>/types.generated.ts` (`<Surface>Provider` /
  `<Surface>Entity` unions + a `(provider, entity)` validity map) — a single
  source of provider truth. ADR-033.2 is superseded by RFC-0001. No published
  consumers depend on the tuples.

### Added

- **Track C — surface-package framework (ADR-036).** First-class L2 *surface
  packages* shipping type-shaped ports + DI tokens + an L3 composing port per
  integration surface:
  - **L1** — `IEntityChangeSourceRegistry` (entity-keyed change-source
    resolver) + `MemoryEntityChangeSourceRegistry` + the
    `ENTITY_CHANGE_SOURCE_REGISTRY` token, in the integration subsystem;
    exported across the package boundary via `@pattern-stack/codegen/subsystems`.
  - **`@pattern-stack/codegen-crm`** — L2 CRM ports (`IFieldDefinitionReader`,
    `IPicklistReader`, `IAssociationReader`), the `CrmCapabilities` descriptor,
    and the L3 entity-agnostic **`CrmPort`** composing port + `assertCrmAdapter`
    conformance helper (on the `/testing` subpath).
  - **`@pattern-stack/codegen-{calendar,mail,transcript}`** — incremental-read
    interaction surfaces (`CalendarPort` / `MailPort` / `TranscriptPort`,
    canonical types, capability descriptors). Independently versioned (`0.1.1`).
- **Track D — provider/adapter integration codegen (RFC-0001).**
  - `definitions/providers/<provider>.yaml` — providers as first-class
    declarative artifacts (slug, auth strategy, client, surfaces); Zod schema +
    validator with a **pre-flight import-path check** (a missing
    strategy/client export fails `cdp gen`, not NestJS boot), surface
    cross-check, and slug-uniqueness.
  - Emits, per provider × surface: a `<provider>.provider.module.ts`, an
    **emit-once** `<provider>-<surface>.adapter.ts` scaffold (sentinel-guarded,
    author-owned after first emit), fully codegen-owned adapter modules +
    barrels, a per-surface registry (`<SURFACE>_ADAPTER_CONTRIBUTIONS` →
    `<SURFACE>_ENTITY_SOURCES`, folding into the L1 registry), and the
    `types.generated.ts` typed view.
  - Optional entity-YAML **`surface:`** field — the declarative input the
    provider/adapter emission groups entities by.
- **`context:` output-folder grouping (#403).** An optional top-level entity
  `context:` nests its generated module folder under that segment
  (`<modules>/<context>/<plural>/`); no context → flat (byte-identical to
  before).
- **Multi-package release.** `just publish` publishes the root plus every
  opted-in `packages/*` (those declaring `publishConfig.access: public`) at its
  own independent version, skipping versions already on npm.

## [0.11.0] — 2026-05-30

Vocabulary rename per **ADR-0005 (swe-brain `.ai-docs/decisions/ADR-0005-rename-sync-to-integration.md`)**:
the data-movement domain `sync` → `integration` (reserving "sync" for
ElectricSQL-style replication), the `Synced` entity family → `Integrated`, and
the authenticated vendor-link `IntegrationStore` → `ConnectionStore`. This is a
clean break — there are no compat shims or deprecated aliases; consumers
migrate by **regenerating** off the renamed substrate (codegen owns the
physical/structural names).

### ⚠ BREAKING CHANGES

- **Integration engine (`sync` → `integration`).**
  - `SyncModule` → `IntegrationModule` (`.forRoot({ backend, multiTenant? })`);
    `ExecuteSyncUseCase` → `ExecuteIntegrationUseCase`.
  - Tokens `SYNC_*` → `INTEGRATION_*` (cursor store, run recorder, field
    differ, change source, sink, multi-tenant flag, module options).
  - Protocols/ports/recorders/cursor-stores/errors `sync-*` → `integration-*`;
    `runtime/subsystems/sync/**` → `runtime/subsystems/integration/**`.
  - Tables `sync_runs` / `sync_run_items` / `sync_subscriptions` →
    `integration_runs` / `integration_run_items` / `integration_subscriptions`;
    cursor column `last_sync_at` → `last_integration_at`.
  - Entity-YAML config block `sync:` → `integration:` (incl. `sync.inbound` →
    `integration.inbound`); the per-entity `*-sync-source.module.ts` codegen
    output → `*-integration-source.module.ts`.
  - CLI: `codegen subsystem install sync` → `… install integration`; the
    `/sync` skill → `/integration`.
- **`Synced` entity family → `Integrated`.**
  - `SyncedEntityRepository` / `SyncedEntityService` → `IntegratedEntityRepository`
    / `IntegratedEntityService`; `SyncUpsertConfig` → `IntegrationUpsertConfig`;
    `syncUpsertOne`/`syncUpsert`/`syncConfig`/`SyncFkResolver` →
    `integrationUpsertOne`/`integrationUpsert`/`integrationConfig`/`IntegrationFkResolver`;
    `junction-sync-repository.ts` → `junction-integration-repository.ts`.
  - YAML `pattern: Synced` → `pattern: Integrated`.
- **Auth vendor-link `integration` → `connection`.**
  - `IntegrationStore` ports → `ConnectionStore`:
    `IIntegrationReader`/`IIntegrationTokenWriter`/`IIntegrationGrantSink` →
    `IConnection*`; `DecryptedIntegration` → `DecryptedConnection`;
    `IntegrationGrantInput`/`IntegrationTokenUpdate` → `Connection*`;
    `IntegrationBrokenError` → `ConnectionBrokenError`; DI tokens
    `AUTH_INTEGRATION_*` → `AUTH_CONNECTION_*`.
  - Engine FK `integration_subscriptions.integration_id` → `connection_id`
    (the column references the connected account/instance — a *connection*;
    the table name stays `integration_subscriptions`).
  - The `examples/auth-integrations` starter is fully renamed to the connection
    vocabulary: `connection.yaml` entity (table `connections`),
    `ConnectionsService`, `ConnectionsAuthModule`, `Connection*Adapter`,
    vendored under `<modules>/connections/`. The `auth-integrations` subsystem
    **install command** keeps its name.

### Preserved (NOT renamed)

- The CLI imperative **verb** `sync` in app-level event names
  (`crm_sync_started`, `webhook_outbound_contact_sync`).
- ElectricSQL `frontend.sync` collection config (replication sense).

### Migration

No shims. Re-vendor the runtime (`codegen update`) and **regenerate** entities/
subsystems off the renamed names; update app code that references the renamed
symbols/tokens/tables/config keys. See ADR-0005 (swe-brain `.ai-docs/decisions/ADR-0005-rename-sync-to-integration.md`).

## [0.10.1] — 2026-05-28

Dogfood fixes found wiring `@pattern-stack/codegen@0.10.0` into a second
consumer (swe-brain): the type-check blockers that forced consumers to exclude
the vendored subsystem tree from `tsc` are gone. A drizzle-only install now
type-checks its full tree (`src/shared/subsystems/**` included) with no
`ioredis`/`bullmq` peer deps.

### Fixed

- **`fix(subsystems)` — detection + barrel emission key on `<name>.module.ts`
  (#4, #2).** Installing one subsystem can vendor *protocol stubs* of another
  (e.g. events vendors `bridge/bridge.protocol.ts`); detection used to report
  those stub-only dirs as `installed` and the barrel emitted a phantom
  `BridgeModule` import for a module that was never installed (TS2307).
  Detection now requires the module file; `subsystem list` reports `incomplete`
  for stub-only dirs; the barrel skips them.
- **`fix(events)` — drizzle backend type-checks against its paired schema
  (#3).** `event-bus.drizzle-backend.ts` read a `tier` column the schema never
  emitted and `tenant_id` columns only present under multi-tenancy. `tier` is
  now always emitted; `tenant_id` access is gated behind `multiTenant`, so the
  backend type-checks under any configuration.
- **`fix(subsystems)` — installs no longer vendor unselected backends (#6).** A
  `--backend drizzle` install previously vendored the Redis and BullMQ backend
  sources too, dragging `ioredis`/`bullmq` (uninstalled optional peers) into the
  consumer's type-check. The copy filter now prunes `*.redis-backend.ts` /
  `*.bullmq-backend.ts` for non-matching installs; modules lazy-load the chosen
  backend via a non-literal dynamic import; backend-specific classes are no
  longer re-exported from the public barrels; `bullmq.config.ts` is kept on
  every install (peer-dep-free) for its static token references; the BullMQ
  backend is `noImplicitAny`-clean.
- **`fix(barrel)` — empty-composer output emits the `DynamicModule` import.** A
  generated `subsystems.ts` with no composer calls referenced `DynamicModule`
  without importing it (latent since BULLMQ-1, surfaced by the stricter
  detection above).

### Added

- **`feat(cli)` — `codegen subsystem remove` (#5, #7).** Real implementation:
  deletes the vendored subsystem dir, regenerates the barrel, git-safety gated
  with `--force`, and `--yes`/`-y` parity with `install`. Prints the manual
  follow-ups it deliberately does *not* perform (config-block strip,
  `forRoot` un-registration).
- **`test(smoke)` — `run-smoke-subsystems.ts`.** Exercises an events + jobs +
  bridge drizzle install with a full-tree `tsc` (no subsystem excludes) + a
  programmatic NestJS boot that validates the bridge reserved-pool dependency
  graph. Wired into `just test-all`.

## [0.10.0] — 2026-05-27

### Added

- **`feat(cli)` — consumer skill distribution (ADR-035).** A curated
  `consumer-skills/` set (a `codegen` router plus `entities`, `subsystems`,
  `jobs`, `events`, `bridge`, `sync`) is vendored into a consumer's
  `.claude/skills/` via a new `skills` noun (`codegen skills install` / `list`),
  and by `codegen init` by default (`--no-skills` to opt out). Authored fresh
  for a consumer audience; shipped in the npm `files` array.
- **`feat(cli)` — `codegen update`.** Re-syncs the vendored runtime closure,
  installed subsystems' runtime, and consumer skills to the installed package
  version after a bump. Drift-aware, git-clean gated (`--force`), `--dry-run`;
  never touches consumer-owned files (config, `app.module.ts`, barrels).
- **`feat(parser)` — recursive YAML discovery.** Entity / relationship /
  junction / event discovery routes through a single `findYamlFiles` helper;
  domain-folder layouts (`entities/crm/account.yaml`) are first-class.

### Changed

- **Docs split.** `CONSUMER-SETUP.md` became a hub; the per-subsystem deep dives
  moved to `docs/consumer/{events,bridge,sync,auth,openapi}.md` (progressive
  disclosure), with jobs-API drift (`JobsModule` → `JobsDomainModule` +
  `JobWorkerModule`, `JobHandlerBase`, `concurrency: { key }`) corrected.

## [0.9.0] — 2026-05-25

Bundles four merged PRs (none carried a version bump): the BullMQ backend and
observability list-reads (features), plus two consumer-facing type-check fixes.

### Added

- **`feat(jobs)` — BullMQ `IJobOrchestrator` backend (BULLMQ-1, #385).** A second
  orchestrator backend behind the existing core contract, plus the Phase-1 prep:
  the bridge reserved-pool guard is revived (`JOB_WORKER_MODULE_OPTIONS` export),
  a `JobWorkerModule.forRoot({ allPools })` option, and a bridge/events-aware
  standalone `worker.ts` template.
- **`feat(observability)` — row-level list reads in the combiner (OBS-LIST-1,
  #384).** `listJobRuns` / `listEvents` / `getCorrelationTimeline` on the
  observability combiner + composing ports (drizzle + memory).

### Fixed

- **`fix(subsystems)` — type-check under a `multi_tenant:false`, no-events
  consumer (#383).** The sync schema template now always emits `tenant_id`
  (the runtime sync code references it unconditionally; `SYNC_MULTI_TENANT`
  gates enforcement, not the column), and the event-codegen generator falls back
  to `EventOfType<T> = DomainEvent` (not `never`) when no events are declared, so
  the bridge `EventFlowService` type-checks. Surfaced by a downstream consumer's
  CI; codegen-patterns' own suite never hit it.
- **`fix(clean-lite-ps)` — create-DTO nullable fields are also optional (#382).**
  `zodChainForCreate` applied `.nullable()` / `.optional()` mutually
  exclusively, so a nullable, non-required field stayed a required key.

## [0.8.1] — 2026-05-25

Closes the loop on ambient tenant scoping (0.8.0): adds the **RequesterContext
boundary** that turns an authenticated request into ambient scope, so scoping
actually engages over HTTP — including Swagger's "Authorize" bearer flow. See
ADR-0002 (`ai-docs/adrs/0002-requester-context-boundary.md`).

### Added

- **`feat(auth)` — `RequesterContextMiddleware` + `installRequesterContext`.** New
  `runtime/subsystems/auth/middleware/requester-context.ts`. The Express-style
  middleware resolves the requester via the consumer's `IUserContext` and runs the
  rest of the request inside `withRequester(...)`, so every downstream repository
  read/write is auto-scoped (ADR-0001) with no threaded `userId`. ALS-correct
  (middleware, not interceptor). `installRequesterContext(app)` is the one-liner
  for `main.ts`: resolves `AUTH_USER_CONTEXT` from the root container
  (`app.get(token, { strict: false })`), no-ops with a warning when unbound.
  Exported from the auth barrel. Verified over real HTTP — two concurrent requests
  with different bearer tokens each observe their own scope; an unauthenticated
  request observes none (`requester-context.http.spec.ts`).
- **`feat(auth)` — optional `IUserContext.resolveRequester(req)`.** Supplies the
  full `org`/`superuser` `RequesterContext` (org member list resolved at the
  boundary). Backward compatible: when absent, the boundary derives plain `'user'`
  scope from `getCurrentUserId`.

### Changed

- **`feat(scaffold)` — generated `main.ts` persists Swagger auth.**
  `SwaggerModule.setup(...)` now passes `{ swaggerOptions: { persistAuthorization:
  true } }`, so the "Authorize" bearer token survives reloads and keeps flowing as
  the `Authorization` header the boundary reads. The generated `main.ts` also
  carries a commented `installRequesterContext(app)` hint (not a static import — so
  scaffolds without the auth subsystem still compile).

### Notes

- Wiring is opt-in: add `installRequesterContext(app)` to your bootstrap after
  `NestFactory.create`. Auto-patching it in at `subsystem install auth` time (like
  the Swagger block) is a deferred follow-up (ADR-0002). A tRPC-side boundary and
  junction-repo scoping remain deferred.

## [0.8.0] — 2026-05-25

Adds **ambient tenant scoping** to `BaseRepository`: user-owned repos filter every
read/write by the requester automatically, instead of relying on hand-threaded
`userId` parameters. Ports the reference app's proven `RequesterContext` pattern into
the codegen substrate. See ADR-0001 (`ai-docs/adrs/0001-ambient-tenant-scoping.md`).

### Added

- **`feat(runtime)` — `tenant-context.ts` ambient scope primitive.** New
  `runtime/base-classes/tenant-context.ts`: an `AsyncLocalStorage`-backed
  `RequesterContext { userId, organizationId, scope?, orgUserIds? }` with
  `withRequester(ctx, fn)` (set at a boundary), `requireRequester()` /
  `tryGetRequester()` (read inside repos), and `withUserScope` / `withOrgScope` /
  `withSuperuserScope` helpers. Scope model (`'user' | 'org' | 'superuser'`)
  copied verbatim from the reference app's `packages/integrations/src/framework`.
  Vendored into consumers via `init-scaffold` and exported from the base-classes
  barrel.
- **`feat(runtime)` — `BaseRepository.scopePredicate()` + `scopeAnd()`.** When a
  repo declares `behaviors.userTracking` (i.e. the entity has the `user_tracking`
  behavior) and an ambient `RequesterContext` is active, `findById`, `findByIds`,
  `list`, `count`, `update`, and `delete` automatically filter by `user_id`:
  `= ctx.userId` (`user`), `IN ctx.orgUserIds` (`org`; empty ⇒ matches nothing),
  or unfiltered (`superuser`). **No new per-entity config knob** — it rides the
  existing (previously dormant) `userTracking` flag. No template changes.
- **Unit coverage** — `base-repository.spec.ts` gains a scoping suite that renders
  real Drizzle SQL (via `QueryBuilder`) to assert the emitted `WHERE` per scope,
  gating (off when `userTracking` false / no context), strict-mode throw, and the
  combined soft-delete + scope + leaf predicate.

### Changed

- **`scopeEnforcement` (lenient default).** With no ambient context active, a
  `userTracking` repo is **not** scoped — adopting ambient scoping is additive,
  and isolation engages only once a boundary installs `withRequester(...)`. Set
  `protected readonly scopeEnforcement = 'strict'` on a repo or family base to
  make a missing boundary throw (fail-loud). Validated against
  `crm-integrations` (no `userTracking` repos today): typecheck + 737 tests
  green, behavior unchanged.

### Fixed

- **`fix(runtime)` — soft-delete guard no longer dropped on `findById` /
  `list({where})` / bespoke query methods.** Drizzle's `.where()` *overrides* a
  prior `.where()` on a `$dynamic()` query, so the soft-delete `isNull` filter
  that `baseQuery()` added was being silently discarded whenever a leaf method
  chained its own `.where()` — only no-arg `list()` and `count()` actually
  excluded soft-deleted rows. `baseQuery(extra?)` now folds soft-delete + scope +
  the leaf predicate into a single AND-joined `WHERE`.
  - **Migration:** on `soft_delete` entities, `findById(id)` and `list({ where })`
    now correctly **exclude** soft-deleted rows (previously returned them). Code
    that relied on the old behavior to read a soft-deleted row must query
    `deletedAt` explicitly.

## [0.7.8] — 2026-05-25

Fixes a NestJS DI-resolution bug in cross-entity module wiring. A generated service that injects a sibling entity's **repository** — junction `.list()` composition (CGP-60), EAV value→definition resolution (`eav_value_table`) — failed at runtime because the sibling module exported only its **service**, never its repository (ADR-002). The code typechecked (`tsc` can't see DI wiring), so it shipped and only surfaced on a consumer's first `NestFactory` boot (crm-integrations).

### Fixed

- **`fix(templates)` — entity modules export their repository.** `templates/entity/new/clean-lite-ps/module.ejs.t` now emits `exports: [<Service>, <Repository>]`. Cross-module consumers already imported the sibling *module*; the repository was just never exported, so DI couldn't resolve it. Exporting it means the consumer injects the **home-module instance** — the only place the repo's own dependencies are wired (e.g. an EAV entity's repository injects `FieldValueService` for the sync dual-write transaction, so it can only be constructed in its home module; local-providing it elsewhere can't satisfy that dep). ADR-002 revised: the repository is part of a module's public surface; use-case internals stay unexported.

### Added

- **DI-resolution smoke gate (`test/smoke/verify-boot.ts`).** Boots the generated `AppModule` via `NestFactory.create` + `app.init()` — instantiating every provider across every module — wired into the junction smoke (`run-smoke-junction.ts` step 10). Closes the gap that let the bug ship: the junction + EAV pipelines were gated only by `tsc` + grep, neither of which exercises runtime DI. Verified: reverting the repository export passes `tsc` but fails the boot gate with the exact `UnknownDependencies` error.

## [0.7.3] — 2026-05-23

Auto-emits `<generated>/subsystems.ts` — a `SUBSYSTEM_MODULES` barrel of `forRoot()` calls for every installed subsystem. Removes the "did I forget to wire `SyncModule`?" class of silent-failure bug when a subsystem is declared in `subsystems.install` but never imported into AppModule.

### Added

- **`feat(codegen)` — subsystem composition barrel.** New `src/cli/shared/subsystem-barrel-generator.ts` emits `<generated>/subsystems.ts`:

  ```ts
  // AUTO-GENERATED — wire into AppModule once:
  // @Module({ imports: [DatabaseModule, ...SUBSYSTEM_MODULES, ...GENERATED_MODULES] })
  import type { DynamicModule } from '@nestjs/common';
  import { EventsModule } from '../shared/subsystems/events/events.module';
  import { JobsDomainModule } from '../shared/subsystems/jobs/jobs-domain.module';
  import { JobWorkerModule } from '../shared/subsystems/jobs/job-worker.module';
  import { BridgeModule } from '../shared/subsystems/bridge/bridge.module';
  import { SyncModule } from '../shared/subsystems/sync/sync.module';

  export const SUBSYSTEM_MODULES: DynamicModule[] = [
    EventsModule.forRoot({ backend: 'drizzle', multiTenant: false }),
    JobsDomainModule.forRoot({ backend: 'drizzle', multiTenant: false }),
    JobWorkerModule.forRoot({ mode: 'embedded' }),
    BridgeModule.forRoot({ backend: 'drizzle', multiTenant: false }),
    SyncModule.forRoot({ backend: 'drizzle', multiTenant: false }),
  ];
  ```

  Composer coverage: `events`, `jobs` (+ `JobWorkerModule` when `worker_mode: 'embedded'`), `bridge`, `sync`. `auth`, `auth-integrations`, `observability` are out of scope (their `forRoot` shapes take init-time arguments — encryption keys, IUserContext adapters — that can't be synthesized from config alone; hand-wire those).

- **Auto-regen wiring.** `codegen entity new --all` and `codegen subsystem install <name>` now call `regenerateSubsystemBarrel({ ctx, generatedDir })` after their existing barrel work. Soft-fail (warn-only) to match the entity-barrel pattern.

- **8 unit tests** under `src/__tests__/cli/subsystem-barrel-generator.test.ts` covering empty install set, single-subsystem composition, full-minimum-set ordering, `worker_mode: 'embedded'` toggle, `multi_tenant` propagation, unsupported subsystem reporting via `skipped`, default options when config block is missing.

### Migration

Greenfield: re-run `codegen entity new --all` and add `...SUBSYSTEM_MODULES` to your AppModule's `imports`. The barrel is opt-in — existing AppModules continue to work without it.

The 4 subsystems composer currently supports are the ones consumers actually wire today; widening the composer set is straightforward — see `COMPOSERS` map in `subsystem-barrel-generator.ts`.

### Known interaction

If your project uses `SyncModule.forRoot({ backend: 'drizzle', multiTenant: false })`, tsc will surface pre-existing `tenantId`-reference errors in `sync-cursor-store.drizzle-backend.ts` / `sync-run-recorder.drizzle-backend.ts` when the subsystem barrel transitively pulls those files into typecheck scope. This is an unrelated upstream issue (multi-tenancy-off + drizzle backend wasn't typecheck-clean before this PR either; consumers worked around it by excluding `src/shared/subsystems` from tsconfig). Either keep the exclude in place, or set `multi_tenant: true` in your sync config to add the `tenant_id` column the backends reference.

## [0.7.2] — 2026-05-23

Hotfix for the sync subsystem differ — `external_id_tracking` columns (added by the `external_id_tracking` behavior) were always emitting field diffs even when they hadn't changed in vendor input, producing churn. (Shipped on `main` between 0.7.1 and the junction-import dedupe; previously unreleased.)

## [0.7.1] — 2026-05-23

Hotfix for the junction emit pipeline (CGP-60, shipped in 0.7.0). When a parent entity participated in **multiple junctions** (e.g. `contact` appearing as the right side of both `account_contact` and `opportunity_contact`), each junction's `_inject-parent-{service,module}-import-clp-{left,right}.ejs.t` template emitted the same shared `import { forwardRef } from '@nestjs/common';` line independently — producing duplicate-import TS errors (TS2300 `Duplicate identifier 'forwardRef'`). The same loop also re-emitted the counterparty entity type import (`import type { Account } from '../accounts/account.entity'`), which collided with the parent's own `belongs_to` import emitted by `service.ejs.t`.

### Fixed

- **`fix(codegen)` — junction import dedupe across multi-junction parents.** Split each of the 4 existing junction inject templates (`_inject-parent-{service,module}-import-clp-{left,right}.ejs.t`) into 3 narrower inject templates with broader `skip_if` guards:
  - `_inject-parent-{service,module}-forwardref-clp-{left,right}.ejs.t` — emits only `import { forwardRef }`, gated by `skip_if: "import { forwardRef"` (matches actual import line, not body usage)
  - `_inject-parent-service-counterparty-clp-{left,right}.ejs.t` — emits the counterparty entity type import, gated by `skip_if: "from '<counterparty-path>'"` (matches any prior import from that path, including the parent's `belongs_to` import)
  - Existing `_inject-parent-{service,module}-import-clp-{left,right}.ejs.t` — narrowed to just the junction-specific imports (already had a per-junction `skip_if`)
- Updated junction snapshot tests (`test/junction/__snapshots__/opportunity-contact.test.ts.snap`, `opportunity-activity.test.ts.snap`) to reflect the new split-block layout.

### Migration note

No breaking change for the emitted code semantics — the output is functionally identical for single-junction projects, and now actually compiles for multi-junction projects. Greenfield re-emit is safe; existing emitted files re-emit cleanly via `--force`.

## [0.6.8] — 2026-04-28

Hotfix for enum codegen in the `clean-lite-ps` template pipeline. Surfaced during integration-patterns Wave 0b: enum-typed YAML fields emitted a Drizzle `text()` column instead of a `pgEnum`, so `InferSelectModel` resolved to `string` instead of the literal-union type and forced hand-casts in consumer code (e.g. `as DecryptedIntegrationRow['status']`).

### Fixed

- **`fix(codegen)` — clean-lite-ps enum emission.** `templates/entity/new/clean-lite-ps/prompt-extension.js` now produces `pgEnum` declarations + column references for any field with `choices` (or `type: enum`), matching the backend pipeline at `templates/entity/new/backend/database/schema.ejs.t:66-104`. Generated entity files now contain `export const xEnum = pgEnum('x', [...])` ahead of the `pgTable(...)` block and reference `xEnum('x').notNull()` inside the column map. `pgEnum` is added to the `drizzle-orm/pg-core` import list automatically when any enum field is present. The emitted `InferSelectModel` type now narrows to the literal union — consumers can drop `as Row['status']` casts. New unit coverage: `src/__tests__/clean-lite-ps/entity-enum-template.test.ts`.

### Migration note

Not a breaking change for the emitted code shape (the field's TypeScript type narrows — a strict superset of what consumer code can do). Existing Postgres databases generated against 0.6.7 or earlier will need a one-time `CREATE TYPE … AS ENUM (...)` + `ALTER TABLE … ALTER COLUMN x TYPE x_enum USING x::x_enum;` migration, since the column was previously `text`. Greenfield projects, or anyone regenerating before the first migration runs, are unaffected.

## [0.6.7] — 2026-04-28

Hotfix bundle for `cdp subsystem install auth-integrations`. 0.6.5 / 0.6.6 shipped the auth-integrations starter and install template, but every downstream consumer ran into four blockers on a fresh install. None of them surfaced from the source-checkout smoke (the install code resolves examples/ via the package root, which exists in dev) — they only exposed themselves through `npm install + bunx cdp subsystem install auth-integrations` against the published tarball. Bundles a fifth fix that unifies the integrations folder layout. Surfaced by integration-patterns Wave 0b.

### Changed

- **BREAKING — `fix(cli)` #303 (fix #5)** — `cdp subsystem install auth-integrations` now vendors the starter under `<paths.backend_src>/modules/integrations/` (override via `paths.modules_dir`), next to the codegen-emitted `integration` entity module. Previously: `<paths.backend_src>/shared/integrations/`. The starter's runtime tree is now organized under `adapters/`, `facade/`, and `oauth/use-cases/` subfolders to avoid collision with codegen output, and `IntegrationsAuthModule` lives at the integrations folder root. Relative imports inside the vendored files (and the bare-package auth import rewriter, fix #3) target the new layout. Detection (`detectInstalledSubsystems`) checks the new vendor target first and falls back to the legacy shared/integrations location for any pre-0.6.7 install. Pre-1.0; the only downstream consumer of 0.6.5/0.6.6 is integration-patterns Wave 0b (unmerged).

### Fixed

- **P0 — `fix(packaging)` #303** — added `examples/auth-integrations/**` to `package.json:files`. The 0.6.6 tarball did not include the starter source; `cdp subsystem install auth-integrations` therefore failed to find `node_modules/@pattern-stack/codegen/examples/auth-integrations/` and aborted the vendor copy. Narrowed to the auth-integrations subtree only — internal `examples/` (eav etc.) stay out of the published artifact. Prevention: `src/__tests__/templates/auth-integrations-files-coverage.test.ts` walks every file under `examples/auth-integrations/` and asserts it matches a `files` pattern.
- **`fix(cli)` #303** — `cdp subsystem install auth-integrations` no longer drops `integration.yaml` at the wrong path. The scaffold-locals resolver was reading `paths.definitions` (a key that doesn't exist in the schema); switched to `paths.entities` with a fallback to legacy `paths.entities_dir`, matching the resolution order in `Context.entitiesDir` and `cdp project init`. Default location (`<cwd>/definitions/entities/integration.yaml`) is unchanged.
- **`fix(cli)` #303** — vendored adapters under `<sharedRoot>/integrations/` no longer carry bare-package imports `from '@pattern-stack/codegen/runtime/subsystems/auth'`. Those imports both fail `tsc --noEmit` (the package's `exports` map points at compiled `dist/runtime/*` files, not deep subpaths) AND would inject against the publisher's compiled token Symbols rather than the consumer's vendored auth subsystem (duplicate-DI hazard). The install logic now rewrites every such specifier to a relative path resolving against `<subsystemsRoot>/auth` at copy time.
- **`fix(examples)` #303** — `IntegrationsAuthModule` is now `@Global()`. `AuthController` lives inside `AuthModule`'s injector and resolves the `AUTH_INTEGRATION_*` providers exposed by `IntegrationsAuthModule`; without `@Global()`, Nest fails to boot. Same root cause as the auth-bindings module pattern in integration-patterns PR #93.

## [0.6.6] — 2026-04-27

Bundled cleanup PR for the auth subsystem surfaced during integration-patterns review. Pre-1.0, so two breaking renames are taken without compatibility shims.

### Changed

- **BREAKING — env var rename.** `TOKEN_ENCRYPTION_KEY` → `INTEGRATION_TOKEN_ENCRYPTION_KEY`. The auth subsystem only encrypts integration tokens; the scoped name is clearer about what the key protects and avoids colliding with other token-encryption keys a consumer might own. Read site (`runtime/subsystems/auth/backends/encryption-key/env.ts`), install template (`templates/subsystem/auth/env-config.ejs.t` + idempotency `skip_if`), CLI scaffold helpers, tests, and docs all moved together. Consumers running 0.6.5 must rename the env var and the `skip_if` line in their generated `.env.config`.
- **BREAKING — interface rename.** `ProviderStrategy` → `IProviderStrategy` to match the rest of the auth port naming (`IIntegrationReader`, `IUserContext`, `IOAuthStateStore`, `IEncryptionKey`). Convention documented at the top of `runtime/subsystems/auth/protocols/provider-strategy.ts`: `I*` for behavioral ports, no prefix for data DTOs / template-method abstract classes. `ProviderStrategyRegistry` (a `ReadonlyMap` value-shape) keeps its name.
- **OSS-hygiene scrub.** Removed or generalized references to the upstream extraction-source consumer across `runtime/`, `examples/`, and user-facing docs. ADRs and RFCs that document decision history retain their references intentionally.

Auth subsystem reaches consumers. `runtime/subsystems/auth/`, the `auth-integrations` starter, and the `cdp subsystem install auth` + `auth-integrations` templates were all merged on `main` (PRs #289, #290, #292, #293, #294, #295) but the published artifact was still pinned at `0.6.4`. This release ships them.

### Added

- **`feat(auth)` #289** — provider-agnostic `AuthController` mounting `GET /auth/:provider/connect` and `GET /auth/:provider/callback`, plus the `IUserContext` / `IOAuthStateStore` / `IIntegrationGrantSink` ports and memory + drizzle state-store backends. `OAuth2RefreshStrategy` extracted as a template-method base class. See `runtime/subsystems/auth/`.
- **`feat(examples)` #290** — `examples/auth-integrations/` starter: canonical `integration.yaml` entity + adapters that satisfy the three `AUTH_INTEGRATION_*` ports + `IntegrationsService` facade.
- **`feat(cdp)` #293** — `cdp subsystem install auth` and `cdp subsystem install auth-integrations` templates. The auth template emits `auth_oauth_state` drizzle schema, appends `TOKEN_ENCRYPTION_KEY` + `AUTH_REDIRECT_URI_BASE` to `.env.config`, and drops a TODO into `app.module.ts`. `auth-integrations` vendors the starter under `apps/api/src/shared/integrations/`.

## [0.6.4] — 2026-04-27

Two consumer-DX fixes surfaced by a fresh `cdp project init` run.

### Fixed

- **`fix(init)` #277** — typed the empty `GENERATED_MODULES` barrel emitted by `cdp project init`. The scaffold previously emitted `export const GENERATED_MODULES: unknown[] = []`, which fails `tsc --noEmit` against the scaffolded `app.module.ts` (`...GENERATED_MODULES` spread doesn't satisfy NestJS's `imports:` type) on day one of any new consumer project. Now typed as `Array<Type | DynamicModule | Promise<DynamicModule> | ForwardReference>`. Entity-populated barrels remain unaffected — class refs already satisfy `Type`.

### Changed

- **`fix(bin)` #277** — added `codegen` as the primary bin name in `package.json`. The previous bin name `cdp` collides with an unrelated published npm package, so `bunx cdp ...` (without a local install) silently fetches and runs the wrong package. The CLI banner, README, and downstream docs all already refer to the binary as `codegen`. `cdp` is preserved as an alias for backwards compatibility.

## [0.6.3] — 2026-04-26

### Fixed

- **`fix(publish)`** — remove stray `"private": true` field introduced incidentally in `0.6.2` (PR #273). `0.6.2` could not be published to npm (`EPRIVATE` error from `npm publish`). `0.6.3` is functionally identical to `0.6.2` plus the manifest fix.

## [0.6.2] — 2026-04-26

Critical hotfix for #272 + #269. `0.6.1` shipped with a tarball-only failure mode: `cdp entity` died with `Unknown Syntax Error: Extraneous positional argument ("entity")` because the entity noun silently failed to register. The actual cause was hidden by a bare `try { ... } catch {}` in `loadNouns()` swallowing the import error.

### Fixed

- **`fix(release)` #272** — root cause: `typescript` was declared in `devDependencies` but `import ts from 'typescript'` runs at module init from `src/cli/shared/bridge-registry-generator.ts` and `src/cli/commands/events.ts`. tsup externalizes `dependencies` / `peerDependencies` only — devDeps get inlined into `dist/src/cli/index.js`. The CJS `typescript` package then triggers `Dynamic require of "fs" is not supported` when its body runs inside the ESM bundle, killing the entity-noun import. The repo's source-checkout smoke (`just test-smoke`) doesn't catch this because it runs against `src/`, not the bundled tarball, where `typescript` resolves through Node's normal module loader. Fix: move `typescript` to `dependencies`. ts-morph already depended on it transitively; this just makes the direct import path correct.
- **`fix(cli)` #269** — `loadNouns()`'s per-noun `try { ... } catch {}` blocks silently dropped any noun whose import failed, so #272 surfaced as a cryptic "extraneous argument" error from clipanion instead of the real `Dynamic require of "fs"` ImportError. Replaced the dynamic-import + try/catch loader with static top-of-file imports and a flat `nouns` array. Static imports fail loudly at module-init with the real error; there is nothing left to catch. The defensive try/catch was a phase-transition artefact (intent: "skip unimplemented nouns") with no remaining purpose — every noun is now implemented and required.

### Prevention

The post-publish smoke (#190 / PR #271) catches this regression class: it packs the tarball, installs into a fresh tmp project, and exercises `cdp entity new --all` end-to-end. Once that lands on `main`, any future devDep-vs-bundle drift will fail CI on the publish path rather than on first npm-install by a downstream consumer.

## [0.6.1] — 2026-04-26

Critical hotfix for #266. `0.6.0` shipped with a broken `entity new` command for every npm consumer: `templates/entity/new/prompt.js` and `templates/entity/new/clean-lite-ps/prompt-extension.js` import runtime helpers from `../../../src/config/*.mjs` and `../../../src/patterns/registry.js`, but the `package.json:files` manifest excluded `src/`. Every published-tarball invocation died with `ResolveMessage: Cannot find module '../../../src/config/paths.mjs'`. The repo's smoke + baseline tests didn't catch this because they run from the source checkout, where the relative paths resolve directly.

### Fixed

- **`fix(release)` #266** — extend `package.json:files` with the narrow set of `src/` paths that templates reach for at runtime: `src/config/*.mjs`, `src/schema/naming-config.schema.mjs`, `src/patterns/registry.ts`, `src/patterns/pattern-definition.ts`, `src/patterns/library/*.ts`. Narrow paths (not a broad `src/` entry) so test files and CLI source stay out of the tarball. Verified by `npm pack && npm install ./pack.tgz && entity new` against a real fixture entity — generation now succeeds end-to-end.

### Added

- **Prevention test** at `src/__tests__/templates/files-manifest-coverage.test.ts`: statically scans every `templates/**/*.{js,mjs,cjs}` for relative imports that escape the `templates/` tree, resolves each against the source layout (with `.js → .ts` rewrite for Bun TS-aware ESM), and asserts the resolved path matches at least one entry in `package.json:files`. Fails CI when a future template adds a cross-package import without updating the manifest. Closes the hole identified in #190 (post-publish smoke proposal).

## [0.6.0] — 2026-04-26

Sync subsystem Phase 2: configurable change sources land. Detection mode is now declarative — entity YAML carries a `detection:` block parsed into a typed `DetectionConfig`, and codegen emits a per-entity Map factory module that wires consumer-supplied adapter callbacks to the right primitive. Plus audit-tier event classification (epic #242 phases 1–4).

### Added — sync configurable change sources (epic #226 / ADR-033)

- **`feat(sync)` #234 (#226-1)** — `DetectionConfigSchema` (Zod) at `runtime/subsystems/sync/detection-config.schema.ts`: discriminated union over `mode: 'poll' | 'webhook'`; flat-AND `ResolvedFilter` triples (`eq | neq | in | nin | gt | gte | lt | lte`); `CursorStrategy` tagged union (`systemModstamp | replayId | timestamp | eventId`); `poll.provenance: 'cdc'` knob for Stripe-style cursor-based event endpoints. Single source of truth for filter/mapping/cursor shape across the subsystem. ADR-033 locked. (`fced3e0`)
- **`feat(sync)` #237 (#226-3)** — `PollChangeSource<T>` poll-mode primitive parameterized by parsed `DetectionConfig` + `PollFetchCallback<T>`. Owns filter resolution, field-mapping → `externalId`, middleware composition, `Change<T>.source` provenance. (`2ba968e`)
- **`feat(sync)` #238 (#226-4)** — `WebhookChangeSource<T>` webhook-mode primitive: stamps `Change<T>.source = 'webhook'`, populates `dedupKey` from `webhook.eventIdField`. Passive iterator (does not drive the orchestrator). Inbound staging schema stays consumer-owned per ADR-002 §Phase 4. (`86f252b`)
- **`feat(sync)` #239 (#226-5)** — `createLoopbackMiddleware(store)` factory: loopback fingerprint suppression now ships as a stock `ChangeMiddleware<T>` consumers compose into a primitive's middleware chain. Orchestrator's `@Optional() SYNC_LOOPBACK_FINGERPRINT_STORE` branch deleted. (`f099269`)
- **`feat(schema)` #236 (#226-6)** — entity-YAML `detection:` block validated against `DetectionConfigSchema` at `pts codegen entity validate`. (`7fb27d9`)

### Added — provider-keyed detection (RFC #241 / ADR-033.1 + ADR-033.2)

- **`feat(schema)` #255 (ADR-033.1 a)** — `detection: z.record(z.string(), DetectionConfigSchema)`. Provider name is structure (the YAML key), not a new schema field. Within-file `superRefine` cross-checks every `detection:` key exists under `sync.providers:`. Multi-provider entities (HubSpot + Salesforce on the same canonical entity) are now first-class. (`d58d0e3`)
- **`feat(sync)` #256 (ADR-033.1 b)** — `buildChangeSource()` runtime factory: switches on `cfg.mode` to instantiate `PollChangeSource<T>` or `WebhookChangeSource<T>`, threads middlewares. Hides per-mode option-bag asymmetry (`adapter` vs `queue`) behind a single `fetch` callback parameter. Barrel-exported. (`5485922`)
- **`feat(codegen)` #259 (ADR-033.1 c + ADR-033.2)** — per-entity `<entity>-sync-source.module.ts` factory module: emits `<ENTITY>_DETECTION_CONFIGS` (private const) + `<ENTITY>_POLL_FETCH_REGISTRY` (consumer fills) + `<ENTITY>_CHANGE_SOURCES: ReadonlyMap<string, IChangeSource<T>>` (factory output). One module per entity regardless of provider count; no per-provider symbols. Also emits sibling `<entity>-sync-source.providers.ts` with `as const` tuple + `<EntityName>Provider` literal-union type for compile-time consumer registry checks. Drops `isCleanArchitecture` gate so the template emits in `clean-lite-ps` too. (`43a30ae`)
- **ADRs locked** (PR #249): `docs/adrs/ADR-033.1-provider-keyed-detection.md` (Accepted), `docs/adrs/ADR-033.2-typed-provider-artifacts.md` (Accepted), `docs/adrs/ADR-034-provider-registry.md` (Draft — placeholder for project-wide provider registry; tightens 033.1 validation when consumed). (`dfa90cd`)

### Added — audit-tier event classification (epic #242 phases 1–4)

- **`feat(events)` #219** — `tier` as a first-class event classification (`audit | domain | analytics`); foundation for downstream routing decisions. (`ad648df`)
- **`feat(events)` #258 (#244)** — `tier` column on event tables + CHECK constraint + Zod lock. Schema-level enforcement that every published event carries an explicit tier. (`14740b1`)
- **`feat(events)` #262 (#245)** — codegen emits `tier`; codegen errors on `audit` events used as bridge triggers (audit-tier is bridge-inert by design). (`9685021`)
- **`feat(events)` #263 (#246)** — `TypedEventBus` stamps `tier` on publish; audit-tier routing forced to `null` (no bridge delivery). (`160c8a1`)
- **`feat(bridge)` #264 (#247)** — bridge `processEvent` short-circuits on `tier === 'audit'` at the top of the handler, before any work. (`369dfaf`)

### Changed — breaking

- **`feat(sync)!` #235 (#226-2)** — `IChangeSource<T>.listChanges` signature is now `(subscription, cursor)` (cursor passed by value at the port seam, ADR-033). Every in-tree adapter and test fake updated. Downstream consumers must update their adapter shells. (`663b621`)
- **`feat(sync)!` #239 (#226-5)** — `SYNC_LOOPBACK_FINGERPRINT_STORE` no longer a top-level orchestrator binding. Consumers using the orchestrator-side loopback path migrate to `createLoopbackMiddleware(store)` composed into their primitive's middleware chain. Migration documented in `docs/guides/sync-migration.md`. (`f099269`)

### Docs

- `.claude/skills/sync/SKILL.md` — Phase 2 gating sentence flipped to "PollChangeSource emission shipped (provider-keyed); webhook + streaming deferred"; new factory + middleware files added to runtime snapshot.
- `docs/CONSUMER-SETUP.md#sync-subsystem` — "Detection block — provider-keyed codegen factory module" walkthrough added.
- `docs/guides/sync-migration.md` — "Migrating from a hand-authored `IChangeSource` to a provider-keyed `detection:` block" appended.

## [0.4.4] — 2026-04-23

### Fixed

- **`fix(jobs)` #197 — SEVERITY: silent pool-level outage.** `JobWorkerModule` was passing `def.queue` (e.g. `'jobs-crm-sync'`) as the worker's claim-filter pool, but the orchestrator writes the logical `poolName` (e.g. `'crm_sync'`) into `job_run.pool` from `@JobHandler.meta.pool`. As a result, **no job in any stack using `@JobHandler` was ever claimed by a worker** — the claim query never matched a row, zero exceptions were raised, and the pool sat idle. Every consumer of the jobs subsystem since pools-and-queues diverged was affected. Fixed by passing `poolName` as the worker's `pool`. If you ran 0.4.0–0.4.3 with `@JobHandler` handlers: any jobs enqueued in that window are still pending in `job_run` with `status='pending'` and will now claim on next worker tick.
- **`fix(jobs)` #197 — cross-module handler DI scope.** `moduleRef.create(HandlerClass)` only instantiates within `JobWorkerModule`'s scope, so any handler with a cross-module `@Inject` dep (e.g. a sync job injecting a factory from a feature module) crashed at claim time with "not a provider of the current module". The 0.4.3 `ModuleRef` fix was necessary but not sufficient. Switched to `moduleRef.get(HandlerClass, { strict: false })` in both the Drizzle worker and the in-memory orchestrator, which walks the whole DI graph. **New hard requirement**: handler classes MUST be registered as providers in their owning `@Module`. `@JobHandler` registers with the job registry, not with Nest DI — both registrations are required. Documented in `.claude/skills/jobs/handler-authoring.md`.

### Added

- **`feat(events)` #198 — `type: array` payload field.** Closes a silent validation hole. Payloads with list-shaped fields had no well-typed representation; the only option was `type: json`, which emits `Record<string, unknown>` / `z.record(z.unknown())`. At publish time the runtime Zod validator rejected actual arrays, the event was dropped, and downstream `bridge_delivery` rows never landed — with no surfaced error. Now: `type: array` with a required scalar `items:` (`uuid | string | number | boolean | date`) emits `T[]` + `z.array(T)`. Nested arrays / nested json inside an array are deliberately rejected — payloads are a wire format, not an embedded schema. Consumer migration: change any list-shaped payload field from `type: json` to `type: array, items: <scalar>`, re-run `codegen events`, drop any `as unknown as Record<string, unknown>` publish-site casts.

## [0.4.3] — 2026-04-22

### Fixed
- **`fix(jobs)`** — handlers are now instantiated via `ModuleRef` so `@Inject()`-annotated constructor parameters resolve correctly. Applies to both the Drizzle and in-memory job backends. Before this fix, handlers with DI-injected dependencies would fail at runtime because the worker constructed them outside Nest's container. (commits e7348cd, c685a63)
- **`fix(bridge)` #193** — bridge registry codegen is gated on the bridge subsystem being installed (PR #192), and `bridgeHandlersDir` now resolves under `paths.backend_src` instead of hard-coding `src/jobs` (PR #194). Together these close the "stray `src/shared/subsystems/bridge/generated/registry.ts` with broken `../bridge.protocol` import" bug for both the "bridge declared in config but not installed" case and the "installed with non-default backend_src so triggers were never scanned" case.

## [0.4.1] — 2026-04-21

### Added
- **`codegen project upgrade-openapi`** — surgical AST-based codemod that brings an existing consumer `src/app.module.ts` + `src/main.ts` up to the OPENAPI-4 shape `project init` emits on a fresh project. Merges `@nestjs/common` imports, adds `OpenApiModule` (the `@Global()` wrapper around `OPENAPI_REGISTRY`), wires it into `AppModule.imports`, injects the two-pass Swagger bootstrap into `main.ts`, and vendors `src/shared/openapi/*`. Idempotent; `--dry-run` and `--path` supported. Proof-of-concept for issue #188 (additive subsystem install, targeted for 0.5.0).
- **`src/cli/shared/ast-patch.ts`** — ts-morph patching primitives (`ensureImport`, `ensureClassDeclaration`, `ensureModuleImportEntry`, `ensureMainSwaggerBlock`). Each is idempotent and bails cleanly on exotic shapes (factory-based modules, non-array `imports`, missing `@Module()` decorator).

### Changed
- **`project init` skip reasons** — when `app.module.ts` or `main.ts` exist, the skip message now points at `codegen project upgrade-openapi` as the automated path (previously instructed manual wiring only).

### Dependencies
- Added `ts-morph` (runtime dep; CLI-side) for AST manipulation.

### Added
- **Noun-verb CLI** — Clipanion-based CLI replacing the legacy single-file handler. Commands: `entity`, `subsystem`, `project`, `dev`. Each noun has a summary pane with dynamic hints. (ADR-015)
- **UI toolkit** — chalk theme tokens, icons with ASCII fallback, Ora spinners, pane/hints rendering, `--json` mode across all commands. (ADR-016)
- **Barrel files** — `src/generated/modules.ts` and `src/generated/schema.ts` replace app.module.ts injection. Codegen never touches user-authored files. (ADR-017)
- **`codegen init`** — scaffolds a consumer project: codegen.config.yaml, tsconfig path aliases, DatabaseModule, runtime shims, empty barrels, example entity YAML.
- **`codegen dev`** — manages Docker services (Postgres + Redis), starts/stops the NestJS app, shows health dashboard with endpoint probing.
- **Redis event bus** — `EventsModule.forRoot({ backend: 'redis' })` using ioredis Pub/Sub. Optional peer dependency.
- **Declarative query methods on repository** — clean-lite-ps repository template now generates `findByX` methods from the `queries:` block.
- **Smoke test harness** — `just test-smoke` scaffolds a fresh project, generates entities, runs `tsc --noEmit`. Catches template and import regressions.
- **Consumer setup docs** — `docs/CONSUMER-SETUP.md` covering the full wire-up contract: tsconfig aliases, DatabaseModule, runtime shims, barrels.
- **Browser-pilot agent** — Playwright + Chrome DevTools + Lighthouse MCP for endpoint verification and visual QA.
- **Team agents** — architect, builder, coordinator, validator adapted for codegen-patterns workflows.
- **Dev companion commands** — `/dev-check`, `/dev-test`, `/dev-debug` for interactive development with teammate/subagent fallback.
- **Claude Code skill** — `.claude/skills/codegen/SKILL.md` teaches Claude the full CLI reference. Install with `just install-skill <target>`.

### Changed
- **Package renamed** from `@anthropic/codegen` to `@pattern-stack/codegen`.
- **Repo reorganized** — source under `src/`, shipped runtime under `runtime/`, tests under `src/__tests__/`. Root cut from ~17 directories to 5.
- **`output/` renamed to `src/formatters/`** for clarity.
- **`shared/` renamed to `runtime/`** — makes the generator-vs-emitted boundary visible.
- **`generate.cleanLitePs`** replaced by `generate.architecture: 'clean' | 'clean-lite-ps'` enum. No deprecation shim (no existing users).
- **`generate.frontend`** added (default `false`). Scanner flips true when `apps/frontend/` detected.
- **Use case naming** — declarative queries now emit entity-prefixed names (`FindAccountByDomainUseCase`, not `FindByDomainUseCase`). Prevents cross-entity collisions.
- **WithAnalytics mixin** — preserves abstract base class type and method signatures through the mixin chain.
- **`baseQuery()`** uses Drizzle `$dynamic()` for consistent return type. Fixes `.where()` chaining in all family repositories.
- **Subsystem install default path** — `shared/subsystems/` (was `src/shared/subsystems/`).
- **Drizzle backend filter** — `subsystem install --backend drizzle` now keeps memory backend too (needed for tests).

### Fixed
- Clean-lite-ps and clean-architecture templates no longer both emit when one is selected.
- Frontend templates no longer emit when `generate.frontend` is false.
- `app.module.ts` injection removed entirely (replaced by barrels).
- Templates dir resolves correctly when CLI invoked from outside the repo.
- WithAnalytics template import changed from `base-analytics-service` to `with-analytics` (matches runtime filename).
- EJS HTML-escape in declarative query templates — enum union types (`'active' | 'inactive'`) no longer rendered as `&#39;active&#39;`.
- Validator includes `belongs_to` foreign key fields in available-fields set for query validation.
- `MetadataEntityRepository.upsertMany` signature matches base class (conflictTarget now optional).
- `Column` import from drizzle-orm/pg-core changed to `PgColumn` (matches 0.45 exports).
- `prompt.js` config imports fixed after `src/` reorg.

### Removed
- Legacy `src/cli.ts` (25K single-file CLI) — replaced by `src/cli/` noun-verb architecture.
- 11 Hygen inject templates that mutated `app.module.ts` and `schema.ts`.
- Stale docs: `CODEGEN-EVOLUTION-PLAN.md`, `SNAKE_CAMEL_SYNC.md`, `context-engine.md`, `v2-initiative-overview.md`, `contact-module-sketch.md`.
- Empty `tools/` directory.

## [0.2.0] - 2026-04-12

### Added
- Infrastructure subsystems: events, jobs, cache, storage (ADR-008). Protocol → Backend → Factory pattern.
- CRM family renamed to Synced (domain-agnostic).
- Getting Started guide.
- Declarative query codegen from `queries:` YAML block.
- Clean-Lite-PS template pipeline.
- Entity family base classes (synced, activity, metadata, knowledge).
- BaseRepository and BaseService with behavior injection.
- Project scanner for convention detection.

## [0.1.0] - 2026-04-12

Initial release. YAML schema, parser, analyzer, Hygen template pipeline, baseline test infrastructure.
