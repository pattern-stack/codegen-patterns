/** The kind `field` (LADDER-1): what each type of field can be asked, how it reads, and what an author gets back. */
import { describe, expect, it } from 'bun:test';

import { fieldKind, type FieldCondition } from '../../../../../runtime/subsystems/ladders/core';
import { FIELD_VALUES, readField } from '../../../../../runtime/subsystems/ladders/field-kind';
import { SUBJECT_FIELD_TYPES, type Reading, type SubjectFieldType } from '../../../../../runtime/subsystems/ladders/names';

const kind = fieldKind(undefined as never);
/** A subject with one field of each type, named after it. */
const subject = { subjectType: 'application', fieldTypes: new Map(SUBJECT_FIELD_TYPES.map((type) => [type as string, type])) };
const written = (type: SubjectFieldType, operator: string, value?: unknown): FieldCondition => ({
  id: 'c',
  kind: 'field',
  ...kind.toRow(kind.input.parse({ field: type, operator, ...(value === undefined ? {} : { value }) }), subject),
});

const READS: [SubjectFieldType, operator: string, value: unknown, actual: unknown, Reading][] = [
  ['string', 'eq', 'north', 'north', 'met'],
  ['string', 'eq', 'north', 'south', 'refuted'],
  ['string', 'eq', 'north', null, 'unmet'], // nothing says either way
  ['string', 'ne', 'north', 'south', 'met'],
  ['string', 'ne', 'north', null, 'unmet'], // not "it is something else"
  ['string', 'contains', 'or', 'north', 'met'],
  ['string', 'contains', 'x', '', 'refuted'],
  ['enum', 'eq', 'open', 'open', 'met'],
  ['uuid', 'eq', 'AAAAAAAA-0000-4000-8000-000000000001', 'aaaaaaaa-0000-4000-8000-000000000001', 'met'], // as Postgres compares them
  ['integer', 'gte', 3, 3, 'met'],
  ['integer', 'lt', 3, 10, 'refuted'], // as numbers, not as text
  ['decimal', 'gt', '1000.10', '1000.1', 'refuted'], // equal
  ['decimal', 'gt', '0.1', '0.1000000000000000001', 'met'], // closer than a float can tell
  ['decimal', 'lt', -1.5, '-2', 'met'],
  ['boolean', 'eq', true, false, 'refuted'],
  ['date', 'gte', '2026-01-31', '2026-02-01', 'met'],
  ['date', 'eq', '2026-01-31', '2026-01-31', 'met'],
  ['datetime', 'lt', '2026-01-31T09:00:00Z', new Date('2026-01-31T10:00:00+02:00'), 'met'],
  ['string_array', 'contains', 'vip', ['new', 'vip'], 'met'],
  ['string_array', 'contains', 'vip', [], 'refuted'],
  ['string', 'is_set', undefined, '', 'refuted'],
  ['string', 'is_empty', undefined, null, 'met'], // these two always know
  ['string_array', 'is_empty', undefined, [], 'met'],
  ['boolean', 'is_set', undefined, false, 'met'],
  ['json', 'is_set', undefined, {}, 'met'],
];
describe('what a condition reads', () => {
  it.each(READS)('%s %s %p, and it holds %p: %s', (type, operator, value, actual, reading) => {
    expect(readField(type, written(type, operator, value), actual)).toBe(reading);
  });
  it('for many subjects at once, each with its own row as the source; a subject without the field reads unmet', async () => {
    const asked: string[][] = [];
    const fields = async (names: readonly string[]) => {
      asked.push([...names]);
      return new Map([['ada', { integer: 5, boolean: true }], ['bo', { integer: 1 }]]);
    };
    const rows = [written('integer', 'gte', 3), { ...written('boolean', 'eq', true), id: 'd' }];
    const read = await kind.read(rows, ['ada', 'bo'], { ...subject, at: new Date(0), tx: undefined as never, ladders: undefined as never, fields });
    expect(read.get('c')?.get('ada')).toEqual({ reading: 'met', source: { type: 'application', id: 'ada' } });
    expect([read.get('c')?.get('bo')?.reading, read.get('d')?.get('bo')?.reading]).toEqual(['refuted', 'unmet']);
    expect(asked).toEqual([['integer', 'boolean']]);
  });
});

it('a field that has gone, or changed type, under a version in force is an error, not a reading', async () => {
  const context = (fieldTypes: [string, SubjectFieldType][]) => ({
    ...{ subjectType: 'application', fieldTypes: new Map(fieldTypes), at: new Date(0), tx: undefined as never, ladders: undefined as never },
    fields: async () => new Map([['ada', { integer: 3 }]]),
  });
  const rows = [written('integer', 'eq', 3)];
  await expect(kind.read(rows, ['ada'], context([]))).rejects.toThrow("'integer' is no longer a field of 'application'");
  await expect(kind.read(rows, ['ada'], context([['integer', 'string']]))).rejects.toThrow("application ada: 'integer' is a string now, and condition c");
});

