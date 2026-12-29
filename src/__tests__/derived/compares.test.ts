/**
 * SYNC-DIFF-1: what a sync compares is what it writes. For every synced entity, the keys of the sink's `compares` that
 * aren't `not_compared` are the members of the repository's write type, as the templates print it, less `externalId`
 * and the parents' external ids (a record doesn't carry those) and `fields` (the custom-field values).
 */
import { describe, expect, it } from 'bun:test';
import { join } from 'node:path';

import { buildSinkInput } from '../../cli/shared/adapter-emission-generator';
import { DEFAULT_CODEGEN_CONFIG } from '../../config/project-config';
import { comparisonOf } from '../../derived/integration/compares';
import { FieldTypeSchema } from '../../schema/entity-definition.schema';
import { findYamlFiles } from '../../utils/find-yaml-files';
import { loadEntitiesFromYaml } from '../../utils/yaml-loader';
import type { DefinitionSet } from './_inputs';
import { REPO_ROOT } from './_inputs';
import { renderEntities } from './_render';

type Entity = DefinitionSet['entities'][number];

/** Every part a key can have in a write: a user-tracked owner, both kinds of parent, the tenant, excluded and timed columns. */
const ORDERS: Entity[] = [
	{
		entity: { name: 'customer', plural: 'customers', pattern: 'Integrated' },
		fields: { name: { type: 'string', required: true } },
	},
	{
		entity: { name: 'depot', plural: 'depots', pattern: 'Base' },
		fields: { name: { type: 'string', required: true } },
	},
	{
		entity: { name: 'purchase', plural: 'purchases', pattern: 'Integrated' },
		behaviors: ['timestamps', 'soft_delete', 'user_tracking'],
		tenant_scoped: true,
		fields: {
			id: { type: 'uuid', required: true },
			tenant_id: { type: 'uuid', required: true },
			type: { type: 'string', required: true },
			total: { type: 'decimal', nullable: true },
			extra: { type: 'json', nullable: true },
			ticket_id: { type: 'uuid', nullable: true },
			deleted_at: { type: 'datetime', nullable: true },
			note: { type: 'string', nullable: true },
		},
		relationships: {
			customer: { type: 'belongs_to', target: 'customer', foreign_key: 'customer_id' },
			depot: { type: 'belongs_to', target: 'depot', foreign_key: 'depot_id', nullable: true },
		},
		integration: { sink: { exclude_fields: ['note'] } },
	},
] as Entity[];

function loaded(dir: string): Entity[] {
	const { successes, failures } = loadEntitiesFromYaml(findYamlFiles(join(REPO_ROOT, dir)));
	expect(failures).toEqual([]);
	return successes.map((s) => s.definition as unknown as Entity);
}

/** What the sink compares, and what the repository's write type takes, for one entity. */
function bothSides(set: DefinitionSet, name: string) {
	const definitions = new Map(set.entities.map((d) => [d.entity.name, d]));
	const input = buildSinkInput(
		definitions.get(name)! as never,
		'crm',
		'p',
		'./repository',
		DEFAULT_CODEGEN_CONFIG.tenancy.column,
		(target) => (definitions.get(target) as never) ?? null,
	);
	const repository = [...renderEntities(set, [name], {}, ['repository.ejs.t']).values()].join('\n');
	const block = new RegExp(`export interface \\w+IntegrationWrite \\{([\\s\\S]*?)\\n\\}`).exec(repository);
	const members = [...block![1]!.matchAll(/^\s*readonly (\w+)\??:/gm)].map((m) => m[1]!);
	const unsent = new Set(['externalId', 'fields', ...input.fkExternalKeys.map((fk) => fk.writeKey)]);
	return {
		input,
		compared: input.compares.filter((c) => c.comparison !== 'not_compared').map((c) => c.camelName).sort(),
		written: members.filter((m) => !unsent.has(m)).sort(),
	};
}

describe('what a sync compares is what it writes', () => {
	const sets: [string, Entity[]][] = [
		['the integration fixtures', loaded('test/fixtures/integration-patterns/definitions/entities')],
		['every part a key can have', ORDERS],
	];
	for (const [label, entities] of sets) {
		it(label, () => {
			const synced = entities.filter((e) => e.entity.pattern === 'Integrated');
			expect(synced.length).toBeGreaterThan(0);
			for (const e of synced) {
				const { compared, written } = bothSides({ entities, junctions: [] }, e.entity.name);
				expect([e.entity.name, compared]).toEqual([e.entity.name, written]);
			}
		});
	}

	it('gives each part its comparison', () => {
		const { input } = bothSides({ entities: ORDERS, junctions: [] }, 'purchase');
		expect(Object.fromEntries(input.compares.map((c) => [c.camelName, c.comparison]))).toEqual({
			id: 'not_compared',
			externalId: 'not_compared',
			tenantId: 'not_compared',
			type: 'text',
			total: 'decimal',
			extra: 'json',
			ticketId: 'uuid',
			deletedAt: 'moment',
			note: 'not_compared',
			userId: 'if_empty',
			customerId: 'not_compared',
			depotId: 'parent_id',
			createdAt: 'not_compared',
			updatedAt: 'not_compared',
		});
	});

	it('names a declared `id` once, and does not compare it', () => {
		const { input } = bothSides({ entities: ORDERS, junctions: [] }, 'purchase');
		expect(input.compares.filter((c) => c.camelName === 'id')).toEqual([{ camelName: 'id', comparison: 'not_compared' }]);
	});

	it('has a comparison for every field type', () => {
		expect(Object.fromEntries(FieldTypeSchema.options.map((type) => [type, comparisonOf('field', type)]))).toEqual({
			string: 'text',
			integer: 'value',
			decimal: 'decimal',
			boolean: 'boolean',
			uuid: 'uuid',
			date: 'value',
			datetime: 'moment',
			json: 'json',
			entity_ref: 'text',
			string_array: 'text',
			enum: 'text',
		});
		expect(() => comparisonOf('field', 'money')).toThrow(/field type 'money' has no row/);
	});
});
