/** The kind `tier` (ADR-050 §3): what an author writes and is given back, and what only it can check. How it reads is in placing.test.ts. */
import { describe, expect, it } from 'bun:test';

import { TIER_QUESTION_NAMES, tierKind, type FreezeContext, type TierCondition, type VersionTier } from '../../../../../runtime/subsystems/ladders/core';

const [CLEARED, HIRED] = ['00000000-0000-4000-8000-000000000001', '00000000-0000-4000-8000-000000000002'];
const kind = tierKind(undefined as never);
const subject = { subjectType: 'application', fieldTypes: new Map() };

describe('what an author writes', () => {
  it.each([...TIER_QUESTION_NAMES])('is what they are given back: %s', (asks) => {
    const written = kind.input.parse({ tier: CLEARED, asks });
    const row = kind.toRow(written, subject);
    expect(row).toEqual({ tierId: CLEARED, asks });
    expect(kind.toInput({ id: 'c', kind: 'tier', ...row })).toEqual(written);
  });
  it('is whole, or refused', () => {
    for (const written of [{ tier: CLEARED }, { asks: 'conditions_hold' }, { tier: 'Cleared', asks: 'conditions_hold' }, { tier: CLEARED, asks: 'is_there' }, { tier: CLEARED, asks: 'conditions_hold', note: 'x' }]) {
      expect(kind.input.safeParse(written).success).toBe(false);
    }
  });
});

it('asking whether the conditions of a tier hold needs a tier that has some, in every version in force', async () => {
  const tiers = (hired: VersionTier['conditions']) => [{ id: HIRED, versionTierId: 'vt', name: 'Hired', conditions: hired }];
  const version = { ladderId: 'hiring', subjectType: 'application', tiers: tiers(null), versionId: 'v2' };
  const context = (...inForce: FreezeContext['inForce']): FreezeContext => ({ ...subject, tx: undefined as never, inForce });
  const rows: TierCondition[] = [
    { id: 'holds', kind: 'tier', tierId: HIRED, asks: 'conditions_hold' },
    { id: 'stands', kind: 'tier', tierId: HIRED, asks: 'stands_there_or_above' },
  ];
  expect(await kind.check?.(rows, context(version))).toEqual([
    { conditionId: 'holds', message: "'Hired' has no conditions to ask about: ask stands_there_or_above" },
  ]);
  const withSome = { ...version, versionId: 'v1', tiers: tiers({ id: 'x', kind: 'fact' }) };
  expect(await kind.check?.(rows, context(withSome))).toEqual([]);
  expect(await kind.check?.(rows, context(withSome, version))).toHaveLength(1); // the one that is waiting has none
});
