/**
 * One name, one index or table (DDL-1). Postgres keeps the names of tables and indexes in one list per schema, so two
 * entities that name an index alike can't both be created: the second `CREATE INDEX` fails, far from the YAML. SQLite's
 * `IF NOT EXISTS` is worse, and skips the second without a word. Names within one table are checked where they are made
 * (`assertDistinctConstraints`); this runs over the whole parsed set, beside `validate-parts.ts`.
 *
 * It reads every plain index a table prints (`plainIndexesOf`) and every unique (`uniqueIndexesOf`: a field's
 * `unique: true`, a `unique_indexes:` entry, a custom-field value table's key and the identity, with the second index each
 * may need for the rows with no tenant), and the unique of a custom field's key (`customFieldKeysOf`). The names, and
 * whether there are one or two, are asked of their owners (`declared.ts`, `uniques.ts`, `custom-fields.ts`), and a test
 * holds the lists to the printed ones. The `unique(id, …)` another table's composite key points at is not read: its name
 * starts with this table's and `_id_`.
 *
 * Pure: it never throws and returns issues; the CLI surfaces them.
 */

import type { AnalysisIssue, ParsedEntity } from '../analyzer/types.js';
import { defaultIndexName, type LookupIndex, lookupIndexOf, lookupOn, type Reference, referencesToIndex, servedByAnotherIndex, tenantIndexColumns } from '../derived/constraints/declared.js';
import { DEFAULT_INDEX_METHOD, INDEX_METHODS } from '../derived/constraints/index-methods.js';
import { deriveEntityKeys, keyColumnNullable, type KeyContext } from '../derived/constraints/keys.js';
import { eavValueNames, identityNames, keysBesideTenant, liveOfRule, personOfRule, type UniqueColumn, uniqueFactsOf, type UniqueNames, uniqueNames, type UniqueRule } from '../derived/constraints/uniques.js';
import { deriveVersionConstraints } from '../derived/constraints/versions.js';
import { customFieldKeyUniques } from '../derived/tables/custom-fields.js';
import { getBehavior } from '../behaviors/index.js';
import { resolvedBehaviorNames } from '../patterns/implied-behaviors.js';
import { EAV_VALUE_KEY } from '../schema/eav.js';
import { holdsKey, isVersionOf } from '../schema/relationship-kinds.js';
import { memberTenantColumn } from '../schema/tenancy.js';
import { keyDefinition, keySetOf } from './validate-inheritance.js';
import { userColumnOf } from '../schema/user-column.js';

export interface ValidateIndexNamesOptions {
	/** The project's `tenancy.column`, resolved by the caller through `TenancyConfigSchema` (the one owner of the default). */
	tenancyColumn: string;
	/** The row of the project's `target:` (`targetPairRow`): which uniques serve a key, and the tenant's index, are the database's. */
	target: { readonly uniqueWithEqualEmptiesKeepsColumns: boolean; readonly printsLists: boolean };
}

interface NamedIndex {
	readonly name: string;
	/** The YAML that made it. */
	readonly source: string;
	/** What it serves; a lookup reads its columns in order. */
	readonly lookup: LookupIndex;
}

