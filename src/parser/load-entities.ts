/**
 * Entity Loader
 *
 * Loads and parses all YAML entity files from a directory.
 * Reuses existing yaml-loader and entity-definition schema from codegen.
 */

import { writesDisabledBy } from '../derived/api/entity.js';
import { sqlTableName } from '../config/table-naming.js';
import { existsSync } from 'node:fs';
import { basename, dirname, relative, resolve } from 'node:path';
import { listEntityYamls } from '../utils/find-yaml-files';
import {
	loadEntityFromYaml,
	type LoadResult,
	type LoadError,
} from '../utils/yaml-loader';
import type {
	ParsedEntity,
	ParsedEvent,
	ParsedField,
	ParsedProviderIntegration,
	ParsedQuery,
	ParsedSearchQuery,
	ParsedRelationship,
	ParsedIntegration,
	AnalysisIssue,
} from '../analyzer/types';
import type { FieldDefinition } from '../schema/entity-definition.schema';
import { deriveRoleRelationships, roleForeignKey } from '../roles/derive';
import { choicesWithChildren, inheritsOf, matchPairsOf } from '../schema/inheritance';
import { referencesOf, withCustomFieldColumns } from '../schema/custom-fields';
import { customFieldIndexNames, customFieldTableNames } from '../derived/tables/custom-fields.js';
import { fieldColumnNullable, foreignKeyColumnNullable } from '../schema/field-nullability';
import { holdsKey, onDeleteOf } from '../schema/relationship-kinds.js';

/**
 * Map the YAML `ui_*` keys onto `ParsedField.ui`. Carries the full UI-hint
 * surface (label/type/importance/group/sortable/filterable/
 * visible/placeholder/help/format) plus key-field curation
 * (`ui_key_field` / `ui_key_field_order`, ADR-040).
 */
function parseUiMetadata(fieldDef: FieldDefinition): ParsedField['ui'] {
	return {
		label: fieldDef.ui_label,
		type: fieldDef.ui_type,
		importance: fieldDef.ui_importance,
		group: fieldDef.ui_group,
		sortable: fieldDef.ui_sortable,
		filterable: fieldDef.ui_filterable,
		visible: fieldDef.ui_visible,
		placeholder: fieldDef.ui_placeholder,
		help: fieldDef.ui_help,
		format: fieldDef.ui_format,
		keyField: fieldDef.ui_key_field,
		keyFieldOrder: fieldDef.ui_key_field_order,
	};
}

/**
 * Map the YAML analytics field tags onto `ParsedField.analytics` (SEM-1).
 *
 * The object is always returned (never `undefined`) so downstream emitters
 * read one shape. `type` / `column` / `hasDeclaredDomain` are deliberately
 * absent — they are derived at emit time, not declared.
 */
function parseAnalyticsMetadata(fieldDef: FieldDefinition): ParsedField['analytics'] {
	return {
		role: fieldDef.role,
		agg: fieldDef.agg,
		aggs: fieldDef.aggs,
		additivity: fieldDef.additivity,
		time: fieldDef.time,
	};
}

export interface LoadEntitiesResult {
	entities: ParsedEntity[];
	issues: AnalysisIssue[];
}

/**
 * Transform a loaded entity definition into a ParsedEntity
 */
