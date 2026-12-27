/**
 * Kinds of leaf condition (ADR-050 §3): the port each kind fills, and `tier`, which asks about another ladder.
 */
import type { PgTable } from 'drizzle-orm/pg-core';
import { z } from 'zod';
import type { DrizzleTx } from '../../types/drizzle';
import { rowFor } from '../../keyed-row';
import type { LeafCondition, VersionTier } from './conditions';
import { TIER_QUESTION_NAMES, type Reading, type SubjectFieldType, type TierQuestionName } from './names';

/** A row a condition read, kept on the cause of a move. */
export interface SourceRow {
  readonly type: string;
  readonly id: string;
}

export interface ConditionReading {
  readonly reading: Reading;
  readonly source?: SourceRow;
}

/** By condition, then by subject. One that is absent reads `unmet`. */
export type ConditionReadings = ReadonlyMap<string, ReadonlyMap<string, ConditionReading>>;

/** The ladders worked out in earlier rounds of this evaluation. A tier no ladder has in force reads `unmet`. */
export interface WorkedOutLadders {
  /** Do that tier's conditions hold for the subject, whether or not it is on the ladder? */
  conditionsHold(tierId: string, subjectId: string): Reading;
  /** Does the subject stand at that tier or above? `unmet` when it is not on the ladder. */
  standsAtOrAbove(tierId: string, subjectId: string): Reading;
  /** The tier as the version in force has it: its row, so a cause leads to what was asked then. */
  versionTierOf(tierId: string): string | undefined;
}

export interface ConditionContext {
  /** The moment asked about. A kind never reads the clock. */
  readonly at: Date;
  readonly subjectType: string;
  /** The evaluation's own transaction: its subjects are locked, so nothing read here can be overtaken. */
  readonly tx: DrizzleTx;
  /** The subjects' own fields, by subject id. */
  fields(names: readonly string[]): Promise<ReadonlyMap<string, Readonly<Record<string, unknown>>>>;
  readonly ladders: WorkedOutLadders;
}

/** What a kind may know of the subjects when a condition is written: what they are, and the type of each field. */
export interface SubjectShape {
  readonly subjectType: string;
  readonly fieldTypes: ReadonlyMap<string, SubjectFieldType>;
}

/** A version of a ladder that is live, or waiting to be. */
export interface VersionInForce {
  readonly ladderId: string;
  readonly subjectType: string;
  readonly versionId: string;
  /** Lowest first, each with the name this version gives it. */
  readonly tiers: readonly (VersionTier & { readonly name: string })[];
}

/** What a version is checked against when it is frozen. */
export interface FreezeContext extends SubjectShape {
  readonly tx: DrizzleTx;
  /** The tenant's other ladders. One with a version waiting has two here. */
  readonly inForce: readonly VersionInForce[];
}

/** What is wrong with a condition, saying what to write instead. */
export interface Problem {
  readonly conditionId: string;
  readonly message: string;
}

/**
 * A kind of leaf condition. `TInput` is what an author writes and is given back; `TRow` is what is stored, with the
 * node's `id` and `kind`.
 */
export interface ConditionKind<TRow extends LeafCondition = LeafCondition, TInput = unknown> {
  /** Where its rows are: an entity that inherits `ladder_version_tier_node`. */
  readonly table: PgTable;
  /** A whole condition. One that is not whole is refused, not saved. */
  readonly input: z.ZodType<TInput>;
  /** The kind's own columns. What does not fit the subject is a `BadRequestError` that says what would. */
  toRow(input: TInput, subject: SubjectShape): Omit<TRow, 'id' | 'kind'>;
  toInput(row: TRow): TInput;
  /** Reads many conditions for many subjects in one go, as of `context.at`: never a query per subject. */
  read(rows: readonly TRow[], subjectIds: readonly string[], context: ConditionContext): Promise<ConditionReadings>;
  /**
   * The tier of another ladder that a condition asks about: required of a kind that uses `context.ladders`. The engine
   * then works that ladder out first, and refuses a loop, a tier that is not in force, and dropping a tier that is read.
   */
  readsTier?(row: TRow): string;
  /** What only the kind can know is wrong, when a version is frozen. */
  check?(rows: readonly TRow[], context: FreezeContext): Promise<readonly Problem[]>;
}

/** One row per leaf kind. The app's own file has it, so an app adds a kind without editing one it was given. */
export type ConditionKinds<TKind extends string = string> = Readonly<Record<TKind, ConditionKind>>;

/** A `tier` condition: a question about the same subject and a tier of another ladder. */
export interface TierCondition extends LeafCondition {
  readonly tierId: string;
  readonly asks: TierQuestionName;
}

const tierInput = z.strictObject({ tier: z.guid(), asks: z.enum(TIER_QUESTION_NAMES) });

const TIER_QUESTIONS: Readonly<Record<TierQuestionName, (ladders: WorkedOutLadders, tierId: string, subjectId: string) => Reading>> = {
  conditions_hold: (ladders, tierId, subjectId) => ladders.conditionsHold(tierId, subjectId),
  stands_there_or_above: (ladders, tierId, subjectId) => ladders.standsAtOrAbove(tierId, subjectId),
};

/** `tier`, over the table its conditions are in. */
export const tierKind = (table: PgTable): ConditionKind<TierCondition, z.infer<typeof tierInput>> => ({
  table,
  input: tierInput,
  toRow: ({ tier, asks }) => ({ tierId: tier, asks }),
  toInput: ({ tierId, asks }) => ({ tier: tierId, asks }),
  readsTier: ({ tierId }) => tierId,
  read: async (rows, subjectIds, { ladders }) =>
    new Map(
      rows.map((row) => {
        const answer = rowFor('question about a tier', TIER_QUESTIONS, row.asks);
        const versionTierId = ladders.versionTierOf(row.tierId);
        const source = versionTierId === undefined ? {} : { source: { type: 'ladder_version_tier', id: versionTierId } };
        return [row.id, new Map(subjectIds.map((id) => [id, { reading: answer(ladders, row.tierId, id), ...source }]))];
      }),
    ),
  check: async (rows, { inForce }) => {
    const askNothing = new Map(inForce.flatMap(({ tiers }) => tiers.filter(({ conditions }) => conditions === null).map(({ id, name }) => [id, name])));
    return rows
      .filter(({ asks, tierId }) => asks === 'conditions_hold' && askNothing.has(tierId))
      .map(({ id, tierId }) => ({ conditionId: id, message: `'${askNothing.get(tierId)}' has no conditions to ask about: ask stands_there_or_above` }));
  },
});
