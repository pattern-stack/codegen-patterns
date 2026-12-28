/**
 * Relations emitter — YAML → relation edges (ADR-044, REL-1).
 *
 * The ONLY place relationship semantics live for the manifest. Everything here
 * derives from a declaration in the entity YAML (`relationships:`) or a junction
 * YAML (`between:`) — nothing is recovered by introspecting Drizzle, the emitted
 * schema files, or the database (charter I1).
 */

import pluralize from 'pluralize';

import type { EntityDefinition } from '../../schema/entity-definition.schema';
import type { JunctionDefinition } from '../../schema/junction-definition.schema';
import { familyRelationKey, inheritsOf, inheritsRelationId } from '../../schema/inheritance';
import { deriveRoleRelationships, roleRelationId, type RoleDefinition } from '../../roles/derive';
// The scope rule (and `belongsToOptional`) is its own hygen-safe module; re-exported here, where the manifest reads it.
import {
	behaviorNames,
	belongsToOptional,
	checkedReferencesOf,
	checkedReferencesOfPayload,
	entityScope,
	hopCanDropTarget,
	scopeOfEntity,
	scopeOfLink,
	type CheckedReference,
} from './scope.js';
export { belongsToOptional, entityScope, hopCanDropTarget, scopeOfEntity };
import {
	camelCase,
	RelationKeyCollisionError,
	RelationNamesColumnError,
	type ColumnRef,
	type EntityRegistryEntry,
	type RelationEdge,
	type RelationsEmitContext,
	type ScopeConfigLiteral,
} from './types';
import { deriveCascades } from '../../derived/cascades/index.js';
import { entityTableColumns } from '../../derived/tables/entity.js';
import { junctionTable } from '../../derived/tables/junction.js';
import { holdsKey, isVersionOf, ownsTarget, relationshipKind } from '../../schema/relationship-kinds.js';
import { LIVE_VERSION, versionTreesOf } from '../../schema/versions.js';

export interface RelationGraph {
	/** Edges grouped by source table, both levels in deterministic order. */
	tables: Array<{ table: string; edges: RelationEdge[] }>;
	/** Non-fatal problems (an unresolvable target, a junction endpoint with no YAML). */
	warnings: string[];
	/**
	 * Every table's scope (`null` = none), table-sorted — not only hop targets: a
	 * table nothing points at still has a root, and a read outside a repository
	 * needs its scope (READ-1 §5, #843). An entity's is what it declares; a
	 * junction's is its two ends' (`scopeOfLink`, LINK-1).
	 */
	tableScopes: Array<{ table: string; scope: ScopeConfigLiteral | null }>;
	/**
	 * The keys each table's writes are checked over (REF-2), table-sorted. A table with none is absent, but for a junction
	 * with a key in its payload.
	 */
	references: Array<{ table: string; entries: CheckedReference[] }>;
	/** Every version entity's tree (VERSION-1), by table export and column property, table-sorted. */
	versionTrees: VersionTreeLiteral[];
	/**
	 * What a hard delete follows to reach a family child (FAM-1, `deriveCascades`), by table export and column prop,
	 * table-sorted. A table a delete reaches none from is absent.
	 */
	cascades: Array<{ table: string; steps: CascadeStepLiteral[] }>;
}

/** One `CASCADES` step as the manifest prints it: the runtime's `CascadeStep`. */
export interface CascadeStepLiteral {
	to: string;
	key: string;
	base?: string;
}

/** A version's tree as the manifest prints it: structurally the runtime's `VersionTree`, tables by their export. */
export interface VersionTreeLiteral {
	entity: string;
	table: string;
	timestamps: boolean;
	owner: { entity: string; table: string; key: string };
	parts: Array<{ entity: string; table: string; key: string; of: string; refs: Array<{ key: string; of: string }>; timestamps: boolean }>;
}

/**
 * The version trees of an entity set (`version_of`, VERSION-1), as the manifest prints them. Throws on a tree whose
 * entities refer to each other in a circle, or that reaches an entity with no definition: the validator refuses both
 * with a message for the author, and a tree left out here would print repositories that guard nothing.
 */
