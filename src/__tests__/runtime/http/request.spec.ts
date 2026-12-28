/**
 * `runtime/http/request.ts` (HTTP-1): a request holds only what its route takes, and the refusal says what that is.
 */
import { describe, expect, it } from 'bun:test';
import { z } from 'zod';

import { includeQuerySchema, isJsonBody, noQuerySchema, requestDecimal, requestDay, requestMoment, requestSchema, requestWallClock } from '../../../../runtime/http/request';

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

describe("a decimal's filter", () => {
	const read = (sent: unknown) => {
		const got = requestDecimal.safeParse(sent);
		return got.success ? got.data : got.error.issues.map((issue) => issue.message).join();
	};

	it('takes text of up to 100 digits and a number a double holds', () => {
		const long = '12345678901234567890.123456789';
		expect(read(`-0.${'1'.repeat(99)}`)).toBe(`-0.${'1'.repeat(99)}`);
		for (const sent of ['1'.repeat(101), `0.${'1'.repeat(16_400)}`]) expect(read(sent)).toBe('expected a number of at most 100 digits');
		expect([long, '-0.5', 5, 1200.5, 123456789012345, 1e3].map(read)).toEqual([long, '-0.5', '5', '1200.5', '123456789012345', '1000']);
	});

	it('refuses a number a double may have rounded', () => {
		for (const sent of [JSON.parse('12345678901234567999'), 1234567890.1234567, 1e21, 1e-7]) {
			expect(read(sent)).toBe('expected a number; one this long or this large goes as text, "1200.50"');
		}
	});

	it('is never a list, nor anything else', () => {
		for (const sent of [['5'], [5], true, null, {}, '', 'ten', '1e3', Number.NaN]) expect(read(sent)).toBe('expected a number');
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