export function transformToEntity(result: LoadResult, tablePrefix: string): ParsedEntity {
	const { definition, filePath } = result;

	// Search queries use a different shape (name/filters/search). The by-column
	// variant maps to ParsedQuery here; the search variant is carried below as
	// `searchQueries` (RFC-0006 R7 reads it).
	const queries: ParsedQuery[] | undefined = definition.queries
		?.filter((q): q is Extract<typeof q, { by: unknown }> => 'by' in q)
		.map((q) => ({
			by: q.by,
			unique: q.unique,
			select: q.select,
			order: q.order,
			limit: q.limit,
			via: q.via,
		}));

	const searchQueries: ParsedSearchQuery[] = (definition.queries ?? [])
		.filter((q): q is Extract<typeof q, { name: 'search' }> => 'name' in q)
		.map((q) => ({ filters: q.filters, ...(q.search !== undefined ? { search: q.search } : {}) }));

	const entity: ParsedEntity = {
		name: definition.entity.name,
		plural: definition.entity.plural,
		table: sqlTableName(definition.entity, tablePrefix),
		pattern: definition.entity.pattern,
		patterns: definition.entity.patterns,
		patternConfig: definition.entity.config,
		fields: new Map(),
		relationships: new Map(),
		behaviors: definition.behaviors.map((b) => (typeof b === 'string' ? b : b.name)),
		tenantScoped: definition.tenant_scoped,
		...(definition.entity.context ? { context: definition.entity.context } : {}),
		...(definition.entity.surface ? { surface: definition.entity.surface } : {}),
		uniqueIndexes: (definition.unique_indexes ?? []).map((ui) => ({
			...ui,
			// The schema refuses a key that is neither a name nor an expression.
			fields: ui.fields.map((key) => (typeof key === 'string' ? key : { expression: key.expression! })),
		})),
		indexes: definition.indexes ?? [],
		queries,
		sourcePath: filePath,
	};
	if (searchQueries.length > 0) entity.searchQueries = searchQueries;
	if (definition.entity.sync !== undefined) entity.sync = definition.entity.sync;
	// RFC-0006 keys — carried so cross-entity validation, and S3's relation graph,
	// read the parsed model rather than re-reading the YAML.
	const inherits = inheritsOf(definition);
	if (inherits !== null) entity.inherits = inherits;
	if (definition.discriminator !== undefined) entity.discriminator = definition.discriminator;
	if (definition.seen_through !== undefined) entity.seenThrough = definition.seen_through;
	if (definition.eav_value_table) entity.eavValueTable = true;
	if (definition.custom_fields !== undefined) {
		const references = referencesOf(definition.custom_fields);
		const names = customFieldTableNames(definition.entity, tablePrefix);
		entity.customFields = {
			references,
			tables: [names.values.name, names.choices.name],
			indexes: customFieldIndexNames(definition.entity, references, tablePrefix),
		};
	}
	if (definition.defines_custom_fields !== undefined) entity.definesCustomFields = definition.defines_custom_fields;
	if (definition.eav || definition.eav_value_table) entity.eav = true;

	// Parse fields
	for (const [name, fieldDef] of Object.entries(definition.fields)) {
		const field: ParsedField = {
			name,
			type: fieldDef.type,
			required: fieldDef.required ?? false,
			nullable: fieldColumnNullable(fieldDef),
			...(fieldDef.required !== true && fieldDef.nullable === undefined ? { nullabilityUndeclared: true as const } : {}),
			unique: fieldDef.unique ?? false,
			index: fieldDef.index ?? false,
			...(fieldDef.index === false ? { noIndex: true as const } : {}),
			foreignKey: fieldDef.foreign_key ? parseForeignKey(fieldDef.foreign_key) : undefined,
			choices: fieldDef.choices,
			choicesFrom: fieldDef.choices_from,
			default: fieldDef.default,
			choicesOf: fieldDef.choices_of,
			...(fieldDef.children_add_choices ? { childrenAddChoices: true } : {}),
			constraints: {
				minLength: fieldDef.min_length,
				maxLength: fieldDef.max_length,
				min: fieldDef.min,
				max: fieldDef.max,
			},
			ui: parseUiMetadata(fieldDef),
			analytics: parseAnalyticsMetadata(fieldDef),
		};
		entity.fields.set(name, field);
	}

	// Parse relationships
	if (definition.relationships) {
		for (const [name, relDef] of Object.entries(definition.relationships)) {
			const relationship: ParsedRelationship = {
				name,
				type: relDef.type,
				target: relDef.target,
				foreignKey: relDef.foreign_key,
				inverse: relDef.inverse,
				through: relDef.through,
				resolved: false,
				nullable: relDef.nullable,
				onDelete: onDeleteOf(relDef) ?? undefined,
				...(holdsKey(relDef) && relDef.on_delete !== undefined ? { onDeleteWritten: true as const } : {}),
				...(relDef.match !== undefined ? { match: Object.fromEntries(matchPairsOf(relDef)) } : {}),
				...(relDef.cross_tenant !== undefined ? { crossTenant: relDef.cross_tenant } : {}),
			};
			entity.relationships.set(name, relationship);
		}
	}

	// Parse roles (CAP-2) and merge the `cardinality: one` ones into
	// `relationships` as derived `belongs_to` edges, keyed by role name.
	//
	// The merge is the point: graph building, `resolveReferences`, the relations
	// manifest and every later consumer see a role as the edge it is, without
	// any of them learning a second vocabulary. `role` marks where it came from
	// for the consumers that do care (CAP-3, the semantic model).
	if (definition.roles) {
		entity.roles = new Map();
		const derivedRelationships = deriveRoleRelationships(definition.roles);

		for (const [name, roleDef] of Object.entries(definition.roles)) {
			if (roleDef.cardinality === 'many') {
				// RolesSchema's superRefine rejects a many-role without `via:`, so
				// this only fires if that rule is ever removed.
				if (roleDef.via === undefined) {
					throw new Error(`role '${name}': cardinality many without via (schema invariant broken)`);
				}
				entity.roles.set(name, {
					name,
					target: roleDef.target,
					cardinality: 'many',
					via: roleDef.via,
				});
				continue;
			}
			entity.roles.set(name, {
				name,
				target: roleDef.target,
				cardinality: 'one',
				column: roleDef.column,
				nullable: roleDef.nullable,
				onDelete: roleDef.on_delete,
				foreignKey: roleForeignKey(name, roleDef.target, roleDef.column),
			});
		}

		for (const [name, derived] of Object.entries(derivedRelationships)) {
			entity.relationships.set(name, {
				name,
				type: derived.type,
				target: derived.target,
				foreignKey: derived.foreign_key,
				resolved: false,
				nullable: derived.nullable,
				onDelete: derived.on_delete,
				...(definition.roles[name]?.on_delete !== undefined ? { onDeleteWritten: true as const } : {}),
				...(derived.cross_tenant !== undefined ? { crossTenant: derived.cross_tenant } : {}),
				role: name,
			});
		}
	}

	// A `belongs_to`'s FK column is the field's column, but an explicit
	// `nullable:` on the relationship (or the role deriving it) outranks the
	// field's own declaration — the precedence the entity template emits.
	const fkNullable = new Map<string, boolean | undefined>();
	for (const rel of Object.values(definition.relationships ?? {})) {
		if (holdsKey(rel) && rel.foreign_key) fkNullable.set(rel.foreign_key, rel.nullable);
	}
	for (const derived of Object.values(deriveRoleRelationships(definition.roles))) {
		fkNullable.set(derived.foreign_key, derived.nullable);
	}
	for (const [fk, relNullable] of fkNullable) {
		const field = entity.fields.get(fk);
		if (field) field.nullable = foreignKeyColumnNullable(relNullable, definition.fields[fk]);
	}

	// Parse integration configuration
	if (definition.integration) {
		const integrationDef = definition.integration;
		const parsedIntegration: ParsedIntegration = {};

		if (integrationDef.providers) {
			parsedIntegration.providers = {};
			for (const [providerName, providerDef] of Object.entries(integrationDef.providers)) {
				const parsedProvider: ParsedProviderIntegration = {
					remoteEntity: providerDef.remote_entity,
					direction: providerDef.direction,
					cdc: providerDef.cdc ?? false,
				};
				if (providerDef.field_mapping) {
					parsedProvider.fieldMapping = providerDef.field_mapping;
				}
				if (providerDef.read_only_fields) {
					parsedProvider.readOnlyFields = providerDef.read_only_fields;
				}
				parsedIntegration.providers[providerName] = parsedProvider;
			}
		}

		entity.integration = parsedIntegration;
	}

	// Parse events
	if (definition.events) {
		entity.events = definition.events.map((ev): ParsedEvent => ({
			name: ev.name,
			queue: ev.queue,
			body: ev.body,
			generateHandler: ev.generate_handler,
		}));
	}

	// Parse emits (EVT-7). Preserve `undefined` vs `[]` distinction — the
	// validator treats absence as a warning and explicit empty as opt-out.
	if (definition.emits !== undefined) {
		entity.emits = definition.emits;
	}
	if (writesDisabledBy({ entity: definition.entity, generate: definition.generate }) !== null) {
		entity.writesOff = true;
	}

	// Parse the entity-level analytics block (SEM-1). Carried through
	// verbatim; leg resolution is cross-entity (`validateSemanticModel`).
	if (definition.analytics !== undefined) {
		entity.analytics = { metrics: definition.analytics.metrics };
	}

	return entity;
}

