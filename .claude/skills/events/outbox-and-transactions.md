# Outbox & Transactions

The events subsystem uses the **transactional outbox pattern**: domain events are inserted into the `domain_events` table as part of the same database transaction as the domain write. A background polling loop drains pending rows and dispatches them to subscribers. This document covers the publish-inside-transaction pattern, polling semantics, idempotency, and common pitfalls.

## Why an outbox

Two things have to be consistent:
1. The domain row changes (e.g. a new `contact` row).
2. Downstream systems learn about it (a subscriber projects to a read model, another service reacts, a webhook fires).

If (1) commits but (2) fails — because the bus was down, or the process crashed between the commit and the publish — the domain drifts silently from its consumers. The outbox pattern fuses (1) and (2) into the same atomic write: the "publish" is just an INSERT into `domain_events` inside the same transaction. Either both happen or neither does. The separate drain loop handles delivery.

This is strictly stronger than `await db.commit(); await bus.publish(...)`. It survives process crashes; the latter doesn't.

## The publish-inside-transaction contract

A generated write does this by itself (LAYER-3; an upsert only for a row it changed, IMPORT-1): the service runs the write and every event about it in one transaction, the caller's when it was passed one. A hand-written operation is a method on the entity's service. It **MUST** pass the handle to every write and every publish:

```ts
async merge(sourceId: string, targetId: string, tx?: DrizzleTx): Promise<Contact> {
  // One transaction for all of it: the caller's, or one of its own.
  if (!tx) return this.repository.transaction((own) => this.merge(sourceId, targetId, own));
  const target = await this.update(targetId, { mergedFrom: sourceId }, tx); // the write, and its events, on tx
  await this.events.publish('contact_merged', targetId, { sourceId, targetId }, { tx }); // ← the outbox guarantee
  return target;
}
```

Same guarantee; the facade stamps `id`, `occurredAt`, `metadata.pool`, `metadata.direction` from the generated registry.

**Dropping `tx` silently detaches the event from the transaction.** The backend uses `tx ?? this.db` — if you don't pass `tx`, the insert runs on the top-level connection, outside the domain transaction. You lose the atomicity guarantee. This is a footgun; there is no type-level enforcement yet (see open question in `events-codegen-plan.md`).

## The outbox table

`runtime/subsystems/events/domain-events.schema.ts`:

| Column              | Notes                                                  |
|---------------------|--------------------------------------------------------|
| `id` (uuid, PK)     | Event id. Used for idempotency / dedup.                |
| `type`              | Event type discriminator (`contact_created`)           |
| `aggregate_id`      | Producing aggregate's id                               |
| `aggregate_type`    | `'contact'`, `'opportunity'`, etc.                     |
| `payload` (jsonb)   | Event-specific payload                                 |
| `occurred_at`       | Wall-clock                                             |
| `seq`               | `bigint` identity: order of insertion, second sort key |
| `processed_at`      | NULL until drained                                     |
| `status`            | `pending | processed | failed`                         |
| `error`             | Why the transaction failed, or what the failed subscribers threw; else null |
| `metadata` (jsonb)  | Routing hints (still carries `pool`/`direction` for protocol stability) |
| `pool`              | Routing pool column (EVT-1). Populated at insert by `DrizzleEventBus.publish()` from `metadata.pool`. |
| `direction`         | Routing direction column (EVT-1). Populated from `metadata.direction`. |
| `tenant_id`         | Optional multi-tenancy column (EVT-1). Populated from `metadata.tenantId` when present. |

First-class columns exist so the drain loop can filter by pool without unpacking JSON on every poll. The `metadata` JSON still carries the same values for protocol stability — downstream consumers reading metadata directly keep working.

**Indexes** (declared in the Drizzle schema):
- `(status, occurred_at)` — base polling query
- `(aggregate_id, aggregate_type)` — event replay for an entity
- `(pool, status, occurred_at)` — per-pool drain

## The polling loop

`runtime/subsystems/events/event-bus.drizzle-backend.ts`. One loop, `drain()`, which the tick (1s) and a
`listen_notify` wake both call: it reads a batch, delivers it, and goes on until a batch is short. One loop for a
process: a call during a drain asks it to look once more before it ends (`docs/specs/DRAIN-1.md`).

```ts
db.select()
  .from(domainEvents)
  .where(and(eq(status, 'pending'), lte(occurredAt, now), inPools, eq(tier, 'domain'), isNull(error)))
  .orderBy(asc(occurredAt), asc(seq))
  .limit(50)
  .offset(offset);
```

The reads say `for update skip locked` in no transaction, so their locks end with the statement; the stamp decides which process has a row. Neither a read nor a write waits for a row another transaction holds.

