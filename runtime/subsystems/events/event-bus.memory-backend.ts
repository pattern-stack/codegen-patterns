/**
 * MemoryEventBus — in-memory backend for the event bus.
 *
 * Dispatches events synchronously to registered subscribers. The `tx`
 * parameter is ignored — all events are dispatched immediately, inside the
 * publisher's transaction and before it commits. So a subscriber must not read or
 * write the row it hears about: the row is not committed yet, and its lock is held
 * by the write that waits for the subscriber (LAYER-3).
 * A subscriber runs as the app's own actor, not as whoever published
 * (`./event-actor`), as it does on Postgres.
 *
 * Use this backend in tests to assert event publication without a database.
 * Swap via EventsModule.forRoot({ backend: 'memory' }).
 *
 * Pool awareness (EVT-5):
 * - Mirrors the `DrizzleEventBus` per-process restriction (EVT-4). When
 *   `opts.pools` is set, `publish`/`publishMany` still push the event into
 *   `publishedEvents` (so test code can assert the full set of emitted
 *   events regardless of pool filter), but handlers are NOT invoked for
 *   events whose `metadata.pool` is outside the configured pools.
 * - `publishedEventsForPool(pool)` and `publishedEventsForDirection(dir)`
 *   helpers are provided for targeted assertions.
 * - Shares the `EventsModuleOptions` shape (same token as Drizzle) rather
 *   than introducing a memory-only options type — the surface is the same
 *   and keeping them unified avoids drift between backends.
 */
import { randomUUID } from 'node:crypto';
import type {
  DomainEvent,
  IEventBus,
  ScheduledEventSpec,
} from './event-bus.protocol';
import type {
  EventPage,
  EventSummary,
  IEventReadPort,
  ListEventsQuery,
} from './event-read.protocol';
import {
  clampEventLimit,
  decodeEventCursor,
  encodeEventCursor,
} from './event-keyset-cursor';
import type { EventsModuleOptions } from './events-options';
import { createLogger } from '../../logger';
import type { GrantResolver } from '../../access/grant-resolver';
import { eventActor } from './event-actor';
import { withEventTenant } from './event-tenant';
import { crashLine } from '../../database-steps';

/**
 * Project an in-memory `DomainEvent` into the narrow `EventSummary` shape.
 * The memory backend has no first-class columns, so `pool` / `direction` /
 * `tier` / `tenantId` / `rootRunId` are read from `metadata` (mirroring how
 * the Drizzle backend stamps them onto columns at publish time). `status`
 * is reported as `'processed'` — the memory bus dispatches synchronously,
 * so once an event is in `publishedEvents` it has been handled.
 */
function toEventSummary(event: DomainEvent): EventSummary {
  const metadata = event.metadata;
  const str = (key: string): string | null => {
    const v = metadata?.[key];
    return typeof v === 'string' ? v : null;
  };
  return {
    id: event.id,
    type: event.type,
    aggregateId: event.aggregateId,
    aggregateType: event.aggregateType,
    status: 'processed',
    pool: str('pool'),
    direction: str('direction'),
    tier: str('tier') ?? 'domain',
    rootRunId: str('rootRunId'),
    tenantId: str('tenantId'),
    occurredAt: event.occurredAt,
    processedAt: event.occurredAt,
  };
}

/** A plain class (S-1): `EventsModule` builds it through a factory, the pattern-stack `events` system directly. */
export class MemoryEventBus implements IEventBus, IEventReadPort {
  private readonly logger = createLogger(MemoryEventBus.name);

  /** All events published since construction (or last clear). */
  readonly publishedEvents: DomainEvent[] = [];

  private readonly handlers = new Map<string, Set<(event: DomainEvent) => Promise<void>>>();
  private readonly opts: EventsModuleOptions;

  constructor(
    /** The app's access step: a handler runs as `system`, with what that role grants. */
    private readonly access: GrantResolver,
    opts?: EventsModuleOptions,
  ) {
    // Default so direct construction (e.g. `new MemoryEventBus(testAccess())`
    // from a unit test outside NestJS DI) keeps working without an explicit
    // options object.
    this.opts = opts ?? { backend: 'memory' };
  }

  /** Nothing to start: the memory bus dispatches inline. (The pattern-stack `events` system calls it like the drizzle bus's.) */
  async start(): Promise<void> {}

  /** Nothing to stop. */
  async stop(): Promise<void> {}

