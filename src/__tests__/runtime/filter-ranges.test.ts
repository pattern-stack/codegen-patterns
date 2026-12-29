/**
 * The words of a range (`runtime/base-classes/filter-ranges.ts`).
 */
import { describe, expect, test } from 'bun:test';
import { sql } from 'drizzle-orm';
import { PgDialect, pgTable, timestamp } from 'drizzle-orm/pg-core';

import { columnFilter, compareRange } from '../../../runtime/base-classes/column-filter';
import { isRange, RANGE_ENDS, RANGE_WORD_LIST, RANGE_WORDS, type RangeWord, readRangeWords } from '../../../runtime/base-classes/filter-ranges';

test('each word is one end, with the value or without it', () => {
	const rows = Object.entries(RANGE_WORDS).map(([word, { end, includes }]) => {
		const { sql: text } = new PgDialect().sqlToQuery(compareRange(word as RangeWord, sql.raw('v'), sql.raw('s')));
		return [word, end, includes, text];
	});
	expect(rows).toEqual([
		['from', 'lower', true, 'v >= s'],
		['to', 'upper', true, 'v <= s'],
		['over', 'lower', false, 'v > s'],
		['under', 'upper', false, 'v < s'],
	]);
	expect(RANGE_WORD_LIST).toBe('from, to, over and under');
	expect(RANGE_ENDS).toBe('from and to include the value, over and under leave it out');
});

test('an object is a range; a value, a list and a Date are not', () => {
	for (const sent of [{}, { over: 1 }, Object.create(null)]) expect(isRange(sent)).toBe(true);
	for (const sent of ['1', 1, true, null, undefined, ['1'], new Date()]) expect(isRange(sent)).toBe(false);
});

describe('the words of a range', () => {
	const wrong = (sent: Record<string, unknown>) => readRangeWords(sent).wrong;

	test('one end, or one of each; an undefined word is not there', () => {
		expect(readRangeWords({ from: 1, under: 2, to: undefined })).toEqual({ ends: [['from', 1], ['under', 2]], wrong: [] });
		expect(wrong({ over: 1 })).toEqual([]);
		expect(wrong({ from: 200, to: 100 })).toEqual([]);
	});

	test('refused by name: none, two of one end, and any other word', () => {
		expect(wrong({})).toEqual(['This range is empty: it takes from, to, over and under.']);
		expect(wrong({ over: undefined })).toEqual(wrong({}));
		expect(wrong({ from: 1, over: 2 })).toEqual(["A range takes 'from' or 'over', not both."]);
		expect(wrong({ under: 1, to: 2 })).toEqual(["A range takes 'under' or 'to', not both."]);
		expect(wrong({ eq: 1 })).toEqual(["A range has no 'eq': it takes from, to, over and under."]);
		expect(wrong({ constructor: 1, gt: 2, ['x'.repeat(200)]: 3 })).toEqual(["A range has no 'constructor' and 2 more: it takes from, to, over and under."]);
	});
});

test('a moment in a column is its whole millisecond', () => {
	const { at, wall } = pgTable('t', { at: timestamp('at', { withTimezone: true, precision: 3 }), wall: timestamp('wall') });
	const when = new Date('9999-12-31T23:59:59.999Z');
	const read = (column: typeof at | typeof wall, sent: Parameters<typeof columnFilter>[1]) => new PgDialect().sqlToQuery(columnFilter(column, sent)).sql;
	const next = (type: string, n: number) => `cast($${n} as ${type}) + interval '1 millisecond'`;
	const zoned = next('timestamp with time zone', 1);
	expect([read(at, { from: when }), read(at, { under: when }), read(at, { to: when }), read(at, { over: when })]).toEqual([
		'"t"."at" >= $1',
		'"t"."at" < $1',
		`"t"."at" < ${zoned}`,
		`"t"."at" >= ${zoned}`,
	]);
	for (const [column, name, type] of [[at, 'at', 'timestamp with time zone'], [wall, 'wall', 'timestamp']] as const) {
		expect(read(column, when)).toBe(`(("t"."${name}" >= $1) and ("t"."${name}" < ${next(type, 2)}))`);
	}
});
