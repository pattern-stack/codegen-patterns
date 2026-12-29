# Orchestrator flow

`ExecuteIntegrationUseCase<T>` is the one generic integration loop in the codebase.
This file walks through its lifecycle, failure semantics, and the
decisions that are non-obvious until you've debugged a run.

## Happy-path lifecycle

```
execute(input)
  ├─ assertTenantId(input.tenantId, …)        ← throws BEFORE startRun when multiTenant
  ├─ tenantOfStart(input.tenantId, …)         ← with nobody signed in, throws unless the input names the tenant
  ├─ everything below is inside access.runAs(systemActor(tenant), …) (ACCESS-2b-1)
  ├─ recorder.startRun({subId, direction, action, tenantId}, readCursor)   ← claims: one run at a time (SYNC-LOCK-1)
  │    cursorBefore = cursors.get(subId, tenantId, {tx}), inside the claim
  │
  ├─ for await (change of source.listChanges(sub, cursorBefore)):
  │    recordsFound++
  │
  │    try:                                       ← run a second time when the error isn't the record's own
  │      an `unread` change fails here, with its error (the record's own)
  │      if change.operation !== 'deleted':
  │        existing = sink.findByExternalId(…)
  │        diff = differ.diff(existing, change.record, sink.compares)
  │        if diff === 'noop' and the sink has no reprojectsOnNoop:
  │          recordItem({operation:'noop', status:'success'}); done
  │      recorder.transaction(tx):
  │        sink.upsertByExternalId(…, tx)         or sink.deleteByExternalId(…, tx)
  │        emitter?.emitChange({…, tx})           for a created, updated or deleted row
  │        recorder.recordItem({…}, tx)           ← last
  │      recordsProcessed++
  │    not the record's error, twice:
  │      stop the run before this record (no audit row)
  │    the record's own:
  │      recordsFailed++
  │      recordItem({status:'failed', error})
  │      if the error is about who is asking: stop the run before this record
  │    settle the record's cursor
  │
  └─ recorder.completeRun(runId, { status, counts, cursorAfter, durationMs, error }, saveCursor)
       one transaction: cursors.put(..., tx) when a record was processed, then the close
```

## Five design decisions worth memorizing

### 1. `assertTenantId` fires BEFORE `startRun`

When `multiTenant=true` and `input.tenantId` is missing (`null` is a value: rows with no tenant), the
orchestrator throws `MissingTenantIdError` at entry. Critically, this
happens before the `integration_runs` row is opened — no dangling
`status=running` rows for rejected inputs. The Drizzle backends
independently re-validate at their write boundary (defense in depth);
all three sites use the shared `assertTenantId` helper so error
messages are identical.

### 2. The cursor follows the records settled, and is saved once

A record is settled once it was processed or failed on its own account
(`RunCursor`, `run-cursor.ts`). The cursor is persisted in `cursors.put()`
once at the end, when at least one record was processed.

A run that stops at a record saves a position before it; a source that throws, one before the last settled time.

### 3. The cursor never passes a record the run had no right to skip

| What happened | The run | The cursor |
|---|---|---|
| An error that **isn't the record's own** (`isPassing`, `runtime/passing-error.ts`), twice | stops there, `failed`, `error: "stopped before record '…': …"` | before that record |
| A record is **refused**: its error is about who is asking, not about the record (`saysNonRetryable`, `runtime/errors.ts`) | stops there, `failed`, `error: "stopped at record '…': …"` | before that record |
| **Every** record failed | `failed`, `error: 'all N records failed'` | stays where it was |
| Some failed, some were processed | `success` | moves on; `recordsPassedOver` counts the failures it is now past, and one warning is logged |

"Before that record" is the last cursor that differs from its own, since
records can share one. A record that always fails is tried again by every
run until another one is processed beside it (CURSOR-1).

### 4. A source that throws keeps the cursor before the last settled time

If `source.listChanges(...)` throws mid-iteration (auth expiry, network error, upstream rate-limit), the orchestrator
catches, marks the run `status='failed'`, saves the position before the last settled time (`RunCursor.beforeLatest`: a
record not yet read may share it), and closes the run with `completeRun`.

> **Atomic-cursor caveat (RFC-0003 R2).** Saving a record's cursor
> mid-walk is correct *only* for divisible cursors. For atomic opaque
> tokens (Gmail `historyId`, Calendar
> `syncToken`) an `IncrementalReadBase` subclass with
> `cursorDivisible = false` **withholds** the per-ref cursor until a safe
> boundary (end-of-walk), so the orchestrator never persists an
> unresumable mid-walk token. The gating lives in the base, not here —
> the orchestrator lifecycle is unchanged.

Consequence: partial runs don't lose progress. The records of the last time are read again, as `noop`.

Source throws BEFORE any yield (e.g. connect timeout) → cursor is not
advanced; `cursors.put()` is skipped;
`completeRun` runs with `cursorAfter: cursorBefore`.

### 5. A run holds a lease, and only an open run writes (SYNC-LOCK-1)

