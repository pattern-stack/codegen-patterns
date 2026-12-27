/**
 * Semantic emitter — the model builder (SEM-2, ADR-045).
 *
 * The ONLY place semantic-model mapping lives. Turns the parsed entity set plus
 * the junction definitions into a fully-resolved, ordered {@link SemanticModel}.
 * Pure: no fs, no rendering, deterministic for a given context.
 *
 * Everything here is DECLARED — derived from the YAML. Nothing walks Drizzle's
 * relations, the emitted schema files, or the database to recover structure
 * (charter I1). The only Drizzle object the emitted code touches is
 * `getColumns(table)`, and only to obtain `PgColumn` references, which cannot
 * be written down in YAML.
 */

import { junctionName, junctionPlural, junctionTableName } from '../../config/junction-naming.js';

import { getBehavior } from '../../behaviors/index';
import type { ParsedEntity, ParsedField } from '../../analyzer/types';
import { tenantColumnName } from '../../schema/tenancy';
import type { JunctionDefinition } from '../../schema/junction-definition.schema';
import { encryptedFields, encryptedOf } from '../../derived/api/encrypted.js';
import { outputColumns } from '../../derived/tables/columns.js';
import type { ColumnFact } from '../../derived/tables/types.js';
import { junctionTable, type JunctionColumn } from '../../derived/tables/junction.js';
import { rowFor } from '../../utils/keyed-row.js';
import type {
	AggColType,
	DerivedExprNode,
	SemanticEmitContext,
	SemanticEntity,
	SemanticField,
	SemanticMetric,
	SemanticModel,
	SemanticRelationship,
} from './types';
import { holdsKey, relationshipKind, isVersionOf } from '../../schema/relationship-kinds.js';
import { versionFields } from '../../schema/versions.js';
import { camelCase } from '../../config/file-naming.js';

/**
 * YAML field type → the consuming package's `AggColType`.
 *
 * `string_array` and `entity_ref` are deliberately absent: neither has an
 * `AggColType`, and `entity_ref` emits TWO columns from one YAML field
 * (`<field>EntityType` + `<field>EntityId`). Inventing a type would make the
 * package resolve a column it cannot compile. They stay real columns in
 * `registry.columns`; they are simply not analytically addressable.
 */
const AGG_COL_TYPE: Record<string, AggColType> = {
	string: 'string',
	integer: 'number',
	decimal: 'number',
	boolean: 'boolean',
	uuid: 'uuid',
	date: 'datetime',
	datetime: 'datetime',
	json: 'json',
	enum: 'enum',
};

/**
 * Ownership columns that are always dimensions, never measures. The TENANT
 * column is not in this list: it is whatever `tenant_scoped` resolves to for
 * the entity (`scopeColumns`), so an adopted `workspace_id` / `team_id` gets
 * the role too.
 *
 * "Never a measure" holds by construction — a measure is only ever a field the
 * YAML tags `role: measure` — but the explicit dimension role is what makes
 * them group-able without the author restating it on every entity.
 */
const OWNERSHIP_COLUMNS = ['organization_id', 'user_id'];

/**
 * The columns of one entity that carry tenancy or ownership: the ownership
 * columns, the project's default tenant column (a plain `tenant_id` field on an
 * entity that is not `tenant_scoped` is still the tenant), and the column the
 * entity's own `tenant_scoped` resolves to (`src/schema/tenancy.ts`).
 */
export function scopeColumns(entity: ParsedEntity, projectTenantColumn: string): Set<string> {
	const resolved = tenantColumnName(entity.tenantScoped, projectTenantColumn);
	return new Set([
		...OWNERSHIP_COLUMNS,
		projectTenantColumn,
		...(resolved === null ? [] : [resolved]),
	]);
}

/**
 * A junction payload field's YAML `type:` → `AggColType`, mirroring what
 * the entity column builder (`processFields`, which the junction template
 * renders payload fields with) turns it into: an
 * enum only when `choices:` is non-empty (otherwise a `text` column), and any
 * type the template does not map becomes `text` too.
 */
