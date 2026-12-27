/** `custom_fields:` and `defines_custom_fields:` (FIELDS-1): what one file may say. */
import { describe, expect, test } from 'bun:test';

import { CUSTOM_FIELD_TYPES } from '../../schema/custom-fields';
import { EntityDefinitionSchema } from '../../schema/entity-definition.schema';
import { exampleDocuments } from '../_custom-fields';

function issuesOf(name: string, edit: (doc: any) => void = () => {}): Array<{ path: string; message: string }> {
	const doc = exampleDocuments((docs) => edit(docs[name]))[name];
	const result = EntityDefinitionSchema.safeParse(doc);
	return result.success ? [] : result.error.issues.map((i) => ({ path: i.path.join('.'), message: i.message }));
}

describe('the types of a custom field', () => {
	test('are these, in this order', () => {
		expect(Object.keys(CUSTOM_FIELD_TYPES)).toEqual(['text', 'number', 'boolean', 'date', 'moment', 'option', 'options']);
		expect(Object.values(CUSTOM_FIELD_TYPES).map((t) => t.valueColumn)).toEqual([
			'text_value',
			'number_value',
			'boolean_value',
			'date_value',
			'moment_value',
			'option_value',
			null,
		]);
	});
});

describe('the example', () => {
	test.each(['customer', 'warehouse', 'field_definition', 'field_option'])('%s passes', (name) => {
		expect(issuesOf(name)).toEqual([]);
	});

	test("'custom_fields: true' passes", () => {
		expect(issuesOf('customer', (d) => (d.custom_fields = true))).toEqual([]);
	});
});

describe('refusals of one file', () => {
	test("with 'eav: true'", () => {
		expect(issuesOf('customer', (d) => (d.eav = true))).toEqual([
			{ path: 'custom_fields', message: "'customer' has 'custom_fields' and 'eav: true', two ways to keep the same thing: remove 'eav: true'." },
		]);
	});

	test("a type's name in references:", () => {
		expect(issuesOf('customer', (d) => (d.custom_fields = { references: ['warehouse', 'option'] }))).toEqual([
			{
				path: 'custom_fields.references',
				message: "custom_fields.references: 'option' is a type of custom field. Give that entity another name, or take it out.",
			},
		]);
	});

	test('a reference listed twice', () => {
		expect(issuesOf('customer', (d) => (d.custom_fields = { references: ['warehouse', 'warehouse'] }))).toEqual([
			{ path: 'custom_fields.references', message: "custom_fields.references lists 'warehouse' twice." },
		]);
	});

	test.each([
		['field', (d: any) => (d.fields.fields = { type: 'string' }), 'fields.fields'],
		[
			'relationship',
			(d: any) => (d.relationships = { fields: { type: 'belongs_to', target: 'warehouse', foreign_key: 'warehouse_id' } }),
			'relationships.fields',
		],
		['role', (d: any) => (d.roles = { fields: { target: 'warehouse', cardinality: 'one' } }), 'roles.fields'],
	])("a %s called 'fields'", (what, edit, path) => {
		expect(issuesOf('customer', edit)).toEqual([
			{ path, message: `'customer' has custom fields, and its answers keep them under 'fields': rename the ${what} 'fields'.` },
		]);
	});

	test("an entity without custom fields may have a field called 'fields'", () => {
		expect(issuesOf('warehouse', (d) => (d.fields.fields = { type: 'string' }))).toEqual([]);
	});

	test('definitions without soft_delete', () => {
		expect(issuesOf('field_definition', (d) => (d.behaviors = ['timestamps']))).toEqual([
			{
				path: 'behaviors',
				message:
					"'field_definition' defines custom fields, so it needs 'soft_delete' under 'behaviors:'. A field in use can't be deleted for good; this is how one is retired, and its values come back with it.",
			},
		]);
	});

	test('definitions with user_tracking', () => {
		expect(issuesOf('field_definition', (d) => d.behaviors.push('user_tracking'))).toEqual([
			{
				path: 'behaviors',
				message: "'field_definition' defines custom fields and is user_tracking: what a key means would depend on who asks. Remove user_tracking.",
			},
		]);
	});

	test.each([
		['inherits', (d: any) => (d.inherits = 'record')],
		['discriminator', (d: any) => ((d.discriminator = 'kind'), (d.fields.kind = { type: 'enum', choices: ['a'], required: true }))],
	])('definitions in a family (%s)', (key, edit) => {
		expect(issuesOf('field_definition', edit)).toContainEqual({
			path: key,
			message: "'field_definition' defines custom fields, and a family can't: the keys need every column on one table.",
		});
	});

	test.each(['entity_type', 'key', 'type'])("definitions that declare '%s'", (column) => {
		expect(issuesOf('field_definition', (d) => (d.fields[column] = { type: 'string' }))).toEqual([
			{
				path: `fields.${column}`,
				message: `'field_definition' defines custom fields, so codegen adds 'entity_type', 'key' and 'type' with their rules: remove '${column}' under 'fields:'.`,
			},
		]);
	});

	const added = "'field_definition' defines custom fields, so codegen adds 'entity_type', 'key' and 'type' with their rules: ";

	test.each(['entity_type', 'key', 'type'])("definitions with a key column called '%s'", (column) => {
		const edit = (d: any) => (d.relationships = { kind: { type: 'belongs_to', target: 'warehouse', foreign_key: column } });
		expect(issuesOf('field_definition', edit)).toEqual([
			{ path: 'relationships.kind.foreign_key', message: `${added}remove 'foreign_key: ${column}' under 'relationships.kind'.` },
		]);
	});

	test("definitions with a role whose column is 'key'", () => {
		const edit = (d: any) => (d.roles = { owner: { target: 'warehouse', cardinality: 'one', column: 'key' } });
		expect(issuesOf('field_definition', edit)).toEqual([
			{ path: 'roles.owner.column', message: `${added}remove 'column: key' under 'roles.owner'.` },
		]);
	});

	test('a has_many whose key is a column of the other side passes', () => {
		const edit = (d: any) => (d.relationships = { kinds: { type: 'has_many', target: 'warehouse', foreign_key: 'key' } });
		expect(issuesOf('field_definition', edit)).toEqual([]);
	});

	test('a family member with custom fields', () => {
		const messages = issuesOf('customer', (d) => (d.inherits = 'record')).map((i) => i.message);
		expect(messages).toContain("R9 — 'customer' is a child of 'record' and declares 'custom_fields:'. Custom fields are refused anywhere in a family.");
	});

	test('insert_only with custom fields', () => {
		expect(issuesOf('customer', (d) => (d.insert_only = true))).toEqual([
			{
				path: 'custom_fields',
				message: "'customer' is insert_only: custom fields are refused: their values change after the row is added. Declare what the row holds as fields.",
			},
		]);
	});

	test('a key the schema does not know under either', () => {
		expect(issuesOf('customer', (d) => (d.custom_fields = { refs: [] }))).not.toEqual([]);
		expect(issuesOf('customer', (d) => (d.custom_fields = false))).not.toEqual([]);
		expect(issuesOf('field_definition', (d) => (d.defines_custom_fields = { options: 'field_option', extra: 1 }))).not.toEqual([]);
	});
});
