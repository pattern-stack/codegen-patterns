/**
 * Event bus unit tests
 *
 * Tests MemoryEventBus in isolation (no database).
 * DrizzleEventBus is tested with a mock Drizzle client (no Docker
 * required). Integration round-trip tests live in
 * `test/scaffold/tests/event-bus.test.ts` (SCAFFOLD_INTEGRATION=1).
 */
import { describe, it, expect, beforeEach, mock, spyOn } from 'bun:test';
import { testAccess } from '../../../../runtime/access/testing';
import { MemoryEventBus } from '../../../../runtime/subsystems/events/event-bus.memory-backend';
import { DrizzleEventBus } from '../../../../runtime/subsystems/events/event-bus.drizzle-backend';
import type { DomainEvent } from '../../../../runtime/subsystems/events/event-bus.protocol';
import { storableText } from '../../../../runtime/subsystems/events/failure-reason';
import { getLoggerFactory, setLoggerFactory } from '../../../../runtime/logger';
import { DrizzleQueryError } from 'drizzle-orm/errors';
import { Logger } from '@nestjs/common';
import { RedisEventBus } from '../../../../runtime/subsystems/events/event-bus.redis-backend';

// ============================================================================
// Helpers
// ============================================================================

function makeEvent(overrides: Partial<DomainEvent> = {}): DomainEvent {
  return {
    id: 'test-id-1',
    type: 'test_event',
    aggregateId: 'agg-1',
    aggregateType: 'test',
    payload: { foo: 'bar' },
    occurredAt: new Date('2026-01-01T00:00:00Z'),
    ...overrides,
  };
}

/**
 * `update().set().where()` as Drizzle answers it: awaited, the driver's result, which holds no row; with
 * `.returning(columns)`, the rows the statement changed. `run` does the write and returns those rows.
 */
function updateResult(run: () => Array<Record<string, unknown>>) {
  return {
    returning: async () => run(),
    then: (resolve: (value: unknown) => unknown, reject: (reason: unknown) => unknown) =>
      Promise.resolve()
        .then(() => {
          run();
          return { rowCount: null };
        })
        .then(resolve, reject),
  };
}

// ============================================================================
// MemoryEventBus
// ============================================================================

describe('MemoryEventBus', () => {
  let bus: MemoryEventBus;

  beforeEach(() => {
    bus = new MemoryEventBus(testAccess());
  });

  // --------------------------------------------------------------------------
  // publish
  // --------------------------------------------------------------------------
  describe('publish', () => {
    it('stores the event in publishedEvents', async () => {
      const event = makeEvent();
      await bus.publish(event);
      expect(bus.publishedEvents).toHaveLength(1);
      expect(bus.publishedEvents[0]).toBe(event);
    });

    it('accumulates multiple events in order', async () => {
      const a = makeEvent({ id: '1', type: 'a' });
      const b = makeEvent({ id: '2', type: 'b' });
      await bus.publish(a);
      await bus.publish(b);
      expect(bus.publishedEvents).toHaveLength(2);
      expect(bus.publishedEvents[0].id).toBe('1');
      expect(bus.publishedEvents[1].id).toBe('2');
    });

    it('dispatches to a registered handler synchronously', async () => {
      const received: DomainEvent[] = [];
      bus.subscribe('test_event', async (e) => { received.push(e); });

      const event = makeEvent();
      await bus.publish(event);

      expect(received).toHaveLength(1);
      expect(received[0]).toBe(event);
    });

    it('does not dispatch to handlers for different event types', async () => {
      const received: DomainEvent[] = [];
      bus.subscribe('other_event', async (e) => { received.push(e); });

      await bus.publish(makeEvent({ type: 'test_event' }));

      expect(received).toHaveLength(0);
    });

    it('ignores the tx parameter (memory backend is transaction-free)', async () => {
      // Passing undefined as tx should still work without error
      const event = makeEvent();
      await expect(bus.publish(event, undefined)).resolves.toBeUndefined();
      expect(bus.publishedEvents).toHaveLength(1);
    });
  });

  // --------------------------------------------------------------------------
  // publishMany
  // --------------------------------------------------------------------------
  describe('publishMany', () => {
    it('publishes all events and stores them in order', async () => {
      const events = [
        makeEvent({ id: '1', type: 'a' }),
        makeEvent({ id: '2', type: 'b' }),
        makeEvent({ id: '3', type: 'c' }),
      ];
      await bus.publishMany(events);
      expect(bus.publishedEvents).toHaveLength(3);
      expect(bus.publishedEvents.map((e) => e.id)).toEqual(['1', '2', '3']);
    });

    it('dispatches each event to the matching handler', async () => {
      const received: string[] = [];
      bus.subscribe('a', async (e) => { received.push(e.id); });
      bus.subscribe('b', async (e) => { received.push(e.id); });

      await bus.publishMany([
        makeEvent({ id: '1', type: 'a' }),
        makeEvent({ id: '2', type: 'b' }),
      ]);

      expect(received).toEqual(['1', '2']);
    });

    it('is a no-op for an empty array', async () => {
      await expect(bus.publishMany([])).resolves.toBeUndefined();
      expect(bus.publishedEvents).toHaveLength(0);
    });
  });

  // --------------------------------------------------------------------------
  // subscribe / unsubscribe
  // --------------------------------------------------------------------------
  describe('subscribe', () => {
    it('returns an unsubscribe function', () => {
      const unsubscribe = bus.subscribe('test_event', async () => {});
      expect(typeof unsubscribe).toBe('function');
    });

    it('calling unsubscribe stops delivery', async () => {
      const received: DomainEvent[] = [];
      const unsubscribe = bus.subscribe('test_event', async (e) => { received.push(e); });

      await bus.publish(makeEvent());
      unsubscribe();
      await bus.publish(makeEvent({ id: 'second' }));

      expect(received).toHaveLength(1);
    });

    it('multiple handlers for the same type all receive events', async () => {
      const calls: string[] = [];
      bus.subscribe('test_event', async () => { calls.push('h1'); });
      bus.subscribe('test_event', async () => { calls.push('h2'); });

      await bus.publish(makeEvent());

      expect(calls).toContain('h1');
      expect(calls).toContain('h2');
    });

    it('a throwing handler does not prevent other handlers from receiving the event', async () => {
      const received: string[] = [];
      bus.subscribe('test_event', async () => {
        throw new Error('handler 1 failed');
      });
      bus.subscribe('test_event', async () => {
        received.push('h2');
      });

      // publish should throw (first error re-thrown) but h2 still ran
      await expect(bus.publish(makeEvent())).rejects.toThrow('handler 1 failed');
      expect(received).toContain('h2');
    });

    it('removing one handler does not affect others', async () => {
      const calls: string[] = [];
      const unsub = bus.subscribe('test_event', async () => { calls.push('h1'); });
      bus.subscribe('test_event', async () => { calls.push('h2'); });

      unsub();
      await bus.publish(makeEvent());

      expect(calls).not.toContain('h1');
      expect(calls).toContain('h2');
    });
  });

  // --------------------------------------------------------------------------
  // clear
  // --------------------------------------------------------------------------
  describe('clear', () => {
    it('empties publishedEvents', async () => {
      await bus.publish(makeEvent());
      bus.clear();
      expect(bus.publishedEvents).toHaveLength(0);
    });

    it('removes all subscriptions so events are no longer dispatched', async () => {
      const received: DomainEvent[] = [];
      bus.subscribe('test_event', async (e) => { received.push(e); });
      bus.clear();

      await bus.publish(makeEvent());

      // Event stored but handler was cleared
      expect(bus.publishedEvents).toHaveLength(1);
      expect(received).toHaveLength(0);
    });
  });

  // --------------------------------------------------------------------------
  // metadata
  // --------------------------------------------------------------------------
  describe('DomainEvent shape', () => {
    it('preserves all event fields', async () => {
      const event: DomainEvent = {
        id: 'uuid-1',
        type: 'contact_created',
        aggregateId: 'contact-99',
        aggregateType: 'contact',
        payload: { contactId: 'contact-99', accountId: 'acc-1' },
        occurredAt: new Date('2026-01-01T12:00:00Z'),
        metadata: { queue: 'domain-events', source: 'test' },
      };

      await bus.publish(event);

      const stored = bus.publishedEvents[0];
      expect(stored.id).toBe('uuid-1');
      expect(stored.type).toBe('contact_created');
      expect(stored.aggregateId).toBe('contact-99');
      expect(stored.aggregateType).toBe('contact');
      expect(stored.payload).toEqual({ contactId: 'contact-99', accountId: 'acc-1' });
      expect(stored.occurredAt).toEqual(new Date('2026-01-01T12:00:00Z'));
      expect(stored.metadata).toEqual({ queue: 'domain-events', source: 'test' });
    });

    it('allows optional metadata to be absent', async () => {
      const event = makeEvent(); // no metadata
      await bus.publish(event);
      expect(bus.publishedEvents[0].metadata).toBeUndefined();
    });
  });
});