function versionTrees(ctx: RelationsEmitContext, registry: ReadonlyMap<string, EntityRegistryEntry>): VersionTreeLiteral[] {
	const entity = (name: string, version: string) => {
		const def = ctx.definitions.get(name);
		const entry = registry.get(name);
		if (!def || !entry) throw new Error(`relations: '${name}', in the version tree of '${version}', is not in the entity set.`);
		return { table: entry.plural, timestamps: behaviorNames(def).has('timestamps') };
	};
	return versionTreesOf(ctx.definitions.values())
		.filter((tree) => registry.has(tree.version))
		.map((tree) => {
			if (tree.cycle !== null) {
				throw new Error(`relations: '${tree.version}' has no copy order: ${tree.cycle.join(', ')} refer to each other in a circle.`);
			}
			const version = entity(tree.version, tree.version);
			return {
				entity: tree.version,
				...version,
				owner: { entity: tree.owner, table: entity(tree.owner, tree.version).table, key: camelCase(tree.ownerKey) },
				parts: tree.parts.map((part) => {
					const { table, timestamps } = entity(part.entity, tree.version);
					const refs = part.refs.map((ref) => ({ key: camelCase(ref.key), of: entity(ref.of, tree.version).table }));
					return { entity: part.entity, table, key: camelCase(part.key), of: entity(part.of, tree.version).table, refs, timestamps };
				}),
			};
		})
		.sort((a, b) => a.table.localeCompare(b.table));
}

/**
 * Junction identity, derived exactly as `templates/junction/new/prompt.js` does
 * (`deriveJunctionName` / `deriveTableName`, `:81-84`, `:236-240`): the pairing
 * IS the name (`JunctionDefinitionSchema` is `.strict()` and declares no `name`
 * or `table` key), the table is its plural, and the exported const is that
 * plural camelCased.
 */
export function junctionIdentity(def: JunctionDefinition): {
	name: string;
	plural: string;
	tableVar: string;
} {
	const name = `${def.between[0]}_${def.between[1]}`;
	const plural = pluralize(name);
	return { name, plural, tableVar: camelCase(plural) };
}

/** `account_id` → `accountId`; the junction FK column property for an endpoint. */
function junctionFkColumn(entityName: string): string {
	return camelCase(`${entityName}_id`);
}






/** Add an edge, failing loudly on a duplicate key for the same table. */
function push(
	byTable: Map<string, Map<string, RelationEdge>>,
	edge: RelationEdge,
): void {
	let table = byTable.get(edge.sourceTable);
	if (!table) {
		table = new Map();
		byTable.set(edge.sourceTable, table);
	}
	const existing = table.get(edge.key);
	if (existing) {
		throw new RelationKeyCollisionError(
			edge.sourceTable,
			edge.key,
			existing.origin,
			edge.origin,
		);
	}
	table.set(edge.key, edge);
}

/**
 * Build the whole relation graph from the emit context.
 *
 * Throws {@link RelationKeyCollisionError} when two declarations claim the same
 * key on one table, and {@link RelationNamesColumnError} when one has the name of a column of its table. Everything else that cannot be resolved (a `target:` with no
 * YAML, a junction endpoint with no YAML) is skipped with a warning — those
 * entities have no table in the schema barrel either, so an edge to them could
 * not compile.
 */
