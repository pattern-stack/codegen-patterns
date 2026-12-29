/**
 * Custom fields in a query string (FIELDS-2, `runtime/http/query-fields.ts`), and the schema that checks them after
 * (`customFieldsFilterSchema`): every way in hands a command the same `fields`.
 */
import { describe, expect, test } from 'bun:test';
import { z } from 'zod';

import { customFieldsFilterSchema } from '../../../runtime/http/custom-fields';
import { listQuerySchema } from '../../../runtime/http/pagination';
import { customFieldIn, queryReader } from '../../../runtime/http/query-fields';
import { ranged } from '../../../runtime/http/ranged';
import { requestDecimal } from '../../../runtime/http/request';

/** A query read for custom fields alone. */
const queryWithFields = queryReader([]);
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

describe('fields.<key>.<word> of a query is a range of the key', () => {
	test('both ends, beside a value of another field', () => {
		expect(queryWithFields({ 'fields.budget.from': '100', 'fields.budget.under': '200', 'fields.stage': 'won', page: '2' })).toEqual({
			page: '2',
			fields: { stage: 'won', budget: { from: '100', under: '200' } },
		});
	});

	test('a word that is none of the four is gathered too, for the store to name', () => {
		expect(queryWithFields({ 'fields.budget.eq': '1', 'fields.budget.over.x': '2', 'fields.note.': '3' })).toEqual({
			fields: { budget: { eq: '1', 'over.x': '2' }, note: { '': '3' } },
		});
	});

	test('a value and a range on one field are refused, each such field by its key', () => {
		const message = 'Give this field a value to match or a range, not both.';
		expect(refused({ 'fields.budget': '1', 'fields.budget.over': '2', 'fields.call.to': '3', 'fields.call': '4' })).toEqual(
			['budget', 'call'].map((key) => ({ path: ['fields', key], code: 'invalid_value', message })) as never,
		);
	});

	test.each([
		['a bracket after the word', { 'fields.budget.over[eq]': '1' }],
		['a bracket instead of the word', { 'fields.budget[over]': '1' }],
		['a range as Express reads brackets', { 'fields.budget': { over: '1' } }],
	])('%s is refused', (_what, query) => expect(refused(query)).toEqual([ISSUE] as never));

	test('__proto__ stays a key, as a field and as a word, and the schema refuses both', () => {
		for (const name of ['fields.__proto__.over', 'fields.budget.__proto__']) {
			const { fields } = queryWithFields(JSON.parse(`{ "${name}": "1" }`)) as { fields: unknown };
			expect(customFieldsFilterSchema.safeParse(fields).success).toBe(false);
		}
	});
});

