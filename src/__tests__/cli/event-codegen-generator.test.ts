/**
 * Unit tests for event-codegen-generator.ts (EVT-3).
 *
 * Covers:
 *   - Pure content builders (types, schemas, registry, bus, index) for empty
 *     and non-empty event sets.
 *   - Per-direction event shapes (inbound/change/outbound).
 *   - camelCase conversion, nullability, field-type mapping for all 6 types.
 *   - Alphabetical ordering of interfaces, union members, registry entries.
 *   - Merge policy: top-level events override entity-sugar on `type` collision.
 *   - toCamelCase / toPascalCase helpers.
 *   - generateEventCodegen: dry-run (written:false), real writes, empty stub.
 */

import { describe, test, expect, afterEach } from 'bun:test';
import fs from 'node:fs';
import path from 'node:path';

import { runPinned } from '../_pinned-tools';
import os from 'node:os';

import {
	buildBusContent,
	buildEventCodegenContents,
	buildIndexContent,
	buildRegistryContent,
	buildSchemasContent,
	buildTypesContent,
	collectEntityEvents,
	collectMergedEvents,
	generateEventCodegen,
	mergeEvents,
	toCamelCase,
	toPascalCase,
} from '../../cli/shared/event-codegen-generator.js';
import type { EventDefinition } from '../../schema/event-definition.schema.js';
import { EventDefinitionSchema } from '../../schema/event-definition.schema.js';

// ---------------------------------------------------------------------------
// Test helpers
// ---------------------------------------------------------------------------

const tempDirs: string[] = [];

function mkTempRoot(): string {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'event-gen-'));
	tempDirs.push(dir);
	return dir;
}

afterEach(() => {
	for (const d of tempDirs) {
		try {
			fs.rmSync(d, { recursive: true, force: true });
		} catch {}
	}
	tempDirs.length = 0;
});

// ---------------------------------------------------------------------------
// Fixture EventDefinitions
// ---------------------------------------------------------------------------

const contactCreated: EventDefinition = {
	type: 'contact_created',
	direction: 'change',
	aggregate: 'contact',
	version: 1,
	description: 'Emitted after a contact row is committed.',
	payload: {
		contact_id: { type: 'uuid', nullable: false },
		account_id: { type: 'uuid', nullable: true },
		created_by: { type: 'uuid', nullable: false },
	},
	retry: { attempts: 3, backoff: 'exponential' },
	pool: 'events_change',
};

const stripePaymentReceived: EventDefinition = {
	type: 'stripe_payment_received',
	direction: 'inbound',
	source: 'stripe',
	version: 1,
	description: 'Stripe charge.succeeded webhook, post-signature-verification.',
	payload: {
		event_id: {
			type: 'string',
			nullable: false,
			description: 'Stripe event id (evt_...)',
		},
		customer_id: { type: 'string', nullable: false },
		amount_cents: { type: 'number', nullable: false },
		currency: { type: 'string', nullable: false },
		received_at: { type: 'date', nullable: false },
	},
	retry: { attempts: 5, backoff: 'exponential' },
	pool: 'events_inbound',
};

const webhookOutboundContactIntegration: EventDefinition = {
	type: 'webhook_outbound_contact_sync',
	direction: 'outbound',
	destination: 'crm',
	aggregate: 'contact',
	version: 1,
	description: 'Outbound notification to the configured CRM when a contact changes.',
	payload: {
		contact_id: { type: 'uuid', nullable: false },
		operation: {
			type: 'string',
			nullable: false,
			description: 'create | update | delete',
		},
		occurred_at: { type: 'date', nullable: false },
	},
	retry: { attempts: 3, backoff: 'exponential' },
	pool: 'events_outbound',
};

/**
 * Audit-tier fixture (AUDIT-2). No `direction`, no `pool`, no
 * `aggregate`/`source`/`destination`. The Zod schema enforces this
 * shape; the generator must emit `tier: 'audit'`, `direction: null`,
 * `pool: null`.
 */
const crmIntegrationStarted = {
	type: 'crm_sync_started',
	tier: 'audit',
	version: 1,
	description: 'A CRM integration run kicked off (audit/observational).',
	payload: {
		run_id: { type: 'uuid', nullable: false },
	},
	retry: { attempts: 3, backoff: 'exponential' },
} as unknown as EventDefinition;

// ---------------------------------------------------------------------------
// Case helpers
// ---------------------------------------------------------------------------

describe('toCamelCase', () => {
	test('converts snake_case to camelCase', () => {
		expect(toCamelCase('contact_id')).toBe('contactId');
		expect(toCamelCase('event_id')).toBe('eventId');
		expect(toCamelCase('received_at')).toBe('receivedAt');
	});

	test('single token stays lowercase', () => {
		expect(toCamelCase('currency')).toBe('currency');
		expect(toCamelCase('id')).toBe('id');
	});

	test('multi-segment snake works', () => {
		expect(toCamelCase('a_b_c')).toBe('aBC');
	});
});

describe('toPascalCase', () => {
	test('converts snake_case to PascalCase', () => {
		expect(toPascalCase('contact_created')).toBe('ContactCreated');
		expect(toPascalCase('stripe_payment_received')).toBe('StripePaymentReceived');
		expect(toPascalCase('webhook_outbound_contact_sync')).toBe(
			'WebhookOutboundContactSync',
		);
	});
});

// ---------------------------------------------------------------------------
// buildTypesContent
// ---------------------------------------------------------------------------

describe('buildTypesContent — empty case', () => {
	test('empty case: AppDomainEvent = never, but EventOfType falls back to DomainEvent', () => {
		const content = buildTypesContent([]);

		expect(content).toContain('// AUTO-GENERATED by @pattern-stack/codegen. Do not edit.');
		expect(content).toContain("import type { DomainEvent } from '../event-bus.protocol';");
		expect(content).toContain('export type AppDomainEvent = never;');
		expect(content).toContain('export type EventTypeName = string;');
		// No events declared → EventOfType degrades to the DomainEvent base (NOT
		// `never`), so subsystem consumers (e.g. the bridge EventFlowService) that
		// read `event.type`/`event.id` still type-check in a no-events project.
		// `T` is used, so a consumer with `noUnusedParameters` stays clean (#566).
		expect(content).toContain(
			'export type EventOfType<T extends EventTypeName> = T extends EventTypeName ? DomainEvent : never;',
		);
		expect(content).toContain(
			"export type PayloadOfType<T extends EventTypeName> = EventOfType<T>['payload'];",
		);
	});
});

describe('buildTypesContent — single change event', () => {
	test('emits ContactCreatedEvent with camelCase fields and nullable', () => {
		const content = buildTypesContent([contactCreated]);

		expect(content).toContain('/** Emitted after a contact row is committed. */');
		expect(content).toContain('export interface ContactCreatedEvent extends DomainEvent {');
		expect(content).toContain("readonly type: 'contact_created';");
		expect(content).toContain("readonly aggregateType: 'contact';");
		expect(content).toContain('contactId: string;');
		expect(content).toContain('accountId: string | null;');
		expect(content).toContain('createdBy: string;');

		expect(content).toContain('export type AppDomainEvent =\n\t| ContactCreatedEvent;');
		expect(content).toContain("export type EventTypeName = AppDomainEvent['type'];");
	});
});

