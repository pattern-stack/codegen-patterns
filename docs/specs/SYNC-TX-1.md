# SYNC-TX-1: a synced record is one transaction

**Status:** built. Its hard points were run on a prototype first (last section).
**Builds on:** the branch where a sync names its tenant and a cursor that can't be saved fails the run (it comes in first), CURSOR-1 (what the cursor may pass), EMIT-CHANGES-1 (the change event), LAYER-3 (a service's write and its event).
**Next:** SYNC-LOCK-1 (one run at a time for a subscription).

## The problem

The runner writes a record's row, its log row and its change event in three steps. All of this was run on Postgres 17:

| What happens | What is left |
|---|---|
| The process is killed between the row and its event | The event is never sent. The next run finds the row unchanged and logs `noop` |
| The publish fails once | The same, and the run says `success` |
| One connection is cut during a write, the database is up | The record is passed over and never read again. The run says `success` |
| The source breaks among records that share a time | The rest of them are never read |
| Any database error | The log row holds "Failed query: insert into …" and not Postgres's reason |

## The decision

1. **The row, its log row and its event are written in one transaction.** All three are there, or none.
2. **An error that isn't the record's own is tried again once. Then the run stops before that record:** the run is `failed`, the
   cursor stays before the record, and the next run reads it again. This goes in the same step: with 1 alone, a publish
   that fails would lose the row too.
3. **A record's own error is passed over**, as CURSOR-1 says. Its log row is written after the rollback, on its own. (Once SYNC-HELD-1 is in, its held row goes with it, in one statement.)
4. **The log keeps Postgres's words and code, without the value it refused:** `invalid input syntax for type numeric: "…" (22P02)`. In class 22 Postgres quotes the value,
   which can be a customer's; the record's id is on the log row. Postgres doesn't escape a quote inside the value, so the cut is one piece, from the first quote to the last.
5. **When the source throws, the cursor saved is the one before the last time settled**, because another record may share that time.
6. **A delete that is read again does nothing.** `softDeleteByExternalId` takes only a row that isn't deleted yet, so the second read is a `noop` and sends no
   event. Today it stamps the row again and sends `_deleted` again, and this step makes such second reads more frequent.

### What the transaction holds

The existing row is read and compared before the transaction opens. An unchanged record opens none: it writes one log row, as today.
A sink with `reprojectsOnNoop`, and a delete, go in a transaction.

    read the row, compare
    begin
      sink.upsertByExternalId(userId, record, provider, tx)     // or softDeleteByExternalId(userId, externalId, tx)
      emitter.emitChange({ …, tx })
      recorder.recordItem(item, tx)
    commit

- **Everything between `begin` and `commit` runs on `tx`.** A statement that takes another connection from the pool can wait for ever once
  each connection holds a transaction that waits for a second one.
- **The log row is last.** Postgres refuses every statement after a failed one, but a transaction whose *last* statement failed and was caught ends without
  an error, and without its rows. With the log row last, an error that somebody caught before it can't be lost in silence: the log row fails (25P02) and the run stops.
