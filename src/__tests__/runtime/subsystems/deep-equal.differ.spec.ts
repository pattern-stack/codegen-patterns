/**
 * Unit tests for DeepEqualDiffer (SYNC-5, SYNC-DIFF-1).
 *
 * What is compared is what the sink names in `compares`; each word is a row of `COMPARISONS`. The same rules through the
 * generated sink, on Postgres, are in `test/scaffold/tests/sync-compare.test.ts`.
 */
import { describe, it, expect } from 'bun:test';
import { COMPARISONS, DeepEqualDiffer } from '../../../../runtime/subsystems/integration/deep-equal.differ';
import { UncomparedFieldError } from '../../../../runtime/subsystems/integration/integration-errors';
import type { Comparison, Compares, DiffResult } from '../../../../runtime/subsystems/integration/integration-field-diff.protocol';

type Rec = Record<string, unknown>;

/** `diff` with every key of the record compared as `value`, unless `named` says otherwise. */
function diff(existing: Rec | null, incoming: Rec, named: Compares<Rec> = {}): DiffResult {
  const all = Object.fromEntries(Object.keys(incoming).map((key) => [key, 'value' as const]));
  return new DeepEqualDiffer<Rec>().diff(existing, incoming, { ...all, ...named });
}

/** Whether `column` of a row that holds `here` changes when the record says `incoming`. */
const changes = (comparison: Comparison, here: unknown, incoming: unknown): boolean =>
  diff({ column: here }, { column: incoming }, { column: comparison }) !== 'noop';