export function buildRelationGraph(ctx: RelationsEmitContext): RelationGraph {
	const byTable = new Map<string, Map<string, RelationEdge>>();
	const warnings: string[] = [];

	const registry = new Map<string, EntityRegistryEntry>(
		ctx.entities.map((e) => [e.name, e]),
	);

	// Every edge carries its TARGET's declared scope, because `relationToSQL`
	// applies a relation's `where` to the target table (REL-2 §1.6). Resolved once
	// here, from the target's own YAML — the same registry-first rule naming uses.
	// Called only for an entity the registry resolved, which has a YAML — so a
	// missing definition is a broken context, not an unscoped entity. It throws:
	// `null` here would emit the entity as UNSCOPED, an absent input read as
	// permissive (CLAUDE.md gate rule (c)).
	const scopes = new Map<string, ScopeConfigLiteral | null>();
	const scopeSet = {
		definitions: () => ctx.definitions.values(),
		definitionOf: (name: string) => ctx.definitions.get(name),
		pluralOf: (name: string) => registry.get(name)?.plural,
		tenancyColumn: ctx.tenancyColumn,
		tablePrefix: ctx.tablePrefix,
	};
	const references: RelationGraph['references'] = [];
	const scopeOf = (entityName: string): ScopeConfigLiteral | null => {
		if (!scopes.has(entityName)) {
			scopes.set(entityName, scopeOfEntity(entityName, scopeSet));
		}
		return scopes.get(entityName)!;
	};

	// ── declared `relationships:` ────────────────────────────────────────────
	for (const entity of ctx.entities) {
		const def = ctx.definitions.get(entity.name);
		if (!def?.relationships) continue;

		for (const [relName, rel] of Object.entries(def.relationships)) {
			const origin = `${entity.name}.relationships.${relName}`;

			// A transitive relationship (`through: 'owned_opportunities.updates'`)
			// is a PATH, not an edge: its `foreign_key` lives on the far end of the
			// path, not on a table adjacent to this one. Emitting it as a direct
			// edge `source.id → target.<foreign_key>` would join the wrong columns
			// and return wrong rows. Skipped until REL-2 decides real support
			// (docs/specs/REL-1.md §2).
			if (rel.through) {
				warnings.push(
					`${origin}: transitive relationship (through '${rel.through}') is not a direct edge — ` +
						`relation skipped (traversal through a path is REL-2's to design)`,
				);
				continue;
			}

			const target = registry.get(rel.target);
			if (!target) {
				warnings.push(
					`${origin}: target entity '${rel.target}' has no YAML in the entity set — relation skipped`,
				);
				continue;
			}

			const key = camelCase(relName);
			const fkColumn = camelCase(rel.foreign_key);

			if (holdsKey(rel)) {
				// FK lives on THIS table (`belongs_to`, `part_of`).
				push(byTable, {
					sourceTable: entity.plural,
					key,
					cardinality: 'one',
					targetTable: target.plural,
					from: { table: entity.plural, column: fkColumn },
					to: { table: target.plural, column: 'id' },
					// A part's edge to its owner is never null (PART-2): `belongsToOptional` reads `owns`.
					optional: belongsToOptional(
						def,
						{ type: rel.type, foreign_key: rel.foreign_key, nullable: rel.nullable, cross_tenant: rel.cross_tenant },
						scopeOf(entity.name),
						scopeOf(rel.target),
					),
					targetScope: scopeOf(rel.target),
					origin,
				});
				// ADR-048 §2 / PART-1: a part's owner gets its edge to the parts, keyed by `inverse`. The owner's
				// YAML does not name it; it is read from the part's, as a base's edges to its children are. One
				// relation, two edges, one origin (as `inherits:`).
				if (ownsTarget(rel)) {
					push(byTable, {
						sourceTable: target.plural,
						key: camelCase(rel.inverse ?? ''),
						cardinality: 'many',
						targetTable: entity.plural,
						from: { table: target.plural, column: 'id' },
						to: { table: entity.plural, column: fkColumn },
						targetScope: scopeOf(entity.name),
						origin,
					});
				}
				// VERSION-1: beside its versions, the owner reaches the one in force. To-one because the database holds
				// "one live version per owner"; null when none is. One relation, three edges, one origin.
				if (isVersionOf(rel)) {
					push(byTable, {
						sourceTable: target.plural,
						key: camelCase(LIVE_VERSION),
						cardinality: 'one',
						targetTable: entity.plural,
						from: { table: target.plural, column: 'id' },
						to: { table: entity.plural, column: fkColumn },
						optional: true,
						targetScope: scopeOf(entity.name),
						versionState: 'live',
						origin,
					});
				}
				continue;
			}

			// `has_many` / `has_one`: the declared foreign_key is the inverse FK,
			// living on the TARGET table.
			const { cardinality } = relationshipKind(rel.type);
			push(byTable, {
				sourceTable: entity.plural,
				key,
				cardinality,
				targetTable: target.plural,
				from: { table: entity.plural, column: 'id' },
				to: { table: target.plural, column: fkColumn },
				// An inverse to-one row (`has_one`) may simply not exist.
				...(cardinality === 'one' ? { optional: true } : {}),
				targetScope: scopeOf(rel.target),
				origin,
			});
		}
	}

	// ── `inherits:` — two edges per child (RFC-0006 §3.1) ────────────────────
	//
	// The child's primary key IS the base row's id, so both edges join id → id:
	// child → base (`<base name>`, to-one) and base → child (`<child name>`,
	// to-one, one per child). Relation keys are the entity names camelCased, like
	// every other key in the manifest; R4 keeps them clear of the declared ones,
	// and `push` throws on a collision anyway.
	for (const entity of ctx.entities) {
		const def = ctx.definitions.get(entity.name);
		const decl = def ? inheritsOf(def) : null;
		if (decl === null) continue;
		const origin = inheritsRelationId(entity.name);
		// Derived first: `scopeOf` throws for a child whose base is not in the entity set (its scope cannot be
		// derived without it), so a missing base is one error, and past this line the base resolves.
		const childScope = scopeOf(entity.name);
		const base = registry.get(decl.base)!;
		push(byTable, {
			sourceTable: entity.plural,
			key: familyRelationKey(decl.base),
			cardinality: 'one',
			targetTable: base.plural,
			from: { table: entity.plural, column: 'id' },
			to: { table: base.plural, column: 'id' },
			// The documented exception to `hopCanDropTarget` (RFC-0006 §3.1): the base's
			// scope WOULD let this hop drop its target (a soft-deleted base), but the
			// child's own scope already requires its base row to be in scope (§2.3,
			// `baseScope`), so a child row that was read has a base row that is read
			// too. The edge is never null, and the type says so.
			optional: false,
			targetScope: scopeOf(decl.base),
			inherits: 'base',
			origin,
		});
		push(byTable, {
			sourceTable: base.plural,
			key: familyRelationKey(entity.name),
			cardinality: 'one',
			targetTable: entity.plural,
			from: { table: base.plural, column: 'id' },
			to: { table: entity.plural, column: 'id' },
			// A base row of another kind has no row here.
			optional: true,
			targetScope: childScope,
			inherits: 'child',
			origin,
		});
	}

	// ── junctions: the many-to-many hop plus the junction's own two edges ────
	//
	// `expose_on_parent` is NOT consulted here: it governs the parent SERVICE's
	// fan-out methods (CGP-60), not the graph. Internal navigability defaults to
	// every declared relationship (PLAN §5A.6); HTTP exposure is REL-2's
	// allowlist.
	const linkScopes: RelationGraph['tableScopes'] = [];
	for (const junction of ctx.junctions) {
		const { name, plural, tableVar } = junctionIdentity(junction);
		const origin = `junction ${name}`;
		const [leftName, rightName] = junction.between;
		const left = registry.get(leftName);
		const right = registry.get(rightName);
		if (!left || !right) {
			const missing = [!left ? leftName : null, !right ? rightName : null]
				.filter(Boolean)
				.join(', ');
			warnings.push(
				`${origin}: endpoint entit${missing.includes(',') ? 'ies' : 'y'} '${missing}' ` +
					`ha${missing.includes(',') ? 've' : 's'} no YAML in the entity set — junction relations skipped`,
			);
			continue;
		}

		const leftFk = junctionFkColumn(leftName);
		const rightFk = junctionFkColumn(rightName);
		const linkScope = scopeOfLink([
			{ table: left.plural, key: leftFk, scope: scopeOf(leftName) },
			{ table: right.plural, key: rightFk, scope: scopeOf(rightName) },
		]);
		linkScopes.push({ table: tableVar, scope: linkScope });
		const payload = checkedReferencesOfPayload((junction.fields ?? {}) as Record<string, { foreign_key?: string }>, scopeSet);
		if (payload !== null) references.push({ table: tableVar, entries: payload });
		const through = (column: string): ColumnRef['through'] => ({
			table: tableVar,
			column,
		});

		// A ↔ B, through the junction.
		push(byTable, {
			sourceTable: left.plural,
			key: camelCase(right.plural),
			cardinality: 'many',
			targetTable: right.plural,
			from: { table: left.plural, column: 'id', through: through(leftFk) },
			to: { table: right.plural, column: 'id', through: through(rightFk) },
			targetScope: scopeOf(rightName),
			origin,
		});
		push(byTable, {
			sourceTable: right.plural,
			key: camelCase(left.plural),
			cardinality: 'many',
			targetTable: left.plural,
			from: { table: right.plural, column: 'id', through: through(rightFk) },
			to: { table: left.plural, column: 'id', through: through(leftFk) },
			targetScope: scopeOf(leftName),
			origin,
		});

		// Each parent to the junction ROWS themselves — that is where the
		// junction's own columns (role, temporal window, provenance) live.
		push(byTable, {
			sourceTable: left.plural,
			key: camelCase(plural),
			cardinality: 'many',
			targetTable: tableVar,
			from: { table: left.plural, column: 'id' },
			to: { table: tableVar, column: leftFk },
			// Reading the parent is not enough to read its links: a global entity is
			// anyone's to read, and its links are not (LINK-1).
			targetScope: linkScope,
			origin,
		});
		push(byTable, {
			sourceTable: right.plural,
			key: camelCase(plural),
			cardinality: 'many',
			targetTable: tableVar,
			from: { table: right.plural, column: 'id' },
			to: { table: tableVar, column: rightFk },
			targetScope: linkScope,
			origin,
		});

		// The junction's own belongs_to edges. Never null, as a part's edge to its
		// owner is not (PART-2): the FK is NOT NULL, and a link is in scope only while
		// both its ends are, so a link that was read has both (LINK-1).
		push(byTable, {
			sourceTable: tableVar,
			key: camelCase(leftName),
			cardinality: 'one',
			targetTable: left.plural,
			from: { table: tableVar, column: leftFk },
			to: { table: left.plural, column: 'id' },
			optional: false,
			targetScope: scopeOf(leftName),
			origin,
		});
		push(byTable, {
			sourceTable: tableVar,
			key: camelCase(rightName),
			cardinality: 'one',
			targetTable: right.plural,
			from: { table: tableVar, column: rightFk },
			to: { table: right.plural, column: 'id' },
			optional: false,
			targetScope: scopeOf(rightName),
			origin,
		});
	}

	// ── `roles:` (CAP-2, ADR-041): a role is one more edge from the source table to the actor table ──
	//
	// Keyed by the role name camelCased, so two roles onto one actor (`host`, `organizer`) are two edges, and each
	// carries the actor's scope as every other hop does. No `alias` is needed: every edge here carries explicit
	// `from`/`to`, the only reason Drizzle would consult one (docs/specs/REL-1.md R2).
	//
	//  - `cardinality: one` is a `belongs_to` with a name. Its key column, nullability and the rest come from
	//    `deriveRoleRelationships`, the one place that equivalence is written, so the edge joins the column the
	//    table has, and `belongsToOptional` decides its optional exactly as for a declared `belongs_to`.
	//  - `cardinality: many` names the junction (`via:`) that already owns the pair: the same hop as the junction's
	//    own `<target plural>` edge, keyed by the role. Both stay; `push` refuses a role named like that edge.
	for (const entity of ctx.entities) {
		const def = ctx.definitions.get(entity.name);
		if (!def?.roles) continue;
		const derived = deriveRoleRelationships(def.roles as Record<string, RoleDefinition>);

		for (const [role, decl] of Object.entries(def.roles)) {
			const origin = roleRelationId(entity.name, role);
			const target = registry.get(decl.target);
			if (!target) {
				warnings.push(`${origin}: target entity '${decl.target}' has no YAML in the entity set — relation skipped`);
				continue;
			}
			const key = camelCase(role);

			if (decl.cardinality === 'one') {
				const rel = derived[role]!;
				push(byTable, {
					sourceTable: entity.plural,
					key,
					cardinality: 'one',
					targetTable: target.plural,
					from: { table: entity.plural, column: camelCase(rel.foreign_key) },
					to: { table: target.plural, column: 'id' },
					optional: belongsToOptional(def, rel, scopeOf(entity.name), scopeOf(decl.target)),
					targetScope: scopeOf(decl.target),
					origin,
				});
				continue;
			}

			const junction = ctx.junctions.find((j) => junctionIdentity(j).name === decl.via);
			if (!junction) {
				warnings.push(`${origin}: junction '${decl.via}' has no YAML in the junction set — relation skipped`);
				continue;
			}
			const { tableVar } = junctionIdentity(junction);
			push(byTable, {
				sourceTable: entity.plural,
				key,
				cardinality: 'many',
				targetTable: target.plural,
				from: { table: entity.plural, column: 'id', through: { table: tableVar, column: junctionFkColumn(entity.name) } },
				to: { table: target.plural, column: 'id', through: { table: tableVar, column: junctionFkColumn(decl.target) } },
				targetScope: scopeOf(decl.target),
				origin,
			});
		}
	}

	refuseColumnNames(ctx, byTable);

	const tables = [...byTable.entries()]
		.sort((a, b) => a[0].localeCompare(b[0]))
		.map(([table, edges]) => ({
			table,
			edges: [...edges.values()].sort((a, b) => a.key.localeCompare(b.key)),
		}));

	const tableScopes = [...ctx.entities.map((e) => ({ table: e.plural, scope: scopeOf(e.name) })), ...linkScopes].sort(
		(a, b) => a.table.localeCompare(b.table),
	);

	for (const entity of ctx.entities) {
		if (!ctx.definitions.has(entity.name)) continue;
		const entries = checkedReferencesOf(entity.name, scopeSet);
		if (entries.length > 0) references.push({ table: entity.plural, entries });
	}
	references.sort((a, b) => a.table.localeCompare(b.table));

	return { tables, warnings, tableScopes, references, versionTrees: versionTrees(ctx, registry), cascades: cascadesOf(ctx, registry) };
}

