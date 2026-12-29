<!-- managed by @pattern-stack/codegen — re-run `codegen skills install` to refresh. Edit the package source, not this vendored copy. -->

# Audit model, orchestrator flow, and diffing

The integration subsystem records every run into three tables and runs every
integration through one orchestrator loop. This file covers the table shapes,
the structured `changed_fields` contract, the queries you'll write against the
audit log, the orchestrator's run lifecycle and failure semantics, and how the
default field differ works.

## The three audit tables

All three are **subsystem-owned**. Query them freely for dashboards and admin
UIs, but never write to them directly (you'd bypass the recorder's validation),
and never author entity YAMLs for them (that produces redundant
repositories/services that shadow the subsystem).

### `integration_subscriptions`

Cursor owner per `(connection_id, adapter, domain, external_ref)` tuple. The
cursor store reads/writes it.

| Column | Type | Notes |
|---|---|---|
| `id` | uuid PK | `defaultRandom()` |
| `connection_id` | text | Opaque id of the connected account/instance (SFDC org id, GH installation id, …) |
| `adapter` | text | Short adapter label: `'salesforce'`, `'hubspot'` |
| `domain` | text | Canonical entity: `'opportunity'`, `'contact'` |
| `external_ref` | text NULL | Upstream scope (filter id, webhook subscription id); NULL = full domain |
| `enabled` | bool, default true | Scheduling filter |
| `config` | jsonb, default `{}` | Per-subscription config (`batchSize`, `highWatermark`, …) |
| `cursor` | jsonb NULL | Opaque; written by the cursor store; NULL until first successful run |
| `last_integration_at` | ts NULL | Stamped alongside `cursor` |
| `tenant_id` | text NULL | Always there; `NULL` is a row with no tenant |
| `created_at` / `updated_at` | ts | |

Indexes: a unique `(connection_id, adapter, domain, external_ref)` tuple
(Postgres treats NULL `external_ref` as distinct — that's a consumer modeling
concern), and an `(enabled, last_integration_at)` scheduling index.

### `integration_runs`

One row per `ExecuteIntegrationUseCase.execute()` invocation.

| Column | Type | Notes |
|---|---|---|
| `id` | uuid PK | |
| `subscription_id` | uuid FK → `integration_subscriptions.id` (cascade) | |
| `direction` | enum `inbound \| outbound` | Almost always `inbound`; `outbound` reserved for writeback |
| `action` | enum `poll \| cdc \| webhook \| manual \| writeback` | Provenance for self-identification |
| `status` | enum `running \| success \| no_changes \| failed` | `running`: a run holds it, or one died and no start has closed it yet |
| `lease_until` | ts NULL | While `running`: until when the run holds the subscription (see "One run at a time") |
| `records_found` / `records_processed` | int, default 0 | |
| `cursor_before` / `cursor_after` | jsonb NULL | Opaque cursor snapshots |
| `duration_ms` | int NULL | Stamped at completion |
| `error` | text NULL | Run-level error only |
| `position_lost` | text NULL | Why the source lost its position and read everything again, the first reason it gave. A run can have one and still succeed |
| `started_at` | ts, default now | |
| `completed_at` | ts NULL | NULL while `status='running'` |
| `tenant_id` | text NULL | Always there; `NULL` is a row with no tenant |

Indexes: `(subscription_id, started_at)` for timelines, `(status, started_at)`
for the stale-run sweeper.

### `integration_run_items`

One row per upstream change processed within a run.

| Column | Type | Notes |
|---|---|---|
| `id` | uuid PK | |
| `integration_run_id` | uuid FK → `integration_runs.id` (cascade) | |
| `entity_type` | text | Canonical domain (`'opportunity'`) |
| `external_id` | text | Upstream id |
| `local_id` | text NULL | Set on `created \| updated \| deleted`; null on `noop` |
| `operation` | enum `created \| updated \| deleted \| noop` | |
| `status` | enum `success \| failed \| skipped` | `skipped` = loopback echo |
| `changed_fields` | jsonb NOT NULL, default `{}` | Structured `{ from, to }` shape; validated at write |
| `title` | text NULL | Optional human label |
| `error` | text NULL | Item-level error on `status='failed'` |
| `created_at` | ts, default now | |
| `tenant_id` | text NULL | Always there; `NULL` is a row with no tenant |

