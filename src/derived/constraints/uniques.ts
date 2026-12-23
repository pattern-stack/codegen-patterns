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
 * A rule the author made global (`tenant: false`) is the same rule on an entity with no tenant, and its fact says so.
 *
 * Facts, never a target's text (ADR-047): a renderer writes each. Hygen-safe: reached from `entity-locals.js`; its
 * imports are types.
 */

import type { ColumnFact } from '../tables/types.js';
import type { PredicateSegment } from './predicate.js';
import type { KeyTarget, UniqueFact } from './types.js';

type UniqueColumn = Pick<ColumnFact, 'name' | 'prop' | 'nullable'>;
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
	/** The `where:` of a partial rule, tokenized; `null` when it covers every row. */
	readonly where: readonly PredicateSegment[] | null;
	/** `nulls_not_distinct:` as the author wrote it; `undefined` when they did not. */
	readonly nullsNotDistinct: boolean | undefined;
	readonly names: UniqueNames;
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

/** `<where> AND <tenant> IS NULL`, the author's predicate parenthesised. */
function amongRowsWithNoTenant(where: UniqueRule['where'], tenant: UniqueColumn): PredicateSegment[] {
	const noTenant: PredicateSegment[] = [{ column: tenant.name, prop: tenant.prop }, { text: ' IS NULL' }];
	return where === null ? noTenant : [{ text: '(' }, ...where, { text: ') AND ' }, ...noTenant];
}

export function uniqueFactsOf(rule: UniqueRule): readonly UniqueFact[] {
	const { tenant, where, nullsNotDistinct, names } = rule;
	const target = (key: UniqueKey): KeyTarget => ('expression' in key ? { expression: key.expression } : { column: key.name, prop: key.prop });
	const keys = rule.keys.map(target);
	const perTenant = tenant === null || tenant === 'global' ? null : tenant;
	const own: UniqueFact = {
		name: names.name,
		keys: perTenant === null ? keys : [target(perTenant), ...keys],
		where,
		nullsNotDistinct: nullsNotDistinct === true,
		referenced: false,
		tenant: perTenant === null ? (tenant as 'global' | null) : 'each',
	};
	// The author's word is final; and with no tenant column, Postgres's own rule (NULLs are distinct) is the right one.
	if (nullsNotDistinct !== undefined || perTenant === null) return [own];
	if (where === null && rule.keys.every((key) => !('expression' in key) && !key.nullable)) return [{ ...own, nullsNotDistinct: true }];
	if (!perTenant.nullable) return [own];
	return [own, { ...own, name: names.noTenantName, keys, where: amongRowsWithNoTenant(where, perTenant), tenant: 'none' }];
}