describe('buildTypesContent — single inbound event', () => {
	test('aggregateType literal uses source when aggregate is absent', () => {
		const content = buildTypesContent([stripePaymentReceived]);

		expect(content).toContain('export interface StripePaymentReceivedEvent extends DomainEvent {');
		expect(content).toContain("readonly type: 'stripe_payment_received';");
		expect(content).toContain("readonly aggregateType: 'stripe';");
		expect(content).toContain('/** Stripe event id (evt_...) */');
		expect(content).toContain('eventId: string;');
		expect(content).toContain('customerId: string;');
		expect(content).toContain('amountCents: number;');
		expect(content).toContain('receivedAt: Date;');
	});
});

describe('buildTypesContent — single outbound event', () => {
	test('aggregateType uses aggregate when both aggregate and destination exist', () => {
		// aggregate wins per precedence (aggregate ?? source ?? destination ?? type).
		const content = buildTypesContent([webhookOutboundContactIntegration]);

		expect(content).toContain('export interface WebhookOutboundContactSyncEvent extends DomainEvent {');
		expect(content).toContain("readonly aggregateType: 'contact';");
	});

	test('aggregateType falls back to destination when aggregate is absent', () => {
		const ev: EventDefinition = {
			...webhookOutboundContactIntegration,
			aggregate: undefined,
		};
		const content = buildTypesContent([ev]);
		expect(content).toContain("readonly aggregateType: 'crm';");
	});
});

describe('buildTypesContent — multi-event ordering', () => {
	test('interfaces and union members are alphabetical by type', () => {
		const content = buildTypesContent([
			webhookOutboundContactIntegration,
			contactCreated,
			stripePaymentReceived,
		]);

		const contactIdx = content.indexOf('export interface ContactCreatedEvent');
		const stripeIdx = content.indexOf('export interface StripePaymentReceivedEvent');
		const webhookIdx = content.indexOf(
			'export interface WebhookOutboundContactSyncEvent',
		);

		expect(contactIdx).toBeGreaterThan(-1);
		expect(stripeIdx).toBeGreaterThan(contactIdx);
		expect(webhookIdx).toBeGreaterThan(stripeIdx);

		// Union literal: alphabetical.
		expect(content).toContain(
			'export type AppDomainEvent =\n\t| ContactCreatedEvent\n\t| StripePaymentReceivedEvent\n\t| WebhookOutboundContactSyncEvent;',
		);
	});
});

// ---------------------------------------------------------------------------
// Package-mode `DomainEventRegistry` augmentation (ADR-037, trigger typing).
//
// In package mode the bridge + `@JobHandler({ triggers })` types key off the
// published runtime's augmentable `DomainEventRegistry` (not the consumer's
// local `EventTypeName`). The generated `types.ts` must emit a `declare module`
// block that merges the project's events into that interface so triggers see
// them with full payload typing. Vendored mode must NOT emit it (byte-stable).
// ---------------------------------------------------------------------------

describe('buildTypesContent — package-mode DomainEventRegistry augmentation', () => {
	test('package mode emits a declare-module augmentation on the events index barrel', () => {
		const content = buildTypesContent(
			[contactCreated, stripePaymentReceived],
			'package',
		);
		// Targets the EXACT module specifier the consumer imports the bridge/event
		// types from — declaration merging only flows through the same specifier.
		expect(content).toContain(
			"declare module '@pattern-stack/codegen/runtime/subsystems/events/index' {",
		);
		expect(content).toContain('interface DomainEventRegistry {');
		// Each event registered as `'<type>': <Pascal>Event;`, alphabetical.
		expect(content).toContain("'contact_created': ContactCreatedEvent;");
		expect(content).toContain(
			"'stripe_payment_received': StripePaymentReceivedEvent;",
		);
		const contactIdx = content.indexOf("'contact_created': ContactCreatedEvent;");
		const stripeIdx = content.indexOf(
			"'stripe_payment_received': StripePaymentReceivedEvent;",
		);
		expect(stripeIdx).toBeGreaterThan(contactIdx);
	});

	test('vendored mode emits NO augmentation block (byte-stable)', () => {
		const content = buildTypesContent([contactCreated], 'vendored');
		expect(content).not.toContain('declare module');
		expect(content).not.toContain('DomainEventRegistry');
	});

	test('default mode (no arg) is vendored — no augmentation', () => {
		const content = buildTypesContent([contactCreated]);
		expect(content).not.toContain('declare module');
	});

	test('empty event set in package mode emits no augmentation (string fallback stands)', () => {
		const content = buildTypesContent([], 'package');
		expect(content).not.toContain('declare module');
		// Empty case still degrades EventTypeName to string (unchanged).
		expect(content).toContain('export type EventTypeName = string;');
	});
});

describe('buildTypesContent — empty payload', () => {
	test('emits Record<string, never> for a payload-less event', () => {
		const ev: EventDefinition = {
			type: 'nothing_event',
			direction: 'change',
			aggregate: 'contact',
			version: 1,
			payload: {},
			retry: { attempts: 3, backoff: 'exponential' },
			pool: 'events_change',
		};
		const content = buildTypesContent([ev]);
		expect(content).toContain('readonly payload: Record<string, never>;');
	});
});

describe('buildTypesContent — all six field types', () => {
	test('maps each EventFieldType to the correct TS type', () => {
		const ev: EventDefinition = {
			type: 'all_types',
			direction: 'change',
			aggregate: 'contact',
			version: 1,
			payload: {
				a_uuid: { type: 'uuid', nullable: false },
				a_string: { type: 'string', nullable: false },
				a_number: { type: 'number', nullable: false },
				a_boolean: { type: 'boolean', nullable: false },
				a_date: { type: 'date', nullable: false },
				a_json: { type: 'json', nullable: false },
				nullable_uuid: { type: 'uuid', nullable: true },
			},
			retry: { attempts: 3, backoff: 'exponential' },
			pool: 'events_change',
		};
		const content = buildTypesContent([ev]);

		expect(content).toContain('aUuid: string;');
		expect(content).toContain('aString: string;');
		expect(content).toContain('aNumber: number;');
		expect(content).toContain('aBoolean: boolean;');
		expect(content).toContain('aDate: Date;');
		expect(content).toContain('aJson: Record<string, unknown>;');
		expect(content).toContain('nullableUuid: string | null;');
	});
});

describe('buildTypesContent / buildSchemasContent — array field', () => {
	test('emits T[] in TS and z.array(scalar) in Zod for array + items', () => {
		const ev: EventDefinition = {
			type: 'crm_sync_started',
			direction: 'change',
			aggregate: 'integration',
			version: 1,
			payload: {
				entity_types: { type: 'array', items: 'string', nullable: false },
				ids: { type: 'array', items: 'uuid', nullable: false },
				optional_ids: { type: 'array', items: 'uuid', nullable: true },
			},
			retry: { attempts: 3, backoff: 'exponential' },
			pool: 'events_change',
		};
		const typesContent = buildTypesContent([ev]);
		expect(typesContent).toContain('entityTypes: string[];');
		expect(typesContent).toContain('ids: string[];');
		expect(typesContent).toContain('optionalIds: string[] | null;');

		const schemasContent = buildSchemasContent([ev]);
		expect(schemasContent).toContain('entityTypes: z.array(z.string()),');
		expect(schemasContent).toContain('ids: z.array(z.guid()),');
		expect(schemasContent).toContain(
			'optionalIds: z.array(z.guid()).nullable(),',
		);
	});
});