/** The plain indexes an entity's table prints. `base` is the base of a family child, whose tenant column it carries. */
export function plainIndexesOf(entity: ParsedEntity, base: ParsedEntity | undefined, options: ValidateIndexNamesOptions & { entities: readonly ParsedEntity[] }): NamedIndex[] {
	const tables = new Set(options.entities.map((e) => e.table));
	const tenantColumn = memberTenantColumn(entity.tenantScoped, base?.tenantScoped, options.tenancyColumn);
	// `user_tracking` indexes the user column, whether the behavior added it or the YAML declares it (USER-1).
	const user = userColumnOf({ entity: { pattern: entity.pattern, patterns: entity.patterns }, behaviors: entity.behaviors });
	const fields = new Map([...entity.fields].map(([name, f]) => [name, name === user?.column ? { ...f, index: true } : f]));
	// A field's `unique: true` on a soft_delete entity covers the live rows alone, so it serves no lookup (UNIQUE-1).
	const partialUniques = new Set(deletedColumnOf(entity) === null ? [] : [...fields].filter(([, f]) => f.unique).map(([name]) => name));
	const served = servedByAnotherIndex(fields, tenantColumn, partialUniques);
	const ofColumn = (column: string, source: string): NamedIndex => ({ name: defaultIndexName(entity.table, [column]), source, lookup: lookupOn([column]) });
	const keys = new Map([...entity.relationships.values()].filter((r) => holdsKey(r)).map((r) => [r.foreignKey, r]));
	const indexOf = (column: string) => {
		const field = fields.get(column);
		return column === user?.column || field?.index ? true : field?.noIndex ? false : undefined;
	};
	const declared = entity.indexes.map((index, i): NamedIndex => {
		const prefixed = tenantColumn !== null && index.tenant !== false && INDEX_METHODS[index.using ?? DEFAULT_INDEX_METHOD].tenantPrefix;
		const own = index.fields.map((key) => (typeof key === 'string' ? key : (key.field ?? null)));
		// An expression has no column to name, and then the author must write the name (the schema's rule).
		const columns = prefixed ? [tenantColumn, ...own] : own;
		return { name: index.name ?? defaultIndexName(entity.table, columns.filter((c) => c !== null)), source: `indexes[${i}]`, lookup: { columns, where: index.where ?? null, method: index.using ?? DEFAULT_INDEX_METHOD } };
	});
	// The columns each key carries: the reference, its `match:`, and the tenant where both ends have one (KEY-1).
	const carried = new Map(deriveEntityKeys(keyDefinition(entity), keySetOf(options.entities, options.tenancyColumn)).map((key) => [key.relationship, key.beside.map(([local]) => local)]));
	const references: Reference[] = [
		...[...keys.values()].filter((r) => !served.has(r.foreignKey)).map((r) => ({
			column: r.foreignKey,
			keyColumns: [r.foreignKey, ...(carried.get(r.name) ?? [])],
			source: `the key of '${r.name}'`,
		})),
		...[...fields.values()]
			.filter((f) => f.foreignKey !== undefined && tables.has(f.foreignKey.table) && !f.index && !keys.has(f.name))
			.map((f) => ({ column: f.name, keyColumns: [f.name], source: `field '${f.name}' (foreign_key)` })),
	].map((r) => ({ ...r, prop: r.column, index: indexOf(r.column) }));
	// A family child's `created_at` and `deleted_at` are on its base: its tenant index is the tenant alone.
	const own = entity.inherits ? [] : behaviorsOf(entity);
	const tenantColumns =
		tenantColumn === null
			? []
			: tenantIndexColumns(
					{ column: tenantColumn, prop: tenantColumn },
					{ timestamps: own.includes('timestamps'), softDelete: own.includes('soft_delete') },
					options.target,
				).map((c) => c.column);
	const tenant: NamedIndex[] =
		tenantColumn === null
			? []
			: [{ name: defaultIndexName(entity.table, [tenantColumn]), source: 'the tenant column', lookup: lookupOn(tenantColumns) }];
	const others = [...tenant, ...declared, ...uniqueIndexesOf(entity, base, options), ...customFieldKeysOf(entity, base, options)].map((i) => i.lookup);

	return [
		...tenant,
		...referencesToIndex(references, others, tenantColumn).map((r) => ofColumn(r.column, r.source)),
		...(user === null || fields.has(user.column) || keys.has(user.column) ? [] : [ofColumn(user.column, 'user_tracking')]),
		...[...fields.values()]
			.filter((f) => f.index && !served.has(f.name) && !keys.has(f.name))
			.map((f) => ofColumn(f.name, `field '${f.name}' (index: true)`)),
		...declared,
	];
}

const behaviorsOf = (entity: ParsedEntity) => resolvedBehaviorNames(entity.behaviors, { pattern: entity.pattern, patterns: entity.patterns });

/** The `deleted_at` of the entity's own table, or `null`: a family child's is its base's (UNIQUE-1). */
const deletedColumnOf = (entity: ParsedEntity): UniqueColumn | null =>
	!entity.inherits && behaviorsOf(entity).includes('soft_delete') ? { name: 'deleted_at', prop: 'deletedAt', nullable: true } : null;

/**
 * Whether a column of the entity's own table can be empty, whatever made it. A field, a key, the tenant column and a column a
 * `match:` derives are the key derivation's to say (KEY-1: a tenant column nobody declares is NOT NULL); a behavior's is its own.
 */
function columnNullable(entity: ParsedEntity, column: string, set: KeyContext): boolean {
	if (column === 'id') return false;
	const made = behaviorsOf(entity).flatMap((b) => getBehavior(b)?.fields ?? []).find((f) => f.name === column);
	if (made !== undefined && !entity.fields.has(column)) return made.nullable ?? true;
	return keyColumnNullable(keyDefinition(entity), column, set);
}

