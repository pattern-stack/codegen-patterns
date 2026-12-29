/**
 * A numeric field's `min:` / `max:` (DDL-1, `src/schema/field-range.ts`): when they are refused, with what, and what the
 * write DTO and the example do with them.
 */

import { describe, expect, it } from 'bun:test';
import { z } from 'zod';
import { requestDecimal, requestInteger } from '../../../runtime/http/request.js';
import { zodRangeChecks } from '../../../templates/entity/new/backend/entity-locals.js';
import { fieldExample } from '../../derived/examples';
import { deriveFieldFacts } from '../../derived/columns/fields';
import { FieldDefinitionSchema } from '../../schema/entity-definition.schema';

const problems = (field: Record<string, unknown>) => {
	const r = FieldDefinitionSchema.safeParse(field);
	return r.success ? [] : r.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`);
};

describe('min / max on a field', () => {
	it.each([
		[{ type: 'integer', min: 0, max: 23 }],
		[{ type: 'integer', min: 5, max: 5 }],
		[{ type: 'decimal', min: -0.5, max: 99.5, default: '12.50', example: 3 }],
		[{ type: 'decimal', max: 3_000_000_000 }],
	])('accepts %j', (field) => {
		expect(problems(field)).toEqual([]);
	});

	it.each([
		[{ type: 'string', min: 1 }, "min: 'min' can only be used with type 'integer' or 'decimal'"],
		[{ type: 'date', max: 1 }, "max: 'max' can only be used with type 'integer' or 'decimal'"],
		[
			{ type: 'integer', choices: ['1', '2'], min: 1 },
			"min: 'min' does not apply to an enum field ('choices:'): its values are its range — remove 'min'",
		],
		[{ type: 'integer', min: 9, max: 3 }, "min: 'min' 9 is above 'max' 3: no value could satisfy both"],
		[
			{ type: 'integer', min: 0.5 },
			"min: 'min' 0.5 on an integer must be a whole number from -2147483648 to 2147483647, which is what the column holds",
		],
		[
			{ type: 'integer', max: 3_000_000_000 },
			"max: 'max' 3000000000 on an integer must be a whole number from -2147483648 to 2147483647, which is what the column holds",
		],
		[{ type: 'decimal', max: 2 ** 53 }, "max: 'max' 9007199254740992 is too large to be held exactly — write the rule as a 'checks:' entry"],
		[{ type: 'integer', max: 100, default: 120 }, "default: 'default' 120 is above 'max' 100"],
		// A `default:` of a number is a number, range or not (NUM-1).
		[{ type: 'decimal', default: 'abc' }, `default: 'default' "abc" is no decimal: expected a number, as 12.50`],
		[{ type: 'decimal', default: 'NaN' }, `default: 'default' "NaN" is no decimal: expected a number, as 12.50`],
		[{ type: 'decimal', default: Number.NaN }, `default: 'default' NaN is no decimal: expected a number, as 12.50`],
		[{ type: 'decimal', default: true }, "default: 'default' true is no decimal: expected a number, as 12.50"],
		[{ type: 'decimal', default: 1234567890.1234567 }, `default: 'default' 1234567890.1234567 is no decimal: expected a number; one this long or this large goes as text, "1200.50"`],
		[{ type: 'integer', default: 1.5 }, "default: 'default' 1.5 is no integer: expected a whole number from -2147483648 to 2147483647"],
		[{ type: 'integer', default: '7' }, `default: 'default' "7" is no integer: expected a whole number from -2147483648 to 2147483647`],
		[{ type: 'integer', default: 3_000_000_000 }, "default: 'default' 3000000000 is no integer: expected a whole number from -2147483648 to 2147483647"],
		[{ type: 'decimal', min: 0, default: '-0.01' }, "default: 'default' -0.01 is below 'min' 0"],
		[{ type: 'integer', max: 100, example: 120 }, "example: 'example' 120 is above 'max' 100"],
		// An `example:` is one the create DTO takes, by the request's own schema (NUM-1).
		[{ type: 'integer', example: 3_000_000_000 }, "example: 'example' must be a value this field accepts (type: integer; an enum's example is one of its choices, a string's fits min_length/max_length)"],
		[{ type: 'decimal', example: 1234567890.1234567 }, "example: 'example' must be a value this field accepts (type: decimal; an enum's example is one of its choices, a string's fits min_length/max_length)"],
	])('refuses %j', (field, message) => {
		expect(problems(field)).toEqual([message]);
	});
});

const chain = (type: string, min: number | null, max: number | null): z.ZodType =>
	new Function('requestInteger', 'requestDecimal', `return ${type === 'integer' ? 'requestInteger' : 'requestDecimal'}${zodRangeChecks({ name: 'n', type, min, max })}`)(requestInteger, requestDecimal) as z.ZodType;
const takes = (schema: z.ZodType, value: unknown) => schema.safeParse(value).success;

describe('the write DTO', () => {
	it('an integer: the bounds the YAML has, inside what its column holds', () => {
		expect(zodRangeChecks({ name: 'n', type: 'integer', min: 0, max: 23 })).toBe('.min(0).max(23)');
		expect(zodRangeChecks({ name: 'n', type: 'integer', min: 1, max: null })).toBe('.min(1)');
		expect(zodRangeChecks({ name: 'n', type: 'integer', min: null, max: 0 })).toBe('.max(0)');
		expect([1, 3e9].map((v) => takes(chain('integer', 1, null), v))).toEqual([true, false]);
		expect([-1, -3e9].map((v) => takes(chain('integer', null, 0), v))).toEqual([true, false]);
		expect(zodRangeChecks({ name: 'n', type: 'integer', min: null, max: null })).toBe('');
		const hour = chain('integer', 0, 23);
		expect([0, 23].map((v) => takes(hour, v))).toEqual([true, true]);
		expect([-1, 24, 1.5].map((v) => takes(hour, v))).toEqual([false, false, false]);
	});

	it('a decimal: a number inside the range, kept as the string it came as', () => {
		const pct = chain('decimal', 0, 100);
		expect(pct.parse('12.50')).toBe('12.50');
		expect(pct.parse(100)).toBe('100');
		// A small JSON number reads as text with an exponent, and Postgres takes it.
		expect(pct.parse(0.0000005)).toBe('5e-7');
		expect(['1e1', '1E-3', '1e-324'].every((v) => takes(pct, v))).toBe(true);
		expect(['0', '100', '99.999999999999999999999'].every((v) => takes(pct, v))).toBe(true);
		const r = pct.safeParse('100.5');
		expect(r.error!.issues[0]!.message).toBe('must be a number from 0 to 100');
	});

	it('a decimal the database would store as something else is refused: hex, infinity, NaN, blank', () => {
		const atLeast = chain('decimal', 0, null);
		for (const v of ['0x10', 'Infinity', 'NaN', '', ' ', 'abc', '1e', 'e5', '1.', '-1']) expect(`${v}: ${takes(atLeast, v)}`).toBe(`${v}: false`);
		expect(atLeast.safeParse('-1').error!.issues[0]!.message).toBe('must be a number of at least 0');
		expect(chain('decimal', null, 5).safeParse('6').error!.issues[0]!.message).toBe('must be a number of at most 5');
	});

	it("a decimal's range reaches the API docs as its description, since a refinement does not", () => {
		const schema = z.toJSONSchema(z.object({ pct: chain('decimal', 0, 100).nullable().optional(), hour: chain('integer', 0, 23) }), { io: 'input' });
		expect(JSON.stringify(schema.properties!.pct)).toContain('"description":"A number from 0 to 100."');
		expect(schema.properties!.hour).toMatchObject({ minimum: 0, maximum: 23 });
	});

	it('a type with no range text is refused by name, never printed without its bounds', () => {
		expect(() => zodRangeChecks({ name: 'at', type: 'date', min: 0, max: null })).toThrow(/field 'at' range on type 'date'/);
	});
});

describe('the example', () => {
	const example = (field: Record<string, unknown>) => fieldExample(deriveFieldFacts({ n: field as { type: string } }, 'thing', null)[0]!);

	it('is a value inside the range', () => {
		expect(example({ type: 'integer' })).toBe(1);
		expect(example({ type: 'integer', min: 10 })).toBe(10);
		expect(example({ type: 'integer', max: 0 })).toBe(0);
		expect(example({ type: 'decimal', min: 0, max: 100 })).toBe('10.00');
		expect(example({ type: 'decimal', max: 1 })).toBe('1');
		expect(example({ type: 'decimal', min: 12.5 })).toBe('12.5');
		expect(example({ type: 'decimal', min: 0, max: 0.0000001 })).toBe('1e-7');
	});
});
