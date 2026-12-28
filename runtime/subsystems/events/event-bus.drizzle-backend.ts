/**
 * DrizzleEventBus — Postgres-backed event bus using the transactional outbox pattern.
 *
 * Events are inserted into the `domain_events` table within the caller's
 * Drizzle transaction. A background loop (`start()`) reads unprocessed events and
 * dispatches them to registered subscribers. It goes on while there is work, and
 * then waits for the next tick or a wake (`drain`). An event whose transaction
 * fails steps aside: the reason goes into its row's `error`, and a few such rows
 * are tried again each second, so they hold up nothing behind them.
 *
 * When the transaction rolls back, the event is never persisted — no
 * phantom events.
 *
 * Pool awareness (EVT-4):
 * - On `publish`/`publishMany` the backend writes `metadata.pool`,
 *   `metadata.direction`, and `metadata.tenantId` into the first-class
 *   `pool` / `direction` / `tenant_id` columns (metadata JSON is still
 *   written unchanged for protocol stability).
 * - The drain loop filters by `opts.pools` when provided, so separate
 *   processes (e.g. one per `events_inbound` / `events_change` /
 *   `events_outbound`) can claim only their own lane. `pools: undefined`
 *   drains all pending rows (backwards-compatible behaviour).
 *
 * EVT-Q7: No stale-event sweeper. A row is `pending` until the transaction
 * that stamps it `processed` commits, so a later read finds again whatever
 * was not stamped. There is no `claimed_at` semantic (unlike jobs).
 *
 * This backend is suitable until you need real-time fan-out or very high
 * throughput. At that point, swap the backend for Redis Streams or similar
 * via EventsModule.forRoot({ backend: '...' }) without touching use cases.
 */
import { randomUUID } from 'node:crypto';
import { eq, and, inArray, asc, desc, isNull, isNotNull, gte, lt, lte, or, sql, type SQL } from 'drizzle-orm';
import { getTableConfig } from 'drizzle-orm/pg-core';
import type {
  DomainEvent,
  DrizzleTransaction,
  IEventBus,
  ScheduledEventSpec,
} from './event-bus.protocol';
import type {
  EventPage,
  IEventReadPort,
  ListEventsQuery,
} from './event-read.protocol';
import {
  clampEventLimit,
  decodeEventCursor,
  encodeEventCursor,
} from './event-keyset-cursor';
import type { DrizzleClient } from '../../types/drizzle';
import { domainEvents, type DomainEventRecord } from './domain-events.schema';
import type { EventsModuleOptions } from './events-options';
import type { IBridgeOutboxDrainHook } from '../bridge/bridge.protocol';
import { createLogger } from '../../logger';
import type { GrantResolver } from '../../access/grant-resolver';
import { eventActor } from './event-actor';
import { withEventTenant } from './event-tenant';
import { failureReason, storableText } from '../../failure-reason';
import { crashLine } from '../../database-steps';
import {
  EVENTS_WAKE_CHANNEL,
  PgNotifyListener,
  listenerPoolOf,
  pgNotify,
} from './pg-notify';

/** The unique index `materializeScheduledEvent` rests on: one row per (type, slot). */
const SCHEDULE_SLOT_INDEX = 'idx_domain_events_schedule_slot';
/** How long to wait between polling cycles (ms). */
const POLL_INTERVAL_MS = 1_000;
/** Max events read in one batch, to bound memory usage. */
const BATCH_SIZE = 50;
/** Max failed events tried again in one go, at most once a `POLL_INTERVAL_MS`. */
const RETRY_SIZE = 5;
/** Most characters of subscriber failures kept in `domain_events.error`. */
const ERROR_MAX_LENGTH = 2_000;

/**
 * How one event of a batch ended: `stamped` by this drain, `taken` by another process first, `failed` (its
 * transaction threw), or `refused` (it failed, and the database refused to have that written on it).
 */
type Delivery = 'stamped' | 'taken' | 'failed' | 'refused';

/**
 * Row shape built from `metadata` for writing into `domain_events`. Keeps
 * the per-event extraction logic in one place so publish/publishMany stay
 * in sync.
 */
