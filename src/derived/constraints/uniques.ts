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
 * tenant plus, if the tenant column can be NULL, the same index over the rows with no tenant.
 *
 * Facts, never a target's text (ADR-047): a renderer writes each. Hygen-safe: reached from `entity-locals.js`; its
 * imports are types.
 */

import type { ColumnFact } from '../tables/types.js';
import type { PredicateSegment } from './predicate.js';
import type { UniqueFact } from './types.js';

type UniqueColumn = Pick<ColumnFact, 'name' | 'prop' | 'nullable'>;

/** The names of the one or two constraints a rule becomes. */
export interface UniqueNames {
	readonly name: string;
	/** The index over the rows with no tenant, when there is one. */
	readonly noTenantName: string;
}

export interface UniqueRule {
	/** The columns the rule lists, in order; never the tenant column, which a `tenant_scoped` entity adds. */
	readonly columns: readonly UniqueColumn[];
	/** The tenant column of a `tenant_scoped` entity; `null` on any other. */
	readonly tenant: UniqueColumn | null;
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

/** `<where> AND <tenant> IS NULL`, the author's predicate parenthesised. */
function amongRowsWithNoTenant(where: UniqueRule['where'], tenant: UniqueColumn): PredicateSegment[] {
	const noTenant: PredicateSegment[] = [{ column: tenant.name, prop: tenant.prop }, { text: ' IS NULL' }];
	return where === null ? noTenant : [{ text: '(' }, ...where, { text: ') AND ' }, ...noTenant];
}

export function uniqueFactsOf(rule: UniqueRule): readonly UniqueFact[] {
	const { columns, tenant, where, nullsNotDistinct, names } = rule;
	const props = columns.map((c) => c.prop);
	const own: UniqueFact = {
		name: names.name,
		props: tenant === null ? props : [tenant.prop, ...props],
		where,
		nullsNotDistinct: nullsNotDistinct === true,
		referenced: false,
		tenant: tenant === null ? null : 'each',
	};
	// The author's word is final; and with no tenant column, Postgres's own rule (NULLs are distinct) is the right one.
	if (nullsNotDistinct !== undefined || tenant === null) return [own];
	if (where === null && columns.every((c) => !c.nullable)) return [{ ...own, nullsNotDistinct: true }];
	if (!tenant.nullable) return [own];
	return [own, { ...own, name: names.noTenantName, props, where: amongRowsWithNoTenant(where, tenant), tenant: 'none' }];
}
