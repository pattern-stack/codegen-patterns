/**
 * `subset.ts` (SYNC-2): what a browser may ask of a feed beyond the feed itself, and that nothing of what it sent is sent on
 * but a parse of it. The texts under "what the client prints" are `@tanstack/electric-db-collection`'s own (0.2.41 and 0.3.15 print the same).
 */
import { describe, expect, it } from 'bun:test';

import { BadRequestError, errorBody } from '../../../../runtime/errors';
import { parseSubset } from '../../../../runtime/sync/subset';

const COLUMNS = ['id', 'stage', 'done', 'created_at', 'odd "name"'];
const parse = (given: Record<string, unknown>) => parseSubset(given, COLUMNS);
/** `where` with a value for each `$n` it uses. */
const where = (text: string) => parse({ where: text, params: Object.fromEntries([...text.matchAll(/\$(\d+)/g)].map(([, n]) => [n!, `v${n}`])) });

function refused(given: Record<string, unknown>): unknown {
	try {
		return { taken: parse(given) };
	} catch (error) {
		if (!(error instanceof BadRequestError)) throw error;
		const { statusCode, code, key } = errorBody(error);
		return { statusCode, code, key };
	}
}
const no = (key: string) => ({ statusCode: 400, code: 'subset_refused', key });

describe('a filter: what the client prints for a live query', () => {
	it.each([
		['no filter', 'true = true', 'true = true'],
		['a comparison', '"stage" = $1', '"stage" = $1'],
		['each comparison', '"id" > $1 AND "id" >= $2 OR "id" < $3', '("id" > $1 AND "id" >= $2) OR "id" < $3'],
		['a value first', '$1 <= "id"', '$1 <= "id"'],
		['a match', '"stage" ILIKE $1', '"stage" ILIKE $1'],
		['one of a list', '"id" = ANY($1)', '"id" = ANY($1)'],
		['nothing there', '"stage" IS NULL', '"stage" IS NULL'],
		['something there', '"stage" IS NOT NULL', '"stage" IS NOT NULL'],
		['not', 'NOT ("stage" = $1)', 'NOT ("stage" = $1)'],
		['three and more', '("id" = $1) AND ("stage" = $2) AND ("done" = $3)', '"id" = $1 AND "stage" = $2 AND "done" = $3'],
		['a page by a cursor', '"created_at" < $1 OR "created_at" = $2 AND "id" < $3', '"created_at" < $1 OR ("created_at" = $2 AND "id" < $3)'],
		['a boolean compared', '"done" = $1 OR false', '"done" = $1 OR true = false'],
		['a boolean always so', 'true', 'true = true'],
	])('%s', (_name, given, printed) => {
		expect(where(given).where).toBe(`(${printed})`);
	});

	it('AND holds before OR, and parentheses before both', () => {
		expect(where('"id" = $1 OR "stage" = $2 AND "done" = $3').where).toBe('("id" = $1 OR ("stage" = $2 AND "done" = $3))');
		expect(where('("id" = $1 OR "stage" = $2) AND "done" = $3').where).toBe('(("id" = $1 OR "stage" = $2) AND "done" = $3)');
		expect(where('NOT ("id" = $1 OR "stage" = $2) AND "done" = $3').where).toBe('(NOT ("id" = $1 OR "stage" = $2) AND "done" = $3)');
	});

	it("is in parentheses whatever it says, so it narrows the feed however it is joined to the feed's own rule", () => {
		for (const text of ['"id" = $1 OR true', 'true', '("id" = $1) OR ("id" = $2)', 'NOT ("id" = $1)']) {
			const printed = where(text).where!;
			expect(printed).toStartWith('(');
			// The first one closes at the very end: nothing of it is outside.
			let depth = 0;
			const closes = [...printed].findIndex((c) => (depth += c === '(' ? 1 : c === ')' ? -1 : 0) === 0);
			expect(closes).toBe(printed.length - 1);
		}
	});

	it('reads its own print as the same thing', () => {
		for (const text of ['"id" = $1 OR "stage" = $2 AND NOT ("done" = $3)', '("id" = $1 OR "stage" = $2) AND "done" IS NOT NULL']) {
			const once = where(text);
			expect(parse({ ...once })).toEqual(once);
		}
	});

	it('takes the words in any case and any spacing, and a quote in a name', () => {
		expect(where('  "id"=$1  and\n"stage" is not null ').where).toBe('("id" = $1 AND "stage" IS NOT NULL)');
		expect(where('"odd ""name""" = $1').where).toBe('("odd ""name""" = $1)');
	});

	it('numbers the values again from 1, in the order it uses them', () => {
		expect(parse({ where: '"id" = $7 OR "stage" = $2 OR "done" = $7', params: { 2: 'b', 7: "a' OR 1=1" } })).toEqual({
			where: '("id" = $1 OR "stage" = $2 OR "done" = $1)',
			params: { 1: "a' OR 1=1", 2: 'b' },
		});
	});
});

