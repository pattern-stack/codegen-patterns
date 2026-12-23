/**
 * A numeric field's `min:` / `max:` — the ONE statement of when they are accepted (DDL-1, #786), of the bounds a valid
 * field carries (`numericRange`) and of whether a value is inside them (`rangeProblem`). What the bounds emit is each
 * renderer's business: a CHECK (`src/derived/constraints/range.ts`) and the write DTOs' bounds (`zodRangeChecks` in
 * `templates/entity/new/backend/entity-locals.js`).
 *
 *   - either key next to `choices:` / `choices_from:` → refused, whatever the type: an enum's values are its range;
 *   - either key on any other type than `integer` / `decimal` → refused;
 *   - an integer's bound is a whole number a Postgres `integer` can hold: a bound past it would let the DTO pass a value
 *     the column cannot store;
 *   - a bound of 2^53 or more → refused: a YAML number that large is not held exactly;
 *   - `min` above `max` → refused: nothing satisfies both;
 *   - a `default:` outside the range → refused: the database would refuse the row that takes it.
 *
 * Kept dependency-free: the hygen prompts reach it from the shipped `src/` tree (listed in `package.json` `files`).
 */

export type FieldRangeKey = 'min' | 'max';

/** The keys of a field declaration this rule reads. */
export interface FieldRangeDeclaration {
	type?: unknown;
	min?: unknown;
	max?: unknown;
	choices?: unknown;
	choices_from?: unknown;
	default?: unknown;
}

export interface FieldRangeIssue {
	/** The offending key — the issue's path within the field. */
	key: FieldRangeKey | 'default';
	message: string;
}

/** A field's bounds, inclusive: `null` where the field declares none. */
export interface NumericRange {
	readonly min: number | null;
	readonly max: number | null;
}

/** What a Postgres `integer` holds. */
export const INTEGER_LIMITS = { min: -2147483648, max: 2147483647 } as const;

/**
 * A decimal as text: what a field with a range accepts, in the DTO and as an `example:`. An exponent is part of it, since a
 * small JSON number arrives with one (`0.0000005` is the string `5e-7`). Hex and `Infinity` are not: Postgres would store
 * them.
 */
export const DECIMAL_TEXT = /^-?\d+(\.\d+)?(e[+-]?\d{1,3})?$/i;

const RANGE_KEYS: readonly FieldRangeKey[] = ['min', 'max'];

/** Every reason the declaration's range is invalid; empty when it is fine. */
export function fieldRangeIssues(field: FieldRangeDeclaration): FieldRangeIssue[] {
	const issues: FieldRangeIssue[] = [];
	const enumKey = field.choices !== undefined ? 'choices' : field.choices_from !== undefined ? 'choices_from' : null;
	for (const key of RANGE_KEYS) {
		const bound = field[key];
		if (bound === undefined) continue;
		if (enumKey !== null) {
			issues.push({ key, message: `'${key}' does not apply to an enum field ('${enumKey}:'): its values are its range — remove '${key}'` });
		} else if (field.type !== 'integer' && field.type !== 'decimal') {
			issues.push({ key, message: `'${key}' can only be used with type 'integer' or 'decimal'` });
		} else if (typeof bound === 'number') {
			if (field.type === 'integer' && !(Number.isInteger(bound) && bound >= INTEGER_LIMITS.min && bound <= INTEGER_LIMITS.max)) {
				issues.push({
					key,
					message: `'${key}' ${bound} on an integer must be a whole number from ${INTEGER_LIMITS.min} to ${INTEGER_LIMITS.max}, which is what the column holds`,
				});
			} else if (Math.abs(bound) >= 2 ** 53) {
				issues.push({ key, message: `'${key}' ${bound} is too large to be held exactly — write the rule as a 'checks:' entry` });
			}
		}
	}
	if (issues.length > 0) return issues;
	if (typeof field.min === 'number' && typeof field.max === 'number' && field.min > field.max) {
		return [{ key: 'min', message: `'min' ${field.min} is above 'max' ${field.max}: no value could satisfy both` }];
	}
	const problem = rangeProblem('default', numericRange(field, String(field.type), false), field.default);
	return problem === null ? [] : [{ key: 'default', message: problem }];
}

/** A field's bounds. Whether the keys are valid is {@link fieldRangeIssues}, which has already refused the rest. */
export function numericRange(field: FieldRangeDeclaration, type: string, hasChoices: boolean): NumericRange {
	if (hasChoices || (type !== 'integer' && type !== 'decimal')) return { min: null, max: null };
	return {
		min: typeof field.min === 'number' ? field.min : null,
		max: typeof field.max === 'number' ? field.max : null,
	};
}

/**
 * Why `value` is outside the range, naming it as `what`; `null` when it is inside, or is no number (whether a value is
 * one at all is `valueFitsField`'s). A decimal's value may be a string.
 */
export function rangeProblem(what: string, range: Partial<NumericRange>, value: unknown): string | null {
	const n = typeof value === 'number' ? value : typeof value === 'string' && value.trim() !== '' ? Number(value) : Number.NaN;
	if (Number.isNaN(n)) return null;
	if (range.min != null && n < range.min) return `'${what}' ${value} is below 'min' ${range.min}`;
	if (range.max != null && n > range.max) return `'${what}' ${value} is above 'max' ${range.max}`;
	return null;
}