describe('the schema of a range', () => {
	const issues = (sent: unknown) => customFieldsFilterSchema.safeParse(sent).error?.issues.map(({ path, message }) => [path.join('.'), message]);

	test('takes it and leaves it as it was, with a word it does not know too, which the store names', () => {
		const sent = { budget: { from: '100', under: 200 }, call: { eq: 'x' }, day: {} };
		expect(customFieldsFilterSchema.parse(sent)).toEqual(sent as never);
	});

	test('refuses an end that is no text and no number, and a Date that is no range', () => {
		for (const sent of [{ over: true }, { over: null }, { over: ['1'] }]) {
			expect(issues({ budget: sent })).toEqual([['budget', 'A range takes from, to, over and under, each text or a number.']]);
		}
		expect(issues({ call: new Date() })).toEqual([['call', 'Takes a value to match: text, a number, true or false, or a list of option keys.']]);
	});

	test('says the four words to a client that reads the JSON Schema', () => {
		const schema = z.toJSONSchema(customFieldsFilterSchema, { io: 'input', unrepresentable: 'any' }) as { description: string };
		expect(schema.description).toContain('an object of from (this or more), to (this or less), over (more than this), under (less than this)');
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
		for (const sent of [[1], null]) {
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

describe('a range of a filter by a column', () => {
	const read = queryReader(['amount', 'boughtOn', 'name']);
	const columnRefused = (query: unknown, by = read) => {
		try {
			return { taken: by(query) };
		} catch (err) {
			if (!(err instanceof InvalidInputError)) throw err;
			return err.issues;
		}
	};

	test('is taken apart, beside the rest and the custom fields', () => {
		expect(read({ 'amount.over': '100', 'boughtOn.from': '2027-03-01', 'boughtOn.to': '2027-03-31', name: 'ink', page: '2', 'fields.budget.over': '1', 'fields.stage': 'won' })).toEqual({
			page: '2',
			name: 'ink',
			amount: { over: '100' },
			boughtOn: { from: '2027-03-01', to: '2027-03-31' },
			fields: { stage: 'won', budget: { over: '1' } },
		});
	});

	test('a word that is none of the four is gathered too, for the schema to name', () => {
		expect(read({ 'amount.eq': '1', 'name.over.x': '2', 'boughtOn.': '3' })).toEqual({ amount: { eq: '1' }, name: { 'over.x': '2' }, boughtOn: { '': '3' } });
		const { amount } = read(JSON.parse('{ "amount.__proto__": "1" }')) as { amount: object };
		expect(Object.keys(amount)).toEqual(['__proto__']);
	});

	test('a name that is no filter stays as it was written, for the schema to refuse', () => {
		for (const name of ['page.from', 'sort_by.over', 'search.over', '__proto__.over', 'amounts.over', 'amounts[over]', 'Amount.over']) {
			expect(Object.entries(read(Object.fromEntries([[name, '1']])) as object)).toEqual([[name, '1']]);
		}
	});

	test('a value is left as it was sent; a list is a list, also one Express reads as an object of its places', () => {
		expect(read({ amount: '1' })).toEqual({ amount: '1' });
		expect(read({ amount: ['1', '2'] })).toEqual({ amount: ['1', '2'] });
		expect(read({ amount: { 0: '1', 1: '2' } })).toEqual({ amount: ['1', '2'] });
	});

	test('a value and a range on one filter are refused', () => {
		expect(columnRefused({ amount: '1', 'amount.over': '2' })).toEqual([{ path: ['amount'], code: 'invalid_value', message: 'Give this filter a value to match or a range, not both.' }] as never);
	});

	test('brackets are refused, in the same words as Express reads them and as Hono does', () => {
		const refused = [{ path: ['amount'], code: 'invalid_value', message: 'Write this filter with no brackets: amount=<value>, or, where it takes a range, amount.over=<value>.' }];
		for (const query of [{ amount: { over: '1' } }, { 'amount[over]': '1' }, { 'amount.over': { x: '1' } }, { 'amount.over[x]': '1' }]) {
			expect(columnRefused(query)).toEqual(refused as never);
		}
	});

	test('a list written with brackets is the list Express reads', () => {
		expect(read({ 'amount[]': '1' })).toEqual({ amount: ['1'] });
		expect(read({ 'amount.over[]': ['1', '2'] })).toEqual({ amount: { over: ['1', '2'] } });
	});

	test('a search with no custom fields leaves their names to its schema', () => {
		const plain = queryReader(['amount'], false);
		expect(plain({ 'fields.stage': 'won', fields: 'x', 'amount.to': '1' })).toEqual({ 'fields.stage': 'won', fields: 'x', amount: { to: '1' } });
	});
});

test("a decimal's filter refuses a list, as each parser writes one", () => {
	const read = queryReader(['balance']);
	const schema = z.object({ balance: ranged(requestDecimal).optional() });
	const places = Object.fromEntries(Array.from({ length: 30 }, (_, i) => [String(i), '6']));
	const thirty = (name: string) => Object.fromEntries(Object.keys(places).map((i) => [`${name}[${i}]`, '6']));
	// Hono keeps the brackets in the name; Express reads a list, and one of more than 20 as an object of its places.
	const sent = [{ 'balance[]': '5' }, { 'balance[0]': '5' }, { 'balance.over[]': '6' }, thirty('balance'), { balance: ['5'] }, { balance: places }, { 'balance.over': places }];
	for (const query of sent) {
		expect([query, schema.safeParse(read(query)).error?.issues.map((issue) => issue.message)]).toEqual([query, ['expected a number, as 12.50']]);
	}
	for (const query of [{ balance: '5' }, { 'balance.over': '6' }]) expect(schema.safeParse(read(query)).success).toBe(true);
});
