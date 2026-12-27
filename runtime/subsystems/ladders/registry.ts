/**
 * What the engine asks the app about its subjects (ADR-050 §7): who is on a ladder, and what their fields hold. The
 * engine never names an entity; the app's rows behind this are generated (LADDER-2).
 *
 * Every answer is about the request's tenant, and includes soft-deleted subjects: one that is only hidden keeps its
 * place on a ladder, and a new version places it too.
 */
import type { DrizzleTx } from '../../types/drizzle';
import type { SubjectFieldType } from './names';
import type { OnLadder } from './place';

export interface SubjectRegistry {
  /** Every kind of subject the app has, by its entity's name. Any other is refused by name. */
  readonly subjectTypes: readonly string[];
  /** A page of the subjects on this ladder, in id order, after `after`. */
  subjectsOn(ladderId: string, after: string | null, limit: number, tx: DrizzleTx): Promise<readonly string[]>;
  /** The ladders each of these is on. A subject on none may be left out. */
  laddersOf(subjectType: string, ids: readonly string[], tx: DrizzleTx): Promise<ReadonlyMap<string, readonly OnLadder[]>>;
  /** Which of these exist, their rows locked `FOR NO KEY UPDATE` in id order, so a reference can't change meanwhile. */
  lockExisting(subjectType: string, ids: readonly string[], tx: DrizzleTx): Promise<ReadonlySet<string>>;
  /** The named fields of each, by its id. */
  fields(
    subjectType: string,
    ids: readonly string[],
    names: readonly string[],
    tx: DrizzleTx,
  ): Promise<ReadonlyMap<string, Readonly<Record<string, unknown>>>>;
  fieldTypes(subjectType: string): ReadonlyMap<string, SubjectFieldType>;
}
