/**
 * An `enum` column is text in the database (ENUM-1), so its choices are held by a CHECK. The one owner of that rule, for
 * every database: Postgres prints both forms in the table (`src/targets/drizzle/postgres/constraints.ts`), SQLite the
 * scalar one in its table and its DDL (`src/targets/sqlite/checks.ts`; it has no array type to hold).
 *
 * A joined-table child's inherited kind column has none: its `<table>_<kind>_check` already fixes it to one value.
 *
 * Hygen-safe: reached from `entity-locals.js` and the junction prompt.
 */

import type { ColumnFact } from '../tables/types.js';
import { choiceCheckName } from './keys.js';
import type { CheckFact } from './types.js';

/** A value as a SQL string literal. */
export const quoteSql = (value: string): string => `'${value.replace(/'/g, "''")}'`;

/** What the rule reads of a column: an entity's `ColumnFact`, or a junction's. */
export type ChoiceColumn = Pick<ColumnFact, 'name' | 'prop' | 'kind' | 'isArray' | 'choices'> & { readonly origin: string };

/** One column's choices as a CHECK. */
export interface ChoiceCheck {
	readonly column: string;
	/** The column is an array of choices: its CHECK is one only a database with arrays can write. */
	readonly isArray: boolean;
	readonly fact: CheckFact;
}

/** The CHECKs that hold a table's enum columns to their choices, in column order. */
export function deriveChoiceChecks(table: string, columns: readonly ChoiceColumn[], maxBytes: number | null): ChoiceCheck[] {
	return columns.flatMap((c) => {
		if (c.kind !== 'enum' || c.origin === 'inherited' || c.choices === null || c.choices.length === 0) return [];
		const list = c.choices.map(quoteSql).join(', ');
		const holds = c.isArray ? ` <@ ARRAY[${list}]::text[]` : ` IN (${list})`;
		const fact = { name: choiceCheckName(table, c.name, maxBytes), expression: [{ column: c.name, prop: c.prop }, { text: holds }] };
		return [{ column: c.name, isArray: c.isArray, fact }];
	});
}
