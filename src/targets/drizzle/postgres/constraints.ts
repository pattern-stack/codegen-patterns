/**
 * The `drizzle` + `postgres` constraint renderer (TGT-1, ADR-047): constraint facts → Drizzle `pg-core` text.
 *
 * Every string here is Drizzle-on-Postgres text; the facts it reads hold none. Moved verbatim from
 * `templates/entity/new/backend/entity-locals.js` and `templates/_shared/sql-predicate.mjs` — the bytes it renders are
 * the bytes the goldens pin.
 *
 * Hygen-safe: reached from `entity-locals.js`, so it imports only modules that ship in the package's `files`.
 */

import { deriveChoiceChecks } from '../../../derived/constraints/choices.js';
import type { IndexMethod, NullsOrder } from '../../../derived/constraints/index-methods.js';
import { POSTGRES_RANGE_WORDS, rangeCheck } from '../../../derived/constraints/range.js';
import type { ColumnReferenceFact, IndexFact, IndexKey, RangeFact, UniqueFact } from '../../../derived/constraints/types.js';
import { rowFor } from '../../../utils/keyed-row.js';
import type { ConstraintRenderer, RenderedConstraint } from '../../constraints.js';
import { targetPairRow } from '../../pairs.js';
import { check, foreignKey, parenthesised, partial, predicate, sqlKey, tenantNote, uniqueColumns, uniqueKeys } from '../shared.js';

/**
 * `.references(…)` on the column. The callback is annotated `AnyPgColumn` on every FK (#631): a self-reference, or a
 * cycle through another table, otherwise makes the table's type refer to itself.
 */
function columnReference(reference: ColumnReferenceFact): string {
	const action = reference.onDelete === undefined ? '' : `, { onDelete: '${reference.onDelete}' }`;
	return `.references((): AnyPgColumn => ${reference.targetExport}.${reference.targetProp}${action})`;
}

/** Each method's builder call over its printed keys. */
const INDEX_CALL: Readonly<Record<IndexMethod, (keys: string) => string>> = {
	btree: (keys) => `.on(${keys})`,
	gin: (keys) => `.using('gin', ${keys})`,
};

const NULLS_CALL: Readonly<Record<NullsOrder, string>> = { first: '.nullsFirst()', last: '.nullsLast()' };

/** Where Postgres puts NULLs in each order when nobody says. */
const POSTGRES_NULLS = targetPairRow({ database: 'postgres', orm: 'drizzle' }).indexes.nulls!;

/**
 * A key as `pg-core` writes it. A column in Postgres's own order (ascending, NULLs last) is bare. Any other order says
 * where NULLs go: Drizzle's `.desc()` alone means NULLS LAST, which is not Postgres's `DESC`, and an index in that order
 * does not serve `ORDER BY x DESC`. An expression carries the same words as SQL text.
 */
function indexKey(key: IndexKey, tableParam: string): string {
	const nulls = key.nulls ?? POSTGRES_NULLS[key.order];
	const plain = key.order === 'asc' && nulls === POSTGRES_NULLS.asc;
	if ('expression' in key.on) {
		const opclass = key.opclass === null ? '' : ` ${key.opclass}`;
		const order = plain ? '' : ` ${key.order.toUpperCase()} NULLS ${nulls.toUpperCase()}`;
		return sqlKey(parenthesised(key.on.expression), tableParam, `${opclass}${order}`);
	}
	const order = plain ? '' : `.${key.order}()${NULLS_CALL[nulls]}`;
	const opclass = key.opclass === null ? '' : `.op('${key.opclass}')`;
	return `${tableParam}.${key.on.prop}${order}${opclass}`;
}

function index(fact: IndexFact, tableParam: string): string {
	const call = rowFor(`index '${fact.name}' method`, INDEX_CALL, fact.method);
	return `index('${fact.name}')${call(fact.keys.map((k) => indexKey(k, tableParam)).join(', '))}${partial(fact, tableParam)}`;
}

const range = (fact: RangeFact, tableParam: string) => check(rangeCheck(fact, POSTGRES_RANGE_WORDS), tableParam);

/**
 * - partial (`where`) → `uniqueIndex(name).on(…).where(sql\`…\`)`. A partial index cannot be NULLS NOT DISTINCT on
 *   drizzle-orm 1.0.0-rc.5, so that fact is refused (`uniqueFactsOf` never states it);
 * - a referenced unique → `unique(name).on(…)`: a UNIQUE constraint, the target of a composite FK;
 * - NULLS NOT DISTINCT → `unique(name).on(…).nullsNotDistinct()`: only the table-constraint builder carries it;
 * - otherwise → `uniqueIndex(name).on(…)`.
 */
function unique(fact: UniqueFact, tableParam: string): RenderedConstraint {
	const cols = uniqueKeys(fact, tableParam);
	if (fact.where !== null) {
		if (fact.nullsNotDistinct) {
			throw new Error(`unique '${fact.name}': drizzle/postgres cannot write a partial unique NULLS NOT DISTINCT (drizzle-orm 1.0.0-rc.5 has no option for it).`);
		}
		return {
			builder: 'uniqueIndex',
			expr: `uniqueIndex('${fact.name}').on(${cols})${partial(fact, tableParam)}`,
			comment: tenantNote(fact),
		};
	}
	// `unique(…)` is a table constraint, over columns only.
	if (fact.referenced || fact.nullsNotDistinct) uniqueColumns(fact);
	if (fact.referenced) {
		return { builder: 'unique', expr: `unique('${fact.name}').on(${cols})`, comment: null };
	}
	if (fact.nullsNotDistinct) {
		return {
			builder: 'unique',
			expr: `unique('${fact.name}').on(${cols}).nullsNotDistinct()`,
			comment:
				fact.tenant === 'each'
					? 'tenant_scoped — unique per tenant; NULLS NOT DISTINCT, so the NULL tenant is one partition (ADR-042)'
					: tenantNote(fact),
		};
	}
	return { builder: 'uniqueIndex', expr: `uniqueIndex('${fact.name}').on(${cols})`, comment: tenantNote(fact) };
}



export const drizzlePostgresConstraints: ConstraintRenderer = {
	pair: 'drizzle/postgres',
	predicate,
	columnReference,
	index,
	unique,
	foreignKey,
	check,
	range,
	columnChecks: deriveChoiceChecks,
};
