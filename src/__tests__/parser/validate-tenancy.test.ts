/**
 * `validateTenancy` (#791, #868): what `resolveTenancy` refuses for one entity when generating, reported over the whole
 * set, from the parsed model `entity validate` holds.
 */
import { describe, expect, it } from 'bun:test';

import { transformToEntity } from '../../parser/load-entities';
import { validateTenancy } from '../../parser/validate-tenancy';
import { EntityDefinitionSchema } from '../../schema/entity-definition.schema';

const entity = (raw: Record<string, unknown>) =>
	transformToEntity(
		{
			definition: EntityDefinitionSchema.parse({ entity: { name: 'note', plural: 'notes' }, fields: {}, ...raw }),
			filePath: '/entities/note.yaml',
		} as never,
		'',
	);
const messages = (raw: Record<string, unknown>) =>
	validateTenancy([entity(raw)], { tenancyColumn: 'tenant_id' }).map((i) => i.message);

describe('validateTenancy', () => {
	it('an emitted column, a required field and a nullable one are fine', () => {
		expect(messages({ tenant_scoped: true })).toEqual([]);
		expect(messages({ tenant_scoped: { nullable: true } })).toEqual([]);
		expect(messages({ tenant_scoped: true, fields: { tenant_id: { type: 'uuid', required: true } } })).toEqual([]);
		expect(messages({ tenant_scoped: true, fields: { tenant_id: { type: 'uuid', nullable: true } } })).toEqual([]);
	});

	it('a field that says neither is refused: the parsed model remembers that nobody said it', () => {
		expect(messages({ tenant_scoped: true, fields: { tenant_id: { type: 'uuid' } } })).toEqual([
			expect.stringContaining("the tenant column 'tenant_id' says neither 'required: true' nor 'nullable: true'"),
		]);
	});

	it('a field that is not a uuid, a column of a behavior, and nullable said in the wrong place', () => {
		expect(messages({ tenant_scoped: true, fields: { tenant_id: { type: 'string', required: true } } })[0]).toContain('must be a uuid');
		expect(messages({ tenant_scoped: { column: 'created_at' }, behaviors: ['timestamps'] })[0]).toContain("collides with the 'created_at' column");
		expect(messages({ tenant_scoped: { nullable: true }, fields: { tenant_id: { type: 'uuid', required: true } } })[0]).toContain('drop it here');
	});

	it('names the entity and its file', () => {
		const [issue] = validateTenancy([entity({ tenant_scoped: true, fields: { tenant_id: { type: 'uuid' } } })], { tenancyColumn: 'tenant_id' });
		expect(issue).toMatchObject({ severity: 'error', entity: 'note', path: '/entities/note.yaml' });
	});

	it('`tenant_scoped: {}` says nothing, and is refused by the schema', () => {
		expect(() => entity({ tenant_scoped: {} })).toThrow("tenant_scoped: write 'true'");
	});
});
