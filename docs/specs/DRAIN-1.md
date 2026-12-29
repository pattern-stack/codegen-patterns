# DRAIN-1: the event queue goes on while there is work

**Status:** built.

## The problem (run)

- **It waits with work in hand.** The bus takes 50 events, then waits a second, even when more are waiting. 4,000 audit events, then one domain event: the domain event was handled after **135 s**, last of all.
  `listen_notify` only adds one batch for each wake.
- **50 events that always fail stop the queue for good.** An event whose transaction throws stays `pending` and is the oldest again a second later. With 50 of them at the head, none of 500 good events
  was handled in 20 s, and none ever would be. With 49, one good event gets through for each batch. (A way to get there, read: a multi-tenant bridge refuses an event that names no tenant.)
- **`stop()` doesn't wait.** It returned at once, and the drain handled 30 more events after it, while the app closes what they use.

## The decision

One loop, `drain()`, which the timer and a wake both call. It reads a batch, delivers it, and goes on until a batch is short. Then it waits for the next tick (1 s) or a wake.

1. **Domain events first.** A batch is up to 50 `tier: domain` events, oldest first, filled up with audit events, oldest first: two reads. With a `pools` filter there is no audit read (an audit event has no
   pool, so such a process never takes one, as today).
2. **A failed event steps aside.** When an event's transaction throws, the reason goes into its row's `error` (`failureReason`, `storableText`) and the row stays `pending`. The two reads take only rows with
   `error is null`. A third read, at most once a second, takes 5 of the rows that have one, in random order, so that no few of them hold up the rest. If one of the five works, the next batch reads five more at once.
   The stamp clears `error`, as it does today.
3. **It never spins.** Every event it reads is stamped, belongs to another process, or has its `error` written. If that write fails too, the database refuses everything: log it, end the drain, wait for the tick.
4. **Two processes share the queue.** When the stamp of a new event changes no row (another process stamped it, or holds it), another process is on this batch: leave the batch and read again 50 further on (`offset`, plus 50 for each such loss, back to 0
   after a batch without one). A lost retry changes nothing.
5. **`stop()` ends it between two events** and waits for the one in hand, its subscribers included. A subscriber that never returns holds `stop()`, as a job's chunk does; one that awaits `stop()` waits for itself.
6. **One loop for a process.** A wake during a drain sets a flag, and the loop looks once more before it ends.

**The claim's transaction goes; `FOR UPDATE SKIP LOCKED` stays.** The claim's locks ended before the stamp, so the stamp decides which process has an event. But `SKIP LOCKED` also passed over a row that another
process's stamp transaction held, and without it one such row (a frozen process, a cut connection) stops every process's queue, and `stop()` with it. So the three reads say `for update skip locked`, in no
transaction, and the stamp and the write of a failed transaction's reason take their id from a `select … where status = 'pending' for update skip locked`. Neither waits; a held row counts as taken.

Unchanged: one transaction for each event, subscribers after the commit and one at a time, a failed subscriber isn't run again, a future slot waits, 50 rows in memory. No new column, no new index, no setting.

## Where

`runtime/subsystems/events/event-bus.drizzle-backend.ts`: `schedulePoll`, `onWake`, `drain`, `processBatch`, `readPending`, `freeRow`, `deliver`, `setAside`, `stop`.

- `drainOnce()` runs on a bus nobody started, so the check between two events reads a `stopped` flag of its own, not `polling`. `drainOnce()` is one batch and always looks at the failed ones too, or
  tests that call it twice see no retry. The error text is written after the event's transaction has rolled back, on `this.db`, through the same skip-locked select; a retry that fails again doesn't write it again.
- `processBatch` takes the offset its reads start at and returns the next batch's, or nothing when the drain ends. A short batch ends the drain even at an offset; the next drain starts at 0.
- `drainOnce()` is a test hook: `stop()` doesn't wait for one that is running, though it too handles nothing after the event in hand.
- A throw from `access.runAs`, before the event's transaction, sets the event aside as a failed transaction does.

## Tests

On real Postgres, in `test/scaffold/tests/event-bus-drain.test.ts`. The fake-client tests of the reads, the page on a loss and the writes are in `src/__tests__/runtime/subsystems/event-bus.spec.ts`.

