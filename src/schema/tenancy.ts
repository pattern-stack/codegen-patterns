/**
 * Tenancy column — the ONE statement of which column a `tenant_scoped` entity
 * is scoped on, and whether codegen emits it or adopts one the entity already
 * declares (#791, ADR-042's 2026-11-11 revision).
 *
 * Inputs, in precedence order:
 *   1. the entity's `tenant_scoped: { column: <snake_name> }`;
 *   2. the project's `tenancy.column` in `codegen.config.yaml` (always present —
 *      the config schema defaults it to `tenant_id`, and every caller passes it).
 *
 * Then, for that column name:
 *   - a `belongs_to` whose `foreign_key:` is the column → ADOPTED; the belongs_to
 *     emits the column (with its FK and its own nullability);
 *   - else a field declared under `fields:` with that name → ADOPTED; the field
 *     loop emits it with its own type and nullability;
 *   - else → EMITTED by the tenant block as a `uuid`.
 *
 * Whether the column can be NULL has one owner too, {@link tenantColumnNullable} (#868, KEY-1): NOT NULL, unless the
 * entity says some of its rows belong to no tenant. A composite foreign key is not checked for a NULL, so a nullable
 * tenant column would hold nothing to its tenant.
 *
 * The column may not be `id`, nor any column a behavior the entity carries (its
 * `behaviors:` plus the ones its pattern implies — `Integrated` implies
 * `external_id_tracking`) already emits: the table would declare it twice. The
 * names come from `src/behaviors/` and `src/patterns/`, never a list kept here.
 *
 * Readers — every place that needs the tenant column of an entity: the entity
 * hygen prompt (`backend/entity-locals.js`, imported as
 * `src/schema/tenancy.js`), REL-1/REL-2's `entityScope` (the manifest's
 * per-entity scope constant, reached by the frontend graph too), the adapter
 * emitter's `buildSinkInput`, the semantic model's dimension roles
 * (`emitters/semantic/build-model.ts`) and the consistency checker's system-field
 * list. Each takes the project column as a required `string`. A reader that
 * re-derives it inline is a second rule.
 *
 * Imports only the shipped `src/` tree (listed in `package.json` `files`): the
 * hygen prompts import it from there.
 */

import { getBehavior, normalizeBehaviorConfig } from '../behaviors/index.js';
import type { BehaviorConfig } from '../behaviors/types.js';
import { camelCase } from '../config/file-naming.js';
import { resolveImpliedBehaviors } from '../patterns/implied-behaviors.js';
import {
	fieldColumnNullable,
	foreignKeyColumnNullable,
	type FieldNullabilityDeclaration,
} from './field-nullability.js';
import { holdsKey } from './relationship-kinds.js';

/** A tenant column name: snake_case. The config schema and the entity schema both validate against it. */
export const TENANT_COLUMN_PATTERN = /^[a-z][a-z0-9_]*$/;

/** The column `tenant_scoped` uses when neither the entity nor the project names one. */
export const DEFAULT_TENANT_COLUMN = 'tenant_id';

/**
 * The YAML shape of `tenant_scoped:` — the boolean, or the object form: another column, and / or `nullable: true` for an
 * entity with rows that belong to no tenant (only when codegen emits the column; a declared one says it itself).
 */
export type TenantScopedDeclaration = boolean | { column?: string; nullable?: true } | null | undefined;

/** The parts of an entity declaration this module reads. Raw YAML or the parsed model. */
export interface TenancyEntityInput {
	/** The `entity:` block — read for the pattern(s) whose implied behaviors add columns. */
	entity?: { pattern?: string | null; patterns?: string[] | null } | null;
	/** The `behaviors:` list, as declared (a name or `{ name, options }`). */
	behaviors?: BehaviorConfig[] | null;
	tenant_scoped?: TenantScopedDeclaration;
	fields?: Record<string, ({ type?: string; foreign_key?: string } & FieldNullabilityDeclaration) | null | undefined> | null;
	relationships?: Record<
		string,
		{ type?: string; foreign_key?: string; nullable?: boolean | null } | null | undefined
	> | null;
}

export interface ResolvedTenancy {
	/** The database column, snake_case (`organization_id`). */
	column: string;
	/** The Drizzle column property, camelCase (`organizationId`). */
	prop: string;
	/**
	 * Where the column comes from: `null` when the tenant block emits it, else
	 * the declaration that already does (`field`, or the `belongs_to` named).
	 */
	adopted: null | { kind: 'field' } | { kind: 'belongs_to'; relationship: string };
	/** Whether the column can be NULL, so whether the table can hold rows that belong to no tenant. */
	nullable: boolean;
}

/** The line that scopes an entity to `column`, as a message prints it, quotes and all. */
export function tenantLine(column: string, projectTenantColumn: string): string {
	return `'tenant_scoped: ${column === projectTenantColumn ? 'true' : `{ column: ${column} }`}'`;
}

/** Whether `tenant_scoped:` turns scoping on (`true` or the object form). */
export function isTenantScoped(declaration: TenantScopedDeclaration): boolean {
	return declaration === true || (typeof declaration === 'object' && declaration !== null);
}

