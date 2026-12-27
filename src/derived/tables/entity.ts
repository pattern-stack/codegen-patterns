/**
 * One entity's table, from the YAML: which columns its base, its keys, its `match:`es, its fields and its behaviors give
 * it, handed to `deriveTableColumns`. The one place the rules that decide a table's columns are read together: the
 * backend templates (`entity-locals.js`) and the feeds (`src/derived/sync/`) both call `entityTableColumns`, so what a
 * feed streams and what the table has cannot differ.
 *
 * Reads raw YAML or the parsed definition alike (absent blocks are empty). A name it must look up and cannot is the
 * caller's `definitionOf` to refuse: a base or a target that is missing never becomes a table with fewer columns.
 *
 * Pure, and hygen-safe (reached from `entity-locals.js`): it imports only shipped `src/` modules.
 */

import { camelCase } from '../../config/file-naming.js';
import { resolvedBehaviorNames } from '../../patterns/implied-behaviors.js';
import { deriveRoleRelationships, type RoleDefinition } from '../../roles/derive.js';
import { foreignKeyColumnNullable, type FieldNullabilityDeclaration } from '../../schema/field-nullability.js';
import { behaviorWithTimezone } from '../../schema/field-timestamp.js';
import { enumChoices, inheritsOf } from '../../schema/inheritance.js';
import { keyPairsOf } from '../../schema/parts.js';
import { holdsKey } from '../../schema/relationship-kinds.js';
import { memberTenantColumn, resolveChildTenancy, resolveTenancy, type TenantScopedDeclaration } from '../../schema/tenancy.js';
import { fieldsWithUserColumn, userColumnOf } from '../../schema/user-column.js';
import { versionRelationshipOf } from '../../schema/versions.js';
import { deriveFieldFacts } from '../columns/fields.js';
import type { FieldFacts } from '../columns/types.js';
import { deriveTableColumns, inputColumns, type MatchedColumnInput, type TableColumnsInput } from './columns.js';
import type { ColumnFact } from './types.js';

type FieldBlock = Readonly<Record<string, unknown>> &
	FieldNullabilityDeclaration & { type?: string; choices?: readonly string[]; choices_of?: string };

interface KeyRelationship {
	type: string;
	target: string;
	foreign_key: string;
	nullable?: boolean | null;
	match?: readonly string[] | Readonly<Record<string, string>> | null;
}

/** What the table derivation reads of an entity definition: raw YAML and the zod-parsed definition both satisfy it. */
export interface EntityTableDefinition {
	entity: { name: string; pattern?: string | null; patterns?: string[] | null };
	fields?: Readonly<Record<string, FieldBlock>> | null;
	relationships?: Readonly<Record<string, KeyRelationship>> | null;
	roles?: Record<string, RoleDefinition> | null;
	behaviors?: (string | { name: string; options?: Record<string, unknown> })[] | null;
	inherits?: string | { base: string; as?: string };
	discriminator?: string;
	tenant_scoped?: TenantScopedDeclaration;
}

/** Another entity's definition by name; it throws, saying `why` it was needed, when the set has none. */
export type DefinitionOf = (name: string, why: string) => EntityTableDefinition;

export interface EntityTableInput {
	definition: EntityTableDefinition;
	definitionOf: DefinitionOf;
	/** The project's `tenancy.column`. */
	tenancyColumn: string;
}

/** The relationships with the `cardinality: one` roles merged in, each a `belongs_to` (CAP-2). Merging twice changes nothing. */
export function relationshipsOf(def: EntityTableDefinition): Record<string, KeyRelationship> {
	return { ...(def.relationships ?? {}), ...deriveRoleRelationships(def.roles) };
}

/** The entity's fields, the `user_id` that `user_tracking` adds among them (USER-1): a feed and the table have the same columns. */
const fieldsOf = (def: EntityTableDefinition): Record<string, FieldBlock> => fieldsWithUserColumn<FieldBlock>(def.entity.name, def);

