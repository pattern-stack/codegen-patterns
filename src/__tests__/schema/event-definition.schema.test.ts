/**
 * EventDefinitionSchema unit tests (EVT-2).
 *
 * Covers: happy paths (one per direction), refinement failures
 * (direction/aggregate/source/destination/pool cross-field), defaults
 * (retry, version, pool derivation), and fixture round-trip via parseYaml.
 */

import { describe, it, expect } from 'bun:test';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { parse as parseYaml } from 'yaml';
import {
	EventDefinitionSchema,
	RESERVED_EVENT_POOLS,
} from '../../schema/event-definition.schema';
import { EntityDefinitionSchema } from '../../schema/entity-definition.schema';

const FIXTURE_DIR = resolve(__dirname, '../../../test/fixtures/events');

// ----------------------------------------------------------------------------
// Happy paths
// ----------------------------------------------------------------------------

describe('EventDefinitionSchema — happy paths', () => {
	it('parses a valid inbound event and derives pool to events_inbound', () => {
		const result = EventDefinitionSchema.safeParse({
			type: 'stripe_payment_received',
			direction: 'inbound',
			source: 'stripe',
			payload: {
				event_id: { type: 'string' },
				amount_cents: { type: 'number' },
			},
		});
		expect(result.success).toBe(true);
		if (result.success) {
			expect(result.data.pool).toBe('events_inbound');
			expect(result.data.retry).toEqual({ attempts: 3, backoff: 'exponential' });
			expect(result.data.version).toBe(1);
		}
	});

	it('parses a valid change event and derives pool to events_change', () => {
		const result = EventDefinitionSchema.safeParse({
			type: 'contact_created',
			direction: 'change',
			aggregate: 'contact',
			payload: { contact_id: { type: 'uuid' } },
		});
		expect(result.success).toBe(true);
		if (result.success) {
			expect(result.data.pool).toBe('events_change');
		}
	});

	it('parses a valid outbound event and derives pool to events_outbound', () => {
		const result = EventDefinitionSchema.safeParse({
			type: 'webhook_outbound_contact_sync',
			direction: 'outbound',
			destination: 'crm',
			payload: { contact_id: { type: 'uuid' } },
		});
		expect(result.success).toBe(true);
		if (result.success) {
			expect(result.data.pool).toBe('events_outbound');
		}
	});

	it('parses a minimal event (no payload, no description) with defaults', () => {
		const result = EventDefinitionSchema.safeParse({
			type: 'ping',
			direction: 'inbound',
		});
		expect(result.success).toBe(true);
		if (result.success) {
			expect(result.data.payload).toEqual({});
			expect(result.data.retry).toEqual({ attempts: 3, backoff: 'exponential' });
			expect(result.data.version).toBe(1);
			expect(result.data.pool).toBe('events_inbound');
		}
	});

	it('accepts an explicit consistent pool override (change + events_change)', () => {
		const result = EventDefinitionSchema.safeParse({
			type: 'contact_created',
			direction: 'change',
			aggregate: 'contact',
			pool: 'events_change',
		});
		expect(result.success).toBe(true);
		if (result.success) {
			expect(result.data.pool).toBe('events_change');
		}
	});
});

// ----------------------------------------------------------------------------
// Fixture round-trip
// ----------------------------------------------------------------------------

describe('EventDefinitionSchema — fixture YAML round-trip', () => {
	const cases: Array<{ file: string; expectedPool: (typeof RESERVED_EVENT_POOLS)[number] }> = [
		{ file: 'stripe_payment_received.yaml', expectedPool: 'events_inbound' },
		{ file: 'contact_created.yaml', expectedPool: 'events_change' },
		{ file: 'webhook_outbound_contact_sync.yaml', expectedPool: 'events_outbound' },
	];

	for (const { file, expectedPool } of cases) {
		it(`parses fixture ${file} and derives pool ${expectedPool}`, () => {
			const content = readFileSync(resolve(FIXTURE_DIR, file), 'utf-8');
			const parsed = parseYaml(content);
			const result = EventDefinitionSchema.safeParse(parsed);
			expect(result.success).toBe(true);
			if (result.success) {
				expect(result.data.pool).toBe(expectedPool);
			}
		});
	}
});

// ----------------------------------------------------------------------------
// Refinement failures
// ----------------------------------------------------------------------------

