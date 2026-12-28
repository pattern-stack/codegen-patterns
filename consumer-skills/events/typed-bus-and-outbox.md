<!-- managed by @pattern-stack/codegen — re-run `codegen skills install` to refresh. Edit the package source, not this vendored copy. -->

# Publishing, the Outbox, and Subscribing

How to publish events transactionally, how the outbox drain works, how to subscribe, idempotency, and how to wire `EventsModule` into your app. Read the `events` `SKILL.md` first for the mental model and `authoring-events.md` for the YAML shape.

## Publishing inside a transaction

A generated service does this for you: `create`, `update`, `delete`, the upserts and a junction's `attach` / `detach` / `setPrimary` record their events in the write's transaction. Don't publish an event the entity already `emits:` beside a call to its service, or it is recorded twice.

### An upsert, and an import

`upsertByNaturalKey` publishes what a create or an update publishes: the lifecycle event, and `_created` or `_updated` if `emits:` declares it. When no value changed it publishes nothing and leaves `updated_at` alone. A soft-deleted row is changed and stays deleted: that publishes the lifecycle event and not the declared one, since a job it starts would find no row. **If your code publishes the declared event beside the upsert, take that out.** It returns `{ row, created, changed }` (`yaml-reference.md`, "`natural_key: true`").

So **an import of 2,000 new rows starts 2,000 runs of a job triggered by `_created`**, one for each row. The same file again starts none. `upsertMany` publishes nothing, so it starts none either.

Row by row, the first runs start while the rest is still coming in. A job that needs the whole file: write the file in one transaction, and nothing starts before all of it is there. Or start a job of your own after the import.

```ts
// A method on the purchases service. One transaction: whole or not at all. Sort the file by its key first,
// so that two imports at once don't deadlock.
async importFile(rows: Partial<Purchase>[]): Promise<void> {
  await this.repository.transaction(async (tx) => {
    for (const row of rows) await this.upsertByNaturalKey(row, tx);
  });
}
```

**Every one of them takes `tx` last.** A use case that makes two service calls opens the transaction and passes its handle to both; the writes and all their events then commit together or not at all:

```ts
return this.db.transaction(async (tx) => {
  const contact = await this.contacts.create(input, tx);
  await this.tasks.create({ contactId: contact.id, title: 'Say hello' }, tx);
  return contact;
});
```

