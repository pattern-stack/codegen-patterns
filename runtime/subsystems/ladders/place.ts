/**
 * Placing subjects (ADR-050 §4, §6): where each stands on every ladder that is its own, and the move that takes it
 * there, with its causes. It reads no table: the caller gives it the ladders, who is on them and the past moves, and
 * writes what comes back.
 */
import { rowFor } from '../../keyed-row';
import {
  decisiveConditions,
  leavesOf,
  readingOf,
  type LeafCondition,
  type VersionTier,
} from './conditions';
import type {
  ConditionContext,
  ConditionKind,
  ConditionReading,
  ConditionReadings,
  SourceRow,
  WorkedOutLadders,
} from './condition-kinds';
import { moveBetween, passedGates, type MembershipEvent, type TierOrder } from './gates';
import { LADDER_MODES, type LadderMode, type TierReading } from './modes';
import type { LadderModeName, Reading } from './names';
import { evaluationOrder } from './order';

/** A ladder, under the version its subjects are placed under: the live one, or the one that is waiting. */
export interface Ladder {
  readonly id: string;
  readonly mode: LadderModeName;
  readonly versionId: string;
  /** Lowest first. */
  readonly tiers: readonly VersionTier[];
  /** Every version that went live before that one, oldest first. */
  readonly past: readonly TierOrder[];
}

/** A ladder a subject is on. `byOwner`: because it belongs to the ladder's owner, not because the ladder takes everyone. */
export interface OnLadder {
  readonly ladderId: string;
  readonly byOwner: boolean;
}

/** Why a subject moved: a condition that decided it, the version it moved under, or that it belongs to another owner. */
export type Cause =
  | { readonly because: 'condition'; readonly conditionId: string; readonly reading: Reading; readonly source?: SourceRow }
  | { readonly because: 'version' }
  | { readonly because: 'owner' };

export interface MembershipMove extends MembershipEvent {
  readonly causes: readonly Cause[];
}

/** Where a subject stands on a ladder (`tierId: null`, on no tier), and the move that took it there, if it moved. */
export interface Placement {
  readonly ladderId: string;
  readonly subjectId: string;
  readonly tierId: string | null;
  readonly move: MembershipMove | null;
}

export interface PlaceSubjectsInput {
  readonly subjectIds: readonly string[];
  /** The ladders these subjects are on, the ones they still stand on, and every ladder those read. */
  readonly ladders: readonly Ladder[];
  /** The registry's answer: the ladders each subject is on. */
  readonly on: ReadonlyMap<string, readonly OnLadder[]>;
  /** By ladder, then subject, in number order: its moves since it last entered, or only the latest for a mode that doesn't remember. */
  readonly events: ReadonlyMap<string, ReadonlyMap<string, readonly MembershipEvent[]>>;
  readonly kinds: Readonly<Record<string, Pick<ConditionKind, 'read' | 'readsTier'>>>;
  readonly context: Omit<ConditionContext, 'ladders'>;
}

/** Where every subject stands on every ladder it is on, or was. */
export async function placeSubjects(input: PlaceSubjectsInput): Promise<readonly Placement[]> {
  const ladders = new Map(input.ladders.map((ladder) => [ladder.id, ladder]));
  const ladderOfTier = new Map(input.ladders.flatMap((ladder) => ladder.tiers.map((tier) => [tier.id, ladder] as const)));
  const readings = new Map<string, ConditionReadings>();
  // One view per ladder and subject, however many conditions ask about it.
  const views = new Map(input.ladders.map((ladder) => [ladder.id, new Map<string, View>()]));
  const viewOf = (ladder: Ladder, subjectId: string): View => {
    const ofLadder = views.get(ladder.id) as Map<string, View>;
    const seen = ofLadder.get(subjectId) ?? view(ladder, subjectId, input, readings.get(ladder.id));
    ofLadder.set(subjectId, seen);
    return seen;
  };

  /** The ladder a condition asks about. Seen before its own conditions are read, it would look as if nobody met them. */
  const askedAbout = (tierId: string): Ladder | undefined => {
    const ladder = ladderOfTier.get(tierId);
    if (ladder && !readings.has(ladder.id)) {
      throw new Error(`a condition asked about tier ${tierId}, whose ladder is not worked out yet: its kind must name the tier in readsTier`);
    }
    return ladder;
  };
  const workedOut: WorkedOutLadders = {
    conditionsHold: (tierId, subjectId) => {
      const ladder = askedAbout(tierId);
      return ladder ? readingOfTier(viewOf(ladder, subjectId).tiers, tierId) : 'unmet';
    },
    standsAtOrAbove: (tierId, subjectId) => {
      const ladder = askedAbout(tierId);
      if (!ladder) return 'unmet';
      const { mode, on, tiers, passed } = viewOf(ladder, subjectId);
      return on ? mode.standsAtOrAbove(tierId, tiers, passed) : 'unmet';
    },
    versionTierOf: (tierId) => ladderOfTier.get(tierId)?.tiers.find((tier) => tier.id === tierId)?.versionTierId,
  };

  const laddersReadBy = (ladder: Ladder) =>
    conditionsOf(ladder).flatMap((leaf) => {
      const tierId = rowFor('condition kind', input.kinds, leaf.kind).readsTier?.(leaf);
      const read = tierId === undefined ? undefined : ladderOfTier.get(tierId);
      return read ? [read.id] : [];
    });
  const placements: Placement[] = [];
  for (const round of evaluationOrder(new Map(input.ladders.map((ladder) => [ladder.id, laddersReadBy(ladder)])))) {
    const inRound = round.map((ladderId) => ladders.get(ladderId) as Ladder);
    const read = await readConditions(inRound.flatMap(conditionsOf), input, workedOut);
    for (const ladder of inRound) readings.set(ladder.id, read);
    for (const ladder of inRound) {
      for (const subjectId of input.subjectIds) {
        const placement = place(ladder, subjectId, viewOf(ladder, subjectId), leftAnOwner(subjectId, input), read);
        if (placement) placements.push(placement);
      }
    }
  }
  return placements;
}