function junctionFieldType(field: { type?: string; choices?: unknown }): AggColType {
	const hasChoices = Array.isArray(field.choices) && field.choices.length > 0;
	if (hasChoices) return 'enum';
	const type = field.type ?? 'string';
	if (type === 'enum') return 'string';
	return AGG_COL_TYPE[type] ?? 'string';
}

const SOURCED_TYPE: Readonly<Record<string, AggColType>> = { sourced_from: 'string', confidence: 'number', matched_at: 'datetime' };

/**
 * What a junction's column is to the model, by what made it. A junction has no analytics tags (they are refused on its
 * fields), so nothing here is a measure. The identity role is a dimension with a declared domain, as a scope column is: it is
 * part of what the link is, so grouping by it needs no tag. The lifecycle columns are dimensions, as an entity's are (SEM-3).
 */
const JUNCTION_FIELD: Readonly<
	Record<JunctionColumn['origin'], (name: string, declared: { type?: string; choices?: unknown }) => Omit<SemanticField, 'key' | 'column'>>
> = {
	end: () => ({ type: 'uuid' }),
	role: () => ({ type: 'enum', role: 'dimension', hasDeclaredDomain: true }),
	is_primary: () => ({ type: 'boolean' }),
	temporal: () => ({ type: 'datetime' }),
	sourced: (name) => ({ type: rowFor('a junction column', SOURCED_TYPE, name) }),
	field: (_name, declared) => {
		const type = junctionFieldType(declared);
		return { type, ...(type === 'enum' ? { hasDeclaredDomain: true } : {}) };
	},
	timestamps: (name) => ({ type: 'datetime', ...(BEHAVIOR_DIMENSION_COLUMNS.has(name) ? { role: 'dimension' as const } : {}) }),
};

/** Every column a junction table has (`junctionTable`), as `analytics.fields`, and its composite key: it has no `id`. */
function buildJunctionFields(def: JunctionDefinition): {
	fields: Record<string, SemanticField>;
	compositeKey: string[];
} {
	const { columns, primaryKey } = junctionTable(def);
	const declared = (def.fields ?? {}) as Record<string, { type?: string; choices?: unknown }>;
	return {
		fields: Object.fromEntries(
			columns.map(({ name, origin }) => [name, { key: name, column: name, ...JUNCTION_FIELD[origin](name, declared[name] ?? {}) }]),
		),
		compositeKey: [...primaryKey],
	};
}

/** Identifier columns that are never worth full-text matching. */
const NEVER_SEARCHABLE = new Set(['id', 'external_id']);

/**
 * Behavior-contributed columns that are natural group-by axes.
 *
 * A behavior column is not in the entity's `fields:` block, so the author has
 * no place to tag it — and an untagged column is registered but NOT groupable
 * (the consuming layer refuses a `group_by` on a column with no
 * `role: 'dimension'`). Emitting the temporal lifecycle columns as dimensions
 * is what makes "opportunities created per month" expressible at all.
 *
 * `time: true` is deliberately NOT derived: which column is THE time axis is a
 * semantic decision — it governs whether a semi-additive measure may be summed
 * across it — and the author declares it on a field they own (the CRM slice
 * uses `closed_at`).
 */
const BEHAVIOR_DIMENSION_COLUMNS = new Set([
	'created_at',
	'updated_at',
	'deleted_at',
	// A version's times (`version_of`, VERSION-1): "versions that went live per month".
	'frozen_at',
	'live_from',
	'live_until',
]);

/**
 * Junction identity: the pairing is the only source (`JunctionDefinitionSchema`
 * is `.strict()` and declares no `name`).
 *
 * `tableVar` is CAMEL-CASED, unlike an entity's. The two templates disagree and
 * the model has to match what the schema barrel actually exports:
 * `templates/entity/new/clean-lite-ps/entity.ejs.t` emits
 * `export const <plural> = pgTable(…)` verbatim (`deal_states`), while
 * `templates/junction/new/entity.ejs.t` emits `export const <tableVarName>`
 * where `tableVarName = camelCase(plural)` (`opportunityContacts`). Getting
 * this wrong emits `schema.opportunity_contacts`, which does not exist.
 *
 * NOTE: this derivation also exists in `src/cli/shared/barrel-generator.ts` and
 * in REL-1's relations emitter. The three cannot be folded together yet —
 * REL-1 (#614) and SEM-2 are sibling PRs on one base, neither in the other's
 * tree. Consolidating is a follow-up for after both land.
 */