function toInsertValues(published: DomainEvent, multiTenant: boolean) {
  const event = multiTenant ? withEventTenant(published) : published;
  const metadata = event.metadata ?? undefined;
  const pool = (metadata?.['pool'] as string | undefined) ?? null;
  const direction = (metadata?.['direction'] as string | undefined) ?? null;
  // AUDIT-1: tier defaults to 'domain' when absent. The DB CHECK
  // constraint (`domain_events_tier_routing_check`) enforces the
  // tier ⇔ routing-fields invariant at the storage boundary; no
  // JS-side assertion is needed here.
  const tier = (metadata?.['tier'] as string | undefined) ?? 'domain';
  const base = {
    id: event.id,
    type: event.type,
    aggregateId: event.aggregateId,
    aggregateType: event.aggregateType,
    payload: event.payload,
    occurredAt: event.occurredAt,
    processedAt: null,
    status: 'pending' as const,
    metadata: event.metadata,
    pool,
    direction,
    tier,
  };
  // EVT-8: `tenant_id` is a scaffold-time conditional column, emitted only
  // when `events.multi_tenant: true`. Only write it when multi-tenancy is
  // on — under single-tenant scaffolds the column does not exist, so the
  // key must be omitted from the insert.
  if (!multiTenant) return base;
  const tenantId = (metadata?.['tenantId'] as string | undefined) ?? null;
  return { ...base, tenantId };
}

/**
 * Project a raw `domain_events` row into the narrow `EventSummary` shape.
 * Shared with the memory backend via this helper kept module-local to each
 * backend (the events subsystem has no cross-backend projection file yet;
 * the two are byte-identical and small).
 */
function toEventSummary(r: DomainEventRecord) {
  const metadata = (r.metadata ?? undefined) as
    | Record<string, unknown>
    | undefined;
  const rootRunId = metadata?.['rootRunId'];
  return {
    id: r.id,
    type: r.type,
    aggregateId: r.aggregateId,
    aggregateType: r.aggregateType,
    status: r.status,
    pool: r.pool,
    direction: r.direction,
    tier: r.tier,
    rootRunId: typeof rootRunId === 'string' ? rootRunId : null,
    // EVT-8: `tenant_id` is a scaffold-time conditional column. Read it
    // structurally so this projection typechecks against both the
    // multi-tenant schema (column present) and the single-tenant schema
    // (column absent → undefined → null).
    tenantId: (r as { tenantId?: string | null }).tenantId ?? null,
    occurredAt:
      r.occurredAt instanceof Date
        ? r.occurredAt
        : new Date(r.occurredAt as unknown as string),
    processedAt:
      r.processedAt == null
        ? null
        : r.processedAt instanceof Date
          ? r.processedAt
          : new Date(r.processedAt as unknown as string),
  };
}

/**
 * Postgres unique-violation (SQLSTATE 23505) test. Used by the scheduled-event
 * materialiser (ADR-039) to treat a slot-key collision as the
 * already-materialised no-op. Reads `.code` defensively across driver shapes
 * (node-postgres surfaces it on the error, some wrappers nest it on `.cause`).
 */
function isUniqueViolation(err: unknown): boolean {
  const code = (err as { code?: unknown; cause?: { code?: unknown } } | undefined);
  return code?.code === '23505' || code?.cause?.code === '23505';
}

/**
 * A plain class (S-1): `EventsModule` builds it through a factory under Nest, and the pattern-stack `events` system
 * constructs it directly. `start()` / `stop()` run the drain loop; Nest calls them as onApplicationBootstrap /
 * onModuleDestroy. Not onModuleInit: other modules subscribe in theirs, and an event drained before they have is
 * stamped with nobody to run it.
 */
export class DrizzleEventBus implements IEventBus, IEventReadPort {
  private readonly logger = createLogger(DrizzleEventBus.name);
  private polling = false;
  private pollTimer: ReturnType<typeof setTimeout> | null = null;
  /** `stop()` was called: a drain ends after the event in hand. Its own flag, as `drainOnce()` runs unstarted. */
  private stopped = false;
  /** The drain in flight. One for a process. */
  private draining: Promise<void> | null = null;
  /** A wake or a tick arrived during a drain: it looks once more before it ends. */
  private lookAgain = false;
  /** From when the failed events are tried again. */
  private retryAt = 0;
  private readonly handlers = new Map<string, Set<(event: DomainEvent) => Promise<void>>>();
  private readonly opts: EventsModuleOptions;

  // LISTEN-NOTIFY-1 — dedicated wake listener. `null` when `listenNotify` is off
  // (the common case); the tick is the only driver then.
  private notifyListener: PgNotifyListener | null = null;

