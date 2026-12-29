/**
 * What a declared unique becomes: one or two facts (IDENT-1). The one owner of when two empty values collide, for a
 * field's `unique: true`, a `unique_indexes:` entry and the `(provider, external_id)` identity alike:
 *
 *   Two empty values never collide, except that rows with no tenant count as one tenant; write
 *   `nulls_not_distinct: true` to make every empty value equal, or `false` to make none equal.
 *
 * On a `tenant_scoped` entity the tenant column comes first, and it can be NULL. NULLS NOT DISTINCT makes the rows with
 * no tenant one partition, but it covers every column of the rule, so it is right only when no other column can be NULL.
 * When one can (or the rule is partial, which no renderer can write NULLS NOT DISTINCT), the rule is a plain index per
 * tenant plus, if the tenant column can be NULL, the same index over the rows with no tenant. An expression counts as a
 * key that can be NULL (DDL-1): whether it is can't be read from the YAML, and no renderer can write one NULLS NOT
 * DISTINCT.
 *
 * **A unique is per person** (UNIQUE-1): on a `user_tracking` entity the person's column is the last key. It counts among
 * the columns that can be empty, and we never make such a rule NULLS NOT DISTINCT: only the author's
 * `nulls_not_distinct: true` does.
 *
 * **A soft-deleted row's value is free again** (UNIQUE-1): on a `soft_delete` entity `<deleted_at> IS NULL` is ANDed onto
 * the author's `where:`, so the rule is partial and covers the live rows alone ({@link liveOfRule}).
 *
 * A rule the author made global (`tenant: false`) is the same rule on an entity with no tenant, and its fact says so.
 *
 * Facts, never a target's text (ADR-047): a renderer writes each. Hygen-safe: reached from `entity-locals.js`.
 */

import type { ColumnFact } from '../tables/types.js';
import { type PredicateSegment, tokenizePredicate } from './predicate.js';
import type { KeyTarget, UniqueFact } from './types.js';

export type UniqueColumn = Pick<ColumnFact, 'name' | 'prop' | 'nullable'>;
/** One thing a rule lists: a column of the table, or an expression over its columns. */
type UniqueKey = UniqueColumn | { readonly expression: readonly PredicateSegment[] };

/** The names of the one or two constraints a rule becomes. */
export interface UniqueNames {
	readonly name: string;
	/** The index over the rows with no tenant, when there is one. */
	readonly noTenantName: string;
}

export interface UniqueRule {
	/** What the rule lists, in order; never the tenant column, which a `tenant_scoped` entity adds. */
	readonly keys: readonly UniqueKey[];
	/** The column that carries the row's tenant; `'global'` when the author left it out (`tenant: false`); `null` with no tenant. */
	readonly tenant: UniqueColumn | 'global' | null;
	/** The person's column when each person has their own values ({@link personOfRule}); `null` when the rule has none. */
	readonly person: UniqueColumn | null;
	/** The `where:` the author wrote, tokenized; `null` when they wrote none. */
	readonly where: readonly PredicateSegment[] | null;
	/** The entity's own `deleted_at` when the rule covers its live rows alone ({@link liveOfRule}); `null` when it covers all. */
	readonly live: UniqueColumn | null;
	/** `nulls_not_distinct:` as the author wrote it; `undefined` when they did not. */
	readonly nullsNotDistinct: boolean | undefined;
	readonly names: UniqueNames;
}

/**
 * The person a rule is per, or `null`: the rows' own `user_tracking` column, unless the rule says one value for everybody
 * (`user: false`, or `tenant: false`) or already lists the column, and is then left as written. The one decision, for the
 * printed uniques and for the names `validate-index-names.ts` reads.
 */
export function personOfRule(
	entry: {
		readonly fields: readonly (string | { readonly field?: string; readonly expression?: unknown })[];
		readonly tenant?: false;
		readonly user?: false;
	},
	userColumn: UniqueColumn | null,
): UniqueColumn | null {
	if (userColumn === null || entry.tenant === false || entry.user === false) return null;
	const listed = entry.fields.some((key) => (typeof key === 'string' ? key : key.field) === userColumn.name);
	return listed ? null : userColumn;
}

/**
 * The column that says a row is deleted, when a rule covers the live rows alone, or `null`: the entity's own `deleted_at`,
 * unless the rule keeps deleted rows' values (`after_delete: taken`, a `natural_key`) or its `where:` names the column
 * itself, so the author has decided. `deletedColumn` is `null` on a table with no `deleted_at`. The one decision, for the
 * printed uniques, the names `validate-index-names.ts` reads and the refusals.
 */
export function liveOfRule(
	entry: { readonly natural_key?: boolean; readonly after_delete?: 'taken'; readonly where?: string },
	deletedColumn: UniqueColumn | null,
): UniqueColumn | null {
	if (deletedColumn === null || entry.natural_key === true || entry.after_delete === 'taken') return null;
	return entry.where !== undefined && namesColumn(entry.where, deletedColumn) ? null : deletedColumn;
}