/** The uniques an entity's table prints, one or two indexes each. `base` as in {@link plainIndexesOf}. */
export function uniqueIndexesOf(entity: ParsedEntity, base: ParsedEntity | undefined, options: ValidateIndexNamesOptions): NamedIndex[] {
	const tenantColumn = memberTenantColumn(entity.tenantScoped, base?.tenantScoped, options.tenancyColumn);
	const set = keySetOf(base ? [entity, base] : [entity], options.tenancyColumn);
	const column = (name: string) => ({ name, prop: name, nullable: columnNullable(entity, name, set) });
	const tenant = tenantColumn === null ? null : column(tenantColumn);
	const user = userColumnOf({ entity: { pattern: entity.pattern, patterns: entity.patterns }, behaviors: entity.behaviors });
	const person = user === null ? null : column(user.column);
	const deleted = deletedColumnOf(entity);
	const named = (source: string, rule: Omit<UniqueRule, 'names'>, names: UniqueNames): NamedIndex[] =>
		uniqueFactsOf({ ...rule, names }).map((fact) => ({ name: fact.name, source, lookup: lookupIndexOf(fact, options.target) }));

	const fields = [...entity.fields.values()].filter((f) => f.unique && f.name !== 'id');
	const behaviors = behaviorsOf(entity);
	const versionOf = [...entity.relationships.values()].find((r) => isVersionOf(r));
	return [
		// The ones `version_of` brings: a draft, a waiting and a live version at most, and each number once.
		...(versionOf === undefined
			? []
			: deriveVersionConstraints({ table: entity.table, owner: versionOf.target, key: { column: versionOf.foreignKey, prop: versionOf.foreignKey } }).uniques.map(
					({ fact }): NamedIndex => ({ name: fact.name, source: `relationships.${versionOf.name} (version_of)`, lookup: lookupIndexOf(fact, options.target) }),
				)),
		...fields.flatMap((f) => {
			const columns = f.name === tenantColumn ? [] : [f.name];
			return named(
				`field '${f.name}' (unique: true)`,
				{ keys: columns.map(column), tenant, person: personOfRule({ fields: [f.name] }, person), live: liveOfRule({}, deleted), where: null, nullsNotDistinct: undefined },
				uniqueNames(entity.table, columns, tenantColumn, undefined),
			);
		}),
		...entity.uniqueIndexes.flatMap((entry, i) => {
			const isGlobal = entry.tenant === false;
			const listed = keysBesideTenant(entry, tenantColumn);
			const columns = listed.filter((key) => typeof key === 'string');
			return named(
				`unique_indexes[${i}]`,
				{
					keys: listed.map((key) => (typeof key === 'string' ? column(key) : { expression: [] })),
					tenant: isGlobal ? 'global' : tenant,
					person: personOfRule(entry, person),
					live: liveOfRule(entry, deleted),
					where: entry.where === undefined ? null : [{ text: entry.where }],
					nullsNotDistinct: entry.nulls_not_distinct,
				},
				uniqueNames(entity.table, columns, isGlobal ? null : tenantColumn, entry.name),
			);
		}),
		...(entity.eavValueTable
			? named(
					'its custom-field key',
					{ keys: EAV_VALUE_KEY.map(column), tenant, person: null, live: null, where: null, nullsNotDistinct: undefined },
					eavValueNames(entity.table),
				)
			: []),
		...(behaviors.includes('external_id_tracking')
			? named(
					'its external id',
					{ keys: ['provider', 'external_id'].map((name) => ({ name, prop: name, nullable: true })), tenant, person: null, live: null, where: null, nullsNotDistinct: undefined },
					identityNames(entity.table, tenantColumn !== null),
				)
			: []),
	];
}

/** The unique a key of the custom fields' definitions, or of their options, brings to its table (FIELDS-1). */
export function customFieldKeysOf(entity: ParsedEntity, base: ParsedEntity | undefined, options: ValidateIndexNamesOptions & { entities: readonly ParsedEntity[] }): NamedIndex[] {
	const holdsOptions = options.entities.some((e) => e.definesCustomFields?.options === entity.name);
	if (!entity.definesCustomFields && !holdsOptions) return [];
	const tenantColumn = memberTenantColumn(entity.tenantScoped, base?.tenantScoped, options.tenancyColumn);
	return customFieldKeyUniques(entity.table, tenantColumn, holdsOptions ? 'options' : 'definitions').map((fact) => ({
		name: fact.name,
		source: "a custom field's key",
		lookup: lookupIndexOf(fact, options.target),
	}));
}

export function validateIndexNames(entities: readonly ParsedEntity[], options: ValidateIndexNamesOptions): AnalysisIssue[] {
	const byName = new Map(entities.map((e) => [e.name, e]));
	const tables = new Map(entities.flatMap((e) => [e.table, ...(e.customFields?.tables ?? [])].map((table) => [table, e] as const)));
	const seen = new Map<string, Omit<NamedIndex, 'lookup'> & { entity: ParsedEntity }>();
	const issues: AnalysisIssue[] = [];
	const refuse = (entity: ParsedEntity, message: string) =>
		issues.push({ severity: 'error', type: 'index_name_collision', entity: entity.name, message, path: entity.sourcePath });

	for (const entity of entities) {
		const base = entity.inherits ? byName.get(entity.inherits.base) : undefined;
		let named: Array<Omit<NamedIndex, 'lookup'>>;
		try {
			named = [
				...plainIndexesOf(entity, base, { ...options, entities }),
				...uniqueIndexesOf(entity, base, options),
				...customFieldKeysOf(entity, base, { ...options, entities }),
				// An entity's custom values are two tables of their own, whose indexes serve nothing in this one.
				...(entity.customFields?.indexes ?? []).map((name) => ({ name, source: 'custom_fields' })),
			];
		} catch {
			// Its tenant column can't be resolved: `validateTenancy` says why.
			continue;
		}
		for (const index of named) {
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
