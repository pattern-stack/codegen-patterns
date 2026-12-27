/**
 * The ladder engine: the Nest-free entry (ADR-050, LADDER-1). Ordered tiers a subject moves through, and why it moved.
 *
 * What is here so far is the logic, which reads no table. `src/__tests__/runtime/nest-free.test.ts` holds it Nest-free.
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
export {
  placeSubjects,
  type Cause,
  type Ladder,
  type MembershipMove,
  type OnLadder,
  type Placement,
  type PlaceSubjectsInput,
} from './place';