1. 500 due events are done with no second of waiting between batches, with and without `listen_notify`. Count the ticks, not the time.
2. 200 audit events, then one domain event: one `drainOnce()` handles the domain event.
3. 50 domain events whose bridge hook always throws, 100 good ones behind: the good ones are all done in one drain, and the 50 are `pending` with an `error`. When the hook stops throwing, all 50 are done and `error` is null.
4. Two buses, 300 events: each event is handled exactly once.
5. Every write is refused: one failed event for each tick, and one log line that says so.
6. `stop()` during a batch: it returns after the event in hand, the rest are `pending`, nothing is handled after it.
7. With `pools` set, audit events stay `pending`. A future slot isn't handled before its time.
8. A row held in another open transaction, before the read and after it: the good ones behind it are done, and `stop()` returns.
9. An `access.runAs` that throws for one tenant: its event is `pending` with the reason, and the good ones are done.

## Build order

1. The loop, the order of the reads, the page on a loss, `stop()`. Tests 1, 2, 4, 6, 7.
2. A failed event steps aside. Tests 3, 5. Not without this one: with commit 1 alone, 49 failing events run again for each good one, now without a pause.
3. The guides, the changelog line, and this spec.

## The guides

- `consumer-skills/events/typed-bus-and-outbox.md`: the drain loop's step 1 and "Default poll interval is 1s"; "Find them with `WHERE error IS NOT NULL`" gets `AND status = 'processed'`, and a sentence that a `pending` row
  with an `error` is one whose transaction failed and is tried again; "tops out around ~1000 events/s" becomes: "One event is one transaction, so the database's commits set the rate."
- `.claude/skills/events/outbox-and-transactions.md`: the polling loop, its code block, the dispatch steps, "Test hook", "Throughput ceiling" (same sentence), and "Events for the same aggregate arrive in insertion order": within a tier,
  under one process; a domain event can overtake an audit event of the same row.
- `.claude/skills/events/protocol-and-backends.md`: "Each cycle: SELECT … FOR UPDATE SKIP LOCKED" and "~1000 events/s ceiling".
- `.claude/skills/bridge/SKILL.md:54` says a throw in `map` rolls the event back. The drainer's own comment says that trigger fails alone; correct the line.

## Measured

Postgres 17 in Docker, with `fsync` off and no bridge, on a busy laptop, one run each, so read the times as sizes. One import of 2,000 rows as the events behind each other (per row an audit event and then the
event that starts work), all pending when the bus starts. The time until the last event that starts work is delivered:

| | Before | After |
|---|---|---|
| The last event that starts work | 84.4 s | 3.2 s |
| All 4,000 events | 84.4 s | 5.1 s |

Measured with a prototype of the decision, before it was built:

| Case | Before | After |
|---|---|---|
| 50 failing at the head, 500 good behind | 0 good in 20 s | all good in 1.8 s |
| 49 failing at the head, 500 good behind | 11 good in 20 s | all good in 1.9 s |
| 2,000 failing at the head, 500 good behind | not run | all good in 8.5 s |
| `stop()` in the middle: handled after it returned | 30 | 0 |
| Two processes, 1,500 events: stamps lost to the other | not run; without rule 4, 1,500 | 17 to 19, split evenly |

Reads with 100,000 audit events pending (`EXPLAIN ANALYZE`): domain 0.05 ms, audit 0.05 ms, on the index (tier, status, occurred_at). Before Postgres has fresh statistics the domain
read can walk the audit rows instead: about 25 ms at the worst. The read for failed events is 17 to 30 ms, once a second, and next to nothing with a short queue. 10,000 failed events at
the head add 7 ms to a read; an old transaction left open elsewhere, 12 ms after 50,000 events. That last one is why it reads 50 at a time and not one.

**Only read:** nothing in the runtime depends on the order between tiers (the bridge skips audit events, and only an app subscribes). A slow subscriber still holds up its process's whole queue, as today.

## The same wait elsewhere

- **Redis bus:** no. It is sent each event and has no loop.
- **Jobs, yes (only read), not in this spec.** A run started by an event is found by the open-run sweep: 100 runs, every fourth poll of 250 ms (`in-process-executor.ts:89` and `sweepOpen`, `in-process-defaults.ts:8`). A full page isn't
  followed by the next, so when 4,000 events each start a job, the last run can wait up to about 40 s; finished work wakes the loop earlier. The page also limits how many runs start at once, so it needs its own measure.
