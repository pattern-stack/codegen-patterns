/**
 * An entity's read scope, as the relations manifest carries it (REL-2 §3), and the one rule for whether a to-one hop can
 * read back null (`belongsToOptional`). Its own module so the hygen templates can read it (SHAPES-1: a reference's
 * nullability in the HTTP schemas) without the whole graph builder: it imports only hygen-safe schema helpers.
 */

import { camelCase } from '../../config/file-naming.js';
import { sqlTableName } from '../../config/table-naming.js';
import { requireImpliedBehaviors } from '../../patterns/implied-behaviors.js';
import type { EntityDefinition } from '../../schema/entity-definition.schema.js';
import { foreignKeyColumnNullable } from '../../schema/field-nullability.js';
import { inheritsOf } from '../../schema/inheritance.js';
import { deriveRoleRelationships, type RoleDefinition } from '../../roles/derive.js';
import { membershipOf } from '../../schema/people.js';
import { holdsKey, isVersionOf, ownsTarget } from '../../schema/relationship-kinds.js';
import { resolveChildTenancy, resolveTenancy } from '../../schema/tenancy.js';
import { TENANT_ENTITY_COLUMN, tenantEntityName, type TenancyProject } from '../../schema/tenant-entity.js';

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
	 * The tenant column's property key (#791) — `'tenantId'`, `'organizationId'`, or `'id'` on the tenant's own table
	 * (TEN-2): its row is the tenant. Always present on a scoped entity (the runtime's `ScopeConfig` requires it
	 * when `tenantScoped`) and always rendered; `undefined` only when unscoped.
	 */
	tenantColumn?: string;
	softDelete: boolean;
	userTracking: boolean;
	/**
	 * `inherits:` (RFC-0006 §2.3): the BASE's scope, on a child — `table` the base's schema export, `scope` the base's
	 * whole scope with its tenant axis off (the child's tenant column is pinned to the base's). Present only when that
	 * scope can drop a row: the base's `soft_delete` / `user_tracking`, or — a base that is a part — its `ownerScope`
	 * (PART-2). The runtime renders it as one `EXISTS` on the base row.
	 */
	baseScope?: FollowedScope;
	/**
	 * `part_of` (ADR-048 §2, PART-2): the OWNER's scope, on a part — a part is in scope exactly when its owner is.
	 * `table` is the owner's schema export, `key` the part's key column prop, `scope` the owner's whole scope with its
	 * tenant axis off (the part's tenant is pinned to the owner's by the composite key), except when the owner is the
	 * tenant itself, whose `id` nothing pins (TEN-2). Present only when that scope can drop a row. The runtime renders it as one `EXISTS` on the owner row, nested for a chain.
	 */
	ownerScope?: FollowedScope & { key: string };
	/**
	 * `pattern: Junction` (LINK-1): the two entities a link joins, on a link — it is in scope exactly when both are.
	 * `key` is the link's key column prop, `scope` the end's whole scope with its tenant axis ON, because nothing pins a
	 * link's tenant. An end that can drop no row is left out. Printed by name (`<END>_SCOPE`), never as a second literal.
	 */
	ends?: ReadonlyArray<FollowedScope & { key: string }>;
	/**
	 * `discriminator:` (FAM-2): on a family base, each child whose owner can drop a row: `table` the child's schema export,
	 * `ownerScope` the child's own. A base row is in scope only while its child's owner is. A child's `baseScope` leaves it
	 * out, because the child carries that `ownerScope` itself.
	 */
	children?: readonly ChildScopeLiteral[];
	/**
	 * `seen_through` (PEOPLE-1): on a person, the membership that makes them visible. `table` is its schema export, `key` ITS key
	 * onto the person (a property of the membership, not of this row), `scope` its own scope with the tenant axis always on: a
	 * membership that is not `tenant_scoped` still says of which tenant it is. The runtime renders it as one `EXISTS`.
	 */
	seenThrough?: FollowedScope & { key: string };
}

/** One child of a base, as the base's scope carries it (FAM-2). */
export type ChildScopeLiteral = { table: string } & Required<Pick<ScopeConfigLiteral, 'ownerScope'>>;

/** A row this one follows (a child's base, a part's owner, a link's end): its table export and its scope. */
export interface FollowedScope {
	table: string;
	scope: ScopeConfigLiteral;
}

