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
| `last_sync_at` | ts NULL | Stamped alongside `cursor` |
| `tenant_id` | text NULL | Always there; `NULL` is a row with no tenant |
| `created_at` / `updated_at` | ts | |

Indexes: a unique `(connection_id, adapter, domain, external_ref)` tuple
(Postgres treats NULL `external_ref` as distinct — that's a consumer modeling
concern), and an `(enabled, last_sync_at)` scheduling index.

### `integration_runs`

One row per `ExecuteIntegrationUseCase.execute()` invocation.

| Column | Type | Notes |
|---|---|---|
| `id` | uuid PK | |
| `subscription_id` | uuid FK → `integration_subscriptions.id` (cascade) | |
| `direction` | enum `inbound \| outbound` | Almost always `inbound`; `outbound` reserved for writeback |
| `action` | enum `poll \| cdc \| webhook \| manual \| writeback` | Provenance for self-identification |
| `status` | enum `running \| success \| no_changes \| failed` | `running` is in-flight only |
| `records_found` / `records_processed` | int, default 0 | |
| `cursor_before` / `cursor_after` | jsonb NULL | Opaque cursor snapshots |
| `duration_ms` | int NULL | Stamped at completion |
| `error` | text NULL | Run-level error only |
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
| `created` | `{ [field]: { from: null, to: <value> } }` for every non-null user field |
| `updated` | `{ [field]: { from: <old>, to: <new> } }` for mutated fields only |
| `deleted` | `{}` — the deletion itself is the change |
| `noop` | `{}` — no change detected |

Created-row diffs include domain identifiers like `external_id` — they are
legitimately part of a new record's diff. If that's too wide for your audit
taste, augment the differ's ignore list in your feature module (see Diffing).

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

**"Which subscriptions are stale?"** (uses the `(enabled, last_sync_at)` index)

```sql
SELECT id, adapter, domain, external_ref, last_sync_at
FROM integration_subscriptions
WHERE enabled = true
  AND (last_sync_at IS NULL OR last_sync_at < now() - interval '1 hour')
ORDER BY last_sync_at ASC NULLS FIRST;
```

**"Any runs stuck in-flight?"** (uses the `(status, started_at)` index — should
return zero rows under normal operation; non-zero means the process died
mid-run without reaching the completion path)

```sql
SELECT sr.id, sr.subscription_id, sr.started_at, sr.action
FROM integration_runs sr
WHERE sr.status = 'running'
  AND sr.started_at < now() - interval '10 minutes';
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

## A record is all there or not at all

A record's row, its change event and its `integration_run_items` row are written in one transaction: all three are
there, or none. The order is the sink's write, the event, the log row.

- A record that didn't change opens no transaction. It writes one `noop` log row. (A sink with `reprojectsOnNoop`, and a
  delete, go in a transaction.)
- A delete that is read again does nothing: a row that is already deleted is not stamped again, and no event is sent.
- The log keeps Postgres's words and code, without the value it refused:
  `invalid input syntax for type numeric: "…" (22P02)`. A message your own code or trigger writes is stored as it
  came, and so is a provider's own error text (a source that throws `GET …?email=… 429`): keep values out of both.
- Half a character in a changed field (a title a provider cut inside an emoji) becomes U+FFFD in the event and the log
  row, and a NUL is left out.

**Three places where it isn't all or nothing**

- A sink you wrote whose method takes no `tx` (see `change-sources-and-sinks.md`): its row can stay without its event,
  when the event or the log row fails twice. The run's error then says so.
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
delete followed by a create makes a new row. A source that always breaks while still inside its first time never moves
on: a source whose cursor is exact, such as a page token, has to give each record a time of its own.

## Orchestrator run lifecycle

```
execute(input)
  ├─ assertTenantId(input.tenantId)             ← throws BEFORE startRun when multiTenant
  ├─ everything below runs as `system`, in the run's tenant
  ├─ cursorBefore = cursors.get(subId, tenantId)
  ├─ runId = recorder.startRun({ subId, direction, action, cursorBefore, tenantId })
  │
  ├─ for await (change of source.listChanges(sub, cursorBefore)):
  │    recordsFound++
  │    try:                                       ← run a second time when the error isn't the record's own
  │      if change.operation !== 'deleted':
  │        existing = sink.findByExternalId(…)
  │        diff = differ.diff(existing, change.record, change.providerChangedFields)
  │        if diff === 'noop' and the sink has no reprojectsOnNoop: recordItem({ operation:'noop' }); done
  │      one transaction (recorder.transaction):
  │        sink.upsertByExternalId(…, tx)         or sink.softDeleteByExternalId(…, tx)
  │        emitter?.emitChange({ …, tx })         for a created, updated or deleted row
  │        recorder.recordItem({ … }, tx)
  │      recordsProcessed++
  │    not the record's error, twice: stop the run before this record
  │    the record's own: recordsFailed++; recordItem({ status:'failed', error })
  │           a refusal (an error about who is asking) stops the run before this record
  │    settle the record's cursor
  │
  ├─ if any record was processed: cursors.put(subId, <position>, tenantId)
  └─ recorder.completeRun(runId, { status, counts, cursorAfter, durationMs, error })   ← finally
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
     `sourceOverride`.
   - A record that always fails, alone, is tried again by every run until another
     one is processed beside it.

