/**
 * A filter whose type has an order (`runtime/http/ranged.ts`): the value it took, or a range of it, and the condition it
 * becomes on a column (`runtime/base-classes/column-filter.ts`).
 */
import { describe, expect, test } from 'bun:test';
import { date, integer, numeric, PgDialect, pgTable, timestamp } from 'drizzle-orm/pg-core';
import { z } from 'zod';

import { columnFilter } from '../../../runtime/base-classes/column-filter';
import { RANGE_WORDS } from '../../../runtime/base-classes/filter-ranges';
import { ranged } from '../../../runtime/http/ranged';
import { requestDay, requestMoment, requestWallClock } from '../../../runtime/http/request';
import { inputJsonSchema } from '../../../runtime/shared/openapi/registry';
import { InvalidInputError } from '../../../runtime/validation-error';

const whole = z.union([z.int32(), z.string().regex(/^-?\d+$/).transform(Number).pipe(z.int32())], 'expected a whole number');
const decimal = z.coerce.string<string | number>().regex(/^-?\d+(\.\d+)?$/, 'expected a number');

/** Each kind with an order: its chain, two ends as sent and as read, and an end it refuses with what it says. */
const ORDERED = {
	integer: { chain: whole, sent: ['1', 20], read: [1, 20], bad: '1.5', says: 'expected a whole number' },
	decimal: { chain: decimal, sent: ['100.004', 200], read: ['100.004', '200'], bad: 'ten', says: 'expected a number' },
	day: { chain: requestDay, sent: ['2027-03-01', '2027-03-31'], read: ['2027-03-01', '2027-03-31'], bad: 'March', says: 'expected a day, as 2027-03-12' },
	moment: {
		chain: requestMoment,
		sent: ['2027-03-01T00:00:00-05:00', '2027-04-01T00:00Z'],
		read: [new Date('2027-03-01T05:00:00Z'), new Date('2027-04-01T00:00:00Z')],
		bad: '2027-03-01',
		says: 'expected a moment with its zone, as 2027-03-01T00:00:00-05:00, in a year from 100 to 9999',
	},
	wallClock: {
		chain: requestWallClock,
		sent: ['2027-03-01T09:00:00', '2027-03-01T17:00'],
		read: [new Date('2027-03-01T09:00:00Z'), new Date('2027-03-01T17:00:00Z')],
		bad: '2027-03-01T09:00:00-05:00',
		says: 'expected a time with no zone, as 2027-03-12T09:30:00',
	},
} as const;

const told = (schema: z.ZodType, sent: unknown) => schema.safeParse({ amount: sent }).error?.issues.map((i) => [i.path.join('.'), i.message]);

describe.each(Object.entries(ORDERED))('a %s', (_kind, { chain, sent, read, bad, says }) => {
	const schema = z.object({ amount: ranged(chain as z.ZodType).optional() });

	test.each(Object.keys(RANGE_WORDS))('takes %s, read as the value is', (word) => {
		expect(schema.parse({ amount: { [word]: sent[0] } })).toEqual({ amount: { [word]: read[0] } });
	});

	test('takes both ends, and a value as before; left out, it is not there', () => {
		expect(schema.parse({ amount: { from: sent[0], under: sent[1] } })).toEqual({ amount: { from: read[0], under: read[1] } });
		expect(schema.parse({ amount: sent[0] })).toEqual({ amount: read[0] });
		expect(Object.keys(schema.parse({}))).toEqual([]);
	});

	test("refuses an end at the filter's path, once", () => {
		expect(told(schema, { over: bad })).toEqual([['amount', says]]);
		expect(told(schema, { from: bad, to: bad })).toEqual([['amount', says]]);
		expect(told(schema, { over: null })).toEqual([['amount', says]]);
		expect(told(schema, { over: '' })).toEqual([['amount', says]]);
	});

	test('refuses a value in the words it always had', () => {
		for (const wrong of [bad, '', null, true, ['1'], 1.5, new Date('nonsense')]) {
			const before = z.object({ amount: chain as z.ZodType }).safeParse({ amount: wrong });
			const after = schema.safeParse({ amount: wrong });
			expect(after.success).toBe(before.success);
			expect(after.error?.issues.map(({ path, code, message }) => ({ path, code, message }))).toEqual(
				before.error?.issues.map(({ path, code, message }) => ({ path, code, message })) as never,
			);
		}
	});

	test('is shown to a client as the value, marked as taking a range', () => {
		const shown = (s: z.ZodType) => (inputJsonSchema(z.object({ amount: s.optional() }), 'draft-2020-12') as { properties: { amount: object } }).properties.amount;
		expect(shown(ranged(chain as z.ZodType))).toEqual({ ...shown(chain as z.ZodType), takes_range: true } as never);
	});
});

test("a range's words are refused as readRangeWords says them", () => {
	const schema = z.object({ amount: ranged(decimal).optional() });
	expect(told(schema, {})).toEqual([['amount', 'This range is empty: it takes from, to, over and under.']]);
	expect(told(schema, { from: '1', over: '2' })).toEqual([['amount', "A range takes 'from' or 'over', not both."]]);
	expect(told(schema, { to: '1', under: '2' })).toEqual([['amount', "A range takes 'to' or 'under', not both."]]);
	expect(told(schema, { eq: '1' })).toEqual([['amount', "A range has no 'eq': it takes from, to, over and under."]]);
	expect(told(schema, JSON.parse('{ "__proto__": "1" }'))).toEqual([['amount', "A range has no '__proto__': it takes from, to, over and under."]]);
});

const rows = pgTable('rows', {
	size: integer('size'),
	price: numeric('price', { precision: 12, scale: 2 }),
	day: date('day'),
	at: timestamp('at', { withTimezone: true }),
});
const asked = (condition: ReturnType<typeof columnFilter>) => new PgDialect().sqlToQuery(condition);

describe('the condition on a column', () => {
	test('a value is equality', () => {
		expect(asked(columnFilter(rows.size, 0))).toMatchObject({ sql: '"rows"."size" = $1', params: [0] });
	});

	test('each word is its comparison, the value bound as the column binds it', () => {
		for (const [word, op] of [['from', '>='], ['to', '<='], ['over', '>'], ['under', '<']] as const) {
			expect(asked(columnFilter(rows.price, { [word]: '100.004' }))).toMatchObject({ sql: `"rows"."price" ${op} $1`, params: ['100.004'] });
		}
		expect(asked(columnFilter(rows.at, { over: new Date('2027-03-01T05:00:00Z') })).params).toEqual(['2027-03-01T05:00:00.000Z']);
		expect(asked(columnFilter(rows.day, { from: '2027-03-01', to: '2027-03-31' }))).toMatchObject({
			sql: '(("rows"."day" >= $1) and ("rows"."day" <= $2))',
			params: ['2027-03-01', '2027-03-31'],
		});
	});

	test("an app's own call with a range that says nothing is refused, not read as no filter", () => {
		for (const sent of [{}, { over: undefined }, { eq: 1 }, { from: 1, over: 2 }]) expect(() => columnFilter(rows.size, sent as never)).toThrow(InvalidInputError);
	});
});