describe('EventDefinitionSchema — refinement failures', () => {
	it.each([
		['StripePaymentReceived'],
		['1foo'],
		['foo-bar'],
	])('rejects non-snake_case type %s', (type) => {
		const result = EventDefinitionSchema.safeParse({
			type,
			direction: 'inbound',
		});
		expect(result.success).toBe(false);
		if (!result.success) {
			expect(result.error.issues.some((i) => i.path.join('.') === 'type')).toBe(true);
		}
	});

	it("rejects direction: change without aggregate", () => {
		const result = EventDefinitionSchema.safeParse({
			type: 'contact_created',
			direction: 'change',
		});
		expect(result.success).toBe(false);
		if (!result.success) {
			const issue = result.error.issues.find((i) => i.path.join('.') === 'aggregate');
			expect(issue).toBeDefined();
			expect(issue?.message).toContain("'aggregate' is required");
		}
	});

	it('rejects direction: change with source declared (strict direction gating)', () => {
		const result = EventDefinitionSchema.safeParse({
			type: 'contact_created',
			direction: 'change',
			aggregate: 'contact',
			source: 'crm',
		});
		expect(result.success).toBe(false);
		if (!result.success) {
			const issue = result.error.issues.find((i) => i.path.join('.') === 'source');
			expect(issue).toBeDefined();
			expect(issue?.message).toContain("'source' is only valid when direction is 'inbound'");
		}
	});

	it('rejects direction: inbound with destination declared (strict direction gating)', () => {
		const result = EventDefinitionSchema.safeParse({
			type: 'stripe_payment_received',
			direction: 'inbound',
			destination: 'crm',
		});
		expect(result.success).toBe(false);
		if (!result.success) {
			const issue = result.error.issues.find((i) => i.path.join('.') === 'destination');
			expect(issue).toBeDefined();
			expect(issue?.message).toContain("'destination' is only valid when direction is 'outbound'");
		}
	});

	it('rejects inconsistent pool override with derivation hint in message', () => {
		const result = EventDefinitionSchema.safeParse({
			type: 'contact_created',
			direction: 'change',
			aggregate: 'contact',
			pool: 'events_inbound',
		});
		expect(result.success).toBe(false);
		if (!result.success) {
			const issue = result.error.issues.find((i) => i.path.join('.') === 'pool');
			expect(issue).toBeDefined();
			expect(issue?.message).toContain("inconsistent with direction 'change'");
			expect(issue?.message).toContain("expected 'events_change'");
		}
	});

	it('rejects unknown direction values', () => {
		const result = EventDefinitionSchema.safeParse({
			type: 'contact_created',
			direction: 'sideways',
		});
		expect(result.success).toBe(false);
		if (!result.success) {
			expect(
				result.error.issues.some((i) => i.path.join('.') === 'direction'),
			).toBe(true);
		}
	});

	it.each([['integer'], ['timestamp']])(
		'rejects unknown payload field type %s',
		(badType) => {
			const result = EventDefinitionSchema.safeParse({
				type: 'contact_created',
				direction: 'change',
				aggregate: 'contact',
				payload: { foo: { type: badType } },
			});
			expect(result.success).toBe(false);
			if (!result.success) {
				expect(
					result.error.issues.some((i) => i.path.includes('payload')),
				).toBe(true);
			}
		},
	);

	it('rejects unknown top-level keys via .strict()', () => {
		const result = EventDefinitionSchema.safeParse({
			type: 'contact_created',
			direction: 'change',
			aggregate: 'contact',
			priority: 'high',
		});
		expect(result.success).toBe(false);
	});

	it('rejects non-snake_case payload key (contactId)', () => {
		const result = EventDefinitionSchema.safeParse({
			type: 'contact_created',
			direction: 'change',
			aggregate: 'contact',
			payload: { contactId: { type: 'uuid' } },
		});
		expect(result.success).toBe(false);
		if (!result.success) {
			expect(
				result.error.issues.some((i) => i.path.some((p) => p === 'contactId')),
			).toBe(true);
		}
	});

	it('rejects retry.attempts < 0', () => {
		const result = EventDefinitionSchema.safeParse({
			type: 'contact_created',
			direction: 'change',
			aggregate: 'contact',
			retry: { attempts: -1, backoff: 'linear' },
		});
		expect(result.success).toBe(false);
		if (!result.success) {
			expect(
				result.error.issues.some((i) => i.path.join('.') === 'retry.attempts'),
			).toBe(true);
		}
	});

	it('rejects retry.backoff not in enum', () => {
		const result = EventDefinitionSchema.safeParse({
			type: 'contact_created',
			direction: 'change',
			aggregate: 'contact',
			retry: { attempts: 1, backoff: 'foo' },
		});
		expect(result.success).toBe(false);
		if (!result.success) {
			expect(
				result.error.issues.some((i) => i.path.join('.') === 'retry.backoff'),
			).toBe(true);
		}
	});
});