  constructor(
    private readonly db: DrizzleClient,
    /** The app's access step: an event is drained and handled as `system`, with what that role grants. */
    private readonly access: GrantResolver,
    opts?: EventsModuleOptions,
    /**
     * Bridge subsystem hook (BRIDGE-4). Optional — when the bridge
     * subsystem is not installed in the consuming app, this token is
     * undefined and the drain skips the bridge block entirely (preserves
     * EVT-4 baseline behaviour).
     *
     * When provided, `processEvent` is invoked once per drained event
     * INSIDE the per-event tx, before `processed_at` is stamped. The
     * hook owns all knowledge of `bridge_delivery` and the jobs engine;
     * the events subsystem stays unaware of bridge schemas.
     */
    private readonly bridgeHook: IBridgeOutboxDrainHook | null = null,
  ) {
    // Default so direct construction (e.g. integration tests not going
    // through Nest DI) keeps working without an explicit options object.
    this.opts = opts ?? { backend: 'drizzle' };
  }

  // ============================================================================
  // Lifecycle
  // ============================================================================

  /** Nest's hook: `start()`. */
  async onApplicationBootstrap(): Promise<void> {
    await this.start();
  }

  /** Nest's hook: `stop()`. */
  async onModuleDestroy(): Promise<void> {
    await this.stop();
  }

  /** Starts the drain loop (and the LISTEN wake listener, when `listenNotify`). */
  async start(): Promise<void> {
    this.stopped = false;
    this.polling = true;
    this.schedulePoll();

    // LISTEN-NOTIFY-1 — start the wake listener ALONGSIDE the poll timer. A
    // notify for one of this drainer's pools triggers an immediate drain; the
    // interval timer above stays the durability heartbeat. Startup is
    // fire-and-forget — a connect failure self-heals via the listener's backoff.
    if (this.opts.listenNotify) {
      const pool = listenerPoolOf(this.db, 'events', 'listen_notify falls back to interval polling only');
      if (pool) {
        this.notifyListener = new PgNotifyListener({
          channel: EVENTS_WAKE_CHANNEL,
          pool,
          label: 'events',
          onNotify: (payload) => this.onWake(payload),
        });
        await this.notifyListener.start();
      }
    }
  }

  /**
   * Stops the drain loop and the wake listener. A drain in flight ends after the event in hand, and this waits for
   * that event, its subscribers included: nothing is handled once it returns. So a subscriber that never returns
   * holds it, and a subscriber must not await it.
   */
  async stop(): Promise<void> {
    this.stopped = true;
    this.polling = false;
    if (this.pollTimer) {
      clearTimeout(this.pollTimer);
      this.pollTimer = null;
    }
    if (this.notifyListener) {
      try {
        await this.notifyListener.stop();
      } catch (err) {
        this.logger.error(crashLine('notify listener stop failed', err));
      }
      this.notifyListener = null;
    }
    await this.draining;
  }

  /**
   * Wake handler — a `codegen_events_wake` notification arrived. A pool-filtered
   * drainer (`opts.pools` set) ignores payloads naming a pool it doesn't own; an
   * all-pools drainer wakes for any. A burst during a drain costs one more look.
   */
  private onWake(payload: string): void {
    if (!this.polling) return;
    const pools = this.opts.pools;
    if (pools && pools.length > 0 && !pools.includes(payload)) return;
    void this.drain();
  }

  // ============================================================================
  // IEventBus
  // ============================================================================

  async publish(event: DomainEvent, tx?: DrizzleTransaction): Promise<void> {
    const client = (tx ?? this.db) as DrizzleClient;
    const multiTenant = this.opts.multiTenant ?? false;
    const values = toInsertValues(event, multiTenant);
    await client.insert(domainEvents).values(values);
    // LISTEN-NOTIFY-1 — wake the drainer on commit (D2: emitted through the same
    // `client`, so a rolled-back publish emits no phantom wake). The pool is the
    // payload; the drainer re-runs its own pool-filtered claim on wake.
    await this.emitWakeNotify(client, [values.pool], Boolean(tx));
  }

  async publishMany(events: DomainEvent[], tx?: DrizzleTransaction): Promise<void> {
    if (events.length === 0) return;
    const client = (tx ?? this.db) as DrizzleClient;
    const multiTenant = this.opts.multiTenant ?? false;
    const valuesList = events.map((e) => toInsertValues(e, multiTenant));
    await client.insert(domainEvents).values(valuesList);
    // De-dup pools so a batch into one lane emits a single wake.
    await this.emitWakeNotify(client, valuesList.map((v) => v.pool), Boolean(tx));
  }