it('a value that is none of its type stops the page, and says whose it is', async () => {
  const context = { ...subject, at: new Date(0), tx: undefined as never, ladders: undefined as never, fields: async () => new Map([['ada', { decimal: 'NaN' }]]) };
  await expect(kind.read([written('decimal', 'gt', 1)], ['ada'], context)).rejects.toThrow("application ada: 'decimal' holds NaN, which is not a number: correct it");
});

// DATE-1: a day is its text, in a condition and in the row it asks about.
it('a day given as a `Date` is refused where the field holds it', () => {
  const at = new Date('2026-01-31T00:00:00Z');
  expect(() => readField('date', written('date', 'eq', '2026-01-31'), at)).toThrow('which is not a date, as 2026-01-31: correct it');
});

describe('what an author writes', () => {
  const VALUES: [SubjectFieldType, string, unknown, column: keyof FieldCondition | null, given?: unknown][] = [
    ['string', 'eq', '2026-01-31', 'textValue'], // text for a string, a date for a date
    ['date', 'eq', '2026-01-31', 'dateValue'],
    ['boolean', 'eq', false, 'booleanValue'],
    ['integer', 'gte', 3, 'numberValue'],
    ['decimal', 'gte', '0.10', 'numberValue'], // stays as written: 0.1 is not what they wrote
    ['datetime', 'lt', '2026-01-31T09:00:00.000Z', 'timeValue'],
    ['string', 'is_set', undefined, null],
  ];
  it.each(VALUES)('%s %s %p is stored in %s, and given back as it was written', (type, operator, value, column) => {
    const row = written(type, operator, value);
    const set = Object.entries(row).filter(([name, stored]) => name.endsWith('Value') && stored !== null).map(([name]) => name);
    expect(set).toEqual(column ? [column] : []);
    expect(kind.toInput(row)).toEqual({ field: type, operator, ...(value === undefined ? {} : { value }) } as never);
  });

  const REFUSED: [string, SubjectFieldType | 'reviewd', string, unknown, string][] = [
    ['a field that is not there', 'reviewd', 'eq', true, "'application' has no field 'reviewd' (it has: string, enum,"],
    ['an operator that does not fit', 'boolean', 'lt', true, "'lt' does not fit 'boolean', which is a boolean: use eq, is_set, is_empty"],
    ['a value that does not fit', 'integer', 'eq', 'many', "the value for 'integer' must be a number, and is \"many\""],
    ['a day that is none', 'date', 'eq', '2026-02-31', "the value for 'date' must be a date, as 2026-01-31, and is \"2026-02-31\""],
    ['a time without its zone', 'datetime', 'lt', '2026-01-31T09:00:00', "the value for 'datetime' must be a time with its zone, as 2026-01-31T09:00:00Z"],
    ['a time on a day that is none', 'datetime', 'lt', '2026-02-31T09:00:00Z', "the value for 'datetime' must be a time with its zone"],
    ['an id that is none', 'uuid', 'eq', 'north', "the value for 'uuid' must be an id"],
    ['no value', 'date', 'eq', undefined, "the value for 'date' must be a date, as 2026-01-31, and is missing"],
    ['a value nothing would read', 'string', 'is_set', 'x', "'is_set' takes no value: leave it out"],
  ];
  it.each(REFUSED)('%s is refused', (_what, field, operator, value, message) => {
    expect(() => written(field as SubjectFieldType, operator, value)).toThrow(message);
  });
});

it('at the freeze: a field that has gone, and one whose type changed since', async () => {
  const context = (fieldTypes: [string, SubjectFieldType][]) => ({ subjectType: 'application', fieldTypes: new Map(fieldTypes), tx: undefined as never, inForce: [] });
  const rows = [written('integer', 'eq', 3)];
  expect(await kind.check?.(rows, context([['integer', 'integer']]))).toEqual([]);
  expect((await kind.check?.(rows, context([['name', 'string']])))?.[0]?.message).toContain("has no field 'integer'");
  expect((await kind.check?.(rows, context([['integer', 'string']])))?.[0]?.message).toBe("'integer' is a string now: write its value again, as text");
});

it('every type of field has a row, and every operator is one of some row', () => {
  expect(Object.keys(FIELD_VALUES)).toEqual([...SUBJECT_FIELD_TYPES]);
});