// ----------------------------------------------------------------------------
// Defaults + transform
// ----------------------------------------------------------------------------

describe('EventDefinitionSchema — defaults and transform', () => {
	it('applies retry default when omitted', () => {
		const result = EventDefinitionSchema.safeParse({
			type: 'ping',
			direction: 'inbound',
		});
		expect(result.success).toBe(true);
		if (result.success) {
			expect(result.data.retry).toEqual({ attempts: 3, backoff: 'exponential' });
		}
	});

	it('applies version default when omitted', () => {
		const result = EventDefinitionSchema.safeParse({
			type: 'ping',
			direction: 'inbound',
		});
		expect(result.success).toBe(true);
		if (result.success) {
			expect(result.data.version).toBe(1);
		}
	});

	it('derives pool from direction when omitted', () => {
		for (const [direction, pool] of [
			['inbound', 'events_inbound'],
			['change', 'events_change'],
			['outbound', 'events_outbound'],
		] as const) {
			const input: Record<string, unknown> = { type: 'foo', direction };
			if (direction === 'change') input.aggregate = 'contact';
			const result = EventDefinitionSchema.safeParse(input);
			expect(result.success).toBe(true);
			if (result.success) {
				expect(result.data.pool).toBe(pool);
			}
		}
	});

	it('defaults payload to empty object when omitted', () => {
		const result = EventDefinitionSchema.safeParse({
			type: 'ping',
			direction: 'inbound',
		});
		expect(result.success).toBe(true);
		if (result.success) {
			expect(result.data.payload).toEqual({});
		}
	});

	it('defaults payload field nullable to false when omitted', () => {
		const result = EventDefinitionSchema.safeParse({
			type: 'contact_created',
			direction: 'change',
			aggregate: 'contact',
			payload: { contact_id: { type: 'uuid' } },
		});
		expect(result.success).toBe(true);
		if (result.success) {
			expect(result.data.payload.contact_id?.nullable).toBe(false);
		}
	});
});

// ----------------------------------------------------------------------------
// Trigger-catalog metadata
// ----------------------------------------------------------------------------

describe('EventDefinitionSchema — trigger catalog metadata', () => {
	it('parses a change event with a trigger block and preserves it', () => {
		const result = EventDefinitionSchema.safeParse({
			type: 'email_created',
			direction: 'change',
			aggregate: 'email',
			payload: { subject: { type: 'string', nullable: true } },
			trigger: {
				surface: 'Mail',
				label: 'Email received',
				fields: ['subject', 'from_email'],
			},
		});
		expect(result.success).toBe(true);
		if (result.success) {
			expect(result.data.trigger).toEqual({
				surface: 'Mail',
				label: 'Email received',
				fields: ['subject', 'from_email'],
			});
		}
	});

	it('defaults trigger.fields to [] when omitted', () => {
		const result = EventDefinitionSchema.safeParse({
			type: 'email_created',
			direction: 'change',
			aggregate: 'email',
			trigger: { surface: 'Mail' },
		});
		expect(result.success).toBe(true);
		if (result.success) {
			expect(result.data.trigger).toEqual({ surface: 'Mail', fields: [] });
		}
	});

	it('leaves trigger undefined when not declared (opt-in, not inferred)', () => {
		const result = EventDefinitionSchema.safeParse({
			type: 'email_edited',
			direction: 'change',
			aggregate: 'email',
		});
		expect(result.success).toBe(true);
		if (result.success) {
			expect(result.data.trigger).toBeUndefined();
		}
	});

	it('rejects a trigger block with an unknown key (.strict())', () => {
		const result = EventDefinitionSchema.safeParse({
			type: 'email_created',
			direction: 'change',
			aggregate: 'email',
			trigger: { surface: 'Mail', bogus: true },
		});
		expect(result.success).toBe(false);
	});

	it('rejects a trigger block missing the required surface', () => {
		const result = EventDefinitionSchema.safeParse({
			type: 'email_created',
			direction: 'change',
			aggregate: 'email',
			trigger: { fields: ['subject'] },
		});
		expect(result.success).toBe(false);
	});

	it('rejects trigger.fields entries that are not snake_case', () => {
		const result = EventDefinitionSchema.safeParse({
			type: 'email_created',
			direction: 'change',
			aggregate: 'email',
			trigger: { surface: 'Mail', fields: ['fromEmail'] },
		});
		expect(result.success).toBe(false);
	});
});

// ----------------------------------------------------------------------------
// Tier (AUDIT-1)
// ----------------------------------------------------------------------------