// ---------------------------------------------------------------------------
// buildSchemasContent
// ---------------------------------------------------------------------------

describe('buildSchemasContent — empty case', () => {
	test('emits empty map typed as Record<EventTypeName, z.ZodType>', () => {
		const content = buildSchemasContent([]);
		expect(content).toContain("import { z } from 'zod';");
		expect(content).toContain("import type { EventTypeName } from './types';");
		expect(content).toContain(
			'export const eventPayloadSchemas = {} as Record<EventTypeName, z.ZodType>;',
		);
	});
});

describe('buildSchemasContent — non-empty', () => {
	test('uses correct Zod mapping for each field type and nullable variant', () => {
		const content = buildSchemasContent([contactCreated, stripePaymentReceived]);

		// contact_created → contactCreatedPayloadSchema
		expect(content).toContain('export const contactCreatedPayloadSchema = z.strictObject({');
		expect(content).toContain('contactId: z.guid(),');
		expect(content).toContain('accountId: z.guid().nullable(),');
		expect(content).toContain('createdBy: z.guid(),');
		expect(content).not.toContain('.strict()');

		// stripe_payment_received — varied field types
		expect(content).toContain(
			'export const stripePaymentReceivedPayloadSchema = z.strictObject({',
		);
		expect(content).toContain('eventId: z.string(),');
		expect(content).toContain('amountCents: z.number(),');
		expect(content).toContain('receivedAt: z.coerce.date(),');

		// map
		expect(content).toContain("'contact_created': contactCreatedPayloadSchema,");
		expect(content).toContain(
			"'stripe_payment_received': stripePaymentReceivedPayloadSchema,",
		);
		expect(content).toContain(
			'} as const satisfies Record<EventTypeName, z.ZodType>;',
		);
	});

	test('empty payload emits z.strictObject({})', () => {
		const ev: EventDefinition = {
			type: 'empty_payload',
			direction: 'change',
			aggregate: 'contact',
			version: 1,
			payload: {},
			retry: { attempts: 3, backoff: 'exponential' },
			pool: 'events_change',
		};
		const content = buildSchemasContent([ev]);
		expect(content).toContain('export const emptyPayloadPayloadSchema = z.strictObject({});');
	});

	test('boolean and json fields', () => {
		const ev: EventDefinition = {
			type: 'mixed',
			direction: 'change',
			aggregate: 'contact',
			version: 1,
			payload: {
				is_active: { type: 'boolean', nullable: false },
				extras: { type: 'json', nullable: true },
			},
			retry: { attempts: 3, backoff: 'exponential' },
			pool: 'events_change',
		};
		const content = buildSchemasContent([ev]);
		expect(content).toContain('isActive: z.boolean(),');
		expect(content).toContain('extras: z.record(z.string(), z.unknown()).nullable(),');
	});
});

// ---------------------------------------------------------------------------
// buildRegistryContent
// ---------------------------------------------------------------------------

describe('buildRegistryContent — empty case', () => {
	test('emits empty registry and getEventMetadata that throws', () => {
		const content = buildRegistryContent([]);
		expect(content).toContain('export interface EventMetadata {');
		expect(content).toContain(
			'export const eventRegistry = {} as Record<EventTypeName, EventMetadata>;',
		);
		expect(content).toContain(
			'export function getEventMetadata<T extends EventTypeName>(type: T): EventMetadata {',
		);
		expect(content).toContain('throw new Error(');
	});
});

describe('buildRegistryContent — non-empty', () => {
	test('omits undefined optional fields (aggregate/source/destination)', () => {
		const content = buildRegistryContent([
			contactCreated,
			stripePaymentReceived,
			webhookOutboundContactIntegration,
		]);

		// change event: only aggregate (no source, no destination)
		expect(content).toContain("'contact_created': {");
		expect(content).toContain("aggregate: 'contact',");

		// inbound event: only source
		expect(content).toContain("'stripe_payment_received': {");
		expect(content).toContain("source: 'stripe',");

		// outbound event: aggregate + destination
		expect(content).toContain("'webhook_outbound_contact_sync': {");
		expect(content).toContain("destination: 'crm',");

		// Nothing should emit `aggregate: undefined` etc.
		expect(content).not.toContain('undefined');
	});

	test('pool, direction, version, retry are emitted inline', () => {
		const content = buildRegistryContent([stripePaymentReceived]);
		expect(content).toContain("direction: 'inbound',");
		expect(content).toContain("pool: 'events_inbound',");
		expect(content).toContain('version: 1,');
		expect(content).toContain(
			"retry: { attempts: 5, backoff: 'exponential' },",
		);
	});

	test('emits tier on every entry; domain entries keep direction/pool string literals', () => {
		const content = buildRegistryContent([contactCreated]);
		expect(content).toContain("tier: 'domain',");
		expect(content).toContain("direction: 'change',");
		expect(content).toContain("pool: 'events_change',");
	});

	test('audit events emit tier:audit with direction:null and pool:null', () => {
		const content = buildRegistryContent([crmIntegrationStarted]);
		expect(content).toContain("'crm_sync_started': {");
		expect(content).toContain("tier: 'audit',");
		expect(content).toContain('direction: null,');
		expect(content).toContain('pool: null,');
		// Audit entries have no aggregate/source/destination by construction.
		expect(content).not.toContain("aggregate: '");
		expect(content).not.toContain("source: '");
		expect(content).not.toContain("destination: '");
	});

	test('EventMetadata interface widens direction/pool to nullable and adds tier', () => {
		const content = buildRegistryContent([]);
		expect(content).toContain("tier: 'domain' | 'audit';");
		expect(content).toContain(
			"direction: 'inbound' | 'change' | 'outbound' | null;",
		);
		expect(content).toContain(
			"pool: 'events_inbound' | 'events_change' | 'events_outbound' | null;",
		);
	});

	test('EventMetadata interface carries the optional schedule shape (ADR-039)', () => {
		const content = buildRegistryContent([]);
		expect(content).toContain(
			'schedule?: { every: string | number; align: boolean; catchUp: boolean; maxCatchUpSlots: number };',
		);
	});

	test('emits the schedule block inline for a scheduled event (ADR-039)', () => {
		// Parse through the schema so defaults (align/catchUp/maxCatchUpSlots) apply,
		// matching the generator's real input.
		const scheduled = EventDefinitionSchema.parse({
			type: 'reconcile_due',
			direction: 'inbound',
			schedule: { every: '1h' },
		});
		const content = buildRegistryContent([scheduled]);
		expect(content).toContain("'reconcile_due': {");
		expect(content).toContain(
			"schedule: { every: '1h', align: true, catchUp: false, maxCatchUpSlots: 1000 },",
		);
	});

	test('a non-scheduled event emits no schedule key', () => {
		const content = buildRegistryContent([contactCreated]);
		expect(content).not.toContain('schedule:');
	});

	test('EventMetadata interface carries the optional trigger shape (trigger catalog)', () => {
		const content = buildRegistryContent([]);
		expect(content).toContain(
			'trigger?: { surface: string; label?: string; description?: string; fields: string[] };',
		);
	});

	test('emits the trigger block inline for an event that opts in', () => {
		// Parse through the schema so trigger.fields default ([]) applies, matching
		// the generator's real input.
		const triggerable = EventDefinitionSchema.parse({
			type: 'email_created',
			direction: 'change',
			aggregate: 'email',
			trigger: {
				surface: 'Mail',
				label: 'Email received',
				fields: ['subject', 'from_email'],
			},
		});
		const content = buildRegistryContent([triggerable]);
		expect(content).toContain("'email_created': {");
		expect(content).toContain('trigger: {');
		expect(content).toContain('"surface":"Mail"');
		expect(content).toContain('"fields":["subject","from_email"]');
	});

	test('an event without a trigger block emits no trigger key', () => {
		const content = buildRegistryContent([contactCreated]);
		// The interface line is `trigger?:` — the per-entry emission is `trigger:`.
		expect(content).not.toContain('trigger:');
	});

	test('registry entries are alphabetical by type', () => {
		const content = buildRegistryContent([
			webhookOutboundContactIntegration,
			contactCreated,
			stripePaymentReceived,
		]);

		const contactIdx = content.indexOf("'contact_created':");
		const stripeIdx = content.indexOf("'stripe_payment_received':");
		const webhookIdx = content.indexOf("'webhook_outbound_contact_sync':");
		expect(contactIdx).toBeGreaterThan(-1);
		expect(stripeIdx).toBeGreaterThan(contactIdx);
		expect(webhookIdx).toBeGreaterThan(stripeIdx);
	});
});

