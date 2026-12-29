/**
 * `runtime/http/request.ts` (HTTP-1): a request holds only what its route takes, and the refusal says what that is.
 */
import { describe, expect, it } from 'bun:test';
import { z } from 'zod';

import { includeQuerySchema, isJsonBody, noQuerySchema, requestDecimal, requestDay, requestInteger, requestMoment, requestSchema, requestWallClock } from '../../../../runtime/http/request';
import { inputJsonSchema } from '../../../../runtime/shared/openapi/registry';

/** Every problem a schema has with a value, in its words. */
const said = (schema: z.ZodType, value: unknown): string[] => schema.safeParse(value).error?.issues.map((i) => i.message) ?? [];

const create = requestSchema({ name: z.string(), kind: z.enum(['a', 'b']), size: z.number().optional() });

describe('a key the request does not take', () => {
	it('is refused by name, with the keys it takes', () => {
		expect(said(create, { name: 'x', kind: 'a', nmae: 1, id: 2 })).toEqual(["Unknown 'nmae', 'id'. This request takes name, kind, size."]);
		expect(create.safeParse({ name: 'x', kind: 'a', nmae: 1 }).error?.issues[0]).toMatchObject({ code: 'unrecognized_keys', path: [] });
	});

	it("names the keys of the schema that refuses, when one is made from another", () => {
		expect(said(create.omit({ kind: true }).partial(), { kind: 'a' })).toEqual(["Unknown 'kind'. This request takes name, size."]);
		expect(said(create.partial().extend({ id: z.guid() }).omit({ id: true }), { id: 'x' })).toEqual(["Unknown 'id'. This request takes name, kind, size."]);
		expect(said(create.partial().extend({ title: z.string() }).meta({ example: {} }), { title: 't', x: 1 })).toEqual(["Unknown 'x'. This request takes name, kind, size, title."]);
	});

	it('is refused when it is set to undefined too: the caller named it', () => {
		expect(said(create, { name: 'x', kind: 'a', nmae: undefined })).toHaveLength(1);
	});

	it("says where a list's filters go, and nothing of them when there are none", () => {
		expect(said(requestSchema({ page: z.string().optional() }, ['status', 'search']), { status: 'done' })).toEqual([
			"Unknown 'status'. This request takes page. Its filters are on its search: status, search.",
		]);
		expect(said(noQuerySchema, { page: '1' })).toEqual(["Unknown 'page'. This request takes no keys."]);
	});

	it("leaves every other mistake Zod's words", () => {
		expect(said(create, { name: 1, kind: 'a' })).toEqual(['Invalid input: expected string, received number']);
		expect(said(create, [])).toEqual(['Invalid input: expected object, received array']);
	});
});

describe('whether a body can be read', () => {
	it('one that says it is JSON can, with a charset or not', () => {
		for (const type of ['application/json', 'application/json; charset=utf-8', 'Application/JSON']) expect(isJsonBody(type, false)).toBe(true);
	});
	it('no other can: it was read as nothing asked', () => {
		for (const type of [undefined, '', 'text/plain;charset=UTF-8', 'application/x-www-form-urlencoded', 'application/vnd.x+json']) {
			expect(isJsonBody(type, false)).toBe(false);
		}
	});
	it('nothing sent is nothing asked, whatever the header says', () => {
		for (const type of [undefined, 'text/plain']) expect(isJsonBody(type, true)).toBe(true);
	});
});

describe("a find's query", () => {
	it('is an include, once: a repeated one is refused, never the first of them', () => {
		expect(includeQuerySchema.parse({ include: 'a' })).toEqual({ include: 'a' });
		expect(includeQuerySchema.safeParse({ include: ['a', 'b'] }).error?.issues[0]).toMatchObject({ path: ['include'] });
		expect(said(includeQuerySchema, { id: 'x' })).toEqual(["Unknown 'id'. This request takes include."]);
	});
});

