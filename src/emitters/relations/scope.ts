/**
 * An entity's read scope, as the relations manifest carries it (REL-2 §3), and the one rule for whether a to-one hop can
 * read back null (`belongsToOptional`). Its own module so the hygen templates can read it (SHAPES-1: a reference's
 * nullability in the HTTP schemas) without the whole graph builder: it imports only hygen-safe schema helpers.
 */

import { requireImpliedBehaviors } from '../../patterns/implied-behaviors.js';
import type { EntityDefinition } from '../../schema/entity-definition.schema.js';
import { foreignKeyColumnNullable } from '../../schema/field-nullability.js';
import { inheritsOf } from '../../schema/inheritance.js';
import { resolveChildTenancy, resolveTenancy } from '../../schema/tenancy.js';

/**
 * One table's declared scope posture, as the manifest carries it (REL-2 §3).
 *
 * Structurally the runtime's `ScopeConfig` — the emitter cannot import it (the
 * generator does not depend on the shipped runtime's module graph), and the
 * smoke's `tsc` over the generated project is what pins the two together: the
 * emitted constant is annotated `ScopeConfig`, so a drift is a build error in
 * every consumer project rather than a silent mismatch here.
 */
export interface ScopeConfigLiteral {
	tenantScoped: boolean;
	/**
	 * The tenant column's property key (#791) — `'tenantId'`, `'organizationId'`.
	 * Always present on a scoped entity (the runtime's `ScopeConfig` requires it
	 * when `tenantScoped`) and always rendered; `undefined` only when unscoped.
	 */
	tenantColumn?: string;
	softDelete: boolean;
	userTracking: boolean;
	enforcement: 'lenient' | 'strict';
	/**
	 * `inherits:` (RFC-0006 §2.3): the BASE's lifecycle scope, on a child. Present
	 * only when the base declares `soft_delete` or `user_tracking`; `table` is the
	 * base's schema export. The runtime renders it as one `EXISTS` on the base row.
	 */
	baseScope?: { table: string; softDelete: boolean; userTracking: boolean };
}

/** Nothing declared ⇒ no `where` is emitted for a hop into this table. */
export function isUnscopedConfig(cfg: ScopeConfigLiteral): boolean {
	return !cfg.tenantScoped && !cfg.softDelete && !cfg.userTracking && cfg.baseScope === undefined;
}

/**
 * The behaviors an entity HAS: those it declares, in either YAML form, plus those
 * its pattern(s) imply (ADR-031) — the same helper the repository's `behaviors`
 * come from (`entity-locals.js`). Reading only the declared ones would let a
 * pattern that implies `soft_delete` filter deleted rows in the repository while
 * every hop, `SCOPES` and `rootScope` did not: one declaration, two postures
 * (charter I1; READ-1 review #9).
 *
 * `requireImpliedBehaviors`, not the skipping form: a pattern this process never
 * registered (an app pattern the caller did not load) throws rather than
 * narrowing the scope. The CLI's manifest step loads them first
 * (`regenerateRelationsManifest`).
 */
function behaviorNames(def: EntityDefinition): Set<string> {
	return new Set([
		...def.behaviors.map((b) => (typeof b === 'string' ? b : b.name)),
		...requireImpliedBehaviors(def.entity, def.entity.name),
	]);
}

/**
 * One entity's declared scope posture (REL-2 §3.1).
 *
 * Every field is read from the entity's own YAML — the `tenant_scoped:` flag and
 * the `soft_delete` / `user_tracking` behaviors — plus the project's default
 * tenant column, resolved by the same rule the entity template uses
 * (`resolveTenancy`, #791), so a hop filters on the column the table has. Nothing is recovered by looking
 * at the emitted table's columns: that would be re-deriving what the declaration
 * already says, which is the I1 violation this project exists to remove (and the
 * exact thing TEN-1 §8 asks REL-2 not to do).
 *
 * `enforcement` follows TEN-1 §3.4: a tenant-scoped entity is `strict`, so a
 * traversal into it with no ambient boundary throws at query BUILD rather than
 * reading the union of every tenant. A `user_tracking`-only entity stays
 * `lenient`, which is the posture it has today.
 *
 * Returns `null` when nothing is declared, so the manifest for an unscoped graph
 * is byte-identical to REL-1's.
 */