// ---------------------------------------------------------------------------
// buildBusContent / buildIndexContent
// ---------------------------------------------------------------------------

describe('buildBusContent', () => {
	test('class body is identical between empty and non-empty cases', () => {
		const empty = buildBusContent([]);
		const nonEmpty = buildBusContent([contactCreated]);
		expect(empty).toBe(nonEmpty);
	});

	test('imports the EVENT_BUS / EVENTS_MULTI_TENANT tokens and IEventBus protocol', () => {
		const content = buildBusContent([]);
		expect(content).toContain(
			"import { EVENT_BUS, EVENTS_MULTI_TENANT } from '../events.tokens';",
		);
		expect(content).toContain(
			"import { MissingTenantIdError } from '../events-errors';",
		);
		expect(content).toContain(
			"import type { IEventBus, DrizzleTransaction } from '../event-bus.protocol';",
		);
		expect(content).toContain("import { eventPayloadSchemas } from './schemas';");
		expect(content).toContain("import { getEventMetadata } from './registry';");
	});

	test('uses safeParse + console.warn gated by CODEGEN_EVENT_VALIDATE', () => {
		const content = buildBusContent([]);
		expect(content).toContain("process.env['CODEGEN_EVENT_VALIDATE']");
		expect(content).toContain('safeParse(payload)');
		expect(content).toContain('console.warn(');
		expect(content).not.toContain('.parse(payload)');
	});

	test('stamps pool/direction/version/tier into metadata from the registry', () => {
		const content = buildBusContent([]);
		// Domain branch: pool/direction sourced from registry; tier='domain'.
		expect(content).toContain("baseMetadata['pool'] = meta.pool;");
		expect(content).toContain("baseMetadata['direction'] = meta.direction;");
		expect(content).toContain("baseMetadata['tier'] = 'domain';");
		expect(content).toContain("baseMetadata['version'] = meta.version;");
		// opts.metadata is spread first so registry overrides
		expect(content).toContain('...(opts?.metadata ?? {})');
	});

	test('AUDIT-3: tier:audit forces pool/direction null and stamps tier=audit', () => {
		const content = buildBusContent([]);
		// Audit branch present and gates on registry tier.
		expect(content).toContain("if (meta.tier === 'audit') {");
		expect(content).toContain("baseMetadata['pool'] = null;");
		expect(content).toContain("baseMetadata['direction'] = null;");
		expect(content).toContain("baseMetadata['tier'] = 'audit';");
		// Caller-supplied pool/direction on audit events are silently dropped
		// with a debug-level log (not an error).
		expect(content).toContain('console.debug(');
		expect(content).toContain(
			"had pool/direction in opts.metadata; overriding to null.",
		);
	});

	test('@Injectable() and @Inject(EVENT_BUS) / @Inject(EVENTS_MULTI_TENANT) are present', () => {
		const content = buildBusContent([]);
		expect(content).toContain('@Injectable()');
		expect(content).toContain('@Inject(EVENT_BUS)');
		expect(content).toContain('@Inject(EVENTS_MULTI_TENANT)');
		expect(content).toContain('export class TypedEventBus {');
	});

	test('takes the tenant from the one rule (`eventTenant`) when multiTenant is on; the runtime copy is the same file', () => {
		const content = buildBusContent([]);
		expect(content).toContain("import { eventTenant } from '../event-tenant';");
		expect(content).toContain('const tenantId = this.multiTenant ? eventTenant(opts?.metadata) : undefined;');
		expect(content).toContain('throw new MissingTenantIdError(type as string);');
		// `event-tenant.spec.ts` runs the shipped copy, so the two must not drift.
		expect(fs.readFileSync(path.resolve(import.meta.dir, '../../../runtime/subsystems/events/generated/bus.ts'), 'utf8')).toBe(content);
	});

	// ---------------------------------------------------------------------------
	// Regression: `noUncheckedIndexedAccess` strict-TS compatibility.
	//
	// `eventPayloadSchemas` is typed as `Record<EventTypeName, z.ZodType>`. In
	// the empty-registry case the emitter degrades `EventTypeName` to `string`
	// and the schemas object is literally `{}`, so `eventPayloadSchemas[type]`
	// under `noUncheckedIndexedAccess` is `z.ZodType | undefined`. Calling
	// `.safeParse()` directly on that was a TS2532 error (caught by smoke the
	// moment CI started running `just test-all`; see PR for #136). The bus
	// template must bind the lookup result to a local and guard it.
	// ---------------------------------------------------------------------------
	test('guards the schema lookup so strict + noUncheckedIndexedAccess passes', () => {
		const content = buildBusContent([]);
		// Must hoist the lookup into a local and guard it.
		expect(content).toContain('const schema = eventPayloadSchemas[type];');
		expect(content).toContain('if (schema) {');
		expect(content).toContain('schema.safeParse(payload)');
		// Must NOT call safeParse directly on the indexed access (the
		// exact shape that failed TS2532 under noUncheckedIndexedAccess).
		expect(content).not.toContain('eventPayloadSchemas[type].safeParse(');
	});
});

describe('buildIndexContent', () => {
	test('re-exports types, schemas, registry, bus', () => {
		const content = buildIndexContent([]);
		expect(content).toContain("export * from './types';");
		expect(content).toContain("export * from './schemas';");
		expect(content).toContain("export * from './registry';");
		expect(content).toContain("export * from './bus';");
	});
});

// ---------------------------------------------------------------------------
// Regression: the bundle of emitted files typechecks under the same strict
// compilerOptions the smoke harness / consumer tsconfig.json enforces
// (`strict: true`, `noUncheckedIndexedAccess: true`, etc.).
//
// Before the empty-registry schema guard fix (landed alongside the CI
// bootstrap), this test failed on line 51 of the empty-case bus.ts with
// TS2532. Covers the concrete regression but also catches any future
// strict-TS breakage in the emitted content — much faster than waiting on
// `just test-smoke`.
// ---------------------------------------------------------------------------