  /**
   * Emit one in-tx `pg_notify(codegen_events_wake, <pool>)` per distinct pool in
   * the just-inserted batch. No-op unless `listenNotify` is on.
   *
   * In the caller's transaction (`inTransaction`) a failure is thrown: Postgres
   * has aborted that transaction, and its `COMMIT` would roll everything back
   * without an error, so a caller told "non-fatal" would report a write that was
   * never saved (LAYER-3). Outside one the row is already stored, and a missed
   * wake costs one poll interval: logged, not thrown.
   */
  private async emitWakeNotify(
    client: DrizzleClient,
    pools: Array<string | null>,
    inTransaction: boolean,
  ): Promise<void> {
    if (!this.opts.listenNotify) return;
    const distinct = new Set(pools.map((p) => p ?? ''));
    for (const pool of distinct) {
      try {
        await pgNotify(client, EVENTS_WAKE_CHANNEL, pool);
      } catch (err) {
        if (inTransaction) throw err;
        this.logger.warn(
          `pg_notify(${EVENTS_WAKE_CHANNEL}, '${pool}') failed: ${err} ` +
            `(non-fatal — interval polling still drains the outbox).`,
        );
      }
    }
  }

  async findById(eventId: string): Promise<DomainEvent | null> {
    const rows = await this.db
      .select()
      .from(domainEvents)
      .where(eq(domainEvents.id, eventId))
      .limit(1);
    const row = rows[0];
    if (!row) return null;
    return {
      id: row.id,
      type: row.type,
      aggregateId: row.aggregateId,
      aggregateType: row.aggregateType,
      payload: row.payload as Record<string, unknown>,
      occurredAt:
        row.occurredAt instanceof Date
          ? row.occurredAt
          : new Date(row.occurredAt as unknown as string),
      metadata: (row.metadata ?? undefined) as
        | Record<string, unknown>
        | undefined,
    };
  }

  subscribe<T extends DomainEvent = DomainEvent>(
    eventType: string,
    handler: (event: T) => Promise<void>,
  ): () => void {
    if (!this.handlers.has(eventType)) {
      this.handlers.set(eventType, new Set());
    }
    const set = this.handlers.get(eventType)!;
    const h = handler as (event: DomainEvent) => Promise<void>;
    set.add(h);
    return () => {
      set.delete(h);
    };
  }

  // ============================================================================
  // ADR-039 — scheduled-event materialisation (time as an event source)
  // ============================================================================

  /**
   * Insert one scheduled tick event idempotently. The slot key is stamped onto
   * `metadata.scheduleSlot`; `ON CONFLICT DO NOTHING` against the partial UNIQUE
   * expression index `idx_domain_events_schedule_slot` makes a duplicate insert
   * a no-op — the DB constraint is the exactly-one-event-per-slot invariant.
   *
   * Reuses the standard outbox row shape (pool/direction/metadata) so the
   * existing drain carries the tick like any other event. A LISTEN/NOTIFY wake
   * fires for an immediately-due tick (boot/catch-up rows whose slot is already
   * in the past); a future slot is claimed by polling once `occurred_at` passes.
   */
  async materializeScheduledEvent(
    spec: ScheduledEventSpec,
  ): Promise<{ created: boolean }> {
    const multiTenant = this.opts.multiTenant ?? false;
    const metadata: Record<string, unknown> = {
      pool: spec.pool,
      direction: spec.direction,
      scheduleSlot: spec.slotKey,
      triggerSource: 'schedule',
    };
    const base = {
      id: randomUUID(),
      type: spec.type,
      // Payload-free scheduled fact (the reference app's strict-producer pattern).
      aggregateId: spec.type,
      aggregateType: spec.type,
      payload: {} as Record<string, unknown>,
      occurredAt: spec.slotStart,
      processedAt: null,
      status: 'pending' as const,
      metadata,
      pool: spec.pool,
      direction: spec.direction,
      tier: 'domain' as const,
    };
    const values = multiTenant ? { ...base, tenantId: null } : base;

    // The idempotency guard is the partial UNIQUE expression index
    // `idx_domain_events_schedule_slot` on (type, metadata->>'scheduleSlot').
    // Use a BARE (no-target) `ON CONFLICT DO NOTHING`: Drizzle 0.45's typed
    // `onConflictDoNothing({ target })` only accepts columns so it can't NAME
    // the expression index, but the no-arg form emits target-less
    // `ON CONFLICT DO NOTHING`, which Postgres applies to ANY unique
    // constraint/index — including this expression index. `.returning({ id })`
    // then gives us the rowcount discriminator: zero rows back == the slot was
    // already materialised (DO NOTHING fired), so `created: false`. This keeps
    // the happy path off the exception channel — a repeat materialise no longer
    // raises SQLSTATE 23505, so Postgres logs no scary `duplicate key value
    // violates unique constraint` ERROR line on every colliding boot/tick.
    //
    // The unique-violation catch is retained as a fallback for the genuine
    // concurrent-insert race window (two sessions clear the conflict check and
    // both attempt the insert in the same instant) and for backends whose
    // driver surfaces a 23505 rather than honouring DO NOTHING; in both cases
    // it collapses to the same `created: false` no-op.
    let inserted: Array<{ id: string }>;
    try {
      inserted = await this.db
        .insert(domainEvents)
        .values(values)
        .onConflictDoNothing()
        .returning({ id: domainEvents.id });
    } catch (err) {
      if (isUniqueViolation(err)) return { created: false };
      throw err;
    }
    if (inserted.length === 0) return { created: false };

    // Wake the drainer for an already-due tick. A future slot waits for polling.
    if (spec.slotStart.getTime() <= Date.now()) {
      await this.emitWakeNotify(this.db, [spec.pool], false);
    }
    return { created: true };
  }