export function junctionIdentity(
	def: JunctionDefinition,
	tablePrefix: string,
): {
	name: string;
	plural: string;
	table: string;
	tableVar: string;
} {
	const name = junctionName(def.between);
	const plural = junctionPlural(name);
	// `table` is the SQL name (TABLE-0): `table:` / `table_prefix:` reach it,
	// the export (`tableVar`) and the registry key (`plural`) never.
	return { name, plural, table: junctionTableName(def, tablePrefix), tableVar: camelCase(plural) };
}

/**
 * Columns an entity's declared `behaviors:` add, as `AggFieldMeta` entries.
 *
 * These are real columns on the emitted table — `behaviors: [timestamps]` puts
 * `created_at` in the `pgTable` — so a model that omits them cannot filter or
 * group on them, and the consuming layer reports them as unregistered. They are
 * still DECLARED (the `behaviors:` list is YAML, and `src/behaviors/` is the
 * single definition of what each contributes), so this is not introspection.
 *
 * A field declared explicitly in `fields:` always wins: the author's tags are
 * authoritative over the behavior default.
 */
function buildBehaviorFields(
	entity: ParsedEntity,
	scope: ReadonlySet<string>,
): Record<string, SemanticField> {
	const out: Record<string, SemanticField> = {};
	for (const behaviorName of entity.behaviors) {
		const behavior = getBehavior(behaviorName);
		if (!behavior) continue;
		for (const field of behavior.fields) {
			if (entity.fields.has(field.name)) continue;
			const type = AGG_COL_TYPE[field.type];
			if (type === undefined) continue;
			const meta: SemanticField = { key: field.name, type, column: field.name };
			if (BEHAVIOR_DIMENSION_COLUMNS.has(field.name)) meta.role = 'dimension';
			else if (scope.has(field.name)) meta.role = 'dimension';
			out[field.name] = meta;
		}
	}
	// `version_of` adds a version's columns as a behavior adds its own (VERSION-1).
	if ([...entity.relationships.values()].some((r) => isVersionOf(r))) {
		for (const [name, field] of Object.entries(versionFields(true))) {
			const type = AGG_COL_TYPE[field.type as keyof typeof AGG_COL_TYPE];
			if (type === undefined) continue;
			out[name] = { key: name, type, column: name, ...(BEHAVIOR_DIMENSION_COLUMNS.has(name) ? { role: 'dimension' as const } : {}) };
		}
	}
	return out;
}

/**
 * The columns the model leaves out: `fields`, by name, what no answer holds (`outputColumns`) and what never leaves the
 * app (`encryptedOf`), in a closed entity too; its column lists, by property, the same. The tenant column codegen adds
 * leaves `fields` only: the tenant filter reads it from the column lists.
 */
function leftOut(columns: readonly ColumnFact[]): { names: ReadonlySet<string>; withheld: string[] } {
	const encrypted = new Set(encryptedOf(columns));
	const shown = new Set(outputColumns(columns).map((c) => c.name).filter((name) => !encrypted.has(name)));
	const out = columns.filter((c) => !shown.has(c.name));
	return {
		names: new Set(out.map((c) => c.name)),
		withheld: [...new Set(out.filter((c) => c.origin !== 'tenant').map((c) => c.prop))].sort(),
	};
}

/** Is this field's column a `belongs_to` foreign key on its own entity? */
function foreignKeyColumns(entity: ParsedEntity): Set<string> {
	const fks = new Set<string>();
	for (const rel of entity.relationships.values()) {
		if (holdsKey(rel) && rel.foreignKey) fks.add(rel.foreignKey);
	}
	return fks;
}

/**
 * `searchableColumns` — the consuming package's rule, applied to the
 * DECLARATION rather than to introspected Drizzle columns: string-typed
 * columns that are not identifiers, foreign keys or enums.
 *
 * Deriving from YAML is not just the I1-correct reading, it is the only stable
 * one. The package's introspection form keys off `col.dataType === 'string'`,
 * and Drizzle 1.0 changed `dataType` to a compound string (`'string uuid'`,
 * `'string enum'`, `'object date'`), which silently moves that boundary
 * (docs/specs/SEM-2.md S3).
 */
