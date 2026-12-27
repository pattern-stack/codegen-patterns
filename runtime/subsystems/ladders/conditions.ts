/**
 * A tier's conditions (ADR-050 §3): a tree of groups and leaves, what it reads, and which leaves settled that.
 */
import { rowFor } from '../../keyed-row';
import { GROUP_KIND_NAMES, type GroupKindName, type Reading } from './names';

/** A condition that asks something. Its kind's own columns are on it too. */
export interface LeafCondition {
  readonly id: string;
  readonly kind: string;
}

export interface ConditionGroup {
  readonly id: string;
  readonly kind: GroupKindName;
  /** `at_least`: how many. */
  readonly count?: number | null;
  readonly of: readonly Condition[];
}

export type Condition = LeafCondition | ConditionGroup;

/** A tier as one version has it. `id` is the tier's own, the same in every version; `versionTierId` is this version's. */
export interface VersionTier {
  readonly id: string;
  readonly versionTierId: string;
  readonly conditions: Condition | null;
}

/** What a leaf reads, by its id. */
export type LeafReadings = (conditionId: string) => Reading;

export function isGroup(condition: Condition): condition is ConditionGroup {
  return (GROUP_KIND_NAMES as readonly string[]).includes(condition.kind);
}

/** The leaves of a tree, left to right. */
export function leavesOf(condition: Condition): readonly LeafCondition[] {
  return isGroup(condition) ? condition.of.flatMap(leavesOf) : [condition];
}

/** Every group asks one thing: do at least `needs` of its children read what it `wants`? */
interface GroupKind {
  readonly wants: 'met' | 'refuted';
  needs(children: number, count: number | null | undefined): number;
}

export const GROUP_KINDS: Readonly<Record<GroupKindName, GroupKind>> = {
  all_of: { wants: 'met', needs: (children) => children },
  any_of: { wants: 'met', needs: () => 1 },
  none_of: { wants: 'refuted', needs: (children) => children },
  at_least: {
    wants: 'met',
    needs: (_children, count) => {
      if (!count) throw new Error('an at_least group has no count: a frozen version says how many');
      return count;
    },
  },
};

const OPPOSITE = { met: 'refuted', refuted: 'met' } as const;

/** What a group of that kind reads, from what its children read. */
export function readingOfGroup(kind: GroupKindName, children: readonly Reading[], count?: number | null): Reading {
  if (children.length === 0) throw new Error(`an empty ${kind} group asks nothing: a frozen version has none`);
  const { wants, needs } = rowFor('condition group', GROUP_KINDS, kind);
  const needed = needs(children.length, count);
  const how = (reading: Reading) => children.filter((child) => child === reading).length;
  if (how(wants) >= needed) return 'met';
  if (children.length - how(OPPOSITE[wants]) < needed) return 'refuted';
  return 'unmet';
}

/** What a condition reads. */
export function readingOf(condition: Condition, leaf: LeafReadings): Reading {
  if (!isGroup(condition)) return leaf(condition.id);
  return readingOfGroup(
    condition.kind,
    condition.of.map((child) => readingOf(child, leaf)),
    condition.count,
  );
}

/**
 * The leaves that settled what a condition reads: those that make it `met` or `refuted`, or, when it is `unmet`, those
 * that keep it from being met. They are enough: whatever the other leaves read, it would still be met, still be
 * refuted, or still not be met.
 */
export function decisiveConditions(condition: Condition, leaf: LeafReadings): readonly LeafCondition[] {
  const reading = readingOf(condition, leaf);
  return reading === 'unmet' ? leavesBehind(condition, 'met', false, leaf) : leavesBehind(condition, reading, true, leaf);
}

/** The leaves that make a condition read `reading`, when `does`; those that keep it from that, when it doesn't. */
function leavesBehind(condition: Condition, reading: 'met' | 'refuted', does: boolean, leaf: LeafReadings): readonly LeafCondition[] {
  if (!isGroup(condition)) return [condition];
  const { wants } = GROUP_KINDS[condition.kind];
  const asked = reading === 'met' ? wants : OPPOSITE[wants];
  return condition.of
    .filter((child) => (readingOf(child, leaf) === asked) === does)
    .flatMap((child) => leavesBehind(child, asked, does, leaf));
}