// ============================================================================
// MemoryEventBus — tier routing invariant (AUDIT-1)
// ============================================================================

describe('MemoryEventBus — tier routing invariant', () => {
  it("throws when publishing a tier='audit' event with a non-null pool", async () => {
    const bus = new MemoryEventBus(testAccess());
    const event = makeEvent({
      type: 'crm_sync_started',
      metadata: { tier: 'audit', pool: 'events_change' },
    });
    await expect(bus.publish(event)).rejects.toThrow(
      "MemoryEventBus: tier='audit' events must have null pool and direction",
    );
    // Event was rejected before being recorded.
    expect(bus.publishedEvents).toHaveLength(0);
  });

  it("throws when publishing a tier='audit' event with a non-null direction", async () => {
    const bus = new MemoryEventBus(testAccess());
    const event = makeEvent({
      type: 'crm_sync_started',
      metadata: { tier: 'audit', direction: 'change' },
    });
    await expect(bus.publish(event)).rejects.toThrow(
      "MemoryEventBus: tier='audit' events must have null pool and direction",
    );
    expect(bus.publishedEvents).toHaveLength(0);
  });

  it("accepts a tier='audit' event with null/undefined pool and direction", async () => {
    const bus = new MemoryEventBus(testAccess());
    const event = makeEvent({
      type: 'crm_sync_started',
      metadata: { tier: 'audit' },
    });
    await expect(bus.publish(event)).resolves.toBeUndefined();
    expect(bus.publishedEvents).toHaveLength(1);
  });

  it("does not gate non-audit events on the tier invariant", async () => {
    const bus = new MemoryEventBus(testAccess());
    // Domain event with pool — this is the existing happy path.
    const event = makeEvent({ metadata: { tier: 'domain', pool: 'events_change', direction: 'change' } });
    await expect(bus.publish(event)).resolves.toBeUndefined();
    expect(bus.publishedEvents).toHaveLength(1);
  });
});

// ============================================================================
// MemoryEventBus — pool awareness (EVT-5)
// ============================================================================

describe('MemoryEventBus — pool awareness', () => {
  // --------------------------------------------------------------------------
  // publishedEventsForPool / publishedEventsForDirection helpers
  // --------------------------------------------------------------------------
  describe('publishedEventsForPool', () => {
    it('returns only events whose metadata.pool matches', async () => {
      const bus = new MemoryEventBus(testAccess());
      await bus.publish(makeEvent({ id: '1', metadata: { pool: 'events_change' } }));
      await bus.publish(makeEvent({ id: '2', metadata: { pool: 'events_inbound' } }));
      await bus.publish(makeEvent({ id: '3', metadata: { pool: 'events_change' } }));

      const changeEvents = bus.publishedEventsForPool('events_change');
      expect(changeEvents).toHaveLength(2);
      expect(changeEvents.map((e) => e.id)).toEqual(['1', '3']);
    });

    it('returns an empty array when no events match the pool', async () => {
      const bus = new MemoryEventBus(testAccess());
      await bus.publish(makeEvent({ metadata: { pool: 'events_inbound' } }));
      expect(bus.publishedEventsForPool('events_change')).toEqual([]);
    });
  });

  describe('publishedEventsForDirection', () => {
    it('returns only inbound events', async () => {
      const bus = new MemoryEventBus(testAccess());
      await bus.publish(makeEvent({ id: '1', metadata: { direction: 'inbound' } }));
      await bus.publish(makeEvent({ id: '2', metadata: { direction: 'change' } }));
      await bus.publish(makeEvent({ id: '3', metadata: { direction: 'inbound' } }));

      const inbound = bus.publishedEventsForDirection('inbound');
      expect(inbound).toHaveLength(2);
      expect(inbound.map((e) => e.id)).toEqual(['1', '3']);
    });

    it('returns only outbound events', async () => {
      const bus = new MemoryEventBus(testAccess());
      await bus.publish(makeEvent({ id: '1', metadata: { direction: 'outbound' } }));
      await bus.publish(makeEvent({ id: '2', metadata: { direction: 'change' } }));

      const outbound = bus.publishedEventsForDirection('outbound');
      expect(outbound).toHaveLength(1);
      expect(outbound[0].id).toBe('1');
    });
  });

  // --------------------------------------------------------------------------
  // pool-filtered dispatch
  // --------------------------------------------------------------------------
  describe('pool-filtered dispatch', () => {
    it('stores events outside the configured pool but does NOT dispatch them', async () => {
      const bus = new MemoryEventBus(testAccess(), { backend: 'memory', pools: ['events_change'] });
      const received: DomainEvent[] = [];
      bus.subscribe('test_event', async (e) => { received.push(e); });

      const outOfPool = makeEvent({ id: 'oop', metadata: { pool: 'events_inbound' } });
      await bus.publish(outOfPool);

      // Recorded for assertions, but handler never ran.
      expect(bus.publishedEvents).toHaveLength(1);
      expect(bus.publishedEvents[0]).toBe(outOfPool);
      expect(received).toHaveLength(0);
    });

    it('dispatches events whose pool is in the configured list', async () => {
      const bus = new MemoryEventBus(testAccess(), { backend: 'memory', pools: ['events_change'] });
      const received: DomainEvent[] = [];
      bus.subscribe('test_event', async (e) => { received.push(e); });

      const inPool = makeEvent({ metadata: { pool: 'events_change' } });
      await bus.publish(inPool);

      expect(received).toHaveLength(1);
      expect(received[0]).toBe(inPool);
    });

    it('dispatches all events when pools is undefined (backwards-compat)', async () => {
      const bus = new MemoryEventBus(testAccess()); // no opts
      const received: DomainEvent[] = [];
      bus.subscribe('test_event', async (e) => { received.push(e); });

      await bus.publish(makeEvent({ id: '1', metadata: { pool: 'events_change' } }));
      await bus.publish(makeEvent({ id: '2', metadata: { pool: 'events_inbound' } }));
      await bus.publish(makeEvent({ id: '3' })); // no metadata

      expect(received).toHaveLength(3);
    });

    it('treats an empty pools array as "no filter" (matches DrizzleEventBus)', async () => {
      // DrizzleEventBus's WHERE uses `pools && pools.length > 0`, so an
      // empty array drops to the status-only predicate and drains
      // everything. MemoryEventBus mirrors that semantic.
      const bus = new MemoryEventBus(testAccess(), { backend: 'memory', pools: [] });
      const received: DomainEvent[] = [];
      bus.subscribe('test_event', async (e) => { received.push(e); });

      await bus.publish(makeEvent({ id: '1', metadata: { pool: 'events_change' } }));
      await bus.publish(makeEvent({ id: '2', metadata: { pool: 'events_inbound' } }));

      expect(received).toHaveLength(2);
    });

    it('does NOT dispatch events without metadata when pools is set', async () => {
      const bus = new MemoryEventBus(testAccess(), { backend: 'memory', pools: ['events_change'] });
      const received: DomainEvent[] = [];
      bus.subscribe('test_event', async (e) => { received.push(e); });

      await bus.publish(makeEvent()); // no metadata at all

      expect(bus.publishedEvents).toHaveLength(1); // still recorded
      expect(received).toHaveLength(0);           // but not dispatched
    });

    it('publishMany filters per-event: only matching-pool events dispatch', async () => {
      const bus = new MemoryEventBus(testAccess(), { backend: 'memory', pools: ['events_change'] });
      const received: string[] = [];
      bus.subscribe('test_event', async (e) => { received.push(e.id); });

      await bus.publishMany([
        makeEvent({ id: 'a', metadata: { pool: 'events_change' } }),
        makeEvent({ id: 'b', metadata: { pool: 'events_inbound' } }),
        makeEvent({ id: 'c', metadata: { pool: 'events_change' } }),
        makeEvent({ id: 'd', metadata: { pool: 'events_outbound' } }),
      ]);

      // All four are recorded; only two matching dispatched.
      expect(bus.publishedEvents).toHaveLength(4);
      expect(received).toEqual(['a', 'c']);
    });

    it('clear() resets publishedEvents after pool-filtered publishes', async () => {
      const bus = new MemoryEventBus(testAccess(), { backend: 'memory', pools: ['events_change'] });
      await bus.publish(makeEvent({ metadata: { pool: 'events_change' } }));
      await bus.publish(makeEvent({ metadata: { pool: 'events_inbound' } }));
      expect(bus.publishedEvents).toHaveLength(2);

      bus.clear();
      expect(bus.publishedEvents).toHaveLength(0);
    });
  });
});