(A read takes no `tx` yet, so it doesn't see rows this transaction has written. Use what the writes return.)

An event no generated write publishes comes from a method you write on the entity's service. It passes the handle to every write and every publish:

```ts
async merge(sourceId: string, targetId: string, tx?: DrizzleTx): Promise<Contact> {
  // One transaction for all of it: the caller's, or one of its own.
  if (!tx) return this.repository.transaction((own) => this.merge(sourceId, targetId, own));
  const target = await this.update(targetId, { mergedFrom: sourceId }, tx); // the write, and its events, on tx
  await this.events.publish('contact_merged', targetId, { sourceId, targetId }, { tx }); // ← the outbox guarantee
  return target;
}
```

> **Package mode (`runtime: package`):** the `@pattern-stack/codegen/subsystems` barrel exports the `TYPED_EVENT_BUS` token only, not the `TypedEventBus` class (the package's own class is typed to the package's events, not yours). Import the token from the barrel and the class from your generated bus, `<paths.generated>/events/bus`. The generated service of an entity with `emits:` already does this (#814).

`TypedEventBus.publish(type, aggregateId, payload, opts?)`:
- Validates the payload against the generated Zod schema at the boundary (skippable with `CODEGEN_EVENT_VALIDATE=off`).
- Stamps `id`, `occurredAt`, and `metadata.pool` / `metadata.direction` / `metadata.version` from the registry.
- Inserts one `domain_events` row using `opts.tx` if provided, else the top-level connection.

**Dropping `tx` silently detaches the event.** The backend uses `tx ?? db`, so without `tx` the insert runs outside your domain transaction — the domain write can commit while the event insert fails independently. There is no compile-time guard; treat passing `tx` as non-negotiable.

### Raw `EVENT_BUS` for untyped publishes

The raw port stays available for forwarders that publish types not in the registry (e.g. proxying an external source):

```ts
import { EVENT_BUS, type IEventBus } from '@shared/subsystems/events';

@Inject(EVENT_BUS) private readonly bus: IEventBus;

await this.bus.publish(
  { id, type, aggregateId, aggregateType, payload, occurredAt },
  tx,
);
```

New code should prefer `TypedEventBus`.

## The outbox table and drain loop

`domain_events` is the outbox. Key columns: `id` (UUID, the idempotency key), `type`, `aggregate_id`, `aggregate_type`, `payload` (jsonb), `occurred_at`, `seq` (the order of insertion, given by the database: never write it), `processed_at`, `status` (`pending | processed | failed`), `error`, `metadata`, and first-class `pool` / `direction` / `tier` columns (populated from `metadata` at insert so the drain can filter by lane without unpacking JSON). `tier` (`'domain'` | `'audit'`, default `'domain'`) is always emitted; the `domain_events_tier_routing_check` constraint enforces that `tier='audit'` rows have null `pool`/`direction`. `tenant_id` is the only conditional column — emitted only under `events.multi_tenant: true`.

The drain loop (Drizzle backend):
1. One loop, which the 1s tick and a `listen_notify` wake both call, reads a batch and goes on while there is work; then it waits for the next tick or a wake. A batch is up to 50 `tier: domain` events, oldest first (`occurred_at`, then `seq`), filled up with audit events, oldest first, so a line of audit events never holds up an event that starts work. With `pools` set a process reads no audit event (it has no pool). The reads lock nothing: step 2 decides which process has a row, and a process that loses one leaves its batch and reads 50 further on.
2. For each row, one transaction stamps `status='processed'` and `processed_at` (and starts any bridge trigger's run). A drain whose stamp finds the row already stamped, or held by another transaction, does nothing more with it: no run, no handler. No drain waits for another's row.
3. After that commit, invokes every registered handler for `event.type`. A handler that throws does not stop the others.
4. If any threw, writes each one's error name and message to the row's `error`, one a line, at most 2,000 characters. The row stays `processed` and **there is no retry**. Whether a failed subscriber should be retried is an open design question. Find them with `WHERE error IS NOT NULL AND status = 'processed'`.

Audit events wait while domain events alone fill every batch, which happens only when those arrive faster than the process delivers them.

A `pending` row with an `error` is another thing: its transaction (the stamp and the bridge) failed. It steps aside and holds up nothing behind it; 5 such rows, picked at random, are tried again at most once a second, and five more at once when one of them works. The stamp clears `error`. That is five a second at random, so behind N events that always fail, a good one that failed once waits N/5 seconds on average before it is tried again: mend the cause, or take those rows out of the queue (delete them, or set `status='failed'`).

An idle process looks once a second, so without `listen_notify` there is a ~1s latency floor. There is no stale-event sweeper: an event whose transaction rolled back is still `pending`, so it is read again.

`stop()` (Nest calls it on shutdown) waits for the event in hand, its subscribers included, and handles nothing after it. So a subscriber that never returns holds it, and a subscriber must not await it. It has no time limit of its own: with a pool that has no connection timeout and a database that is gone, it waits until the process is killed.

The stamp comes before the handlers, so **a process that dies after it loses their work**: the row reads `processed`, `error` is null, and nothing runs them. Work that must not be lost belongs to a bridge trigger, whose run starts in the stamp's transaction.

## Subscribing

```ts
import { TypedEventBus, TYPED_EVENT_BUS } from '@shared/subsystems/events';

@Inject(TYPED_EVENT_BUS) private readonly events: TypedEventBus;

this.events.subscribe('contact_created', async (event) => {
  // event is narrowed to ContactCreatedEvent — event.payload.contactId is typed
  await this.readModel.upsert(event.payload.contactId);
});
```

`subscribe<T>()` returns an unsubscribe function. Subscriptions are **per-process** in the Drizzle backend: an event's subscribers run in one process, the one whose drain stamped it. Every process draining a pool needs the same subscribers for it; one without a subscriber still takes the event, and nothing else runs it. The same holds for the bridge: a process that drains without it stamps the event and starts no trigger's run.

**A subscriber runs as the app itself**: the role `system` (`access.roles.system` in `codegen.config.yaml` says what that may do), in the tenant the event names, seeing every user's rows, whoever published it and whichever backend carries it. An event that names no tenant gives its subscribers none, so reading a `tenant_scoped` entity throws. That is every event while `events.multi_tenant` is off, and every scheduled tick (see `authoring-events.md`). To do part of the work as a person, run that part as them: `access.runAs({ userId, tenantId, roles }, fn)`.

**Where to subscribe depends on the bus.** On the Drizzle bus, subscribe in a constructor or in `onModuleInit`. The Drizzle drain starts in `onApplicationBootstrap`, after every module's `onModuleInit`; a handler added in `onApplicationBootstrap` can still miss events, which are then stamped with nobody to run them. For the same reason no lifecycle hook should publish and then wait for its own handler: the drain may not have started, and then the app never starts. Wait after `init()`, `listen()` or `createApplicationContext()` has returned.

On Redis, subscribe in `onApplicationBootstrap`. The Redis bus connects in its own `onModuleInit`; a `subscribe` before that is logged as "Failed to subscribe to channel" and never tried again, so the handler never runs.

**Keep subscribers fast.** The drain dispatches a batch serially; a subscriber doing HTTP or other slow I/O stalls the whole batch. For anything slow, durable, or that needs retry, do not work inline — enqueue a job. For durable async fanout from an event to a job, use the `bridge` skill; for fire-and-forget cheap reactions (metrics, clearing a cache all processes share), an in-process subscriber is fine.

## Idempotency

The event `id` is the dedup token. A row set back to `pending` is delivered again, to every handler, the ones that succeeded included, so:

- **Make handlers idempotent** — safe to call twice with the same `event.id`. A common pattern is a small "seen ids" table the handler checks first.
- **For inbound webhooks, reuse the source system's id.** If Stripe sends `evt_123` twice, deriving the outbox `id` from `evt_123` means the second insert hits `ON CONFLICT (id) DO NOTHING` instead of creating a duplicate.
- **Never regenerate `id` on replay/backfill** — compute it deterministically from the source event.

## Ordering

**A job that needs the last state reads the row.** Don't take it from the event's payload, and don't count on the job that an earlier event started having run: jobs that two events start run side by side.

What you may count on (Drizzle backend): with one process draining, events of the same tier, with the same `occurredAt`, that one transaction published are handled in the order it published them, so `created` before `updated`. Events of different moments go oldest `occurredAt` first. `listEvents` lists newest first, and the events of one moment in the reverse of the order they were published. On the memory backend an event is handled as it is published.

What you may not:

- A failed event steps aside, so a later one goes first.
- Events that start work (`tier: domain`) go before audit events.
- Two processes that drain the same pool each have an event in hand, so both can run at once.
- Transactions side by side: the one that commits first may have published second.

## Wiring `EventsModule`

Register once in `AppModule`; it is `global: true`, so entity modules need not import it individually:

```ts
import { EventsModule } from '@shared/subsystems/events';

@Module({
  imports: [
    DatabaseModule,
    EventsModule.forRoot({ backend: 'drizzle' }),
    // ...
  ],
})
export class AppModule {}
```

`forRoot` options:
- `backend: 'drizzle' | 'memory' | 'redis'` — match `events.backend` in your config. Tests override to `'memory'`.
- `multiTenant: true` — opt-in multi-tenancy (see below).
- `pools: ['events_change']` — restrict this process's drain loop to specific lanes. A common split is one process per direction so a slow outbound handler cannot stall change-event propagation. Undefined drains all lanes.

### Backend notes

- **`drizzle`** (default) — Postgres outbox; transactional, crash-safe; ~1s polling floor.
- **`memory`** — synchronous, in-process, for tests. `publish` dispatches immediately (no `tx` semantics), **inside the write's transaction and before it commits**: a subscriber must not read or write the row it hears about, or the write fails or waits for ever. A subscriber that throws fails the write. It runs as `system`, as on Postgres, not as whoever published. It exposes `publishedEvents[]`, `publishedEventsForPool()`, `publishedEventsForDirection()`, and `clear()` for assertions. Because dispatch is synchronous, tests need no timers.
- **`redis`** — present but not a scaffold default. **It does not participate in the Drizzle transaction** — passing `tx` is a silent no-op, so you lose the outbox guarantee: an event is sent before the commit, and stays sent when the write is rolled back. A subscriber that reads the row again reads the old one. Writes fail while Redis is down. The log names Redis's host, port and database, never the user or the password, and an error of Redis carries neither, nor the event it refused. In the address, percent-encode each special character of the user and the password (`%40` for `@`, `%2F` for `/`): an address the client can't read stops the start. Only reach for it after measuring an actual throughput bottleneck (one event is one transaction, so the database's commits set the rate).

### Multi-tenancy

Set `events.multi_tenant: true` in config, re-run `codegen subsystem install events --force` to re-emit the schema with a `tenant_id` column (then cut a migration), and pass `multiTenant: true` to `EventsModule.forRoot(...)`:

```ts
EventsModule.forRoot({ backend: 'drizzle', multiTenant: true });
```

When on, an event belongs to the tenant it names (`opts.metadata.tenantId`), else to the requester's, on every backend. `TypedEventBus.publish` throws `MissingTenantIdError` (naming the event type) when there is neither. `null`, named or the requester's, is a tenant like any other: tenant-less background work. A generated service's event is in its row's tenant, inside `withAllTenants()` too; there, name the tenant of an event you publish yourself. Keep the config flag and the module option in agreement.

**Work that has no tenant** (a scheduled job, a tick's handler, a scheduled sync, a script) can still write an entity that isn't `tenant_scoped`: the row belongs to no tenant, so its events are recorded for `null`, and what reacts to them runs among the rows that belong to none. That covers a generated service and a sync's `emit_changes`. An event about a `tenant_scoped` row, with nobody naming its tenant, is refused. An event you publish yourself from such work names one, or says there is none:

```ts
await withTenantScope(null, () => this.events.publish('rates_refreshed', runId, { count }));
```

## Testing with events

Swap the backend to memory and assert on what was published:

```ts
Test.createTestingModule({
  imports: [
    // What `GENERATED_MODULES` gives the app: subscribers run as `system`, with what that role is granted.
    AccessModule.forRoot({ source: 'config', grants: ROLE_GRANTS, defaultRole: DEFAULT_ROLE, tenants: true, routed: [] }),
    EventsModule.forRoot({ backend: 'memory' }),
  ],
});

// in a test:
expect(bus.publishedEvents).toContainEqual(
  expect.objectContaining({ type: 'contact_created' }),
);
```

Call `bus.clear()` in `beforeEach`. For Drizzle integration tests, `DrizzleEventBus.drainOnce()` runs exactly one drain cycle so you do not have to sleep past the poll interval.
