/**
 * The words of the ladder engine (ADR-050), each list once. A leaf module, importing nothing, so whatever checks a YAML
 * or a request can build its enums from these, and every table below is typed over them: a name with no row fails `tsc`.
 */

/** What a condition can read. `refuted`: the facts say it is not so. `unmet`: nothing says either way. */
export const READINGS = ['met', 'unmet', 'refuted'] as const;
export type Reading = (typeof READINGS)[number];

/** The kinds of condition that group others. Every other kind is a leaf. */
export const GROUP_KIND_NAMES = ['all_of', 'any_of', 'none_of', 'at_least'] as const;
export type GroupKindName = (typeof GROUP_KIND_NAMES)[number];

/** How a ladder places a subject. */
export const LADDER_MODE_NAMES = ['independent', 'sequential'] as const;
export type LadderModeName = (typeof LADDER_MODE_NAMES)[number];

/** The word for a move: the first two go up, or in; the last two back, or out. */
export const MOVES = ['enter', 'advance', 'regress', 'exit'] as const;
export type Move = (typeof MOVES)[number];

/** The types a subject's field can have, as entity YAML names them. A reference's key is a `uuid`. */
export const SUBJECT_FIELD_TYPES = ['string', 'enum', 'uuid', 'integer', 'decimal', 'boolean', 'date', 'datetime', 'string_array', 'json'] as const;
export type SubjectFieldType = (typeof SUBJECT_FIELD_TYPES)[number];

/** What a `field` condition can ask of a field: `ladder_field_condition.yaml`'s `operator` choices are exactly these. */
export const FIELD_OPERATORS = ['eq', 'ne', 'lt', 'lte', 'gt', 'gte', 'contains', 'is_set', 'is_empty'] as const;
export type FieldOperator = (typeof FIELD_OPERATORS)[number];

/** What a `tier` condition can ask about a tier of another ladder. */
export const TIER_QUESTION_NAMES = ['conditions_hold', 'stands_there_or_above'] as const;
export type TierQuestionName = (typeof TIER_QUESTION_NAMES)[number];
