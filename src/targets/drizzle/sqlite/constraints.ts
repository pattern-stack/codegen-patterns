/**
 * The `drizzle` + `sqlite` constraint renderer (TGT-2a, ADR-047): constraint facts → Drizzle `sqlite-core` text.
 *
 * Shared with Postgres (`../shared.ts`): the `sql` predicate, `foreignKey`, `check`. Its own:
 * - a column reference's callback is annotated `AnySQLiteColumn` (the `#631` reason, in sqlite-core's type);
 * - an index key: `sqlite-core` columns have no `.desc()`, so an ordered key is SQL text. NULLS FIRST / LAST and operator
 *   classes don't exist here; the pair's row says so and the derivation has refused them;
 * - a range: a decimal is compared as a number (`../../sqlite/checks.ts`);
 * - uniques: a referenced unique is the `unique()` table constraint, a partial one `uniqueIndex(…).where(sql…)`, the
 *   rest `uniqueIndex(…)`. SQLite has no NULLS NOT DISTINCT, so that rule (`src/derived/constraints/uniques.ts` says
 *   when) is an expression index over `ifnull(<col>, X'00')` for every column: a BLOB never equals a TEXT or INTEGER,
 *   so NULLs compare equal to each other and to nothing else — exactly NULLS NOT DISTINCT. A NOT NULL column is
 *   unchanged by the wrap.
 *
 * Registered in TGT-2b. Hygen-safe: imports only shipped modules.
 */

import type { ColumnReferenceFact, IndexFact, IndexKey, RangeFact, UniqueFact } from '../../../derived/constraints/types.js';
import type { ConstraintRenderer, RenderedConstraint } from '../../constraints.js';
import { sqliteRangeCheck } from '../../sqlite/checks.js';
import { check, foreignKey, parenthesised, partial, predicate, sqlKey, tenantNote, uniqueColumns, uniqueKeys } from '../shared.js';

function columnReference(reference: ColumnReferenceFact): string {
	const action = reference.onDelete === undefined ? '' : `, { onDelete: '${reference.onDelete}' }`;
	return `.references((): AnySQLiteColumn => ${reference.targetExport}.${reference.targetProp}${action})`;
}

function indexKey(key: IndexKey, tableParam: string): string {
	const order = key.order === 'asc' ? '' : ' DESC';
	if ('expression' in key.on) return sqlKey(parenthesised(key.on.expression), tableParam, order);
	return order === '' ? `${tableParam}.${key.on.prop}` : sqlKey([key.on], tableParam, order);
}

const index = (fact: IndexFact, tableParam: string) =>
	`index('${fact.name}').on(${fact.keys.map((k) => indexKey(k, tableParam)).join(', ')})${partial(fact, tableParam)}`;

const range = (fact: RangeFact, tableParam: string) => check(sqliteRangeCheck(fact), tableParam);

/** NULLS NOT DISTINCT on SQLite: each column as `ifnull(<col>, X'00')` (see the header). */
export const NULL_SENTINEL = "X'00'";

function unique(fact: UniqueFact, tableParam: string): RenderedConstraint {
	const comment = tenantNote(fact);
	if (fact.nullsNotDistinct) {
		if (fact.where !== null) throw new Error(`unique '${fact.name}': a partial unique is never NULLS NOT DISTINCT.`);
		if (fact.referenced) {
			throw new Error(`unique '${fact.name}': NULLS NOT DISTINCT is an expression index, which a foreign key cannot target.`);
		}
		const cols = uniqueColumns(fact).map((c) => `sql\`ifnull(\${${tableParam}.${c.prop}}, ${NULL_SENTINEL})\``).join(', ');
		return {
			builder: 'uniqueIndex',
			expr: `uniqueIndex('${fact.name}').on(${cols})`,
			comment: fact.tenant === 'each'
				? "tenant_scoped — unique per tenant; NULLS NOT DISTINCT as ifnull(…, X'00'), so the NULL tenant is one partition"
				: [tenantNote(fact), "NULLS NOT DISTINCT as ifnull(…, X'00')"].filter((note) => note !== null).join('; '),
		};
	}
	const cols = uniqueKeys(fact, tableParam);
	if (fact.referenced) uniqueColumns(fact);
	if (fact.where !== null) {
		if (fact.referenced) throw new Error(`unique '${fact.name}': a foreign key's target cannot be partial.`);
		return {
			builder: 'uniqueIndex',
			expr: `uniqueIndex('${fact.name}').on(${cols})${partial(fact, tableParam)}`,
			comment,
		};
	}
	if (fact.referenced) return { builder: 'unique', expr: `unique('${fact.name}').on(${cols})`, comment: null };
	return { builder: 'uniqueIndex', expr: `uniqueIndex('${fact.name}').on(${cols})`, comment };
}

export const drizzleSqliteConstraints: ConstraintRenderer = {
	pair: 'drizzle/sqlite',
	predicate,
	columnReference,
	index,
	unique,
	foreignKey,
	check,
	range,
	// `./table.ts` and the DDL add SQLite's storage CHECKs, the enum columns' among them.
	columnChecks: () => [],
};