Indexes: `(integration_run_id, created_at)` for within-run timelines,
`(entity_type, external_id)` for per-record history.

## The `changed_fields` contract

`changed_fields` is structured `{ fieldName: { from, to } }` jsonb — not
freeform:

```jsonc
{
  "stage_name": { "from": "Prospecting", "to": "Closed Won" },
  "amount":     { "from": 92364,          "to": 120000 }
}
```

It is validated against the field-diff schema at the recorder boundary in
**both** the Drizzle and Memory backends, before the INSERT. A malformed shape
throws a validation error (not a DB constraint error) so you catch it at the
recorder, not in the database.

**Why structured beats freeform:** drift queries become one-shot SQL filters
instead of JSON scrapes. "When did this opportunity first become Closed Won?" is
an index-friendly filter any developer writes in two minutes (see queries
below), not a custom JSONB-extraction function per question.

**Canonical shape per operation:**

| Operation | `changed_fields` |
|---|---|
| `created` | `{ [field]: { from: null, to: <value> } }` for every compared value that isn't null (`{}` when all are) |
| `updated` | `{ [field]: { from: <old>, to: <new> } }` for mutated fields only. A row that comes back after the source deleted it has `deletedAt: { from: <when>, to: null }` |
| `deleted` | `{}` — the deletion itself is the change |
| `noop` | `{}` — no change detected |

Which columns are in a diff is what the sink's `compares` says (see Diffing). The external id is not: the log row has
it in a column of its own. A column the sync should leave alone, and out of the diff, goes in
`integration.sink.exclude_fields` on the entity.

## Common queries

**"What changed in the last 24 hours across all integration?"**

```sql
SELECT sr.action, sri.entity_type, sri.external_id, sri.operation, sri.changed_fields
FROM integration_run_items sri
JOIN integration_runs sr ON sri.integration_run_id = sr.id
WHERE sri.created_at > now() - interval '1 day'
  AND sri.status = 'success'
  AND sri.operation != 'noop'
ORDER BY sri.created_at DESC;
```

**"Which subscriptions are stale?"** (uses the `(enabled, last_integration_at)` index)

```sql
SELECT id, adapter, domain, external_ref, last_integration_at
FROM integration_subscriptions
WHERE enabled = true
  AND (last_integration_at IS NULL OR last_integration_at < now() - interval '1 hour')
ORDER BY last_integration_at ASC NULLS FIRST;
```

**"Which runs has nobody got?"** A `running` row whose lease has ended: the process died, or the source went silent.
The next start of the subscription closes it. One that stays belongs to a subscription nobody starts.

```sql
SELECT id, subscription_id, started_at, action
FROM integration_runs
WHERE status = 'running'
  AND (lease_until IS NULL OR lease_until < clock_timestamp());
```

**"Which runs get nowhere?"** Running for more than an hour: somebody holds it, and every other start is refused.

```sql
SELECT id, subscription_id, started_at, action, lease_until
FROM integration_runs
WHERE status = 'running'
  AND started_at < now() - interval '1 hour';
```

**"Which subscriptions lost their position this week?"** Each such run read everything again. A record deleted at
the source while the position was lost may be in no answer, and its row stays.

```sql
SELECT subscription_id, started_at, status, position_lost
FROM integration_runs
WHERE position_lost IS NOT NULL
  AND started_at > now() - interval '7 days'
ORDER BY started_at DESC;
```

**"When did opportunity X first become Closed Won?"**

```sql
SELECT sri.created_at
FROM integration_run_items sri
WHERE sri.entity_type = 'opportunity'
  AND sri.external_id = '006Ab00000ABC'
  AND sri.changed_fields -> 'stage_name' ->> 'to' = 'Closed Won'
ORDER BY sri.created_at ASC
LIMIT 1;
```