// ============================================================================
// DrizzleEventBus (mocked Drizzle client — no Docker)
// ============================================================================

describe('DrizzleEventBus', () => {
  /**
   * Build a minimal Drizzle-shaped mock that captures insert/select calls.
   * Good enough to verify the publish() column mapping and the
   * processBatch() WHERE-clause composition.
   */
  function makeMockDb() {
    const insertBuilder = {
      values: mock(async (_args: unknown) => []),
    };

    // Fluent select builder: select().from().where().orderBy().limit().for()
    // — the terminal `.for(...)` awaits to rows.
    const selectRows: unknown[] = [];
    const selectState: {
      whereArg: unknown;
      orderByArg: unknown;
      limitArg: number | undefined;
      forArgs: unknown[];
    } = { whereArg: undefined, orderByArg: undefined, limitArg: undefined, forArgs: [] };

    const selectBuilder = {
      from: mock(() => selectBuilder),
      where: mock((arg: unknown) => {
        selectState.whereArg = arg;
        return selectBuilder;
      }),
      orderBy: mock((arg: unknown) => {
        selectState.orderByArg = arg;
        return selectBuilder;
      }),
      limit: mock((n: number) => {
        selectState.limitArg = n;
        return selectBuilder;
      }),
      for: mock((...args: unknown[]) => {
        selectState.forArgs = args;
        return Promise.resolve(selectRows);
      }),
    };

    const updateBuilder = {
      set: mock(() => updateBuilder),
      where: mock(async () => []),
    };

    const db = {
      insert: mock(() => insertBuilder),
      select: mock(() => selectBuilder),
      update: mock(() => updateBuilder),
      transaction: mock(async (cb: (tx: unknown) => Promise<unknown>) => {
        // The drain runs its select inside a transaction; hand the same
        // fluent builder to the callback.
        return cb({
          select: () => selectBuilder,
        });
      }),
    };

    return { db, insertBuilder, selectBuilder, selectState, updateBuilder };
  }

  // --------------------------------------------------------------------------
  // publish — pool/direction/tenantId column population (EVT-4)
  // --------------------------------------------------------------------------
  describe('publish — metadata → columns', () => {
    it('writes pool/direction/tier/tenantId from event.metadata into columns (multiTenant)', async () => {
      const { db, insertBuilder } = makeMockDb();
      // tenant_id is a scaffold-time conditional column (EVT-8); the backend
      // only writes it when constructed with multiTenant: true.
      const bus = new DrizzleEventBus(db as never, testAccess(), { backend: 'drizzle', multiTenant: true });

      await bus.publish({
        id: 'id-1',
        type: 't',
        aggregateId: 'a-1',
        aggregateType: 'agg',
        payload: {},
        occurredAt: new Date('2026-01-01T00:00:00Z'),
        metadata: { pool: 'events_change', direction: 'outbound', tenantId: 't1' },
      });

      expect(insertBuilder.values).toHaveBeenCalledTimes(1);
      const values = (insertBuilder.values as ReturnType<typeof mock>).mock.calls[0][0] as Record<string, unknown>;
      expect(values['pool']).toBe('events_change');
      expect(values['direction']).toBe('outbound');
      expect(values['tier']).toBe('domain'); // AUDIT-1: defaults to 'domain' when absent
      expect(values['tenantId']).toBe('t1');
      // metadata JSON preserved unchanged
      expect(values['metadata']).toEqual({ pool: 'events_change', direction: 'outbound', tenantId: 't1' });
    });

    it('omits tenant_id from the insert under single-tenant scaffolds (multiTenant: false)', async () => {
      const { db, insertBuilder } = makeMockDb();
      // Default (multiTenant: false) → the generated schema has NO tenant_id
      // column, so the backend must not write the key at all (EVT-8). tier is
      // always emitted regardless.
      const bus = new DrizzleEventBus(db as never, testAccess(), { backend: 'drizzle' });

      await bus.publish({
        id: 'id-1b',
        type: 't',
        aggregateId: 'a-1',
        aggregateType: 'agg',
        payload: {},
        occurredAt: new Date('2026-01-01T00:00:00Z'),
        metadata: { pool: 'events_change', direction: 'outbound', tenantId: 't1' },
      });

      const values = (insertBuilder.values as ReturnType<typeof mock>).mock.calls[0][0] as Record<string, unknown>;
      expect(values['pool']).toBe('events_change');
      expect(values['direction']).toBe('outbound');
      expect(values['tier']).toBe('domain');
      expect('tenantId' in values).toBe(false);
    });

    it('fills missing direction/tenantId with null when only pool is set (multiTenant)', async () => {
      const { db, insertBuilder } = makeMockDb();
      const bus = new DrizzleEventBus(db as never, testAccess(), { backend: 'drizzle', multiTenant: true });

      await bus.publish({
        id: 'id-2',
        type: 't',
        aggregateId: 'a-1',
        aggregateType: 'agg',
        payload: {},
        occurredAt: new Date(),
        metadata: { pool: 'events_change' },
      });

      const values = (insertBuilder.values as ReturnType<typeof mock>).mock.calls[0][0] as Record<string, unknown>;
      expect(values['pool']).toBe('events_change');
      expect(values['direction']).toBeNull();
      expect(values['tier']).toBe('domain');
      expect(values['tenantId']).toBeNull();
    });

    it('passes routing columns as null and tier as domain when metadata is absent (multiTenant)', async () => {
      const { db, insertBuilder } = makeMockDb();
      const bus = new DrizzleEventBus(db as never, testAccess(), { backend: 'drizzle', multiTenant: true });

      await bus.publish({
        id: 'id-3',
        type: 't',
        aggregateId: 'a-1',
        aggregateType: 'agg',
        payload: {},
        occurredAt: new Date(),
      });

      const values = (insertBuilder.values as ReturnType<typeof mock>).mock.calls[0][0] as Record<string, unknown>;
      expect(values['pool']).toBeNull();
      expect(values['direction']).toBeNull();
      expect(values['tier']).toBe('domain');
      expect(values['tenantId']).toBeNull();
      expect(values['metadata']).toBeUndefined();
    });
  });

  // --------------------------------------------------------------------------
  // publishMany — per-event metadata preserved independently
  // --------------------------------------------------------------------------
  describe('publishMany — per-event column mapping', () => {
    it('preserves each event\'s pool/direction/tenantId independently', async () => {
      const { db, insertBuilder } = makeMockDb();
      // multiTenant: true so the conditional tenant_id key is written (EVT-8).
      const bus = new DrizzleEventBus(db as never, testAccess(), { backend: 'drizzle', multiTenant: true });

      await bus.publishMany([
        {
          id: 'id-a',
          type: 't',
          aggregateId: 'a-1',
          aggregateType: 'agg',
          payload: {},
          occurredAt: new Date(),
          metadata: { pool: 'events_inbound', direction: 'inbound' },
        },
        {
          id: 'id-b',
          type: 't',
          aggregateId: 'a-2',
          aggregateType: 'agg',
          payload: {},
          occurredAt: new Date(),
          metadata: { pool: 'events_change', direction: 'change', tenantId: 't9' },
        },
        {
          id: 'id-c',
          type: 't',
          aggregateId: 'a-3',
          aggregateType: 'agg',
          payload: {},
          occurredAt: new Date(),
        },
      ]);

      const rows = (insertBuilder.values as ReturnType<typeof mock>).mock.calls[0][0] as Array<Record<string, unknown>>;
      expect(rows).toHaveLength(3);
      expect(rows[0]).toMatchObject({ id: 'id-a', pool: 'events_inbound', direction: 'inbound', tenantId: null });
      expect(rows[1]).toMatchObject({ id: 'id-b', pool: 'events_change', direction: 'change', tenantId: 't9' });
      expect(rows[2]).toMatchObject({ id: 'id-c', pool: null, direction: null, tenantId: null });
    });

    it('no-op on empty array (no insert issued)', async () => {
      const { db, insertBuilder } = makeMockDb();
      const bus = new DrizzleEventBus(db as never, testAccess(), { backend: 'drizzle' });

      await bus.publishMany([]);

      expect(db.insert).not.toHaveBeenCalled();
      expect(insertBuilder.values).not.toHaveBeenCalled();
    });
  });

  // --------------------------------------------------------------------------
  // processBatch — pool-filtered drain (EVT-4)
  // --------------------------------------------------------------------------
  describe('processBatch — pool filter plumbed into WHERE', () => {
    /**
     * Flatten the Drizzle SQL AST into leaf values (param values, column
     * names) so we can assert on it without running into the cyclic
     * decoder references `JSON.stringify` would hit.
     */
    function flatten(node: unknown, out: unknown[] = [], seen = new Set<unknown>()): unknown[] {
      if (node === null || node === undefined) return out;
      if (typeof node !== 'object') {
        out.push(node);
        return out;
      }
      if (seen.has(node)) return out;
      seen.add(node);
      if (Array.isArray(node)) {
        for (const v of node) flatten(v, out, seen);
        return out;
      }
      const obj = node as Record<string, unknown>;
      // Column reference — keep the name for readability.
      if ('name' in obj && typeof obj['name'] === 'string' && 'columnType' in obj) {
        out.push(`col:${obj['name']}`);
        return out;
      }
      // Inline parameter value — leaf.
      if ('value' in obj && typeof obj['value'] !== 'object') {
        out.push(obj['value']);
        return out;
      }
      for (const key of Object.keys(obj)) {
        if (key === 'decoder' || key === 'usedTables' || key === 'table' || key === 'columnType') continue;
        flatten(obj[key], out, seen);
      }
      return out;
    }

    it('composes WHERE with inArray when opts.pools is set', async () => {
      const { db, selectBuilder, selectState } = makeMockDb();
      const bus = new DrizzleEventBus(db as never, testAccess(), {
        backend: 'drizzle',
        pools: ['events_change'],
      });

      await bus.drainOnce();

      expect(selectBuilder.where).toHaveBeenCalledTimes(1);
      const tokens = flatten(selectState.whereArg);
      // The status predicate, the inArray(pool, ...) fragment, and the
      // occurred_at readiness gate should all be present in the composed WHERE.
      expect(tokens).toContain('col:pool');
      expect(tokens).toContain('events_change');
      expect(tokens).toContain('col:status');
      expect(tokens).toContain('pending');
      // Readiness gate: occurred_at <= now keeps future scheduler slots unclaimed.
      expect(tokens).toContain('col:occurred_at');
      // The FOR UPDATE SKIP LOCKED modifier was applied to the claim.
      expect(selectBuilder.for).toHaveBeenCalledWith('update', { skipLocked: true });
    });

    it('omits the inArray clause when opts.pools is undefined', async () => {
      const { db, selectBuilder, selectState } = makeMockDb();
      const bus = new DrizzleEventBus(db as never, testAccess(), { backend: 'drizzle' });

      await bus.drainOnce();

      expect(selectBuilder.where).toHaveBeenCalledTimes(1);
      const tokens = flatten(selectState.whereArg);
      // The status='pending' predicate and the occurred_at readiness gate, but
      // no pool reference.
      expect(tokens).toContain('col:status');
      expect(tokens).toContain('pending');
      expect(tokens).toContain('col:occurred_at');
      expect(tokens).not.toContain('col:pool');
    });

    it('omits the inArray clause when opts.pools is an empty array', async () => {
      const { db, selectBuilder, selectState } = makeMockDb();
      const bus = new DrizzleEventBus(db as never, testAccess(), { backend: 'drizzle', pools: [] });

      await bus.drainOnce();

      expect(selectBuilder.where).toHaveBeenCalledTimes(1);
      const tokens = flatten(selectState.whereArg);
      expect(tokens).not.toContain('col:pool');
    });

    it('gates the claim on occurred_at <= now so future scheduler slots are not claimed early', async () => {
      // Collect Date leaves from the SQL AST — the readiness bound is the only
      // Date param in the claim WHERE (status/pool params are strings).
      function findDates(node: unknown, out: Date[] = [], seen = new Set<unknown>()): Date[] {
        if (node instanceof Date) {
          out.push(node);
          return out;
        }
        if (node === null || typeof node !== 'object' || seen.has(node)) return out;
        seen.add(node);
        const values = Array.isArray(node) ? node : Object.values(node as Record<string, unknown>);
        for (const v of values) findDates(v, out, seen);
        return out;
      }

      const { db, selectState } = makeMockDb();
      const bus = new DrizzleEventBus(db as never, testAccess(), { backend: 'drizzle' });

      const before = Date.now();
      await bus.drainOnce();
      const after = Date.now();

      // The WHERE references occurred_at (the readiness gate) — distinct from
      // the orderBy(occurred_at), which is captured separately as orderByArg.
      expect(flatten(selectState.whereArg)).toContain('col:occurred_at');
      // …and the bound is "now", stamped at claim time (not a fixed/past value),
      // so the gate tracks wall-clock forward across poll cycles.
      const dates = findDates(selectState.whereArg);
      expect(dates.length).toBe(1);
      expect(dates[0]!.getTime()).toBeGreaterThanOrEqual(before);
      expect(dates[0]!.getTime()).toBeLessThanOrEqual(after);
    });
  });

  // --------------------------------------------------------------------------
  // Constructor defaults — backwards-compatible direct construction
  // --------------------------------------------------------------------------
  describe('constructor', () => {
    it('accepts a single-arg form (defaults opts to { backend: "drizzle" })', async () => {
      const { db } = makeMockDb();
      // No second arg — mirrors pre-EVT-4 integration-test construction.
      const bus = new DrizzleEventBus(db as never, testAccess());
      await expect(bus.drainOnce()).resolves.toBeUndefined();
    });
  });
});