describe('emitted generated/* typechecks under strict + noUncheckedIndexedAccess', () => {
	function runTscOnEmit(events: EventDefinition[]): {
		exitCode: number;
		output: string;
	} {
		// Place the tmp dir INSIDE the repo so Node's module-resolution
		// walks up to the repo's \`node_modules\` and finds zod, @nestjs/*,
		// and @types/node. Using os.tmpdir() would require a package install
		// per test — slow and flaky.
		const repoRoot = path.resolve(import.meta.dirname, '..', '..', '..');
		const tmpBase = path.join(repoRoot, 'test', 'tmp', 'evt-emit-tsc');
		fs.mkdirSync(tmpBase, { recursive: true });
		const dir = fs.mkdtempSync(path.join(tmpBase, 'case-'));
		tempDirs.push(dir);
		const generated = path.join(dir, 'generated');
		fs.mkdirSync(generated, { recursive: true });

		// Emit the four content builders into ./generated, matching the
		// layout `generateEventCodegen` produces on disk.
		fs.writeFileSync(path.join(generated, 'types.ts'), buildTypesContent(events));
		fs.writeFileSync(
			path.join(generated, 'schemas.ts'),
			buildSchemasContent(events),
		);
		fs.writeFileSync(
			path.join(generated, 'registry.ts'),
			buildRegistryContent(events),
		);
		fs.writeFileSync(path.join(generated, 'bus.ts'), buildBusContent(events));
		fs.writeFileSync(path.join(generated, 'index.ts'), buildIndexContent(events));

		// Minimal stubs for the sibling modules bus.ts imports from '../*'.
		fs.writeFileSync(
			path.join(dir, 'event-bus.protocol.ts'),
			[
				"export interface DomainEvent {",
				"  id: string;",
				"  type: string;",
				"  aggregateId: string;",
				"  aggregateType: string;",
				"  payload: Record<string, unknown>;",
				"  occurredAt: Date;",
				"  metadata?: Record<string, unknown>;",
				"}",
				"export type DrizzleTransaction = unknown;",
				"export interface IEventBus {",
				"  publish(event: DomainEvent, tx?: DrizzleTransaction): Promise<void>;",
				"  subscribe<T extends DomainEvent>(type: string, handler: (event: T) => Promise<void>): () => void;",
				"}",
			].join('\n') + '\n',
		);
		fs.writeFileSync(
			path.join(dir, 'events.tokens.ts'),
			[
				"export const EVENT_BUS = Symbol('EVENT_BUS');",
				"export const EVENTS_MULTI_TENANT = Symbol('EVENTS_MULTI_TENANT');",
			].join('\n') + '\n',
		);
		fs.writeFileSync(
			path.join(dir, 'events-errors.ts'),
			"export class MissingTenantIdError extends Error {\n  constructor(type: string) { super(type); }\n}\n",
		);
		fs.writeFileSync(
			path.join(dir, 'event-tenant.ts'),
			'export function eventTenant(metadata: Record<string, unknown> | undefined): string | null | undefined {\n' +
				"  return metadata?.['tenantId'] as string | null | undefined;\n}\n",
		);

		// tsconfig mirroring the smoke harness consumer tsconfig (see
		// `test/smoke/run-smoke.ts` — it writes the same strict options).
		fs.writeFileSync(
			path.join(dir, 'tsconfig.json'),
			JSON.stringify(
				{
					compilerOptions: {
						lib: ['ESNext'],
						target: 'ESNext',
						module: 'Preserve',
						moduleDetection: 'force',
						allowJs: true,
						moduleResolution: 'bundler',
						allowImportingTsExtensions: true,
						verbatimModuleSyntax: false,
						noEmit: true,
						strict: true,
						skipLibCheck: true,
						noFallthroughCasesInSwitch: true,
						noUncheckedIndexedAccess: true,
						noImplicitOverride: true,
						experimentalDecorators: true,
						emitDecoratorMetadata: true,
						types: ['bun'],
					},
				},
				null,
				2,
			),
		);

		// Stub package.json so bun/tsc can resolve zod + nestjs from the repo's
		// node_modules via the nearest upward search.
		fs.writeFileSync(path.join(dir, 'package.json'), '{"name":"evt-emit-tsc"}\n');

		const { code, output } = runPinned('tsc', ['--noEmit', '-p', dir], { cwd: repoRoot, timeout: 60_000 });
		return { exitCode: code ?? -1, output };
	}

	test('empty-registry emit typechecks (TS2532 regression — PR #136)', () => {
		const { exitCode, output } = runTscOnEmit([]);
		if (exitCode !== 0) {
			// Surface the raw tsc output so regressions are debuggable from CI logs.
			throw new Error(`tsc exited ${exitCode}:\n${output}`);
		}
		expect(exitCode).toBe(0);
	});

	test('non-empty-registry emit typechecks', () => {
		const { exitCode, output } = runTscOnEmit([contactCreated]);
		if (exitCode !== 0) {
			throw new Error(`tsc exited ${exitCode}:\n${output}`);
		}
		expect(exitCode).toBe(0);
	});
});

// ---------------------------------------------------------------------------
// Package-mode trigger typing — REAL cross-package declaration-merging proof
// (ADR-037, 0.15.1). Mirrors how a package-mode consumer's `bridge-registry.ts`
// and `@JobHandler({ triggers })` see THEIR events: the published runtime keys
// the bridge/trigger types off an augmentable `DomainEventRegistry`, and the
// consumer's generated `types.ts` augments it through the events INDEX module
// specifier. This must be PROVEN with a real tsc against a faithful copy of the
// runtime's augmentable types — cross-`node_modules` declaration merging is too
// finicky to assert on string content alone.
// ---------------------------------------------------------------------------

