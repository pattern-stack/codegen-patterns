/**
 * What a version is judged on when it is frozen (ADR-050 §5): everything that is wrong, at once, each with its place.
 *
 * It asks a kind only what the kind can know. That a condition reads another ladder's tier it learns from `readsTier`,
 * so an app's own kind that reads one is held to the same rules as `tier`.
 */
import { rowFor } from '../../keyed-row';
import { GROUP_KINDS, isGroup, leavesOf, type LeafCondition } from './conditions';
import type { ConditionKinds, FreezeContext, VersionInForce } from './condition-kinds';
import { placesOf, type LadderProblem } from './definition';
import { LADDER_MODES } from './modes';
import type { LadderModeName } from './names';
import { evaluationOrder, LadderLoopError } from './order';

export interface CheckInput extends FreezeContext {
  readonly version: VersionInForce & { readonly mode: LadderModeName };
  readonly kinds: ConditionKinds;
  /** The ladder each tier that is read belongs to, in force or not. */
  readonly ladderOfTier: ReadonlyMap<string, string>;
  /** This ladder's own live version, still in force while the new one waits. */
  readonly live: VersionInForce | null;
}

export async function problemsOf(input: CheckInput): Promise<readonly LadderProblem[]> {
  const { version } = input;
  if (version.tiers.length === 0) return [{ path: '', tierId: null, message: 'there are no tiers: add one', ladderIds: [] }];
  return [...ownProblems(input), ...(await kindProblems(input)), ...readProblems(input), ...(await readerProblems(input)), ...loopProblems(input)];
}

/** What a tier lacks, or has for nothing; and groups that can't be right. */
function ownProblems({ version }: CheckInput): LadderProblem[] {
  const { bareTier } = rowFor('ladder mode', LADDER_MODES, version.mode);
  const bareAt = bareTier.at === 'first' ? 0 : version.tiers.length - 1;
  return version.tiers.flatMap((tier, i): LadderProblem[] => {
    const wrong = (path: string, message: string): LadderProblem => ({ path: `tiers[${i}].${path}`, tierId: tier.id, message, ladderIds: [] });
    if (tier.conditions === null) {
      return i === bareAt ? [] : [wrong('conditions', `'${tier.name}' has no conditions: only the ${bareTier.at} tier can do without`)];
    }
    if (i === bareAt && !bareTier.mayHaveConditions) {
      return [wrong('conditions', `nothing reads the conditions of the ${bareTier.at} tier: put them on the tier before it, or add a tier after it`)];
    }
    return placesOf(tier.conditions).flatMap(({ condition, path }) => {
      if (!isGroup(condition)) return [];
      const children = condition.of.length;
      if (children === 0) return [wrong(path, 'the group is empty: add a condition, or remove it')];
      const needs = GROUP_KINDS[condition.kind].needs(children, condition.count);
      return needs > children ? [wrong(path, `it asks for ${needs} of ${children} conditions: ask for at most ${children}`)] : [];
    });
  });
}

/** What the kinds say of their own conditions. */
async function kindProblems({ version, kinds, ...context }: CheckInput): Promise<LadderProblem[]> {
  const places = new Map(
    version.tiers.flatMap((tier, i) =>
      tier.conditions ? placesOf(tier.conditions).map(({ condition, path }) => [condition.id, { path: `tiers[${i}].${path}`, tierId: tier.id }] as const) : [],
    ),
  );
  const problems = await askKinds(leavesIn(version), kinds, context);
  return problems.map(({ conditionId, message }) => {
    const place = places.get(conditionId);
    return { path: place?.path ?? '', tierId: place?.tierId ?? null, message, ladderIds: [] };
  });
}

/** The tiers this version reads: each in force, on another ladder for the same kind of subject. */
function readProblems({ version, inForce, kinds, ladderOfTier }: CheckInput): LadderProblem[] {
  return version.tiers.flatMap((tier, i) =>
    (tier.conditions ? placesOf(tier.conditions) : []).flatMap(({ condition, path }): LadderProblem[] => {
      const read = isGroup(condition) ? undefined : readsTier(condition, kinds);
      if (read === undefined) return [];
      const ladderId = ladderOfTier.get(read);
      const wrong = (message: string): LadderProblem[] => [{ path: `tiers[${i}].${path}`, tierId: tier.id, message, ladderIds: ladderId ? [ladderId] : [] }];
      if (ladderId === undefined) return wrong('there is no such tier');
      if (ladderId === version.ladderId) return wrong('that is a tier of this ladder: a ladder can only ask about another one');
      const versions = inForce.filter((other) => other.ladderId === ladderId);
      const subjectType = versions[0]?.subjectType;
      if (subjectType !== undefined && subjectType !== version.subjectType) {
        return wrong(`that ladder places each '${subjectType}', and this one each '${version.subjectType}': point it at a ladder for the same`);
      }
      const everywhere = versions.length > 0 && versions.every((other) => other.tiers.some(({ id }) => id === read));
      return everywhere ? [] : wrong('that tier is not in force on its ladder: publish it there first');
    }),
  );
}