describe('EventDefinitionSchema — tier', () => {
	it('parses an audit event (no direction, no pool) and leaves pool/direction undefined', () => {
		const result = EventDefinitionSchema.safeParse({
			type: 'crm_sync_started',
			tier: 'audit',
			payload: {},
		});
		expect(result.success).toBe(true);
		if (result.success) {
			expect(result.data.tier).toBe('audit');
			expect(result.data.pool).toBeUndefined();
			expect(result.data.direction).toBeUndefined();
		}
	});

	it("rejects tier:'audit' with a pool (templated message)", () => {
		const result = EventDefinitionSchema.safeParse({
			type: 'crm_sync_started',
			tier: 'audit',
			pool: 'events_change',
		});
		expect(result.success).toBe(false);
		if (!result.success) {
			const issue = result.error.issues.find(
				(i) => i.path.join('.') === 'pool',
			);
			expect(issue).toBeDefined();
			expect(issue?.message).toBe(
				"Event 'crm_sync_started' is tier:audit; pool MUST be omitted (got 'events_change'). Audit events have no pool. See ai-docs/specs/issue-242/plan.md §AUDIT-2.",
			);
		}
	});

	it("rejects tier:'audit' with a direction (templated message)", () => {
		const result = EventDefinitionSchema.safeParse({
			type: 'crm_sync_started',
			tier: 'audit',
			direction: 'change',
		});
		expect(result.success).toBe(false);
		if (!result.success) {
			const issue = result.error.issues.find(
				(i) => i.path.join('.') === 'direction',
			);
			expect(issue).toBeDefined();
			expect(issue?.message).toBe(
				"Event 'crm_sync_started' is tier:audit; direction MUST be omitted (got 'change'). Audit events have no direction. See ai-docs/specs/issue-242/plan.md §AUDIT-2.",
			);
		}
	});

	it("rejects tier:'domain' (default) without direction", () => {
		const result = EventDefinitionSchema.safeParse({
			type: 'contact_created',
			payload: {},
		});
		expect(result.success).toBe(false);
		if (!result.success) {
			const issue = result.error.issues.find(
				(i) => i.path.join('.') === 'direction',
			);
			expect(issue).toBeDefined();
			expect(issue?.message).toBe(
				"'direction' is required when tier is 'domain'",
			);
		}
	});

	it('defaults tier to domain when omitted', () => {
		const result = EventDefinitionSchema.safeParse({
			type: 'contact_created',
			direction: 'change',
			aggregate: 'contact',
		});
		expect(result.success).toBe(true);
		if (result.success) {
			expect(result.data.tier).toBe('domain');
			expect(result.data.pool).toBe('events_change');
		}
	});
});

describe('EventDefinitionSchema — array payload fields', () => {
	it('accepts type: array with scalar items', () => {
		const result = EventDefinitionSchema.safeParse({
			type: 'crm_sync_started',
			direction: 'change',
			aggregate: 'integration',
			payload: {
				entity_types: { type: 'array', items: 'string' },
			},
		});
		expect(result.success).toBe(true);
		if (result.success) {
			expect(result.data.payload.entity_types?.type).toBe('array');
			expect(result.data.payload.entity_types?.items).toBe('string');
		}
	});

	it("rejects type: 'array' without items", () => {
		const result = EventDefinitionSchema.safeParse({
			type: 'crm_sync_started',
			direction: 'change',
			aggregate: 'integration',
			payload: { entity_types: { type: 'array' } },
		});
		expect(result.success).toBe(false);
		if (!result.success) {
			expect(result.error.issues.some((i) => i.path.includes('items'))).toBe(
				true,
			);
		}
	});

	it("rejects items: on a non-array type", () => {
		const result = EventDefinitionSchema.safeParse({
			type: 'crm_sync_started',
			direction: 'change',
			aggregate: 'integration',
			payload: { entity_types: { type: 'string', items: 'string' } },
		});
		expect(result.success).toBe(false);
	});

	it("rejects nested arrays (items must be scalar, not 'array' or 'json')", () => {
		const resultArray = EventDefinitionSchema.safeParse({
			type: 'crm_sync_started',
			direction: 'change',
			aggregate: 'integration',
			payload: { entity_types: { type: 'array', items: 'array' } },
		});
		expect(resultArray.success).toBe(false);
		const resultJson = EventDefinitionSchema.safeParse({
			type: 'crm_sync_started',
			direction: 'change',
			aggregate: 'integration',
			payload: { entity_types: { type: 'array', items: 'json' } },
		});
		expect(resultJson.success).toBe(false);
	});
});

// ----------------------------------------------------------------------------
// schedule (ADR-039 — time as an event source)
// ----------------------------------------------------------------------------

