/**
 * Drizzle text every Drizzle dialect writes the same way (TGT-2a): the `sql` template a predicate or CHECK becomes, the
 * `foreignKey` / `check` extra-config builders, which `pg-core` and `sqlite-core` spell identically, and the note beside a
 * tenant-scoped unique index. Each pair's constraint renderer (`./<database>/constraints.ts`) uses these and writes what
 * differs itself (references' column type, uniques, an index's keys: only `pg-core` columns have `.desc()`).
 *
 * Moved verbatim from `./postgres/constraints.ts`, so Postgres's bytes are unchanged. Hygen-safe: type imports only.
 */

import type { PredicateSegment } from '../../derived/constraints/predicate.js';
import type { CheckFact, ForeignKeyFact, IndexFact, KeyTarget, UniqueFact } from '../../derived/constraints/types.js';

/** Escape text for a JS template literal. */
function escapeTemplate(text: string): string {
	return text.replace(/\\/g, '\\\\').replace(/`/g, '\\`').replace(/\$\{/g, '\\${');
}

/**
 * The body of a Drizzle `sql\`…\`` template: text escaped for a template literal, a column as `${<tableParam>.<prop>}`
 * so drizzle-kit quotes it. Unquoted predicate text cannot hold `` ` ``, `\` or `$` (the tokenizer refuses them), so
 * escaping every text segment changes only quoted strings — exactly what the single-pass renderer did.
 */
export function predicate(segments: readonly PredicateSegment[], tableParam: string): string {
	if (typeof tableParam !== 'string' || tableParam === '') {
		throw new Error('predicate: the callback parameter name (tableParam) is required');
	}
	return segments.map((s) => ('text' in s ? escapeTemplate(s.text) : '${' + tableParam + '.' + s.prop + '}')).join('');
}

/** The extra-config callback's column list: `<tableParam>.<prop>, …`. */
const on = (props: readonly string[], tableParam: string) => props.map((p) => `${tableParam}.${p}`).join(', ');

/** `sql\`…\`` over a tokenized expression, with what follows it in an index key (an operator class, an order). */
export const sqlKey = (expression: readonly PredicateSegment[], tableParam: string, suffix: string) =>
	`sql\`${predicate(expression, tableParam)}${suffix}\``;

/** An index key's expression in parentheses of its own, which SQL needs around anything but a single function call. */
export const parenthesised = (expression: readonly PredicateSegment[]): PredicateSegment[] => [
	{ text: '(' },
	...expression,
	{ text: ')' },
];

/** `.where(sql\`…\`)` of a partial index; nothing when it covers every row. */
export const partial = (fact: Pick<IndexFact | UniqueFact, 'where'>, tableParam: string) =>
	fact.where === null ? '' : `.where(sql\`${predicate(fact.where, tableParam)}\`)`;

/** A unique's keys: columns, and expressions as `sql` text. */
export const uniqueKeys = (fact: UniqueFact, tableParam: string) =>
	fact.keys
		.map((on: KeyTarget) => ('expression' in on ? sqlKey(parenthesised(on.expression), tableParam, '') : `${tableParam}.${on.prop}`))
		.join(', ');

/** The columns of a unique only columns can make: a table constraint, or one that compares NULLs. */
export function uniqueColumns(fact: UniqueFact): readonly { readonly column: string; readonly prop: string }[] {
	return fact.keys.map((on) => {
		if ('expression' in on) throw new Error(`unique '${fact.name}': a UNIQUE constraint, or one where NULLs are equal, covers columns only.`);
		return on;
	});
}

/** Which rows a unique INDEX on a tenant-scoped entity compares. A NULLS NOT DISTINCT constraint has its renderer's own note. */
const TENANT_NOTES: Readonly<Record<NonNullable<UniqueFact['tenant']>, string>> = {
	each: 'tenant_scoped — unique per tenant; this index does not cover rows with no tenant',
	none: 'tenant_scoped — the same rule for the rows with no tenant',
	global:
		'tenant: false — unique across every tenant: a value another tenant holds is refused, which tells the caller it exists (ADR-042)',
};

/** The note beside a unique index: which tenant's rows it compares (`null` when it is not a tenant rule). */
export const tenantNote = (fact: UniqueFact): string | null => (fact.tenant === null ? null : TENANT_NOTES[fact.tenant]);

export function foreignKey(fact: ForeignKeyFact, tableParam: string): string {
	return (
		`foreignKey({\n` +
		`      name: '${fact.name}',\n` +
		`      columns: [${on(fact.props, tableParam)}],\n` +
		`      foreignColumns: [${on(fact.targetProps, fact.targetExport)}],\n` +
		`    }).onDelete('${fact.onDelete}')${fact.onUpdate === null ? '' : `.onUpdate('${fact.onUpdate}')`}`
	);
}

export function check(fact: CheckFact, tableParam: string): string {
	return `check('${fact.name}', sql\`${predicate(fact.expression, tableParam)}\`)`;
}
