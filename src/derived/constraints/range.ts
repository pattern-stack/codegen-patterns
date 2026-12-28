/**
 * What a numeric column is held to in the database, as a constraint fact, and as the CHECK every SQL database writes it
 * with (DDL-1, NUM-1): a decimal is a number, never `NaN` or an infinity, and a field's `min:` / `max:` bound it.
 *
 * The bounds and when they are allowed are the field's (`src/schema/field-range.ts`). The fact is its own kind, not a
 * `CheckFact`, because the words differ by database: SQLite stores a decimal as TEXT, so it casts it to compare it and
 * reads the text to say it is a number (`src/targets/sqlite/checks.ts`).
 *
 * Hygen-safe, as `./keys.ts` is.
 */

import type { FieldFacts } from '../columns/types.js';
import { rangeCheckName } from './keys.js';
import type { PredicateSegment } from './predicate.js';
import type { CheckFact, RangeFact } from './types.js';

/** What this derivation reads of a column: a field's facts, or those of a column codegen adds itself. */
export type NumberColumn = Pick<FieldFacts, 'name' | 'camelName' | 'type' | 'hasChoices' | 'min' | 'max'>;

/**
 * The facts of a table's own columns, in column order: every decimal, and an integer with a bound, since its type refuses
 * the rest. A decimal with `choices:` is a column of text, held to its choices.
 */
export function deriveRanges(columns: readonly NumberColumn[], tableName: string, maxBytes: number | null): RangeFact[] {
	return columns.flatMap((f) => {
		const bounded = f.min !== null || f.max !== null;
		if (bounded && f.type !== 'integer' && f.type !== 'decimal') {
			throw new Error(`deriveRanges: '${f.name}' has a range on type '${f.type}' (the schema refuses it).`);
		}
		const type = f.type === 'decimal' && !f.hasChoices ? 'decimal' : f.type === 'integer' && bounded ? 'integer' : null;
		if (type === null) return [];
		return [{ name: rangeCheckName(tableName, f.name, maxBytes), column: f.name, prop: f.camelName, type, min: f.min, max: f.max }];
	});
}

/** How one database writes the CHECK of a numeric column of one type. */
export interface RangeWords {
	/** The column as the database compares it with a bound. */
	readonly compared: (column: PredicateSegment) => readonly PredicateSegment[];
	/** That the column holds a number; `null` where its type holds nothing else. */
	readonly isNumber: ((column: PredicateSegment) => readonly PredicateSegment[]) | null;
}

export type RangeWordsByType = Readonly<Record<RangeFact['type'], RangeWords>>;

/** Postgres's `numeric` takes `NaN` and the infinities, and `NaN >= 0` is true there. */
export const postgresIsNumber = (column: PredicateSegment): readonly PredicateSegment[] => [
	column,
	{ text: " not in ('NaN', 'Infinity', '-Infinity')" },
];

const asItIs = (column: PredicateSegment) => [column];

export const POSTGRES_RANGE_WORDS: RangeWordsByType = {
	integer: { compared: asItIs, isNumber: null },
	decimal: { compared: asItIs, isNumber: postgresIsNumber },
};

/** A numeric column's CHECK: that it is a number, then its bounds. */
export function rangeCheck(range: RangeFact, words: RangeWordsByType): CheckFact {
	const { compared, isNumber } = words[range.type];
	const column: PredicateSegment = { column: range.column, prop: range.prop };
	const bounds = [
		...(range.min === null ? [] : [` >= ${range.min}`]),
		...(range.max === null ? [] : [` <= ${range.max}`]),
	].map((bound) => [...compared(column), { text: bound }]);
	const terms = [...(isNumber === null ? [] : [isNumber(column)]), ...bounds];
	return {
		name: range.name,
		expression: terms.flatMap((term, i) => [...(i === 0 ? [] : [{ text: ' AND ' }]), ...term]),
	};
}
