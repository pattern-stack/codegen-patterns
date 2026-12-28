/**
 * The events `BaseService` records about a write (LAYER-3): what they hold, and nothing about when. The service
 * publishes them on the write's own transaction, so a write and its events commit together or not at all.
 *
 *   - LIFECYCLE events (`contact.created`) carry a snapshot of the row; a delete carries none.
 *   - CHANGE events (`contact.field_changed`) carry one field's old and new value.
 *   - Neither carries an encrypted column (`./encrypted`).
 *
 * They are the audit trail: every write through a service with a bus installed, unless the entity says
 * `generate: { lifecycle_events: false }`. An entity's typed events (`emits:`) are beside them, not instead of them.
 */

import { randomUUID } from 'crypto';
import type { DomainEvent } from '../subsystems/events/event-bus.protocol';

// ============================================================================
// Event categories (subset of pattern-stack's EventCategory)
// ============================================================================

export type EventCategory = 'lifecycle' | 'change';

// ============================================================================
// Helpers
// ============================================================================

/** System fields excluded from entity snapshots and change diffs, but for one the entity declares itself (`declared`). */
const SYSTEM_FIELDS = new Set([
	'id',
	'createdAt',
	'updatedAt',
	'deletedAt',
	'deletedAtSource',
]);

/**
 * Snapshot an entity's field values, excluding system fields and the encrypted columns: an event is stored, and goes to
 * everything that listens. Changes are the difference of two snapshots, so there is none for such a column either.
 * Mirrors pattern-stack's `_get_entity_snapshot()`.
 */
export function entitySnapshot(
	entity: Record<string, unknown>,
	isEncrypted: (key: string) => boolean,
	declared?: ReadonlySet<string>,
): Record<string, unknown> {
	const snap: Record<string, unknown> = {};
	for (const [key, value] of Object.entries(entity)) {
		if ((!SYSTEM_FIELDS.has(key) || declared?.has(key)) && !isEncrypted(key)) {
			snap[key] = value;
		}
	}
	return snap;
}

/**
 * Diff two entity snapshots, returning per-field old/new pairs.
 * Only includes fields that actually changed.
 */
export function diffSnapshots(
	before: Record<string, unknown>,
	after: Record<string, unknown>,
	declared?: ReadonlySet<string>,
): Array<{ field: string; oldValue: unknown; newValue: unknown }> {
	const changes: Array<{ field: string; oldValue: unknown; newValue: unknown }> = [];
	const allKeys = new Set([...Object.keys(before), ...Object.keys(after)]);

	for (const key of allKeys) {
		if (SYSTEM_FIELDS.has(key) && !declared?.has(key)) continue;
		const oldVal = before[key];
		const newVal = after[key];
		// Simple equality — good enough for primitives and nulls.
		// For deep objects, JSON.stringify comparison.
		if (oldVal !== newVal && JSON.stringify(oldVal) !== JSON.stringify(newVal)) {
			changes.push({ field: key, oldValue: oldVal, newValue: newVal });
		}
	}

	return changes;
}

/**
 * The changes of a row with custom fields (FIELDS-2): its columns', then one for each field that changed, as
 * `fields.<key>`, `null` where it had or has no value. The row before holds `fields` only when the update sent some;
 * without them there is nothing to compare, and nothing changed.
 */
export function diffWithCustomFields(
	{ fields: oldFields, ...before }: Record<string, unknown>,
	{ fields: newFields, ...after }: Record<string, unknown>,
	declared?: ReadonlySet<string>,
): Array<{ field: string; oldValue: unknown; newValue: unknown }> {
	const changes = diffSnapshots(before, after, declared);
	if (oldFields === undefined || newFields === undefined) return changes;
	const [old, now] = [oldFields, newFields] as [Record<string, unknown>, Record<string, unknown>];
	for (const key of [...new Set([...Object.keys(old), ...Object.keys(now)])].sort()) {
		const [oldValue, newValue] = [old[key] ?? null, now[key] ?? null];
		if (JSON.stringify(oldValue) !== JSON.stringify(newValue)) changes.push({ field: `fields.${key}`, oldValue, newValue });
	}
	return changes;
}

// ============================================================================
// Event builders
// ============================================================================

export function buildLifecycleEvent(
	entityName: string,
	action: 'created' | 'updated' | 'deleted',
	entityId: string,
	snapshot?: Record<string, unknown>,
): DomainEvent {
	return {
		id: randomUUID(),
		type: `${entityName}.${action}`,
		aggregateId: entityId,
		aggregateType: entityName,
		payload: snapshot ? { snapshot } : {},
		occurredAt: new Date(),
		// AUDIT tier: lifecycle/change events are untyped audit-trail records —
		// never bridge-routed, no pool/direction. The `domain_events`
		// `domain_events_tier_routing_check` CHECK requires `tier='audit' ⇔
		// (pool IS NULL AND direction IS NULL)`; the DEFAULT `tier='domain'`
		// (applied by toInsertValues when absent) requires non-null routing
		// fields, so an un-tiered lifecycle row violates the constraint and the
		// INSERT, and the write with it, is rejected. Stamp `tier:'audit'` so
		// these rows land (and surface under the observability viewer's
		// audit-tier toggle). The bridge guard keeps audit-tier events out of
		// job routing.
		metadata: { category: 'lifecycle' as EventCategory, tier: 'audit' },
	};
}

export function buildChangeEvents(
	entityName: string,
	entityId: string,
	changes: Array<{ field: string; oldValue: unknown; newValue: unknown }>,
): DomainEvent[] {
	return changes.map((c) => ({
		id: randomUUID(),
		type: `${entityName}.field_changed`,
		aggregateId: entityId,
		aggregateType: entityName,
		payload: {
			fieldName: c.field,
			oldValue: c.oldValue,
			newValue: c.newValue,
		},
		occurredAt: new Date(),
		// AUDIT tier — see buildLifecycleEvent. Change events are audit-trail
		// records; tier:'audit' satisfies the tier-routing CHECK constraint.
		metadata: { category: 'change' as EventCategory, tier: 'audit' },
	}));
}