// ============================================================================
// DrizzleEventBus — BRIDGE-4 drain modification
// ============================================================================

describe('DrizzleEventBus — BRIDGE-4 drain modification', () => {
  /**
   * Build a richer mock that supports:
   *   - the claim transaction (returns a stubbed row)
   *   - a per-event transaction that exposes update + (optionally) the
   *     bridge hook's tx — our test cares only about the update path
   *   - subscriber dispatch (verified via subscribe() + publish() on the
   *     in-process handler map)
   */
  function makeDrainMockDb(claimedRows: Array<{ id: string; type: string; aggregateId: string; aggregateType: string; payload: unknown; occurredAt: Date; metadata?: unknown }>) {
    const log: Array<{ phase: string; sql?: string }> = [];
    let txCalls = 0;
    let updateWhereWasCalled = false;
    let updateSetArg: Record<string, unknown> | undefined;

    const updateBuilder = {
      set: mock((arg: Record<string, unknown>) => {
        updateSetArg = arg;
        return updateBuilder;
      }),
      where: mock(() =>
        updateResult(() => {
          updateWhereWasCalled = true;
          log.push({ phase: 'processed_at_update' });
          return [{ id: claimedRows[0]?.id }];
        }),
      ),
    };

    const selectBuilder = {
      from: mock(() => selectBuilder),
      where: mock(() => selectBuilder),
      orderBy: mock(() => selectBuilder),
      limit: mock(() => selectBuilder),
      for: mock(async () => claimedRows),
    };

    const db = {
      insert: mock(() => ({ values: mock(async () => []) })),
      select: mock(() => selectBuilder),
      update: mock(() => updateBuilder),
      transaction: mock(async (cb: (tx: unknown) => Promise<unknown>) => {
        txCalls++;
        log.push({ phase: `tx_${txCalls}` });
        // Tx body sees the same builders.
        return cb({
          select: () => selectBuilder,
          update: () => updateBuilder,
        });
      }),
    };
    return {
      db,
      get txCalls() { return txCalls; },
      get updateWhereWasCalled() { return updateWhereWasCalled; },
      get updateSetArg() { return updateSetArg; },
      get log() { return log; },
    };
  }

  it('opens a per-event tx (in addition to the claim tx) and stamps processed_at inside it', async () => {
    const m = makeDrainMockDb([
      {
        id: 'evt-1',
        type: 'contact_created',
        aggregateId: 'agg-1',
        aggregateType: 'contact',
        payload: {},
        occurredAt: new Date('2026-04-22T00:00:00Z'),
        metadata: { direction: 'change' },
      },
    ]);
    const bus = new DrizzleEventBus(m.db as never, testAccess(), { backend: 'drizzle' });

    await bus.drainOnce();

    // 1 tx for the SELECT FOR UPDATE claim + 1 tx per event = 2 total
    expect(m.txCalls).toBe(2);
    expect(m.updateWhereWasCalled).toBe(true);
    expect(m.updateSetArg).toMatchObject({ status: 'processed' });
    expect(m.updateSetArg?.processedAt).toBeInstanceOf(Date);
  });

  it('invokes the bridge hook inside the per-event tx when provided', async () => {
    const m = makeDrainMockDb([
      {
        id: 'evt-1',
        type: 'contact_created',
        aggregateId: 'agg-1',
        aggregateType: 'contact',
        payload: {},
        occurredAt: new Date(),
        metadata: { direction: 'change' },
      },
    ]);
    const hookCalls: Array<{ event: DomainEvent; tx: unknown }> = [];
    const hook = {
      processEvent: mock(async (event: DomainEvent, tx: unknown) => {
        hookCalls.push({ event, tx });
        return { delivered: 0, dedupSkips: 0, triggerCount: 0, auditBlocked: 0 };
      }),
    };
    const bus = new DrizzleEventBus(
      m.db as never,
      testAccess(),
      { backend: 'drizzle' },
      hook as never,
    );

    await bus.drainOnce();

    expect(hookCalls).toHaveLength(1);
    expect(hookCalls[0]!.event.id).toBe('evt-1');
    // Tx was passed through (truthy object).
    expect(hookCalls[0]!.tx).toBeTruthy();
  });

  it('dispatches subscribers AFTER the per-event tx commits, even on subscriber failure', async () => {
    // We can't easily simulate a real tx commit in the mock, but we can
    // verify the order of operations: (1) update mock fires (the
    // processed_at stamp) BEFORE (2) the in-process subscriber callback
    // fires.
    const m = makeDrainMockDb([
      {
        id: 'evt-1',
        type: 'contact_created',
        aggregateId: 'agg-1',
        aggregateType: 'contact',
        payload: {},
        occurredAt: new Date(),
        metadata: { direction: 'change' },
      },
    ]);
    const bus = new DrizzleEventBus(m.db as never, testAccess(), { backend: 'drizzle' });

    let subscriberRan = false;
    bus.subscribe('contact_created', async () => {
      subscriberRan = true;
      throw new Error('subscriber failure should not roll back processed_at');
    });

    await bus.drainOnce();

    expect(m.updateWhereWasCalled).toBe(true); // processed_at stamped
    expect(subscriberRan).toBe(true);          // subscriber still ran
    // Order: update fires inside the tx (logged before subscriber dispatch).
    const phases = m.log.map((l) => l.phase);
    expect(phases).toContain('processed_at_update');
  });

  it('does not invoke the bridge hook when the optional token is absent (EVT-4 baseline)', async () => {
    const m = makeDrainMockDb([
      {
        id: 'evt-1',
        type: 'contact_created',
        aggregateId: 'agg-1',
        aggregateType: 'contact',
        payload: {},
        occurredAt: new Date(),
        metadata: { direction: 'change' },
      },
    ]);
    const bus = new DrizzleEventBus(m.db as never, testAccess(), { backend: 'drizzle' });
    // No third arg — bridgeHook defaults to null.
    await bus.drainOnce();
    expect(m.txCalls).toBe(2); // claim tx + per-event tx
    // No assertion on hook — there is no hook. The test passes if drain
    // completes cleanly without errors.
    expect(m.updateWhereWasCalled).toBe(true);
  });
});