/**
 * Each key of a scope, with the rows it follows. A table over every key, so that a new kind of followed row does not compile
 * until it is here: one left out would be a table no feed's database publishes, and a feed that stops moving (SYNC-1).
 */
const FOLLOWS: { readonly [K in keyof ScopeConfigLiteral]-?: (scope: ScopeConfigLiteral) => readonly (FollowedScope | undefined)[] } = {
	tenantScoped: () => [],
	tenantColumn: () => [],
	softDelete: () => [],
	userTracking: () => [],
	baseScope: (scope) => [scope.baseScope],
	ownerScope: (scope) => [scope.ownerScope],
	ends: (scope) => scope.ends ?? [],
	seenThrough: (scope) => [scope.seenThrough],
	// A child's row is read for its owner's alone, so that is all of its scope that counts here.
	children: (scope) =>
		(scope.children ?? []).map(({ table, ownerScope }) => ({ table, scope: { tenantScoped: false, softDelete: false, userTracking: false, ownerScope } })),
};

/** The rows a row of this scope follows: its base's, its owner's, both a link's ends, a base's children's, or a person's memberships. Not what those follow in turn. */
export function followedScopes(scope: ScopeConfigLiteral | null): FollowedScope[] {
	if (scope === null) return [];
	return Object.values(FOLLOWS).flatMap((rows) => rows(scope).filter((row) => row !== undefined));
}

/**
 * The constant a hop into `table` reads its scope from — derived from the TABLE
 * identifier, not the entity name, because the manifest already keys on tables
 * and those are unique by construction (`opportunityContacts` →
 * `OPPORTUNITY_CONTACTS_SCOPE`).
 */
export function scopeConstName(table: string): string {
	return `${table.replace(/([a-z0-9])([A-Z])/g, '$1_$2').toUpperCase()}_SCOPE`;
}

/** Nothing declared ⇒ no `where` is emitted for a hop into this table. */
export function isUnscopedConfig(cfg: ScopeConfigLiteral): boolean {
	return (
		!cfg.tenantScoped &&
		!cfg.softDelete &&
		!cfg.userTracking &&
		cfg.baseScope === undefined &&
		cfg.ownerScope === undefined &&
		cfg.ends === undefined &&
		cfg.children === undefined &&
		cfg.seenThrough === undefined
	);
}

/**
 * Whether a requester can be refused a row for whose it is, at any level: the entity's own user column, or that of a row it
 * follows (a child's base, a part's owner, a link's end, a base's child's owner). An upsert of such an entity guards its
 * conflict (USER-1). Whom a person is seen through is no such row: their row is not one user's, nor one tenant's (PEOPLE-1).
 */
export function hasUserAxis(cfg: ScopeConfigLiteral | null): boolean {
	return cfg !== null && (cfg.userTracking || followedScopes(withoutSeenThrough(cfg)).some((row) => hasUserAxis(row.scope)));
}

/** Whether a person is seen through a membership at any level of a scope: a requester can be refused such a row too, though it is no one user's. */
export function hasSeenThrough(cfg: ScopeConfigLiteral | null): boolean {
	return cfg !== null && (cfg.seenThrough !== undefined || followedScopes(cfg).some((row) => hasSeenThrough(row.scope)));
}

/** A scope as it is asked where who shares a tenant with the person says nothing: what a person's row is, and their membership's own key. */
function withoutSeenThrough(scope: ScopeConfigLiteral): ScopeConfigLiteral {
	const { seenThrough: _seenThrough, ...rest } = scope;
	return rest;
}

/** Whether a row it follows can be soft-deleted, at any level: the row is then deleted with it and doesn't say so itself (UNIQUE-1). */
export function hasDeletedAxis(cfg: ScopeConfigLiteral | null): boolean {
	return cfg !== null && (cfg.softDelete || followedScopes(cfg).some((row) => hasDeletedAxis(row.scope)));
}

/**
 * Whether its rows are each one tenant's: by the entity's own column, or by that of a row it follows. A part of the tenant itself
 * has no tenant column and is still read only with it (TEN-2), so `scope.tenantScoped` alone doesn't answer this.
 */
export function hasTenantAxis(cfg: ScopeConfigLiteral | null): boolean {
	return cfg !== null && (cfg.tenantScoped || followedScopes(withoutSeenThrough(cfg)).some((row) => hasTenantAxis(row.scope)));
}

