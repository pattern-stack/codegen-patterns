/**
 * JunctionIntegrationRepository<TEntity, TTable, TIntegrationWrite, TIntegrationProjection>
 *
 * Base for junction repos that participate in inbound integration (#374). A junction's
 * integration identity is the tuple `(leftId, rightId[, role])` — there is no native
 * `external_id`/`provider` column, so the integration seam's externalId is a COMPOSITE
 * string `<leftExternalId>::<rightExternalId>[::<role>]` (see the static
 * build/parse helpers below).
 *
 * Both parent FKs are resolved STRICTLY in the write path (a missing parent
 * throws → the orchestrator records a failed item and continues). As of #372
 * role-bearing junctions carry a unique constraint over `(left, right, role)`,
 * so the upsert uses `onConflictDoUpdate` (not the legacy select-then-write).
 * Role-less junctions conflict on `(left, right)`.
 *
 * A junction row (a link) has no tenant column and no `deleted_at`; it is in scope
 * exactly when both the rows it joins are (LINK-1). `behaviors.ends` carries their
 * scopes, so every inherited read applies them, and `create` and `updateLink` never
 * link a row the caller can't read. A sync follows the tenant alone: it finds, writes
 * and deletes a link whoever owns the rows it joins, a soft-deleted one included.
 */
import { and, eq, getTableName } from 'drizzle-orm';
import type { AnyRelations } from 'drizzle-orm';
import type { PgTable } from 'drizzle-orm/pg-core';
import { MissingReferenceError } from '../db-constraint-errors';
import type { DrizzleTx } from '../types/drizzle';
import { BaseRepository, type BehaviorConfig } from './base-repository';
import { scopeFilter, tenantAxisPredicate, type LinkEnd } from './scope-filters';
import { column } from './table-columns';
import { CrossTenantWriteError, tryGetRequester } from './tenant-context';

/** One endpoint of the sync identity: its local FK column (camel) and the parent table that column is resolved on. */
export interface JunctionIntegrationEndpoint {
  column: string;
  refTable: PgTable;
}

export interface JunctionIntegrationConfig {
  left: JunctionIntegrationEndpoint;
  right: JunctionIntegrationEndpoint;
  /** Role column (camel), or null for a role-less (2-part composite) junction. */
  roleColumn: string | null;
}

/**
 * A link's behaviors. `ends` is required though it may be `undefined` (neither end can drop a row): a repository that
 * doesn't say what its ends are would read every tenant's links, so it doesn't compile. A generated one reads it from
 * the relations manifest, `SCOPES.<table>.ends`.
 */
export type LinkBehaviorConfig = BehaviorConfig & { readonly ends: readonly LinkEnd[] | undefined };

export abstract class JunctionIntegrationRepository<
  TEntity,
  TTable extends PgTable,
  TRelations extends AnyRelations,
  TIntegrationWrite,
  TIntegrationProjection,