/** A process's zone, set for one reading: no answer of the three schemas may depend on it. */
function inZone<T>(zone: string, read: () => T): T {
	const before = process.env.TZ;
	process.env.TZ = zone;
	try {
		return read();
	} finally {
		if (before === undefined) delete process.env.TZ;
		else process.env.TZ = before;
	}
}

const DAY = 'expected a day, as 2027-03-12';
const MOMENT = 'expected a moment with its zone, as 2027-03-12T09:30:00Z';
const WALL_CLOCK = 'expected a time with no zone, as 2027-03-12T09:30:00';

/** What each takes, as `[sent, read]`, and what it refuses. A `Date` reads as its `toISOString()`. */
const TAKES: ReadonlyArray<{
	name: string;
	schema: z.ZodType;
	message: string;
	taken: ReadonlyArray<readonly [unknown, string]>;
	refused: readonly unknown[];
}> = [
	{
		name: 'a day',
		schema: requestDay,
		message: DAY,
		taken: [
			['2027-03-12', '2027-03-12'],
			['2028-02-29', '2028-02-29'],
		],
		refused: [
			'2027-03-12T00:00:00Z',
			'2027-03-12T23:00:00-05:00',
			'03/04/2027',
			'2027-3-4',
			'2027-02-30',
			'2027-02-29',
			'0000-01-01',
			' 2027-03-12',
			'',
			null,
			1772236800000,
			true,
			new Date('2027-03-12T00:00:00Z'),
		],
	},
	{
		name: 'a moment',
		schema: requestMoment,
		message: MOMENT,
		taken: [
			['2027-03-12T09:30:00Z', '2027-03-12T09:30:00.000Z'],
			['2027-03-12T09:30:00.25Z', '2027-03-12T09:30:00.250Z'],
			['2027-03-12T09:30:00+02:00', '2027-03-12T07:30:00.000Z'],
			['2027-03-12T23:00:00-05:00', '2027-03-13T04:00:00.000Z'],
			['2027-03-12T09:30Z', '2027-03-12T09:30:00.000Z'],
			['2027-03-12T09:30+02:00', '2027-03-12T07:30:00.000Z'],
			[new Date('2027-03-12T09:30:00Z'), '2027-03-12T09:30:00.000Z'],
			['9999-12-31T23:59:59Z', '9999-12-31T23:59:59.000Z'],
		],
		refused: [
			'2027-03-12T09:30:00',
			'2027-03-12T09:30',
			'2027-03-12T09Z',
			'2027-03-12',
			'2027-03-12T09:30:00+0200',
			'2027-03-12T09:30:00+02',
			'2027-03-12 09:30:00Z',
			'2027-03-12 09:30Z',
			'2027-02-30T09:30:00Z',
			'2027-02-30T09:30Z',
			'',
			null,
			1772236800000,
			true,
			new Date('not a date'),
		],
	},
	{
		name: 'a time on a wall',
		schema: requestWallClock,
		message: WALL_CLOCK,
		taken: [
			['2027-03-12T09:30:00', '2027-03-12T09:30:00.000Z'],
			['2027-03-12T09:30:00.25', '2027-03-12T09:30:00.250Z'],
			['2027-03-12T09:30', '2027-03-12T09:30:00.000Z'],
			['2027-03-12T09:30:00Z', '2027-03-12T09:30:00.000Z'],
			['2027-03-12T09:30:00.000Z', '2027-03-12T09:30:00.000Z'],
		],
		refused: [
			'2027-03-12T09:30:00+02:00',
			'2027-03-12T09:30:00-05:00',
			'2027-03-12T09:30Z',
			'2027-03-12',
			'2027-02-30T09:30:00',
			'',
			null,
			1772236800000,
			true,
			new Date('2027-03-12T09:30:00Z'),
		],
	},
];