/** The columns a child carries from its base (RFC-0006 §2.1): the kind, fixed to its own, and the base's tenant column. `null` for any other entity. */
export function inheritedColumns(input: EntityTableInput): TableColumnsInput['inherited'] {
	const { definition, definitionOf, tenancyColumn } = input;
	const declaration = inheritsOf(definition);
	if (declaration === null) return null;
	const why = `'${definition.entity.name}' inherits '${declaration.base}'`;
	const base = definitionOf(declaration.base, why);
	if (typeof base.discriminator !== 'string') throw new Error(`[codegen] ${why}, which declares no 'discriminator:'.`);
	const tenancy = resolveChildTenancy(declaration.base, base, tenancyColumn);
	return {
		kind: { column: base.discriminator, prop: camelCase(base.discriminator), as: declaration.as },
		tenant: tenancy === null ? null : { column: tenancy.column, prop: tenancy.prop },
	};
}

/** The column that carries an entity's tenant: its own, or its base's for a child; `null` when neither is tenant-scoped. */
export function ownTenantColumn(input: EntityTableInput): string | null {
	const { definition, definitionOf, tenancyColumn } = input;
	const declaration = inheritsOf(definition);
	const base = declaration === null ? undefined : definitionOf(declaration.base, `'${definition.entity.name}' inherits '${declaration.base}'`);
	return memberTenantColumn(definition.tenant_scoped, base?.tenant_scoped, tenancyColumn);
}

/** A `match:`-derived column, with the target it is read from. */
export interface MatchedColumn {
	column: string;
	targetEntity: string;
	targetColumn: string;
	nullable: boolean;
	/** `fk`: the target's column is a key; `field`: one of its declared fields. */
	kind: 'fk' | 'field';
	field?: FieldBlock;
}

/** The type a derived column takes from its target column: a declared field, or a key. */
function targetColumn(target: EntityTableDefinition, column: string, why: string): Pick<MatchedColumn, 'kind' | 'field'> {
	const field = fieldsOf(target)[column];
	if (field) return { kind: 'field', field };
	for (const rel of Object.values(target.relationships ?? {})) {
		if (holdsKey(rel) && rel.foreign_key === column) return { kind: 'fk' };
	}
	throw new Error(
		`[codegen] ${why}: match target column '${target.entity.name}.${column}' is not a declared field or foreign key column of '${target.entity.name}'.`,
	);
}

/**
 * The local columns this entity's composite keys derive (RFC-0006 §2.4), and those keys.
 *
 * A pair whose local column the table already has (its own discriminator or field, M2's exception; its tenant column,
 * which a part's tenant pin matches; a child's carried kind) derives nothing: the key uses the column that is there.
 * Two relationships matching one local column share ONE derived column (M3), NOT NULL as soon as any of them is: a NULL
 * in a composite key's columns skips its check (MATCH SIMPLE), so a nullable column shared with a NOT NULL key would
 * silently switch that key's rule off.
 */
export function matchedColumns(input: EntityTableInput): {
	derived: MatchedColumn[];
	fks: { relName: string; rel: KeyRelationship; pairs: [string, string][] }[];
} {
	const { definition, definitionOf } = input;
	const name = definition.entity.name;
	const fields = fieldsOf(definition);
	const tenant = ownTenantColumn(input);
	const inherited = inheritedColumns(input);
	const existing = new Set<string>([
		...Object.keys(fields),
		...(typeof definition.discriminator === 'string' ? [definition.discriminator] : []),
		...(tenant === null ? [] : [tenant]),
		...(inherited === null ? [] : [inherited.kind.column]),
	]);

	const byLocal = new Map<string, MatchedColumn>();
	const fks: ReturnType<typeof matchedColumns>['fks'] = [];
	for (const [relName, rel] of Object.entries(relationshipsOf(definition))) {
		if (!holdsKey(rel)) continue;
		const pairs = keyPairsOf(rel, tenant);
		if (pairs.length === 0) continue;
		fks.push({ relName, rel, pairs });
		const why = `'${name}' relationship '${relName}' (match:)`;
		const target = definitionOf(rel.target, why);
		const nullable = foreignKeyColumnNullable(rel.nullable, fields[rel.foreign_key]);
		for (const [local, column] of pairs) {
			if (existing.has(local)) continue;
			const prior = byLocal.get(local);
			if (prior !== undefined) {
				prior.nullable = prior.nullable && nullable;
				continue;
			}
			byLocal.set(local, { column: local, targetEntity: rel.target, targetColumn: column, nullable, ...targetColumn(target, column, why) });
		}
	}
	return { derived: [...byLocal.values()], fks };
}