/**
 * Parse a foreign key string (e.g., "accounts.id") into table and column
 */
function parseForeignKey(fk: string): { table: string; column: string } {
	const [table, column] = fk.split('.');
	return { table, column: column ?? 'id' };
}

/**
 * Convert a load error to an analysis issue
 */
function loadErrorToIssue(error: LoadError): AnalysisIssue[] {
	const issues: AnalysisIssue[] = [];

	issues.push({
		severity: 'error',
		type: 'parse_error',
		message: error.error,
		path: error.filePath,
	});

	if (error.details) {
		for (const detail of error.details) {
			issues.push({
				severity: 'error',
				type: 'schema_error',
				message: detail,
				path: error.filePath,
			});
		}
	}

	return issues;
}

/**
 * Load all entity YAML files from a directory
 */
export function loadEntities(
	entitiesDir: string,
	opts: {
		/** The project's resolved `tables.prefix` — every `ParsedEntity.table` is the SQL name (TABLE-0). */
		tablePrefix: string;
		/** Other definition kinds under the entities root (`ProjectLayout.nonEntityDirs`) — required, no default (#915). */
		nonEntityDirs: readonly string[];
	},
): LoadEntitiesResult {
	const entities: ParsedEntity[] = [];
	const issues: AnalysisIssue[] = [];

	const resolvedDir = resolve(entitiesDir);

	// Get all YAML files. `nonEntityDirs` keeps the provider-definitions subtree
	// (`definitions/providers/*.yaml`) out — those validate against
	// ProviderDefinitionSchema, not the entity loader.
	let files: string[];
	try {
		// A missing root is a read failure here, not the empty set `listEntityYamls` returns.
		if (!existsSync(resolvedDir)) throw new Error('missing');
		files = listEntityYamls(resolvedDir, opts.nonEntityDirs);
	} catch (err) {
		issues.push({
			severity: 'error',
			type: 'parse_error',
			message: `Failed to read directory: ${resolvedDir}`,
			path: resolvedDir,
		});
		return { entities, issues };
	}

	if (files.length === 0) {
		issues.push({
			severity: 'warning',
			type: 'no_files',
			message: `No YAML files found in directory: ${resolvedDir}`,
			path: resolvedDir,
		});
		return { entities, issues };
	}

	// Load each file
	const loaded = [];
	for (const filePath of files) {
		const result = loadEntityFromYaml(filePath);

		if (result.success) {
			loaded.push(result);
		} else {
			issues.push(...loadErrorToIssue(result));
		}
	}
	// FIELDS-1: a definition is completed from the set before it is parsed.
	const definitions = loaded.map((l) => l.definition);
	for (const result of loaded) {
		entities.push(transformToEntity({ ...result, definition: withCustomFieldColumns(result.definition, definitions) }, opts.tablePrefix));
	}
	addChildrenChoices(entities);

	return { entities, issues };
}

