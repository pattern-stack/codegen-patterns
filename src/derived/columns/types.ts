/**
 * The derived column facts — what a declared field IS, before any target renders it (TGT-0, ADR-046's `columns/`
 * slot, ADR-047).
 *
 * Types only: zero runtime imports (type imports only).
 *
 * Deliberately NOT here: source text of any kind — no column builder (`varchar('x', …)`), no Zod chain, no TypeScript
 * type string, no SQL. A fact is a value a renderer reads; `deriveFieldFacts`' test asserts none is builder text.
 * The renderer that turns facts into a target's text is `src/targets/<target>/columns.ts`.
 */

import type { TimeValue } from '../../schema/field-time.js';

/** One declared field of an entity (or a junction's payload), as facts. The field `id` is never one. */
export interface FieldFacts {
	/** The YAML field name, snake_case — also the column name. */
	readonly name: string;
	/** The TypeScript property name. */
	readonly camelName: string;
	/** The YAML `type:` (`string` when absent). */
	readonly type: string;
	/** The element type of an array type (`string_array` → `string`); the type itself otherwise. */
	readonly elementType: string;
	/** True for an array type (`string_array`). */
	readonly isArray: boolean;
	/** The column accepts NULL — the one nullability rule (`src/schema/field-nullability.ts`, #736). */
	readonly nullable: boolean;
	/** `required: true` — the create payload must carry it. */
	readonly required: boolean;
	/** The column has a database default (`default:` declared). */
	readonly hasDefault: boolean;
	/** The declared `default:` value, verbatim; `undefined` when there is none. */
	readonly default: unknown;
	/** The declared `example:` value (OpenAPI prefill), verbatim; `undefined` when there is none. */
	readonly example: unknown;
	/** The declared `description:`, on one line; `null` when there is none (`src/schema/description.ts`). */
	readonly description: string | null;
	/** A `datetime` keeps its time zone (#796, `src/schema/field-timestamp.ts`); `null` for any other type. The column's SQL alone: what the value is, is `time`. */
	readonly withTimezone: boolean | null;
	/** Which time value it is (`src/schema/field-time.ts`); `null` for any other type. */
	readonly time: TimeValue | null;
	/** The enum's values — the field's own `choices:`, or its `choices_of:` owner's. */
	readonly choices: readonly string[] | undefined;
	/** The field is an enum (non-empty `choices`). */
	readonly hasChoices: boolean;
	/** `min_length` on a string field (#772); `null` otherwise. */
	readonly minLength: number | null;
	/** `max_length` on a string field (#772); `null` otherwise. */
	readonly maxLength: number | null;
	/** `min` on an integer or decimal field (DDL-1, `src/schema/field-range.ts`), inclusive; `null` otherwise. */
	readonly min: number | null;
	/** `max` on an integer or decimal field (DDL-1), inclusive; `null` otherwise. */
	readonly max: number | null;
}

/**
 * Resolves a `choices_of:` field (`resolveEnumChoices` in `templates/_shared/inheritance.mjs`) to its owner's choices.
 * `null` when the field is not an enum.
 */
export type EnumResolver = (fieldName: string, field: Readonly<Record<string, unknown>>) => { choices: readonly string[] } | null;
