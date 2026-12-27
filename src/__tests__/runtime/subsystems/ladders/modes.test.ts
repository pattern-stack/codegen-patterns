/**
 * The two ways to place a subject (ADR-050 §4), as a table per mode. The ladder is Screening, Interview, Offer, Hired.
 */
import { describe, expect, it } from 'bun:test';

import { LADDER_MODE_NAMES, LADDER_MODES, type Reading, type TierReading } from '../../../../../runtime/subsystems/ladders/core';

const TIERS = ['Screening', 'Interview', 'Offer', 'Hired'];
const READS = { '+': 'met', '.': 'unmet', x: 'refuted' } as const satisfies Record<string, Reading>;

/** `'+ . x +'`: what each tier's conditions read, lowest first. `+` met, `.` unmet, `x` refuted. */
const reading = (text: string): TierReading[] =>
  text.split(' ').map((mark, i) => ({ tierId: TIERS[i] as string, reading: READS[mark as keyof typeof READS] }));
/** For each tier: does the subject stand there or above? */
const standsThere = (mode: 'independent' | 'sequential', text: string, passed: string[]) =>
  TIERS.map((tier) => Object.entries(READS).find(([, r]) => r === LADDER_MODES[mode].standsAtOrAbove(tier, reading(text), new Set(passed)))?.[0]).join(' ');

it('every mode has a row', () => {
  expect(Object.keys(LADDER_MODES)).toEqual([...LADDER_MODE_NAMES]);
});

describe('independent: the highest tier whose conditions are met', () => {
  const CASES: [tiers: string, standsAt: string | null, atOrAbove: string][] = [
    ['. . . .', null, /*   */ '. . . .'],
    ['+ . . .', 'Screening', '+ . . .'],
    ['+ + . .', 'Interview', '+ + . .'],
    ['. . + .', 'Offer', /* */ '+ + + .'], // the tiers below need not hold
    ['+ x + x', 'Offer', /* */ '+ + + x'],
    ['x x x x', null, /*   */ 'x x x x'],
    ['+ . x x', 'Screening', '+ . x x'],
  ];
  it.each(CASES)('%s stands at %s; there or above: %s', (tiers, standsAt, atOrAbove) => {
    expect(LADDER_MODES.independent.stands(reading(tiers), new Set())).toBe(standsAt);
    expect(standsThere('independent', tiers, [])).toBe(atOrAbove);
  });
});

describe('sequential: the first tier whose gate stops it', () => {
  // The last tier has no gate, so it reads `+`.
  const CASES: [tiers: string, passed: string[], standsAt: string, atOrAbove: string][] = [
    ['. . . +', [], 'Screening', /*                                  */ '+ . . .'],
    ['+ . . +', [], 'Interview', /*                                  */ '+ + . .'],
    ['+ + + +', [], 'Hired', /*                                      */ '+ + + +'],
    ['. + + +', [], 'Screening', /*                                  */ '+ . . .'], // later gates don't matter yet
    ['. . + +', ['Screening', 'Interview'], 'Hired', /*              */ '+ + + +'], // passed, and only aged out
    ['. x + +', ['Screening', 'Interview'], 'Interview', /*          */ '+ + x x'], // a refuted gate closes, passed or not
    ['x x . +', ['Screening', 'Interview', 'Offer'], 'Screening', /* */ '+ x x x'],
    ['. x . +', [], 'Screening', /*                                  */ '+ . x x'], // it can't be at Offer: Interview is refuted
  ];
  it.each(CASES)('%s having passed %p stands at %s; there or above: %s', (tiers, passed, standsAt, atOrAbove) => {
    expect(LADDER_MODES.sequential.stands(reading(tiers), new Set(passed))).toBe(standsAt);
    expect(standsThere('sequential', tiers, passed)).toBe(atOrAbove);
  });
});

describe('the tiers that say why it moved', () => {
  const CASES: ['independent' | 'sequential', from: string | null, to: string | null, tiers: string, passed: string[], decided: string[]][] = [
    ['independent', null, 'Offer', '. . + .', [], ['Offer']],
    ['independent', 'Screening', 'Offer', '+ + + .', [], ['Offer']],
    ['independent', 'Offer', 'Screening', '+ . x .', [], ['Interview', 'Offer']], // why not Offer, and why not Interview
    ['independent', 'Offer', null, 'x . x .', [], ['Screening', 'Interview', 'Offer']],
    ['independent', 'Screening', null, 'x . . .', [], ['Screening']],
    ['sequential', null, 'Screening', '. . . +', [], []], // nothing decided it: the first tier asks nothing
    ['sequential', null, 'Offer', '+ + . +', [], ['Screening', 'Interview']],
    ['sequential', 'Screening', 'Hired', '+ + . +', ['Offer'], ['Screening', 'Interview']], // Offer was passed before
    ['sequential', 'Hired', 'Interview', '+ x x +', ['Screening', 'Interview', 'Offer'], ['Interview']],
  ];
  it.each(CASES)('%s, from %s to %s, reading %s, having passed %p: %p', (mode, from, to, tiers, passed, decided) => {
    expect(LADDER_MODES[mode].decidedBy(from, to, reading(tiers), new Set(passed))).toEqual(decided);
  });
});

it('the one tier that may have no conditions', () => {
  expect(LADDER_MODES.independent.bareTier).toEqual({ at: 'first', mayHaveConditions: true });
  expect(LADDER_MODES.sequential.bareTier).toEqual({ at: 'last', mayHaveConditions: false });
});
