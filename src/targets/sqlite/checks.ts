/**
 * The CHECKs SQLite writes its own way. Two of them:
 *
 * The ones it needs where Postgres enforces through a type (TGT-2a): SQLite has no enum type and ignores a TEXT
 * length or date type, so an enum column, a `max_length` column and a day each get one (the enum's is the one every database gets,
 * `../../derived/constraints/choices.ts`). Database-level, not Drizzle's: the drizzle/sqlite
 * table (`check(…)`) and the DDL (`CHECK (…)`) both render these facts, from this one owner.
 *
 * Names are `<table>_<column>_in`, `<table>_<column>_len` and `<table>_<column>_date`; none collides with the RFC-0006 `_check` /
 * `_match_check` names.
 *
 * And a numeric column's (`sqliteRangeCheck`, DDL-1, NUM-1): a decimal is TEXT here, so an uncast `<= 100` would compare text
 * and refuse `'50.00'`. Hygen-safe: it imports only shipped modules.
 */

import { deriveChoiceChecks } from '../../derived/constraints/choices.js';
import { rangeCheck, type RangeWordsByType } from '../../derived/constraints/range.js';
import type { CheckFact, RangeFact } from '../../derived/constraints/types.js';
import type { ColumnFact } from '../../derived/tables/types.js';

/**
 * A decimal is TEXT here, so that it is a number is said of the text, not of the CAST, which reads `abc` as 0. Refuses
 * `NaN`, `Infinity`, `12,50`, `0x10` and empty text, and nothing a request may send; it lets `1.2.3` by.
 */
const SQLITE_RANGE_WORDS: RangeWordsByType = {
	integer: { compared: (column) => [column], isNumber: null },
	decimal: {
		compared: (column) => [{ text: 'CAST(' }, column, { text: ' AS REAL)' }],
		isNumber: (column) => [column, { text: " NOT GLOB '*[^0-9.eE+-]*' AND " }, column, { text: " GLOB '*[0-9]*'" }],
	},
};

/** A numeric column's CHECK as SQLite has to write it. */
export function sqliteRangeCheck(range: RangeFact): CheckFact {
	return rangeCheck(range, SQLITE_RANGE_WORDS);
}

export function sqliteStorageChecks(table: string, columns: readonly ColumnFact[]): CheckFact[] {
	const checks: CheckFact[] = [];
	for (const c of columns) {
		for (const choice of deriveChoiceChecks(table, [c], null)) {
			if (!choice.isArray) checks.push(choice.fact);
		}
		if (c.kind === 'string' && !c.isArray && c.maxLength !== null) {
			checks.push({
				name: `${table}_${c.name}_len`,
				expression: [{ text: 'length(' }, { column: c.name, prop: c.prop }, { text: `) <= ${c.maxLength}` }],
			});
		}
		// DATE-1: `date()` gives back the day it was given only for a real one. `is`, because a check that is NULL passes.
		if (c.time === 'day' && !c.isArray) {
			const column = { column: c.name, prop: c.prop };
			checks.push({ name: `${table}_${c.name}_date`, expression: [column, { text: ' is date(' }, column, { text: ')' }] });
		}
	}
	return checks;
}