export function entityScope(
	def: EntityDefinition,
	tenancyColumn: string,
	/**
	 * A child's base (`inherits:`, RFC-0006 §2.3) with the base's table export. The
	 * child's tenancy is the base's (`resolveChildTenancy`, the column it carries a
	 * copy of), and its `soft_delete` / `user_tracking` are the base's, reached
	 * through `baseScope` — the child declares none of them (R5). Required for a
	 * child: a child scoped without its base would read unscoped, an absent input
	 * read as permissive (CLAUDE.md gate rule (c)).
	 */
	base?: { def: EntityDefinition; table: string } | null,
): ScopeConfigLiteral | null {
	if (inheritsOf(def) !== null) {
		if (!base) {
			throw new Error(
				`relations: '${def.entity.name}' inherits '${inheritsOf(def)?.base}' but its base was not supplied — ` +
					'its scope cannot be derived.',
			);
		}
		const tenancy = resolveChildTenancy(base.def.entity.name, base.def, tenancyColumn);
		const baseNames = behaviorNames(base.def);
		const baseSoftDelete = baseNames.has('soft_delete');
		const baseUserTracking = baseNames.has('user_tracking');
		const cfg: ScopeConfigLiteral = {
			tenantScoped: tenancy !== null,
			...(tenancy ? { tenantColumn: tenancy.prop } : {}),
			softDelete: false,
			userTracking: false,
			enforcement: tenancy !== null ? 'strict' : 'lenient',
			// A tenant-only family emits nothing here: the child's own tenant column
			// carries the scope.
			...(baseSoftDelete || baseUserTracking
				? { baseScope: { table: base.table, softDelete: baseSoftDelete, userTracking: baseUserTracking } }
				: {}),
		};
		return isUnscopedConfig(cfg) ? null : cfg;
	}
	const names = behaviorNames(def);
	const tenancy = resolveTenancy(def.entity.name, def, tenancyColumn);
	const cfg: ScopeConfigLiteral = {
		tenantScoped: tenancy !== null,
		...(tenancy ? { tenantColumn: tenancy.prop } : {}),
		softDelete: names.has('soft_delete'),
		userTracking: names.has('user_tracking'),
		enforcement: tenancy !== null ? 'strict' : 'lenient',
	};
	return isUnscopedConfig(cfg) ? null : cfg;
}

/**
 * Whether a hop's `where` can drop a row the FK points at — so a to-one
 * include can be `null` even over a NOT NULL FK.
 *
 * `softDelete` (the target row is deleted) and `userTracking` (it belongs to
 * another user) are ordinary states of valid data, so either one counts.
 *
 * The tenant axis counts only when the SOURCE is not tenant-scoped. A
 * tenant-scoped source row and its target are read under the same tenant, so
 * a NOT NULL FK onto another tenant's row is a data error, not a case for the
 * type to carry (#787 designs the constraint that makes it impossible), and
 * widening every tenant-scoped to-one would push a null check onto every
 * reader of valid data. An unscoped source (a global table, or a junction —
 * which declares no scope of its own) reads every tenant's rows, so the hop
 * drops each one whose target is outside the requester's tenant: valid data,
 * read as `null`.
 */
export function hopCanDropTarget(
	sourceScope: ScopeConfigLiteral | null,
	targetScope: ScopeConfigLiteral | null,
): boolean {
	if (targetScope === null) return false;
	// `baseScope`: a child's base row can be soft-deleted or another user's, which
	// drops the child — the same ordinary states of valid data.
	if (targetScope.softDelete || targetScope.userTracking || targetScope.baseScope) return true;
	return targetScope.tenantScoped && !(sourceScope?.tenantScoped ?? false);
}

/**
 * `optional` for a `belongs_to` — whether the include's result may be null.
 *
 * The FK column's nullability, by the one rule the entity template emits the
 * column with (`foreignKeyColumnNullable`, `field-nullability.ts`): an explicit
 * relationship `nullable:` wins, else the FK field's own `nullable:`, else NOT
 * NULL — not optional (#613, #850). A NOT NULL FK is still optional when the
 * hop's scope can filter its target out (`hopCanDropTarget`) — REL-2's hop
 * `where` makes the include `null` at runtime, and the type must say so
 * (#850).
 */
export function belongsToOptional(
	def: Pick<EntityDefinition, 'fields'>,
	fk: string,
	relNullable: boolean | undefined,
	sourceScope: ScopeConfigLiteral | null,
	targetScope: ScopeConfigLiteral | null,
): boolean {
	return (
		foreignKeyColumnNullable(relNullable, def.fields[fk]) ||
		hopCanDropTarget(sourceScope, targetScope)
	);
}

/**
 * An entity's scope by name, its family base supplied when it is a child — the one way the manifest scopes an entity
 * (`buildRelationGraph`'s hops), shared with the shapes' reference nullability (SHAPES-1), which reads
 * `belongsToOptional` over the same two scopes. `definitionOf` may hold raw YAML: `behaviors:` defaults to none, as
 * the schema defaults it.
 */
export function scopeOfEntity(
	entityName: string,
	input: {
		definitionOf: (name: string) => EntityDefinition | null | undefined;
		pluralOf: (name: string) => string | undefined;
		tenancyColumn: string;
	},
): ScopeConfigLiteral | null {
	const parsed = (name: string): EntityDefinition | null => {
		const d = input.definitionOf(name);
		return d ? ({ ...d, behaviors: d.behaviors ?? [] } as EntityDefinition) : null;
	};
	const def = parsed(entityName);
	if (!def) {
		throw new Error(
			`relations: entity '${entityName}' is in the registry but has no loaded definition — ` +
				'its scope cannot be derived.',
		);
	}
	const decl = inheritsOf(def);
	if (decl === null) return entityScope(def, input.tenancyColumn);
	const baseDef = parsed(decl.base);
	const basePlural = input.pluralOf(decl.base);
	if (!baseDef || !basePlural) {
		throw new Error(
			`relations: '${entityName}' inherits '${decl.base}', which is not in the entity set — ` +
				"the child's scope cannot be derived.",
		);
	}
	return entityScope(def, input.tenancyColumn, { def: baseDef, table: basePlural });
}
