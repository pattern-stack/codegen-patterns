/**
 * One name, one index or table (DDL-1). Postgres keeps the names of tables and indexes in one list per schema, so two
 * entities that name an index alike can't both be created: the second `CREATE INDEX` fails, far from the YAML. SQLite's
 * `IF NOT EXISTS` is worse, and skips the second without a word. Names within one table are checked where they are made
 * (`assertDistinctConstraints`); this runs over the whole parsed set, beside `validate-parts.ts`.
 *
 * It reads every plain index a table prints (`plainIndexesOf`) and every unique (`uniqueIndexesOf`: a field's
 * `unique: true`, a `unique_indexes:` entry, a custom-field value table's key and the identity, with the second index each
 * may need for the rows with no tenant). The names, and whether there are one or two, are asked of their owners (`declared.ts`, `uniques.ts`), and a test
 * holds both lists to the printed ones. The `unique(id, …)` another table's composite key points at is not read: its name
 * starts with this table's and `_id_`.
 *
 * Pure: it never throws and returns issues; the CLI surfaces them.
 */

import type { AnalysisIssue, ParsedEntity } from '../analyzer/types.js';
import { defaultIndexName, servedByAnotherIndex } from '../derived/constraints/declared.js';
import { DEFAULT_INDEX_METHOD, INDEX_METHODS } from '../derived/constraints/index-methods.js';
import { eavValueNames, identityNames, uniqueFactsOf, type UniqueNames, uniqueNames, type UniqueRule } from '../derived/constraints/uniques.js';
import { deriveVersionConstraints } from '../derived/constraints/versions.js';
import { getBehavior } from '../behaviors/index.js';
import { resolvedBehaviorNames } from '../patterns/implied-behaviors.js';
import { EAV_VALUE_KEY } from '../schema/eav.js';
import { isVersionOf } from '../schema/relationship-kinds.js';
import { memberTenantColumn } from '../schema/tenancy.js';
import { userColumnOf } from '../schema/user-column.js';

export interface ValidateIndexNamesOptions {
	/** The project's `tenancy.column`, resolved by the caller through `TenancyConfigSchema` (the one owner of the default). */
	tenancyColumn: string;
}

interface NamedIndex {
	readonly name: string;
	/** The YAML that made it. */
	readonly source: string;
}

/** The plain indexes an entity's table prints. `base` is the base of a family child, whose tenant column it carries. */
export function plainIndexesOf(entity: ParsedEntity, base: ParsedEntity | undefined, options: ValidateIndexNamesOptions): NamedIndex[] {
	const tenantColumn = memberTenantColumn(entity.tenantScoped, base?.tenantScoped, options.tenancyColumn);
	// `user_tracking` indexes the user column, whether the behavior added it or the YAML declares it (USER-1).
	const user = userColumnOf({ entity: { pattern: entity.pattern, patterns: entity.patterns }, behaviors: entity.behaviors });
	const fields = new Map([...entity.fields].map(([name, f]) => [name, name === user?.column ? { ...f, index: true } : f]));
	const served = servedByAnotherIndex(fields, tenantColumn);
	const ofColumn = (column: string, source: string): NamedIndex => ({ name: defaultIndexName(entity.table, [column]), source });
	const keys = new Map([...entity.relationships.values()].filter((r) => r.keyIsIndexed !== undefined).map((r) => [r.foreignKey, r]));

	return [
		...(tenantColumn === null ? [] : [ofColumn(tenantColumn, 'the tenant column')]),
		...[...keys.values()].filter((r) => (r.keyIsIndexed || r.foreignKey === user?.column) && !served.has(r.foreignKey)).map((r) => ofColumn(r.foreignKey, `the key of '${r.name}'`)),
		...(user === null || fields.has(user.column) || keys.has(user.column) ? [] : [ofColumn(user.column, 'user_tracking')]),
		...[...fields.values()]
			.filter((f) => f.index && !served.has(f.name) && !keys.has(f.name))
			.map((f) => ofColumn(f.name, `field '${f.name}' (index: true)`)),
		...entity.indexes.map((index, i): NamedIndex => {
			const prefixed = tenantColumn !== null && index.tenant !== false && INDEX_METHODS[index.using ?? DEFAULT_INDEX_METHOD].tenantPrefix;
			// An expression has no column to name, and then the author must write the name (the schema's rule).
			const columns = index.fields.flatMap((key) => (typeof key === 'string' ? [key] : key.field === undefined ? [] : [key.field]));
			return { name: index.name ?? defaultIndexName(entity.table, prefixed ? [tenantColumn, ...columns] : columns), source: `indexes[${i}]` };
		}),
	];
}

const behaviorsOf = (entity: ParsedEntity) => resolvedBehaviorNames(entity.behaviors, { pattern: entity.pattern, patterns: entity.patterns });

/** Whether a column of the entity's own table can be empty, whatever made it. */
function columnNullable(entity: ParsedEntity, column: string): boolean {
	if (column === 'id') return false;
	const relationships = [...entity.relationships.values()];
	// A key's field carries the relationship's own `nullable:` already (the loader's precedence).
	const field = entity.fields.get(column);
	if (field) return field.nullable;
	const key = relationships.find((r) => r.keyIsIndexed !== undefined && r.foreignKey === column);
	if (key) return key.nullable === true;
	const matching = relationships.filter((r) => r.match !== undefined && column in r.match);
	if (matching.length > 0) return matching.every((r) => r.nullable === true);
	const behaviors = behaviorsOf(entity);
	const made = behaviors.flatMap((b) => getBehavior(b)?.fields ?? []).find((f) => f.name === column);
	return made?.nullable ?? true;
}