4. **Source throws mid-iteration** → run `status='failed'`, and the cursor saved
   is the one before the last settled time, because a record not yet read may share
   it. The next run reads those records again, as `noop`.
   **Source throws before any yield** (connect timeout) → cursor is not advanced;
   `cursors.put` is skipped; the run completes with `cursorAfter: cursorBefore`.

5. **`completeRun` is in a `finally` block.** The run always terminates — no
   stuck `status='running'` rows. Operator cleanup queries can rely on
   `completed_at IS NULL`.

6. **A record's own failure does not fail the run.** A run with 9 successes + 1
   such failure is `status='success'` with `recordsProcessed: 9, recordsFailed: 1,
   recordsPassedOver: 1`. The run goes `failed` when *every* record fails, when one
   is refused (decision 3), or when it stops before a record (above).

7. **`cursors.put` failure promotes a successful run to `failed`** with
   `error: 'cursor put failed: ...'`. A successful run-log but no cursor advance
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
  caller; subscription lookup / enabled-checks are your concern.

## Diffing: the default `DeepEqualDiffer`

The orchestrator calls `differ.diff(existing, incoming, change.providerChangedFields)`
once per record. `existing` comes from your sink (canonical); `incoming` is
`change.record` (canonical). The default `DeepEqualDiffer` returns either a
`{ fieldName: { from, to } }` map or the literal `'noop'`.

**Default ignore list** (row metadata that sinks/services stamp):
`id`, `createdAt`, `updatedAt`, `deletedAt`, `type`, `lastModifiedAt`,
`fields`, `providerMetadata`. (`fields` is the EAV bag — diffed by the sink's
dual-write path, not the canonical layer.) Domain fields, including identifiers
like `external_id`, are NOT ignored.

**Normalizations applied during comparison** (so equal values aren't reported
as changes), but the diff output preserves the *raw* values:

- `Date → toISOString()` — adapters deliver strings, the DB driver returns
  `Date`; normalize so they match.
- Decimal-string ↔ number — Postgres `numeric` comes back as a string through
  Drizzle while adapters deliver numbers; a numeric and a finite-parseable
  string compare equal (with an empty-string guard against silent 0-equality).

**Augment the ignore list** (`ignore` values merge with the defaults):

```ts
{ provide: INTEGRATION_FIELD_DIFFER, useValue: new DeepEqualDiffer({ ignore: ['integration_version'] }) }
```

**Un-ignore a default** (`unignore` — the inverse knob). A normally-metadata
column can be *domain data* for a given entity. The canonical case: an entity
with `softDelete: false` whose `deletedAt` carries a vendor-observed retraction
tombstone *on the canonical record* (e.g. a Slack `message_deleted` maps to
`deletedAt`). Because `deletedAt` is in the default ignore list, the tombstone
overlay diffs to `'noop'`, the upsert is skipped, and `deleted_at` never lands.
`unignore` removes it from the ignore set so it registers as a field change:

```ts
{ provide: INTEGRATION_FIELD_DIFFER, useValue: new DeepEqualDiffer({ unignore: ['deletedAt'] }) }
```

`unignore` is subtracted after `ignore` is merged, so it wins on a field listed
in both. Un-ignoring a field that isn't in the (merged) set is a harmless no-op.

**Set it once for the whole app via config** instead of binding per feature
module — `integration.differ.{ignore,unignore}` in `codegen.config.yaml` threads
into the default differ that `IntegrationModule.forRoot` provides:

```yaml
integration:
  backend: drizzle
  differ:
    unignore: [deletedAt]   # this entity's deletedAt is domain data
```

Bind a per-module differ as `useValue: new DeepEqualDiffer(...)`, not `useClass`
— the constructor's optional options object confuses Nest's metadata reflection.

**`providerChangedFields` is advisory.** When a CDC provider tells you which
columns changed, set it on the `Change<T>` and the differ skips deep-equal over
untouched fields — but it still applies the ignore list. To write a fully
custom differ (type-aware enum normalization, hint-only inspection), implement
`IFieldDiffer<T>` and bind it to `INTEGRATION_FIELD_DIFFER`.
