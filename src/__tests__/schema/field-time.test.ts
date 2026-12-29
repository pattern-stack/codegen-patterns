/**
 * DATE-1: which time value a declared field is (`src/schema/field-time.ts`).
 */

import { describe, expect, it } from 'bun:test';
import { EntityDefinitionSchema } from '../../schema/entity-definition.schema';
import { TIME_VALUES, timeDefaultIssue, timeValueOf } from '../../schema/field-time';
import * as request from '../../../runtime/http/request';

describe('timeValueOf', () => {
	it('reads `type:` and `timezone:`', () => {
		expect(timeValueOf({ type: 'date' })).toBe('day');
		expect(timeValueOf({ type: 'datetime' })).toBe('moment');
		expect(timeValueOf({ type: 'datetime', timezone: true })).toBe('moment');
		expect(timeValueOf({ type: 'datetime', timezone: false })).toBe('wallClock');
		expect(timeValueOf({ type: 'string' })).toBeNull();
		expect(timeValueOf({})).toBeNull();
	});

	it('names an export of `runtime/http/request.ts` for what a request sends', () => {
		for (const row of Object.values(TIME_VALUES)) expect(request).toHaveProperty(row.request);
	});
});

/** The messages a field declaration is refused with, or `[]`. */
function refusals(field: Record<string, unknown>): string[] {
	const parsed = EntityDefinitionSchema.safeParse({ entity: { name: 'note', plural: 'notes' }, fields: { at: field } });
	return parsed.success ? [] : parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`);
}

describe('a `default:` and an `example:` of a time value', () => {
	it('a default of a date is `now` or a real day', () => {
		for (const value of ['now', 'now()', 'CURRENT_TIMESTAMP', '2027-03-12', null]) {
			expect(refusals({ type: 'date', default: value }), String(value)).toEqual([]);
		}
		for (const value of ['soon', '2027-02-30', '2027-03-12T00:00:00Z', 20270312]) {
			expect(refusals({ type: 'date', default: value }), String(value)).toEqual([
				"fields.at.default: A date's 'default' is 'now' or a day, as 2027-03-12.",
			]);
		}
	});

	it('a default of a datetime is `now`, with a zone or without', () => {
		for (const timezone of [true, false]) {
			expect(refusals({ type: 'datetime', timezone, default: 'now' })).toEqual([]);
			for (const value of ['soon', '2027-03-12T09:30:00Z', '2027-03-12T09:30:00']) {
				expect(refusals({ type: 'datetime', timezone, default: value }), value).toEqual([
					"fields.at.default: A datetime's 'default' can only be 'now'.",
				]);
			}
		}
	});

	it('the message says nothing of a type that is no time', () => {
		expect(timeDefaultIssue({ type: 'string', default: 'soon' })).toBeNull();
	});

	it('an example is one the field takes', () => {
		expect(refusals({ type: 'date', example: '2027-03-12' })).toEqual([]);
		expect(refusals({ type: 'datetime', example: '2027-03-12T09:30:00+02:00' })).toEqual([]);
		expect(refusals({ type: 'datetime', timezone: false, example: '2027-03-12T09:30:00' })).toEqual([]);
		const day = 'expected a day, as 2027-03-12';
		for (const [field, form] of [
			[{ type: 'date', example: '2027-02-30' }, day],
			[{ type: 'date', example: '2027-03-12T00:00:00Z' }, day],
			[{ type: 'datetime', example: '2027-03-12T09:30:00' }, 'expected a moment with its zone, as 2027-03-12T09:30:00Z'],
			[{ type: 'datetime', timezone: false, example: '2027-03-12T09:30:00+02:00' }, 'expected a time with no zone, as 2027-03-12T09:30:00'],
		] as const) {
			expect(refusals(field), JSON.stringify(field)).toEqual([
				`fields.at.example: 'example' must be a value this field accepts (type: ${field.type}): ${form}`,
			]);
		}
	});
});