describe('EventDefinitionSchema — schedule', () => {
	it('parses a domain event with a schedule and applies defaults', () => {
		const result = EventDefinitionSchema.safeParse({
			type: 'reconcile_due',
			direction: 'inbound',
			schedule: { every: '1h' },
		});
		expect(result.success).toBe(true);
		if (result.success) {
			expect(result.data.schedule).toEqual({
				every: '1h',
				align: true,
				catchUp: false,
				maxCatchUpSlots: 1000,
			});
		}
	});

	it('accepts an explicit align/catchUp/maxCatchUpSlots and a numeric every', () => {
		const result = EventDefinitionSchema.safeParse({
			type: 'rollup_due',
			direction: 'change',
			aggregate: 'metric',
			schedule: { every: 900000, align: false, catchUp: true, maxCatchUpSlots: 24 },
		});
		expect(result.success).toBe(true);
		if (result.success) {
			expect(result.data.schedule).toEqual({
				every: 900000,
				align: false,
				catchUp: true,
				maxCatchUpSlots: 24,
			});
		}
	});

	it('rejects a malformed every duration', () => {
		const result = EventDefinitionSchema.safeParse({
			type: 'reconcile_due',
			direction: 'inbound',
			schedule: { every: '1 fortnight' },
		});
		expect(result.success).toBe(false);
	});

	it('rejects a non-positive numeric every', () => {
		const result = EventDefinitionSchema.safeParse({
			type: 'reconcile_due',
			direction: 'inbound',
			schedule: { every: 0 },
		});
		expect(result.success).toBe(false);
	});

	it('rejects schedule on an audit-tier event (no pool to route through)', () => {
		const result = EventDefinitionSchema.safeParse({
			type: 'sync_heartbeat',
			tier: 'audit',
			schedule: { every: '5m' },
		});
		expect(result.success).toBe(false);
	});

	it('rejects unknown keys in schedule (strict)', () => {
		const result = EventDefinitionSchema.safeParse({
			type: 'reconcile_due',
			direction: 'inbound',
			schedule: { every: '1h', cron: '0 * * * *' },
		});
		expect(result.success).toBe(false);
	});
});

// ----------------------------------------------------------------------------
// USER-1: an event carries no encrypted column
// ----------------------------------------------------------------------------

describe('EventDefinitionSchema — an encrypted column in a payload', () => {
	const said = (payload: Record<string, unknown>, over: Record<string, unknown> = {}) => {
		const result = EventDefinitionSchema.safeParse({ type: 'grant_updated', direction: 'change', aggregate: 'grant', payload, ...over });
		return result.success ? [] : result.error.issues.map((i) => [i.path.join('.'), i.message]);
	};

	it('is refused, whatever the event is, and says what to change', () => {
		const message =
			"'grant_updated' would carry 'token_encrypted' to everything that listens, and into the outbox. A column whose name ends in '_encrypted' " +
			"never leaves the app, so take it out of 'payload', or give the field another name. A listener that needs it reads the row through its service.";
		for (const over of [{}, { direction: 'outbound', aggregate: undefined }, { tier: 'audit', direction: undefined, aggregate: undefined }]) {
			expect(said({ grant_id: { type: 'uuid' }, token_encrypted: { type: 'string', nullable: true } }, over)).toEqual([['payload.token_encrypted', message]]);
		}
	});

	it('is asked of every type that can hold a ciphertext', () => {
		for (const type of ['string', 'uuid', 'json']) expect(said({ x_encrypted: { type } })).toHaveLength(1);
		expect(said({ x_encrypted: { type: 'array', items: 'string' } })).toHaveLength(1);
		for (const type of ['boolean', 'number', 'date']) expect(said({ is_encrypted: { type } })).toEqual([]);
		expect(said({ is_encrypted: { type: 'array', items: 'boolean' }, encrypted_at: { type: 'string' } })).toEqual([]);
	});
});

describe("an entity's own `events:` block", () => {
	const issues = (body: Record<string, string>) => {
		const result = EntityDefinitionSchema.safeParse({
			entity: { name: 'grant', plural: 'grants', table: 'grants' },
			fields: { name: { type: 'string' } },
			events: [{ name: 'grant_rotated', queue: 'q', body }],
		});
		return result.success ? [] : result.error.issues.map((i) => [i.path.join('.'), i.message]);
	};
	it('is held to the same', () => {
		expect(issues({ grant_id: 'uuid', is_encrypted: 'boolean' })).toEqual([]);
		expect(issues({ token_encrypted: 'string' })).toEqual([
			['events.0.body.token_encrypted', expect.stringMatching(/^'grant_rotated' would carry 'token_encrypted' .* take it out of 'body'/)],
		]);
	});
});
