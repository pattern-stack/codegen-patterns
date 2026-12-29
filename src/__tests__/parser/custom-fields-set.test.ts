/** `custom_fields:` across files (FIELDS-1): the names it takes in the database. */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';

import { entityTableOwners, sqlTableCollisionMessage, sqlTableCollisions } from '../../config/table-naming';
import { loadEntities } from '../../parser/load-entities';
import { inheritanceCounterparts } from '../../parser/validate-inheritance';
import { validateVersions } from '../../parser/validate-versions';
import { withCustomFieldColumns } from '../../schema/custom-fields';
import { validateCustomFields } from '../../parser/validate-custom-fields';
import { validateIndexNames } from '../../parser/validate-index-names';
import { DEFAULT_TARGET_PAIR } from '../../targets/pairs';
import { exampleDefinitions, writeExample } from '../_custom-fields';

let dir: string;
let entitiesDir: string;
beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), 'custom-fields-set-'));
	entitiesDir = writeExample(dir);
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

function messages(): string[] {
	const { entities } = loadEntities(entitiesDir, { tablePrefix: '', nonEntityDirs: [] });
	return validateIndexNames(entities, { tenancyColumn: 'tenant_id', target: DEFAULT_TARGET_PAIR }).map((i) => i.message);
}

/** An entity of the author's whose index takes `name`. */
const taking = (name: string) =>
	writeFileSync(
		join(entitiesDir, 'order.yaml'),
		`entity: { name: order, plural: orders }\nfields:\n  total: { type: integer }\nindexes:\n  - { name: ${name}, fields: [total] }\n`,
	);

describe('the index names custom fields take', () => {
	test('the example has no two alike', () => {
		expect(messages()).toEqual([]);
	});

	test.each([
		'customer_field_values_text_value_idx',
		'customer_field_values_warehouse_value_idx',
		'customer_field_choices_option_id_idx',
		'field_definitions_key_uniq',
		'field_options_key_uniq',
	])('%s', (name) => {
		taking(name);
		expect(messages()).toHaveLength(1);
		expect(messages()[0]).toContain(`both name an index '${name}'`);
	});

	test.each(['customer_field_values', 'customer_field_choices'])('an index named as the table %s', (name) => {
		taking(name);
		expect(messages()).toHaveLength(1);
		expect(messages()[0]).toContain(`names an index '${name}', which is the table of`);
	});
});

const load = () => loadEntities(entitiesDir, { tablePrefix: '', nonEntityDirs: [] }).entities;

describe('what the four are rendered with', () => {
	test.each(['customer', 'warehouse', 'field_definition', 'field_option'])('%s brings the other three', (name) => {
		const others = ['customer', 'warehouse', 'field_definition', 'field_option'].filter((n) => n !== name);
		expect(inheritanceCounterparts(load(), new Set([name]), { tenancyColumn: 'tenant_id', tenantEntity: null }).sort()).toEqual(others.sort());
	});
});

describe('the SQL tables custom fields take', () => {
	test("an entity of the author's on one is a collision", () => {
		writeFileSync(join(entitiesDir, 'order.yaml'), 'entity: { name: order, plural: orders, table: customer_field_choices }\nfields:\n  total: { type: integer }\n');
		const collisions = sqlTableCollisions(load().flatMap(entityTableOwners));
		expect(collisions.map(sqlTableCollisionMessage)).toEqual([expect.stringContaining("custom fields of 'customer'")]);
	});
});

/** What the set check says of the example, edited. */
function refusals(edit?: (docs: Record<string, any>) => void, tenancyColumn = 'tenant_id'): string[] {
	const definitions = exampleDefinitions(edit);
	return validateCustomFields(
		definitions.map((d) => ({ definition: withCustomFieldColumns(d, definitions) })),
		{ tenancyColumn, tablePrefix: '' },
	).map((i) => i.message);
}
const shared = (doc: any) => {
	delete doc.tenant_scoped;
	delete doc.fields.tenant_id;
};
const tie = "'field_option' holds the options of 'field_definition', so it needs under 'relationships:' field: { type: part_of, target: field_definition, foreign_key: field_id, inverse: options, match: [type] }.";
const entity = (name: string) => ({ entity: { name, plural: `${name}s` }, fields: { total: { type: 'integer' } } });