**"Drift detection: opportunities whose `amount` changed in the last week"**
(the `?` operator hits the jsonb column directly — no JOIN, no JSONB function
gymnastics)

```sql
SELECT sri.external_id,
       sri.changed_fields -> 'amount' ->> 'from' AS old_amount,
       sri.changed_fields -> 'amount' ->> 'to'   AS new_amount,
       sri.created_at
FROM integration_run_items sri
WHERE sri.entity_type = 'opportunity'
  AND sri.created_at > now() - interval '7 days'
  AND sri.changed_fields ? 'amount'
ORDER BY sri.created_at DESC;
```

When `multi_tenant: true`, add `AND tenant_id = $1` to any of these.

## One run at a time

A subscription has one run at a time, in any number of processes. A run holds a lease on its own row (`lease_until`, 30
seconds by Postgres's clock) and renews it every 10.

- **A second start is refused at once:** `IntegrationAlreadyRunningError`, a 409 with the code
  `integration_already_running`, naming the run. It writes nothing, and it doesn't wait for the other run. A schedule or
  a job that polls takes it as "nothing to do" once. When it comes each time, look at "Which runs get nowhere?" above.
  Two webhook deliveries at the same moment are enough for it (`change-sources-and-sinks.md`, "Triggering a run").
- **A start that can't get its lock within 2 seconds** throws `IntegrationSubscriptionLockedError` (409,
  `integration_subscription_locked`) and logs a warning. There may be no run at all: a transaction left open on the
  subscription's row, a migration that locks the run log, or a dead run's record still in its transaction. It is not
  "nothing to do": let it fail.
- **A process that is killed** frees the subscription within 30 seconds. The next start closes the old row, `failed`,
  "its lease ended". Nothing else closes it. A process that is paused, or whose host is lost, in the middle of a record
  holds it until Postgres ends that transaction.
- **A source that gives nothing for 15 minutes** loses its place: the run stops renewing, and the next start takes over.
  For a source that may be silent longer, set `integration.silent_source_minutes` in `codegen.config.yaml` (a whole
  number, 1 or more).
- **A run that was closed by another start writes nothing more.** Its `execute` throws `IntegrationRunLostError` (409,
  `integration_run_lost`) and doesn't move the cursor.
- **Stopping the app** ends each run after the record in hand. Its row is closed `failed`, "stopped: the app is
  stopping", with its cursor, and the next run can start at once. Then `execute` throws `AppIsStoppingError` (409,
  `app_is_stopping`, with `runId`), as it does for a start from then on. A job's step that lets it through doesn't fail:
  the jobs engine leaves the job for another process, and no attempt is spent. A run waiting for its source ends when
  the source answers. A process that leaves first is like a killed one.
- **A subscription that isn't there, or isn't the tenant's,** is refused with `SubscriptionNotFoundError` (404,
  `integration_subscription_not_found`). No run row is opened. (The memory cursor store can't tell, and lets it run.)
- The memory recorder refuses a second run in the same process and has no lease: a test that opens a run has to end it.

## A record is all there or not at all

A record's row, its change event and its `integration_run_items` row are written in one transaction: all three are
there, or none. The order is the sink's write, the event, the log row.

- A record that didn't change opens no transaction. It writes one `noop` log row. (A sink with `reprojectsOnNoop`, and a
  delete, go in a transaction.)
- A delete that is read again does nothing: the row is gone, or already marked, and no event is sent.
- A row that a person deleted and the source still has is written to (its columns stay up to date), sends no event, and
  stays deleted (`change-sources-and-sinks.md`, "A record deleted at its source").
- The log keeps Postgres's words and code, without the value it refused:
  `invalid input syntax for type numeric: "…" (22P02)`. A message your own code or trigger writes is stored as it
  came, and so is a provider's own error text (a source that throws `GET …?email=… 429`): keep values out of both.
- Half a character in a changed field (a title a provider cut inside an emoji) becomes U+FFFD in the event and the log
  row, and a NUL is left out.

**Three places where it isn't all or nothing**

