/**
 * One name, one index or table (DDL-1). Postgres keeps the names of tables and indexes in one list per schema, so two
 * entities that name an index alike can't both be created: the second `CREATE INDEX` fails, far from the YAML. SQLite's
 * `IF NOT EXISTS` is worse, and skips the second without a word. Names within one table are checked where they are made
 * (`assertDistinctConstraints`); this runs over the whole parsed set, beside `validate-parts.ts`.
 *
 * It reads every plain index a table prints (`plainIndexesOf`, held to the printed ones by its test) and every name written
 * on a `unique_indexes:` entry. A unique's default name starts with its table and ends in `_uniq`, and is not read here.
 *
 * Pure: it never throws and returns issues; the CLI surfaces them.
 */

import type { AnalysisIssue, ParsedEntity } from '../analyzer/types.js';
import { defaultIndexName, servedByAnotherIndex } from '../derived/constraints/declared.js';
import { DEFAULT_INDEX_METHOD, INDEX_METHODS } from '../derived/constraints/index-methods.js';
import { memberTenantColumn, tenantColumnName } from '../schema/tenancy.js';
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
	const served = servedByAnotherIndex(fields, tenantColumnName(entity.tenantScoped, options.tenancyColumn));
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

export function validateIndexNames(entities: readonly ParsedEntity[], options: ValidateIndexNamesOptions): AnalysisIssue[] {
	const byName = new Map(entities.map((e) => [e.name, e]));
	const tables = new Map(entities.map((e) => [e.table, e]));
	const seen = new Map<string, NamedIndex & { entity: ParsedEntity }>();
	const issues: AnalysisIssue[] = [];
	const refuse = (entity: ParsedEntity, message: string) =>
		issues.push({ severity: 'error', type: 'index_name_collision', entity: entity.name, message, path: entity.sourcePath });

	for (const entity of entities) {
		const written = entity.uniqueIndexes.flatMap((u, i) => (u.name === undefined ? [] : [{ name: u.name, source: `unique_indexes[${i}]` }]));
		const base = entity.inherits ? byName.get(entity.inherits.base) : undefined;
		for (const index of [...plainIndexesOf(entity, base, options), ...written]) {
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
