/** What an author writes (LADDER-1): kept whole, or refused with every problem and its place. */
import { describe, expect, it } from 'bun:test';

import { conditionInput, readDefinition } from '../../../../../runtime/subsystems/ladders/definition';
import { fieldKind, tierKind } from '../../../../../runtime/subsystems/ladders/core';

const [MINE, OTHER] = ['00000000-0000-4000-8000-000000000001', '00000000-0000-4000-8000-000000000002'];
const kinds = { field: fieldKind(undefined as never), tier: tierKind(undefined as never) };
const read = (written: unknown) =>
  readDefinition(written, { tierIds: new Set([MINE]), kinds, subject: { subjectType: 'application', fieldTypes: new Map([['reviewed', 'boolean'], ['city', 'string']]) } });
const problems = (written: unknown) => {
  const result = read(written);
  return 'problems' in result ? result.problems.map(({ path, message }) => `${path}: ${message}`) : [];
};
const reviewed = { kind: 'field', field: 'reviewed', operator: 'eq', value: true };

it('is kept as it was written; a tier with no id is a new one', () => {
  const conditions = { kind: 'at_least', count: 2, of: [reviewed, { kind: 'none_of', of: [{ kind: 'tier', tier: OTHER, asks: 'conditions_hold' }] }] };
  const result = read({ versionId: 'as it was read', description: 'Two of two', tiers: [{ id: MINE.toUpperCase(), name: ' First ', conditions }, { name: 'Last', conditions: null }] });
  if ('problems' in result) throw new Error(JSON.stringify(result.problems));
  expect(result.description).toBe('Two of two');
  expect(result.tiers.map(({ id, isNew, name }) => [id === MINE, isNew, name])).toEqual([[true, false, 'First'], [false, true, 'Last']]);
  expect(conditionInput(result.tiers[0]?.conditions as never, kinds)).toEqual(conditions);
  expect(result.tiers[1]?.conditions).toBeNull();
});

describe('what it does not know is refused, and never dropped', () => {
  const tier = (extra: Record<string, unknown>) => ({ tiers: [{ name: 'Open', ...extra }] });
  const CASES: [what: string, written: unknown, problem: string][] = [
    ['`condition:`, which would let everyone in', tier({ condition: reviewed }), "tiers[0].condition: a tier has no such key: it has 'id', 'name' and 'conditions'"],
    ['a key of the definition', { tiers: [], tier: [] }, "tier: a definition has no such key: it has 'description' and 'tiers'"],
    ['a key of a group', tier({ conditions: { kind: 'all_of', of: [reviewed], not: true } }), "tiers[0].conditions.not: 'all_of' has no such key: it has 'of'"],
    ['a count where nothing counts', tier({ conditions: { kind: 'any_of', count: 1, of: [reviewed] } }), "tiers[0].conditions.count: 'any_of' has no such key: it has 'of'"],
    ['a key of a condition', tier({ conditions: { ...reviewed, note: 'x' } }), 'tiers[0].conditions: Unrecognized key: "note"'],
    ['an id that is no text', tier({ id: 5 }), 'tiers[0].id: that is not a tier of this ladder: leave the id out to add one'],
    ['a tier of another ladder', tier({ id: OTHER }), 'tiers[0].id: that is not a tier of this ladder: leave the id out to add one'],
    ['a count no integer holds', tier({ conditions: { kind: 'at_least', count: 99999999999, of: [reviewed] } }), "tiers[0].conditions: 'at_least' needs a 'count': how many of its conditions, a whole number above 0"],
    ['a name with a character 0', tier({ name: 'A\0B' }), 'tiers[0].name: a tier needs a name'],
    ['a name too long to keep', tier({ name: 'x'.repeat(256) }), 'tiers[0].name: a name has at most 255 characters'],
    ['a description that is no text', { tiers: [], description: 5 }, 'description: a description is text'],
    ['a value with a character 0', tier({ conditions: { kind: 'field', field: 'city', operator: 'eq', value: 'A\0B' } }), 'tiers[0].conditions: the value for \'city\' must be text, and is "A\\u0000B"'],
    ['no tiers at all', 'draft', ': a definition is { description, tiers: [{ id, name, conditions }] }'],
  ];
  it.each(CASES)('%s', (_what, written, problem) => {
    expect(problems(written)).toEqual([problem]);
  });
});