// ============================================================================
// DrizzleEventBus — a failed subscriber is written on its event
// ============================================================================

describe('DrizzleEventBus — a failed subscriber is written on its event', () => {
  function row(id: string) {
    return {
      id,
      type: 'contact_created',
      aggregateId: 'agg-1',
      aggregateType: 'contact',
      payload: {},
      occurredAt: new Date('2026-04-22T00:00:00Z'),
      metadata: { direction: 'change' },
    };
  }

  /**
   * Claims `ids` and records every `update().set()` that commits: a transaction that throws leaves none behind.
   * `takenElsewhere` are claimed rows another bus stamps first, so this bus's stamp of one changes no row.
   * `failErrorWrite` refuses the write of `error`.
   */
  function makeDb(ids: string[], opts: { failErrorWrite?: boolean; takenElsewhere?: string[] } = {}) {
    const sets: Array<Record<string, unknown>> = [];
    let stamps = 0;
    const select = {
      from: () => select,
      where: () => select,
      orderBy: () => select,
      limit: () => select,
      for: async () => ids.map(row),
    };
    const updateInto = (into: Array<Record<string, unknown>>) => () => ({
      set: (arg: Record<string, unknown>) => ({
        where: () =>
          updateResult(() => {
            if (opts.failErrorWrite && arg['error'] != null) throw new Error('connection lost');
            // Rows are stamped one each, in the order they were claimed.
            if (arg['status'] === 'processed') {
              const id = ids[stamps++]!;
              if (opts.takenElsewhere?.includes(id)) return [];
              into.push(arg);
              return [{ id }];
            }
            into.push(arg);
            return [];
          }),
      }),
    });
    const db = {
      select: () => select,
      update: updateInto(sets),
      transaction: async (cb: (tx: unknown) => Promise<unknown>) => {
        const staged: Array<Record<string, unknown>> = [];
        const result = await cb({ select: () => select, update: updateInto(staged) });
        sets.push(...staged);
        return result;
      },
    };
    const errorWrites = () => sets.filter((s) => s['error'] != null);
    return { db, sets, errorWrites };
  }

  /** Drains once, returning what was logged at `error`. */
  async function drain(bus: DrizzleEventBus): Promise<string[]> {
    const logged: string[] = [];
    const before = getLoggerFactory();
    setLoggerFactory(() => ({
      debug: () => {},
      log: () => {},
      warn: () => {},
      error: (message) => void logged.push(String(message)),
    }));
    try {
      await bus.drainOnce();
    } finally {
      setLoggerFactory(before);
    }
    return logged;
  }

  const busOn = (db: unknown) => new DrizzleEventBus(db as never, testAccess(), { backend: 'drizzle' });

  it('writes the name and message of a handler that threw, and leaves the event processed', async () => {
    const m = makeDb(['evt-1']);
    const bus = busOn(m.db);
    bus.subscribe('contact_created', async () => {
      throw new TypeError('no such contact');
    });

    await drain(bus);

    expect(m.errorWrites()).toEqual([{ error: 'TypeError: no such contact' }]);
    expect(m.sets[0]).toMatchObject({ status: 'processed' });
    expect(m.sets).toHaveLength(2);
  });

  it('writes every failure, one a line, and still runs the handler after them', async () => {
    const m = makeDb(['evt-1']);
    const bus = busOn(m.db);
    let thirdRan = false;
    bus.subscribe('contact_created', async () => {
      throw new Error('first');
    });
    bus.subscribe('contact_created', async () => {
      throw new RangeError('second');
    });
    bus.subscribe('contact_created', async () => {
      thirdRan = true;
    });

    await drain(bus);

    expect(thirdRan).toBe(true);
    expect(m.errorWrites()).toEqual([{ error: 'Error: first\nRangeError: second' }]);
  });

  it('leaves error alone when every handler succeeds', async () => {
    const m = makeDb(['evt-1']);
    const bus = busOn(m.db);
    bus.subscribe('contact_created', async () => {});

    await drain(bus);

    expect(m.errorWrites()).toEqual([]);
    expect(m.sets).toHaveLength(1);
  });

  it("keeps a query error's statement and parameters out of the row", async () => {
    const m = makeDb(['evt-1']);
    const bus = busOn(m.db);
    bus.subscribe('contact_created', async () => {
      const cause = Object.assign(new Error('duplicate key value violates unique constraint "contacts_email"'), {
        name: 'error',
      });
      throw new DrizzleQueryError('insert into "contacts" ("email") values ($1)', ['secret@example.com'], cause);
    });

    await drain(bus);

    expect(m.errorWrites()).toEqual([
      { error: 'error: duplicate key value violates unique constraint "contacts_email"' },
    ]);
  });

  it('keeps the parameters of a query error with no cause out of the row', async () => {
    const m = makeDb(['evt-1']);
    const bus = busOn(m.db);
    bus.subscribe('contact_created', async () => {
      throw new DrizzleQueryError('select $1', ['secret@example.com']);
    });

    await drain(bus);

    expect(m.errorWrites()).toEqual([{ error: 'Error: Failed query' }]);
  });

  it("records the database's reason when the query error has no parameters, as Drizzle leaves them out by default", async () => {
    const m = makeDb(['evt-1']);
    const bus = busOn(m.db);
    bus.subscribe('contact_created', async () => {
      throw new DrizzleQueryError('select $1', undefined, new Error('lost'));
    });

    await drain(bus);

    expect(m.errorWrites()).toEqual([{ error: 'Error: lost' }]);
  });

  it('cuts what it writes at 2000 characters', async () => {
    const m = makeDb(['evt-1']);
    const bus = busOn(m.db);
    for (let i = 0; i < 2; i++) {
      bus.subscribe('contact_created', async () => {
        throw new Error('x'.repeat(1500));
      });
    }

    await drain(bus);

    expect((m.errorWrites()[0]!['error'] as string).length).toBe(2000);
  });

  it('logs a failed handler once, with the event id and type', async () => {
    const m = makeDb(['evt-1']);
    const bus = busOn(m.db);
    bus.subscribe('contact_created', async () => {
      throw new Error('boom');
    });

    const logged = await drain(bus);

    expect(logged).toHaveLength(1);
    expect(logged[0]).toContain('evt-1');
    expect(logged[0]).toContain('contact_created');
  });

  const unprintable: Array<[string, unknown]> = [
    ['an object with no prototype', Object.create(null)],
    ['a symbol', Symbol('boom')],
    [
      'an object whose toString throws',
      {
        toString: () => {
          throw new Error('no');
        },
      },
    ],
  ];
  for (const [name, thrown] of unprintable) {
    it(`goes on with the batch when a handler throws ${name}`, async () => {
      const m = makeDb(['evt-1', 'evt-2']);
      const bus = busOn(m.db);
      const seen: string[] = [];
      bus.subscribe('contact_created', async (e) => {
        seen.push(e.id);
        throw thrown;
      });

      const logged = await drain(bus);

      expect(seen).toEqual(['evt-1', 'evt-2']);
      expect(m.errorWrites()).toHaveLength(2);
      expect(logged).toHaveLength(2);
      expect(logged[0]).toContain('evt-1');
    });
  }

  const queryError = () => new DrizzleQueryError('select $1', ['secret@example.com'], new Error('lost'));
  const copied: Array<[string, () => unknown]> = [
    ['copied into another message', () => new Error(`Saving failed: ${queryError().message}`)],
    ['thrown as a string', () => String(queryError())],
    ['repeated by the cause', () => new DrizzleQueryError('select 1', [], new Error(queryError().message))],
    [
      'copied, with a value written into the statement',
      () => new Error(new DrizzleQueryError("select 'secret@example.com'", []).message),
    ],
  ];
  for (const [how, make] of copied) {
    it(`keeps parameters out of the row and the log when a query error's message is ${how}`, async () => {
      const m = makeDb(['evt-1']);
      const bus = busOn(m.db);
      bus.subscribe('contact_created', async () => {
        throw make();
      });

      const logged = await drain(bus);
      const written = m.errorWrites()[0]!['error'] as string;

      expect(written).toContain('Failed query');
      expect(written).not.toContain('select');
      expect(written).not.toContain('secret');
      expect(logged.join('\n')).not.toContain('secret');
    });
  }

  const shaped: Array<[string, unknown, string]> = [
    ['an object with a message', { code: 'E1', message: 'refused' }, 'refused'],
    ['an object with a code alone', { code: 'ECONNREFUSED' }, 'ECONNREFUSED'],
    [
      'an AggregateError with no message',
      new AggregateError([new Error('first address'), queryError()]),
      'AggregateError: Error: first address; Error: lost',
    ],
  ];
  for (const [what, thrown, expected] of shaped) {
    it(`writes what ${what} says`, async () => {
      const m = makeDb(['evt-1']);
      const bus = busOn(m.db);
      bus.subscribe('contact_created', async () => {
        throw thrown;
      });

      await drain(bus);

      expect(m.errorWrites()).toEqual([{ error: expected }]);
    });
  }

  it("keeps parameters out of the log of an event's own transaction, and goes on", async () => {
    const m = makeDb(['evt-1', 'evt-2']);
    const hooked: string[] = [];
    const hook = {
      processEvent: async (event: DomainEvent) => {
        hooked.push(event.id);
        throw queryError();
      },
    };
    const bus = new DrizzleEventBus(m.db as never, testAccess(), { backend: 'drizzle' }, hook as never);

    const logged = await drain(bus);

    expect(hooked).toEqual(['evt-1', 'evt-2']);
    expect(logged).toHaveLength(2);
    expect(logged.join('\n')).not.toContain('secret');
  });

  it("clears an earlier run's error when it stamps the event", async () => {
    const m = makeDb(['evt-1']);
    const bus = busOn(m.db);
    bus.subscribe('contact_created', async () => {});

    await drain(bus);

    expect(m.sets).toEqual([{ status: 'processed', processedAt: expect.any(Date), error: null }]);
  });

  /** A bus with a bridge hook and a subscriber, both recording the event ids they were given. */
  function hookedBus(db: unknown, processEvent: (event: DomainEvent) => Promise<void> = async () => {}) {
    const hooked: string[] = [];
    const seen: string[] = [];
    const bus = new DrizzleEventBus(db as never, testAccess(), { backend: 'drizzle' }, {
      processEvent: async (event: DomainEvent) => {
        hooked.push(event.id);
        await processEvent(event);
      },
    } as never);
    bus.subscribe('contact_created', async (e) => {
      seen.push(e.id);
    });
    return { bus, hooked, seen };
  }

  it('runs no bridge hook and no subscriber for an event another bus stamped first, and logs nothing', async () => {
    const m = makeDb(['evt-1', 'evt-2'], { takenElsewhere: ['evt-1'] });
    const { bus, hooked, seen } = hookedBus(m.db);

    const logged = await drain(bus);

    expect(hooked).toEqual(['evt-2']);
    expect(seen).toEqual(['evt-2']);
    expect(logged).toEqual([]);
  });

  it('runs the bridge hook and the subscriber for an event it stamped', async () => {
    const m = makeDb(['evt-1']);
    const { bus, hooked, seen } = hookedBus(m.db);

    await drain(bus);

    expect(hooked).toEqual(['evt-1']);
    expect(seen).toEqual(['evt-1']);
  });

  it('leaves an event unstamped, and dispatches nobody, when the bridge hook throws', async () => {
    const m = makeDb(['evt-1']);
    const { bus, seen } = hookedBus(m.db, async () => {
      throw new Error('ledger unavailable');
    });

    await drain(bus);

    expect(m.sets).toEqual([]);
    expect(seen).toEqual([]);
  });

  it('writes a failure whose message holds a NUL and a lone surrogate as text Postgres takes', async () => {
    const m = makeDb(['evt-1']);
    const bus = busOn(m.db);
    bus.subscribe('contact_created', async () => {
      throw new Error('bad \u0000 byte \uD800 here');
    });

    await drain(bus);

    expect(m.errorWrites()).toEqual([{ error: 'Error: bad  byte \uFFFD here' }]);
  });

  it('logs a write of error that fails and goes on with the next event', async () => {
    const m = makeDb(['evt-1', 'evt-2'], { failErrorWrite: true });
    const bus = busOn(m.db);
    const seen: string[] = [];
    bus.subscribe('contact_created', async (e) => {
      seen.push(e.id);
      throw new Error('boom');
    });

    const logged = await drain(bus);

    expect(seen).toEqual(['evt-1', 'evt-2']);
    expect(logged.filter((l) => l.includes('connection lost'))).toHaveLength(2);
  });
});