  async publish(published: DomainEvent): Promise<void> {
    const event = this.opts.multiTenant ? withEventTenant(published) : published;
    // Mirror the `domain_events_tier_routing_check` DB constraint at the
    // memory backend boundary so misuse fails the same way regardless of
    // backend (AUDIT-1).
    this.assertTierRouting(event);

    // Always record the event — even if this process is configured with a
    // pool filter that excludes it. Test code relies on `publishedEvents`
    // being a complete log of what was published, not a filtered view.
    this.publishedEvents.push(event);

    if (this.shouldDispatch(event)) {
      await this.dispatch(event);
    }
  }

  async publishMany(events: DomainEvent[]): Promise<void> {
    for (const event of events) {
      await this.publish(event);
    }
  }

  async findById(eventId: string): Promise<DomainEvent | null> {
    return this.publishedEvents.find((e) => e.id === eventId) ?? null;
  }

  // ============================================================================
  // ADR-039 — scheduled-event materialisation (memory parity)
  // ============================================================================

  /** Slot keys already materialised — the in-memory mirror of the partial
   *  UNIQUE expression index `idx_domain_events_schedule_slot`. */
  private readonly materialisedSlots = new Set<string>();

  /**
   * Mirror of the Drizzle `ON CONFLICT DO NOTHING` insert: emit one payload-free
   * tick event per slot key, no-op if the slot was already materialised. The
   * "constraint" is the `materialisedSlots` set. The tick is published through
   * the normal `publish` path so subscribers fire synchronously (the memory bus
   * has no future-slot/poll concept — a materialised slot dispatches now, which
   * is the behaviour the unit suite pins).
   */
  async materializeScheduledEvent(
    spec: ScheduledEventSpec,
  ): Promise<{ created: boolean }> {
    if (this.materialisedSlots.has(spec.slotKey)) return { created: false };
    this.materialisedSlots.add(spec.slotKey);
    const event: DomainEvent = {
      id: randomUUID(),
      type: spec.type,
      aggregateId: spec.type,
      aggregateType: spec.type,
      payload: {},
      occurredAt: spec.slotStart,
      metadata: {
        pool: spec.pool,
        direction: spec.direction,
        scheduleSlot: spec.slotKey,
        triggerSource: 'schedule',
      },
    };
    await this.publish(event);
    return { created: true };
  }

  /** Most recent scheduled tick's `occurred_at` (epoch ms) for `type`, or null. */
  async lastScheduledSlotMs(type: string): Promise<number | null> {
    let best: number | null = null;
    for (const e of this.publishedEvents) {
      if (e.type !== type) continue;
      if (e.metadata?.['triggerSource'] !== 'schedule') continue;
      const ms = e.occurredAt.getTime();
      if (best === null || ms > best) best = ms;
    }
    return best;
  }

  subscribe<T extends DomainEvent = DomainEvent>(
    eventType: string,
    handler: (event: T) => Promise<void>,
  ): () => void {
    if (!this.handlers.has(eventType)) {
      this.handlers.set(eventType, new Set());
    }
    // Cast is safe — callers pass a typed handler; we store as the base type
    const set = this.handlers.get(eventType)!;
    const h = handler as (event: DomainEvent) => Promise<void>;
    set.add(h);

    return () => {
      set.delete(h);
    };
  }

  // ============================================================================
  // IEventReadPort (OBS-LIST-1)
  // ============================================================================

