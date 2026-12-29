/**
 * A column declared twice is refused by name: the generated table has one key per column, so the second would replace the
 * first without a word.
 */
import { describe, expect, test } from 'bun:test';
import { EntityDefinitionSchema } from '../../schema/entity-definition.schema';
import { resolveTenancy } from '../../schema/tenancy';

const str = { type: 'string' };
const note = (fields: Record<string, unknown>, rest: Record<string, unknown> = {}, head: Record<string, unknown> = {}) => ({
	entity: { name: 'note', plural: 'notes', table: 'notes', ...head },
	fields: { title: str, ...fields },
	...rest,
});
const refusals = (definition: unknown): string[] => {
	const result = EntityDefinitionSchema.safeParse(definition);
	return result.success ? [] : result.error.issues.map((i) => i.message);
};
const author = (foreignKey: string, type = 'belongs_to') => ({ type, target: 'author', foreign_key: foreignKey });

describe('a declared column that codegen adds too', () => {
	test.each([
		['timestamps', 'created_at'],
		['timestamps', 'updated_at'],
		['soft_delete', 'deleted_at'],
		['external_id_tracking', 'external_id'],
		['external_id_tracking', 'provider'],
		['external_id_tracking', 'provider_metadata'],
	])('%s beside a field %s', (behavior, column) => {
		expect(refusals(note({ [column]: str }, { behaviors: [behavior] }))).toEqual([
			`'note': '${column}' would be on the table twice: the field '${column}' declares it, and the '${column}' column of the ` +
				`'${behavior}' behavior is added by codegen. Remove the field '${column}', or remove the '${behavior}' behavior.`,
		]);
	});

	test('a behavior a pattern implies', () => {
		expect(refusals(note({ external_id: str }, {}, { pattern: 'Integrated' }))).toEqual([
			"'note': 'external_id' would be on the table twice: the field 'external_id' declares it, and the 'external_id' column of " +
				"the 'external_id_tracking' behavior (implied by pattern: Integrated) is added by codegen. Remove the field 'external_id', or remove the pattern.",
		]);
	});

	test.each([
		['updated_at', ['timestamps']],
		['id', []],
		['external_id', ['external_id_tracking']],
	])('a key on %s', (column, behaviors) => {
		const [message] = refusals(note({}, { behaviors, relationships: { author: author(column) } }));
		expect(message).toContain(`'note': '${column}' would be on the table twice: the key '${column}' of relationship 'author'`);
	});

	test('a role’s key', () => {
		const roles = { owner: { target: 'author', cardinality: 'one', column: 'updated_at' } };
		expect(refusals(note({}, { behaviors: ['timestamps'], roles })).join('\n')).toContain("the key 'updated_at' of role 'owner'");
	});
});

describe('two names that become one key', () => {
	test.each([
		['updatedAt', ['timestamps'], 'updated_at'],
		['userId', ['user_tracking'], 'user_id'],
		['providerMetadata', ['external_id_tracking'], 'provider_metadata'],
	])('a field %s beside the added column', (field, behaviors, column) => {
		const [message] = refusals(note({ [field]: str }, { behaviors }));
		expect(message).toContain(`'${column}' and '${field}' both become the key '${field}'`);
		expect(message).toContain(`Rename or remove the field '${field}'`);
	});

	test('a version’s column and custom fields’ own', () => {
		const version = { relationships: { author: { ...author('author_id', 'version_of'), inverse: 'versions' } } };
		expect(refusals(note({ frozenAt: str }, version)).join('\n')).toContain("'frozen_at' and 'frozenAt' both become");
		expect(refusals(note({ entityType: str }, { defines_custom_fields: { options: 'choice' } })).join('\n')).toContain(
			"'entity_type' and 'entityType' both become",
		);
	});

	test('two declarations', () => {
		expect(refusals(note({ due_at: str, dueAt: str }))).toEqual([
			"'note': the field 'due_at' and the field 'dueAt' both become the key 'dueAt', so the table would have one of them. Rename or remove one.",
		]);
		expect(refusals(note({ authorId: str }, { relationships: { author: author('author_id') } })).join('\n')).toContain(
			"the field 'authorId' and the key 'author_id' of relationship 'author' both become the key 'authorId'",
		);
	});

	test('the tenant column', () => {
		expect(() => resolveTenancy('note', note({ tenantId: str }, { tenant_scoped: true }), 'tenant_id')).toThrow(
			"'tenant_id' and 'tenantId' both become the key 'tenantId'",
		);
	});
});

describe('a declaration the column takes', () => {
	test.each([
		['a declared user column', note({ user_id: { type: 'uuid', required: true } }, { behaviors: ['user_tracking'] })],
		['a declared key of a belongs_to', note({ author_id: { type: 'uuid' } }, { relationships: { author: author('author_id') } })],
		['a time column no behavior adds', note({ updated_at: str })],
		['a declared id', note({ id: { type: 'uuid' } })],
		['a declared tenant column', note({ tenant_id: { type: 'uuid', required: true } }, { tenant_scoped: true })],
	])('%s', (_name, definition) => {
		expect(refusals(definition)).toEqual([]);
		expect(() => resolveTenancy('note', definition as never, 'tenant_id')).not.toThrow();
	});
});
