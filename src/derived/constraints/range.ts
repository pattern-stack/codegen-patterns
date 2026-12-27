/**
 * A numeric field's `min:` / `max:` as a constraint fact, and as the CHECK every SQL database writes it with (DDL-1).
 *
 * The bounds and when they are allowed are the field's (`src/schema/field-range.ts`). The fact is its own kind, not a
 * `CheckFact`, because the operand differs by database: SQLite stores a decimal as TEXT and has to cast it
 * (`src/targets/sqlite/checks.ts`).
 *
 * Hygen-safe: type imports only.
 */

import type { FieldFacts } from '../columns/types.js';
import type { PredicateSegment } from './predicate.js';
import type { CheckFact, RangeFact } from './types.js';

/** The range facts of a table's own declared fields, in field order. */
export function deriveRanges(fields: readonly FieldFacts[], tableName: string): RangeFact[] {
	return fields.flatMap((f) => {
		if (f.min === null && f.max === null) return [];
		if (f.type !== 'integer' && f.type !== 'decimal') {
			throw new Error(`deriveRanges: '${f.name}' has a range on type '${f.type}' (the schema refuses it).`);
		}
		return [{ name: `${tableName}_${f.name}_range_check`, column: f.name, prop: f.camelName, type: f.type, min: f.min, max: f.max }];
	});
}

/** A range as a CHECK, over `operand`: the column as the database has to write it. */
export function rangeCheck(range: RangeFact, operand: readonly PredicateSegment[]): CheckFact {
	const sides = [
		...(range.min === null ? [] : [` >= ${range.min}`]),
		...(range.max === null ? [] : [` <= ${range.max}`]),
	];
	return {
		name: range.name,
		expression: sides.flatMap((side, i) => [...(i === 0 ? [] : [{ text: ' AND ' }]), ...operand, { text: side }]),
	};
}
