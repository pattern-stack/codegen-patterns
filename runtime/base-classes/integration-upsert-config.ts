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

/**
 * Resolves a local FK column from a parent's external id, provider-scoped.
 *
 * The base does `SELECT id FROM <refTable> WHERE (provider, externalId) =
 * (provider, write[writeKey])`. `refTable === 'self'` resolves to `this.table`
 * (self-FK). `strict: true` throws when the parent is unresolved (junction
 * posture); falsy leaves the column null this run (opportunistic, entity
 * posture).
 *
 * `via` is set when the parent is a family child (`inherits:`) whose BASE tracks external ids: `refTable` is then the
 * base's table, and the id is read through an inner join on `via` (the parent's own table), so a base row of another
 * kind, or one with no child row, is unresolved rather than an id the FK would refuse.
 */
export interface IntegrationFkResolver {
  /** Local FK column — camel key into `this.table`, e.g. `'parentAccountId'`. */
  column: string;
  /** Key on `TIntegrationWrite` carrying the parent external id (see Decision 4). */
  writeKey: string;
  /** Parent table to resolve against; `'self'` → `this.table`. */
  refTable: PgTable | 'self';
  /** The parent's own table, when `refTable` is its base's; the resolved id must have a row here. */
  via?: PgTable;
  /** true = throw on unresolved (junction); falsy = opportunistic null (entity). */
  strict?: boolean;
}

/**
 * A local FK column the write carries as given — the parent is not integrated, so the inbound change names it by its
 * local id (the sink fills it from the canonical). `strict: true` (a NOT NULL column) throws when it is missing.
 */
export interface IntegrationLocalFk {
  /** Local FK column — camel key into `this.table` and into the write, e.g. `'homeId'`. */
  column: string;
  /** true = throw when the write carries no value; falsy = leave the column alone this run. */
  strict?: boolean;
}

export interface IntegrationUpsertConfig {
  /** Camel keys into `this.table` forming the conflict target, e.g. `['provider', 'externalId']`. */
  conflictTarget: string[];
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