/** Whether this is the scope of the tenant's own table or of a kind of it (TEN-2): its axis is its `id`, not a tenant column. */
const isTheTenants = (scope: ScopeConfigLiteral): boolean => scope.tenantScoped && scope.tenantColumn === TENANT_ENTITY_COLUMN;

/** A scope with its tenant axis off, because the row that is read carries the same one, or `null` when what is left can drop no row. */
function tenantAxisOff(scope: ScopeConfigLiteral): ScopeConfigLiteral | null {
	const { tenantColumn: _tenantColumn, ...rest } = scope;
	const off: ScopeConfigLiteral = { ...rest, tenantScoped: false };
	return isUnscopedConfig(off) ? null : off;
}

/**
 * The scope a child's row follows, its base's. The tenant axis is off: the child carries the base's tenant column, pinned by a
 * composite key, or shares the `id` it is on (TEN-2). `null` when what is left cannot drop a row (a tenant-only or unscoped
 * base), so such a family emits what it did before PART-2.
 */
function baseScopeOf(table: string, scope: ScopeConfigLiteral | null): FollowedScope | null {
	const off = scope === null ? null : tenantAxisOff(scope);
	return off === null ? null : { table, scope: off };
}

/**
 * The `ownerScope` key of a part's scope literal (PART-2), or none. The owner's tenant axis is off, as a base's is: the part's
 * composite key pins its tenant. Nothing pins a part's to an owner that is the tenant itself (TEN-2), so that axis stays, and the
 * part is read only with its tenant's row, whether it is `tenant_scoped` or not.
 */
function ownerScopeOf(owner: EntityOwner | null): Pick<ScopeConfigLiteral, 'ownerScope'> {
	if (owner === null || owner.scope === null) return {};
	const scope = isTheTenants(owner.scope) ? owner.scope : tenantAxisOff(owner.scope);
	return scope === null ? {} : { ownerScope: { table: owner.table, scope, key: owner.key } };
}

/** A part's owner, as `entityScope` takes it: the owner's table export, the part's key prop, the owner's own scope. */
export interface EntityOwner {
	table: string;
	key: string;
	scope: ScopeConfigLiteral | null;
}

/** The `part_of` relationship of a definition (P1: at most one), or none. */
function partOfRelationship(def: Pick<EntityDefinition, 'relationships'>) {
	return Object.values(def.relationships ?? {}).find((rel) => rel && ownsTarget(rel)) ?? null;
}

/**
 * The behaviors an entity HAS: those it declares, in either YAML form, plus those
 * its pattern(s) imply (ADR-031) — the same helper the repository's `behaviors`
 * come from (`entity-locals.js`). Reading only the declared ones would let a
 * pattern that implies `soft_delete` filter deleted rows in the repository while
 * every hop, `SCOPES` and `inScope` did not: one declaration, two postures
 * (charter I1; READ-1 review #9).
 *
 * `requireImpliedBehaviors`, not the skipping form: a pattern this process never
 * registered (an app pattern the caller did not load) throws rather than
 * narrowing the scope. The CLI's manifest step loads them first
 * (`regenerateRelationsManifest`).
 */