/** Whether raw SQL names the column, as a predicate's own tokenizer reads it. SQL it can't read names nothing: it is refused elsewhere. */
function namesColumn(sql: string, column: UniqueColumn): boolean {
	try {
		return tokenizePredicate(sql, new Map([[column.name, column.prop]])).some((segment) => 'column' in segment);
	} catch {
		return false;
	}
}

/** `<where> AND <deleted_at> IS NULL`, the author's predicate parenthesised. */
function amongLiveRows(where: UniqueRule['where'], live: UniqueColumn | null): UniqueRule['where'] {
	return live === null ? where : andIsNull(where, live);
}

/**
 * What an entry lists besides the tenant column, which goes in front of every rule. The column may be listed only as the
 * one field, which says one per tenant, as `unique: true` on it does: the list is then empty. Listed any other way it is
 * left in, and refused. Not beside `tenant: false`, and not as a `natural_key`, which an upsert matches by listed columns.
 */
export function keysBesideTenant<K extends string | { readonly field?: string; readonly expression?: string }>(
	entry: { readonly fields: readonly K[]; readonly tenant?: false; readonly natural_key?: boolean },
	tenantColumn: string | null,
): readonly K[] {
	const [only, ...rest] = entry.fields;
	const alone = only !== undefined && rest.length === 0 && (typeof only === 'string' ? only : only.field) === tenantColumn;
	return alone && entry.tenant !== false && entry.natural_key !== true ? [] : entry.fields;
}

/** What the index over the rows with no tenant adds to an author's own `name:`. */
export const NO_TENANT_SUFFIX = '_no_tenant';

/**
 * A rule's names: the author's `name:` when there is one, else `<table>_<columns>_uniq` with the tenant column first.
 * The index over the rows with no tenant is named as the rule would be on an unscoped entity.
 */
export function uniqueNames(
	table: string,
	columns: readonly string[],
	tenantColumn: string | null,
	authored: string | undefined,
): UniqueNames {
	if (authored !== undefined) return { name: authored, noTenantName: `${authored}${NO_TENANT_SUFFIX}` };
	const named = (cols: readonly string[]) => `${table}_${cols.join('_')}_uniq`;
	return { name: named(tenantColumn === null ? columns : [tenantColumn, ...columns]), noTenantName: named(columns) };
}

/** The names of the identity's unique (`external_id_tracking`). "tenant" names the concept, whatever the column is called. */
export function identityNames(table: string, tenantScoped: boolean): UniqueNames {
	const noTenantName = `uq_${table}_provider_external_id`;
	return { name: tenantScoped ? `uq_${table}_tenant_provider_external_id` : noTenantName, noTenantName };
}

/**
 * The name of a custom-field value table's unique (`eav_value_table`, UPSERT-1). It has one of its own because the default
 * one, with a tenant column, passes 63 bytes for `field_values`.
 */
export function eavValueNames(table: string): UniqueNames {
	return uniqueNames(table, [], null, `uq_${table}_current_value`);
}

/** `<where> AND <column> IS NULL`, the predicate so far parenthesised. */
function andIsNull(where: UniqueRule['where'], column: UniqueColumn): PredicateSegment[] {
	const isNull: PredicateSegment[] = [{ column: column.name, prop: column.prop }, { text: ' IS NULL' }];
	return where === null ? isNull : [{ text: '(' }, ...where, { text: ') AND ' }, ...isNull];
}

export function uniqueFactsOf(rule: UniqueRule): readonly UniqueFact[] {
	const { tenant, nullsNotDistinct, names } = rule;
	const where = amongLiveRows(rule.where, rule.live);
	const target = (key: UniqueKey): KeyTarget => ('expression' in key ? { expression: key.expression } : { column: key.name, prop: key.prop });
	const { person } = rule;
	const all = person === null ? rule.keys : [...rule.keys, person];
	const keys = all.map(target);
	const perTenant = tenant === null || tenant === 'global' ? null : tenant;
	const own: UniqueFact = {
		name: names.name,
		keys: perTenant === null ? keys : [target(perTenant), ...keys],
		where,
		nullsNotDistinct: nullsNotDistinct === true,
		referenced: false,
		person: person !== null,
		tenant: perTenant === null ? (tenant as 'global' | null) : 'each',
	};
	// The author's word is final; and with no tenant column, Postgres's own rule (NULLs are distinct) is the right one.
	if (nullsNotDistinct !== undefined || perTenant === null) return [own];
	if (person === null && where === null && all.every((key) => !('expression' in key) && !key.nullable)) return [{ ...own, nullsNotDistinct: true }];
	if (!perTenant.nullable) return [own];
	return [own, { ...own, name: names.noTenantName, keys, where: andIsNull(where, perTenant), tenant: 'none' }];
}
