/**
 * What the lifecycle and change events hold (`runtime/base-classes/lifecycle-events.ts`). Who publishes them, and on which
 * transaction, is `BaseService`'s: `base-service-writes.spec.ts`.
 */
import { describe, it, expect } from 'bun:test';

import { testAccess } from '../../../../runtime/access/testing';
import {
  buildLifecycleEvent,
  buildChangeEvents,
  entitySnapshot,
} from '../../../../runtime/base-classes/lifecycle-events';
import { MemoryEventBus } from '../../../../runtime/subsystems/events/event-bus.memory-backend';

describe('event builders — AUDIT tier stamping', () => {
  it('buildLifecycleEvent stamps tier:audit (constraint-legal: no pool/direction)', () => {
    const ev = buildLifecycleEvent('widget', 'created', 'agg-1', { name: 'x' });
    expect(ev.type).toBe('widget.created');
    expect(ev.metadata?.['tier']).toBe('audit');
    expect(ev.metadata?.['category']).toBe('lifecycle');
    // Audit branch of the CHECK: pool/direction must be absent (→ NULL).
    expect(ev.metadata?.['pool']).toBeUndefined();
    expect(ev.metadata?.['direction']).toBeUndefined();
  });

  it('buildChangeEvents stamps tier:audit on every change event', () => {
    const events = buildChangeEvents('widget', 'agg-1', [
      { field: 'name', oldValue: 'a', newValue: 'b' },
      { field: 'size', oldValue: 1, newValue: 2 },
    ]);
    expect(events).toHaveLength(2);
    for (const ev of events) {
      expect(ev.type).toBe('widget.field_changed');
      expect(ev.metadata?.['tier']).toBe('audit');
      expect(ev.metadata?.['category']).toBe('change');
      expect(ev.metadata?.['pool']).toBeUndefined();
      expect(ev.metadata?.['direction']).toBeUndefined();
    }
  });

  // `domain_events_tier_routing_check` refuses a row whose tier and routing disagree, and a refused event now fails the
  // write (LAYER-3). The memory bus mirrors that check.
  it('a bus that enforces the tier-routing invariant takes them', async () => {
    const bus = new MemoryEventBus(testAccess());
    const events = [
      buildLifecycleEvent('widget', 'updated', 'agg-1'),
      ...buildChangeEvents('widget', 'agg-1', [{ field: 'name', oldValue: 'a', newValue: 'b' }]),
    ];
    await bus.publishMany(events);
    expect(bus.publishedEvents.map((e) => e.type)).toEqual(['widget.updated', 'widget.field_changed']);
    await expect(
      bus.publish({ ...events[0]!, metadata: { ...events[0]!.metadata, pool: 'events_change' } }),
    ).rejects.toThrow(/tier='audit'/);
  });
});

describe('the columns an event leaves out', () => {
  it('has neither of the columns of a delete in a snapshot (SYNC-DELETE-1)', () => {
    const row = { id: 'a', name: 'n', deletedAt: null, deletedAtSource: null, createdAt: new Date(), updatedAt: new Date() };
    expect(entitySnapshot(row, () => false)).toEqual({ name: 'n' });
  });
});