export function behaviorNames(def: EntityDefinition): Set<string> {
	return new Set([
		...(def.behaviors ?? []).map((b) => (typeof b === 'string' ? b : b.name)),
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
 * There is no posture to choose (USER-1): a traversal into a table with a tenant
 * or a user axis and no ambient requester throws at query BUILD rather than
 * reading everyone's rows.
 *
 * Returns `null` when nothing is declared, so the manifest for an unscoped graph
 * is byte-identical to REL-1's.
 */
export function entityScope(
	def: EntityDefinition,
	tenancyColumn: string,
	/**
	 * The entity that is the tenant itself (TEN-2), `null` when the tenant is outside the app. Its scope is its own `id`, and
	 * so is each of its kinds', which share it. Required: left out, that one table would read as everybody's.
	 */
	tenantEntity: string | null,
	/**
	 * A child's base (`inherits:`, RFC-0006 §2.3): the base's definition, table export and own scope. The child's
	 * tenancy is the base's (`resolveChildTenancy`, the column it carries a copy of), and its lifecycle is the base's,
	 * reached through `baseScope` — the child declares none of it (R5) — including a base's `ownerScope` when the base is
	 * a part (PART-2). Required for a child: a child scoped without its base would read unscoped, an absent input read as
	 * permissive (CLAUDE.md gate rule (c)).
	 */
	base?: { def: EntityDefinition; table: string; scope: ScopeConfigLiteral | null } | null,
	/**
	 * A part's owner (`part_of`, PART-2): the owner's table export, the part's key prop, and the owner's own scope.
	 * Required for a part, as `base` is for a child; `scopeOfEntity` supplies both.
	 */
	owner?: EntityOwner | null,
	/**
	 * A family base's children whose owner can drop a row (FAM-2); empty for the base a child follows. Required for a base,
	 * as `owner` is for a part.
	 */
	children?: readonly ChildScopeLiteral[],
	/** A person's membership (`seen_through`, PEOPLE-1). Required for one, as `owner` is for a part. */
	seenThrough?: ScopeConfigLiteral['seenThrough'] | null,
): ScopeConfigLiteral | null {
	if (def.seen_through !== undefined && !seenThrough) {
		throw new Error(
			`relations: '${def.entity.name}' is seen_through '${def.seen_through}' but that was not supplied — its scope cannot be derived.`,
		);
	}
	if (def.discriminator !== undefined && children === undefined) {
		throw new Error(
			`relations: '${def.entity.name}' is a family base but its children were not supplied — its scope cannot be derived.`,
		);
	}
	const partOf = partOfRelationship(def);
	if (partOf !== null && !owner) {
		throw new Error(
			`relations: '${def.entity.name}' is part_of '${partOf.target}' but its owner was not supplied — ` +
				'its scope cannot be derived.',
		);
	}
	if (inheritsOf(def) !== null) {
		if (!base) {
			throw new Error(
				`relations: '${def.entity.name}' inherits '${inheritsOf(def)?.base}' but its base was not supplied — ` +
					'its scope cannot be derived.',
			);
		}
		const tenancy = base.def.entity.name === tenantEntity ? { prop: TENANT_ENTITY_COLUMN } : resolveChildTenancy(base.def.entity.name, base.def, tenancyColumn);
		const baseScope = baseScopeOf(base.table, base.scope);
		const cfg: ScopeConfigLiteral = {
			tenantScoped: tenancy !== null,
			...(tenancy ? { tenantColumn: tenancy.prop } : {}),
			softDelete: false,
			userTracking: false,
			// A tenant-only family emits nothing here: the child's own tenant column
			// carries the scope.
			...(baseScope === null ? {} : { baseScope }),
			...ownerScopeOf(owner ?? null),
		};
		return isUnscopedConfig(cfg) ? null : cfg;
	}
	const names = behaviorNames(def);
	const tenancy = def.entity.name === tenantEntity ? { prop: TENANT_ENTITY_COLUMN } : resolveTenancy(def.entity.name, def, tenancyColumn);
	const cfg: ScopeConfigLiteral = {
		tenantScoped: tenancy !== null,
		...(tenancy ? { tenantColumn: tenancy.prop } : {}),
		softDelete: names.has('soft_delete'),
		userTracking: names.has('user_tracking'),
		...ownerScopeOf(owner ?? null),
		...(children === undefined || children.length === 0 ? {} : { children }),
		...(seenThrough ? { seenThrough } : {}),
	};
	return isUnscopedConfig(cfg) ? null : cfg;
}

/**
 * What a tenant's row can still be dropped for when it is read by its own tenant, or `null` for nothing: its lifecycle, its user,
 * and those of the rows it follows. The tenant axis of a followed row says nothing more here: a `tenant_scoped` part shares its
 * owner's tenant, a kind its base's, and a part of the tenant itself is keyed by its tenant column (P5, TEN-2).
 */
function besidesItsTenant(scope: ScopeConfigLiteral): ScopeConfigLiteral | null {
	const { baseScope, ownerScope, children, ...own } = scope;
	const still = <T extends FollowedScope>(row: T | undefined): T[] => {
		const rest = row === undefined ? null : besidesItsTenant(row.scope);
		return rest === null ? [] : [{ ...row!, scope: rest }];
	};
	const [base] = still(baseScope);
	const [owner] = still(ownerScope);
	const kinds = (children ?? []).flatMap(({ table, ownerScope: of }) => still(of).map((rest) => ({ table, ownerScope: rest })));
	return tenantAxisOff({
		...own,
		...(base === undefined ? {} : { baseScope: base }),
		...(owner === undefined ? {} : { ownerScope: owner }),
		...(kinds.length === 0 ? {} : { children: kinds }),
	});
}

/**
 * Whether a row read by its own tenant can still be dropped: by its lifecycle, its user, or those of the rows it follows. The one
 * question a to-one hop's nullability (`hopCanDropTarget`) and a checked reference (REF-2) both ask. What a child must carry of its
 * base's scope (`baseScopeOf`) is another one.
 */
export function canDropRow(scope: ScopeConfigLiteral): boolean {
	return besidesItsTenant(scope) !== null;
}

/**
 * Whether a hop's `where` can drop a row the FK points at — so a to-one
 * include can be `null` even over a NOT NULL FK. `key` is the source's key column, as a property.
 *
 * `softDelete` (the target row is deleted) and `userTracking` (it belongs to
 * another user) are ordinary states of valid data, so either one counts, on the target or on a row it follows (a child's
 * base, a part's owner, a base's child's owner).
 *
 * The tenant axis counts only when the SOURCE is not tenant-scoped. A
 * tenant-scoped source row and its target are read under the same tenant, so
 * a NOT NULL FK onto another tenant's row is not a case for the type to carry:
 * the key between them holds the tenant too (KEY-1), so the database refuses it, and
 * widening every tenant-scoped to-one would push a null check onto every
 * reader of valid data. An unscoped source (a global table) reads every
 * tenant's rows, so the hop drops each one whose target is outside the
 * requester's tenant: valid data, read as `null`.
 *
 * One target is another tenant's as a matter of course: the tenant itself (TEN-2). The source's own tenant column can't name
 * another, but `transfer.to_household_id` or `household.parent_id` does, and so may a key onto a part of a household that has
 * no tenant column.
 */
export function hopCanDropTarget(sourceScope: ScopeConfigLiteral | null, targetScope: ScopeConfigLiteral | null, key: string): boolean {
	if (targetScope === null) return false;
	// No tenant of its own that the source could share: whatever its scope has, it can drop a row.
	if (!targetScope.tenantScoped) return !isUnscopedConfig(targetScope);
	if (canDropRow(targetScope) || !(sourceScope?.tenantScoped ?? false)) return true;
	return isTheTenants(targetScope) && key !== sourceScope?.tenantColumn;
}

/**
 * `optional` for a key-holding edge (`belongs_to`, `part_of`) — whether the include's result may be null.
 *
 * A `part_of` never is (PART-2): its key is NOT NULL (PART-1), and a part is in scope only while its owner is
 * (`ownerScope`), so a part that was read has an owner that is read too — the exception a family child's edge to its
 * base makes (RFC-0006 §3.1). `owns`, read from `RELATIONSHIP_KINDS` through `ownsTarget`, is that fact.
 *
 * The FK column's nullability, by the one rule the entity template emits the
 * column with (`foreignKeyColumnNullable`, `field-nullability.ts`): an explicit
 * relationship `nullable:` wins, else the FK field's own `nullable:`, else NOT
 * NULL — not optional (#613, #850). A NOT NULL FK is still optional when the
 * hop's scope can filter its target out (`hopCanDropTarget`) — REL-2's hop
 * `where` makes the include `null` at runtime, and the type must say so
 * (#850). A `cross_tenant` reference (KEY-1) may name another tenant's row, which
 * that same `where` leaves out, when the target is tenant-scoped. A target that
 * holds a tenant without being so (a membership) has no such `where`: it is read
 * whole, whoever's it is.
 */
export function belongsToOptional(
	def: Pick<EntityDefinition, 'fields'>,
	rel: { readonly type?: string | null; readonly foreign_key: string; readonly nullable?: boolean | null; readonly cross_tenant?: true | null },
	sourceScope: ScopeConfigLiteral | null,
	targetScope: ScopeConfigLiteral | null,
): boolean {
	if (ownsTarget(rel)) return false;
	return (
		(rel.cross_tenant === true && targetScope?.tenantScoped === true) ||
		foreignKeyColumnNullable(rel.nullable ?? undefined, def.fields[rel.foreign_key]) ||
		hopCanDropTarget(sourceScope, targetScope, camelCase(rel.foreign_key))
	);
}

/**
 * An entity's scope by name, its family base supplied when it is a child — the one way the manifest scopes an entity
 * (`buildRelationGraph`'s hops), shared with the shapes' reference nullability (SHAPES-1), which reads
 * `belongsToOptional` over the same two scopes. `definitionOf` may hold raw YAML: `behaviors:` defaults to none, as
 * the schema defaults it. `definitions` is the whole set: a base's scope is read from its children's YAML (FAM-2), and which
 * entity is the tenant itself from everybody's keys (TEN-2). It throws when that can't be said (`tenantEntityName`).
 */
export function scopeOfEntity(entityName: string, input: ScopeSet): ScopeConfigLiteral | null {
	return scopeWalk(entityName, { ...input, tenantEntity: tenantEntityName(input.definitions(), input) }, []);
}

/** The set a scope is derived over, and what the project says of tenancy. */
export interface ScopeSet extends TenancyProject {
	definitions: () => Iterable<EntityDefinition>;
	definitionOf: (name: string) => EntityDefinition | null | undefined;
	pluralOf: (name: string) => string | undefined;
}

/** The set, with the entity that is the tenant itself, found once for the whole walk. */
type ScopeWalk = ScopeSet & { readonly tenantEntity: string | null };

/**
 * A link's scope (`pattern: Junction`, LINK-1): in scope exactly when both its ends are. A junction declares nothing, so
 * this is all of it: every axis off, plus the ends whose own scope can drop a row, in `between:` order. `null` when
 * neither can.
 */
export function scopeOfLink(
	ends: ReadonlyArray<{ table: string; key: string; scope: ScopeConfigLiteral | null }>,
): ScopeConfigLiteral | null {
	const scoped = ends.flatMap(({ table, key, scope }) => (scope === null ? [] : [{ table, key, scope }]));
	if (scoped.length === 0) return null;
	return { tenantScoped: false, softDelete: false, userTracking: false, ends: scoped };
}

/**
 * `scopeOfEntity`, carrying the chain walked so far: a part's scope holds its owner's, and a child's its base's (which
 * holds the base's owner's when the base is a part, PART-2), and a base's its children's owners' (FAM-2). `followedBase`
 * is the walk from a child into its base, which leaves the children out. The parser takes the same steps, to refuse a loop
 * and to render what reads a scope (`src/parser/scope-steps.ts`): change both, or `scope-steps.test.ts` fails.
 */
function scopeWalk(
	entityName: string,
	input: ScopeWalk,
	chain: readonly string[],
	followedBase = false,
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
	const owner = ownerOf(entityName, def, input, chain);
	const decl = inheritsOf(def);
	if (decl === null) {
		const children = followedBase || def.discriminator === undefined ? [] : childrenOf(entityName, input, chain);
		return entityScope(def, input.tenancyColumn, input.tenantEntity, null, owner, children, seenThroughOf(def, input, chain));
	}
	const baseDef = parsed(decl.base);
	const basePlural = input.pluralOf(decl.base);
	if (!baseDef || !basePlural) {
		throw new Error(
			`relations: '${entityName}' inherits '${decl.base}', which is not in the entity set — ` +
				"the child's scope cannot be derived.",
		);
	}
	const baseScope = scopeWalk(decl.base, input, [...chain, entityName], true);
	return entityScope(def, input.tenancyColumn, input.tenantEntity, { def: baseDef, table: basePlural, scope: baseScope }, owner);
}

/** The derivation's own word for a scope that is read from itself, by the entities it went through. */
export class ScopeCycleError extends Error {
	constructor(
		readonly through: readonly string[],
		why: string,
	) {
		super(`relations: ${why}, which closes a cycle (${through.join(' → ')}) — its scope cannot be derived.`);
	}
}

/**
 * A person's membership (`seen_through`, PEOPLE-1), or `null`: its table export, its key onto the person and its own scope with the
 * tenant axis on, whatever it declares. `validate-people.ts` has refused, in `membershipOf`'s words, one that can't say it.
 */
function seenThroughOf(def: EntityDefinition, input: ScopeWalk, chain: readonly string[]): NonNullable<ScopeConfigLiteral['seenThrough']> | null {
	const name = def.seen_through;
	if (name === undefined) return null;
	const person = def.entity.name;
	const says = `'${person}' seen_through: '${name}'`;
	if (chain.includes(name)) throw new ScopeCycleError([...chain, person, name], `'${person}' is seen_through '${name}'`);
	const membership = input.definitionOf(name);
	const table = input.pluralOf(name);
	if (!membership || !table) throw new Error(`relations: ${says}, which is not in the entity set — the scope of '${person}' cannot be derived.`);
	const said = membershipOf(membership, person, input);
	if ('problem' in said) throw new Error(`relations: ${says} ${said.problem}`);
	const own = scopeWalk(name, input, [...chain, person]) ?? { softDelete: false, userTracking: false };
	return { table, key: camelCase(said.key), scope: { ...own, tenantScoped: true, tenantColumn: camelCase(said.tenantColumn) } };
}

/**
 * A base's children whose owner can drop a row (FAM-2), by table name: each child's own `ownerScope`, derived by the same
 * walk as the child's.
 */
function childrenOf(
	baseName: string,
	input: ScopeWalk,
	chain: readonly string[],
): ChildScopeLiteral[] {
	const out: ChildScopeLiteral[] = [];
	for (const def of input.definitions()) {
		if (inheritsOf(def)?.base !== baseName) continue;
		const name = def.entity.name;
		const { ownerScope } = ownerScopeOf(ownerOf(name, def, input, [...chain, baseName]));
		if (ownerScope === undefined) continue;
		const table = input.pluralOf(name);
		if (!table) {
			throw new Error(`relations: '${name}' inherits '${baseName}', but is not in the entity set — the base's scope cannot be derived.`);
		}
		out.push({ table, ownerScope });
	}
	return out.sort((a, b) => a.table.localeCompare(b.table));
}

/**
 * A part's owner, for its `ownerScope`: the owner's table export, the part's key prop and the owner's own scope (which
 * holds ITS owner's, for a chain). `null` for an entity that is not a part. P1 allows one `part_of` and P3 no cycle, through
 * a family either; the chain check here only keeps an unvalidated set from recursing forever.
 */
function ownerOf(
	entityName: string,
	def: EntityDefinition,
	input: ScopeWalk,
	chain: readonly string[],
): EntityOwner | null {
	const owned = partOfRelationship(def);
	if (!owned?.target || !owned.foreign_key) return null;
	if (chain.includes(owned.target) || owned.target === entityName) {
		throw new ScopeCycleError([...chain, entityName, owned.target], `'${entityName}' is part_of '${owned.target}'`);
	}
	const table = input.pluralOf(owned.target);
	if (!table) {
		throw new Error(
			`relations: '${entityName}' is part_of '${owned.target}', which is not in the entity set — ` +
				"the part's scope cannot be derived.",
		);
	}
	return {
		table,
		key: camelCase(owned.foreign_key),
		scope: scopeWalk(owned.target, input, [...chain, entityName]),
	};
}

/** The constant a repository reads its checked references from (REF-2): `accountNotes` → `ACCOUNT_NOTES_REFERENCES`. */
export function referencesConstName(table: string): string {
	return scopeConstName(table).replace(/_SCOPE$/, '_REFERENCES');
}

/** A key a write may name only for a row its writer can read (REF-2): structurally the runtime's `LinkEnd`. */
export interface CheckedReference {
	/** The target's schema export. */
	table: string;
	/** The referring column's property. */
	key: string;
	/** The property of the target's column the key names; absent when that is `id`. */
	column?: string;
	/** What is asked of the target's row, as it is asked: its own scope, or for `cross_tenant` that with every tenant axis off. */
	scope: ScopeConfigLiteral;
	/** Whether `scope` is the target's whole scope, so the manifest names its constant. */
	whole: boolean;
}

/** A key codegen prints a foreign key for. */
interface DeclaredKey {
	column: string;
	target: string;
	targetColumn: string;
	/** A field's `foreign_key:` holds the one column, so it carries the tenant only when it is the tenant's. */
	field: boolean;
	crossTenant: boolean;
	/** The key that makes a person visible (`seen_through`, PEOPLE-1), which so can't ask whether they already are. */
	makesVisible?: true;
}

/** A field's `foreign_key:` onto a generated entity's table; a table the app owns gets no foreign key, so no entry. */
function fieldKeys(
	fields: Iterable<[string, { readonly foreign_key?: string | null }]>,
	input: ScopeSet,
): DeclaredKey[] {
	const byTable = new Map<string, string>();
	for (const def of input.definitions()) byTable.set(sqlTableName(def.entity, input.tablePrefix), def.entity.name);
	const out: DeclaredKey[] = [];
	for (const [column, field] of fields) {
		if (!field.foreign_key?.includes('.')) continue;
		const [table, targetColumn] = field.foreign_key.split('.') as [string, string];
		const target = byTable.get(table);
		if (target !== undefined) out.push({ column, target, targetColumn, field: true, crossTenant: false });
	}
	return out;
}

/**
 * The entries for the keys of one table: one for each target a column names, and a table under one scope once. A key is checked when its target can drop a row
 * inside the tenant, or when the target is a tenant's and the key doesn't hold it to this row's: another tenant's id is then as
 * good to the database as this one's (TEN-2). `cross_tenant: true` says it may name one, so there only whose row it is is asked.
 */
function checked(keys: readonly DeclaredKey[], source: ScopeConfigLiteral | null, input: ScopeSet): CheckedReference[] {
	// The tenant column this row carries; the tenant's own `id` is no column a key could be held by.
	const own = source !== null && source.tenantScoped && !isTheTenants(source) ? source.tenantColumn : undefined;
	const out: CheckedReference[] = [];
	const listed = new Set<string>();
	for (const key of keys) {
		// A target that isn't in the set has no table here (the manifest warns of it and leaves its edge out).
		const table = input.pluralOf(key.target);
		if (table === undefined || !input.definitionOf(key.target)) continue;
		const of = scopeOfEntity(key.target, input);
		const scope = of !== null && key.makesVisible ? withoutSeenThrough(of) : of;
		if (scope === null || isUnscopedConfig(scope)) continue;
		const prop = camelCase(key.column);
		// KEY-1: a reference's key takes the tenant along when both rows have the column.
		const carried = own !== undefined && (prop === own || (!key.field && scope.tenantScoped && !isTheTenants(scope)));
		const everyAxis = !key.crossTenant || !hasTenantAxis(scope);
		const asked = everyAxis ? scope : besidesItsTenant(scope);
		if (asked === null || !(canDropRow(scope) || (!key.crossTenant && !carried && hasTenantAxis(scope)))) continue;
		const column = camelCase(key.targetColumn);
		const entry = JSON.stringify([prop, table, column, asked]);
		if (listed.has(entry)) continue;
		listed.add(entry);
		out.push({ table, key: prop, ...(column === 'id' ? {} : { column }), scope: asked, whole: everyAxis && !key.makesVisible });
	}
	return out;
}

/**
 * An entity's checked references (REF-2 §1): its `belongs_to`s, its to-one roles and its fields' `foreign_key:`s. A part's owner
 * and a version's are asked by `ownerScope` (and a junction's ends by `ends`), so another relationship onto that row by the same
 * column adds nothing. A field's `foreign_key:` on a column a relationship holds prints no key, so it isn't here either.
 */
export function checkedReferencesOf(entityName: string, input: ScopeSet): CheckedReference[] {
	const def = input.definitionOf(entityName);
	if (!def) throw new Error(`relations: entity '${entityName}' has no loaded definition — its references cannot be derived.`);
	const relationships = [
		...Object.values(def.relationships ?? {}),
		...Object.values(deriveRoleRelationships(def.roles as Record<string, RoleDefinition> | undefined)),
	];
	const holding = relationships.filter((rel) => rel && holdsKey(rel) && rel.foreign_key);
	const held = new Set(holding.map((rel) => rel.foreign_key));
	const followed = new Set(holding.filter((rel) => ownsTarget(rel) || isVersionOf(rel)).map((rel) => `${rel.foreign_key} ${rel.target}`));
	const declared: DeclaredKey[] = [];
	for (const rel of holding) {
		if (followed.has(`${rel.foreign_key} ${rel.target}`)) continue;
		const makesVisible = input.definitionOf(rel.target)?.seen_through === entityName;
		declared.push({ column: rel.foreign_key, target: rel.target, targetColumn: 'id', field: false, crossTenant: rel.cross_tenant === true, ...(makesVisible ? { makesVisible } : {}) });
	}
	const keys = [...declared, ...fieldKeys(Object.entries(def.fields ?? {}).filter(([column]) => !held.has(column)), input)];
	return checked(keys, scopeOfEntity(entityName, input), input);
}

/**
 * The checked references of a junction's payload (REF-2): its `foreign_key:` fields. `null` when it has no key onto a generated
 * table, so it names no list; otherwise it does, empty or not, because `entity new` rewrites the manifest and not its files. A
 * junction row has no tenant column, and its ends are asked by `ends`.
 */
export function checkedReferencesOfPayload(
	fields: Record<string, { readonly foreign_key?: string | null }>,
	input: ScopeSet,
): CheckedReference[] | null {
	const keys = fieldKeys(Object.entries(fields), input);
	return keys.length === 0 ? null : checked(keys, null, input);
}