  async listEvents(query: ListEventsQuery = {}): Promise<EventPage> {
    const limit = clampEventLimit(query.limit);
    const keyset = query.cursor ? decodeEventCursor(query.cursor) : null;

    const str = (e: DomainEvent, key: string): string | null => {
      const v = e.metadata?.[key];
      return typeof v === 'string' ? v : null;
    };

    // An event's place among the published ones breaks a tie of `occurredAt`, as `seq` does on the Drizzle bus.
    const published = this.publishedEvents.map((event, i) => ({ event, seq: BigInt(i + 1) }));
    const matched = published.filter(({ event: e }) => {
      // First-class fields on `DomainEvent` — read directly, not via metadata.
      if (query.type && e.type !== query.type) return false;
      if (query.aggregateType && e.aggregateType !== query.aggregateType)
        return false;
      if (query.aggregateId && e.aggregateId !== query.aggregateId)
        return false;
      // `status` and `tier` are OUTBOX COLUMNS, not fields on `DomainEvent` —
      // same situation as `pool`/`direction` below, and handled the same way:
      // read from metadata, where a publisher that cares puts them.
      //
      // Stated rather than discovered later: the memory backend models no
      // delivery lifecycle — everything in `publishedEvents` has been
      // published — so a `status` filter here matches on what the publisher
      // declared, not on an observed outbox transition. The drizzle backend
      // filters the real column. Tests that assert status semantics belong
      // against drizzle.
      if (query.status && str(e, 'status') !== query.status) return false;
      if (query.tier && str(e, 'tier') !== query.tier) return false;
      if (query.poolId && str(e, 'pool') !== query.poolId) return false;
      if (query.direction && str(e, 'direction') !== query.direction)
        return false;
      if (query.rootRunId && str(e, 'rootRunId') !== query.rootRunId)
        return false;
      if (query.since && e.occurredAt.getTime() < query.since.getTime())
        return false;
      if (query.tenantId !== undefined) {
        const t = str(e, 'tenantId');
        if (query.tenantId === null) {
          if (t !== null) return false;
        } else if (t !== query.tenantId) {
          return false;
        }
      }
      return true;
    });

    // Order occurred_at DESC, seq DESC to match the Drizzle backend keyset.
    matched.sort((a, b) => {
      const dt = b.event.occurredAt.getTime() - a.event.occurredAt.getTime();
      if (dt !== 0) return dt;
      return a.seq < b.seq ? 1 : -1;
    });

    const seeked = keyset
      ? matched.filter(({ event, seq }) => {
          const ct = event.occurredAt.getTime();
          const kt = keyset.occurredAt.getTime();
          if (ct < kt) return true;
          if (ct > kt) return false;
          return seq < keyset.seq;
        })
      : matched;

    const hasMore = seeked.length > limit;
    const page = hasMore ? seeked.slice(0, limit) : seeked;
    const items = page.map(({ event }) => toEventSummary(event));
    const last = page[page.length - 1];
    const nextCursor =
      hasMore && last
        ? encodeEventCursor({ occurredAt: last.event.occurredAt, seq: last.seq })
        : null;

    return { items, nextCursor };
  }

  /** Remove all published events and subscriptions. Useful in beforeEach. */
  clear(): void {
    this.publishedEvents.length = 0;
    this.handlers.clear();
  }

  /** Filter published events by `metadata.pool`. */
  publishedEventsForPool(pool: string): DomainEvent[] {
    return this.publishedEvents.filter((e) => e.metadata?.['pool'] === pool);
  }

  /** Filter published events by `metadata.direction`. */
  publishedEventsForDirection(direction: string): DomainEvent[] {
    return this.publishedEvents.filter((e) => e.metadata?.['direction'] === direction);
  }

  /**
   * Decide whether `event` should be dispatched to handlers given the
   * current pool filter.
   *
   * Semantics (mirroring `DrizzleEventBus.processBatch`):
   * - `opts.pools` undefined  → dispatch everything (no filter).
   * - `opts.pools` empty array → treated as "no filter" to match the
   *   Drizzle backend, where `pools && pools.length > 0` is the gate on
   *   the `inArray` WHERE clause. Empty arrays dispatch everything.
   * - `opts.pools` non-empty  → dispatch only when `event.metadata.pool`
   *   is in the list. Events without `metadata.pool` do NOT match — they
   *   are out of all configured pools by definition.
   */
  private shouldDispatch(event: DomainEvent): boolean {
    const pools = this.opts.pools;
    if (!pools || pools.length === 0) return true;
    const eventPool = event.metadata?.['pool'];
    return typeof eventPool === 'string' && pools.includes(eventPool);
  }

  /**
   * Mirror the `domain_events_tier_routing_check` DB CHECK at the memory
   * backend (AUDIT-1). Audit-tier events MUST have null/undefined
   * `pool` and `direction` in metadata; the bridge dispatcher relies on
   * this invariant.
   */
  private assertTierRouting(event: DomainEvent): void {
    const tier = event.metadata?.['tier'];
    if (tier !== 'audit') return;
    const pool = event.metadata?.['pool'];
    const direction = event.metadata?.['direction'];
    const poolIsNull = pool === null || pool === undefined;
    const directionIsNull = direction === null || direction === undefined;
    if (!poolIsNull || !directionIsNull) {
      throw new Error(
        `MemoryEventBus: tier='audit' events must have null pool and direction ` +
          `(got pool=${String(pool)}, direction=${String(direction)}). ` +
          `This mirrors the domain_events CHECK constraint.`,
      );
    }
  }

  private async dispatch(event: DomainEvent): Promise<void> {
    const set = this.handlers.get(event.type);
    if (!set) return;

    let firstError: unknown;
    await this.access.runAs(eventActor(event), async () => {
      for (const handler of set) {
        try {
          await handler(event);
        } catch (err) {
          this.logger.error(crashLine(`Handler error for event type "${event.type}" (id: ${event.id})`, err));
          if (firstError === undefined) {
            firstError = err;
          }
        }
      }
    });

    if (firstError !== undefined) {
      throw firstError;
    }
  }
}
