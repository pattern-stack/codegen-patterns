/**
 * What a custom field's value may be (FIELDS-2, `runtime/base-classes/custom-field-values.ts`).
 */
import { describe, expect, test } from 'bun:test';

import { clearsField, CUSTOM_FIELD_VALUES, type CustomFieldValueType, MAX_OPTION_KEY, referenceValue } from '../../../runtime/base-classes/custom-field-values';
import { camelCase } from '../../config/file-naming';
import { CUSTOM_FIELD_TYPES, MAX_OPTION_KEY as COLUMN_MAX } from '../../schema/custom-fields';

const read = (type: CustomFieldValueType, sent: unknown) => CUSTOM_FIELD_VALUES[type].read(sent);
const kept = (type: CustomFieldValueType, sent: unknown) => {
	const result = read(type, sent);
	if (!result.ok) throw new Error(`refused: takes ${result.takes}`);
	return result.value;
};

test('a row for each type a definition may have, in the column its table keeps it in', () => {
	const columns = Object.entries(CUSTOM_FIELD_TYPES).map(([type, { valueColumn }]) => [type, valueColumn && camelCase(valueColumn)]);
	expect(Object.entries(CUSTOM_FIELD_VALUES).map(([type, { prop }]) => [type, prop])).toEqual(columns);
});

test("an option's key is as long here as its column lets it be", () => expect(MAX_OPTION_KEY).toBe(COLUMN_MAX));

test('only a number, a day and a moment have an order, and so take a range', () => {
	const ordered = Object.entries(CUSTOM_FIELD_VALUES).filter(([, row]) => row.range !== null).map(([type]) => type);
	expect(ordered).toEqual(['number', 'date', 'moment']);
	expect(referenceValue('warehouse', 'warehouseValue').range).toBeNull();
});

describe('what each type keeps', () => {
	const cases: [CustomFieldValueType, unknown, unknown][] = [
		['text', 'Corner Bakery', 'Corner Bakery'],
		['text', ' ', ' '],
		['text', 'pizza \u{1f355}', 'pizza \u{1f355}'],
		['text', 'x'.repeat(10_000), 'x'.repeat(10_000)],
		['number', '1200.50', '1200.50'],
		['number', 1200.5, '1200.5'],
		['number', 0, '0'],
		['number', -0.001, '-0.001'],
		['number', '100000000000000000000', '100000000000000000000'],
		['number', '9'.repeat(100), '9'.repeat(100)],
		// The forms a request's decimal takes (NUM-1): an exponent, in a text and in a JSON number.
		['number', '1e5', '1e5'],
		['number', '1e21', '1e21'],
		['number', 1e-7, '1e-7'],
		['boolean', false, false],
		['date', '2028-02-29', '2028-02-29'],
		['date', '0001-01-01', '0001-01-01'],
		['moment', '2027-03-12T09:30:00+02:00', new Date('2027-03-12T07:30:00Z')],
		['moment', new Date(0), new Date(0)],
		// A moment may leave out its seconds, as in every other request (DATE-1).
		['moment', '2027-03-12T09:30Z', new Date('2027-03-12T09:30:00Z')],
		['option', 'won', 'won'],
		['options', ['travel', 'food'], ['travel', 'food']],
	];
	test.each(cases)('%s: %p', (type, sent, value) => expect(kept(type, sent)).toEqual(value));
});

describe('what each type refuses', () => {
	const cases: [CustomFieldValueType, unknown][] = [
		['text', 12],
		['text', 'a\0b'],
		['text', 'half \ud83c'],
		['text', '\udf55 half'],
		['text', 'x'.repeat(10_001)],
		['number', '1e'],
		['number', '1e1000'],
		['number', '1e400'],
		['number', 1.234567890123456e21],
		['number', '1,200'],
		['number', ' 12'],
		['number', '12\n'],
		['number', 'NaN'],
		['number', Number.NaN],
		['number', Number.POSITIVE_INFINITY],
		['number', '9'.repeat(101)],
		['number', true],
		['boolean', 'true'],
		['boolean', 0],
		['date', '2027-02-29'],
		['date', '0000-01-01'],
		['date', '2027-03-12T00:00:00Z'],
		['date', new Date(0)],
		['moment', '2027-03-12T09:30:00'],
		['moment', '2027-03-12'],
		['moment', '0001-01-01T00:00:00Z'],
		['moment', '0099-12-31T00:00:00Z'],
		['moment', '0001-01-01T00:00:00+14:00'],
		['moment', '9999-12-31T23:59:59-14:00'],
		['moment', new Date('no')],
		['option', ['won']],
		['options', 'won'],
		['options', ['won', 'won']],
		['options', ['won', '']],
		['options', ['won', 3]],
		['options', Array.from({ length: 101 }, (_, i) => `o${i}`)],
	];
	test.each(cases)('%s: %p', (type, sent) => expect(read(type, sent).ok).toBe(false));
});

