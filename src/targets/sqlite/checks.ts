/**
 * The CHECKs SQLite writes its own way. Two of them:
 *
 * The ones it needs where Postgres enforces through a type (TGT-2a): SQLite has no enum type and ignores a TEXT
 * length, so an enum column and a `max_length` column each get one. Database-level, not Drizzle's: the drizzle/sqlite
 * table (`check(…)`) and the DDL (`CHECK (…)`) both render these facts, from this one owner.
 *
 * Names are `<table>_<column>_in` and `<table>_<column>_len`; neither collides with the RFC-0006 `_check` /
 * `_match_check` names. A joined-table child's inherited kind column has none: its `<table>_<kind>_check` already
 * fixes it to one value.
 *
 * And a decimal's range (`sqliteRangeCheck`, DDL-1): a decimal is TEXT here, so an uncast `<= 100` would compare text and
 * refuse `'50.00'`. Hygen-safe: it imports only shipped modules.
 */

import type { PredicateSegment } from '../../derived/constraints/predicate.js';
import { rangeCheck } from '../../derived/constraints/range.js';
import type { CheckFact, RangeFact } from '../../derived/constraints/types.js';
import type { ColumnFact } from '../../derived/tables/types.js';

const quoteSql = (value: string) => `'${value.replace(/'/g, "''")}'`;

/** How a column is compared as a number, by its field type. */
const NUMERIC_OPERAND: Readonly<Record<RangeFact['type'], (column: PredicateSegment) => PredicateSegment[]>> = {
	integer: (column) => [column],
	decimal: (column) => [{ text: 'CAST(' }, column, { text: ' AS REAL)' }],
};

/** A numeric field's range as SQLite has to compare it. */
export function sqliteRangeCheck(range: RangeFact): CheckFact {
	return rangeCheck(range, NUMERIC_OPERAND[range.type]({ column: range.column, prop: range.prop }));
}

export function sqliteStorageChecks(table: string, columns: readonly ColumnFact[]): CheckFact[] {
	const checks: CheckFact[] = [];
	for (const c of columns) {
		if (c.kind === 'enum' && !c.isArray && c.origin !== 'inherited' && c.choices && c.choices.length > 0) {
			checks.push({
				name: `${table}_${c.name}_in`,
				expression: [{ column: c.name, prop: c.prop }, { text: ` IN (${c.choices.map(quoteSql).join(', ')})` }],
			});
		}
		if (c.kind === 'string' && !c.isArray && c.maxLength !== null) {
			checks.push({
				name: `${table}_${c.name}_len`,
				expression: [{ text: 'length(' }, { column: c.name, prop: c.prop }, { text: `) <= ${c.maxLength}` }],
			});
		}
	}
	return checks;
}