/** The other ladders that read this one: what they ask about is still here, and still something they can ask. */
async function readerProblems({ version, inForce, kinds, ladderOfTier, ...context }: CheckInput): Promise<LadderProblem[]> {
  const has = new Set(version.tiers.map(({ id }) => id));
  const problems: LadderProblem[] = [];
  for (const reader of inForce) {
    const asking = leavesIn(reader).filter((leaf) => ladderOfTier.get(readsTier(leaf, kinds) ?? '') === version.ladderId);
    const wrong = (leaf: LeafCondition, message: string) => {
      const tierId = readsTier(leaf, kinds) as string;
      const at = version.tiers.findIndex(({ id }) => id === tierId);
      problems.push({ path: at < 0 ? '' : `tiers[${at}]`, tierId, message: `${inWords(reader)} asks about this tier: ${message}`, ladderIds: [reader.ladderId] });
    };
    const still = asking.filter((leaf) => has.has(readsTier(leaf, kinds) as string));
    for (const leaf of asking) if (!still.includes(leaf)) wrong(leaf, 'this version drops it, so change that ladder first');
    const byId = new Map(still.map((leaf) => [leaf.id, leaf]));
    for (const { conditionId, message } of await askKinds(still, kinds, { ...context, inForce: [version] })) {
      const leaf = byId.get(conditionId);
      if (leaf) wrong(leaf, message);
    }
  }
  return problems;
}

/** The ladders that would read each other in a circle, over every version in force. */
function loopProblems({ version, live, inForce, kinds, ladderOfTier }: CheckInput): LadderProblem[] {
  const reads = new Map<string, string[]>();
  for (const each of [version, ...(live ? [live] : []), ...inForce]) {
    const read = leavesIn(each).flatMap((leaf) => ladderOfTier.get(readsTier(leaf, kinds) ?? '') ?? []);
    reads.set(each.ladderId, [...(reads.get(each.ladderId) ?? []), ...read]);
  }
  // A ladder that reads itself is told so where it does it.
  reads.set(version.ladderId, (reads.get(version.ladderId) ?? []).filter((ladderId) => ladderId !== version.ladderId));
  try {
    evaluationOrder(reads);
    return [];
  } catch (error) {
    if (!(error instanceof LadderLoopError)) throw error;
    const named = error.loop.map((ladderId) => [version, ...inForce].find((each) => each.ladderId === ladderId) as VersionInForce);
    const circle = [...named, named[0] as VersionInForce].map(inWords).join(' → ');
    return [{ path: '', tierId: null, message: `these ladders would read each other in a circle: ${circle}`, ladderIds: error.loop }];
  }
}

async function askKinds(leaves: readonly LeafCondition[], kinds: ConditionKinds, context: FreezeContext) {
  const asked = [...new Set(leaves.map(({ kind }) => kind))].map((kind) =>
    rowFor('condition kind', kinds, kind).check?.(leaves.filter((leaf) => leaf.kind === kind), context),
  );
  return (await Promise.all(asked)).flatMap((problems) => problems ?? []);
}

export const leavesIn = ({ tiers }: Pick<VersionInForce, 'tiers'>): readonly LeafCondition[] =>
  tiers.flatMap((tier) => (tier.conditions ? leavesOf(tier.conditions) : []));

/** The tier of another ladder a condition reads, whatever its kind. */
export const readsTier = (leaf: LeafCondition, kinds: ConditionKinds): string | undefined => rowFor('condition kind', kinds, leaf.kind).readsTier?.(leaf);

/** A ladder has no name of its own: it is called by its subject, and its first and last tier. */
function inWords({ subjectType, tiers }: VersionInForce): string {
  const [first, last] = [tiers.at(0)?.name, tiers.at(-1)?.name];
  return `the ${subjectType} ladder (${first === last ? first : `${first} … ${last}`})`;
}
