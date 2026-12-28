/**
 * SYNC-DELETE-1: `deleted_at_source`, the column of a synced entity with `soft_delete` that says the source deleted the
 * row. Where it comes from, and that it stays inside: no body takes it and nothing that leaves the server has it.
 */
import { describe, expect, it } from 'bun:test';

import { tableFields } from '../../derived/rows/fields';
import { answerColumns, inputColumns, outputColumns } from '../../derived/tables/columns';
import { entityTableColumns, type EntityTableDefinition } from '../../derived/tables/entity';
import { validateSyncDeletes } from '../../parser/validate-sync-deletes';
import { EntityDefinitionSchema } from '../../schema/entity-definition.schema';
import type { DefinitionSet } from './_inputs';
import { renderAllBackendFiles } from './_render';

type Entity = DefinitionSet['entities'][number];

const order = (pattern: string, behaviors: string[]) =>
	({
		entity: { name: 'purchase', plural: 'purchases', pattern },
		behaviors,
		fields: { name: { type: 'string', required: true } },
	}) as Entity;

const SYNCED = order('Integrated', ['timestamps', 'soft_delete']);

function columnsOf(definition: Entity) {
	const table = definition as unknown as EntityTableDefinition;
	return entityTableColumns({
		definition: table,
		definitionOf: () => {
			throw new Error('no other entity');
		},
		tenancyColumn: 'tenant_id',
		behaviorsTimezone: true,
	});
}

const source = (definition: Entity) => columnsOf(definition).find((c) => c.name === 'deleted_at_source');

describe('deleted_at_source', () => {
	it('is on a synced entity with soft_delete, a nullable moment in the zone of deleted_at', () => {
		expect(source(SYNCED)).toMatchObject({
			prop: 'deletedAtSource',
			origin: 'integration:deleted_at_source',
			kind: 'instant',
			nullable: true,
			withTimezone: true,
		});
		const zoneless = order('Integrated', [{ name: 'soft_delete', timezone: false }] as never);
		expect(source(zoneless)?.withTimezone).toBe(columnsOf(zoneless).find((c) => c.name === 'deleted_at')!.withTimezone);
	});

	it('is on no other entity', () => {
		expect(source(order('Base', ['soft_delete']))).toBeUndefined();
		expect(source(order('Integrated', ['timestamps']))).toBeUndefined();
	});

	it('is taken by no create or update body', () => {
		const taken = inputColumns(columnsOf(SYNCED), []).map((c) => c.name);
		expect(taken).toContain('name');
		expect(taken).not.toContain('deleted_at_source');
	});

	it('is in no answer, feed or client type', () => {
		const columns = columnsOf(SYNCED);
		expect(outputColumns(columns).map((c) => c.name)).toContain('deleted_at');
		expect(outputColumns(columns).map((c) => c.name)).not.toContain('deleted_at_source');
		// What a read selects and a live feed sends.
		expect(answerColumns(columns)).not.toContain('deletedAtSource');
		expect(tableFields(SYNCED as unknown as EntityTableDefinition, columns).map((f) => f.prop)).not.toContain('deletedAtSource');
	});

	it('is in no DTO, so in no OpenAPI: only the table has it, and the service’s list of columns no list sorts by', () => {
		const files = renderAllBackendFiles({ entities: [SYNCED], junctions: [] }, ['purchase']);
		const naming = [...files].filter(([, text]) => /deletedAtSource|deleted_at_source/.test(text)).map(([path]) => path);
		expect(files.size).toBeGreaterThan(5);
		expect(naming).toEqual(['src/modules/purchases/purchase.entity.ts', 'src/modules/purchases/purchase.service.ts']);
		expect(files.get('src/modules/purchases/purchase.service.ts')).toContain("'deletedAtSource'].includes(sortColumn)");
	});

	it('is a name a field of that entity can’t take, said over the whole set', () => {
		const taken = { ...SYNCED, fields: { deleted_at_source: { type: 'datetime' } } };
		// Not by the file alone: an app's pattern, not loaded when a file is first read, can be what gives `soft_delete`.
		expect(EntityDefinitionSchema.safeParse(taken).success).toBe(true);
		const issues = validateSyncDeletes([], { definitions: [EntityDefinitionSchema.parse(taken)], junctions: [], tenantEntity: null, tenancyColumn: 'tenant_id', tablePrefix: '' });
		expect(issues.map((i) => i.severity)).toEqual(['error']);
		expect(issues[0]!.message).toContain("'deleted_at_source' column that a synced entity");
	});
});