> extends BaseRepository<TEntity, TTable, TRelations> {
  protected abstract override readonly behaviors: LinkBehaviorConfig;

  /**
   * Declarative junction integration surface. Concrete repos declare this — the
   * template emits it with live parent-table handles.
   */
  protected abstract readonly integrationConfig: JunctionIntegrationConfig;

  /** Insert a link, refused when it names an end the caller can't read ({@link assertEndsReadable}). */
  override async create(input: Partial<TEntity>, tx?: DrizzleTx): Promise<TEntity> {
    this.assertTenantWritable('create');
    await this.assertEndsReadable(input as Record<string, unknown>, tx);
    return super.create(input, tx);
  }

  /**
   * Refuse a write that links a row the caller can't read (another tenant's, another user's, a soft-deleted one) with
   * the answer an id that names no row gets, so the refusal never says that the row exists. One primary-key read per
   * scoped end the write names.
   *
   * `pair` is the link an update addresses. An end the update leaves where it is isn't checked, so a link whose end is
   * soft-deleted can still be written back whole.
   */
  protected async assertEndsReadable(
    input: Record<string, unknown>,
    tx?: DrizzleTx,
    pair: Record<string, unknown> = {},
  ): Promise<void> {
    for (const end of this.behaviors.ends ?? []) {
      const id = input[end.key];
      if (id === undefined || id === null || id === pair[end.key]) continue;
      const owner = `${this.constructor.name}.${end.key}`;
      const endId = column(end.table, 'id', owner);
      const rows = await this.runner(tx)
        .select({ id: endId })
        .from(end.table)
        .where(and(eq(endId, id), scopeFilter(end.table, end.scope, owner)))
        .limit(1);
      if (rows.length === 0) {
        throw new MissingReferenceError(this.col(end.key).name, String(id), getTableName(end.table));
      }
    }
  }

  /**
   * No link write runs inside `withAllTenants()` when an end is tenant-scoped. An entity's insert may name its tenant
   * there; a link has no tenant column to name one in, so nothing would say whose rows it may join.
   */
  protected override assertTenantWritable(operation: string): void {
    if (!this.behaviors.ends?.some((end) => end.scope.tenantScoped)) return;
    if (tryGetRequester()?.tenantScope !== 'all') return;
    throw new CrossTenantWriteError(
      this.constructor.name,
      `${operation} is not available inside withAllTenants(), because a link has no tenant of its own to name`,
    );
  }

  /**
   * Upsert ONE junction row by its composite identity, in a single transaction:
   *   1. resolve the REQUIRED left FK (provider-scoped) — STRICT: missing → throws;
   *   2. resolve the REQUIRED right FK (provider-scoped) — STRICT: missing → throws;
   *   3. insert-or-update on the `(left, right[, role])` conflict target.
   *
   * Idempotent. Returns the composite externalId as the projection `id`.
   *
   * @param write     parent external ids (`<left>ExternalId`/`<right>ExternalId`)
   *                  + optional `role` + `userId`
   * @param provider  adapter/provider label used to scope the parent lookups
   * @param tx        optional outer transaction; when omitted we open our own
   */
  async integrationUpsertOne(
    write: TIntegrationWrite,
    provider: string,
    tx?: DrizzleTx,
  ): Promise<TIntegrationProjection> {
    this.assertTenantWritable('integrationUpsertOne');
    const cfg = this.integrationConfig;
    const w = write as Record<string, unknown>;
    const leftWriteKey = `${cfg.left.column.replace(/Id$/, '')}ExternalId`;
    const rightWriteKey = `${cfg.right.column.replace(/Id$/, '')}ExternalId`;

    const run = async (db: DrizzleTx): Promise<TIntegrationProjection> => {
      const leftId = await this.resolveStrict(db, cfg.left, w[leftWriteKey] as string, provider);
      const rightId = await this.resolveStrict(db, cfg.right, w[rightWriteKey] as string, provider);

      const now = new Date();
      const role = cfg.roleColumn ? (w['role'] as unknown) : undefined;
      const values: Record<string, unknown> = {
        [cfg.left.column]: leftId,
        [cfg.right.column]: rightId,
        ...(cfg.roleColumn ? { [cfg.roleColumn]: role } : {}),
        // Stamped, not left to `DEFAULT now()` (session-zone wall time on a naive
        // column, #845); not in `set`, so a conflicting row keeps its value.
        ...(this.behaviors.timestamps ? { createdAt: now, updatedAt: now } : {}),
      };
      const target = cfg.roleColumn
        ? [this.col(cfg.left.column), this.col(cfg.right.column), this.col(cfg.roleColumn)]
        : [this.col(cfg.left.column), this.col(cfg.right.column)];

      // A conflict re-asserts the existing row so RETURNING yields it. With
      // timestamps that is the `updatedAt` stamp; without them (`timestamps:
      // false`) nothing else changes, so the left key is set to the value it
      // already has — Drizzle refuses an empty `set` ("No values to set").
      const set: Record<string, unknown> = this.behaviors.timestamps
        ? { updatedAt: now }
        : { [cfg.left.column]: leftId };

      const rows = await db
        .insert(this.tableRef)
        .values(values)
        .onConflictDoUpdate({ target, set })
        .returning();

      const saved = rows[0] as Record<string, unknown>;
      return this.toProjection(saved as TEntity, w, provider);
    };

    return tx ? run(tx) : this.db.transaction((t) => run(t));
  }

  /**
   * Canonical-projected lookup by the COMPOSITE externalId, differ-ready. Parses
   * the composite, resolves BOTH parents NON-throwing (→ null), then selects by
   * the identity tuple. Returns `null` on malformed composite / unresolved
   * parent / no row (a missing "before" side is a create from the differ's view).
   */
  async findByExternalIdProjected(
    externalId: string,
    provider: string,
  ): Promise<TIntegrationProjection | null> {
    const cfg = this.integrationConfig;
    const parsed = parseCompositeExternalId(externalId, cfg.roleColumn !== null);
    if (!parsed) return null;

    const leftId = await this.resolveLoose(this.db, cfg.left, parsed.left, provider);
    if (leftId === null) return null;
    const rightId = await this.resolveLoose(this.db, cfg.right, parsed.right, provider);
    if (rightId === null) return null;

    const rows = await this.db
      .select()
      .from(this.tableRef)
      .where(this.identityWhere(leftId, rightId, parsed.role))
      .limit(1);
    const row = rows[0] as TEntity | undefined;
    if (!row) return null;

    const w: Record<string, unknown> = {
      [`${cfg.left.column.replace(/Id$/, '')}ExternalId`]: parsed.left,
      [`${cfg.right.column.replace(/Id$/, '')}ExternalId`]: parsed.right,
      ...(cfg.roleColumn ? { role: parsed.role } : {}),
      userId: '',
    };
    return this.toProjection(row, w, provider);
  }

  /**
   * Hard-delete the junction by composite externalId. Junctions have no
   * `deleted_at` and no external-linkage columns to clear, so a integration "delete"
   * removes the row. Resolves both parents NON-throwing, then deletes by the
   * identity tuple. Returns the composite id, or `null` when nothing matched.
   */
  async softDeleteByExternalId(
    externalId: string,
    provider: string,
    tx?: DrizzleTx,
  ): Promise<{ id: string } | null> {
    this.assertTenantWritable('softDeleteByExternalId');
    const cfg = this.integrationConfig;
    const parsed = parseCompositeExternalId(externalId, cfg.roleColumn !== null);
    if (!parsed) return null;
    const db = this.runner(tx);

    const leftId = await this.resolveLoose(db, cfg.left, parsed.left, provider);
    if (leftId === null) return null;
    const rightId = await this.resolveLoose(db, cfg.right, parsed.right, provider);
    if (rightId === null) return null;

    const rows = await db
      .delete(this.tableRef)
      .where(this.identityWhere(leftId, rightId, parsed.role))
      .returning({ id: this.col(cfg.left.column) });
    return rows[0] ? { id: externalId } : null;
  }

  /**
   * Project a raw junction row to the differ shape: the COMPOSITE externalId
   * `id` (junctions have no surrogate id) plus the local FK columns, role (when
   * role-bearing) and timestamps — matching the emitted
   * `<Junction>IntegrationProjection` interface (id + leftId + rightId + role? +
   * createdAt + updatedAt — the timestamps only under `behaviors.timestamps`,
   * i.e. unless the junction sets `timestamps: false`). Junction projections are
   * purely structural, so this
   * is fully generic over `integrationConfig` — no per-junction override is emitted.
   */
  protected toProjection(
    row: TEntity,
    write: Record<string, unknown>,
    _provider: string,
  ): TIntegrationProjection {
    const cfg = this.integrationConfig;
    const r = row as Record<string, unknown>;
    const leftExt = write[`${cfg.left.column.replace(/Id$/, '')}ExternalId`] as string;
    const rightExt = write[`${cfg.right.column.replace(/Id$/, '')}ExternalId`] as string;
    const role = cfg.roleColumn ? (r[cfg.roleColumn] as string | undefined) : undefined;
    const out: Record<string, unknown> = {
      id: buildCompositeExternalId(leftExt, rightExt, role),
      [cfg.left.column]: r[cfg.left.column],
      [cfg.right.column]: r[cfg.right.column],
    };
    if (cfg.roleColumn) out[cfg.roleColumn] = r[cfg.roleColumn];
    if (this.behaviors.timestamps) {
      out['createdAt'] = r['createdAt'];
      out['updatedAt'] = r['updatedAt'];
    }
    return out as TIntegrationProjection;
  }

  /**
   * The identity WHERE clause `(left, right[, role])`. It adds no scope: both ids come from {@link resolveLoose}, so
   * they name rows of the caller's tenant (of any tenant, for a read inside `withAllTenants()`).
   */
  private identityWhere(leftId: string, rightId: string, role: string | undefined) {
    const cfg = this.integrationConfig;
    const conds = [
      eq(this.col(cfg.left.column), leftId),
      eq(this.col(cfg.right.column), rightId),
    ];
    if (cfg.roleColumn && role !== undefined) {
      conds.push(eq(this.col(cfg.roleColumn), role));
    }
    return and(...conds);
  }

  /** Resolve a parent id (provider-scoped), throwing when unresolved. */
  private async resolveStrict(
    db: DrizzleTx,
    endpoint: JunctionIntegrationEndpoint,
    parentExternalId: string,
    provider: string,
  ): Promise<string> {
    const id = await this.resolveLoose(db, endpoint, parentExternalId, provider);
    if (!id) {
      throw new Error(
        `${this.constructor.name}.integrationUpsertOne: unresolved parent ` +
          `'${parentExternalId}' (provider '${provider}') for '${endpoint.column}' — ` +
          `parent not integrated yet`,
      );
    }
    return id;
  }

  /**
   * Resolve a parent id (provider-scoped), returning null when unresolved. Read in the caller's tenant, because another
   * one may hold the same external id, and by nothing else of the end's scope. A sync runs for a tenant: it may have no
   * user, and it links a row whoever owns it. A soft-deleted parent resolves too, or its link would look new, and fail,
   * on every run.
   */
  private async resolveLoose(
    db: DrizzleTx,
    { column: key, refTable }: JunctionIntegrationEndpoint,
    parentExternalId: string | null | undefined,
    provider: string,
  ): Promise<string | null> {
    if (!parentExternalId) return null;
    const owner = `${this.constructor.name}.integrationConfig`;
    const scope = this.behaviors.ends?.find((end) => end.key === key)?.scope;
    const rows = await db
      .select({ id: column(refTable, 'id', owner) })
      .from(refTable)
      .where(
        and(
          eq(column(refTable, 'provider', owner), provider),
          eq(column(refTable, 'externalId', owner), parentExternalId),
          scope && tenantAxisPredicate(refTable, scope, owner),
        ),
      )
      .limit(1);
    return (rows[0]?.id as string | undefined) ?? null;
  }
}