  /**
   * What is wrong with the table `materializeScheduledEvent` writes to, or null. Without its unique index the
   * `ON CONFLICT DO NOTHING` there has nothing to conflict with. The table is looked up as an insert finds it, by the
   * search path, so one in another schema is not reported as missing.
   */
  async scheduledEventProblem(): Promise<string | null> {
    const { name } = getTableConfig(domainEvents);
    const found = await this.db
      .select({ found: sql<number>`1` })
      .from(sql`pg_index i join pg_class c on c.oid = i.indexrelid`)
      .where(sql`i.indrelid = to_regclass(${`"${name}"`}) and c.relname = ${SCHEDULE_SLOT_INDEX} and i.indisunique and i.indisvalid`);
    if (found.length > 0) return null;
    return (
      `${name} has no unique index ${SCHEDULE_SLOT_INDEX}: a scheduled event is written more than once in a slot, and ` +
      `its subscribers and jobs run each time. Create the index with a migration; the CHANGELOG has the steps, which ` +
      `clear the duplicates first.`
    );
  }

  /** Most recent scheduled tick's `occurred_at` (epoch ms) for `type`, or null.
   *  Read by the scheduler's catch-up backfill. */
  async lastScheduledSlotMs(type: string): Promise<number | null> {
    const rows = await this.db
      .select({ occurredAt: domainEvents.occurredAt })
      .from(domainEvents)
      .where(
        and(
          eq(domainEvents.type, type),
          sql`${domainEvents.metadata} ->> 'triggerSource' = 'schedule'`,
        ),
      )
      .orderBy(desc(domainEvents.occurredAt))
      .limit(1);
    const row = rows[0];
    if (!row?.occurredAt) return null;
    return row.occurredAt instanceof Date
      ? row.occurredAt.getTime()
      : new Date(row.occurredAt as unknown as string).getTime();
  }

  // ============================================================================
  // IEventReadPort (OBS-LIST-1)
  // ============================================================================