function deriveSearchableColumns(entity: ParsedEntity): string[] {
	const fks = foreignKeyColumns(entity);
	const out: string[] = [];
	for (const [name, field] of entity.fields) {
		if (field.type !== 'string') continue;
		if (NEVER_SEARCHABLE.has(name)) continue;
		if (name.endsWith('_id')) continue;
		if (fks.has(name)) continue;
		out.push(name);
	}
	return out.sort();
}

/** One field's `AggFieldMeta`, or null when the type has no analytics mapping. */
function buildField(
	name: string,
	field: ParsedField,
	scope: ReadonlySet<string>,
): SemanticField | null {
	const type = AGG_COL_TYPE[field.type];
	if (type === undefined) return null;

	const tags = field.analytics;
	const out: SemanticField = { key: name, type, column: name };

	if (tags.role !== undefined) out.role = tags.role;
	else if (scope.has(name)) out.role = 'dimension';

	if (tags.agg !== undefined) out.agg = tags.agg;
	if (tags.aggs !== undefined) out.aggs = [...tags.aggs];
	if (tags.additivity !== undefined) out.additivity = tags.additivity;
	if (tags.time !== undefined) out.time = tags.time;

	// A dimension whose value domain is enumerated in the declaration — inline
	// (`choices:`) or in a referenced file (`choices_from:`). The package
	// surfaces this as `valueDomain: 'declared'` so an agent knows the values are
	// already known without a probe query.
	if (field.type === 'enum' && ((field.choices?.length ?? 0) > 0 || field.choicesFrom !== undefined)) {
		out.hasDeclaredDomain = true;
	}

	return out;
}

/**
 * Declared relationships for one entity.
 *
 * `through:` (transitive) relationships are NOT emitted: the package resolves
 * multi-hop paths itself from the one-hop graph, and synthesising an edge here
 * would invent a join the YAML never declared.
 */
function buildRelationships(
	entity: ParsedEntity,
	known: ReadonlySet<string>,
	warnings: string[],
): Record<string, SemanticRelationship> {
	const out: Record<string, SemanticRelationship> = {};
	const names = [...entity.relationships.keys()].sort();

	for (const relName of names) {
		const rel = entity.relationships.get(relName)!;
		if (rel.through) continue;
		if (!known.has(rel.target)) {
			warnings.push(
				`${entity.name}.${relName}: target '${rel.target}' is not a declared entity — relationship omitted`,
			);
			continue;
		}
		out[relName] = { kind: relationshipKind(rel.type).joinShape, target: rel.target, fk: rel.foreignKey };
	}
	return out;
}

/** Sort an object's keys so emitted output never depends on insertion order. */
function sortedRecord<T>(input: Record<string, T>): Record<string, T> {
	const out: Record<string, T> = {};
	for (const key of Object.keys(input).sort()) out[key] = input[key]!;
	return out;
}

/** Entity-level `analytics.metrics:` → catalog composites, sorted by name. */
function buildMetrics(context: SemanticEmitContext): SemanticMetric[] {
	const metrics: SemanticMetric[] = [];
	for (const entry of context.entities) {
		const parsed = context.parsed.get(entry.name);
		const declared = parsed?.analytics?.metrics;
		if (!declared) continue;
		for (const name of Object.keys(declared).sort()) {
			const metric = declared[name]!;
			switch (metric.type) {
				case 'ratio':
					metrics.push({
						name,
						kind: 'ratio',
						numerator: metric.numerator,
						denominator: metric.denominator,
						...(metric.label !== undefined ? { label: metric.label } : {}),
					});
					break;
				case 'derived':
					metrics.push({
						name,
						kind: 'derived',
						expr: metric.expr as DerivedExprNode,
						...(metric.label !== undefined ? { label: metric.label } : {}),
					});
					break;
				case 'cumulative':
					metrics.push({
						name,
						kind: 'cumulative',
						measure: metric.measure,
						order_by: metric.order_by,
						...(metric.partition_by !== undefined
							? { partition_by: metric.partition_by }
							: {}),
						...(metric.label !== undefined ? { label: metric.label } : {}),
					});
					break;
			}
		}
	}
	return metrics.sort((a, b) => a.name.localeCompare(b.name));
}

