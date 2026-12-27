/**
 * The ladder engine: the Nest-free entry (ADR-050, LADDER-1). Ordered tiers a subject moves through, and why it moved.
 *
 * `createLadders` is the engine; the rest is the logic it is made of, which reads no table, and what an app's own kind of
 * condition needs. `src/__tests__/runtime/nest-free.test.ts` holds it Nest-free.
 */
export * from './names';
export {
  decisiveConditions,
  isGroup,
  readingOf,
  type Condition,
  type ConditionGroup,
  type LeafCondition,
  type LeafReadings,
  type VersionTier,
} from './conditions';
export { LADDER_MODES, type LadderMode, type TierReading } from './modes';
export { moveBetween, passedGates, type MembershipEvent, type TierOrder } from './gates';
export { fieldKind, type FieldCondition } from './field-kind';
export { evaluationOrder, LadderLoopError } from './order';
export {
  tierKind,
  type ConditionContext,
  type ConditionKind,
  type ConditionKinds,
  type ConditionReading,
  type ConditionReadings,
  type FreezeContext,
  type Problem,
  type SourceRow,
  type SubjectShape,
  type TierCondition,
  type VersionInForce,
  type WorkedOutLadders,
} from './condition-kinds';
export type { SubjectRegistry } from './registry';
export type { Definition, DefinitionInput, ConditionInput, LadderProblem, TierInput } from './definition';
export {
  createLadders,
  LadderDefinitionError,
  LadderNotReadyError,
  LaddersBehindError,
  type Ladders,
  type LaddersDeps,
  type LadderVersions,
  type SubjectMove,
  type VersionMoves,
} from './ladders';
export type { LadderTables } from './store';
export {
  placeSubjects,
  type Cause,
  type Ladder,
  type MembershipMove,
  type OnLadder,
  type Placement,
  type PlaceSubjectsInput,
} from './place';