describe('what each time type takes', () => {
	for (const { name, schema, message, taken, refused } of TAKES) {
		for (const zone of ['America/New_York', 'Europe/Berlin']) {
			it(`${name}, in ${zone}`, () => {
				inZone(zone, () => {
					for (const [sent, read] of taken) {
						const got = schema.parse(sent);
						expect(got instanceof Date ? got.toISOString() : got, String(sent)).toBe(read);
					}
					for (const sent of refused) {
						const messages = said(schema, sent);
						expect(messages.length, `taken: ${String(sent)}`).toBeGreaterThan(0);
						expect(new Set(messages), String(sent)).toEqual(new Set([message]));
					}
				});
			});
		}
	}

	it('chains as any Zod schema does', () => {
		expect(requestDay.nullable().parse(null)).toBeNull();
		expect(requestMoment.nullable().parse(null)).toBeNull();
		expect(requestMoment.refine((d) => d.getUTCFullYear() > 2000, 'old').safeParse('1999-01-01T00:00:00Z').success).toBe(false);
	});
});

describe('a number a request sends (NUM-1)', () => {
	const read = (schema: z.ZodType, sent: unknown) => {
		const got = schema.safeParse(sent);
		return got.success ? got.data : got.error.issues.map((issue) => issue.message).join();
	};
	const decimal = (sent: unknown) => read(requestDecimal, sent);
	const NUMBER = 'expected a number, as 12.50';

	it('a decimal is text or a JSON number, and its text comes out', () => {
		const long = '12345678901234567890.12';
		expect(['12.50', 12.5, 0.0000005, long, '-0.5', 5, 1200.5, 123456789012345, '007'].map(decimal)).toEqual([
			'12.50', '12.5', '5e-7', long, '-0.5', '5', '1200.5', '123456789012345', '007',
		]);
	});

	it('a decimal takes an exponent, in a text and in a JSON number', () => {
		expect(['1e3', '1E-3', '-1.5e+300', 1e-7, 1e3, -2.5e-9].map(decimal)).toEqual(['1e3', '1E-3', '-1.5e+300', '1e-7', '1000', '-2.5e-9']);
	});

	it('a decimal is nothing else', () => {
		const not = ['NaN', 'Infinity', '-Infinity', '0x10', '1_000', ['1'], [1], '12,50', '', ' 1', '1 ', '+1', '.5', '1.', '1e', 'e5', '1e1000', 'ten', null, true, {}, Number.NaN, Number.POSITIVE_INFINITY];
		for (const sent of not) expect(`${JSON.stringify(sent)}: ${decimal(sent)}`).toBe(`${JSON.stringify(sent)}: ${NUMBER}`);
	});

	it('a decimal text has at most 100 digits, the exponent not counted', () => {
		expect(decimal(`-0.${'1'.repeat(99)}`)).toBe(`-0.${'1'.repeat(99)}`);
		expect(decimal(`${'1'.repeat(100)}e200`)).toBe(`${'1'.repeat(100)}e200`);
		for (const sent of ['1'.repeat(101), `0.${'1'.repeat(16_400)}`, `${'1'.repeat(101)}e1`]) expect(decimal(sent)).toBe('expected a number of at most 100 digits');
	});

	it('a decimal text is within the range of a double, past which every reader has Infinity', () => {
		expect(['1.7e308', '-1.7e308', '1e-400'].map(decimal)).toEqual(['1.7e308', '-1.7e308', '1e-400']);
		for (const sent of ['1e400', '-1e400', '1.8e308', `${'9'.repeat(100)}e300`]) expect(decimal(sent)).toBe('expected a number up to 1.7e308');
	});

	it('refuses a JSON number a double may have rounded, whatever its size', () => {
		// The last four are doubles whose text ends in zeros: past the safe integers that text says nothing of what was sent.
		const zeros = ['100000000000000001', '-9007199254740993', '999999999999999999999999', '1e20'].map((text) => JSON.parse(text));
		for (const sent of [...zeros, JSON.parse('12345678901234567999'), 1234567890.1234567, 1.234567890123456e21, 1.234567890123456e-7]) {
			expect(decimal(sent)).toBe('expected a number; one this long or this large goes as text, "1200.50"');
		}
	});

	it('a whole number is a JSON number a 32-bit column holds', () => {
		expect([0, -2147483648, 2147483647].map((v) => read(requestInteger, v))).toEqual([0, -2147483648, 2147483647]);
		for (const sent of [1.5, 3e9, -2147483649, '7', '', null, true, ['1'], {}, Number.NaN]) {
			expect(`${JSON.stringify(sent)}: ${read(requestInteger, sent)}`).toContain('expected a whole number from -2147483648 to 2147483647');
		}
	});

	it('keeps the words of a bound that was declared, which name it', () => {
		const seats = requestInteger.min(0).max(5);
		expect(said(seats, -1)).toEqual(['Too small: expected number to be >=0']);
		expect(said(seats, 9)).toEqual(['Too big: expected number to be <=5']);
		expect(said(requestInteger.gt(0), 0)).toEqual(['Too small: expected number to be >0']);
		const ours = 'expected a whole number from -2147483648 to 2147483647';
		expect(said(seats, 1.5)).toEqual([ours]);
		expect(said(seats, 3e9)).toEqual([ours, 'Too big: expected number to be <=5']);
		expect(said(seats, -3e9)).toEqual([ours, 'Too small: expected number to be >=0']);
		expect(said(requestInteger, 1e300)).toEqual([ours]);
	});

	it('is documented as its text with the pattern, and a whole number with its limits', () => {
		expect(inputJsonSchema(requestDecimal.nullable().optional(), 'openapi-3.0')).toEqual({ type: 'string', pattern: '^-?\\d+(\\.\\d+)?([eE][+-]?\\d{1,3})?$', nullable: true });
		expect(inputJsonSchema(requestDecimal.refine((v) => Number(v) >= 0).meta({ description: 'A number of at least 0.' }), 'openapi-3.0')).toMatchObject({ type: 'string', description: 'A number of at least 0.' });
		expect(inputJsonSchema(requestInteger.min(0), 'openapi-3.0')).toEqual({ type: 'integer', minimum: 0, maximum: 2147483647 });
	});
});