describe('the refusals over the set', () => {
	test('the example passes, and so does an app in which everything is shared', () => {
		expect(refusals()).toEqual([]);
		expect(refusals((d) => Object.values(d).forEach(shared))).toEqual([]);
	});

	// Every case of it: `open-definitions.test.ts`.
	test("a tenant's entity with shared definitions: refused while a way in writes them", () => {
		const definitions = (over: object) => refusals((d) => [d.field_definition, d.field_option].forEach((doc) => (shared(doc), Object.assign(doc, over))));
		expect(definitions({})).toEqual([expect.stringContaining("'customer' belongs to a tenant, and 'field_definition', which defines its custom fields, doesn't")]);
		expect(definitions({ generate: { writes: false } })).toEqual([]);
	});

	test.each<[string, (d: Record<string, any>) => void, string[]]>([
		[
			'no definitions',
			(d) => (delete d.field_definition, delete d.field_option),
			["'customer' has custom fields, and no entity defines them: write 'defines_custom_fields: { options: <entity> }' on the one that does."],
		],
		[
			'two definitions',
			(d) => (d.label = { ...structuredClone(d.field_definition), entity: { name: 'label', plural: 'labels' } }),
			["'field_definition' and 'label' both say 'defines_custom_fields'. A project has one set of custom fields: take it off one of them."],
		],
		[
			'no entity with custom fields',
			(d) => delete d.customer.custom_fields,
			["'field_definition' defines custom fields, and no entity has any: add 'custom_fields: true' to one."],
		],
		['a missing options entity', (d) => delete d.field_option, ["defines_custom_fields.options names 'field_option', and there is no such entity."]],
		['a missing reference', (d) => delete d.warehouse, ["custom_fields.references names 'warehouse', and there is no such entity."]],
		[
			'a reference to a person (PEOPLE-1)',
			(d) => (shared(d.warehouse), (d.warehouse.seen_through = 'member')),
			[
				"custom_fields.references names 'warehouse', whose rows are people seen through a membership ('seen_through'): a custom field can't point at a person yet. " +
					"Take it out, and give 'customer' a belongs_to to 'warehouse'.",
			],
		],
		[
			'a reference to a part of a person',
			(d) => {
				shared(d.warehouse);
				d.client = { ...structuredClone(d.warehouse), entity: { name: 'client', plural: 'clients' }, seen_through: 'member' };
				d.member = { entity: { name: 'member', plural: 'members' }, tenant_scoped: true, fields: {}, relationships: { client: { type: 'belongs_to', target: 'client', foreign_key: 'client_id' } } };
				d.warehouse.relationships = { client: { type: 'part_of', target: 'client', foreign_key: 'client_id', inverse: 'warehouses' } };
			},
			[
				"custom_fields.references names 'warehouse', whose rows are read only with people seen through a membership ('seen_through'): a custom field can't point at one yet. " +
					"Take it out, and give 'customer' a belongs_to to 'warehouse'.",
			],
		],
		['an option not tied by type', (d) => delete d.field_option.relationships.field.match, [tie]],
		['an option that refers instead', (d) => (d.field_option.relationships.field = { type: 'belongs_to', target: 'field_definition', foreign_key: 'field_id', match: ['type'] }), [tie]],
		...(['key', 'position', 'type'] as const).map((column): [string, (d: Record<string, any>) => void, string[]] => [
			`an option that declares ${column}`,
			(d) => (d.field_option.fields[column] = { type: 'string' }),
			[`'field_option' holds the options of custom fields, so codegen adds 'key', 'position' and 'type' with their rules: remove '${column}' under 'fields:'.`],
		]),
		[
			"a shared entity, a tenant's definitions",
			(d) => (shared(d.customer), delete d.customer.custom_fields.references),
			["'customer' is shared by every tenant, and 'field_definition' is a tenant's: a value would be one tenant's on a row every tenant reads. Make 'customer' tenant_scoped, or 'field_definition' shared."],
		],
		[
			"a shared entity, a tenant's reference",
			(d) => (shared(d.customer), shared(d.field_definition), shared(d.field_option)),
			["'customer' is shared by every tenant, so its custom fields can't point at 'warehouse', which is a tenant's."],
		],
		[
			'a shared entity, and a reference to the tenant itself (TEN-2)',
			(d) => {
				Object.values(d).forEach(shared);
				d.order = { ...entity('order'), tenant_scoped: true, relationships: { warehouse: { type: 'belongs_to', target: 'warehouse', foreign_key: 'tenant_id' } } };
			},
			["'customer' is shared by every tenant, so its custom fields can't point at 'warehouse', which is a tenant's."],
		],
	])('%s', (_name, edit, expected) => {
		expect(refusals(edit)).toEqual(expected);
	});

	test.each(['customer', 'field_definition', 'warehouse'])('%s with a tenant column that can be empty, once', (name) => {
		const found = refusals((d) => {
			d[name].fields.tenant_id = { type: 'uuid', nullable: true };
			d.order = { ...entity('order'), tenant_scoped: true, custom_fields: true };
			d.order.fields.tenant_id = { type: 'uuid', required: true };
		});
		expect(found).toHaveLength(1);
		expect(found[0]).toStartWith(`the tenant column 'tenant_id' of '${name}' can be NULL. The custom fields of '`);
		expect(found[0]).toEndWith("' carry the tenant in their keys, so a row with none could have no value: remove 'nullable: true' from the field 'tenant_id'.");
	});

	test("the tenant column codegen adds is NOT NULL, so there is nothing to declare; one that says nullable is refused", () => {
		const added = (tenant_scoped: unknown) => refusals((d) => (delete d.customer.fields.tenant_id, (d.customer.tenant_scoped = tenant_scoped)));
		expect(added(true)).toEqual([]);
		expect(added({ nullable: true })).toEqual([
			"the tenant column 'tenant_id' of 'customer' can be NULL. The custom fields of 'customer' carry the tenant in their keys, so a row with none could have no value: remove 'nullable: true' from tenant_scoped.",
		]);
	});

	test.each(['customer_field_value', 'customer_field_choice'])("an entity of the author's called %s", (name) => {
		expect(refusals((d) => (d[name] = entity(name)))).toEqual([
			`'${name}' is the table codegen makes for the custom fields of 'customer': give your entity another name.`,
		]);
	});

	const renamed = (name: string) => (d: Record<string, any>) => (d.customer.entity = { name, plural: `${name}s` });

	test.each<[string, string, string]>([
		['field', 'tenant_id', 'field_id'],
		['option', 'tenant_id', 'option_id'],
		['tenant', 'tenant_id', 'tenant_id'],
		['organization', 'organization_id', 'organization_id'],
	])("an entity called '%s' would have a column twice", (name, tenancyColumn, column) => {
		const found = refusals((d) => {
			renamed(name)(d);
			if (tenancyColumn === 'tenant_id') return;
			for (const doc of Object.values(d)) {
				doc.fields[tenancyColumn] = doc.fields.tenant_id;
				delete doc.fields.tenant_id;
			}
		}, tenancyColumn);
		expect(found).toEqual([`'${name}' has custom fields, and the table of its values would have two columns '${column}': give the entity another name.`]);
	});

	test.each(['key', 'position', 'type'])("an option with a key column called '%s'", (column) => {
		const found = refusals((d) => {
			d.field_option.relationships.kind = { type: 'belongs_to', target: 'warehouse', foreign_key: column };
		});
		expect(found).toEqual([
			`'field_option' holds the options of custom fields, so codegen adds 'key', 'position' and 'type' with their rules: remove 'foreign_key: ${column}' under 'relationships.kind'.`,
		]);
	});

	test.each(['customer_field_values', 'customer_field_choices'])("an entity of the author's with 'plural: %s'", (plural) => {
		expect(refusals((d) => (d.other = { ...entity('other'), entity: { name: 'other', plural, table: 'others' } }))).toEqual([
			`'other' has 'plural: ${plural}', the name of a table codegen makes for the custom fields of 'customer': give your entity another plural.`,
		]);
	});

	test.each([
		['customer_field_value_insert', 'CustomerFieldValueInsert'],
		['customer_field_choice_insert', 'CustomerFieldChoiceInsert'],
	])("an entity of the author's called %s", (name, type) => {
		expect(refusals((d) => (d[name] = entity(name)))).toEqual([
			`'${name}' has the class name '${type}', a type codegen makes for the custom fields of 'customer': give your entity another name.`,
		]);
	});

	test("a part's 'inverse: fields' on an entity with custom fields", () => {
		const line = { type: 'part_of', target: 'customer', foreign_key: 'customer_id', inverse: 'fields' };
		const found = refusals((d) => (d.line = { ...entity('line'), tenant_scoped: true, relationships: { customer: line } }));
		expect(found).toEqual([
			"'customer' has custom fields, and its answers keep them under 'fields': rename the parts 'fields' ('inverse:' of 'line.relationships.customer').",
		]);
	});

	test('a version with custom fields is refused', () => {
		writeFileSync(
			join(entitiesDir, 'plan.yaml'),
			'entity: { name: plan, plural: plans }\nfields:\n  name: { type: string }\n',
		);
		writeFileSync(
			join(entitiesDir, 'revision.yaml'),
			'entity: { name: revision, plural: revisions }\ncustom_fields: true\nrelationships:\n  plan: { type: version_of, target: plan, foreign_key: plan_id, inverse: versions }\nfields:\n  note: { type: string }\n',
		);
		expect(validateVersions(load(), { junctions: [] }).map((i) => i.message)).toContainEqual(
			expect.stringContaining("custom fields are not built"),
		);
	});
});
