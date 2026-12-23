/**
 * IntegrationUpsertConfig + IntegrationFkResolver
 *
 * Declarative description of an entity's inbound-integration write surface, consumed
 * by `IntegratedEntityRepository.integrationUpsertOne` / `findByExternalIdProjected` /
 * `softDeleteByExternalId` / `toProjection`. Each `pattern: Integrated` repository
 * declares a concrete `integrationConfig: IntegrationUpsertConfig` (emitted by the template),
 * the same idiom as `behaviors: BehaviorConfig`.
 *
 * Named `IntegrationUpsertConfig` (not `IntegrationConfig`) to avoid colliding with the integration
 * subsystem's `DetectionConfig`/`IntegrationConfig` surface.
 *
 * The generic upsert separates three column roles:
 *   - identity      (`conflictTarget`) — only in `values`, never in `set`
 *   - copy-through  (`writeColumns`)   — in both `values` and `set`
 *   - resolved FK   (`fkResolvers`)    — conditional in `set` (no-clobber)
 *   - local FK      (`localFks`)       — conditional in `set` (no-clobber)
 *
 * Which of the last two a `belongs_to` is depends on its parent (docs/specs/integration-local-parent-keys.md): an
 * integrated parent is named by its external id and resolved; a parent that is not integrated is named by its local id.
 */
import type { PgTable } from 'drizzle-orm/pg-core';
import type { TableScope } from './scope-filters';

/**
 * Where a resolver looks its parent up, one row each in the repository's `FK_LOOKUPS` (the generator's
 * `PARENT_KEYS` decides it, src/derived/integration/parent-keys.ts). Each reads the caller's tenant only, when the
 * table it reads is tenant-scoped (IDENT-1):
 *   - `self`   — a self-FK: `this.table`.
 *   - `parent` — the parent's table (`ref`).
 *   - `base`   — the parent is a family child (`inherits:`) whose BASE tracks external ids: the base's table
 *                (`ref`), inner-joined to the parent's own (`via`), so a base row of another kind, or one with no
 *                child row, is unresolved rather than an id the FK would refuse.
 */
export type IntegrationFkLookup = 'self' | 'parent' | 'base';

/**
 * Resolves a local FK column from a parent's external id, provider-scoped:
 * `SELECT id … WHERE (provider, externalId) = (provider, write[writeKey])`, in the caller's tenant, on the table
 * `lookup` names.
 * `strict: true` throws when the parent is unresolved (junction posture); falsy leaves the column null this run
 * (opportunistic, entity posture).
 */
export interface IntegrationFkResolver {
  /** Local FK column — camel key into `this.table`, e.g. `'parentAccountId'`. */
  column: string;
  /** Key on `TIntegrationWrite` carrying the parent external id (see Decision 4). */
  writeKey: string;
  /** Where the parent is looked up. */
  lookup: IntegrationFkLookup;
  /**
   * The table holding the parent's (provider, external_id), with its scope: the relations manifest's entry for it,
   * `SCOPES.<table>`. One value, so a table cannot be paired with another's scope. `parent` and `base` lookups.
   */
  ref?: TableScope<PgTable>;
  /** The parent's own table, when `ref` is its base's — `base` lookups. */
  via?: PgTable;
  /** true = throw on unresolved (junction); falsy = opportunistic null (entity). */
  strict?: boolean;
}

/**
 * A local FK column the write carries as given — the parent is not integrated, so the inbound change names it by its
 * local id (the sink fills it from the canonical). Unlike a resolved FK, the write's value is the truth:
 *   - absent (`undefined`) — the change says nothing about the parent: the column is left alone;
 *   - `null`               — the change says "no parent": the column is cleared;
 *   - an id                — written.
 * `strict: true` (a NOT NULL column) refuses an absent, null or empty value, naming the column.
 */
export interface IntegrationLocalFk {
  /** Local FK column — camel key into `this.table` and into the write, e.g. `'homeId'`. */
  column: string;
  /** true = refuse a write with no value (a NOT NULL column). */
  strict?: boolean;
}

export interface IntegrationUpsertConfig {
  /** Camel keys into `this.table` forming the conflict target, e.g. `['provider', 'externalId']`. */
  conflictTarget: string[];
  /**
   * The table's tenant column can be empty, so the rows with no tenant have a unique index of their own: the conflict
   * target without the tenant column, `WHERE <tenant> IS NULL` (IDENT-1). An upsert with no tenant targets it.
   */
  noTenantIndex?: boolean;
  /**
   * Canonical columns copied verbatim write→values/set (camel). EXCLUDES
   * `externalId`, `provider`, FK columns, and behavior-managed timestamps.
   */
  writeColumns: string[];
  /** Conditional, provider-scoped FK resolvers — parents named by their external id. */
  fkResolvers: IntegrationFkResolver[];
  /** Conditional local FK columns — parents that are not integrated, named by their local id. */
  localFks: IntegrationLocalFk[];
  /** Columns picked into the projection (camel), incl. id/externalId/timestamps. */
  projectionColumns: string[];
  /** When true, `integrationUpsertOne` calls `writeCustomFields` for a non-empty `fields` bag. */
  eav: boolean;
  /** When true, deletes set `deletedAt`; when false, tombstone-by-clearing external_id/provider. */
  softDelete: boolean;
}