/**
 * Build the whole model.
 *
 * Atomic catalog entries are NOT produced here: the consuming package derives
 * them from the `role: measure` field tags (`measuresFromRegistry`). Emitting
 * them too would be a second declaration of one rule and would trip the
 * package's own ambiguity check (SEM-1, docs/specs/SEM-1.md §What downstream
 * must know).
 */
export function buildSemanticModel(context: SemanticEmitContext): SemanticModel {
	const warnings: string[] = [];
	const known = new Set(context.entities.map((e) => e.name));
	const entities: SemanticEntity[] = [];

	// --- declared entities ---------------------------------------------------
	for (const entry of context.entities) {
		const parsed = context.parsed.get(entry.name);
		if (!parsed) {
			warnings.push(`${entry.name}: registry entry has no parsed definition — skipped`);
			continue;
		}

		// Behavior columns first so an explicitly declared field always wins.
		const scope = scopeColumns(parsed, context.tenancyColumn);
		const columns = context.columns.get(entry.name);
		if (!columns) throw new Error(`[codegen] semantic model: '${entry.name}' has no column facts.`);
		const hidden = leftOut(columns);
		const fields: Record<string, SemanticField> = buildBehaviorFields(parsed, scope);
		for (const [name, field] of parsed.fields) {
			const built = buildField(name, field, scope);
			if (built) fields[name] = built;
		}
		for (const name of hidden.names) {
			if (fields[name]?.role === 'measure') {
				warnings.push(`${entry.name}.${name}: no answer holds this column, so the model leaves out the measure declared on it`);
			}
			delete fields[name];
		}

		entities.push({
			name: entry.name,
			tableVar: entry.plural,
			tableName: parsed.table,
			primaryKey: 'id',
			relationships: buildRelationships(parsed, known, warnings),
			fields: sortedRecord(fields),
			searchableColumns: deriveSearchableColumns(parsed).filter((name) => !hidden.names.has(name)),
			withheldColumns: hidden.withheld,
			kind: 'entity',
		});
	}

	// --- junctions -----------------------------------------------------------
	// A junction gets its own registry entry (`meta.kind: 'junction'`) with two
	// belongs_to descriptors, and contributes an inverse has_many to each
	// endpoint so the graph is walkable in both directions.
	const byName = new Map(entities.map((e) => [e.name, e]));

	for (const def of context.junctions) {
		const identity = junctionIdentity(def, context.tablePrefix);
		const [left, right] = def.between;

		const missing = [left, right].filter((endpoint) => !byName.has(endpoint));
		if (missing.length > 0) {
			warnings.push(
				`junction ${identity.name}: endpoint(s) ${missing.join(', ')} are not declared entities — junction omitted`,
			);
			continue;
		}

		const relationships: Record<string, SemanticRelationship> = {
			[left]: { kind: 'belongs_to', target: left, fk: `${left}_id` },
			[right]: { kind: 'belongs_to', target: right, fk: `${right}_id` },
		};

		const { fields, compositeKey } = buildJunctionFields(def);
		// A link has no tenant column, no behavior's and no `match:` copy (`junctionTable`), so only an encrypted one stays out.
		const encrypted = encryptedFields(def.fields ?? {}, identity.name);
		for (const name of encrypted) delete fields[name];

		entities.push({
			name: identity.name,
			tableVar: identity.tableVar,
			tableName: identity.table,
			primaryKey: 'id',
			relationships: sortedRecord(relationships),
			fields: sortedRecord(fields),
			searchableColumns: [],
			withheldColumns: encrypted.map(camelCase).sort(),
			kind: 'junction',
			compositeKey,
		});

		// Inverse edges on the endpoints, keyed by the junction's plural.
		for (const endpoint of [left, right]) {
			const target = byName.get(endpoint)!;
			target.relationships = sortedRecord({
				...target.relationships,
				[identity.plural]: {
					kind: 'has_many',
					target: identity.name,
					fk: `${endpoint}_id`,
				},
			});
		}
	}

	entities.sort((a, b) => a.name.localeCompare(b.name));

	return { entities, metrics: buildMetrics(context), warnings };
}