- **Custom fields.** The value service reads the definitions on the `tx` it was given (`list(undefined, tx)`; a generated
  repository's `list` takes it). Before, it took a second connection: a pool of one stopped the run, and a pool as small
  as the runs at once waited for ever.
- **A second try starts at the read** (but see the sink with no `tx`, below). If the commit landed and only its answer was lost, the second try finds the row unchanged. The record then
  has two log rows, `created` and `noop`, but one row and one event.

### How the transaction reaches the sink

- **`IIntegrationRunRecorder` gets `transaction(work)`**, as a repository has one: the log is in the same database as the rows. No new part and no new
  token, so `ExecuteIntegrationUseCase`, the Nest assemblies and the composed `integrations` module stay as they are, and both wirings get it.
  The memory recorder calls `work(undefined)` and rolls nothing back.
- **`IIntegrationSink`'s two writes take `tx` last.** `findByExternalId` doesn't. The generated sink hands it to `integrationUpsertOne` and
  `softDeleteByExternalId`, which take one already.
- **The generated change emitter passes `notification.tx` on already.** It doesn't change.
- **A sink an author wrote has to pass `tx` on.** TypeScript can't demand it: a method with fewer parameters still fits the port.
- **A sink whose `upsertByExternalId` takes no `tx` is called before the transaction opens,** as today; its log row and its event still go together. Called inside, it would take a
  second connection while the runner holds one: with two runs on a pool of two nothing ever finished. The runner reads the method's `length` once, when it is made: 1 to 3 means no `tx`. It
  then warns once: "`<Sink>.upsertByExternalId` takes no `tx`: its row is written before the log row and the event, and can be kept without them." `length` 0 (`...args`: a wrapper, a test
  double) counts as taking it and warns of nothing. `softDeleteByExternalId` is read the same way (`length` 1 to 2). A sink that takes `tx` and doesn't use it isn't noticed; the guide says so.
  When such a record's transaction fails, its row stays. The runner keeps what the sink wrote, and the second try runs
  the transaction alone, so the event still says what happened. Not after a commit that failed with no SQLSTATE, whose
  outcome is unknown: the record is read again, so no event is sent twice. If the second try fails too, the run's error
  says that the row is there and its event is not.
- **Don't catch a database error on `tx`,** unless the statement stands in a transaction of its own on it (`tx.transaction`). The changelog and the guide say this and the point before first.

### Whose error is it

`isPassing(error, from)` goes in a new file, `runtime/passing-error.ts`, which finds the driver's error in the `cause` chain by shape. The words come from `failureReason` in
`runtime/failure-reason.ts`, which the events use too: it puts the SQLSTATE at the end and, in class 22, cuts from the first quote to the last, whichever of the marks Postgres's languages use (`"…"`, `»…«`, `«…»`, `„…“`). The sync calls it with `named: false` (Postgres's words, without
the error's name in front) and stores it through `storableText` (a NUL in a message would make the log row fail too), at most 2,000 characters. `crashLine` calls `failureText`, the same words without the code, since it
prints the code with the table and constraint itself. `failureReason` doesn't need a second copy of the SQLSTATE rule: `sqlStateOf` is beside it.

The table is read from the top; the first row that fits counts.

| The error | Whose |
|---|---|
| It has a SQLSTATE of class 22, the publish included: a value nobody can store | The record's |
| It comes from the publish, whatever else it is (a check on `domain_events`, a trigger's `RAISE`) | Not the record's |
| It is a `GivenUpError` (RETRY-1: a write that lost a deadlock or a serialization) | Not the record's |
| It has a SQLSTATE of class 21, 22, 23, 44, 54 or P0 (a value, a constraint, a row too large, a trigger's `RAISE`) | The record's |
| It has any other SQLSTATE (08, 40, 53, 55, 57; also 42, such as a column that isn't migrated yet) | Not the record's |
| No SQLSTATE, and it comes from opening or committing the transaction | Not the record's |
| No SQLSTATE, and anywhere in the chain a system or driver error code (`ECONNREFUSED`, `ECONNRESET`, `EPIPE`, `ETIMEDOUT`, `ENOTFOUND`, `EAI_AGAIN`, `EHOSTUNREACH`, `ENETUNREACH`, postgres.js's `CONNECT…`) or node-postgres's words for a lost or late connection | Not the record's |
| No SQLSTATE, a failed query, and its cause isn't a `TypeError` or `RangeError` (the driver couldn't write the value) | Not the record's: the connection |
| Anything else: a parent that isn't there, a sink that throws | The record's |

An error about who is asking (`saysNonRetryable`) stops the run at once, as today, without a second try.

**Half a character.** A provider that cuts a text inside an emoji sends a lone surrogate. Node writes it to a text column
as U+FFFD, and Postgres refuses it in `jsonb` (22P02), which the event and the log row are. The changed fields are made
well-formed where the event is built (`storableValue`: texts and keys, a NUL left out), and class 22 ranks above the
publish as a net. Bun refuses the text column itself, so the test runs the sync under `node`.

**A record with no usable external id** (none, empty, a NUL) is its own fault: it is never written, the run goes on, and
its `failed` log row, under the id made storable or `(no id)`, names the record before it. When the log row of a failed
record can't be written at all, the run stops and says that.

**The second try and `onceMore` (RETRY-1) don't multiply.** `onceMore` is for whoever opened a transaction. Given a `tx` it runs nothing again and throws `GivenUpError` with `tries: 0`: the runner's transaction is that
caller's, and its second try is the one that runs it again, from the read. So the recorder's `transaction` opens a plain transaction and doesn't use `onceMore`. A `GivenUpError` with `tries` above 0 (`triesOf(err) > 0`:
a sink that opened its own transaction and already ran it twice) is not tried again: the run stops. The runner's second try is wider than `onceMore`: it also covers a cut connection and a timeout.

**Unknown database errors stop the run** on purpose. A run that stands still says `failed` each time and loses nothing; one that goes on loses records in silence.
The cost: a record that always hits a statement timeout holds its subscription up until somebody acts.

### What the run says

The cursor store's `put` throws `SubscriptionNotSavedError` when it changes no row (`tenantId: null` means the rows with no tenant): the run is `failed`, `cursor put failed: …`.

**What is read again.** A source that gives each record once, in its latest state, gets every row once and every event
once. One that gives several changes of a record in one run has them replayed after a stop or a broken source: events can
double, and without `soft_delete` (where a delete clears the external id) a delete followed by a create makes a new row.
A source that always breaks inside its first time never moves on.

A run stopped this way: `failed`, `stopped before record 'L2': deadlock detected (40P01)`. The record gets no log row, since nothing was
decided about it, and it isn't counted in `recordsFailed`. The runner logs the same sentence once as an error, with the subscription and the entity. If the database is gone altogether, the run can't be closed either: `execute`
throws, the row stays `running`, and SYNC-LOCK-1 closes it.

### The buses

As LAYER-3 decided for a service's write:

| Bus | The event |
|---|---|
| `drizzle` | Part of the transaction: exactly one |
| `redis` (Nest only) | Sent before the commit and can't be taken back. A record tried again is sent twice, and a rollback leaves an event with no row |
| `memory` (tests) | Subscribers run inside the transaction. One that throws makes the run stop. One that writes the same row hangs |

Before this step a lost event was the risk on `redis`; now it is a doubled one. A Redis that is down stops the run.

## Where

| File | Change |
|---|---|
| `runtime/passing-error.ts` | New: the table above |
| `runtime/failure-reason.ts` | The SQLSTATE at its end, `named: false`, `failureText` and `sqlStateOf` (`database-steps.ts` uses both) |
| `runtime/base-classes/integrated-entity-repository.ts` | `softDeleteByExternalId` takes only a row that isn't deleted |
| `runtime/subsystems/integration/integration-sink.protocol.ts` | `tx` on the two writes |
| `runtime/subsystems/integration/integration-run-recorder.protocol.ts`, both backends | `transaction(work)`, `recordItem(input, tx?)` |
| `runtime/subsystems/integration/integration-runner.ts` | One `together(work)` for the three writes, the second try, the early stop. `emitChange`'s `try/catch` goes |
| `runtime/subsystems/integration/run-cursor.ts` | `beforeLatest`, the position when no next record is known: before the last settled time. The runner takes it when the run ends in the source's (or the log's) throw |
| `src/cli/shared/sink-emission-generator.ts` | `tx` in the base class |
| `runtime/subsystems/integration/integration-change-emitter.protocol.ts` | Only its comments: `tx` is no longer "reserved" |

## Tests

The scaffold suite has no provider, no adapter and no `integration_*` tables today, and the one sync on Postgres (`test/smoke/fixtures-hono-usage/crud-check.ts`) uses a sink written by hand. So the test
bed is the first commit: a provider, an integrated entity with `emit_changes` and the audit tables in the scaffold suite (Nest), and one kill and one stopped run in the pattern-stack smoke on Postgres.

On real Postgres, through the generated runner, sink and emitter:

- The process killed before the row, after it, after the event, after the log row, after the commit; with a new record, a changed one and a delete. After the next run: every row once, every event once.
- `domain_events` refuses one insert: tried again, all there. It refuses always, with 23514 and with a trigger's P0001: the run stops and that record's row isn't there.
- The connection cut once: `success`, nothing missing. Cut twice, and a deadlock, a serialization failure, a timeout and an unknown column twice: stopped
  before the record, and the next run finishes.
- 22P02 on one record: passed over, with Postgres's words in its log row, and the refused value (`he said "secret" ok`, with its quotes) neither there nor in the process's log, not even in part.
- The commit's answer lost: one row, one event; the same for a delete.
- An emitter that swallows its database error: the run stops, and no row is lost.
- A pool of one connection: the run finishes within a time limit. This is what catches a statement that isn't on `tx`.
- A sink that takes no `tx`, two runs on a pool of two: both finish, and it warns once.
- The source throws among records that share a time: the next run reads them.
- A soft delete and a `reprojectsOnNoop` sink: rolled back when the log row fails.

Without a database: an unchanged record opens no transaction; a refusal gets no second try; the `memory` line of the bus table, and the `redis` line with a bus that can't take back; `passing-error.spec.ts` (one case for each row of the table), `execute-integration.use-case.spec.ts`, `integration-change-emit.spec.ts` (a publish that
throws now stops the run), the sink generator's test and the integration-emit snapshot.

## Build order

1. The test bed.
2. `runtime/passing-error.ts`, the SQLSTATE in `failureReason`, and the log's reason in the runner.
3. The cursor when the source throws; the delete that is read again.
4. `tx` on the sink's port, the generated sinks and `recordItem`; `transaction` on the recorder. Nothing opens one yet.
5. The runner: one transaction for a record, a second try, the early stop. The Postgres tests.
6. The guides, CURSOR-1's table, EMIT-CHANGES-1's follow-up, the changelog.

## What changes for an app's author

- A sink you wrote yourself, or a sink method you override: take `tx` as the last argument and use it for every statement.
- A test double of the recorder adds `transaction`.
- A run that used to say `success` after a lost connection now says `failed`, and the next one finishes.
- After a broken source the next run reads the last records again, as `noop`.
- A stopped run returns `failed`, it doesn't throw: a job that runs a sync has to throw when `status` is `failed`, or its step counts as done.

**Sentences that go with it**
- `docs/specs/CURSOR-1.md`: "After the last record settled" becomes "before the last settled time". "A database outage … stops it, because the failed record's own row can't be written": the
  outage itself stops it now.
- `consumer-skills/integration/audit-and-detection.md:244`: the last-good cursor, the same correction.
- `consumer-skills/integration/change-sources-and-sinks.md:112`: the example's cursor is a modified time, and rule 2 asks for one that strictly increases. Say that
  records may share one, and that they are then read again together.
- `audit-and-detection.md`, after decision 3's bullets, new: "**A run that stops at the same record each time.** `integration_runs.error` names the record and the error. Mend the cause and run again:
  nothing was lost. If it can't be mended, leave the record out once: `execute({ …, action: 'manual', sourceOverride })` with a source that yields everything the usual one does but that record.
  The cursor then moves past it, once something newer has arrived. The record stays unsynced until it changes at the source." Don't advise writing the cursor by hand: records that share its time would be skipped.
- `audit-and-detection.md:224-226`, `:253-256`, `:265` ("Does not emit events"), `:269` ("Does not retry").
- `change-sources-and-sinks.md:161-164`, `:182-198`, `:207-211`, `:408-420`: the sink takes `tx`, and doesn't open an envelope of its own. `:370`: the job example throws when `status` is `failed`.
- `docs/consumer/integration.md:211-224`, `docs/guides/integration-migration.md:144`, and in `.claude/skills/integration/`: `consumer-patterns.md:171-210`, `:308`, `protocols-and-ports.md:186-202`, `orchestrator-flow.md`.
- The comments at the top of `integration-runner.ts` and at `integration-sink.protocol.ts:13`. `core.ts` exports what is new.
- `docs/specs/EMIT-CHANGES-1.md` (`:96`, `:161`): "Driving the publish on the sink's transaction" is done; "A failed publish is logged but never aborts the run" goes.

## Not in this

One run at a time (SYNC-LOCK-1). Which columns are compared. A parent that arrives later. Deletes. Reading failed records again.

## What was run, and what was only read

Run on Postgres 17 with a generated app on pattern-stack wiring and a patched runtime:

- The five kills: 5 rows, 5 events, 5 `created` log rows after the next run, each time.
- SQLSTATE 22P02 (passed over) and 40P01, 40001, 42703, 53100, 57014, 57P01 (stopped or tried again); a value the driver can't write; the lost commit; the database refusing connections mid-run (`execute` throws, the next run
  finishes); a bus that can't take back (one event sent twice).
- CURSOR-1's table again: every row holds but the last, which changes as above.
- **Time:** three writing transactions for a new record before, one after. 200 records, the least of 12 rounds: 4.8 ms a record before, 3.7 after; unchanged 1.5 both. 2,000 new
  records took 18 s before and 15 s after at best, but the machine was busy and single rounds differed by a factor of two: read it as "not slower".

Run on plain SQL and Drizzle by the critique (no generated app): the last statement failing and being caught; a caught 23505 and then 25P02; two runs on a pool of two with a sink that
takes no `tx`; `length` with and without `tx`.

Run since, in the repo's tests: a pool of one connection (with custom fields too), a failed `begin` and `commit` (unit), a
value cut inside an emoji on Node. Only read: Nest (it has the same runner class), a real Redis, links in a sync, postgres.js
and pglite.
