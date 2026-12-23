/**
 * What a tree of conditions reads (ADR-050 §3), as the ADR's table, and which leaves settled it.
 */
import { describe, expect, it } from 'bun:test';

import {
  decisiveConditions,
  GROUP_KIND_NAMES,
  READINGS,
  readingOf,
  type Condition,
  type GroupKindName,
  type Reading,
} from '../../../../../runtime/subsystems/ladders/core';
import { GROUP_KINDS } from '../../../../../runtime/subsystems/ladders/conditions';

const leaf = (id: string): Condition => ({ id, kind: 'fact' });
const group = (kind: GroupKindName, of: Condition[], count?: number): Condition => ({ id: kind, kind, of, count });
const from = (readings: Readonly<Record<string, Reading>>) => (id: string) => readings[id] ?? 'unmet';

describe('what a group reads, from what its children read', () => {
  // The children, then all_of, any_of, none_of.
  const TWO: [Reading, Reading, Reading, Reading, Reading][] = [
    ['met', 'met', /*       */ 'met', 'met', 'refuted'],
    ['met', 'unmet', /*     */ 'unmet', 'met', 'refuted'],
    ['met', 'refuted', /*   */ 'refuted', 'met', 'refuted'],
    ['unmet', 'unmet', /*   */ 'unmet', 'unmet', 'unmet'],
    ['unmet', 'refuted', /* */ 'refuted', 'unmet', 'unmet'],
    ['refuted', 'refuted', /**/ 'refuted', 'refuted', 'met'],
  ];
  it.each(TWO)('%s and %s: all_of is %s, any_of is %s, none_of is %s', (a, b, all, any, none) => {
    for (const [first, second] of [[a, b], [b, a]] as const) {
      const read = (kind: GroupKindName) => readingOf(group(kind, [leaf('a'), leaf('b')]), from({ a: first, b: second }));
      expect([read('all_of'), read('any_of'), read('none_of')]).toEqual([all, any, none]);
    }
  });

  // Three children, asked for two of them.
  const TWO_OF_THREE: [Reading, Reading, Reading, Reading][] = [
    ['met', 'met', 'met', /*          */ 'met'],
    ['met', 'met', 'unmet', /*        */ 'met'],
    ['met', 'met', 'refuted', /*      */ 'met'],
    ['met', 'unmet', 'unmet', /*      */ 'unmet'],
    ['met', 'unmet', 'refuted', /*    */ 'unmet'], // the unmet one could still be met
    ['met', 'refuted', 'refuted', /*  */ 'refuted'], // two can no longer be
    ['unmet', 'unmet', 'unmet', /*    */ 'unmet'],
    ['unmet', 'unmet', 'refuted', /*  */ 'unmet'],
    ['unmet', 'refuted', 'refuted', /**/ 'refuted'],
    ['refuted', 'refuted', 'refuted', 'refuted'],
  ];
  it.each(TWO_OF_THREE)('%s, %s and %s: at_least 2 is %s', (a, b, c, reads) => {
    expect(readingOf(group('at_least', [leaf('a'), leaf('b'), leaf('c')], 2), from({ a, b, c }))).toBe(reads);
  });

  it('a leaf reads what its kind says, and unmet when nothing answered', () => {
    for (const reading of READINGS) expect(readingOf(leaf('a'), from({ a: reading }))).toBe(reading);
    expect(readingOf(leaf('a'), from({}))).toBe('unmet');
  });

  it('none_of(none_of(x)): x that merely ages out does not turn into a refusal', () => {
    const twice = group('none_of', [group('none_of', [leaf('x')])]);
    expect(readingOf(twice, from({ x: 'met' }))).toBe('met');
    expect(readingOf(twice, from({ x: 'unmet' }))).toBe('unmet');
    expect(readingOf(twice, from({ x: 'refuted' }))).toBe('refuted');
  });

  it('every kind of group has a row, and a group a frozen version could not have is an error', () => {
    expect(Object.keys(GROUP_KINDS)).toEqual([...GROUP_KIND_NAMES]);
    for (const kind of GROUP_KIND_NAMES) expect(() => readingOf(group(kind, [], 1), from({}))).toThrow(`an empty ${kind} group asks nothing`);
    expect(() => readingOf(group('at_least', [leaf('a')]), from({}))).toThrow('an at_least group has no count');
  });
});

describe('the conditions that settled a reading', () => {
  const [cv, visa, reference] = [leaf('cv'), leaf('visa'), leaf('reference')];
  const CASES: [string, Condition, Record<string, Reading>, Reading, string[]][] = [
    ['all_of met: every child', group('all_of', [cv, visa]), { cv: 'met', visa: 'met' }, 'met', ['cv', 'visa']],
    ['all_of refuted: the refuted ones', group('all_of', [cv, visa, reference]), { cv: 'met', visa: 'refuted' }, 'refuted', ['visa']],
    ['all_of unmet: what is still missing', group('all_of', [cv, visa]), { cv: 'met' }, 'unmet', ['visa']],
    ['any_of met: the met ones', group('any_of', [cv, visa]), { cv: 'met', visa: 'refuted' }, 'met', ['cv']],
    ['any_of unmet: none was met', group('any_of', [cv, visa]), { visa: 'refuted' }, 'unmet', ['cv', 'visa']],
    ['none_of refuted: the ones that are so', group('none_of', [cv, visa]), { cv: 'met' }, 'refuted', ['cv']],
    ['none_of unmet: the ones not ruled out', group('none_of', [cv, visa]), { visa: 'refuted' }, 'unmet', ['cv']],
    ['at_least refuted: the ones that make it impossible', group('at_least', [cv, visa, reference], 2), { cv: 'met', visa: 'refuted', reference: 'refuted' }, 'refuted', ['visa', 'reference']],
    // Why is it not met? The group inside is not refuted, and both of its children are why: cv is not, and visa is not.
    ['a group in a none_of, unmet', group('none_of', [group('all_of', [cv, visa])]), { cv: 'met' }, 'unmet', ['cv', 'visa']],
  ];
  it.each(CASES)('%s', (_name, condition, readings, reads, decisive) => {
    expect(readingOf(condition, from(readings))).toBe(reads);
    expect(decisiveConditions(condition, from(readings)).map(({ id }) => id)).toEqual(decisive);
  });
});
