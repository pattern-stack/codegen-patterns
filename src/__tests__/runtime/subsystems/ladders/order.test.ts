/** The order ladders are worked out in (ADR-050 §3, §6): what is read comes first, and a loop is named. */
import { describe, expect, it } from 'bun:test';

import { evaluationOrder, LadderLoopError } from '../../../../../runtime/subsystems/ladders/core';

const reads = (ladders: Record<string, string[]>) => new Map(Object.entries(ladders));
const loopOf = (ladders: Record<string, string[]>) => {
  try {
    evaluationOrder(reads(ladders));
  } catch (error) {
    if (error instanceof LadderLoopError) return { loop: error.loop, message: error.message };
    throw error;
  }
  return null;
};

describe('evaluationOrder', () => {
  it('a gate that many ladders read is one round, and all of them the next', () => {
    expect(evaluationOrder(reads({ north: ['clearance'], south: ['clearance'], clearance: [] }))).toEqual([['clearance'], ['north', 'south']]);
  });
  it('a ladder waits for the longest way to it', () => {
    expect(evaluationOrder(reads({ a: ['b', 'c'], b: ['c'], c: [], d: [] }))).toEqual([['c', 'd'], ['b'], ['a']]);
  });
  it('a loop names its ladders in reading order, without the ones that only lead to it', () => {
    expect(loopOf({ first: ['a'], a: ['b'], b: ['c'], c: ['a'], fine: [] })).toEqual({
      loop: ['a', 'b', 'c'],
      message: 'these ladders read each other in a circle: a → b → c → a',
    });
  });
  it('a ladder that reads itself is a loop of one', () => {
    expect(loopOf({ a: ['a'] })?.loop).toEqual(['a']);
  });
});