**Per-batch dispatch flow:**
1. Read up to 50 `tier: domain` events, oldest first, filled up with `tier: audit` events. With `pools` set there is no audit read. At most once a second, read 5 rows that have an `error` too, in random order.
2. For each row, one transaction: `status='processed'`, `processed_at=now()`, `error=null` (only on a `pending` row nobody holds: its id comes from a `for update skip locked` select), then the bridge hook. A stamp that changes no row loses: another process has the event, so no bridge hook and no handler runs, and the next read starts 50 further on (back to 0 after a batch without a loss). A throw rolls both back; the reason is then written to the row's `error`, which takes it out of the reads of new events. Where the database refuses that write too, the drain ends and waits for the tick.
3. After the commit: invoke all registered handlers for `event.type`. One that throws does not stop the others.
4. If any threw, a separate statement writes their error names and messages to the row's `error` (one a line, at most 2,000 characters; a Drizzle query error is read as its cause, and copied `Failed query:` text is cut from there on; the database's own message can still quote a value). If that write fails it is logged and the drain goes on. **No retry and no other status:** whether a failed subscriber should run again is an open design question.

`stop()` ends the drain between two events and waits for the one in hand, its subscribers included. It has no time limit of its own.

**Pool filtering (EVT-4, shipped).** Each worker process can restrict itself to a subset of pools by passing `pools: [...]` to `EventsModule.forRoot({...})`. E.g. an inbound-webhook worker drains `events_inbound` only; a change-event worker drains `events_change` only. This is how lane isolation is enforced at the bus layer — the jobs-side pools are the destination for event-triggered work; the bus-side pool-filtered drain is what carries events into those jobs. `pools` defaults to `undefined` → drain all (backwards-compatible default).

**No stale-event sweeper (EVT-Q7).** Unlike jobs (`job_run.claimed_at`), events have no claim timestamp. A row is either `pending` (read again by a later drain) or `processed`, so nothing is stranded. If you find yourself tempted to add a "sweep stuck pending" recovery loop, stop.

**Test hook.** `DrizzleEventBus.drainOnce()` runs exactly one batch, the failed events tried too, and returns. Use it in integration tests instead of sleeping past the poll interval.

## Idempotency

**Event `id` is the idempotency key.** The outbox row is keyed by UUID, generated once at publish time. When you need to detect "did we already handle this?" — for downstream systems, for replay scenarios, for handler reruns — the `id` is the dedup token.

Rules:
- **Do not regenerate `id` on replay.** If you re-publish an event (e.g. a webhook backfill), compute the id deterministically from the source event (Stripe's `evt_...`, Salesforce's `ReplayId`, etc.) so the outbox insert hits `ON CONFLICT (id) DO NOTHING`.
- **Handlers should be idempotent.** A row set back to `pending` is delivered again, to every handler, the ones that succeeded included. The stamp comes before dispatch, so a process that dies after it loses the subscribers' work, with `error` null. Handlers should be safe to call twice with the same event.id. A common pattern: handlers track seen ids in a small table and short-circuit duplicates.
- **Inbound webhook events should reuse the source system's event id.** If Stripe sends `evt_123` twice, you want the second outbox insert to fail uniquely, not create a duplicate event.

## Ordering guarantees

- **A job that needs the last state reads the row:** jobs that two events start run side by side.
- **Events of one tier and one `occurred_at` that one transaction published are handled in that order** under a single process (`ORDER BY occurred_at, seq`; EVENT-ORDER-1), unless one fails and steps aside. A domain event can overtake an audit event of the same row. Two drains on one pool can split the queue between them, so two events of one aggregate can run at the same time in two processes: no order is guaranteed then. Nor across transactions side by side: the one that commits first can have the later `seq`.
- **Events across aggregates are NOT strictly ordered.** Treat cross-aggregate ordering as "roughly" wall-clock, not exact. If you need strict global ordering, you're on the wrong tool.

If your handler depends on strict cross-aggregate ordering — it probably shouldn't. Re-shape the computation to tolerate independent aggregate timelines.

## Failure modes & what to check

- **Events published outside a transaction.** Look for `publish(event)` (no `tx`) inside a `db.transaction(async (tx) => ...)` block. That's a bug — the publish is not part of the transaction.
- **Handlers doing heavy I/O synchronously.** A handler that makes an HTTP call on every event blocks the drain batch. The drain loop dispatches one event at a time. Handlers should be fast; slow work belongs in a job (see `directions-and-pools.md` — subscriber enqueues a job into `events_outbound` or a user pool).
- **`error` is set on `pending` rows.** Their transaction (the stamp and the bridge) failed; they are tried again, five a second at random, so behind N rows that always fail, a good one that failed once waits N/5 seconds on average. Fix the cause the text names, or take those rows out of the queue (delete them, or set `status='failed'`).
- **`error` is set on `processed` rows.** A subscriber failed and its work was not done. Fix the handler. Nothing runs it again by itself; setting the row back to `status='pending'` and `error` to null delivers it to every subscriber and the bridge again.
- **Throughput ceiling.** One event is one transaction, so the database's commits set the rate. If you blow through that, the escape hatch is a backend swap (Redis Streams, NATS) — `IEventBus.forRoot({ backend: '...' })`, no use-case changes.

## See also

- `protocol-and-backends.md` — IEventBus surface and backend choices
- `directions-and-pools.md` — why the drain loop will filter by pool
- `event-codegen.md` — how `TypedEventBus.publish` stamps metadata
- `docs/adrs/ADR-008-subsystem-architecture.md` — the outbox-pattern rationale, memory backend semantics
