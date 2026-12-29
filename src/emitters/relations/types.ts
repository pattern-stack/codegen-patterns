/**
 * Relations emitter — shared types (ADR-044, REL-1).
 *
 * The manifest is a CROSS-ENTITY file: one `defineRelations()` per schema,
 * rendered from the full entity + junction set in one pass. So, like the
 * frontend emitter (ADR-038), it is a whole-set TS emitter rather than a hygen
 * template — there is no per-entity file to inject into.
 *
 * The context deliberately carries the RAW, zod-parsed `EntityDefinition`
 * rather than the analyzer's `ParsedEntity`: `ParsedRelationship` drops the
 * relationship's `nullable:`, which the `optional:` precedence in
 * `build-graph.ts` (`foreignKeyColumnNullable`) reads directly. Naming still comes from the cross-entity
 * registry — the target entity's own `plural`, never a re-pluralized string.
 */

import type { EntityRegistryEntry } from '../../parser/entity-registry';
import type { EntityDefinition } from '../../schema/entity-definition.schema';
import type { JunctionDefinition } from '../../schema/junction-definition.schema';

export type { EntityRegistryEntry } from '../../parser/entity-registry';

import type { VersionState } from '../../../runtime/base-classes/version-states.js';
import type { ScopeConfigLiteral } from './scope.js';
export { isUnscopedConfig, type ScopeConfigLiteral } from './scope.js';

/** One end of a relation, as a reference into the relations builder. */
export interface ColumnRef {
	/** Table identifier as exported from the generated schema barrel. */
	table: string;
	/** Drizzle column property name (camelCase). */
	column: string;
	/** Many-to-many hop: the junction column this end joins through. */
	through?: { table: string; column: string };
}

/**
 * One relation, as it will appear under `<sourceTable>.<key>` in the manifest.
 * `from`/`to` are ALWAYS populated — that is what makes `alias` unnecessary
 * (see docs/specs/REL-1.md R2): Drizzle only consults `alias` when a relation
 * omits them and its columns must be inferred from the reverse side.
 */
export interface RelationEdge {
	sourceTable: string;
	key: string;
	cardinality: 'one' | 'many';
	targetTable: string;
	from: ColumnRef;
	to: ColumnRef;
	/** `one()` only — drives the include's result nullability. */
	optional?: boolean;
	/**
	 * `inherits:` (RFC-0006 §3.1): which end of a joined-table inheritance pair this
	 * edge is — `'base'` on a child's edge to its base, `'child'` on a base's edge to
	 * one of its children. Absent on every other edge. Set at construction
	 * (`build-graph.ts`); the backend's `optional: false` on a child's edge is fixed there, not read back from this
	 * marker. The frontend emitter reads it to inner-join the child-to-base hop (S6).
	 */
	inherits?: 'base' | 'child';
	/**
	 * The TARGET table's scope, or `null` when it has none (a plain entity with no
	 * behaviors, or a junction between two such entities).
	 *
	 * This is what makes a traversal scoped by CONSTRUCTION: `relationToSQL`
	 * applies a relation's `where` to the target table, so the predicate travels
	 * with the relation and every consumer of it carries it — the `with:` lateral,
	 * the `where: { <relation>: … }` EXISTS form that an include-tree rewriter
	 * cannot see (REL-2 §1.4), and a hand-written `db.query.*` that never touches
	 * a repository.
	 *
	 * `null` keeps the manifest byte-identical to REL-1's output for a graph that
	 * declares no scope anywhere.
	 */
	targetScope: ScopeConfigLiteral | null;
	/**
	 * `version_of` (VERSION-1): the edge reaches only the target rows in this state (`price_lists.liveVersion`). The
	 * filter is the relation's, ANDed to the target's scope, so every reader of the edge carries it. Absent on an edge
	 * that reaches every row its key does. The frontend's joins take no filter, so it leaves such an edge out.
	 */
	versionState?: VersionState;
	/** Human-readable declaration site, used in collision messages. */
	origin: string;
}

/**
 * Whole-set emit context. `entities` is the registry set in deterministic
 * (name-sorted) order; `definitions` is keyed by entity name; `junctions` is
 * sorted by derived junction name. Builders never re-sort.
 */
export interface RelationsEmitContext {
	entities: EntityRegistryEntry[];
	definitions: Map<string, EntityDefinition>;
	junctions: JunctionDefinition[];
	/**
	 * Import specifier for the runtime's `scope-filters` module, resolved for the
	 * project's runtime mode (ADR-037). The manifest imports `hopScope` from it —
	 * the one cost of putting the per-hop predicate in the manifest (REL-2 §1.5):
	 * the file stops being a pure description of the graph. It is the same import
	 * the generated repositories already carry.
	 *
	 * Omitted ⇒ `@shared/base-classes/scope-filters` (the vendored form), which is
	 * what the emitter's own tests and `project init` use.
	 */
	scopeFiltersImport?: string;
	/**
	 * Import specifier for the runtime's `versions` module (VERSION-1), resolved as {@link scopeFiltersImport} is: a
	 * version's tree is typed by it, and the live edge's predicate comes from it. Omitted ⇒ `@shared/base-classes/versions`.
	 */
	versionsImport?: string;
	/** Import specifier for the runtime's `http/output`, which `public.ts` calls. Omitted ⇒ `@shared/http/output`. */
	outputImport?: string;
	/**
	 * The backend module tree (`paths.modules_dir`) as seen from the emitted files' own directory, for an include that reads
	 * an entity's custom fields (FIELDS-2). Omitted ⇒ `../modules`, where the two are with the default paths.
	 */
	modulesImport?: string;
	/**
	 * The project's default tenant column, `tenancy.column` (#791). An entity's
	 * own `tenant_scoped: { column }` overrides it. Required: the frontend graph
	 * and the backend manifest must resolve the same scope, so no caller may
	 * leave it to a default.
	 */
	tenancyColumn: string;
	/** The project's `tables.prefix`: a key onto the tenant's own entity may name its SQL table (TEN-2). Required, as the column is. */
	tablePrefix: string;
}

/** Canonical entity order for deterministic emission: ascending by `name`. */
export function sortEntities(entities: EntityRegistryEntry[]): EntityRegistryEntry[] {
	return [...entities].sort((a, b) => a.name.localeCompare(b.name));
}

export { camelCase } from '../../config/file-naming.js';

/**
 * Raised when a relation would have the name of a column of its table. The row can't hold both, and Drizzle refuses the
 * manifest when the app starts.
 */
export class RelationNamesColumnError extends Error {
	constructor(
		readonly table: string,
		readonly key: string,
		readonly column: string,
		readonly origin: string,
	) {
		super(
			`'${key}' on table '${table}' would be both the column '${column}' and the relation from ${origin}. ` +
				'Rename the field or the relation: a row has one value under one name, and the app would not start.',
		);
		this.name = 'RelationNamesColumnError';
	}
}

/**
 * Raised when two relations would claim the same key on the same table.
 * The manifest is load-bearing for compilation (the emitted `database.module.ts`
 * imports it), so a collision fails the command rather than warning — a silently
 * dropped edge is exactly the quiet gate charter I9 forbids.
 */
export class RelationKeyCollisionError extends Error {
	constructor(
		readonly table: string,
		readonly key: string,
		readonly first: string,
		readonly second: string,
	) {
		super(
			`relation key collision on table '${table}': '${key}' is declared by ${first} and by ${second}. ` +
				`Rename one of them — a Drizzle relations manifest cannot carry two relations under one key.`,
		);
		this.name = 'RelationKeyCollisionError';
	}
}