/** One subject and one ladder: what every tier reads, what it has passed, and whether it is on it at all. */
interface View {
  readonly mode: LadderMode;
  readonly on: OnLadder | undefined;
  readonly tiers: readonly TierReading[];
  readonly passed: ReadonlySet<string>;
  readonly last: MembershipEvent | undefined;
  readonly versions: readonly TierOrder[];
}

function view(ladder: Ladder, subjectId: string, input: PlaceSubjectsInput, readings: ConditionReadings | undefined): View {
  const mode = rowFor('ladder mode', LADDER_MODES, ladder.mode);
  const events = input.events.get(ladder.id)?.get(subjectId) ?? [];
  const versions = [...ladder.past, { versionId: ladder.versionId, tierIds: ladder.tiers.map((tier) => tier.id) }];
  const leaf = (conditionId: string) => readings?.get(conditionId)?.get(subjectId)?.reading ?? 'unmet';
  return {
    mode,
    on: input.on.get(subjectId)?.find((on) => on.ladderId === ladder.id),
    tiers: ladder.tiers.map((tier) => ({ tierId: tier.id, reading: tier.conditions ? readingOf(tier.conditions, leaf) : 'met' })),
    passed: mode.remembers ? passedGates(events, versions) : new Set(),
    last: events.at(-1),
    versions,
  };
}

/** `null` for a ladder the subject neither is on nor stands on: it was only read. */
function place(ladder: Ladder, subjectId: string, seen: View, leftAnOwner: boolean, readings: ConditionReadings): Placement | null {
  const { mode, on, tiers, passed, last, versions } = seen;
  const from = last?.toTierId ?? null;
  if (!on && from === null) return null;
  const to = on ? mode.stands(tiers, passed) : null;
  const move = moveBetween(from, to, versions);
  if (move === null) return { ladderId: ladder.id, subjectId, tierId: to, move: null };
  const causes: Cause[] = [];
  if (!on || (move === 'enter' && on.byOwner && (mode.everyoneStands || leftAnOwner))) causes.push({ because: 'owner' });
  if (on && from !== null && !ladder.tiers.some((tier) => tier.id === from)) causes.push({ because: 'version' });
  else if (on) causes.push(...conditionCauses(ladder, subjectId, mode.decidedBy(from, to, tiers, passed), readings));
  return {
    ladderId: ladder.id,
    subjectId,
    tierId: to,
    move: { number: (last?.number ?? 0) + 1, versionId: ladder.versionId, move, fromTierId: from, toTierId: to, causes },
  };
}

function conditionCauses(ladder: Ladder, subjectId: string, tierIds: readonly string[], readings: ConditionReadings): readonly Cause[] {
  const answer = (conditionId: string): ConditionReading => readings.get(conditionId)?.get(subjectId) ?? { reading: 'unmet' };
  return ladder.tiers
    .filter((tier) => tierIds.includes(tier.id))
    .flatMap((tier) => (tier.conditions ? decisiveConditions(tier.conditions, (id) => answer(id).reading) : []))
    .map((leaf) => ({ because: 'condition', conditionId: leaf.id, ...answer(leaf.id) }));
}

/** Whether the subject stands on a ladder it is no longer on: it belongs to another owner now. */
function leftAnOwner(subjectId: string, input: PlaceSubjectsInput): boolean {
  const on = input.on.get(subjectId) ?? [];
  return input.ladders.some(
    ({ id }) => (input.events.get(id)?.get(subjectId)?.at(-1)?.toTierId ?? null) !== null && !on.some(({ ladderId }) => ladderId === id),
  );
}

/** Each kind reads all of its conditions at once, for every subject. */
async function readConditions(
  leaves: readonly LeafCondition[],
  { kinds, subjectIds, context }: PlaceSubjectsInput,
  ladders: WorkedOutLadders,
): Promise<ConditionReadings> {
  const byKind = new Map<string, LeafCondition[]>();
  for (const leaf of leaves) byKind.set(leaf.kind, [...(byKind.get(leaf.kind) ?? []), leaf]);
  const all = new Map<string, ReadonlyMap<string, ConditionReading>>();
  for (const [kind, rows] of byKind) {
    const read = await rowFor('condition kind', kinds, kind).read(rows, subjectIds, { ...context, ladders });
    for (const [conditionId, answers] of read) all.set(conditionId, answers);
  }
  return all;
}

const conditionsOf = (ladder: Ladder): readonly LeafCondition[] => ladder.tiers.flatMap((tier) => (tier.conditions ? leavesOf(tier.conditions) : []));

function readingOfTier(tiers: readonly TierReading[], tierId: string): Reading {
  return tiers.find((tier) => tier.tierId === tierId)?.reading ?? 'unmet';
}
