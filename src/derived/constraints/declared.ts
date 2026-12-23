/**
 * The rules an author writes about a table — `indexes:` and `checks:` (DDL-1, #819, #786) — as facts: which columns or
 * expressions a key covers, whether the tenant column goes in front, the default name, the tokenized SQL. The text is the
 * pair's (`src/targets/<orm>/<database>/constraints.ts`, `src/targets/sqlite/ddl.ts`).
 *
 * The schema (`EntityDefinitionSchema`) has already checked what one entry can say on its own. What is refused here
 * needs the table's columns, its tenant column or the project's database. Every message starts with the entity and the
 * entry.
 *
 * Hygen-safe: reached from `entity-locals.js`; it imports only modules that ship in the package's `files`.
 */

import { rowFor } from '../../utils/keyed-row.js';
import {
	DEFAULT_INDEX_METHOD,
	INDEX_METHODS,
	type IndexMethod,
	type IndexOrder,
	type IndexSupport,
	type NullsOrder,
} from './index-methods.js';
import { type PredicateSegment, tokenizePredicate } from './predicate.js';
import type { ColumnFact } from '../tables/types.js';
import type { CheckFact, IndexFact, IndexKey, KeyTarget } from './types.js';

/** One key of an `indexes:` entry as authored: a column name, or an object naming a column or an expression. */
export type DeclaredKey =
	| string
	| {
			readonly field?: string;
			readonly expression?: string;
			readonly order?: IndexOrder;
			readonly nulls?: NullsOrder;
			readonly opclass?: string;
	  };

/** One `indexes:` entry as authored. */
export interface DeclaredIndex {
	readonly fields: readonly DeclaredKey[];
	readonly using?: IndexMethod;
	readonly where?: string;
	readonly name?: string;
	/** `false`: no tenant column in front. */
	readonly tenant?: false;
}

/** One `checks:` entry as authored. */
export interface DeclaredCheck {
	readonly name: string;
	readonly sql: string;
}

/** The table the rules are about. */
export interface RuledTable {
	readonly entityName: string;
	readonly tableName: string;
	/** Every column of the table, whatever made it. */
	readonly columns: readonly Pick<ColumnFact, 'name' | 'prop'>[];
	/** The tenant column (its own, or a family child's copy of its base's); `null` when the entity isn't tenant-scoped. */
	readonly tenantColumn: string | null;
	/** A family child's base, whose columns are not on this table; `null` for any other entity. */
	readonly baseName: string | null;
}

/** A derived rule and the YAML entry that made it. */
export interface Declared<F> {
	readonly fact: F;
	readonly source: string;
}

/** An index's name when the author writes none. The one owner: the whole-set name check reads it too. */
export function defaultIndexName(tableName: string, columns: readonly string[]): string {
	return `${tableName}_${columns.join('_')}_idx`;
}

/** A column as a key in the default order. */
const columnKey = (column: string, prop: string): IndexKey => ({ on: { column, prop }, order: 'asc', nulls: null, opclass: null });

/** The index of one column in the default order (a field's `index: true`, a reference's key, the tenant column). */
export function columnIndex(name: string, column: { readonly column: string; readonly prop: string }): IndexFact {
	return { name, method: DEFAULT_INDEX_METHOD, keys: [columnKey(column.column, column.prop)], where: null };
}

/**
 * The columns whose own `index: true` prints nothing, because another index of the table already starts with them: the
 * tenant column (its index is the table's tenant index), and, where uniques carry no tenant column in front, a field that
 * is `unique: true` too (#511). Under a tenant the unique starts with the tenant column and can't serve a lookup on the
 * field alone, so the field's index stays. The one owner: what prints and what is checked for a shared name both read it.
 */
export function servedByAnotherIndex(
	fields: Iterable<readonly [string, { readonly unique?: boolean; readonly index?: boolean } | null | undefined]>,
	uniqueTenantColumn: string | null,
): Set<string> {
	if (uniqueTenantColumn !== null) return new Set([uniqueTenantColumn]);
	return new Set([...fields].filter(([name, field]) => name !== 'id' && field?.unique === true && field.index === true).map(([name]) => name));
}

/** Whether a table has a rule a caller's values can break: a `checks:` entry or a field's `min` / `max`. */
export function declaresValueRules(definition: {
	readonly checks?: readonly unknown[] | null;
	readonly fields?: Readonly<Record<string, { readonly min?: unknown; readonly max?: unknown } | null>> | null;
}): boolean {
	return (
		(definition.checks ?? []).length > 0 ||
		Object.values(definition.fields ?? {}).some((field) => field?.min !== undefined || field?.max !== undefined)
	);
}

const labelOf = (table: RuledTable, source: string) => `[codegen] '${table.entityName}' ${source}`;

/** The sentence a family child's column mistakes end with: the column may be on its base. */
const childNote = (table: RuledTable) =>
	table.baseName === null ? '' : ` This table holds only the child's own columns: a rule over the base's goes on '${table.baseName}'.`;

const columnList = (table: RuledTable) => table.columns.map((c) => c.name).join(', ');

/** An author's SQL over this table, tokenized. It must name at least one column of the table. */
export function tableSql(sql: string, table: RuledTable, label: string): PredicateSegment[] {
	let segments: PredicateSegment[];
	try {
		segments = tokenizePredicate(sql, new Map(table.columns.map((c) => [c.name.toLowerCase(), c.prop])));
	} catch (err) {
		throw new Error(`${label}: ${(err as Error).message}${childNote(table)}`);
	}
	if (!segments.some((s) => 'column' in s)) {
		throw new Error(
			`${label}: names no column of '${table.tableName}'. Write one unquoted, without the table in front. ` +
				`Columns: ${columnList(table)}.${childNote(table)}`,
		);
	}
	return segments;
}

