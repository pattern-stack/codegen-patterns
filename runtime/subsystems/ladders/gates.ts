/**
 * What a subject's own moves say (ADR-050 §4): which gates it has passed, and the word for its next move.
 *
 * Nothing about passing is stored. It is read from the numbered events, each under the tier order of its own version.
 */
import type { Move } from './names';

/** A version that went live, or the one that is waiting to: its tiers, lowest first. */
export interface TierOrder {
  readonly versionId: string;
  readonly tierIds: readonly string[];
}

/** One move of a subject on a ladder. `number` counts its moves there, from 1. */
export interface MembershipEvent {
  readonly number: number;
  readonly versionId: string;
  readonly move: Move;
  readonly fromTierId: string | null;
  readonly toTierId: string | null;
}

/**
 * The gates a subject has passed, of the tiers of the last of `versions`.
 *
 * `events` are the subject's own on this ladder, in number order: all of them, or those since it last entered.
 * `versions` are every version that went live, oldest first, and last the one it is being placed under.
 */
export function passedGates(events: readonly MembershipEvent[], versions: readonly TierOrder[]): ReadonlySet<string> {
  const passed = new Set<string>();
  let standsAt: string | null = null;
  let under = -1;
  const pass = (tierIds: readonly string[]) => {
    for (const tierId of tierIds) passed.add(tierId);
  };
  // It stands still while versions go live: whatever each of them has below it, it has passed.
  const standUntil = (version: number) => {
    while (under < version) pass(tiersBelow(standsAt, versions.slice(0, ++under + 1)));
  };
  for (const event of events) {
    const version = versions.findIndex(({ versionId }) => versionId === event.versionId);
    if (version < 0) throw new Error(`event ${event.number} happened under version ${event.versionId}, which is not among the ladder's versions`);
    standUntil(version);
    standsAt = event.toTierId;
    if (standsAt === null) passed.clear();
    else {
      pass(tiersBelow(standsAt, versions.slice(0, version + 1)));
      passed.delete(standsAt);
    }
  }
  standUntil(versions.length - 1);
  return new Set(currentTiers(versions).filter((tierId) => passed.has(tierId)));
}

/** The word for going from one tier to another, under the last of `versions`; `null` when it stays where it is. */
export function moveBetween(fromTierId: string | null, toTierId: string | null, versions: readonly TierOrder[]): Move | null {
  if (fromTierId === toTierId) return null;
  if (fromTierId === null) return 'enter';
  if (toTierId === null) return 'exit';
  const rank = currentTiers(versions).indexOf(toTierId);
  if (rank < 0) throw new Error(`tier ${toTierId} is not in the version a subject is being moved under`);
  return rank >= tiersBelow(fromTierId, versions).length ? 'advance' : 'regress';
}

/**
 * The tiers of the last version that are below where a subject stands. When that version dropped its tier, it stood
 * just above the highest remaining tier that was below it until then: that one, and all below it.
 */
function tiersBelow(tierId: string | null, versions: readonly TierOrder[]): readonly string[] {
  if (tierId === null) return [];
  const tiers = currentTiers(versions);
  const rank = tiers.indexOf(tierId);
  if (rank >= 0) return tiers.slice(0, rank);
  const before = versions.at(-2)?.tierIds ?? [];
  if (!before.includes(tierId)) throw new Error(`tier ${tierId} is in neither the version asked about nor the one before it`);
  const nearest = before.slice(0, before.indexOf(tierId)).filter((below) => tiers.includes(below)).at(-1);
  return nearest === undefined ? [] : tiers.slice(0, tiers.indexOf(nearest) + 1);
}

const currentTiers = (versions: readonly TierOrder[]): readonly string[] => versions.at(-1)?.tierIds ?? [];