/** No relation has the name of a column of its own table, declared or added by codegen; the first that has one throws. */
function refuseColumnNames(ctx: RelationsEmitContext, byTable: ReadonlyMap<string, ReadonlyMap<string, RelationEdge>>): void {
	const refuse = (table: string, columns: readonly { prop: string; name: string }[]): void => {
		const edges = byTable.get(table);
		for (const { prop, name } of edges ? columns : []) {
			const edge = edges!.get(prop);
			if (edge) throw new RelationNamesColumnError(table, prop, name, edge.origin);
		}
	};
	const definitionOf = (name: string, why: string) => {
		const def = ctx.definitions.get(name);
		if (!def) throw new Error(`relations: ${why}, which is not in the entity set.`);
		return def;
	};
	for (const { name, plural } of ctx.entities) {
		const definition = ctx.definitions.get(name);
		// A time column's zone names no column, so the project's setting is not asked for.
		if (definition) refuse(plural, entityTableColumns({ definition, definitionOf, tenancyColumn: ctx.tenancyColumn, behaviorsTimezone: true }));
	}
	for (const junction of ctx.junctions) {
		refuse(junctionIdentity(junction).tableVar, junctionTable(junction).columns.map(({ name }) => ({ name, prop: camelCase(name) })));
	}
}

/** `deriveCascades`, its entity names and columns turned into the schema exports and props the manifest prints. */
function cascadesOf(
	ctx: RelationsEmitContext,
	registry: ReadonlyMap<string, EntityRegistryEntry>,
): RelationGraph['cascades'] {
	// Only entities with a table: an edge to any other is skipped with a warning above.
	const known = [...ctx.definitions.values()].filter((def) => registry.has(def.entity.name));
	const table = (name: string) => registry.get(name)!.plural;
	return [...deriveCascades(known)]
		.filter(([from]) => registry.has(from))
		.map(([from, steps]) => ({
			table: table(from),
			steps: steps.map((step) => ({
				to: table(step.to),
				key: camelCase(step.key),
				...(step.base === undefined ? {} : { base: table(step.base) }),
			})),
		}))
		.sort((a, b) => a.table.localeCompare(b.table));
}
