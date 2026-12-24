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
 *   - else → EMITTED by the tenant block as a nullable `uuid` (ADR-042).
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

/** The YAML shape of `tenant_scoped:` — the boolean, or the object form naming a column. */
export type TenantScopedDeclaration = boolean | { column?: string } | null | undefined;

/** The parts of an entity declaration this module reads. Raw YAML or the parsed model. */
export interface TenancyEntityInput {
	/** The `entity:` block — read for the pattern(s) whose implied behaviors add columns. */
	entity?: { pattern?: string | null; patterns?: string[] | null } | null;
	/** The `behaviors:` list, as declared (a name or `{ name, options }`). */
	behaviors?: BehaviorConfig[] | null;
	tenant_scoped?: TenantScopedDeclaration;
	fields?: Record<string, ({ type?: string } & FieldNullabilityDeclaration) | null | undefined> | null;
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
 * entity's tenant", read by P5/P8 (`validateParts`, from parsed entities) and the part's tenant pin
 * (`ownTenantColumnOf`, from raw YAML). `baseDeclaration` is the base's `tenant_scoped`, `undefined` for a non-child.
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
			return { column, prop, adopted: { kind: 'belongs_to', relationship: name } };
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
		return { column, prop, adopted: { kind: 'field' } };
	}

	return { column, prop, adopted: null };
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
	};
}

/**
 * R10: a `tenant_scoped` base declares its tenant column itself, NOT NULL.
 * Returns the message, or `null` when the rule holds (or the base is not
 * tenant-scoped). The column `tenant_scoped` emits on its own is nullable, and
 * a composite FK is not checked for a NULL, so the child's tenant FK would pin
 * nothing.
 */
export function baseTenantColumnIssue(
	baseName: string,
	baseDef: TenancyEntityInput,
	projectColumn: string,
): string | null {
	return tenantColumnNotNullIssue(baseName, baseDef, projectColumn, 'A family base needs it NOT NULL (R10)');
}

/**
 * The one "a composite FK pins this tenant column, so it must be NOT NULL" rule: a family base's (R10) and a part's
 * and its owner's (P8, ADR-048 / PART-1 — the part's `(owner_id, tenant)` key is not checked for a NULL). `why` is
 * the sentence that names whose rule it is. `null` when the rule holds, or the entity is not tenant-scoped.
 */
export function tenantColumnNotNullIssue(
	baseName: string,
	baseDef: TenancyEntityInput,
	projectColumn: string,
	why: string,
): string | null {
	const tenancy = resolveTenancy(baseName, baseDef, projectColumn);
	if (tenancy === null) return null;
	const how =
		`declare '${tenancy.column}' under fields: as 'type: uuid, required: true' ` +
		`(or as a belongs_to whose foreign key is not nullable)`;
	if (tenancy.adopted === null) {
		return (
			`'${baseName}' is tenant_scoped but does not declare its tenant column '${tenancy.column}', ` +
			`so it would be emitted nullable. ${why}: ${how}.`
		);
	}
	if (tenancy.adopted.kind === 'field') {
		if (fieldColumnNullable(baseDef.fields?.[tenancy.column] ?? {})) {
			return (
				`'${baseName}' declares its tenant column '${tenancy.column}' as nullable. ` +
				`${why}: ${how}.`
			);
		}
		return null;
	}
	const rel = baseDef.relationships?.[tenancy.adopted.relationship];
	if (foreignKeyColumnNullable(rel?.nullable, baseDef.fields?.[tenancy.column] ?? undefined)) {
		return (
			`'${baseName}' adopts '${tenancy.column}' from its belongs_to '${tenancy.adopted.relationship}', ` +
			`which is nullable. ${why}: ${how}.`
		);
	}
	return null;
}