describe('package-mode trigger typing — cross-package declaration merging (real tsc)', () => {
	/**
	 * Build a tiny fake `@pattern-stack/codegen` whose `event-registry` /
	 * `bridge.protocol` types are byte-faithful to the shipped runtime, drop the
	 * consumer's `buildTypesContent(events, 'package')` output beside it, plus a
	 * `bridge-registry.ts` that keys off the package's `BridgeRegistry`. `extra`
	 * is appended to the consumer's bridge-registry file to add inline
	 * assertions (`@ts-expect-error`, typed reads) that fail the build if the
	 * augmentation did NOT take effect.
	 */
	function runPackageAugmentationTsc(
		events: EventDefinition[],
		extra: string,
	): { exitCode: number; output: string } {
		const repoRoot = path.resolve(import.meta.dirname, '..', '..', '..');
		const tmpBase = path.join(repoRoot, 'test', 'tmp', 'evt-pkg-aug-tsc');
		fs.mkdirSync(tmpBase, { recursive: true });
		const dir = fs.mkdtempSync(path.join(tmpBase, 'case-'));
		tempDirs.push(dir);

		// --- Fake package: node_modules/@pattern-stack/codegen/runtime/... -----
		const pkgEvents = path.join(
			dir,
			'node_modules',
			'@pattern-stack',
			'codegen',
			'runtime',
			'subsystems',
			'events',
		);
		const pkgBridge = path.join(
			dir,
			'node_modules',
			'@pattern-stack',
			'codegen',
			'runtime',
			'subsystems',
			'bridge',
		);
		fs.mkdirSync(pkgEvents, { recursive: true });
		fs.mkdirSync(pkgBridge, { recursive: true });

		fs.writeFileSync(
			path.join(pkgEvents, 'event-bus.protocol.ts'),
			[
				'export interface DomainEvent {',
				'  readonly id: string;',
				'  readonly type: string;',
				'  readonly payload: Record<string, unknown>;',
				'}',
			].join('\n') + '\n',
		);
		// Byte-faithful copy of the shipped runtime/.../events/event-registry.ts core.
		fs.writeFileSync(
			path.join(pkgEvents, 'event-registry.ts'),
			[
				"import type { DomainEvent } from './event-bus.protocol';",
				// eslint-disable-next-line @typescript-eslint/no-empty-object-type
				'export interface DomainEventRegistry {}',
				'export type EventTypeName = keyof DomainEventRegistry extends never',
				'  ? string',
				'  : keyof DomainEventRegistry & string;',
				'export type EventOfType<T extends EventTypeName> =',
				'  T extends keyof DomainEventRegistry ? DomainEventRegistry[T] : DomainEvent;',
			].join('\n') + '\n',
		);
		// Index barrel re-exports the augmentable types (the augmentation target).
		fs.writeFileSync(
			path.join(pkgEvents, 'index.ts'),
			[
				"export type { DomainEvent } from './event-bus.protocol';",
				"export type { DomainEventRegistry, EventTypeName, EventOfType } from './event-registry';",
			].join('\n') + '\n',
		);
		// Bridge protocol keys off event-registry (faithful to the shipped file).
		fs.writeFileSync(
			path.join(pkgBridge, 'bridge.protocol.ts'),
			[
				"import type { EventOfType, EventTypeName } from '../events/event-registry';",
				'export interface BridgeTriggerEntry<T extends EventTypeName = EventTypeName> {',
				'  triggerId: string;',
				'  jobType: string;',
				'  map: (event: EventOfType<T>) => unknown;',
				'  when?: (event: EventOfType<T>) => boolean;',
				'}',
				'export type BridgeRegistry = {',
				'  [T in EventTypeName]?: BridgeTriggerEntry<T>[];',
				'};',
			].join('\n') + '\n',
		);
		fs.writeFileSync(
			path.join(pkgBridge, 'index.ts'),
			"export type { BridgeRegistry, BridgeTriggerEntry } from './bridge.protocol';\n",
		);

		// --- Consumer: generated events types (package mode) + bridge-registry --
		const gen = path.join(dir, 'src', 'generated');
		fs.mkdirSync(path.join(gen, 'events'), { recursive: true });
		fs.writeFileSync(
			path.join(gen, 'events', 'types.ts'),
			buildTypesContent(events, 'package'),
		);
		// The augmentation lives in events/types.ts; import it for side effects so
		// the declare-module merges into the consumer's program.
		fs.writeFileSync(
			path.join(gen, 'bridge-registry.ts'),
			[
				"import type { BridgeRegistry } from '@pattern-stack/codegen/runtime/subsystems/bridge/index';",
				"import './events/types';",
				'',
				'export const bridgeRegistry: BridgeRegistry = {',
				extra,
				'};',
			].join('\n') + '\n',
		);

		fs.writeFileSync(
			path.join(dir, 'tsconfig.json'),
			JSON.stringify(
				{
					compilerOptions: {
						target: 'ESNext',
						module: 'ESNext',
						moduleResolution: 'bundler',
						noEmit: true,
						strict: true,
						skipLibCheck: true,
						types: [],
					},
					include: ['src/**/*'],
				},
				null,
				2,
			),
		);
		fs.writeFileSync(
			path.join(dir, 'package.json'),
			'{"name":"evt-pkg-aug-tsc"}\n',
		);

		const { code, output } = runPinned('tsc', ['--noEmit', '-p', dir], { cwd: repoRoot, timeout: 60_000 });
		return { exitCode: code ?? -1, output };
	}

	// A consumer event with a typed payload field we can read in the trigger map.
	const inboundWebhookReceived: EventDefinition = {
		type: 'inbound_webhook_received',
		direction: 'inbound',
		source: 'webhook',
		version: 1,
		description: 'A verified inbound webhook item was staged.',
		payload: {
			staging_id: { type: 'uuid', nullable: false },
			provider: { type: 'string', nullable: false },
		},
		retry: { attempts: 5, backoff: 'exponential' },
		pool: 'events_inbound',
	};

	test("consumer's own event type is accepted by BridgeRegistry with full payload typing", () => {
		// A trigger keyed by the consumer's event, reading a typed payload field.
		// If the augmentation did NOT merge, EventTypeName would be the package's
		// `string` fallback (key accepted but `e.payload.stagingId` is `unknown`)
		// OR the package's fixture union (key REJECTED). The `: string` binding on
		// the typed read forces the strong-typing assertion.
		const extra = [
			"  'inbound_webhook_received': [",
			'    {',
			"      triggerId: 'inbound-sync#0',",
			"      jobType: 'inbound-sync',",
			'      map: (e) => {',
			'        const sid: string = e.payload.stagingId;',
			'        const prov: string = e.payload.provider;',
			'        return { sid, prov };',
			'      },',
			'      when: () => true,',
			'    },',
			'  ],',
		].join('\n');
		const { exitCode, output } = runPackageAugmentationTsc(
			[inboundWebhookReceived],
			extra,
		);
		if (exitCode !== 0) {
			throw new Error(`tsc exited ${exitCode}:\n${output}`);
		}
		expect(exitCode).toBe(0);
	});

	test('an unregistered event type is REJECTED (proves it is not the loose string fallback)', () => {
		// `nope_event` is not in the augmented registry. With a real `EventTypeName`
		// union this key is a type error; with the `string` fallback it would be
		// accepted. We assert tsc FAILS — proving the union narrowed.
		const extra = [
			"  'nope_event': [",
			'    {',
			"      triggerId: 'x#0',",
			"      jobType: 'x',",
			'      map: () => ({}),',
			'    },',
			'  ],',
		].join('\n');
		const { exitCode, output } = runPackageAugmentationTsc(
			[inboundWebhookReceived],
			extra,
		);
		expect(exitCode).not.toBe(0);
		// The error must be about the unknown key, not some unrelated breakage.
		expect(output).toContain('nope_event');
	});
});

// ---------------------------------------------------------------------------
// mergeEvents — top-level wins on collision
// ---------------------------------------------------------------------------

describe('mergeEvents', () => {
	test('top-level event overrides entity sugar on type collision, warning emitted', () => {
		const sugarContact: EventDefinition = {
			...contactCreated,
			description: 'from entity sugar',
		};
		const topLevelContact: EventDefinition = {
			...contactCreated,
			description: 'from top-level events/*.yaml',
		};

		const { events, issues } = mergeEvents([topLevelContact], [sugarContact]);

		expect(events).toHaveLength(1);
		expect(events[0]?.description).toBe('from top-level events/*.yaml');

		expect(issues).toHaveLength(1);
		expect(issues[0]?.severity).toBe('warning');
		expect(issues[0]?.type).toBe('event_merge_override');
		expect(issues[0]?.message).toContain('contact_created');
	});

	test('no collision → both events present, alphabetical, no warnings', () => {
		const { events, issues } = mergeEvents(
			[stripePaymentReceived],
			[contactCreated],
		);
		expect(events.map((e) => e.type)).toEqual([
			'contact_created',
			'stripe_payment_received',
		]);
		expect(issues).toEqual([]);
	});
});

