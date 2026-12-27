/**
 * A ladder's definition as an author writes it and is given it back (LADDER-1), and as the engine keeps it.
 *
 * Writing says everything that is wrong at once, each with its place. It judges only what has no place to be kept: a
 * condition that is not whole, a tier that is not this ladder's. Whether the version makes sense is the freeze's
 * question (`check.ts`), so a draft can be saved unfinished.
 */
import { randomUUID } from 'node:crypto';
import { isAppError } from '../../errors';
import { rowFor } from '../../keyed-row';
import { isGroup, type Condition } from './conditions';
import type { ConditionKinds, SubjectShape } from './condition-kinds';
import { GROUP_KIND_NAMES, type GroupKindName } from './names';

/** A condition as an author writes it: a group (`of`, and `count` for `at_least`), or a kind with its own keys. */
export type ConditionInput = { readonly kind: string; readonly count?: number; readonly of?: readonly ConditionInput[] } & Readonly<Record<string, unknown>>;

/** Its place in the list is its rank, the first the lowest. One with no `id` is a new tier. */
export interface TierInput {
  readonly id?: string;
  readonly name: string;
  readonly conditions?: ConditionInput | null;
}

export interface DefinitionInput {
  readonly description?: string | null;
  readonly tiers: readonly TierInput[];
}

/** What `save` takes and every read gives back. */
export interface Definition extends DefinitionInput {
  readonly versionId: string;
  readonly tiers: readonly (TierInput & { readonly id: string })[];
}

/** One thing that is wrong, and where. `ladderIds`: the other ladders it names, which have no name of their own. */
export interface LadderProblem {
  /** `tiers[1].conditions.of[0]`; empty for the version as a whole. */
  readonly path: string;
  readonly tierId: string | null;
  readonly message: string;
  readonly ladderIds: readonly string[];
}

/** A tier as a version keeps it. */
export interface TierToKeep {
  readonly id: string;
  readonly isNew: boolean;
  readonly name: string;
  readonly conditions: Condition | null;
}

/** `tier.name`'s length in `ladder_version_tier.yaml`, and the largest whole number Postgres's `integer` holds. */
const LONGEST_NAME = 255;
const LARGEST_COUNT = 2_147_483_647;

/** Reads what an author wrote: the tiers to keep, or every problem with them. What it doesn't know it refuses: a `condition:` dropped in silence would let everyone in. */
export function readDefinition(
  input: unknown,
  { tierIds, kinds, subject }: { readonly tierIds: ReadonlySet<string>; readonly kinds: ConditionKinds; readonly subject: SubjectShape },
): { tiers: readonly TierToKeep[]; description: string | null } | { problems: readonly LadderProblem[] } {
  const problems: LadderProblem[] = [];
  const definition = asObject(input);
  const about = (path: string, message: string) => void problems.push({ path, tierId: null, message, ladderIds: [] });
  if (!definition || !Array.isArray(definition.tiers)) {
    about('', 'a definition is { description, tiers: [{ id, name, conditions }] }');
    return { problems };
  }
  // `versionId` is what a read gives back, so that it can be sent as it came; which draft is saved is the ladder's.
  for (const key of unknownKeys(definition, ['description', 'tiers', 'versionId'])) about(key, "a definition has no such key: it has 'description' and 'tiers'");
  const description = definition.description ?? null;
  if (description !== null && !isText(description)) about('description', 'a description is text');
  const seen = new Set<string>();
  const tiers = definition.tiers.map((written: unknown, i): TierToKeep => {
    const path = `tiers[${i}]`;
    const tier = asObject(written) ?? {};
    const id = typeof tier.id === 'string' ? tier.id.toLowerCase() : null;
    const wrong = (at: string, message: string) => void problems.push({ path: `${path}${at}`, tierId: id !== null && tierIds.has(id) ? id : null, message, ladderIds: [] });
    for (const key of unknownKeys(tier, ['id', 'name', 'conditions'])) wrong(`.${key}`, "a tier has no such key: it has 'id', 'name' and 'conditions'");
    if (tier.id !== undefined && (id === null || !tierIds.has(id))) wrong('.id', 'that is not a tier of this ladder: leave the id out to add one');
    if (id !== null && seen.has(id)) wrong('.id', 'this tier is in the list twice');
    if (id !== null) seen.add(id);
    if (!isText(tier.name) || tier.name.trim() === '') wrong('.name', 'a tier needs a name');
    else if (tier.name.trim().length > LONGEST_NAME) wrong('.name', `a name has at most ${LONGEST_NAME} characters`);
    const conditions =
      tier.conditions === undefined || tier.conditions === null
        ? null
        : readCondition(tier.conditions, `.conditions`, (at, message) => wrong(at, message), kinds, subject, tierIds);
    return { id: id ?? randomUUID(), isNew: id === null, name: String(tier.name ?? '').trim(), conditions };
  });
  if (problems.length > 0) return { problems };
  return { tiers, description: description as string | null };
}