- A sink you wrote whose method takes no `tx` (see `change-sources-and-sinks.md`): its row can stay without its event,
  when the event or the log row fails twice. The run's error then says so. The same row stays, with no log row and no
  event, when the run loses its lease during that one call, and it may be older than what the run that took over wrote.
- The `redis` event bus: the event is sent before the commit and can't be taken back. It can go out twice (a record
  tried again), or go out for a row that was rolled back. A subscriber can hear of a row before it is committed, and
  not find it yet. With the `drizzle` bus the event is in the outbox if and only if the row is there.
- The memory backends (tests) roll nothing back. A subscriber on the memory bus runs inside the publish: one that throws
  stops the run, and one that writes the same row in a real database waits for ever.

**Whose error is it**

An error the record's own values cause (a value, a constraint, a row too large, a trigger's `RAISE`), and one your sink
throws itself, is the record's: the record is rolled back, logged `failed`, and the run goes on. An error that isn't the
record's own is tried once more, from the read: a cut connection, a deadlock, a serialization failure, a timeout, a
column that isn't migrated yet, any database error not listed above, and any failure of the publish. One exception: a
value Postgres can't read (class 22) is the record's wherever it was refused, the publish included. If it fails again
the run **stops before that record**. The run is `failed`, the record gets no log row, and `integration_runs.error` (and
the result's `error`) says which record and why: `stopped before record 'L2': deadlock detected (40P01)`. The next run
goes on there. An error about who is asking stops the run at once. A record with no usable external id (none, empty,
or with a NUL) is never written: the run goes on, and its `failed` log row, as `(no id)`, names the record before it.

**A run that stops at the same record each time.** `integration_runs.error` names the record and the error. Mend the
cause and run again: nothing was lost. If it can't be mended, leave the record out once:
`execute({ …, action: 'manual', sourceOverride })` with a source that yields everything the usual one does but that
record. The cursor then moves past it, once something newer has arrived. The record stays unsynced until it changes at
the source. Don't write the cursor by hand: records that share its time would be skipped.

**What a source gives twice.** A run that stops, or a source that breaks, reads the last records again. A source that
gives each record once, in its latest state, gets every row once and every event once. One that gives several changes of
a record in one run has them played again, older ones over newer: events can then double, and without `soft_delete` a
delete followed by a create makes a new row, with a new id. A source that always breaks while still inside its first time never moves
on: a source whose cursor is exact, such as a page token, has to give each record a time of its own.

## Orchestrator run lifecycle

```
execute(input)
  ├─ assertTenantId(input.tenantId)             ← throws BEFORE startRun when multiTenant
  ├─ everything below runs as `system`, in the run's tenant
  ├─ recorder.startRun({ subId, direction, action, tenantId }, readCursor)   ← one transaction
  │    lock the subscription's row (none for this tenant: refused, 404)
  │    close its running rows whose lease has ended; one still running: refused, 409
  │    cursorBefore = cursors.get(subId, tenantId, { tx })
  │    open the run row, with a lease the runner renews until the run ends
  │
  ├─ for await (change of source.listChanges(sub, cursorBefore)):
  │    recordsFound++
  │    try:                                       ← run a second time when the error isn't the record's own
  │      a record the source could not say anything about (`unread`) fails here, with its error
  │      if change.operation !== 'deleted':
  │        existing = sink.findByExternalId(…)
  │        diff = differ.diff(existing, change.record, sink.compares)
  │        if diff === 'noop' and the sink has no reprojectsOnNoop: recordItem({ operation:'noop' }); done
  │      one transaction (recorder.transaction):
  │        sink.upsertByExternalId(…, tx)         or sink.deleteByExternalId(…, tx)
  │        emitter?.emitChange({ …, tx })         for a created, updated or deleted row
  │        recorder.recordItem({ … }, tx)
  │      recordsProcessed++
  │    not the record's error, twice: stop the run before this record
  │    the record's own: recordsFailed++; recordItem({ status:'failed', error })
  │           a refusal (an error about who is asking) stops the run before this record
  │    settle the record's cursor
  │
  └─ recorder.completeRun(runId, { status, counts, cursorAfter, durationMs, error }, saveCursor)
       one transaction: cursors.put(subId, <position>, tenantId, tx) when a record was processed, then the close
```

### Failure semantics worth memorizing

1. **`assertTenantId` fires before `startRun`.** Rejected multi-tenant inputs
   never open a `integration_runs` row — no dangling `status=running`. Backends
   re-validate at their write boundary (defense in depth).

2. **The cursor follows the records settled**, processed or failed, and is saved
   once at the end. A run that stops saves a position before the record it stopped
   at.

3. **The cursor never passes a record the run had no right to skip.**
   - *Every* record failed (an outage, a bad deploy): the run is
     `status='failed'` with `error: 'all N records failed'`, and the cursor stays
     where it was, so the next run reads the same records.
   - A record is *refused*: its error is about who is asking, not about the
     record (`ForbiddenError`, `UnauthorizedError`, a missing tenant). The run
     stops there, `failed`, with the cursor before that record. Records that share
     its cursor are read again with it.
   - *Some* failed and others were processed: `status='success'`, and the cursor
     moves past the failures. `result.recordsPassedOver` counts them, and each
     one's error is on its `integration_run_items` row. They are not read again:
     watch that number, and replay them with `action: 'manual'` and a
     `sourceOverride`. **Such a run saves its own cursor as the subscription's,**
     and the next sync starts from there. So give each change the cursor that
     your `listChanges` was handed: the saved one then stays as it was.
   - A record that always fails, alone, is tried again by every run until another
     one is processed beside it.

4. **Source throws mid-iteration** → run `status='failed'`, and the cursor saved
   is the one before the last settled time, because a record not yet read may share
   it. The next run reads those records again, as `noop`.
   **Source throws before any yield** (connect timeout) → cursor is not advanced;
   `cursors.put` is skipped; the run completes with `cursorAfter: cursorBefore`.

5. **A run that keeps its lease is closed by itself.** One whose process died, or
   whose close failed, stays `running` until the next start of the subscription
   closes it (see "One run at a time").

6. **A record's own failure does not fail the run.** A run with 9 successes + 1
   such failure is `status='success'` with `recordsProcessed: 9, recordsFailed: 1,
   recordsPassedOver: 1`. The run goes `failed` when *every* record fails, when one
   is refused (decision 3), or when it stops before a record (above).

7. **`cursors.put` failure promotes a successful run to `failed`** with
   `error: 'cursor put failed: ...'`: the save rolls the close back with it, and
   the run is then closed on its own. A successful run-log but no cursor advance
   is a worse footgun than a failed-run marker — the next run would re-process
   everything — so the orchestrator surfaces the cursor problem loudly.

### What the orchestrator does NOT do

- **Does not invent events** — it publishes only when the entity has
  `integration.sink.emit_changes: true`; otherwise publish from your sink (see the
  change-sources L1 file).
- **Does not schedule itself** — scheduling is a job, cron, or webhook handler
  you own.
- **Does not retry a run** — a record gets the one second try above. A run that
  ends `failed` is returned, not thrown: a job that runs a sync has to throw when
  `status` is `failed`, or its step counts as done.
- **Does not resolve subscriptions** — `input.subscription` is passed in by the
  caller; subscription lookup / enabled-checks are your concern. It only refuses
  one with no row for the run's tenant.

## Diffing: the default `DeepEqualDiffer`

The orchestrator calls `differ.diff(existing, incoming, sink.compares)` once per record. `existing` comes from your sink
(canonical); `incoming` is `change.record` (canonical). The default `DeepEqualDiffer` returns a
`{ fieldName: { from, to } }` map or the literal `'noop'`.

**What is compared is what is written.** No list of names decides it: the sink says of every key of the record how it is
compared (`IIntegrationSink.compares`, required).

```ts
// generated, <entity>.sink.generated.ts
export const defaultContactCompares = {
  id: 'not_compared', externalId: 'not_compared', type: 'text', amount: 'decimal', extra: 'json',
  homeId: 'uuid', userId: 'if_empty', accountId: 'not_compared', createdAt: 'not_compared', updatedAt: 'not_compared',
} satisfies Compares<ContactIntegrationProjection>;

// emitted once, <entity>.sink.ts
readonly compares = defaultContactCompares;
```

| Word | Which columns | A change is |
|---|---|---|
| `text` | `string`, `enum`, `entity_ref`, each element of a `string_array` | Another text. A number is its text (`'02139'` and `2139` differ); half a character is what the column stores; a list in another order differs |
| `value` | A whole number, a day | A number and its text as equal |
| `boolean` | A `boolean` field | Another truth value. `true`, `'true'`, `'t'`, `1`, `'1'` are one; `false`, `'false'`, `'f'`, `0`, `'0'` the other |
| `moment` | A `datetime` field | Another instant, to the millisecond, as a `Date` or ISO text with any offset. A text with none is UTC |
| `decimal` | A `decimal` field | Another amount. `1e-7` is `0.0000001`, `10.00` is `10`; large values are compared as text, never as a `number` |
| `json` | A `json` field | Other content, after both sides went through JSON. Keys in any order; `"10"` and `10` differ |
| `uuid` | A `uuid` field | Another id, in lower case |
| `parent_id` | The local key of a parent that isn't synced | As `uuid`, and `''` is `null`, which is what is written |
| `if_empty` | The owner (`userId`) of a `user_tracking` entity | A value where the row has none. A sync never moves a row to another owner |
| `not_compared` | What isn't written from the record: `id`, `externalId`, the timestamps, the tenant, a synced parent's local key, a `match:` column, `exclude_fields` | Never |

- A key the record leaves out (`undefined`) is not compared. `null` is a value.
- A record with no row here is always a change, also when every value is empty.
- **A key of the record that `compares` doesn't name is not compared,** so a change in it alone is not noticed. The run goes
  on, and one warning a run names such keys. An adapter of a surface package gives its whole record (`CanonicalEmail`), so
  you may see `threadId` there. If your sink writes the key, name how it is compared. If not, name it `not_compared` in
  `<entity>.sink.ts`, and the warning ends:
  `readonly compares = { ...defaultEmailCompares, threadId: 'not_compared' };`. **Read that line at the first run of a new
  sync:** it also names each column the record has no key for. A column `starts_at` stays empty while the package calls its
  key `startAt`: give the column the package's name, or set `startsAt` in `buildWrite`. And a synced parent's key
  (`channelExternalId` beside a `belongs_to` `channel`) stays empty until `buildWrite` hands it on
  ("FK activation" in `<entity>.sink.generated.ts`).
- A widened record names its own keys (`Compares<YourCanonical>`); TypeScript asks for a missing one. To keep the generated
  keys and add one: `readonly compares: Compares<YourCanonical> = { ...defaultContactCompares, nickname: 'text' };`.
- Custom fields (`fields`): a sink that writes them says `fields: 'not_compared'` and sets `reprojectsOnNoop`.
- A sink written by hand, such as a junction's, names every key itself.
- The runner refuses, when it is made, a sink without `compares` or with a word that isn't in this table.
- The diff output keeps the raw values; the normalization is only for comparing.

**Send each value in the form its type says:** a moment as a `Date`, a boolean as a boolean, a day as `2027-03-12`, text
as text. A record is a change at every read, with its event, when the column stores another form than was sent:

- a boolean, a `Date` or an object for a text column, and spaces Postgres cuts off at `max_length`;
- `'nan'`, `'inf'`, `'0x10'` or `'1_000'` for a decimal, a uuid without dashes or in braces, another word for a boolean
  (`'yes'`, `'on'`, `'TRUE'`), a day written another way;
- a moment with an offset for a `timezone: false` column (Postgres drops the offset), or without one where the database's
  time zone isn't UTC;
- more places than your own migration gave a decimal column (the generated one keeps every place): round in the adapter;
- an encrypted value, which has a random nonce. Put the column in `exclude_fields` and write it yourself, or keep the
  ciphertext when the plain value hasn't changed.

To compare in a way of your own, implement `IFieldDiffer<T>` (`diff(existing, incoming, compares)`) and bind it to
`INTEGRATION_FIELD_DIFFER`.
