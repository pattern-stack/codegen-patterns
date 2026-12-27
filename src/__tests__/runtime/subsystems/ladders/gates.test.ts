/**
 * Passed gates and the word for a move (ADR-050 §4), when the version changes under a subject.
 */
import { describe, expect, it } from 'bun:test';

import { moveBetween, passedGates, type MembershipEvent } from '../../../../../runtime/subsystems/ladders/core';

const order = (versionId: string, tiers: string) => ({ versionId, tierIds: tiers.split(' ') });
/** The moves of one subject, as `['v1', null, 'A']`: under which version, from where, to where. */
const events = (...moves: [string, string | null, string | null][]): MembershipEvent[] =>
  moves.map(([versionId, fromTierId, toTierId], i) => ({ number: i + 1, versionId, move: 'advance', fromTierId, toTierId }));

describe('a new version, for a subject that entered at C under `A B C D` (so it passed A and B)', () => {
  const CASES: [what: string, tiers: string, passed: string[], movesTo: string, word: string][] = [
    ['a tier inserted below it is passed', 'A X B C D', ['A', 'X', 'B'], 'D', 'advance'],
    ['a tier inserted above it is not', 'A B C X D', ['A', 'B'], 'X', 'advance'],
    ['its tier removed: it stood just above B', 'A B D', ['A', 'B'], 'D', 'advance'],
    ['its tier removed: B itself is a step back', 'A B D', ['A', 'B'], 'B', 'regress'],
    ['its tier removed with B: it stood just above A', 'A D', ['A'], 'D', 'advance'],
    ['its tier replaced: the new one is not passed', 'A B X D', ['A', 'B'], 'X', 'advance'],
    ['its tier removed and a tier put in below B', 'X A B D', ['X', 'A', 'B'], 'D', 'advance'],
    ['everything below it removed as well', 'X D', [], 'X', 'advance'],
    ['the top removed: it stands on the one below, and that is a step back', 'A B', ['A', 'B'], 'B', 'regress'],
    ['reordered: D is now below it, and A above it stays passed', 'D B C A', ['D', 'B', 'A'], 'A', 'advance'],
    ['reordered: a move is named by the new order', 'D B C A', ['D', 'B', 'A'], 'D', 'regress'],
  ];
  it.each(CASES)('%s (%s)', (_what, tiers, passed, movesTo, word) => {
    const versions = [order('v1', 'A B C D'), order('v2', tiers)];
    expect([...passedGates(events(['v1', null, 'C']), versions)]).toEqual(passed);
    expect(moveBetween('C', movesTo, versions)).toBe(word as never);
  });

  it('two versions on, "below it until then" is by the version before, not by the one it entered under', () => {
    // v2 put X under it. v3 dropped its tier and B: X is the highest that was below it.
    const versions = [order('v1', 'A B C D'), order('v2', 'A X B C D'), order('v3', 'A X D')];
    expect([...passedGates(events(['v1', null, 'C']), versions)]).toEqual(['A', 'X']);
  });

  it('a passed gate is not forgotten when versions change under a subject that stands still', () => {
    // v2 put N under it while it stood at I, so N is passed. No move says so, and v3 has N above it.
    const versions = [order('v1', 'S I H'), order('v2', 'S N I H'), order('v3', 'S I N H')];
    expect([...passedGates(events(['v1', null, 'I']), versions)]).toEqual(['S', 'N']);
    // The same for one that is sent back only later, under v3.
    expect([...passedGates(events(['v1', null, 'I'], ['v3', 'I', 'S']), versions)]).toEqual(['N']);
  });

  it('an event is read under its own version, whatever the tiers are now', () => {
    // It went from A over B to C under v1, then back to A. Under v2 B is above C.
    const versions = [order('v1', 'A B C D'), order('v2', 'A C B D')];
    expect([...passedGates(events(['v1', null, 'C'], ['v1', 'C', 'A']), versions)]).toEqual(['B']);
  });

  it('sent back under a version that put a tier below it: that one was behind it too', () => {
    const versions = [order('v1', 'A B C D'), order('v2', 'A X B C D')];
    expect([...passedGates(events(['v1', null, 'C'], ['v2', 'C', 'A']), versions)]).toEqual(['X', 'B']);
  });

  it('a move off a tier its version had dropped', () => {
    const versions = [order('v1', 'A B C D'), order('v2', 'A B D E')];
    expect([...passedGates(events(['v1', null, 'C'], ['v2', 'C', 'A']), versions)]).toEqual(['B']);
    expect([...passedGates(events(['v1', null, 'C'], ['v2', 'C', 'D']), versions)]).toEqual(['A', 'B']);
  });
});

it('the word for a move', () => {
  const versions = [order('v1', 'A B C')];
  expect(moveBetween(null, 'A', versions)).toBe('enter');
  expect(moveBetween('A', 'C', versions)).toBe('advance');
  expect(moveBetween('C', 'B', versions)).toBe('regress');
  expect(moveBetween('B', null, versions)).toBe('exit');
  expect(moveBetween('B', 'B', versions)).toBeNull();
  expect(moveBetween(null, null, versions)).toBeNull();
});

it('a history that does not fit the versions is an error, never a guess', () => {
  const versions = [order('v1', 'A B')];
  expect(() => passedGates(events(['v0', null, 'A']), versions)).toThrow('event 1 happened under version v0, which is not among');
  expect(() => passedGates(events(['v1', null, 'Z']), versions)).toThrow('tier Z is in neither the version asked about nor the one before it');
  expect(() => moveBetween('A', 'Z', versions)).toThrow('tier Z is not in the version');
});