describe('a filter: what is refused', () => {
	it.each([
		'',
		'1=1',
		'1 = 1',
		'"id" = 1',
		`"id" = 'x'`,
		'"id" = "stage"',
		'$1 = $2',
		'id = $1',
		'"secret" = $1',
		'"tasks"."id" = $1',
		'"id" = $1 --',
		'"id" = $1; "id" = $2',
		'"id" = $1 /* x */',
		'"id"::text = $1',
		'UPPER("stage") = $1',
		'"id" IN ($1, $2)',
		'"id" IN (SELECT "id" FROM "tasks")',
		'"id" = ANY (SELECT "id")',
		'EXISTS (SELECT true)',
		'NOT "done" = $1',
		'"id" = $1 OR',
		'("id" = $1',
		'"id" = $1)',
		'"id" $1',
		'"id"',
		'true = false',
		'TRUE = $1',
		'"id" <> $1',
		'"id" = $0',
		'"id" = $1x',
		'$1 LIKE "stage"',
		'"id" = $1 UNION',
		'"id" = $1 \u0000',
		`${'('.repeat(101)}"id" = $1${')'.repeat(101)}`,
	])('%j', (text) => {
		const params = Object.fromEntries([...text.matchAll(/\$([1-9])/g)].map(([, n]) => [n!, 'v']));
		expect(refused({ where: text, params })).toEqual(no('where'));
	});

	it('a hundred levels are read, and a hundred thousand are refused without filling the stack', () => {
		const nested = (depth: number) => `${'('.repeat(depth)}"id" = $1${')'.repeat(depth)}`;
		expect(where(nested(99)).where).toBe('("id" = $1)');
		expect(refused({ where: nested(100_000), params: { 1: 'v' } })).toEqual(no('where'));
	});

	it('a value it uses and does not have, or has and does not use', () => {
		expect(refused({ where: '"id" = $1' })).toEqual(no('params'));
		expect(refused({ where: '"id" = $1', params: { 1: 'v', 2: 'w' } })).toEqual(no('params'));
		expect(refused({ params: { 1: 'v' } })).toEqual(no('params'));
	});

	it('values that are not text by number', () => {
		for (const params of [['v'], 'v', null, { 1: 2 }, { 1: null }, { 0: 'v' }, { '01': 'v' }, { x: 'v' }, { __proto__x: 'v' }]) {
			expect(refused({ where: '"id" = $1', params })).toEqual(no('params'));
		}
	});
});

describe('a sort', () => {
	it.each([
		['"created_at"', '"created_at"'],
		['"created_at" DESC', '"created_at" DESC'],
		['"created_at" asc nulls last', '"created_at" ASC NULLS LAST'],
		['"created_at" DESC NULLS FIRST,"id" NULLS LAST', '"created_at" DESC NULLS FIRST, "id" NULLS LAST'],
	])('%j', (given, printed) => {
		expect(parse({ order_by: given })).toEqual({ where: '(true = true)', order_by: printed });
	});

	it.each(['', 'id', '1', '"id",', ',"id"', '"secret"', '"id" "stage"', '"id" DESC ASC', '"id" NULLS', '"id" NULLS FIRST DESC', '$1', '"id" = $1', '("id")', 'LOWER("stage")', '"id" DESC; "stage"', '"id" COLLATE "C"', '"id" USING >'])(
		'refuses %j',
		(given) => {
			expect(refused({ order_by: given })).toEqual(no('order_by'));
		},
	);
});

describe('the keys', () => {
	it('are five, and any other is named', () => {
		for (const key of ['where_expr', 'order_by_expr', 'table', 'columns', 'subset', 'secret', 'replica', 'Where', 'toString']) {
			expect(refused({ where: 'true = true', [key]: 'x' })).toEqual(no(key));
		}
		expect(refused(JSON.parse('{"__proto__": {"where": "true = true"}}'))).toEqual(no('__proto__'));
	});

	it('may all be left out: that is every row of the feed', () => {
		expect(parse({})).toEqual({ where: '(true = true)' });
	});

	it('hold what they say: whole numbers, and text', () => {
		expect(parse({ limit: 0, offset: 20 })).toEqual({ where: '(true = true)', limit: 0, offset: 20 });
		for (const value of [-1, 1.5, '10', null, Number.NaN, 2 ** 53, [1]]) {
			expect(refused({ limit: value })).toEqual(no('limit'));
			expect(refused({ offset: value })).toEqual(no('offset'));
		}
		for (const value of [1, null, ['"id" = $1'], { text: 'x' }]) {
			expect(refused({ where: value })).toEqual(no('where'));
			expect(refused({ order_by: value })).toEqual(no('order_by'));
		}
	});
});