  async listEvents(query: ListEventsQuery = {}): Promise<EventPage> {
    const limit = clampEventLimit(query.limit);
    const conditions: SQL<unknown>[] = [];

    if (query.type) conditions.push(eq(domainEvents.type, query.type));
    if (query.aggregateType)
      conditions.push(eq(domainEvents.aggregateType, query.aggregateType));
    if (query.aggregateId)
      conditions.push(eq(domainEvents.aggregateId, query.aggregateId));
    if (query.status) conditions.push(eq(domainEvents.status, query.status));
    if (query.tier) conditions.push(eq(domainEvents.tier, query.tier));
    if (query.poolId) conditions.push(eq(domainEvents.pool, query.poolId));
    if (query.direction)
      conditions.push(eq(domainEvents.direction, query.direction));
    if (query.since) conditions.push(gte(domainEvents.occurredAt, query.since));
    if (query.rootRunId) {
      // Filter on the JSON correlation id: metadata->>'rootRunId'.
      conditions.push(
        sql`${domainEvents.metadata}->>'rootRunId' = ${query.rootRunId}`,
      );
    }
    // A tenant that is given is used, whatever `multiTenant` says. EVT-8: `tenant_id` is a scaffold-time conditional
    // column (vendored tables have it only with `events.multi_tenant: true`), so it is read structurally, and a
    // table without it refuses the filter: the answer would be every tenant's events.
    if (query.tenantId !== undefined) {
      const tenantIdColumn = (domainEvents as unknown as { tenantId?: typeof domainEvents.pool }).tenantId;
      if (!tenantIdColumn) {
        throw new Error(
          'listEvents was given a tenantId, and domain_events has no tenant_id column: it was written with ' +
            'events.multi_tenant off. Turn the option on and write the table again, or leave tenantId out.',
        );
      }
      conditions.push(
        query.tenantId === null
          ? (sql`${tenantIdColumn} is null` as SQL<unknown>)
          : eq(tenantIdColumn, query.tenantId),
      );
    }

    // Keyset seek: WHERE (occurred_at, seq) < (cursorOccurredAt, cursorSeq).
    if (query.cursor) {
      const keyset = decodeEventCursor(query.cursor);
      if (keyset) {
        conditions.push(
          or(
            lt(domainEvents.occurredAt, keyset.occurredAt),
            and(
              eq(domainEvents.occurredAt, keyset.occurredAt),
              lt(domainEvents.seq, keyset.seq),
            ),
          )!,
        );
      }
    }

    const rows = (await this.db
      .select()
      .from(domainEvents)
      .where(conditions.length > 0 ? and(...conditions) : undefined)
      .orderBy(desc(domainEvents.occurredAt), desc(domainEvents.seq))
      .limit(limit + 1)) as DomainEventRecord[];

    const hasMore = rows.length > limit;
    const page = hasMore ? rows.slice(0, limit) : rows;
    const items = page.map(toEventSummary);
    const last = page[page.length - 1];
    const nextCursor =
      hasMore && last
        ? encodeEventCursor({ occurredAt: last.occurredAt, seq: last.seq })
        : null;

    return { items, nextCursor };
  }

  // ============================================================================
  // Polling
  // ============================================================================

  /** Test-only hook: one batch, failed events tried too. Production code goes through `start` → `drain`. */
  async drainOnce(): Promise<void> {
    this.retryAt = 0;
    await this.processBatch(0);
  }

  private schedulePoll(): void {
    if (!this.polling) return;
    this.pollTimer = setTimeout(async () => {
      await this.drain();
      this.schedulePoll();
    }, POLL_INTERVAL_MS);
  }

  /**
   * The one loop, which the tick and a wake both call: batch after batch while there is work. A call during a drain
   * starts no second one; the drain looks once more before it ends. Never rejects.
   */
  private drain(): Promise<void> {
    if (this.draining) {
      this.lookAgain = true;
      return this.draining;
    }
    this.draining = this.drainWhileThereIsWork()
      .catch((err) => this.logger.error(crashLine('drain error', err)))
      .finally(() => {
        this.draining = null;
      });
    return this.draining;
  }

  private async drainWhileThereIsWork(): Promise<void> {
    do {
      this.lookAgain = false;
      let offset: number | null = 0;
      while (offset !== null && !this.stopped) offset = await this.processBatch(offset);
    } while (this.lookAgain && !this.stopped);
  }

  /**
   * Pending, due events of this process's pools that also meet `condition`, in `order`. By default the oldest first, and
   * those of one millisecond in the order they were inserted (`seq`, EVENT-ORDER-1).
   *
   * The readiness gate (`occurred_at <= now`) is what makes a scheduler-materialised *future* slot wait. The
   * EventScheduler pre-inserts the next slot with `occurred_at = slotStart` in the future and does not NOTIFY-wake
   * the drainer for it (see materializeScheduledEvent). Normal events publish with `occurred_at = now()`, so the
   * gate is transparent to them.
   */
  private async readPending(
    condition: SQL<unknown>,
    limit: number,
    offset = 0,
    order: SQL<unknown>[] = [asc(domainEvents.occurredAt), asc(domainEvents.seq)],
  ): Promise<DomainEventRecord[]> {
    const pools = this.opts.pools;
    return (await this.db
      .select()
      .from(domainEvents)
      .where(
        and(
          eq(domainEvents.status, 'pending'),
          lte(domainEvents.occurredAt, new Date()),
          pools && pools.length > 0 ? inArray(domainEvents.pool, pools) : undefined,
          condition,
        ),
      )
      .orderBy(...order)
      .limit(limit)
      .offset(offset)
      // A row another transaction holds is passed over: a read never waits for it.
      .for('update', { skipLocked: true })) as DomainEventRecord[];
  }