// ============================================================================
// Composite externalId — the junction integration seam's deterministic identity.
//
// Format: `<leftExternalId>::<rightExternalId>[::<role>]`
//   e.g. `hubspot:42::hubspot:99::employee`  (role-bearing)
//        `hubspot:42::hubspot:99`            (role-less)
//
// Vendor-prefixed ids use a SINGLE colon, so `::` is an unambiguous delimiter.
// Kept static in the base (replacing the per-repo free functions) so every
// junction's lookups + its ChangeSource share one definition.
// ============================================================================

/**
 * Build the composite externalId from the two parent external ids (+ role when
 * the junction is role-bearing).
 */
export function buildCompositeExternalId(
  leftExternalId: string,
  rightExternalId: string,
  role?: string,
): string {
  return role !== undefined
    ? `${leftExternalId}::${rightExternalId}::${role}`
    : `${leftExternalId}::${rightExternalId}`;
}

/**
 * Parse a composite externalId. `withRole` selects the expected part count
 * (3 when role-bearing, else 2). Returns `null` when the shape doesn't match
 * or any part is empty.
 */
export function parseCompositeExternalId(
  externalId: string,
  withRole: boolean,
): { left: string; right: string; role: string | undefined } | null {
  const parts = externalId.split('::');
  const expected = withRole ? 3 : 2;
  if (parts.length !== expected || parts.some((p) => p.length === 0)) return null;
  return {
    left: parts[0] as string,
    right: parts[1] as string,
    role: withRole ? (parts[2] as string) : undefined,
  };
}