test('a JSON number that a double has already rounded is refused, and its text is taken', () => {
	// JSON.parse makes 9007199254740992 of the first, so what would be kept is not what was sent.
	expect(read('number', JSON.parse('9007199254740993')).ok).toBe(false);
	expect(kept('number', '9007199254740993')).toBe('9007199254740993');
	expect(read('number', JSON.parse('0.12345678901234567')).ok).toBe(false);
	expect(kept('number', JSON.parse('123456789012.345'))).toBe('123456789012.345');
});

test('the answer to a refused value says what the field takes, and never what was sent', () => {
	for (const type of Object.keys(CUSTOM_FIELD_VALUES) as CustomFieldValueType[]) {
		const result = read(type, { secret: 'hunter2' });
		expect(result.ok).toBe(false);
		expect(JSON.stringify(result)).not.toContain('hunter2');
	}
});

test('a reference takes the id of a row, as a key column does', () => {
	const warehouse = referenceValue('warehouse', 'warehouseValue');
	expect(warehouse.read('00000000-0000-0000-0000-00000000000a')).toEqual({ ok: true, value: '00000000-0000-0000-0000-00000000000a' });
	expect(warehouse.read('north')).toEqual({ ok: false, takes: 'the id of a warehouse' });
});

test('null, an empty text and an empty list clear a field; false, 0 and a space are values', () => {
	expect([null, '', []].map(clearsField)).toEqual([true, true, true]);
	expect([false, 0, ' ', [''], undefined].map(clearsField)).toEqual([false, false, false, false, false]);
});

describe('what a filter is sent, from a query string', () => {
	const filter = (type: CustomFieldValueType, sent: unknown) => CUSTOM_FIELD_VALUES[type].fromQuery(sent);

	test("true and false are written as text, and no other word is one", () => {
		expect(['true', 'false', true, false].map((sent) => filter('boolean', sent))).toEqual([true, false, true, false]);
		for (const other of ['yes', '1', 'TRUE', '', 1, 0, null]) {
			expect(filter('boolean', other)).toBe(other);
			expect(CUSTOM_FIELD_VALUES.boolean.read(filter('boolean', other)).ok).toBe(false);
		}
	});

	test('one choice is a list of one; an empty one stays empty, and a list stays as it is', () => {
		expect(filter('options', 'food')).toEqual(['food']);
		expect(filter('options', '')).toBe('');
		expect(filter('options', ['food', 'rent'])).toEqual(['food', 'rent']);
	});

	test('of every other type, what was sent is what it reads', () => {
		for (const type of Object.keys(CUSTOM_FIELD_VALUES) as CustomFieldValueType[]) {
			if (type !== 'boolean' && type !== 'options') expect([type, filter(type, 'true'), filter(type, ['x'])]).toEqual([type, 'true', ['x']]);
		}
		expect(referenceValue('warehouse', 'warehouseValue').fromQuery('true')).toBe('true');
	});

	test('a write reads none of it: there, "true" is no yes and a choice is a list', () => {
		expect(CUSTOM_FIELD_VALUES.boolean.read('true').ok).toBe(false);
		expect(CUSTOM_FIELD_VALUES.options.read('food').ok).toBe(false);
	});
});

test('a moment may leave out its seconds, in a filter as in a write', () => {
	const row = CUSTOM_FIELD_VALUES.moment;
	expect(row.read(row.fromQuery('2027-03-12T09:30Z'))).toEqual({ ok: true, value: new Date('2027-03-12T09:30:00Z') });
});