  /**
   * The event's row, while it is pending and no other transaction holds it. A write through this never waits for
   * another's (a frozen process, a cut connection); it changes no row instead.
   */
  private freeRow(db: DrizzleClient, id: string): SQL {
    return inArray(
      domainEvents.id,
      db
        .select({ id: domainEvents.id })
        .from(domainEvents)
        .where(and(eq(domainEvents.id, id), eq(domainEvents.status, 'pending')))
        .for('update', { skipLocked: true }),
    );
  }

  /**
   * Drains one batch, and says where the next one starts, or `null` when the drain ends.
   *
   * A batch is up to 50 `tier: domain` events, oldest first, filled up with audit events: a line of audit events never
   * holds up an event that starts work. An audit event has no pool, so a process with `opts.pools` reads none.
   *
   * A failed event steps aside: those two reads take only rows with no `error`. A third, at most once a second, takes
   * 5 of the rows that have one, in random order, so that no few of them hold up the rest; when one of the five works,
   * the next batch reads five more at once. Every event a drain reads is then stamped, another process's, or out of
   * its reads, so it never spins. Where the database refuses even the write of `error`, the drain ends.
   *
   * Each event is handled as the app's own actor, in the tenant it names
   * (`eventActor`): the bridge's triggers and the subscribers alike. The
   * drain itself, the reads and the stamp, touches the outbox alone.
   *
   * Two-phase per drained event:
   *
   *   1. **Per-event transaction** — the `processed_at` stamp, then bridge
   *      fanout (`bridgeHook.processEvent`). Both write through the same `tx`.
   *      A throw inside the tx (only infra-level failures should reach here,
   *      since the hook tolerates null direction and registry misses inline)
   *      rolls back the stamp AND the bridge inserts; the reason is written to
   *      the row's `error` and the row stays `pending`.
   *
   *   2. **After commit** — dispatch in-process subscribers (`IEventBus.subscribe`
   *      handlers). This deliberately runs OUTSIDE the per-event tx (lead
   *      decision 2026-04-22): subscribers are best-effort and must not
   *      gate forward progress or roll back bridge fanout. Subscriber
   *      errors are caught, logged and written to the row's `error`; the
   *      row stays `processed` and the subscriber is not run again. Whether
   *      it should be is an open design question.
   *      The old `MAX_RETRIES=3` in-process retry loop and the
   *      `failed`-stamping path were removed in BRIDGE-4 along with their
   *      coupling.
   *
   * The stamp decides which process has the event: the reads are in no transaction, so their locks end with the
   * statement, and two drains on one outbox can read the same row. The stamp takes only a row that is pending and that
   * nobody holds (`freeRow`). Else it changes no row, and that drain runs no bridge hook and no subscriber for the
   * event. So an event's subscribers run in one process, the one that stamped it. The other process is on this batch,
   * so the drain leaves it and reads 50 further on. Neither a read nor a write waits for a row another holds.
   */
  private async processBatch(offset: number): Promise<number | null> {
    let failed: DomainEventRecord[] = [];
    if (Date.now() >= this.retryAt) {
      this.retryAt = Date.now() + POLL_INTERVAL_MS;
      failed = await this.readPending(isNotNull(domainEvents.error), RETRY_SIZE, 0, [sql`random()`]);
    }
    const fresh = isNull(domainEvents.error);
    const domain = await this.readPending(and(eq(domainEvents.tier, 'domain'), fresh)!, BATCH_SIZE, offset);
    const left = BATCH_SIZE - domain.length;
    const audit =
      !this.opts.pools?.length && left > 0
        ? await this.readPending(and(eq(domainEvents.tier, 'audit'), fresh)!, left, offset)
        : [];
    const rows = [...domain, ...audit];

    let worked = false;
    for (const row of [...failed, ...rows]) {
      if (this.stopped) return null;
      const event: DomainEvent = {
        id: row.id,
        type: row.type,
        aggregateId: row.aggregateId,
        aggregateType: row.aggregateType,
        payload: row.payload as Record<string, unknown>,
        occurredAt: row.occurredAt instanceof Date ? row.occurredAt : new Date(row.occurredAt as unknown as string),
        metadata: (row.metadata ?? undefined) as Record<string, unknown> | undefined,
      };
      const again = row.error != null;
      // `deliver` never throws, so the catch sees a failure to build the event's requester, which sets the event aside.
      const delivery = await this.access.runAs(eventActor(event), () => this.deliver(event, again)).catch((err) =>
        this.setAside(event, failureReason(err), again),
      );
      if (delivery === 'refused') return null;
      // A lost retry says nothing about where the other process is.
      if (delivery === 'taken' && !again) return offset + BATCH_SIZE;
      if (delivery === 'stamped' && again) worked = true;
    }
    if (worked) {
      // What failed works again: go on with the failed ones at once.
      this.retryAt = 0;
      return 0;
    }
    // A full batch: there may be more.
    return rows.length === BATCH_SIZE ? 0 : null;
  }