function readCondition(
  written: unknown,
  path: string,
  wrong: (path: string, message: string) => void,
  kinds: ConditionKinds,
  subject: SubjectShape,
  ownTiers: ReadonlySet<string>,
): Condition | null {
  const { kind, ...rest } = asObject(written) ?? {};
  const id = randomUUID();
  if (typeof kind !== 'string' || !(isGroupKind(kind) || Object.hasOwn(kinds, kind))) {
    wrong(path, `a condition's kind is one of ${[...GROUP_KIND_NAMES, ...Object.keys(kinds)].join(', ')}`);
    return null;
  }
  if (isGroupKind(kind)) {
    const counts = kind === 'at_least';
    const keys = counts ? ['count', 'of'] : ['of'];
    for (const key of unknownKeys(rest, keys)) wrong(`${path}.${key}`, `'${kind}' has no such key: it has ${keys.map((each) => `'${each}'`).join(' and ')}`);
    if (!Array.isArray(rest.of)) wrong(path, `'${kind}' groups others: write them as a list under 'of'`);
    if (counts && !(Number.isInteger(rest.count) && Number(rest.count) > 0 && Number(rest.count) <= LARGEST_COUNT)) wrong(path, "'at_least' needs a 'count': how many of its conditions, a whole number above 0");
    const of = (Array.isArray(rest.of) ? rest.of : []).map((child: unknown, i) => readCondition(child, `${path}.of[${i}]`, wrong, kinds, subject, ownTiers));
    return { id, kind, ...(counts ? { count: Number(rest.count) } : {}), of: of.filter((child) => child !== null) };
  }
  const row = rowFor('condition kind', kinds, kind);
  const parsed = row.input.safeParse(rest);
  if (!parsed.success) {
    for (const issue of parsed.error.issues) wrong([path, ...issue.path].join('.'), issue.message);
    return null;
  }
  try {
    const leaf = { id, kind, ...row.toRow(parsed.data, subject) };
    const read = row.readsTier?.(leaf);
    if (read !== undefined && ownTiers.has(read)) wrong(path, 'that is a tier of this ladder: a ladder can only ask about another one');
    return leaf;
  } catch (error) {
    if (!isAppError(error)) throw error;
    wrong(path, error.message);
    return null;
  }
}

/** A condition as its author wrote it. */
export function conditionInput(condition: Condition, kinds: ConditionKinds): ConditionInput {
  if (isGroup(condition)) {
    const { kind, count, of } = condition;
    return { kind, ...(count ? { count } : {}), of: of.map((child) => conditionInput(child, kinds)) };
  }
  return { kind: condition.kind, ...(rowFor('condition kind', kinds, condition.kind).toInput(condition) as object) };
}

/** Every condition of a tree with its place in it: `conditions.of[0]`. */
export function placesOf(condition: Condition, path = 'conditions'): readonly { condition: Condition; path: string }[] {
  const below = isGroup(condition) ? condition.of.flatMap((child, i) => placesOf(child, `${path}.of[${i}]`)) : [];
  return [{ condition, path }, ...below];
}

const unknownKeys = (written: Readonly<Record<string, unknown>>, known: readonly string[]): string[] => Object.keys(written).filter((key) => !known.includes(key));
/** Text Postgres can hold: it has no character 0. */
const isText = (value: unknown): value is string => typeof value === 'string' && !value.includes('\0');
const isGroupKind = (kind: string): kind is GroupKindName => (GROUP_KIND_NAMES as readonly string[]).includes(kind);
const asObject = (value: unknown): Record<string, unknown> | null =>
  typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