// ---------------------------------------------------------------------------
// collectEntityEvents
// ---------------------------------------------------------------------------

function writeEntityYaml(
	entitiesDir: string,
	name: string,
	body: string,
): void {
	fs.mkdirSync(entitiesDir, { recursive: true });
	fs.writeFileSync(path.join(entitiesDir, `${name}.yaml`), body);
}

describe('collectEntityEvents', () => {
	test('desugars entity events: blocks into change events', () => {
		const root = mkTempRoot();
		const entitiesDir = path.join(root, 'entities');
		writeEntityYaml(
			entitiesDir,
			'contact',
			`entity:
  name: contact
  plural: contacts
fields:
  id:
    type: uuid
    required: true
events:
  - name: contact_archived
    queue: domain-events
    body:
      contact_id: uuid
      reason: string
`,
		);

		const { events, issues } = collectEntityEvents(entitiesDir, { nonEntityDirs: [] });
		expect(issues).toEqual([]);
		expect(events).toHaveLength(1);
		const first = events[0];
		expect(first?.type).toBe('contact_archived');
		expect(first?.direction).toBe('change');
		expect(first?.aggregate).toBe('contact');
		expect(first?.pool).toBe('events_change');
	});

	test('returns empty + no issues when no entities declare events', () => {
		const root = mkTempRoot();
		const entitiesDir = path.join(root, 'entities');
		writeEntityYaml(
			entitiesDir,
			'contact',
			`entity:
  name: contact
  plural: contacts
fields:
  id:
    type: uuid
    required: true
`,
		);
		const { events, issues } = collectEntityEvents(entitiesDir, { nonEntityDirs: [] });
		expect(events).toEqual([]);
		expect(issues).toEqual([]);
	});

	test('returns empty when entities directory is absent', () => {
		const root = mkTempRoot();
		const { events, issues } = collectEntityEvents(path.join(root, 'missing'), { nonEntityDirs: [] });
		expect(events).toEqual([]);
		expect(issues).toEqual([]);
	});
});

// ---------------------------------------------------------------------------
// generateEventCodegen — end-to-end (dry-run + write)
// ---------------------------------------------------------------------------

function writeEventYaml(
	eventsDir: string,
	name: string,
	body: string,
): void {
	fs.mkdirSync(eventsDir, { recursive: true });
	fs.writeFileSync(path.join(eventsDir, `${name}.yaml`), body);
}

describe('generateEventCodegen', () => {
	test('dry-run does not write files but returns full content', async () => {
		const root = mkTempRoot();
		const entitiesDir = path.join(root, 'entities');
		const eventsDir = path.join(root, 'events');
		const outputDir = path.join(root, 'out');
		fs.mkdirSync(entitiesDir, { recursive: true });

		writeEventYaml(
			eventsDir,
			'contact_created',
			`type: contact_created
direction: change
aggregate: contact
payload:
  contact_id:
    type: uuid
`,
		);
		// contact entity referenced by the event
		writeEntityYaml(
			entitiesDir,
			'contact',
			`entity:
  name: contact
  plural: contacts
fields:
  id:
    type: uuid
    required: true
`,
		);

		const result = await generateEventCodegen({
			entitiesDir, nonEntityDirs: [],
			eventsDir,
			outputDir,
			dryRun: true,
		});

		expect(result.written).toBe(false);
		expect(result.eventCount).toBe(1);
		expect(result.files.map((f) => f.name)).toEqual([
			'types.ts',
			'schemas.ts',
			'registry.ts',
			'bus.ts',
			'index.ts',
		]);
		expect(fs.existsSync(outputDir)).toBe(false);

		const types = result.files.find((f) => f.name === 'types.ts');
		expect(types?.content).toContain(
			'export interface ContactCreatedEvent extends DomainEvent {',
		);
	});

	test('real run writes all five files', async () => {
		const root = mkTempRoot();
		const entitiesDir = path.join(root, 'entities');
		const eventsDir = path.join(root, 'events');
		const outputDir = path.join(root, 'out');
		fs.mkdirSync(entitiesDir, { recursive: true });
		writeEventYaml(
			eventsDir,
			'stripe_payment_received',
			`type: stripe_payment_received
direction: inbound
source: stripe
payload:
  event_id:
    type: string
`,
		);

		const result = await generateEventCodegen({
			entitiesDir, nonEntityDirs: [],
			eventsDir,
			outputDir,
		});

		expect(result.written).toBe(true);
		expect(fs.existsSync(path.join(outputDir, 'types.ts'))).toBe(true);
		expect(fs.existsSync(path.join(outputDir, 'schemas.ts'))).toBe(true);
		expect(fs.existsSync(path.join(outputDir, 'registry.ts'))).toBe(true);
		expect(fs.existsSync(path.join(outputDir, 'bus.ts'))).toBe(true);
		expect(fs.existsSync(path.join(outputDir, 'index.ts'))).toBe(true);

		const onDisk = fs.readFileSync(path.join(outputDir, 'types.ts'), 'utf-8');
		expect(onDisk).toContain('StripePaymentReceivedEvent');
	});

	test('empty project (no events, no entity events:) writes stub files', async () => {
		const root = mkTempRoot();
		const entitiesDir = path.join(root, 'entities');
		const eventsDir = path.join(root, 'events');
		const outputDir = path.join(root, 'out');
		fs.mkdirSync(entitiesDir, { recursive: true });

		const result = await generateEventCodegen({
			entitiesDir, nonEntityDirs: [],
			eventsDir,
			outputDir,
		});

		expect(result.written).toBe(true);
		expect(result.eventCount).toBe(0);

		const types = fs.readFileSync(path.join(outputDir, 'types.ts'), 'utf-8');
		expect(types).toContain('export type AppDomainEvent = never;');
		expect(types).toContain('export type EventTypeName = string;');

		const registry = fs.readFileSync(
			path.join(outputDir, 'registry.ts'),
			'utf-8',
		);
		expect(registry).toContain(
			'export const eventRegistry = {} as Record<EventTypeName, EventMetadata>;',
		);

		// A missing events/ is a warning, not an error.
		expect(result.issues.some((i) => i.severity === 'error')).toBe(false);
	});

	test('merge: top-level and entity sugar produce one registry entry, warning emitted', async () => {
		const root = mkTempRoot();
		const entitiesDir = path.join(root, 'entities');
		const eventsDir = path.join(root, 'events');
		const outputDir = path.join(root, 'out');

		writeEntityYaml(
			entitiesDir,
			'contact',
			`entity:
  name: contact
  plural: contacts
fields:
  id:
    type: uuid
    required: true
events:
  - name: contact_created
    queue: domain-events
    body:
      contact_id: uuid
`,
		);
		writeEventYaml(
			eventsDir,
			'contact_created',
			`type: contact_created
direction: change
aggregate: contact
description: top-level wins
payload:
  contact_id:
    type: uuid
  extra_field:
    type: string
`,
		);

		const result = await generateEventCodegen({
			entitiesDir, nonEntityDirs: [],
			eventsDir,
			outputDir,
		});

		expect(result.eventCount).toBe(1);
		expect(
			result.issues.some(
				(i) =>
					i.severity === 'warning' && i.type === 'event_merge_override',
			),
		).toBe(true);

		const types = fs.readFileSync(path.join(outputDir, 'types.ts'), 'utf-8');
		// Top-level wins → includes extra_field.
		expect(types).toContain('extraField: string;');
	});

	test('load error (bad event YAML) prevents writes', async () => {
		const root = mkTempRoot();
		const entitiesDir = path.join(root, 'entities');
		const eventsDir = path.join(root, 'events');
		const outputDir = path.join(root, 'out');
		fs.mkdirSync(entitiesDir, { recursive: true });
		writeEventYaml(
			eventsDir,
			'bad_event',
			`type: mismatched_type
direction: change
aggregate: contact
payload: {}
`,
		);

		const result = await generateEventCodegen({
			entitiesDir, nonEntityDirs: [],
			eventsDir,
			outputDir,
		});

		expect(result.written).toBe(false);
		expect(
			result.issues.some((i) => i.severity === 'error'),
		).toBe(true);
		expect(fs.existsSync(path.join(outputDir, 'types.ts'))).toBe(false);
	});
});

