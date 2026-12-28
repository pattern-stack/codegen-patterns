/**
 * Custom fields in a query string (FIELDS-2, `runtime/http/query-fields.ts`), and the schema that checks them after
 * (`customFieldsFilterSchema`): every way in hands a command the same `fields`.
 */
import { describe, expect, test } from 'bun:test';
import { z } from 'zod';

import { customFieldsFilterSchema } from '../../../runtime/http/custom-fields';
import { listQuerySchema } from '../../../runtime/http/pagination';
import { customFieldIn, queryWithFields } from '../../../runtime/http/query-fields';
import { InvalidInputError } from '../../../runtime/validation-error';

const ISSUE = { path: ['fields'], code: 'unrecognized_keys', message: 'Write a filter by a custom field as fields.<key>=<value>, with no brackets around the key.' };
const refused = (query: unknown) => {
	try {
		return { taken: queryWithFields(query) };
	} catch (err) {
		if (!(err instanceof InvalidInputError)) throw err;
		return err.issues;
	}
};

describe('the custom field a name stands for', () => {
	test.each([
		['fields.stage', 'stage'],
		['fields.due_date', 'due_date'],
		['fields.dueDate', 'dueDate'],
		['fields.a.b', 'a.b'],
		['fields.', ''],
		['fields', null],
		['fieldsstage', null],
		['Fields.stage', null],
		['due_date', null],
	])('%s: %p', (name, key) => expect(customFieldIn(name)).toBe(key));
});

describe('fields.<key> of a query is gathered under fields', () => {
	test('beside the rest, which stays as it was', () => {
		expect(queryWithFields({ page: '2', 'fields.stage': 'won', sort_by: 'fields.due_date', 'fields.tags': ['food', 'rent'] })).toEqual({
			page: '2',
			sort_by: 'fields.due_date',
			fields: { stage: 'won', tags: ['food', 'rent'] },
		});
	});

	test('a query without one gets no fields at all', () => {
		expect(queryWithFields({ page: '2', tags: ['a'] })).toEqual({ page: '2', tags: ['a'] });
		expect(Object.keys(queryWithFields({}) as object)).toEqual([]);
	});

	test('a list as some clients write it: one of them is a list too, and the ways add up', () => {
		expect(queryWithFields({ 'fields.tags[]': 'food' })).toEqual({ fields: { tags: ['food'] } });
		expect(queryWithFields({ 'fields.tags[0]': 'food', 'fields.tags[1]': 'rent' })).toEqual({ fields: { tags: ['food', 'rent'] } });
		expect(queryWithFields({ 'fields.tags': 'food', 'fields.tags[]': ['rent', 'travel'] })).toEqual({ fields: { tags: ['food', 'rent', 'travel'] } });
	});

	test('a list of more than 20, which Express makes an object of', () => {
		const tags = Array.from({ length: 25 }, (_, i) => `t${i}`);
		expect(queryWithFields({ 'fields.tags': { ...tags } })).toEqual({ fields: { tags } });
	});

	test.each([
		['fields[stage], as Express reads it', { fields: { stage: 'won' } }],
		['fields[stage], as Hono reads it', { 'fields[stage]': 'won' }],
		['fields alone', { fields: 'won' }],
		['a bracket inside a key', { 'fields.stage[eq]': 'won' }],
		['the same, as Express reads it', { 'fields.stage': { eq: 'won' } }],
		['a list of lists', { 'fields.tags': [['food']] }],
		['an empty object', { 'fields.stage': {} }],
	])('%s is refused', (_what, query) => expect(refused(query)).toEqual([ISSUE] as never));

	test('__proto__ and constructor stay keys, for the schema and the store to refuse', () => {
		const { fields } = queryWithFields(JSON.parse('{ "fields.__proto__": "x", "fields.constructor": "y" }')) as { fields: object };
		expect(Object.entries(fields)).toEqual([['__proto__', 'x'], ['constructor', 'y']]);
	});
});

describe('the schema of the filter', () => {
	const issues = (sent: unknown) => customFieldsFilterSchema.safeParse(sent).error?.issues.map(({ path, code }) => [path.join('.'), code]);

	test('takes every kind of value there is, and leaves it as it was', () => {
		const sent = { stage: 'won', budget: 1200.5, vip: true, tags: ['food'] };
		expect(customFieldsFilterSchema.parse(sent)).toEqual(sent);
	});

	test("refuses a key named __proto__, which a record of Zod's drops: the answer would be every row", () => {
		expect(issues(JSON.parse('{ "__proto__": "x", "stage": "won" }'))).toEqual([['__proto__', 'unrecognized_keys']]);
	});

	test('refuses what is no value, by its key', () => {
		for (const sent of [{ eq: 'won' }, null]) {
			expect(customFieldsFilterSchema.safeParse({ stage: sent }).error?.issues).toMatchObject([{ path: ['stage'], message: expect.stringContaining('a value to match') }]);
		}
		expect(issues('stage')).toEqual([['', 'invalid_type']]);
	});

	test('says what it takes to a client that reads the JSON Schema', () => {
		const schema = z.toJSONSchema(z.object({ fields: customFieldsFilterSchema.optional() }), { io: 'input', unrepresentable: 'any' }) as { required?: string[]; properties: Record<string, Record<string, unknown>> };
		expect(schema.required).toBeUndefined();
		expect(schema.properties.fields).toMatchObject({ type: 'object', additionalProperties: { anyOf: expect.any(Array) }, description: expect.stringContaining('only records with all of them match') });
	});

	test('a query goes through both: the filter is there, and a name that is no parameter is still refused', () => {
		const query = listQuerySchema({ fields: customFieldsFilterSchema.optional() });
		expect(query.parse(queryWithFields({ 'fields.stage': 'won', page: '2' }))).toMatchObject({ fields: { stage: 'won' }, page: 2 });
		expect(query.parse(queryWithFields({}))).not.toHaveProperty('fields');
		expect(query.safeParse(queryWithFields(JSON.parse('{ "fields.__proto__": "x" }'))).success).toBe(false);
		expect(query.safeParse(queryWithFields({ stage: 'won' })).success).toBe(false);
	});
});
