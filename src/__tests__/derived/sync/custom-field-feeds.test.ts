/**
 * EAV-1 — what a custom-field value table streams (SYNC-1), and why closing it takes `api: false`. The refusal is
 * `validateCustomFields`'s; this is the derivation it is about, read as `codegen project sync` reads it, and the rule a
 * caller's feed gets (`feedRule`).
 */

import { describe, expect, it } from 'bun:test';
import { pgTable, uuid } from 'drizzle-orm/pg-core';

import { tableScope, UNSCOPED, type ScopeConfig } from '../../../../runtime/base-classes/scope-filters';
import { feedRule } from '../../../../runtime/sync/feed-rule';
import { scopeOfEntity } from '../../../emitters/relations/scope';
import { safeValidateEntityDefinition } from '../../../schema/entity-definition.schema';
import { entity, syncOf, withFrontend, type Doc } from './_sync';

const TENANT: Doc = { tenant_scoped: true };
const lead = entity('lead', {}, { ...TENANT, eav: true, fields: { name: { type: 'string', required: true }, user_id: { type: 'uuid', required: true } } });
const definitions = entity('field_definition', {}, { fields: { entity_type: { type: 'string', required: true }, key: { type: 'string', required: true } } });
const values = (extra: Doc = {}, block: Doc = {}) =>
	entity('field_value', block, {
		eav_value_table: true,
		eav_definition_table: 'field_definition',
		fields: {
			entity_type: { type: 'string', required: true },
			entity_id: { type: 'uuid', required: true },
			field_definition_id: { type: 'uuid', required: true },
			user_id: { type: 'uuid', required: true },
			value: { type: 'json', required: true },
		},
		...extra,
	});
/** The value table's feed in a project that streams everything, or none. */
const feedOf = async (value: Doc, config: Doc = withFrontend()) => {
	const sync = await syncOf([lead, definitions, value], config);
	return sync.feeds.find((f) => f.entity === 'field_value') ?? null;
};

/** What the gateway asks Electric for, for somebody in tenant A: the scope the manifest gives the entity, and the runtime's rule. */
const TENANT_A = '11111111-1111-4111-8111-111111111111';
const field_values = pgTable('field_values', { id: uuid('id').primaryKey(), tenantId: uuid('tenant_id') });
function ruleOf(value: Doc) {
	const parsed = safeValidateEntityDefinition(value);
	if (!parsed.success) throw new Error(JSON.stringify(parsed.error.issues));
	const scope = scopeOfEntity('field_value', {
		definitions: () => [parsed.data],
		definitionOf: () => parsed.data,
		pluralOf: () => 'field_values',
		tenancyColumn: 'tenant_id',
		tablePrefix: '',
	});
	return feedRule(tableScope(field_values, { ...UNSCOPED, ...scope } as ScopeConfig), { userId: 'user-1', tenantId: TENANT_A }, 'FieldValues');
}

describe('the feed of a custom-field value table', () => {
	it("open, it streams every tenant's values, and the lead's own feed keeps to the tenant", async () => {
		const sync = await syncOf([lead, definitions, values()], withFrontend());
		const tenantOf = Object.fromEntries(sync.feeds.map((f) => [f.id, f.tenantColumn]));
		expect(tenantOf).toMatchObject({ leads: 'tenant_id', field_values: null });
		expect(sync.issues).toEqual([]);
		expect(ruleOf(values())).toEqual({ table: '"field_values"', where: null, params: {} });
	});

	it('`generate: { commands: false }` alone leaves the feed: a feed runs no command', async () => {
		expect(await feedOf(values({ generate: { commands: false } }))).toMatchObject({ tenantColumn: null });
		// …and so does its own `sync:`, in a project with no frontend.
		expect(await feedOf(values({ generate: { commands: false } }, { sync: 'electric' }), {})).toMatchObject({ tenantColumn: null });
	});

	it('closed, it has none, and its table is published for nobody', async () => {
		const sync = await syncOf([lead, definitions, values({ api: false, generate: { commands: false } })], withFrontend());
		expect(sync.feeds.map((f) => f.id)).toEqual(['field_definitions', 'leads']);
		expect(sync.tables).toEqual(['field_definitions', 'leads']);
		expect(sync.issues).toEqual([]);
	});

	it('with a tenant, its feed is filtered by it', async () => {
		expect(await feedOf(values(TENANT))).toMatchObject({ tenantColumn: 'tenant_id', readsTables: ['field_values'] });
		expect(ruleOf(values(TENANT))).toEqual({ table: '"field_values"', where: '"tenant_id" IS NOT NULL AND "tenant_id" = $1', params: { '1': TENANT_A } });
	});
});
