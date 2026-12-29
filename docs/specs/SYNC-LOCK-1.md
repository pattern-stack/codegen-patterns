# SYNC-LOCK-1: one run at a time for a subscription

**Status:** built. Its hard points were run on a prototype (last section).
**Builds on:** SYNC-TX-1 (a record is one transaction, written through `recorder.transaction`), and the branch before it, where `put` throws `SubscriptionNotSavedError` when it changed no row and `tenantId: null` means the rows with no tenant.

## The problem

Nothing stops two runs of one subscription. Run on Postgres 17:

| What happens | What is left |
|---|---|
| A schedule overlaps itself | 300 lines, about 295 of them with two `created` events, so a job they start runs twice |
| A slow run with an old copy beside a faster one with the new | The old value is written over the new one, and stays |
| A run is killed, or the app is stopped in the middle | Its row says `running` for good |
| A source never answers | Its row says `running` for good. Today the next run works all the same; with a lease that is renewed for ever it wouldn't |

## The decision

1. **A run holds a lease on its own row:** `integration_runs.lease_until`, 30 seconds, renewed every 10 while it runs. The time is Postgres's: `clock_timestamp()`, not `now()`, which stands still
   while the start waits for a lock.
2. **A second run is refused at once:** `IntegrationAlreadyRunningError`, a `ConflictError` (409) with the code `integration_already_running`. It
   names the run and when it started. It writes nothing. A start that can't get its lock within 2 seconds is **another** error, `IntegrationSubscriptionLockedError` (409, `integration_subscription_locked`), with a warning in the log: there may be no run, only a transaction left open or a migration, and a poll must not take that as nothing to do. So `IntegrationAlreadyRunningError` always names a run.
3. **Whoever starts closes that subscription's older `running` rows whose lease has ended:** `failed`, "its lease ended". A lease further ahead than a lease lasts is closed the same way: nobody renewed it just now, so Postgres's clock was set back.
4. **A run that was closed can write nothing more.** Each log row is inserted only while its run is open, in the record's transaction, so a
   run that lost its lease rolls its record back and ends.
5. **`app.stop()` lets the record in hand finish, then closes the run,** saves its cursor and **throws `AppIsStoppingError`**, which leaves a job for another process.
6. **A run of a subscription that isn't in the tenant is refused at its start,** with no run row.
7. **A run whose source has given nothing for 15 minutes stops renewing.** The timer says that the process lives, not that the run gets on. The next start then takes over, and point 4 keeps the old
   run from writing. An app sets another time with `integration.silent_source_minutes` in `codegen.config.yaml` (a whole number, 1 or more).

### Why a lease and not an advisory lock

An advisory lock was the first plan, because it goes the moment its process dies. It lives on a connection, and that is where it fails:

| | Advisory lock | Lease |
|---|---|---|
| Ten subscriptions start at once on `pg`'s default pool of 10 | Each holds a connection and waits for another: **0 of 10 wrote a record**. HTTP requests on that pool wait too | No connection is held |
| A pooler in transaction mode | A session lock was **given to two clients at once, and stayed after both had gone** | Works |
| The lock's connection is cut while the run goes on | **A second run got in.** Needs point 4 all the same | A missed renewal is made up by the next |
| A database that allows one connection | The run waits for itself | Works |
| The process is killed | Free at once (after a lost host, only when TCP gives up) | Free after 30 seconds at most |
| The process is paused, or its host lost, in the middle of a record | The same as above | Its open transaction holds the run's row: free when it ends, or when TCP gives up. A second start is refused meanwhile, it doesn't wait |

So the lease costs one thing: after a kill, the next run is refused for up to 30 seconds. An ordinary stop or deploy closes the run, and
the next one starts at once. The jobs engine leases its runs in the same way. The status alone never blocks anybody: a
`running` row whose lease has ended is closed, not obeyed.

### Why refused and not waiting

| Who starts the second | What it should do |
|---|---|
| A schedule that overlaps itself | Nothing. The next run reads what this one would have. Waiting runs would pile up |
| A webhook with one record during another run | Not sync in the handler: start a job with the delivery, whose step tries again until the subscription is free. Two deliveries together are enough for the 409, and a provider that doesn't send again would lose one |
| A job's step tried again after a kill | Fail and be tried again. A killed job is taken up after its own lease (60 s), when the run's has ended |
| A person who presses "sync now" | Be told that it is running |

A webhook takes the same lease: a record written beside a run that read it earlier is the old value that stays. A caller that wants to wait writes a loop around `execute`.