/** Whether any of a project's entities is tenant-scoped: work in such an app has to say whose it is (ACCESS-2b-1). */
export function anyTenantScoped(definitions: Iterable<{ tenant_scoped?: TenantScopedDeclaration }>): boolean {
	for (const d of definitions) if (isTenantScoped(d.tenant_scoped)) return true;
	return false;
}

/**
 * The tenant column NAME for a declaration — the entity's own `column`, else the
 * project's; `null` when the entity is not `tenant_scoped`.
 * For readers that need the name but not the adoption rule (those holding a
 * parsed entity rather than the raw definition).
 */
export function tenantColumnName(
	declaration: TenantScopedDeclaration,
	projectColumn: string,
): string | null {
	if (!isTenantScoped(declaration)) return null;
	const entityColumn =
		typeof declaration === 'object' && declaration !== null ? declaration.column : undefined;
	return entityColumn ?? projectColumn;
}

/**
 * An entity's resolved tenant column NAME: its own `tenant_scoped`, else its base's for a family child (RFC-0006 R5,
 * the child declares none of its own); `null` when neither is tenant-scoped. THE rule for "which column carries this
 * entity's tenant", read by P5 (`validateParts`, from parsed entities) and every key's tenant
 * (`tenantColumnIn`, from raw YAML). `baseDeclaration` is the base's `tenant_scoped`, `undefined` for a non-child.
 */
export function memberTenantColumn(
	declaration: TenantScopedDeclaration,
	baseDeclaration: TenantScopedDeclaration,
	projectColumn: string,
): string | null {
	return tenantColumnName(declaration, projectColumn) ?? tenantColumnName(baseDeclaration, projectColumn);
}

/**
 * What already owns `column` on this entity's table — `id`, or a column a
 * behavior contributes — or `null` when nothing does. Names come from the
 * behavior definitions, so a new behavior column is covered without an edit here.
 */
function reservedColumnOwner(def: TenancyEntityInput, column: string): string | null {
	if (column === 'id') return "the primary key 'id'";
	const explicit = (def.behaviors ?? []).map((b) => normalizeBehaviorConfig(b).name);
	const implied = resolveImpliedBehaviors(def.entity ?? {}).filter((b) => !explicit.includes(b));
	for (const name of [...explicit, ...implied]) {
		const behavior = getBehavior(name);
		if (behavior?.fields.some((f) => f.name === column)) {
			const via = implied.includes(name)
				? ` (implied by pattern: ${def.entity?.pattern ?? def.entity?.patterns?.join(', ')})`
				: '';
			return `the '${column}' column of the '${name}' behavior${via}`;
		}
	}
	return null;
}

/**
 * Whether the tenant column can be NULL — THE rule (#868, KEY-1). A column codegen emits is NOT NULL unless the entity
 * says `tenant_scoped: { nullable: true }`. A declared one follows its own declaration, by the rules every field and
 * foreign key has (`field-nullability.ts`), except that a tenant FIELD must say which it is: "neither" means nullable for
 * a field, and a tenant column that is nullable by accident holds nothing to its tenant.
 *
 * Throws, naming the entity, when the two places disagree about who decides, or when nobody does.
 */
function tenantColumnNullable(entityName: string, def: TenancyEntityInput, column: string, adopted: ResolvedTenancy['adopted']): boolean {
	const declaration = def.tenant_scoped;
	const says = typeof declaration === 'object' && declaration !== null && declaration.nullable === true;
	if (adopted === null) return says;
	const where = adopted.kind === 'field' ? `under fields:` : `by its relationship '${adopted.relationship}'`;
	if (says) {
		throw new Error(
			`[codegen] '${entityName}': tenant_scoped says 'nullable: true', but '${column}' is declared ${where}, which ` +
				`decides whether it can be NULL. Write 'nullable: true' there and drop it here.`,
		);
	}
	const field = def.fields?.[column] ?? undefined;
	if (adopted.kind === 'belongs_to') return foreignKeyColumnNullable(def.relationships?.[adopted.relationship]?.nullable, field);
	if (field?.required !== true && (field?.nullable === undefined || field.nullable === null)) {
		throw new Error(
			`[codegen] '${entityName}': the tenant column '${column}' says neither 'required: true' nor 'nullable: true'. ` +
				`Write 'required: true', unless some rows belong to no tenant. (Or drop the field: tenant_scoped emits the column.)`,
		);
	}
	return fieldColumnNullable(field);
}

/**
 * The resolved tenant column of one entity, or `null` when it is not
 * `tenant_scoped`.
 *
 * Throws, naming the entity, when an adopted field is not a `uuid`: the ambient
 * tenant is a uuid string (ADR-042), and a configurable tenant `type:` is a
 * separate decision (#791 open question, out of scope).
 */