  /**
   * One event, both phases: the stamp and the bridge in its transaction, then its subscribers. `failedBefore`: its row
   * already says why it failed.
   */
  private async deliver(event: DomainEvent, failedBefore: boolean): Promise<Delivery> {
    // Phase 1 — per-event tx: processed_at stamp, then bridge fanout.
    let stamped = false;
    try {
      await this.db.transaction(async (tx) => {
        const changed = await tx
          .update(domainEvents)
          .set({ status: 'processed', processedAt: new Date(), error: null })
          .where(this.freeRow(tx as DrizzleClient, event.id))
          .returning({ id: domainEvents.id });
        stamped = changed.length > 0;
        if (stamped && this.bridgeHook) {
          await this.bridgeHook.processEvent(event, tx);
        }
      });
    } catch (err) {
      // Infra-level failure inside the per-event tx — processed_at and
      // bridge inserts both rolled back.
      return this.setAside(event, failureReason(err), failedBefore);
    }
    // Another drain stamped it first, or holds its row: the event is that one's.
    if (!stamped) return 'taken';

    // Phase 2 — best-effort subscriber dispatch. processed_at is already
    // committed; subscribers must not gate forward progress.
    const failures = await this.dispatch(event);
    if (failures.length > 0) await this.recordFailures(event, failures);
    return 'stamped';
  }

  /**
   * Writes why the event's transaction failed on its row, so the reads of new events pass it over; a row that says so
   * already is left as it is. Never throws.
   */
  private async setAside(event: DomainEvent, reason: string, written: boolean): Promise<'failed' | 'refused'> {
    const failed = `Per-event tx failed for event id=${event.id} type=${event.type}: ${reason}`;
    if (!written) {
      try {
        await this.db
          .update(domainEvents)
          .set({ error: storableText(reason, ERROR_MAX_LENGTH) })
          .where(this.freeRow(this.db, event.id));
      } catch (err) {
        this.logger.error(
          `${failed}. The database also refused to write that on the event (${failureReason(err)}), so the drain ` +
            'waits for the next tick.',
        );
        return 'refused';
      }
    }
    this.logger.error(failed);
    return 'failed';
  }

  /** Writes why subscribers failed on the event's row. Never throws: the drain goes on. */
  private async recordFailures(event: DomainEvent, failures: unknown[]): Promise<void> {
    try {
      await this.db
        .update(domainEvents)
        .set({ error: storableText(failures.map((failure) => failureReason(failure)).join('\n'), ERROR_MAX_LENGTH) })
        .where(eq(domainEvents.id, event.id));
    } catch (err) {
      this.logger.error(
        `Could not write the subscriber failure for event id=${event.id} type=${event.type}: ${failureReason(err)}`,
      );
    }
  }

  /** Runs every handler of the event's type and returns what the failed ones threw. */
  private async dispatch(event: DomainEvent): Promise<unknown[]> {
    const failures: unknown[] = [];
    for (const handler of this.handlers.get(event.type) ?? []) {
      try {
        await handler(event);
      } catch (err) {
        this.logger.error(
          `Handler error for event type "${event.type}" (id: ${event.id}): ${failureReason(err)}`,
        );
        failures.push(err);
      }
    }
    return failures;
  }
}