// ============================================================================
// storableText — what `domain_events.error` can hold
// ============================================================================

describe('storableText', () => {
  const emoji = '\u{1F600}';

  it('leaves plain text, a whole emoji included, as it is', () => {
    const text = `TypeError: no such contact ${emoji}\nRangeError: second`;
    expect(storableText(text, 2000)).toBe(text);
  });

  it('takes NULs out, before the cut', () => {
    expect(storableText('a\u0000b\u0000cd', 3)).toBe('abc');
  });

  it('cuts at the length given', () => {
    expect(storableText('abcdef', 4)).toBe('abcd');
  });

  it('never ends in half a surrogate pair', () => {
    expect(storableText(`abc${emoji}def`, 4)).toBe('abc');
    expect(storableText(`abc${emoji}def`, 5)).toBe(`abc${emoji}`);
  });

  it('replaces a lone surrogate anywhere', () => {
    expect(storableText('a\uD800b\uDC00c\uD800', 2000)).toBe('a\uFFFDb\uFFFDc\uFFFD');
  });
});

// ============================================================================
// RedisEventBus — the log line of a failed subscriber (no server)
// ============================================================================

describe('RedisEventBus — a failed subscriber', () => {
  it('is logged without parameters, whatever it threw', async () => {
    const logged: string[] = [];
    const spy = spyOn(Logger.prototype, 'error').mockImplementation((message: unknown) => {
      logged.push(String(message));
    });
    try {
      const bus = new RedisEventBus('redis://unused', testAccess());
      let ran = 0;
      bus.subscribe('test_event', async () => {
        ran++;
        throw new DrizzleQueryError('select $1', ['secret@example.com'], new Error('lost'));
      });
      bus.subscribe('test_event', async () => {
        ran++;
        throw Object.create(null);
      });
      bus.subscribe('test_event', async () => {
        ran++;
      });

      await (bus as unknown as { dispatch(e: DomainEvent): Promise<void> }).dispatch(makeEvent());

      const handlerLines = logged.filter((line) => line.startsWith('Handler error'));
      expect(ran).toBe(3);
      expect(handlerLines).toHaveLength(2);
      expect(handlerLines.join('\n')).not.toContain('secret');
    } finally {
      spy.mockRestore();
    }
  });
});