### The start, in one transaction

    set local lock_timeout = '2s'                     // 55P03: throw IntegrationSubscriptionLockedError
    lock the subscription's row (for no key update); none in this tenant: throw
    close its running rows whose lease is null, has ended or is further ahead than a lease lasts
    a running row left: throw IntegrationAlreadyRunningError
    read the cursor
    insert the run: running, lease_until = clock_timestamp() + 30 s

The cursor is read here, not before: a run that read it earlier would begin where the last one began. The cursor store locks and reads the row in one method on `tx`, by its own rule for the tenant (`buildWhere`): `null`
means the rows with no tenant, and with the option off a named tenant also gets a row with none. The recorder has no rule of its own. The error at the start says "no such subscription", not "its cursor was not saved":
`SubscriptionNotFoundError`, a `NotFoundError` (404) with the code `integration_subscription_not_found`. The method is `get(id, tenantId, claim)`, where the claim carries `tx`.

**Isolation.** The claim, a record's transaction and the end are `read committed`, whatever the database's default is. Under `repeatable read` the start takes its snapshot before it waits for the lock, so it doesn't see the row of the start it waited for: two runs. A record's transaction (`for share` on the run's row) and the end's fail with 40001 when the lease was renewed after they began. The single statements (a renewal, a `noop` or `failed` log row) can meet the same 40001 in the moment a renewal commits: a failed renewal is made up by the next and a `noop` row is tried again with its record; a `failed` row stops the run, and the next one reads the record again. A sink's writes in a record's transaction are therefore `read committed` too. There is no unique index on the running rows.

### While it runs

- A timer renews the lease: `update integration_runs set lease_until = … where id = … and status = 'running'`. No row changed means that the run was closed, and it
  ends before the next record. The next renewal is set when the last one has answered, so they don't pile up on a busy pool. One that fails is logged, and the next makes up for it.
- The timer keeps the time of the source's last record, and stops after `silent_source_minutes` without one (point 7). It logs that as an error, with the subscription.
- The log row's insert is the guard, with no statement of its own:
  `insert into integration_run_items … select … from integration_runs where id = $1 and status = 'running' for share`. No row inserted: throw, and the record's transaction rolls
  back. `for share` makes a closer wait for the record in hand. The log row of a record that failed is guarded in the same way. On `redis` the event may be out already, as SYNC-TX-1 says.
- A run that lost its lease throws `IntegrationRunLostError`, a `ConflictError` (409) with the code `integration_run_lost`. It isn't a record's error and isn't tried again. `execute` throws it: the run's row was closed by whoever took over, so nothing is written to it.
- The end refuses a closed run too: `completeRun` closes a run only `where status = 'running'`.
- **A sink whose method takes no `tx`** commits its row before the log row's guard. So the runner asks first, with `renewRun`, and doesn't call the sink of a run that is closed. A run that loses its lease *during* that one call keeps that row: written, with no log row and no event, and it may be older than what the run that took over wrote. The cursor isn't moved by the old run, and the next run that reads the record again finds it unchanged, so the event stays lost. Only a sink that writes on `tx` has the whole guarantee.
- A silent source stops the renewals, not the timer: when it gives a record again and nobody has taken over, the run renews again and goes on. The silence is a length of time, measured by the process's monotonic clock; the lease is Postgres's.
- `run-lease.ts` holds the timer and the lease's times, `RUN_TIMING` (30 s, 10 s). It isn't exported from the subsystem and is no option: a test sets it in its own process. The silence is a part of the runner (`silentSourceMinutes`), so a test passes a fraction of a minute, which the config's schema doesn't allow.

### The end, in one transaction

Save the cursor, which locks the subscription's row by the store's own rule for the tenant, then close the run `where status = 'running'`. No run closed: roll back and throw
`IntegrationRunLostError`, so a lost run never moves the cursor. A run with no cursor to save locks only its own row. A save that fails rolls the close back with it, so the run is then closed on its own, `failed`, "cursor put failed". Start and end lock in the same order, the subscription first; the other way round they can deadlock.

### `app.stop()`

- The `integration` system holds the runs in hand: `RunsInHand`, a part of `IntegrationSubstrate`. `stop` asks each to end before its next record and waits.
- **Nest calls it from `onModuleDestroy`**, its first hook. The jobs engine drains in `beforeApplicationShutdown`; asked later than that, the engine would wait for a step whose run nobody has told to stop.
- **A run started over HTTP** (a webhook, "sync now") is held open by its request, and the server waits for its requests before `app.stop()`. So the runs are asked to stop where the Hono `main.ts` aborts `stopping`,
  before `server.close`; under Nest `onModuleDestroy` comes before the server closes. The ask is a listener on `options.stopping` in `createApp` (`<generated>/http.ts`), not a line of `main.ts`: `main.ts` is written once, at `project init`, and the integration subsystem is installed later.
- **From then on `execute` refuses a new run:** a `ConflictError` (409) with the code `app_is_stopping`. Without that, a step that `jobs` still takes while it stops would start a run nobody ends.
- The run ends `failed`, "stopped: the app is stopping", with the cursor that SYNC-TX-1 gives a run whose source broke.
- **A run waiting for its source** ends when the source answers. The Hono `main.ts` leaves after 10 seconds and the job worker after 30; Nest's `main.ts` has no deadline, so it waits for the source or for whoever
  kills it. The row is then closed as after a kill.
- **A stopped run is thrown, not returned.** After the run is closed, `execute` throws `AppIsStoppingError` with its id. A job's step, a request and a webhook learn it as they learn of a refused start. A returned `failed` result would be thrown again by the guide's job step and use up the job's attempts in the process that is stopping.
- **The jobs engine** (`@pattern-stack/jobs`) reads `processStopping: true` from the error, by shape, as it reads `nonRetryable`. A plain step's attempt is given back (`JobStore.returnAttempt`) and a map step's chunk yields, so nothing is failed and a step with one attempt still runs in the next process. The executor that saw it takes no more work, so it doesn't take the same run again while its app is on the way out. A job queued while the app stops is taken, refused and left in the same way.
- A run asked to stop between its claim and its first question to the source doesn't ask the source.
- **Order:** systems stop in the reverse of how they start. `integration` has to stop before `jobs`, or the jobs engine waits for a step whose run nobody told
  to stop. The generated `SYSTEMS` puts it after `jobs`, and a test holds that. The `jobDeps` module (the job factories' parts) is a module, so it stops before any system, and its `stop`
  stops the jobs engine: it asks the runs first (`runs.ask()`).
- **Under Nest** `onModuleDestroy` runs in the order the modules are imported, so `SUBSYSTEM_MODULES` lists `integration` first: the event bus's stop waits for the event in hand, and a subscriber of it may be a sync.

## Where

| File | Change |
|---|---|
| `runtime/subsystems/integration/integration-audit.schema.ts`, and its second copy `templates/subsystem/integration/integration-audit.schema.ejs.t` | `lease_until timestamptz null` on `integration_runs` |
| The same two schema files (SYNC-DELETE-1) | `position_lost text null`: one migration adds it and `lease_until` |
| `runtime/subsystems/integration/integration-run-recorder.protocol.ts`, both backends | `startRun` claims, and takes `readCursor(tx)`; `renewRun(id)`; `completeRun(id, input, saveCursor(tx))`; `recordItem` refuses a closed run |
| `runtime/subsystems/integration/integration-cursor-store.*` | `get` and `put` take `tx`; `get` can lock. `put`'s second question, asked when it changed no row, goes on `tx` too, or a pool of one hangs |
| `runtime/subsystems/integration/integration-errors.ts` | The three errors |
| `src/schema/codegen-config.schema.ts`, and where `integration.multi_tenant` is read (`IntegrationModule.forRoot`, the composition) | `silent_source_minutes`, 15 when it isn't written |
| `src/emitters/http/` (`createApp`), `emit-composition.ts` (`jobDeps`) | The runs are asked to stop where `stopping` is aborted, and before `jobDeps` stops the jobs engine |
| `runtime/subsystems/integration/run-lease.ts` | New: the timer and the lease's times |
| `runtime/subsystems/integration/runs-in-hand.ts` | New: `ask`, `stop` (asks and waits), `hold` (refuses once asked). `IntegrationRunnerParts.runs` is required |
| `runtime/subsystems/integration/integration-runner.ts` | The timer, the stop, the order start then read |
| `src/emitters/composition/emit-composition.ts`, `integration.module.ts`, `integration.tokens.ts`, `execute-integration.use-case.ts` | `RunsInHand` and the stop |

The memory recorder keeps its open runs in a map: a second start is refused in the same process, and there is no lease, so a source that never answers holds its subscription until the process ends.
The memory cursor store can't refuse a subscription that nobody seeded, so it doesn't.

## Tests

On real Postgres, through the generated runner, on SYNC-TX-1's test bed:

- Two processes start at once, ten times: one runs, one is refused, no event is doubled.
- A run that ends between another's start and its claim: the second begins at the new cursor. This is what catches a cursor read before the claim.
- A run paused in the middle of a record (its transaction left open): a second start gets the 409 within 3 seconds.
- A source that never answers, with the 15 minutes set to a second: the next start takes over, and the old run writes nothing when its source answers at last. The setting reaches the runner on both wirings.
- A process whose clock is an hour off: neither takes over early nor holds on.
- Killed between saving the cursor and closing the run: neither is there.
- A failed record of a run that lost its lease: no log row.
- Killed, then started again: refused until the lease ends, then the old row is `failed` and every row and event is there once.
- A run longer than its lease keeps it.
- A run that can't renew, a second one takes over with a newer value: the first ends with `IntegrationRunLostError`, the newer value and the second's cursor stay.
- The stop with real processes: both cases on Nest in `test/scaffold/tests/sync-stop.test.ts`; the job's step on pattern-stack in its smoke (Postgres); the held request on pattern-stack in the Hono smoke, with the memory cursor store and run log.
- `app.stop()` in the middle: the run is closed, the cursor is saved, the next run starts at once. The same with the run inside a job's step, on Nest and on pattern-stack (the job is left `running` with no attempt spent, and another process finishes it), and with one held open by a request on both, answered 409. A job queued while the app stops is left the same way. A start after the stop: the 409 `app_is_stopping`.
- The jobs engine's rule, in `packages/jobs`: the executor contract (memory and Postgres), the BullMQ executor's test and the store contract (`returnAttempt`).
- A database whose default is `repeatable read` or `serializable`; a lock left open (the other 409); a silence shorter than the run while records keep coming; a lease counted after a wait; a lease a lease's length too far ahead.
- A start and the end of a lost run at the same moment, many times: no deadlock.
- A subscription without its tenant: refused, no run row.
- Two subscriptions run beside each other; one subscription each for two tenants too.
- Ten subscriptions at once on a pool of 10, and one on a pool of one: all finish, within a time limit.

Without a database: the bodies of the two 409s on both targets, and the memory recorder's refusal.

## Build order

1. `get` and `put` take `tx`, and `get` locks.
2. The column, the claim, the closing of old rows, the refusal, the timer and the log row's guard. **One commit:** with the claim and without the timer, any run over 30 seconds would be taken over while it still writes.
3. The end in one transaction.
4. `RunsInHand` and the stop, on both wirings.
5. The guides and the changelog.

## What changes for an app's author

- An app that has the integration subsystem vendored gets `lease_until` only with `codegen subsystem install integration --force`.
- A migration: one nullable column. SYNC-DELETE-1 adds `position_lost` to the same table in the same release: one migration for both.
- `execute` can throw `integration_already_running`. A schedule or a job that polls should take it as "nothing to do"; a webhook handler should start a job rather than sync.
- `execute` can throw `integration_subscription_locked`, which is a failure, and `app_is_stopping`, which a job lets through.
- A source that may be silent for longer than 15 minutes needs `integration.silent_source_minutes`. The guide names it beside the 409.
- Stop the old workers before the new ones start: the old version renews no lease, so the new one closes its runs while they still write.

**Sentences that go with it,** all in `consumer-skills/integration/audit-and-detection.md`:
- `:144-150`, "stuck in-flight": two queries: the lease has ended (nobody runs it), and running for more than an hour (somebody does, and it gets nowhere).
- `:191-192`, the flow: the run is opened first, then the cursor is read.
- `:249`, "The run always terminates — no stuck `status='running'` rows": the next run of the subscription closes it.
- The 409 is "nothing to do" once. When it comes each time, look at the second query.
- `:33`, `:39`, `:134-141`: `last_sync_at` doesn't exist, the column is `last_integration_at`.

`change-sources-and-sinks.md`'s job and webhook examples show what to do with the refusal.

## Not in this

A sweep that closes old rows of a subscription nobody runs again. Saving the cursor during a run. Two subscriptions, or a person in the app, that write the same row at once. Which columns are
compared, parents, deletes, reading failed records again.

## What was run, and what was only read

Run on Postgres 17 with a lease of 2 seconds: the advisory lock's first three lines of the comparison table (its last two are read); ten pairs of processes (10 ran, 10
refused, no overlap); a kill (taken up after 2.4 s); the takeover (99.00 stayed); a run longer than its lease; a stop; a missing subscription; two runs through pgbouncer in transaction
mode; the guard inside the log row's insert, on its own (a close waits for the record, a closed run gets no row).

**Time:** the prototype's guard was a statement of its own and cost about 1.4 ms a record (5.1 against 3.7). Inside the insert it is no extra round trip; that was not timed.

Run by the critique on plain SQL: a paused transaction holds up a start until it ends, and with `lock_timeout` the start gets 55P03 on time; `now()` stood 2 seconds behind after a wait of 2 seconds.

Only read: Nest and the order of its hooks, the jobs engine's 60 seconds, the order in which systems stop. The prototype's end locked the run before the subscription; the order above was not run.
Not run either: the lease with ten subscriptions on a pool of 10, or on one connection.