`startRun` locks the subscription's row, closes its `running` rows whose lease has ended, refuses when one is left
(`IntegrationAlreadyRunningError`; `IntegrationSubscriptionLockedError` when the lock isn't had in 2 seconds), reads the cursor and opens the row. `RunLease` renews `lease_until`. The log row is
inserted only while the run is open, and `completeRun` closes only an open run, so a run that was closed throws
`IntegrationRunLostError` and moves nothing. Nothing is in a `finally`: a run whose process died stays `running` until
the next start of the subscription closes it. `RunsInHand` ends runs when the app stops: each is closed and then thrown as `AppIsStoppingError`, whose `processStopping` makes the jobs engine leave the job for another process. The claim, a record and the end are `read committed`. See `docs/specs/SYNC-LOCK-1.md`.

## One record, one transaction (SYNC-TX-1)

The row, the change event and the audit row commit together. The existing row is read and compared before the
transaction opens, and an unchanged record opens none. The audit row is last: Postgres refuses every statement after a
failed one, so an error somebody caught before it can't be lost in silence.

- `isPassing` says whose an error is. Not the record's: any publish failure, a SQLSTATE outside classes 21, 22, 23, 44,
  54 and P0 (an unknown one too), a connection error. It gets one second try, from the read.
- A sink whose write declares no `tx` (read from the method's `length`) is called before the transaction opens, and
  is warned of once, when the runner is made. Its row can then be kept without the event.
- A delete read again is a `noop`: `deleteByExternalId` finds no row, or one already marked.
- Such a sink's write is kept for the second try, which runs the transaction alone, unless the commit's outcome is unknown.
- A class 22 error is the record's even from the publish; a record with no usable external id is passed over, and its log row names the one before it.
- The `redis` bus sends before the commit (twice, or an event with no row); the memory recorder and bus roll nothing back.

## A record's own failure does not fail the run

One bad record increments `recordsFailed`, is rolled back and logged; the loop continues. A run with 9
successes + 1 failure is `status='success'` with
`recordsProcessed: 9, recordsFailed: 1`.

`recordsPassedOver: 1` says the saved cursor is past it. The run gets
`status='failed'` when **every** record fails, when one is refused, or when it stops before a record.

## Loopback filter

The orchestrator has no echo check. A consumer with outbound writes composes `createLoopbackMiddleware(store)` into the
source's middleware chain, which drops an echo before it reaches the loop.

## Deletion branch

`change.operation === 'deleted'` short-circuits the diff path. The
orchestrator calls `sink.deleteByExternalId(userId, externalId)`; what happens to the row is the entity's
`integration.sink.delete` (`soft`, `hard`, `tombstone`, `noop`; `SINK_DELETES` in the integrated repository).
If the sink returns null (no row changed), the item is recorded as
`operation='noop', status='success'` — deletion of a never-integrated
record is not an error. If the sink returns `{ id }`, the item is
recorded as `operation='deleted'` with the local id.

`changed_fields` is always `{}` for deletions. The deletion itself is
the change; per-field before/after would be redundant.

A row the source deleted comes back in the upsert (`deleted_at` and `deleted_at_source` emptied in the statement); the
runner adds `deletedAt: { from, to: null }` to the diff and sends `_edited`. A row a person deleted stays deleted and
sends no event (`DELETED_BY` in `integration-runner.ts`; SYNC-DELETE-1).

## Noop emission

`differ.diff(existing, incoming, ...) === 'noop'` short-circuits
before the sink write (unless the sink has `reprojectsOnNoop`). The item is recorded with
`operation='noop', status='success'` and no sink call. This is the
common case on cursor-over-poll runs where no compared column holds
what the provider updated (e.g. SFDC bumps `SystemModstamp`
but no canonical column changed).

## `cursors.put` failure handling

If the cursor persist throws (DB down, tenancy check failed), the
orchestrator logs the error; if the run was otherwise successful, it
promotes the run to `status='failed'` with
`error: 'cursor put failed: ...'` and completes normally.

Rationale: a successful run-log but no cursor advance is a bigger
operational footgun than a failed-run marker — the next run would
re-process every record. Failing loudly surfaces the cursor problem.

## What the orchestrator does NOT do

- **Does not invent events.** It publishes only through a bound `INTEGRATION_CHANGE_EMITTER` (`emit_changes: true`),
  on the record's `tx`. For any other event, publish from your sink on the `tx` it is given.
- **Does not schedule itself.** Scheduling (a cron, a job, a webhook
  handler) is the caller's concern. Consumers typically wire
  `ExecuteIntegrationUseCase` to a scheduled job in the `events_inbound` pool.
- **Does not retry a run.** A record gets one second try; a run that ends `failed` is returned, not thrown, so a job
  has to throw on it. Retry policies (dead-
  letter queues, manual re-integration, backoff) are caller-owned.
- **Does not resolve subscriptions.** `input.subscription` is passed in
  by the caller. Subscription lookup / filtering / enabled-check is
  the caller's concern (typically via a `IntegrationSubscriptionService` the
  consumer owns).