/** The uniques an entity's table prints, one or two indexes each. `base` as in {@link plainIndexesOf}. */
export function uniqueIndexesOf(entity: ParsedEntity, base: ParsedEntity | undefined, options: ValidateIndexNamesOptions): NamedIndex[] {
	const tenantColumn = memberTenantColumn(entity.tenantScoped, base?.tenantScoped, options.tenancyColumn);
	const column = (name: string) => ({ name, prop: name, nullable: columnNullable(entity, name) });
	// A child's copy of its base's tenant column is NOT NULL; a column the behavior emits (no declaration) is nullable.
	const tenant = tenantColumn === null ? null : { ...column(tenantColumn), ...(base ? { nullable: false } : {}) };
	const named = (source: string, rule: Omit<UniqueRule, 'names'>, names: UniqueNames): NamedIndex[] =>
		uniqueFactsOf({ ...rule, names }).map((fact) => ({ name: fact.name, source }));

	const fields = [...entity.fields.values()].filter((f) => f.unique && f.name !== 'id');
	const behaviors = behaviorsOf(entity);
	const versionOf = [...entity.relationships.values()].find((r) => isVersionOf(r));
	return [
		// The ones `version_of` brings: a draft, a waiting and a live version at most, and each number once.
		...(versionOf === undefined
			? []
			: deriveVersionConstraints({ table: entity.table, owner: versionOf.target, key: { column: versionOf.foreignKey, prop: versionOf.foreignKey } }).uniques.map(
					({ fact }): NamedIndex => ({ name: fact.name, source: `relationships.${versionOf.name} (version_of)` }),
				)),
		...fields.flatMap((f) => {
			const columns = f.name === tenantColumn ? [] : [f.name];
			return named(
				`field '${f.name}' (unique: true)`,
				{ keys: columns.map(column), tenant, where: null, nullsNotDistinct: undefined },
				uniqueNames(entity.table, columns, tenantColumn, undefined),
			);
		}),
		...entity.uniqueIndexes.flatMap((entry, i) => {
			const isGlobal = entry.tenant === false;
			const columns = entry.fields.filter((key) => typeof key === 'string');
			return named(
				`unique_indexes[${i}]`,
				{
					keys: entry.fields.map((key) => (typeof key === 'string' ? column(key) : { expression: [] })),
					tenant: isGlobal ? 'global' : tenant,
					where: entry.where === undefined ? null : [],
					nullsNotDistinct: entry.nulls_not_distinct,
				},
				uniqueNames(entity.table, columns, isGlobal ? null : tenantColumn, entry.name),
			);
		}),
		...(entity.eavValueTable
			? named(
					'its custom-field key',
					{ keys: EAV_VALUE_KEY.map(column), tenant, where: null, nullsNotDistinct: undefined },
					eavValueNames(entity.table),
				)
			: []),
		...(behaviors.includes('external_id_tracking')
			? named(
					'its external id',
					{ keys: ['provider', 'external_id'].map((name) => ({ name, prop: name, nullable: true })), tenant, where: null, nullsNotDistinct: undefined },
					identityNames(entity.table, tenantColumn !== null),
				)
			: []),
	];
}

/**
 * The names custom fields take (FIELDS-1): the indexes of an entity's two value tables, and the unique a key of the
 * definitions and of the options.
 */
export function customFieldIndexesOf(entity: ParsedEntity, entities: readonly ParsedEntity[]): NamedIndex[] {
	const holdsOptions = entities.some((e) => e.definesCustomFields?.options === entity.name);
	return [
		...(entity.customFields?.indexes ?? []).map((name) => ({ name, source: 'custom_fields' })),
		...(entity.definesCustomFields || holdsOptions ? [{ name: `${entity.table}_key_uniq`, source: "a custom field's key" }] : []),
	];
}

export function validateIndexNames(entities: readonly ParsedEntity[], options: ValidateIndexNamesOptions): AnalysisIssue[] {
	const byName = new Map(entities.map((e) => [e.name, e]));
	const tables = new Map(entities.flatMap((e) => [e.table, ...(e.customFields?.tables ?? [])].map((table) => [table, e] as const)));
	const seen = new Map<string, NamedIndex & { entity: ParsedEntity }>();
	const issues: AnalysisIssue[] = [];
	const refuse = (entity: ParsedEntity, message: string) =>
		issues.push({ severity: 'error', type: 'index_name_collision', entity: entity.name, message, path: entity.sourcePath });

	for (const entity of entities) {
		const base = entity.inherits ? byName.get(entity.inherits.base) : undefined;
		for (const index of [...plainIndexesOf(entity, base, options), ...uniqueIndexesOf(entity, base, options), ...customFieldIndexesOf(entity, entities)]) {
			const table = tables.get(index.name);
			if (table) {
				refuse(
					entity,
					`'${entity.name}' (${index.source}) names an index '${index.name}', which is the table of '${table.name}'. ` +
						`A database has one list of names for its tables and indexes: give the index another name.`,
				);
			}
			const first = seen.get(index.name);
			if (first === undefined) seen.set(index.name, { ...index, entity });
			else if (first.entity !== entity) {
				refuse(
					entity,
					`'${first.entity.name}' (${first.source}) and '${entity.name}' (${index.source}) both name an index '${index.name}'. ` +
						`A database has one list of index names for all its tables: give one of them another name.`,
				);
			}
		}
	}
	return issues;
}