describe('collectMergedEvents (EVT-7)', () => {
	test('exposes the same merged events as generateEventCodegen', async () => {
		const root = mkTempRoot();
		const entitiesDir = path.join(root, 'entities');
		const eventsDir = path.join(root, 'events');
		const outputDir = path.join(root, 'out');

		writeEntityYaml(
			entitiesDir,
			'contact',
			`entity:
  name: contact
  plural: contacts
fields:
  id:
    type: uuid
    required: true
events:
  - name: contact_merged
    queue: domain-events
    body:
      source_id: uuid
      target_id: uuid
`,
		);

		writeEventYaml(
			eventsDir,
			'contact_created',
			`type: contact_created
direction: change
aggregate: contact
payload:
  contact_id:
    type: uuid
`,
		);

		const helper = collectMergedEvents({ entitiesDir, nonEntityDirs: [], eventsDir });
		const genRun = await generateEventCodegen({
			entitiesDir, nonEntityDirs: [],
			eventsDir,
			outputDir,
			dryRun: true,
		});

		expect(helper.events.map((e) => e.type).sort()).toEqual(
			genRun.events.map((e) => e.type).sort(),
		);
		expect(helper.events.map((e) => e.type)).toContain('contact_created');
		expect(helper.events.map((e) => e.type)).toContain('contact_merged');
	});

	test('returns empty events + warning when no dirs exist', () => {
		const root = mkTempRoot();
		const entitiesDir = path.join(root, 'missing-entities');
		const eventsDir = path.join(root, 'missing-events');

		const result = collectMergedEvents({ entitiesDir, nonEntityDirs: [], eventsDir });
		expect(result.events).toEqual([]);
		expect(result.issues.some((i) => i.type === 'no_events_dir')).toBe(true);
	});
});

// ---------------------------------------------------------------------------
// Package mode (ADR-037) — runtime imports route through the published events
// index barrel instead of vendored `../` siblings, so the generated files
// typecheck from the consumer's `src/generated/events/`.
// ---------------------------------------------------------------------------

const PKG_EVENTS_IMPORT = '@pattern-stack/codegen/runtime/subsystems/events/index';

describe('buildTypesContent — package mode', () => {
	test('DomainEvent imports from the package events index (non-empty)', () => {
		const content = buildTypesContent([contactCreated], 'package');
		expect(content).toContain(
			`import type { DomainEvent } from '${PKG_EVENTS_IMPORT}';`,
		);
		expect(content).not.toContain("'../event-bus.protocol'");
	});

	test('empty case also routes DomainEvent through the package', () => {
		const content = buildTypesContent([], 'package');
		expect(content).toContain(
			`import type { DomainEvent } from '${PKG_EVENTS_IMPORT}';`,
		);
		expect(content).not.toContain("'../event-bus.protocol'");
	});

	test('vendored (default) is unchanged', () => {
		expect(buildTypesContent([contactCreated])).toContain(
			"import type { DomainEvent } from '../event-bus.protocol';",
		);
	});
});

describe('buildBusContent — package mode', () => {
	test('all three runtime imports route through the package events index', () => {
		const content = buildBusContent([], 'package');
		expect(content).toContain(
			`import { EVENT_BUS, EVENTS_MULTI_TENANT } from '${PKG_EVENTS_IMPORT}';`,
		);
		expect(content).toContain(
			`import { MissingTenantIdError } from '${PKG_EVENTS_IMPORT}';`,
		);
		expect(content).toContain(
			`import type { IEventBus, DrizzleTransaction } from '${PKG_EVENTS_IMPORT}';`,
		);
		// No vendored `../` runtime imports survive.
		expect(content).not.toContain("'../events.tokens'");
		expect(content).not.toContain("'../events-errors'");
		expect(content).not.toContain("'../event-bus.protocol'");
		// Intra-generated sibling imports stay relative.
		expect(content).toContain("import { eventPayloadSchemas } from './schemas';");
		expect(content).toContain("import { getEventMetadata } from './registry';");
	});

	test('vendored (default) keeps the `../` runtime imports', () => {
		const content = buildBusContent([]);
		expect(content).toContain(
			"import { EVENT_BUS, EVENTS_MULTI_TENANT } from '../events.tokens';",
		);
		expect(content).toContain(
			"import { MissingTenantIdError } from '../events-errors';",
		);
		// (the HEADER banner legitimately names @pattern-stack/codegen — assert on
		// the package IMPORT specifier instead)
		expect(content).not.toContain(PKG_EVENTS_IMPORT);
	});
});

describe('buildEventCodegenContents — package mode', () => {
	test('emits all five files; types/bus carry package imports', () => {
		const files = buildEventCodegenContents([], 'package');
		expect(files.map((f) => f.name)).toEqual([
			'types.ts',
			'schemas.ts',
			'registry.ts',
			'bus.ts',
			'index.ts',
		]);
		const byName = Object.fromEntries(files.map((f) => [f.name, f.content]));
		expect(byName['types.ts']).toContain(PKG_EVENTS_IMPORT);
		expect(byName['bus.ts']).toContain(PKG_EVENTS_IMPORT);
		// schemas/registry/index have no runtime imports → no package import
		// specifier (the HEADER banner names the package, so check the specifier).
		expect(byName['schemas.ts']).not.toContain(PKG_EVENTS_IMPORT);
		expect(byName['registry.ts']).not.toContain(PKG_EVENTS_IMPORT);
	});

	test('vendored default emits the same five files with `../` imports', () => {
		const files = buildEventCodegenContents([]);
		const byName = Object.fromEntries(files.map((f) => [f.name, f.content]));
		expect(byName['bus.ts']).toContain("'../events.tokens'");
		expect(byName['bus.ts']).not.toContain(PKG_EVENTS_IMPORT);
	});
});