/** `tenant: false` on a table with no tenant says nothing, so it is refused. */
export function requireTenant(table: RuledTable, label: string): void {
	if (table.tenantColumn !== null) return;
	throw new Error(`${label}: '${table.entityName}' is not tenant_scoped, so there is no tenant column to leave out: remove 'tenant: false'.`);
}

/** What a key covers: a column of the table, or an expression over its columns. */
export function keyTarget(key: { readonly field?: string; readonly expression?: string }, table: RuledTable, label: string): KeyTarget {
	if (key.expression !== undefined) {
		const expression = tableSql(key.expression, table, `${label} expression`);
		const [first, ...rest] = expression.filter((s) => 'column' in s || s.text.trim() !== '');
		if (first && 'column' in first && rest.length === 0) {
			throw new Error(`${label} expression: it is only a column. Write the column itself: ${first.column}.`);
		}
		return { expression };
	}
	const column = table.columns.find((c) => c.name === key.field);
	if (!column) {
		throw new Error(`${label}: '${key.field}' is not a column of '${table.tableName}'. Columns: ${columnList(table)}.${childNote(table)}`);
	}
	return { column: column.name, prop: column.prop };
}

const segmentText = (segments: readonly PredicateSegment[]) =>
	segments.map((s) => ('text' in s ? s.text : `"${s.column}"`)).join('');

/** What a key covers, as text: two targets are the same exactly when it is equal. */
export const targetText = (on: KeyTarget) => ('column' in on ? on.column : `(${segmentText(on.expression)})`);

/** A key as text: two keys are the same key exactly when it is equal. */
export function keyText(key: IndexKey): string {
	return [targetText(key.on), key.opclass, key.order === 'asc' ? null : key.order, key.nulls === null ? null : `nulls ${key.nulls}`]
		.filter((part) => part !== null)
		.join(' ');
}

/** What an index covers, apart from its name: two indexes with one text are one index declared twice. */
export function indexText(index: IndexFact): string {
	const where = index.where === null ? '' : ` where ${segmentText(index.where)}`;
	return `${index.method} (${index.keys.map(keyText).join(', ')})${where}`;
}

/**
 * The `indexes:` entries as facts, in declaration order.
 *
 * On a tenant-scoped entity an index whose method takes it gets the tenant column in front, because every scoped read
 * filters on it; `tenant: false` leaves it out. A default the author spelled out (`order: asc`, `using: btree`, the
 * NULLS order the database uses anyway) is dropped, so two spellings of one index are one fact.
 */
export function deriveIndexes(
	entries: readonly DeclaredIndex[],
	table: RuledTable,
	database: { readonly databaseName: string; readonly indexes: IndexSupport },
): Declared<IndexFact>[] {
	const { databaseName, indexes: support } = database;
	return entries.map((entry, i) => {
		const source = `indexes[${i}]`;
		const label = labelOf(table, source);
		const method = entry.using ?? DEFAULT_INDEX_METHOD;
		const row = rowFor(`${label} using`, INDEX_METHODS, method);
		if (!support.methods.includes(method)) {
			throw new Error(`${label}: ${databaseName} has no '${method}' index (it has ${support.methods.join(', ')}): remove 'using: ${method}'.`);
		}
		if (entry.tenant === false) requireTenant(table, label);
		if (entry.tenant === false && !row.tenantPrefix) {
			throw new Error(`${label}: a ${method} index never carries the tenant column: remove 'tenant: false'.`);
		}

		const authored = entry.fields.map((raw, k): IndexKey => {
			const key = typeof raw === 'string' ? { field: raw } : raw;
			const at = `${label} fields[${k}]`;
			if (key.nulls !== undefined && support.nulls === null) {
				throw new Error(`${at}: an index in ${databaseName} can't say where NULLs go: remove 'nulls'.`);
			}
			if (key.opclass !== undefined && !support.opclass) {
				throw new Error(`${at}: ${databaseName} has no operator classes: remove 'opclass'.`);
			}
			const order = key.order ?? 'asc';
			return {
				on: keyTarget(key, table, at),
				order,
				nulls: key.nulls === undefined || key.nulls === support.nulls?.[order] ? null : key.nulls,
				opclass: key.opclass ?? null,
			};
		});
		const names = authored.flatMap((k) => ('column' in k.on ? [k.on.column] : []));
		const repeated = names.find((name, k) => names.indexOf(name) !== k);
		if (repeated !== undefined) throw new Error(`${label}: '${repeated}' is listed twice.`);

		const tenant =
			row.tenantPrefix && entry.tenant !== false ? table.columns.find((c) => c.name === table.tenantColumn) : undefined;
		if (tenant && names.includes(tenant.name)) {
			throw new Error(
				`${label}: '${tenant.name}' is the tenant column, which is put in front automatically: remove it from fields, ` +
					`or write 'tenant: false' to place it yourself.`,
			);
		}
		const keys = tenant ? [columnKey(tenant.name, tenant.prop), ...authored] : authored;
		if (entry.name === undefined && names.length < authored.length) {
			throw new Error(`${label}: 'name' is required with an expression.`);
		}
		return {
			source,
			fact: {
				name: entry.name ?? defaultIndexName(table.tableName, tenant ? [tenant.name, ...names] : names),
				method,
				keys,
				where: entry.where === undefined ? null : tableSql(entry.where, table, `${label} where`),
			},
		};
	});
}

/** The `checks:` entries as facts, in declaration order. */
export function deriveChecks(entries: readonly DeclaredCheck[], table: RuledTable): Declared<CheckFact>[] {
	return entries.map((entry, i) => {
		const source = `checks[${i}]`;
		return { source, fact: { name: entry.name, expression: tableSql(entry.sql, table, `${labelOf(table, source)} sql`) } };
	});
}
