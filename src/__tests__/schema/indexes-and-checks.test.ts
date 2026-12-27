/**
 * `indexes:` and `checks:` in the entity YAML (DDL-1): what one entry can't say, refused at its own path. What needs the
 * table's columns, its tenancy or the database is `derived/constraints/declared.test.ts`.
 */

import { describe, expect, it } from 'bun:test';
import { codegenMessages } from '../../schema/zod';
import { EntityDefinitionSchema } from '../../schema/entity-definition.schema';

const problems = (over: Record<string, unknown>) => {
	const r = EntityDefinitionSchema.safeParse(
		{ entity: { name: 'invoice', plural: 'invoices' }, fields: { number: { type: 'string', required: true } }, ...over },
		{ error: codegenMessages },
	);
	return r.success ? [] : r.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`);
};
const index = (entry: Record<string, unknown>) => problems({ indexes: [entry] });

describe('indexes:', () => {
	it.each([
		[{ fields: ['number'] }],
		[{ fields: ['a', { field: 'b', order: 'desc', nulls: 'last', opclass: 'text_pattern_ops' }], tenant: false }],
		[{ fields: [{ expression: 'lower(number)', order: 'desc' }], name: 'invoices_number_lower_idx' }],
		[{ fields: ['a'], where: 'deleted_at IS NULL', name: 'invoices_live_idx', using: 'btree' }],
		[{ fields: ['labels'], using: 'gin' }],
		[{ fields: [{ field: 'labels', opclass: 'jsonb_path_ops' }], using: 'gin' }],
	])('accepts %j', (entry) => {
		expect(index(entry)).toEqual([]);
	});

	it.each([
		[{ fields: [] }, 'indexes.0.fields: indexes entries need at least one field'],
		[
			{ fields: ['a', { field: 'b', expression: 'lower(b)' }], name: 'x' },
			"indexes.0.fields.1.expression: give 'field' (a column name) or 'expression' (SQL over this table's columns), exactly one of them",
		],
		[
			{ fields: [{ order: 'desc' }] },
			"indexes.0.fields.0.field: give 'field' (a column name) or 'expression' (SQL over this table's columns), exactly one of them",
		],
		[{ fields: ['a'], where: 'a > 0' }, "indexes.0.name: 'name' is required with 'where': write one that says what the index is for"],
		[
			{ fields: [{ expression: 'lower(a)' }] },
			"indexes.0.name: 'name' is required with an expression: write one that says what the index is for",
		],
		[
			{ fields: [{ field: 'labels', order: 'desc' }], using: 'gin' },
			"indexes.0.fields.0.order: a gin index keeps no order: remove 'order', or remove 'using: gin'",
		],
		[
			{ fields: [{ field: 'labels', nulls: 'first' }], using: 'gin' },
			"indexes.0.fields.0.nulls: a gin index keeps no order: remove 'nulls', or remove 'using: gin'",
		],
		[{ fields: ['a'], name: 'Bad-Name' }, 'indexes.0.name: indexes name must be a lowercase snake_case identifier'],
		[{ fields: ['a'], name: 'a'.repeat(64) }, 'indexes.0.name: indexes name is at most 63 characters (Postgres truncates longer names)'],
		[
			{ fields: ['a'], tenant: true },
			"indexes.0.tenant: indexes tenant takes only 'false' (no tenant column in front); leave it out otherwise",
		],
		[{ fields: ['a'], using: 'hash' }, 'indexes.0.using: Invalid option: expected one of "btree"|"gin", received "hash"'],
	])('refuses %j', (entry, message) => {
		expect(index(entry)).toEqual([message]);
	});

	it('an operator class is an identifier: it is printed as SQL', () => {
		expect(index({ fields: [{ field: 'a', opclass: 'x) desc' }] }).join()).toContain('opclass must be a lowercase snake_case identifier');
	});
});

describe('unique_indexes: an expression, and a global rule', () => {
	const unique = (entry: Record<string, unknown>, over: Record<string, unknown> = {}) => problems({ unique_indexes: [entry], ...over });

	it.each([
		[{ fields: ['number', { expression: 'lower(number)' }], name: 'invoices_number_lower_uniq' }],
		[{ fields: ['number'], tenant: false }],
	])('accepts %j', (entry) => {
		expect(unique(entry)).toEqual([]);
	});

	it.each([
		[
			{ fields: [{ expression: 'lower(number)', order: 'desc' }], name: 'x' },
			"unique_indexes.0.fields.0.order: a unique key is a column name or { expression }: 'order' says nothing about what is unique. For an ordered read add an 'indexes:' entry",
		],
		// `indexes:` takes this form; a unique key has nothing to add to a column, so it is the name.
		[{ fields: [{ field: 'number' }] }, 'unique_indexes.0.fields.0: a unique key is a column name or { expression }: write the name itself, number'],
		[
			{ fields: [{ expression: ' ' }], name: 'x' },
			"unique_indexes.0.fields.0: a unique key is a column name or { expression }, and an expression is SQL text over this table's columns",
		],
		[{ fields: [{ expression: 'lower(number)' }] }, "unique_indexes.0.name: 'name' is required with an expression: write one that says what is unique"],
		[
			{ fields: [{ expression: 'lower(number)' }], name: 'x', nulls_not_distinct: true },
			"unique_indexes.0.nulls_not_distinct: an expression and 'nulls_not_distinct: true' cannot be combined: drizzle-orm 1.0.0-rc.4 has no NULLS NOT DISTINCT option on an index over one",
		],
		[
			{ fields: ['number'], tenant: true },
			"unique_indexes.0.tenant: unique_indexes tenant takes only 'false' (one value across every tenant); leave it out otherwise",
		],
		[
			{ fields: ['number'], tenant: false, natural_key: true },
			"unique_indexes.0.tenant: 'invoice': the upsert matches a row by its natural key, so with 'tenant: false' it would update another tenant's row. Remove 'tenant: false', or 'natural_key: true'.",
		],
		[
			{ fields: [{ expression: 'lower(number)' }], name: 'x', natural_key: true },
			"unique_indexes.0.fields: 'invoice': the upsert matches a row by the columns of its natural key, so an expression can't be one. List columns.",
		],
	])('refuses %j', (entry, message) => {
		expect(unique(entry)).toEqual([message]);
	});
});

describe("a range on a reference's key", () => {
	it('is refused: the column is a uuid whatever its field says, so the range would print nowhere', () => {
		expect(
			problems({
				fields: { customer_id: { type: 'integer', min: 1 } },
				relationships: { customer: { type: 'belongs_to', target: 'customer', foreign_key: 'customer_id' } },
			}),
		).toEqual(["fields.customer_id.min: 'min' does not apply to 'customer_id': it is the key of a reference and holds another row's id — remove 'min'"]);
	});
});

describe('checks:', () => {
	const check = (entry: Record<string, unknown>) => problems({ checks: [entry] });

	it('takes a name and one SQL condition, both required', () => {
		expect(check({ name: 'invoices_ok', sql: 'number > 0' })).toEqual([]);
		expect(check({ sql: 'number > 0' }).join()).toContain('checks.0.name');
		expect(check({ name: 'invoices_ok' }).join()).toContain('checks.0.sql');
		expect(check({ name: 'invoices_ok', sql: ' ' })).toEqual(['checks.0.sql: checks sql must not be blank']);
		expect(check({ name: 'No', sql: 'number > 0' })).toEqual(['checks.0.name: checks name must be a lowercase snake_case identifier']);
	});

	it("refuses the ending the generator gives a reference's match: rule, which answers as a foreign key", () => {
		expect(check({ name: 'invoices_customer_id_match_check', sql: 'number > 0' })).toEqual([
			"checks.0.name: a checks name can't end in '_match_check': the generator names a reference's 'match:' rule that way. Choose another name",
		]);
	});
});