describe('DeepEqualDiffer', () => {
  describe('a record with no row here', () => {
    it('emits {from: null, to: <value>} for every compared value', () => {
      expect(diff(null, { amount: 100, stageName: 'Prospecting' })).toEqual({
        amount: { from: null, to: 100 },
        stageName: { from: null, to: 'Prospecting' },
      });
    });

    it('skips null and undefined, and what is not compared', () => {
      expect(diff(null, { id: 'x', amount: 100, closedAt: null, stageName: undefined }, { id: 'not_compared' })).toEqual({
        amount: { from: null, to: 100 },
      });
    });

    it('is a change even with nothing to say: an empty map, never noop', () => {
      expect(diff(null, { id: 'x', amount: null }, { id: 'not_compared' })).toEqual({});
      expect(diff(null, {})).toEqual({});
    });
  });

  describe('what is compared', () => {
    it('has no list of names: type, fields, lastModifiedAt, deletedAt and providerMetadata are compared like any other', () => {
      for (const name of ['type', 'fields', 'lastModifiedAt', 'deletedAt', 'providerMetadata']) {
        expect(diff({ [name]: 'a' }, { [name]: 'b' })).toEqual({ [name]: { from: 'a', to: 'b' } });
      }
    });

    it('leaves out what the sink names not_compared', () => {
      expect(diff({ updatedAt: 'a', amount: 1 }, { updatedAt: 'b', amount: 1 }, { updatedAt: 'not_compared' })).toBe('noop');
    });

    it('does not compare a key the record leaves out; null is a value', () => {
      expect(diff({ stageName: 'Prospecting', amount: 1 }, { amount: 1 })).toBe('noop');
      expect(diff({ stageName: 'Prospecting' }, { stageName: undefined })).toBe('noop');
      expect(diff({ stageName: 'Prospecting' }, { stageName: null })).toEqual({ stageName: { from: 'Prospecting', to: null } });
    });

    it('stops at a key of the record that compares does not name, also an empty one and on a new record', () => {
      const differ = new DeepEqualDiffer<Rec>();
      for (const existing of [null, {}]) {
        expect(() => differ.diff(existing, { fullName: undefined }, {})).toThrow(UncomparedFieldError);
      }
      expect(() => differ.diff(null, { fullName: 'Ada' }, {})).toThrow("`fullName` is on the record and not in the sink's `compares`");
      expect(new UncomparedFieldError('fullName').nonRetryable).toBe(true);
    });

    it('refuses a comparison the table has no row for', () => {
      expect(() => changes('decimals' as Comparison, 1, 2)).toThrow(/comparison 'decimals' has no row/);
      expect(Object.keys(COMPARISONS).sort()).toEqual(
        ['boolean', 'decimal', 'if_empty', 'json', 'moment', 'not_compared', 'parent_id', 'text', 'uuid', 'value'],
      );
    });
  });

  describe('value', () => {
    it('takes a Date and its ISO text, and a number and its text, as the same', () => {
      const ts = '2026-04-21T13:00:00.000Z';
      expect(changes('value', new Date(ts), new Date(ts))).toBe(false);
      expect(changes('value', new Date(ts), ts)).toBe(false);
      expect(changes('value', new Date(ts), new Date('2026-04-22T13:00:00.000Z'))).toBe(true);
      expect(changes('value', '100', 100)).toBe(false);
      expect(changes('value', 100, '100')).toBe(false);
      expect(changes('value', 'hello', 100)).toBe(true);
    });

    it('takes a text that ends in half a character as it is stored, with U+FFFD in its place', () => {
      const cut = 'title \uD83D';
      expect(changes('value', 'title \uFFFD', cut)).toBe(false);
      expect(changes('value', ['title \uFFFD'], [cut])).toBe(false);
      expect(changes('value', 'title ', cut)).toBe(true);
      expect(changes('value', 'title \uFFFD', 'title \uD83D\uDE00')).toBe(true);
    });

    it('compares a day as its text', () => {
      expect(changes('value', '2027-03-12', '2027-03-12')).toBe(false);
      expect(changes('value', '2027-03-12', '2027-03-13')).toBe(true);
    });

    it('compares a list by its content', () => {
      expect(changes('value', ['a', 'b'], ['a', 'b'])).toBe(false);
      expect(changes('value', ['a', 'b'], ['b', 'a'])).toBe(true);
    });

    // The sink's find view passes a column through bare, so an empty one stays null (#488).
    it("tells null from '', 0 and false", () => {
      expect(changes('value', null, null)).toBe(false);
      expect(changes('value', '', null)).toBe(true);
      expect(changes('value', '', 0)).toBe(true);
      expect(changes('value', 0, null)).toBe(true);
      expect(changes('value', false, null)).toBe(true);
    });
  });

  describe('text', () => {
    it('compares what the column holds: a number is its text, and nothing is read as a number', () => {
      expect(changes('text', '2139', 2139)).toBe(false);
      expect(changes('text', '1e+21', 1e21)).toBe(false);
      for (const [here, incoming] of [['02139', 2139], ['010', 10], ['1e3', 1000], [' 5', 5], ['10', '010'], ['', 0]]) {
        expect([here, incoming, changes('text', here, incoming)]).toEqual([here, incoming, true]);
      }
      expect(changes('text', null, null)).toBe(false);
      expect(changes('text', '', null)).toBe(true);
      expect(changes('text', 'title \uFFFD', 'title \uD83D')).toBe(false);
    });

    it('compares a list element by element, in its order', () => {
      expect(changes('text', ['a', '2'], ['a', 2])).toBe(false);
      expect(changes('text', [null], [undefined])).toBe(false);
      expect(changes('text', ['02'], [2])).toBe(true);
      expect(changes('text', ['a', 'b'], ['b', 'a'])).toBe(true);
      expect(changes('text', ['a'], ['a', 'b'])).toBe(true);
      expect(changes('text', null, [])).toBe(true);
    });
  });

  describe('boolean', () => {
    it('takes what Postgres takes for true and false as the same', () => {
      for (const incoming of [true, 'true', 't', '1', 1]) expect([incoming, changes('boolean', true, incoming)]).toEqual([incoming, false]);
      for (const incoming of [false, 'false', 'f', '0', 0]) expect([incoming, changes('boolean', false, incoming)]).toEqual([incoming, false]);
    });

    it('tells true, false and null apart, and another word is a change', () => {
      expect(changes('boolean', true, 'false')).toBe(true);
      expect(changes('boolean', false, 1)).toBe(true);
      expect(changes('boolean', false, null)).toBe(true);
      expect(changes('boolean', null, 0)).toBe(true);
      expect(changes('boolean', null, null)).toBe(false);
      expect(changes('boolean', true, 'yes')).toBe(true);
      expect(changes('boolean', false, '')).toBe(true);
    });
  });

  describe('moment', () => {
    const here = new Date('2027-01-01T10:00:00.123Z');

    it('takes the same instant to the millisecond as the same, however it is written', () => {
      const same = [
        new Date(here),
        '2027-01-01T10:00:00.123Z',
        '2027-01-01T10:00:00.123456Z',
        '2027-01-01T12:00:00.123+02:00',
        '2027-01-01T12:00:00.123+0200',
        '2027-01-01T05:00:00.123-05',
        '2027-01-01 10:00:00.123+00',
        '2027-01-01T10:00:00.123',
      ];
      for (const incoming of same) expect([incoming, changes('moment', here, incoming)]).toEqual([incoming, false]);
      expect(changes('moment', new Date('2027-01-01T10:00:00.000Z'), '2027-01-01T10:00:00Z')).toBe(false);
      expect(changes('moment', new Date('2027-01-01T00:00:00.000Z'), '2027-01-01')).toBe(false);
      expect(changes('moment', null, null)).toBe(false);
    });

    it('takes another instant, null and a text that is no moment as a change', () => {
      for (const incoming of ['2027-01-01T10:00:00.124Z', '2027-01-01T10:00:00.123+02:00', null, '', 'soon', 1798797600123, new Date('nope')]) {
        expect([incoming, changes('moment', here, incoming)]).toEqual([incoming, true]);
      }
      expect(changes('moment', null, here)).toBe(true);
      expect(changes('moment', 'soon', 'soon')).toBe(true);
    });
  });

  describe('parent_id', () => {
    const id = '0b8a6f0e-1111-4222-8333-abcdefabcdef';

    it("takes '' as null, and an id in upper case as the same", () => {
      expect(changes('parent_id', null, '')).toBe(false);
      expect(changes('parent_id', id, id.toUpperCase())).toBe(false);
      expect(changes('parent_id', id, '')).toBe(true);
      expect(changes('parent_id', null, id)).toBe(true);
      expect(changes('uuid', null, '')).toBe(true);
      expect(diff(null, { roomId: '' }, { roomId: 'parent_id' })).toEqual({});
    });
  });

  describe('decimal', () => {
    it('takes the same amount written another way as the same', () => {
      const same: [unknown, unknown][] = [
        ['10.00', '10'],
        ['10.00', 10],
        ['10', 10],
        ['0.0000001000', 1e-7],
        ['0.0000001000', '1e-7'],
        ['0.0000001000', '1E-7'],
        ['0.50', '.5'],
        ['5', '5.'],
        ['12.5', '+12.50'],
        ['1200', '1.2e3'],
        ['1000000000000000000000', 1e21],
        ['-0.00', 0],
        ['0', '-0'],
        ['007', '7'],
        ['NaN', 'NaN'],
      ];
      for (const [here, incoming] of same) {
        expect([here, incoming, changes('decimal', here, incoming)]).toEqual([here, incoming, false]);
      }
    });

    it('takes two large amounts that Number would take for one as two', () => {
      expect(changes('decimal', '9007199254740993', '9007199254740992')).toBe(true);
      expect(changes('decimal', '0.10000000000000000001', '0.1')).toBe(true);
      expect(changes('decimal', '-1', '1')).toBe(true);
    });

    it('leaves an exponent past what the column holds as the text it is', () => {
      expect(changes('decimal', '1e200001', '10e200000')).toBe(true);
    });

    it('tells null from zero and from empty text', () => {
      expect(changes('decimal', null, 0)).toBe(true);
      expect(changes('decimal', '0', null)).toBe(true);
      expect(changes('decimal', '', 0)).toBe(true);
      expect(changes('decimal', null, null)).toBe(false);
    });
  });

  describe('json', () => {
    it('compares what the column keeps: keys in any order, an undefined member gone, a Date as its text', () => {
      expect(changes('json', { x: 1, y: [1, { z: 'a' }] }, { y: [1, { z: 'a' }], x: 1 })).toBe(false);
      expect(changes('json', { x: 1 }, { x: 1, y: undefined })).toBe(false);
      expect(changes('json', { at: '2026-04-21T13:00:00.000Z' }, { at: new Date('2026-04-21T13:00:00.000Z') })).toBe(false);
      expect(changes('json', null, null)).toBe(false);
    });

    it('is strict: a number and its text differ, and so do an array and an object', () => {
      expect(changes('json', { x: '10' }, { x: 10 })).toBe(true);
      expect(changes('json', '10', 10)).toBe(true);
      expect(changes('json', [1], { 0: 1 })).toBe(true);
      expect(changes('json', { x: null }, {})).toBe(true);
      expect(changes('json', { x: 1 }, { x: 1, y: null })).toBe(true);
      // A member of its own, not the one every object inherits under the same name.
      expect(changes('json', JSON.parse('{"__proto__":{}}'), { x: 1 })).toBe(true);
    });
  });

  describe('uuid', () => {
    it('takes an id in upper case as the same', () => {
      const id = '0b8a6f0e-1111-4222-8333-abcdefabcdef';
      expect(changes('uuid', id, id.toUpperCase())).toBe(false);
      expect(changes('uuid', id, id.replace('0', '1'))).toBe(true);
      expect(changes('uuid', id, null)).toBe(true);
      expect(changes('uuid', null, null)).toBe(false);
    });
  });

  describe('if_empty (the owner)', () => {
    it('is a change only where the row has none', () => {
      expect(changes('if_empty', 'owner-1', 'owner-2')).toBe(false);
      expect(changes('if_empty', 'owner-1', null)).toBe(false);
      expect(changes('if_empty', null, 'owner-2')).toBe(true);
      expect(changes('if_empty', null, null)).toBe(false);
    });
  });
});