/** `children_add_choices` over the parsed model: `withChildrenChoices`, for the raw one, has the rule's reasons. */
function addChildrenChoices(entities: readonly ParsedEntity[]): void {
	for (const base of entities) {
		const field = base.discriminator === undefined ? undefined : base.fields.get(base.discriminator);
		if (!field?.childrenAddChoices) continue;
		const kinds = entities.flatMap((e) => (e.inherits?.base === base.name ? [e.inherits.as] : []));
		field.choices = choicesWithChildren(field.choices ?? [], kinds);
	}
}

/**
 * Resolve cross-entity references
 */
export function resolveReferences(entities: ParsedEntity[]): AnalysisIssue[] {
	const issues: AnalysisIssue[] = [];
	const entityMap = new Map<string, ParsedEntity>();

	// Build entity map by name
	for (const entity of entities) {
		const other = entityMap.get(entity.name);
		if (other !== undefined) {
			issues.push({
				severity: 'error',
				type: 'duplicate_entity',
				entity: entity.name,
				message: `Duplicate entity name: ${entity.name}, declared in ${basename(other.sourcePath)} and ${relative(dirname(other.sourcePath), entity.sourcePath)}`,
				path: entity.sourcePath,
			});
		}
		entityMap.set(entity.name, entity);
	}

	// Resolve relationships
	for (const entity of entities) {
		for (const [relName, rel] of entity.relationships) {
			const targetEntity = entityMap.get(rel.target);
			if (targetEntity) {
				rel.resolved = true;
			} else {
				issues.push({
					severity: 'error',
					type: 'missing_target',
					entity: entity.name,
					field: relName,
					message: `Relationship '${relName}' references unknown entity '${rel.target}'`,
					path: entity.sourcePath,
					suggestion: `Define entity '${rel.target}' or fix the target name`,
				});
			}
		}

		// Check foreign key references
		for (const [fieldName, field] of entity.fields) {
			if (field.foreignKey) {
				const targetTable = field.foreignKey.table;
				const targetEntity = Array.from(entityMap.values()).find(
					(e) => e.table === targetTable
				);
				if (!targetEntity) {
					issues.push({
						severity: 'warning',
						type: 'missing_fk_target',
						entity: entity.name,
						field: fieldName,
						message: `Foreign key references unknown table '${targetTable}'`,
						path: entity.sourcePath,
						suggestion: `Define entity with table '${targetTable}' or fix the foreign_key reference`,
					});
				}
			}
		}
	}

	return issues;
}

export { loadEntityFromYaml } from '../utils/yaml-loader';
export { loadJunctionFromYaml } from '../utils/yaml-loader';