/** An enum's values where they are declared: the field's own, or its `choices_of:` owner's. `null` when it is not an enum. */
function choicesOf(entityName: string, fieldName: string, field: FieldBlock, definitionOf: DefinitionOf): string[] | null {
	const why = `'${entityName}.${fieldName}' choices_of '${field.choices_of}'`;
	const choices = enumChoices(field, (owner) => {
		const { fields } = definitionOf(owner, why);
		return fields ? { fields } : undefined;
	});
	if (choices === undefined && field.choices_of !== undefined) {
		throw new Error(`[codegen] ${why}, which is not an enum field with literal choices.`);
	}
	return choices ?? null;
}

/**
 * The declared fields as column facts. A `choices_of:` field stores its owner's values, so it is read as an enum with
 * those choices: which TypeScript enum it is typed with is the Postgres template's affair, not the column's.
 */
function fieldFacts(definition: EntityTableDefinition, definitionOf: DefinitionOf): FieldFacts[] {
	const name = definition.entity.name;
	const read = Object.entries(fieldsOf(definition)).map(([fieldName, field]) => {
		if (field.choices_of === undefined) return [fieldName, field] as const;
		const { choices_of: _owner, ...own } = field;
		return [fieldName, { ...own, choices: choicesOf(name, fieldName, field, definitionOf) ?? undefined }] as const;
	});
	return deriveFieldFacts(Object.fromEntries(read), name, null);
}

export interface EntityTableColumnsInput extends EntityTableInput {
	/** The project's `behaviors.timezone`. */
	behaviorsTimezone: boolean;
}

/** Every column of an entity's table, in the order the table declares them (`deriveTableColumns`). */
export function entityTableColumns(input: EntityTableColumnsInput): ColumnFact[] {
	const { definition, definitionOf, tenancyColumn, behaviorsTimezone } = input;
	const name = definition.entity.name;
	const relationships = relationshipsOf(definition);
	const fields = fieldsOf(definition);
	const keys = Object.values(relationships).filter((rel) => holdsKey(rel));
	const keyColumns = new Set(keys.map((rel) => rel.foreign_key));
	const inherited = inheritedColumns(input);
	const behaviors = resolvedBehaviorNames(definition.behaviors ?? [], definition.entity);
	const tenancy = resolveTenancy(name, { ...definition, relationships }, tenancyColumn);
	const at = (behavior: string) =>
		behaviors.includes(behavior) ? { withTimezone: behaviorWithTimezone(definition.behaviors, behavior, behaviorsTimezone) } : null;

	return deriveTableColumns({
		isChild: inherited !== null,
		inherited,
		matched: matchedColumns(input).derived.map((m): MatchedColumnInput => {
			const choices = m.field === undefined ? null : choicesOf(m.targetEntity, m.targetColumn, m.field, definitionOf);
			return {
				column: m.column,
				prop: camelCase(m.column),
				nullable: m.nullable,
				kind: m.kind,
				...(m.field === undefined ? {} : { field: m.field }),
				enumRef: choices === null ? null : { choices },
			};
		}),
		belongsTo: keys.map((rel) => ({
			field: rel.foreign_key,
			camelField: camelCase(rel.foreign_key),
			nullable: foreignKeyColumnNullable(rel.nullable, fields[rel.foreign_key]),
		})),
		fields: fieldFacts(definition, definitionOf).filter((f) => !keyColumns.has(f.name)),
		version: versionRelationshipOf(definition) === null ? null : { withTimezone: behaviorsTimezone },
		externalIdTracking: behaviors.includes('external_id_tracking'),
		tenant: tenancy !== null && tenancy.adopted === null ? { column: tenancy.column, prop: tenancy.prop } : null,
		timestamps: at('timestamps'),
		softDelete: at('soft_delete'),
	});
}

/** The columns a create or an update of the entity may set on its own table (`inputColumns`). A family child's base has its own. */
export function entityInputColumns(input: EntityTableInput): ColumnFact[] {
	// Whether a time column has a zone names no column, so the project's setting is not asked for.
	return inputColumns(entityTableColumns({ ...input, behaviorsTimezone: true }), [ownTenantColumn(input), userColumnOf(input.definition)?.column]);
}