describe('the years a moment or a time on a wall may be in', () => {
	const YEARS =
		'in a year from 100 to 9999 ("0001-01-01" is what some languages send for "not set": leave the field out or send null)';

	it('a moment is held to them in UTC', () => {
		for (const sent of [
			'0000-01-01T00:00:00Z',
			'0001-01-01T00:00:00Z',
			'0099-12-31T23:59:59Z',
			'0100-01-01T00:30+01:00',
			'9999-12-31T23:00:00-05:00',
			new Date('0001-01-01T00:00:00Z'),
			new Date(Date.UTC(10000, 0, 1)),
		]) {
			expect(said(requestMoment, sent), String(sent)).toEqual([`${MOMENT}, ${YEARS}`]);
		}
		expect(requestMoment.parse('0099-12-31T23:00:00-05:00').getUTCFullYear()).toBe(100);
		expect(requestMoment.parse('9999-12-31T23:59:59Z').getUTCFullYear()).toBe(9999);
	});

	it('a time on a wall, as written', () => {
		for (const sent of ['0000-01-01T00:00:00', '0001-01-01T00:00:00', '0099-12-31T23:59:59Z']) {
			expect(said(requestWallClock, sent), sent).toEqual([`${WALL_CLOCK}, ${YEARS}`]);
		}
		expect(requestWallClock.parse('0100-01-01T00:00:00').getUTCFullYear()).toBe(100);
	});

	it('a day keeps its years: it is text', () => {
		expect(requestDay.parse('0001-01-01')).toBe('0001-01-01');
	});
});
