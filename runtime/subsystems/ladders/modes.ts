/**
 * How a ladder places a subject (ADR-050 §4): one row per mode, and nothing else in the engine reads the mode.
 *
 * In every list the lowest tier comes first.
 */
import { readingOfGroup } from './conditions';
import type { LadderModeName, Reading } from './names';

/** A tier, and what its conditions read for one subject. One with no conditions asks nothing, so it reads `met`. */
export interface TierReading {
  readonly tierId: string;
  readonly reading: Reading;
}

export interface LadderMode {
  /** The one tier that may have no conditions, and whether it may have some all the same. */
  readonly bareTier: { readonly at: 'first' | 'last'; readonly mayHaveConditions: boolean };
  /** Whether past moves count, so that placing a subject needs its events. */
  readonly remembers: boolean;
  /** Whether everyone on the ladder stands somewhere, so that to `enter` is always to come onto the ladder. */
  readonly everyoneStands: boolean;
  /** Where the subject stands; `null` for on no tier. */
  stands(tiers: readonly TierReading[], passed: ReadonlySet<string>): string | null;
  /** Does it stand at that tier or above? */
  standsAtOrAbove(tierId: string, tiers: readonly TierReading[], passed: ReadonlySet<string>): Reading;
  /** The tiers whose conditions say why it moved. */
  decidedBy(from: string | null, to: string | null, tiers: readonly TierReading[], passed: ReadonlySet<string>): readonly string[];
}

const rankOf = (tierId: string, tiers: readonly TierReading[]): number => {
  const rank = tiers.findIndex((tier) => tier.tierId === tierId);
  if (rank < 0) throw new Error(`tier ${tierId} is not in this version, which has ${tiers.map((tier) => tier.tierId).join(', ')}`);
  return rank;
};

const independent: LadderMode = {
  bareTier: { at: 'first', mayHaveConditions: true },
  remembers: false,
  everyoneStands: false,
  stands: (tiers) => tiers.filter((tier) => tier.reading === 'met').at(-1)?.tierId ?? null,
  standsAtOrAbove: (tierId, tiers) =>
    readingOfGroup(
      'any_of',
      tiers.slice(rankOf(tierId, tiers)).map((tier) => tier.reading),
    ),
  // Up or in: the new tier's conditions hold. Down or out: those of every tier above it, up to the old one, don't.
  decidedBy: (from, to, tiers) => {
    const rank = (tierId: string | null) => (tierId === null ? -1 : rankOf(tierId, tiers));
    if (to !== null && rank(to) > rank(from)) return [to];
    return tiers.slice(rank(to) + 1, rank(from) + 1).map((tier) => tier.tierId);
  },
};

const sequential: LadderMode = {
  bareTier: { at: 'last', mayHaveConditions: false },
  remembers: true,
  everyoneStands: true,
  stands: (tiers, passed) => {
    const stopsAt = tiers.slice(0, -1).find((gate) => gate.reading === 'refuted' || (gate.reading === 'unmet' && !passed.has(gate.tierId)));
    return (stopsAt ?? tiers.at(-1))?.tierId ?? null;
  },
  standsAtOrAbove: (tierId, tiers, passed) => {
    const below = tiers.slice(0, rankOf(tierId, tiers));
    const standsAt = sequential.stands(tiers, passed);
    if (standsAt !== null && !below.some((tier) => tier.tierId === standsAt)) return 'met';
    return below.some((gate) => gate.reading === 'refuted') ? 'refuted' : 'unmet';
  },
  // Up or in: the gates it went over that were met and not passed before. Back: the gate it went back to.
  decidedBy: (from, to, tiers, passed) => {
    if (to === null) return [];
    const start = from === null ? 0 : rankOf(from, tiers);
    const end = rankOf(to, tiers);
    if (end < start) return [to];
    return tiers
      .slice(start, end)
      .filter((gate) => gate.reading === 'met' && !passed.has(gate.tierId))
      .map((gate) => gate.tierId);
  },
};

export const LADDER_MODES: Readonly<Record<LadderModeName, LadderMode>> = { independent, sequential };