export function resolveTenancy(
	entityName: string,
	def: TenancyEntityInput,
	projectColumn: string,
): ResolvedTenancy | null {
	const declaration = def.tenant_scoped;
	if (!isTenantScoped(declaration)) return null;

	const column = tenantColumnName(declaration, projectColumn);
	if (column === null) return null;
	const prop = camelCase(column);

	const collision = reservedColumnOwner(def, column);
	if (collision !== null) {
		throw new Error(
			`[codegen] '${entityName}': the tenant column '${column}' collides with ${collision}, ` +
				`which the table already declares. Name another column with ` +
				`tenant_scoped: { column: … } or tenancy.column.`,
		);
	}

	for (const [name, rel] of Object.entries(def.relationships ?? {})) {
		if (rel && holdsKey(rel) && rel.foreign_key === column) {
			const adopted = { kind: 'belongs_to', relationship: name } as const;
			return { column, prop, adopted, nullable: tenantColumnNullable(entityName, def, column, adopted) };
		}
	}

	const field = def.fields?.[column];
	if (field) {
		const type = field.type ?? 'string';
		if (type !== 'uuid') {
			throw new Error(
				`[codegen] '${entityName}': tenant_scoped adopts the field '${column}', but it is ` +
					`type: ${type}. The tenant column must be a uuid (ADR-042) — declare it ` +
					`'type: uuid', or name another column with tenant_scoped: { column: … }.`,
			);
		}
		const adopted = { kind: 'field' } as const;
		return { column, prop, adopted, nullable: tenantColumnNullable(entityName, def, column, adopted) };
	}

	return { column, prop, adopted: null, nullable: tenantColumnNullable(entityName, def, column, null) };
}

// ---------------------------------------------------------------------------
// Inheritance (RFC-0006, #875): a child's tenancy is its base's
// ---------------------------------------------------------------------------

/**
 * The lifecycle behaviors a joined-table family keeps on the BASE only (R5).
 * `deleted_at`, `updated_at` and the rest are mutable, so a copy on the child
 * would drift (RFC-0006 §2.3); the child's scope reaches them through its base.
 */
export const BASE_ONLY_BEHAVIORS: readonly string[] = [
	'timestamps',
	'soft_delete',
	'user_tracking',
	'external_id_tracking',
];

/**
 * The base-only lifecycle behaviors an entity declares or implies (a pattern's
 * `impliedBehaviors` counts: `Integrated` implies `external_id_tracking`).
 * Empty for an entity that declares none. Used for R5 on a child.
 */
export function lifecycleBehaviorsDeclared(def: TenancyEntityInput): string[] {
	const explicit = (def.behaviors ?? []).map((b) => normalizeBehaviorConfig(b).name);
	const implied = resolveImpliedBehaviors(def.entity ?? {});
	return [...new Set([...explicit, ...implied])].filter((n) => BASE_ONLY_BEHAVIORS.includes(n));
}

/** What a child's tenancy resolves to: always the base's column. */
export interface ChildTenancy {
	column: string;
	prop: string;
	tenantScoped: true;
	/** The base the column and the scoping are read from. */
	base: string;
	/** Codegen adds the column to the base, whose YAML doesn't declare it. So it never leaves the server, nor does the child's copy. */
	emitted: boolean;
}

/**
 * A child's tenancy, derived from its base — the ONE place a later slice reads
 * it from (RFC-0006 §2.3). `tenant_scoped:` is declared on the base only (R5);
 * the child carries a copy of the base's column, pinned by a composite FK, and
 * is scoped on it. `null` when the base is not
 * `tenant_scoped`. Throws as {@link resolveTenancy} does for the base.
 */
export function resolveChildTenancy(
	baseName: string,
	baseDef: TenancyEntityInput,
	projectColumn: string,
): ChildTenancy | null {
	const base = resolveTenancy(baseName, baseDef, projectColumn);
	if (base === null) return null;
	return {
		column: base.column,
		prop: base.prop,
		tenantScoped: true,
		base: baseName,
		emitted: base.adopted === null,
	};
}

/**
 * R10: a `tenant_scoped` base's tenant column is NOT NULL. Returns the message,
 * or `null` when the rule holds (or the base is not tenant-scoped). A child
 * carries a copy of the column, so a base row with no tenant could have no child.
 */
export function baseTenantColumnIssue(
	baseName: string,
	baseDef: TenancyEntityInput,
	projectColumn: string,
): string | null {
	return tenantColumnNotNullIssue(baseName, baseDef, projectColumn, "A child carries its base's tenant, so a family base needs it NOT NULL");
}

/**
 * Another table keeps a copy of this entity's tenant, NOT NULL, so a row with no tenant could have no row there: a family's
 * children (R10), a record's custom field values (FIELDS-1). `why` says whose rule it is. `null` when the column is NOT NULL,
 * or the entity is not tenant-scoped.
 */
export function tenantColumnNotNullIssue(
	name: string,
	def: TenancyEntityInput,
	projectColumn: string,
	why: string,
): string | null {
	const tenancy = resolveTenancy(name, def, projectColumn);
	if (tenancy === null || !tenancy.nullable) return null;
	const where =
		tenancy.adopted === null
			? `from tenant_scoped`
			: tenancy.adopted.kind === 'field'
				? `from the field '${tenancy.column}'`
				: `from the relationship '${tenancy.adopted.relationship}'`;
	return (
		`the tenant column '${tenancy.column}' of '${name}' can be NULL. ` +
		`${why}: remove 'nullable: true' ${where}.`
	);
}