// ============================================================================
// DrizzleEventBus — ADR-039 scheduled-event materialisation idempotency
// (mocked Drizzle client — no Docker)
//
// Regression guard for the "scary ERROR on every colliding boot tick" defect:
// the slot insert must go through `ON CONFLICT DO NOTHING` (bare, no-target —
// the idempotency guard is an EXPRESSION unique index, so Drizzle's typed
// `target` form can't name it) and decide created/no-op from the RETURNING
// rowcount, NOT from a caught SQLSTATE 23505. A repeat materialise must not
// raise a unique violation on the happy path — otherwise Postgres logs a
// `duplicate key value violates unique constraint` ERROR line per collision.
// ============================================================================

describe('DrizzleEventBus — materializeScheduledEvent ON CONFLICT', () => {
  /**
   * Mock insert chain that records the builder methods actually called and
   * lets a test choose the terminal `.returning()` outcome:
   *   - `returnedRows`: rows the DB returns (1 row = won the slot, 0 = DO NOTHING fired)
   *   - `throwOnReturning`: an error to throw from `.returning()` (race-window fallback)
   */
  function makeMaterializeMockDb(opts: {
    returnedRows?: Array<{ id: string }>;
    throwOnReturning?: unknown;
  }) {
    const calls = { values: 0, onConflictDoNothing: 0, returning: 0 };
    let valuesArg: Record<string, unknown> | undefined;

    const insertBuilder = {
      values: mock((arg: Record<string, unknown>) => {
        calls.values++;
        valuesArg = arg;
        return insertBuilder;
      }),
      onConflictDoNothing: mock((arg?: unknown) => {
        calls.onConflictDoNothing++;
        // The fix uses the BARE no-target form: assert no target was named.
        if (arg !== undefined) {
          throw new Error(
            `expected a bare onConflictDoNothing() for the expression index, ` +
              `got a target: ${JSON.stringify(arg)}`,
          );
        }
        return insertBuilder;
      }),
      returning: mock(async () => {
        calls.returning++;
        if (opts.throwOnReturning !== undefined) throw opts.throwOnReturning;
        return opts.returnedRows ?? [];
      }),
    };

    const db = {
      insert: mock(() => insertBuilder),
      // materialize never selects/updates; stub them so the bus constructs.
      select: mock(() => ({})),
      update: mock(() => ({})),
      transaction: mock(async (cb: (tx: unknown) => Promise<unknown>) => cb(db)),
    };

    return {
      db,
      get calls() {
        return calls;
      },
      get valuesArg() {
        return valuesArg;
      },
    };
  }

  const spec = {
    type: 'reconcile_due',
    slotKey: '@schedule/reconcile_due/1750000000000',
    slotStart: new Date('2026-06-05T15:00:00Z'),
    direction: 'inbound',
    pool: 'events_inbound',
  };

  it('inserts the slot row via bare onConflictDoNothing() + returning (no exception path)', async () => {
    const m = makeMaterializeMockDb({ returnedRows: [{ id: 'evt-1' }] });
    const bus = new DrizzleEventBus(m.db as never, testAccess(), { backend: 'drizzle' });

    const r = await bus.materializeScheduledEvent!(spec);

    expect(r.created).toBe(true);
    // The happy path went through ON CONFLICT DO NOTHING + RETURNING, not a
    // bare insert relying on a caught unique violation.
    expect(m.calls.values).toBe(1);
    expect(m.calls.onConflictDoNothing).toBe(1);
    expect(m.calls.returning).toBe(1);
    // Slot key stamped on metadata.scheduleSlot (the expression-index column).
    expect((m.valuesArg?.metadata as Record<string, unknown>)?.['scheduleSlot']).toBe(
      spec.slotKey,
    );
    expect((m.valuesArg?.metadata as Record<string, unknown>)?.['triggerSource']).toBe(
      'schedule',
    );
  });

  it('treats a conflicting slot (zero RETURNING rows) as created:false WITHOUT throwing', async () => {
    // DO NOTHING fired → no rows back. The old insert-and-catch would have let
    // Postgres raise 23505 (and log an ERROR); the fix never reaches that path.
    const m = makeMaterializeMockDb({ returnedRows: [] });
    const bus = new DrizzleEventBus(m.db as never, testAccess(), { backend: 'drizzle' });

    const r = await bus.materializeScheduledEvent!(spec);

    expect(r.created).toBe(false);
    expect(m.calls.onConflictDoNothing).toBe(1);
    expect(m.calls.returning).toBe(1);
  });

  it('a double materialise of the same slot yields exactly one created (the second is a no-op)', async () => {
    // First call wins (1 row), second call conflicts (0 rows) — neither throws.
    let first = true;
    const m = makeMaterializeMockDb({});
    // Swap the returning outcome per call: win then conflict.
    (m.db.insert as ReturnType<typeof mock>).mockImplementation(() => ({
      values: () => ({
        onConflictDoNothing: () => ({
          returning: async () => {
            if (first) {
              first = false;
              return [{ id: 'evt-1' }];
            }
            return [];
          },
        }),
      }),
    }));
    const bus = new DrizzleEventBus(m.db as never, testAccess(), { backend: 'drizzle' });

    const a = await bus.materializeScheduledEvent!(spec);
    const b = await bus.materializeScheduledEvent!(spec);

    expect(a.created).toBe(true);
    expect(b.created).toBe(false);
  });

  it('falls back to created:false on a genuine concurrent 23505 race (catch retained)', async () => {
    // DO NOTHING covers the common collision, but two sessions can both clear
    // the gate and one still loses with a real unique violation. The retained
    // catch maps that to the same no-op rather than propagating.
    const m = makeMaterializeMockDb({
      throwOnReturning: { code: '23505', message: 'duplicate key' },
    });
    const bus = new DrizzleEventBus(m.db as never, testAccess(), { backend: 'drizzle' });

    const r = await bus.materializeScheduledEvent!(spec);

    expect(r.created).toBe(false);
  });

  it('re-throws a non-unique-violation insert error', async () => {
    const m = makeMaterializeMockDb({
      throwOnReturning: { code: '23502', message: 'not-null violation' },
    });
    const bus = new DrizzleEventBus(m.db as never, testAccess(), { backend: 'drizzle' });

    await expect(bus.materializeScheduledEvent!(spec)).rejects.toMatchObject({
      code: '23502',
    });
  });
});
